/**
 * MCP feature (host): list every MCP server grouped by source scope, report
 * its masked config and live runtime status, and toggle a server on/off by
 * flipping the `disabled` flag in its source file (profile patches hot-reload;
 * preset compositions take effect for new sessions).
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context, BasicsLoader, BasicsAgentPresets, BasicsMcpManager } from '../../context-types.ts'
import type { FeatureContext } from '../registry.ts'
import { BasicsError } from '../../wire.ts'
import { requireString, optionalString, requireBoolean } from '../../wire.ts'
import { atomicWrite, samePath } from '../../atomic.ts'
import { collectMcpRows, scanMcpSources, isMcpClientName, type McpRowFile, type McpSourceFile } from './composition-scan.ts'
import { setRowDisabled, setRowConfig, type RowConfigPatch } from './yaml-edit.ts'
import { containsMask, MASK, maskArgs, maskValues, maskUrl } from './secret-mask.ts'

/** One masked server view shipped to the client. */
export interface McpServerRow {
  rowId: string | null
  serverName: string
  transport: 'stdio' | 'streamable-http' | 'unknown'
  disabled: boolean
  editable: boolean
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  toolCallTimeoutMs?: number
  /** 工具数是宿主根可见的登记数，不代表连接状态。 */
  runtime: { mounted: boolean; probe: 'global' | 'preset' | 'unknown'; registeredToolCount?: number }
}

/** One scope group in the list. */
export interface McpGroup {
  scope: 'profile' | 'preset'
  scopeLabel: string
  /** Declaring file; empty for a preset declaration read from the Loader tree. */
  path: string
  readOnly: boolean
  servers: McpServerRow[]
}

