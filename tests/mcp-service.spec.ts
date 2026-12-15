import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerMcp } from '../src/features/mcp/mcp-service.ts'
import { resolveBasicsConfig } from '../src/config.ts'
import type { Context } from '../src/context-types.ts'
import type { McpList } from '../src/client/api.ts'

// One file declares the same server name twice: once as a profile row and once
// inside a preset declaration. That is the case the scope-aware lookup exists for.
const WEB_PATCH = `# web layer
- insert:
    - id: mcp-dup
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: dup
        transport: stdio

    - id: preset-mine
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: mine
        plugins:
          - id: mcp-dup-preset
            name: '@deepseek-ai/dsh-mcp-client'
            config:
              serverName: dup
              transport: stdio
`

const BROKEN_DECLARATION = `- insert:
    - id: preset-no-id
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        plugins:
          - id: mcp-orphan
            name: '@deepseek-ai/dsh-mcp-client'
            config:
              serverName: orphan
`

/** A Context stub: only the services the MCP feature touches. */
function ctxOf(services: Record<string, unknown>): Context {
  return {
    get: (name: string) => services[name],
  } as unknown as Context
}

/** A preset roster stub answering with one activated mcp-client row. */
function roster(fiberState: number | undefined): unknown {
  return {
    list: async () => [],
    compositionInventory: async () => [{
      id: 'mine',
      isDefault: false,
      rows: [{
        entryId: 'mcp-dup-preset',
        moduleName: '@deepseek-ai/dsh-mcp-client',
        enabled: true,
        ...(fiberState === undefined ? {} : { fiberState }),
      }],
    }],
  }
}

const api = (ctx: Context): Record<string, (payload: unknown) => Promise<unknown>> => (
  registerMcp({ ctx, resolved: resolveBasicsConfig(), sessionCwdOf: () => 'C:/fallback' }) as never
)

type ListResult = McpList

let home: string
let patchPath: string
let otherPatchPath: string
let previousHome: string | undefined
let previousProfile: string | undefined

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'basics-mcp-'))
  previousHome = process.env.DSH_HOME
  previousProfile = process.env.DSH_PROFILE
  process.env.DSH_HOME = home
  delete process.env.DSH_PROFILE
  patchPath = join(home, 'profiles', 'web', 'cordis.patch.yml')
  otherPatchPath = join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  await Promise.all([
    mkdir(join(home, 'profiles', 'web'), { recursive: true }),
    mkdir(join(home, 'profiles', 'desktop'), { recursive: true }),
  ])
})

beforeEach(async () => {
  await writeFile(patchPath, WEB_PATCH, 'utf8')
})

afterAll(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (previousProfile === undefined) delete process.env.DSH_PROFILE
  else process.env.DSH_PROFILE = previousProfile
  await rm(home, { recursive: true, force: true })
})

describe('mcp.list preset status', () => {
  const presetRow = async (fiberState: number | undefined): Promise<{ mounted: boolean, probe: string }> => {
    const result = await api(ctxOf({ agentPresets: roster(fiberState) }))['mcp.list']!({}) as ListResult
    const group = result.groups.find(item => item.scope === 'preset')
    return group!.servers[0]!.runtime
  }

  it('reads an active preset row as mounted', async () => {
    expect(await presetRow(2)).toEqual({ mounted: true, probe: 'preset' })
  })

  it('reads a pending preset row as not mounted', async () => {
    expect(await presetRow(0)).toEqual({ mounted: false, probe: 'preset' })
  })

  it('reports an unknown probe when the inventory has no fiber state', async () => {
    expect(await presetRow(undefined)).toEqual({ mounted: false, probe: 'unknown' })
  })

  it('reports an unknown probe when the inventory throws', async () => {
    const ctx = ctxOf({ agentPresets: { list: async () => [], compositionInventory: async () => { throw new Error('nope') } } })
    const result = await api(ctx)['mcp.list']!({}) as ListResult
    expect(result.groups.find(item => item.scope === 'preset')!.servers[0]!.runtime.probe).toBe('unknown')
  })

  it('宿主没有工具 Shell 的 DSH_PROFILE 时，仍能识别当前 profile 的激活状态', async () => {
    const loader = { entries: () => [{
      options: { name: '@deepseek-ai/dsh-mcp-client', id: 'mcp-dup', config: { serverName: 'dup' } },
      disabled: false, fiber: { state: 2 },
    }] }
    await writeFile(otherPatchPath, WEB_PATCH, 'utf8')
    try {
      const profileContext = { patchPath, home, overlayPaths: [] }
      const tools = { getAll: () => ['mcp__dup__one', 'mcp__dup__two', 'mcp__dup2__one', 'shell'].map(name => ({ name })) }
      const result = await api(ctxOf({ agentPresets: roster(2), loader, profileContext, tools }))['mcp.list']!({}) as ListResult
      const profile = result.groups.find(item => item.scope === 'profile' && item.path === patchPath)!
      const other = result.groups.find(item => item.scope === 'profile' && item.path === otherPatchPath)!
      const preset = result.groups.find(item => item.scope === 'preset' && item.path === patchPath)!
      expect(profile.servers.map(server => server.runtime)).toEqual([{ mounted: true, probe: 'global', registeredToolCount: 2 }])
      expect(other.servers.map(server => server.runtime)).toEqual([{ mounted: false, probe: 'unknown' }])
      expect(preset.servers.map(server => server.runtime)).toEqual([{ mounted: true, probe: 'preset' }])
    } finally {
      await rm(otherPatchPath)
    }
  })
})

it.each([
  { scenario: 'PTC 根只公开程序入口', tool: 'run_code' },
  { scenario: '按需加载器不是服务器工具', tool: 'mcp__dup__load_tools', toolLoading: 'on-demand' },
  { scenario: '命名空间前缀重叠时不猜测归属', tool: 'mcp__dup__other__read', collidingName: 'dup__other' },
  { scenario: '工具根暂不可用不影响激活状态', tool: undefined },
])('不报告无法核实的数量：$scenario', async ({ tool, toolLoading, collidingName }) => {
  const loader = { entries: () => [{
    options: { name: '@deepseek-ai/dsh-mcp-client', id: 'mcp-dup', config: { serverName: 'dup' } },
    disabled: false, fiber: { state: 2, effectiveConfig: { toolLoading } },
  }] }
  const tools = { getAll: () => {
    if (tool === undefined) throw new Error('工具根尚未就绪')
    return [{ name: tool }]
  } }
  const mcpManager = { list: () => collidingName === undefined ? [] : [
    { name: collidingName, configured: true, status: { state: 'connected', toolCount: 1 } },
  ] }
  const profileContext = { patchPath, home, overlayPaths: [] }
  const result = await api(ctxOf({ loader, tools, profileContext, mcpManager }))['mcp.list']!({}) as ListResult
  expect(result.groups.find(item => item.scope === 'profile')!.servers[0]!.runtime).toEqual({ mounted: true, probe: 'global' })
})

it('只发布 DSH 托管服务器的运行状态，不泄露授权信息或诊断', async () => {
  const mcpManager = { list: () => [
    { name: 'zero-tools', configured: true, status: { state: 'connected', toolCount: 0 }, authorization: { authorizationUrl: '不应发送' } },
    { name: 'pending', configured: true, status: { state: 'waiting-credentials', lastError: '不应发送' } },
    { name: 'removed', configured: false, status: { state: 'closed' } },
  ] }
  const result = await api(ctxOf({ mcpManager }))['mcp.list']!({}) as ListResult
  expect(result.managed).toEqual([
    { name: 'zero-tools', state: 'connected', toolCount: 0 }, { name: 'pending', state: 'waiting-credentials' },
  ])
  expect(JSON.stringify(result)).not.toContain('不应发送')
})