function maskedView(row: McpRowFile, editable: boolean, runtime: McpServerRow['runtime']): McpServerRow {
  const c = row.config
  const transport = c.transport === 'streamable-http' ? 'streamable-http' : c.transport === 'stdio' ? 'stdio' : 'unknown'
  return {
    rowId: row.rowId,
    serverName: row.serverName,
    transport,
    disabled: row.disabled,
    editable,
    ...(typeof c.command === 'string' ? { command: c.command } : {}),
    ...(Array.isArray(c.args) ? { args: maskArgs(c.args as string[]) } : {}),
    ...(typeof c.env === 'object' && c.env !== null ? { env: maskValues(c.env as Record<string, string>) } : {}),
    ...(typeof c.cwd === 'string' && c.cwd !== '' ? { cwd: c.cwd } : {}),
    ...(typeof c.url === 'string' ? { url: maskUrl(c.url) } : {}),
    ...(typeof c.headers === 'object' && c.headers !== null ? { headers: maskValues(c.headers as Record<string, string>) } : {}),
    ...(typeof c.toolCallTimeoutMs === 'number' ? { toolCallTimeoutMs: c.toolCallTimeoutMs } : {}),
    runtime,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 写入前只接受本面板支持的字段，避免把无效值交给新版 Loader。 */
function parseConfigPatch(value: unknown): RowConfigPatch {
  if (!isRecord(value)) throw new BasicsError('bad-request', 'MCP 配置变更必须是对象')
  for (const [key, field] of Object.entries(value)) {
    let valid = false
    switch (key) {
      case 'serverName': valid = typeof field === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(field); break
      case 'transport': valid = field === 'stdio' || field === 'streamable-http'; break
      case 'command': case 'url': case 'cwd': valid = field === null || typeof field === 'string'; break
      case 'args': valid = field === null || (Array.isArray(field) && field.every(item => typeof item === 'string')); break
      case 'env': case 'headers': valid = field === null || (isRecord(field) && Object.values(field).every(item => typeof item === 'string')); break
      case 'toolCallTimeoutMs': valid = field === null || (typeof field === 'number' && Number.isFinite(field) && field > 0); break
    }
    if (!valid) throw new BasicsError('bad-request', `MCP 配置字段 ${key} 无效，未写入配置`)
  }
  return value as RowConfigPatch
}

/** Restore masked placeholders against the raw config so unchanged secrets survive a save. */
function resolveMaskedPatch(patch: RowConfigPatch, raw: Record<string, unknown>): RowConfigPatch {
  const out = { ...patch }
  const rawArgs = Array.isArray(raw.args) ? raw.args as string[] : undefined
  if (Array.isArray(out.args)) {
    const maskedArgs = maskArgs(rawArgs) ?? []
    out.args = out.args.map((value, index) => {
      const original = rawArgs?.[index]
      if (value === maskedArgs[index] && original !== undefined) return original
      if (containsMask(value)) throw new BasicsError('bad-request', '修改含脱敏占位符的参数时，请填写完整参数值')
      return value
    })
  }
  for (const field of ['env', 'headers'] as const) {
    const values = out[field]
    const rawValues = raw[field] as Record<string, unknown> | undefined
    if (values === null || values === undefined) continue
    const restored = { ...values }
    for (const [key, value] of Object.entries(restored)) {
      if (value !== MASK) continue
      const original = rawValues != null && Object.hasOwn(rawValues, key) ? rawValues[key] : undefined
      if (typeof original !== 'string') throw new BasicsError('bad-request', `字段 ${field} 的新增键不能使用脱敏占位符`)
      restored[key] = original
    }
    out[field] = restored
  }
  if (typeof out.url === 'string') {
    if (typeof raw.url === 'string' && out.url === maskUrl(raw.url)) out.url = raw.url
    else if (containsMask(out.url)) throw new BasicsError('bad-request', '修改含脱敏占位符的地址时，请填写完整地址及凭据')
  }
  return out
}

interface ProfileRowState {
  mounted: boolean
  registeredToolCount?: number
}

/** 先匹配实际 Loader 行，再从宿主工具根统计不歧义的已登记条目。 */
function profileRowStates(ctx: Context, managedNames: readonly string[]): Map<string, ProfileRowState | undefined> {
  const states = new Map<string, ProfileRowState | undefined>()
  const namespaces = new Map<string, ProfileRowState | undefined>(managedNames.map(name => [`mcp__${name}__`, undefined]))
  try {
    const loader = ctx.get('loader') as BasicsLoader | undefined
    if (loader !== undefined && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        if (!isMcpClientName(entry.options?.name)) continue
        const cfg = entry.options?.config
        if (typeof cfg?.serverName !== 'string' || !entry.options.id) continue
        const key = JSON.stringify([entry.options.id, cfg.serverName])
        const state: ProfileRowState = { mounted: !entry.disabled && entry.fiber?.state === FIBER_STATE_ACTIVE }
        states.set(key, states.has(key) ? undefined : state)
        if (!state.mounted) continue
        const prefix = `mcp__${cfg.serverName}__`
        const effective = entry.fiber?.effectiveConfig
        const toolLoading = isRecord(effective) ? effective.toolLoading : cfg.toolLoading
        // 按需服务器只在宿主根登记加载器，不能把它算成服务端工具。
        namespaces.set(prefix, namespaces.has(prefix) || toolLoading === 'on-demand' ? undefined : state)
      }
    }
  } catch {
    return new Map()
  }
  try {
    const toolNames = new Set(ctx.get('tools')?.getAll().map(tool => tool.name))
    const prefixes = [...namespaces.keys()]
    for (const [prefix, state] of namespaces) {
      // 服务名和工具名都能含有 "__"；重叠前缀无法仅凭公开名称准确归属。
      if (state === undefined || prefixes.some(other => other !== prefix && (other.startsWith(prefix) || prefix.startsWith(other)))) continue
      let count = 0
      for (const name of toolNames) if (name.startsWith(prefix) && name.length > prefix.length) count++
      // 空集合也可能是 PTC 根、尚未完成登记或工具不可见，不能据此宣称服务有 0 个工具。
      if (count > 0) state.registeredToolCount = count
    }
  } catch {
    // 工具根未就绪不影响 Loader 的激活状态。
  }
  return states
}

function managedServerStates(ctx: Context) {
  const manager = ctx.get('mcpManager') as BasicsMcpManager | undefined
  return manager?.list().filter(row => row.configured).map(({ name, status }) => ({
    name,
    state: status.state,
    ...(status.state === 'connected' ? { toolCount: status.toolCount } : {}),
  })) ?? []
}

/**
 * The cordis `FiberState.ACTIVE` ordinal. The inventory reports the raw numeric
 * enum (0 PENDING, 1 LOADING, 2 ACTIVE, 3 FAILED, 4 DISPOSED, 5 UNLOADING), so
 * a string comparison would silently read every row as inactive.
 */
const FIBER_STATE_ACTIVE = 2

/**
 * Live activation of the MCP rows inside each preset's composition, keyed
 * `presetId::rowId`. A preset's plugins mount in that preset's own scoped
 * world, so the host Loader tree and tool registry cannot see them; the preset
 * registry's inventory is the only host-side witness that the row activated.
 * A row the inventory reports without a fiber state stays out of the map, which
 * the caller reads as "activation unknown" rather than "not active".
 */
async function presetRowStates(ctx: Context): Promise<Map<string, boolean>> {
  const states = new Map<string, boolean>()
  const agentPresets = ctx.get('agentPresets') as BasicsAgentPresets | undefined
  if (agentPresets === undefined || typeof agentPresets.compositionInventory !== 'function') return states
  try {
    for (const preset of await agentPresets.compositionInventory()) {
      for (const row of preset.rows) {
        if (row.entryId === null || !isMcpClientName(row.moduleName)) continue
        if (typeof row.fiberState !== 'number') continue
        states.set(`${preset.id}::${row.entryId}`, row.fiberState === FIBER_STATE_ACTIVE)
      }
    }
  } catch {
    // Inventory unreadable → preset rows report an unknown probe instead.
  }
  return states
}

/** Build the MCP feature API. */
export function registerMcp(fc: FeatureContext): Record<string, (payload: unknown) => Promise<unknown> | unknown> {
  const { ctx, resolved } = fc

  const list = async () => {
    const sources = await scanMcpSources(ctx, resolved)
    const managed = managedServerStates(ctx)
    const profileStates = profileRowStates(ctx, managed.map(server => server.name))
    const presetStates = await presetRowStates(ctx)
    const profile = ctx.get('profileContext')
    const livePatches = profile === undefined ? [] : [profile.patchPath, join(profile.home, 'cordis.patch.yml'), ...profile.overlayPaths]
    const groups: McpGroup[] = sources.map((source: McpSourceFile) => ({
      scope: source.scope,
      scopeLabel: source.scopeLabel,
      path: source.path,
      readOnly: source.readOnly,
      servers: source.rows.map(row => {
        const editable = !resolved.readOnly && !source.readOnly
        if (source.scope === 'preset') {
          const state = row.rowId === null ? undefined : presetStates.get(`${source.scopeLabel}::${row.rowId}`)
          return maskedView(row, editable, { mounted: state === true, probe: state === undefined ? 'unknown' : 'preset' })
        }
        const state = livePatches.some(path => samePath(path, source.path))
          ? profileStates.get(JSON.stringify([row.rowId, row.serverName])) : undefined
        return maskedView(row, editable, state === undefined ? { mounted: false, probe: 'unknown' } : { ...state, probe: 'global' })
      }),
    }))
    return { groups, managed }
  }

  /**
   * Resolve the addressed row inside the editable scan. A file may declare the
   * same server name in its profile rows and inside a preset declaration, so
   * 按作用域和行身份严格匹配，避免同名行或已改名的旧界面请求写错配置。
   */
  const resolveTarget = (
    sources: McpSourceFile[],
    path: string,
    rowId: string | null,
    serverName: string,
    presetId: string | null,
  ): { source: McpSourceFile; row: McpRowFile } => {
    const candidates = sources.filter(s => s.path !== '' && !s.readOnly && samePath(s.path, path))
    if (candidates.length === 0) {
      throw new BasicsError('forbidden', '该文件不在可编辑范围内', 403)
    }
    const matches = candidates.flatMap(source => {
      if (presetId === null ? source.scope !== 'profile' : (source.scope !== 'preset' || source.scopeLabel !== presetId)) return []
      return source.rows.filter(row => row.serverName === serverName && (rowId === null || row.rowId === rowId))
        .map(row => ({ source, row }))
    })
    if (matches.length > 1) throw new BasicsError('conflict', '配置中存在多条匹配的 MCP 服务器行，未写入配置', 409)
    if (matches.length === 0) throw new BasicsError('not-found', '配置中未找到对应的 MCP 服务器行，请刷新后重试', 404)
    return matches[0]!
  }

  const setEnabled = async (payload: unknown): Promise<{ ok: true; disabled: boolean; takesEffect: 'live' | 'new-session' }> => {
    if (resolved.readOnly) throw new BasicsError('read-only', '面板处于只读模式', 403)
    const path = requireString(payload, 'path')
    const serverName = requireString(payload, 'serverName')
    const rowId = optionalString(payload, 'rowId') ?? null
    const enabled = requireBoolean(payload, 'enabled')
    const presetId = optionalString(payload, 'presetId') ?? null

    const sources = await scanMcpSources(ctx, resolved)
    const { source, row } = resolveTarget(sources, path, rowId, serverName, presetId)

    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      throw new BasicsError('fs-error', `无法读取配置: ${error instanceof Error ? error.message : String(error)}`, 400)
    }
    const result = setRowDisabled(text, { rowId, serverName, presetId: row.presetId ?? null }, !enabled)
    if (!result.ok) {
      throw new BasicsError('mcp-error', `配置中未找到服务器 "${serverName}" 对应的行`, 400)
    }
    try {
      await atomicWrite(path, result.text)
    } catch (error) {
      throw new BasicsError('fs-error', `无法写入配置: ${error instanceof Error ? error.message : String(error)}`, 400)
    }
    return {
      ok: true,
      disabled: !enabled,
      takesEffect: source.scope === 'preset' ? 'new-session' : 'live',
    }
  }

  const save = async (payload: unknown): Promise<{ ok: true }> => {
    if (resolved.readOnly) throw new BasicsError('read-only', '面板处于只读模式', 403)
    const path = requireString(payload, 'path')
    const serverName = requireString(payload, 'serverName')
    const rowId = optionalString(payload, 'rowId') ?? null
    const presetId = optionalString(payload, 'presetId') ?? null
    const record = payload as Record<string, unknown> | null
    const patch = parseConfigPatch(record?.patch)

    const sources = await scanMcpSources(ctx, resolved)
    const { row } = resolveTarget(sources, path, rowId, serverName, presetId)

    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      throw new BasicsError('fs-error', `无法读取配置: ${error instanceof Error ? error.message : String(error)}`, 400)
    }
    // 还原占位符必须使用本次实际读取的配置，不能沿用扫描阶段的旧凭据。
    const fresh = collectMcpRows(text).filter(item => (item.presetId ?? null) === (row.presetId ?? null)
      && item.serverName === serverName && (rowId === null || item.rowId === rowId))
    if (fresh.length !== 1) throw new BasicsError('conflict', 'MCP 配置行已变化，请刷新后重试', 409)
    const raw = fresh[0]!.config
    const restored = resolveMaskedPatch(patch, raw)
    const transport = restored.transport ?? raw.transport
    if (transport !== 'stdio' && transport !== 'streamable-http') throw new BasicsError('bad-request', '请选择有效的 MCP 传输方式')
    const endpoint = transport === 'stdio' ? 'command' : 'url'
    const target = Object.hasOwn(restored, endpoint) ? restored[endpoint] : raw[endpoint]
    if (typeof target !== 'string' || target.trim() === '') throw new BasicsError('bad-request', `MCP ${endpoint} 不能为空`)
    const result = setRowConfig(text, { rowId, serverName, presetId: row.presetId ?? null }, restored)
    if (!result.ok) {
      throw new BasicsError('mcp-error', `配置中未找到服务器 "${serverName}" 对应的行`, 400)
    }
    try {
      await atomicWrite(path, result.text)
    } catch (error) {
      throw new BasicsError('fs-error', `无法写入配置: ${error instanceof Error ? error.message : String(error)}`, 400)
    }
    return { ok: true }
  }

  return {
    'mcp.list': list,
    'mcp.setEnabled': setEnabled,
    'mcp.save': save,
  }
}