describe('mcp.setEnabled scope targeting', () => {
  const toggle = async (presetId: string | undefined, rowId: string): Promise<unknown> => (
    api(ctxOf({ agentPresets: roster(2) }))['mcp.setEnabled']!({
      path: patchPath,
      rowId,
      serverName: 'dup',
      enabled: false,
      ...(presetId === undefined ? {} : { presetId }),
    })
  )

  it('edits the preset row when the client names the preset', async () => {
    await toggle('mine', 'mcp-dup-preset')
    const text = await readFile(patchPath, 'utf8')
    expect(text.match(/disabled: true/g)).toHaveLength(1)
    // The nested row is indented deeper than the profile row's own keys.
    expect(text).toContain('transport: stdio\n            disabled: true')
    expect(text).toContain('serverName: dup\n        transport: stdio\n')
  })

  it('edits the profile row when no preset is named', async () => {
    await toggle(undefined, 'mcp-dup')
    const text = await readFile(patchPath, 'utf8')
    expect(text.match(/disabled: true/g)).toHaveLength(1)
    expect(text).toContain('transport: stdio\n      disabled: true')
  })

  it('rejects a preset id that does not hold the row', async () => {
    await expect(toggle('other', 'mcp-dup-preset')).rejects.toThrow(/未找到/)
  })

  it('不会因不同作用域存在同名行而忽略失效的行 ID', async () => {
    await expect(toggle(undefined, 'mcp-dup-preset')).rejects.toThrow(/未找到/)
    expect(await readFile(patchPath, 'utf8')).toBe(WEB_PATCH)
  })
})

describe('MCP 脱敏展示与保存', () => {
  it('修改 env 时保留未改密钥并拒绝无效字段或新增占位符', async () => {
    await writeFile(patchPath, JSON.stringify([{ id: 'stdio-row', name: '@deepseek-ai/dsh-mcp-client', config: {
      serverName: 'local', transport: 'stdio', command: 'node', env: { API_KEY: 'secret-value' },
    } }]))
    const save = api(ctxOf({}))['mcp.save']!
    const target = { path: patchPath, rowId: 'stdio-row', serverName: 'local' }
    await save({ ...target, patch: { env: { API_KEY: '••••', OTHER: 'changed' } } })
    const saved = await readFile(patchPath, 'utf8')
    expect(saved).toContain('secret-value')
    expect(saved).toContain('changed')
    for (const patch of [{ env: { NEW: '••••' } }, { args: [1] }, { transport: 'unknown' }, { transport: 'streamable-http' }]) {
      await expect(save({ ...target, patch })).rejects.toMatchObject({ code: 'bad-request' })
    }
    expect(await readFile(patchPath, 'utf8')).toBe(saved)
  })

  it('等号参数和 URL 查询凭据不出现在列表中，原样保存保持原值', async () => {
    const rawArgs = ['--token=argument-secret', '--host', 'example.com']
    const rawUrl = 'https://example.com/mcp?access_token=query-secret&mode=sse'
    await writeFile(patchPath, JSON.stringify([{ insert: [{ id: 'mcp-secret', name: '@deepseek-ai/dsh-mcp-client', config: {
      serverName: 'masked', transport: 'streamable-http', args: rawArgs, url: rawUrl,
    } }] }]))
    const handlers = api(ctxOf({}))
    const listed = await handlers['mcp.list']!({}) as ListResult
    expect(JSON.stringify(listed)).not.toContain('argument-secret')
    expect(JSON.stringify(listed)).not.toContain('query-secret')
    const server = listed.groups.flatMap(group => group.servers)[0]!
    const payload = { path: patchPath, rowId: 'mcp-secret', serverName: 'masked', patch: { args: server.args, url: server.url } }
    await handlers['mcp.save']!(payload)
    const saved = await readFile(patchPath, 'utf8')
    expect(saved).toContain('argument-secret')
    expect(saved).toContain('query-secret')
    expect(saved).not.toContain('••••')
    await expect(handlers['mcp.save']!({ ...payload, patch: { url: server.url!.replace('example.com', 'other.example') } })).rejects.toThrow('完整地址')
    expect(await readFile(patchPath, 'utf8')).toBe(saved)
  })
})

describe('broken preset declarations', () => {
  it('ignores rows of a declaration without config.id', async () => {
    await writeFile(patchPath, BROKEN_DECLARATION, 'utf8')
    const result = await api(ctxOf({}))['mcp.list']!({}) as ListResult
    expect(result.groups.flatMap(group => group.servers).map(server => server.serverName)).not.toContain('orphan')
  })
})
