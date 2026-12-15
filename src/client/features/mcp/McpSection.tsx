/**
 * MCP feature UI: one group card per source scope, one row per server, each
 * with a status dot, transport badge, enable switch, and an expandable
 * (secret-masked) config detail. Toggling is optimistic and reverts on
 * failure; preset-scope writes show the "new session" hint.
 */
import { useEffect, useRef, useState } from 'react'
import type { Context } from '../../../context-types.ts'
import { api, BasicsApiError, type McpGroup, type McpList, type McpServerRow } from '../../api.ts'
import { t } from '../../locales.ts'
import { Toggle, StatusDot } from '../../shared.tsx'
import css from '../../panel.module.css'

function scopeLabel(group: McpGroup): string {
  const base = group.scope === 'profile' ? t('mcpScopeProfile') : t('mcpScopePreset')
  return `${base} · ${group.scopeLabel}`
}

function statusOf(server: McpServerRow): { kind: 'connected' | 'enabled' | 'disabled'; text: string } {
  if (server.disabled) return { kind: 'disabled', text: t('mcpDisabled') }
  if (server.runtime.probe === 'unknown') return { kind: 'enabled', text: t('mcpStatusUnknown') }
  if (server.runtime.mounted) {
    const count = server.runtime.registeredToolCount
    const text = count === undefined ? t('mcpEnabled') : `${t('mcpEnabled')} · ${t('mcpRegisteredTools', { count })}`
    return { kind: 'enabled', text }
  }
  return { kind: 'disabled', text: t('mcpNotMounted') }
}

const MANAGED_LABELS = {
  connected: 'mcpConnected', connecting: 'mcpConnecting', reconnecting: 'mcpReconnecting',
  'waiting-credentials': 'mcpWaitingCredentials', 'waiting-authorization': 'mcpWaitingAuthorization',
  failed: 'mcpConnectionFailed', closed: 'mcpClosed', disabled: 'mcpDisabled',
} as const satisfies Record<McpList['managed'][number]['state'], Parameters<typeof t>[0]>

/** Whether two views address the same composition row. */
function sameRow(left: McpServerRow, right: McpServerRow): boolean {
  return (left.rowId !== null && left.rowId === right.rowId) || left.serverName === right.serverName
}

/** One group's identity: a preset group carries no file path of its own. */
function groupKey(group: McpGroup): string {
  return `${group.scope}:${group.scopeLabel}:${group.path}`
}

/**
 * The preset a group belongs to. One file may declare the same server name in
 * its profile rows and inside a preset declaration, so the host needs this to
 * address the exact row the user clicked.
 */
function presetOf(group: McpGroup): string | undefined {
  return group.scope === 'preset' ? group.scopeLabel : undefined
}

/** How long a toggle keeps re-reading the list while the hot reload lands. */
const TOGGLE_POLL_INTERVAL_MS = 1500
const TOGGLE_POLL_TIMEOUT_MS = 15000

function joinArgs(args: string[] | undefined): string {
  if (args === undefined || args.length === 0) return ''
  return args.map(value => (/\s/.test(value) ? JSON.stringify(value) : value)).join(' ')
}

function ServerConfig(props: { server: McpServerRow }) {
  const { server } = props
  const detail: Array<[string, string]> = []
  detail.push([t('mcpFieldTransport'), server.transport])
  if (server.command !== undefined) detail.push([t('mcpFieldCommand'), server.command])
  if (server.args !== undefined && server.args.length > 0) detail.push([t('mcpFieldArgs'), joinArgs(server.args)])
  if (server.cwd !== undefined) detail.push([t('mcpFieldCwd'), server.cwd])
  if (server.url !== undefined) detail.push([t('mcpFieldUrl'), server.url])
  if (server.toolCallTimeoutMs !== undefined) detail.push([t('mcpFieldTimeout'), t('mcpSeconds', { count: Math.round(server.toolCallTimeoutMs / 1000) })])
  const envKeys = server.env === undefined ? [] : Object.keys(server.env)
  const headerKeys = server.headers === undefined ? [] : Object.keys(server.headers)
  return (
    <div>
      {detail.map(([label, value]) => (
        <div key={label} className={css.row}>
          <span className={css.title}>{label}</span>
          <span className={`${css.desc} ${css.mono}`}>{value}</span>
        </div>
      ))}
      {envKeys.length > 0 && (
        <div className={css.row}>
          <span className={css.title}>{t('mcpFieldEnv')}</span>
          <span className={`${css.desc} ${css.mono}`}>{envKeys.map(key => `${key}=${t('mcpMasked')}`).join('  ')}</span>
        </div>
      )}
      {headerKeys.length > 0 && (
        <div className={css.row}>
          <span className={css.title}>{t('mcpFieldHeaders')}</span>
          <span className={`${css.desc} ${css.mono}`}>{headerKeys.join('  ')}</span>
        </div>
      )}
    </div>
  )
}

const MASK = '••••'

function McpEditor(props: { group: McpGroup; server: McpServerRow; onDone: (saved: boolean) => void }) {
  const { group, server, onDone } = props
  const [serverName, setServerName] = useState(server.serverName)
  const [transport, setTransport] = useState(server.transport)
  const [command, setCommand] = useState(server.command ?? '')
  const originalArgs = server.args !== undefined ? JSON.stringify(server.args) : ''
  const originalEnv = server.env !== undefined ? JSON.stringify(server.env, null, 2) : ''
  const [argsText, setArgsText] = useState(originalArgs)
  const [envText, setEnvText] = useState(originalEnv)
  const [url, setUrl] = useState(server.url ?? '')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const save = (): void => {
    setError(null)
    let args: string[] | null = null
    if (transport === 'stdio' && argsText.trim() !== '') {
      try {
        const value: unknown = JSON.parse(argsText)
        if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new Error('invalid-args')
        args = value
      } catch {
        setError('args 必须是 JSON 数组，例如 ["-y","@x/mcp"]')
        return
      }
    }
    let env: Record<string, string> | null = null
    if (transport === 'stdio' && envText.trim() !== '') {
      try {
        const value: unknown = JSON.parse(envText)
        if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.values(value).every(item => typeof item === 'string')) throw new Error('invalid-env')
        env = value as Record<string, string>
      } catch {
        setError('env 必须是 JSON 对象，例如 {"KEY":"value"}')
        return
      }
    }
    // 暂不清除切换传输前的字段；只发送当前传输方式中明确修改的字段。
    setSaving(true)
    api.mcpSave(group.path, server.rowId, server.serverName, {
      ...(serverName !== server.serverName ? { serverName } : {}),
      ...(transport !== server.transport ? { transport } : {}),
      ...(transport === 'stdio' && command !== (server.command ?? '') ? { command } : {}),
      ...(transport === 'stdio' && argsText !== originalArgs ? { args } : {}),
      ...(transport === 'stdio' && envText !== originalEnv ? { env } : {}),
      ...(transport === 'streamable-http' && url !== (server.url ?? '') ? { url } : {}),
    }, presetOf(group))
      .then(() => { onDone(true) })
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : String(caught))
        setSaving(false)
      })
  }

  return (
    <div className={css.editor}>
      <div className={css.field}>
        <span className={css.fieldLabel}>serverName</span>
        <input className={css.input} value={serverName} onChange={event => { setServerName(event.currentTarget.value) }} />
      </div>
      <div className={css.field}>
        <span className={css.fieldLabel}>transport</span>
        <select className={css.input} value={transport} onChange={event => { setTransport(event.currentTarget.value as McpServerRow['transport']) }}>
          <option value="stdio">stdio</option>
          <option value="streamable-http">streamable-http</option>
          {transport === 'unknown' && <option value="unknown" disabled>—</option>}
        </select>
      </div>
      {transport === 'stdio' && <><div className={css.field}>
        <span className={css.fieldLabel}>command</span>
        <input className={`${css.input} ${css.textareaMono}`} value={command} onChange={event => { setCommand(event.currentTarget.value) }} />
      </div>
      <div className={css.field}>
        <span className={css.fieldLabel}>args（JSON 数组）</span>
        <textarea className={`${css.textarea} ${css.textareaMono}`} value={argsText} onChange={event => { setArgsText(event.currentTarget.value) }} />
      </div>
      <div className={css.field}>
        <span className={css.fieldLabel}>env（JSON 对象，{MASK} 保留原值）</span>
        <textarea className={`${css.textarea} ${css.textareaMono}`} style={{ minHeight: 80 }} value={envText} onChange={event => { setEnvText(event.currentTarget.value) }} />
      </div></>}
      {transport === 'streamable-http' && <div className={css.field}>
        <span className={css.fieldLabel}>url</span>
        <input className={`${css.input} ${css.textareaMono}`} value={url} onChange={event => { setUrl(event.currentTarget.value) }} />
      </div>}
      {error !== null && <div className={css.error} role="alert">{error}</div>}
      <div className={css.editorActions}>
        <button type="button" className={css.button} onClick={() => { onDone(false) }}>取消</button>
        <button type="button" className={`${css.button} ${css.buttonPrimary}`} disabled={saving || transport === 'unknown'} onClick={save}>保存</button>
      </div>
    </div>
  )
}

export function McpSection(_props: { ctx: Context }) {
  const [groups, setGroups] = useState<McpGroup[] | null>(null)
  const [managed, setManaged] = useState<McpList['managed']>([])
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<Set<string>>(new Set())
  const [applying, setApplying] = useState<Set<string>>(new Set())
  const [notice, setNotice] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)

  const load = (): void => {
    setError(null)
    api.mcpList()
      .then(result => { setGroups(result.groups); setManaged(result.managed) })
      .catch((caught: unknown) => {
        setError(`${t('mcpLoadFailed')}: ${caught instanceof Error ? caught.message : String(caught)}`)
      })
  }

  useEffect(load, [])

  // The settle poll outlives a toggle by design; stop it when the tab unmounts.
  const disposed = useRef(false)
  useEffect(() => {
    disposed.current = false
    return () => { disposed.current = true }
  }, [])

  // One group may declare the same server name twice; the row id disambiguates.
  const keyOf = (group: McpGroup, server: McpServerRow): string => `${groupKey(group)}::${server.rowId ?? server.serverName}`

  /**
   * Keep re-reading the list while a just-toggled server runs through the hot
   * reload. Without this the page showed the pre-reload state ("not active")
   * for a server that was in fact connecting, and only a manual refresh
   * corrected it.
   */
  const pollUntilSettled = (group: McpGroup, server: McpServerRow, enabled: boolean): void => {
    const key = keyOf(group, server)
    const deadline = Date.now() + TOGGLE_POLL_TIMEOUT_MS
    setApplying(prev => new Set(prev).add(key))
    const step = async (): Promise<void> => {
      if (disposed.current) return
      const result = await api.mcpList().catch(() => undefined)
      if (disposed.current) return
      if (result !== undefined) { setGroups(result.groups); setManaged(result.managed) }
      const row = result?.groups
        .find(item => groupKey(item) === groupKey(group))
        ?.servers.find(candidate => sameRow(candidate, server))
      const settled = result !== undefined && (row === undefined
        || (row.disabled === !enabled && (row.runtime.probe !== 'global' || row.runtime.mounted === enabled)))
      if (settled || Date.now() >= deadline) {
        setApplying(prev => {
          const next = new Set(prev)
          next.delete(key)
          return next
        })
        return
      }
      window.setTimeout(() => { void step() }, TOGGLE_POLL_INTERVAL_MS)
    }
    window.setTimeout(() => { void step() }, TOGGLE_POLL_INTERVAL_MS)
  }

  const toggle = (group: McpGroup, server: McpServerRow, next: boolean): void => {
    const key = keyOf(group, server)
    if (busy.has(key)) return
    setNotice(null)
    // Optimistic update.
    setGroups(prev => prev === null ? prev : prev.map(g => (
      groupKey(g) === groupKey(group)
        ? { ...g, servers: g.servers.map(s => sameRow(s, server) ? { ...s, disabled: !next } : s) }
        : g
    )))
    setBusy(prev => new Set(prev).add(key))
    api.mcpSetEnabled(group.path, server.rowId, server.serverName, next, presetOf(group))
      .then(result => {
        setNotice(result.takesEffect === 'new-session' ? t('mcpTakesEffectNewSession') : t('mcpTakesEffectLive'))
        // Re-read until the hot reload settles, then adopt the authoritative status.
        pollUntilSettled(group, server, next)
      })
      .catch((caught: unknown) => {
        setNotice(`${t('mcpToggleFailed')}: ${caught instanceof BasicsApiError ? caught.message : caught instanceof Error ? caught.message : String(caught)}`)
        // Revert.
        setGroups(prev => prev === null ? prev : prev.map(g => (
          groupKey(g) === groupKey(group)
            ? { ...g, servers: g.servers.map(s => sameRow(s, server) ? { ...s, disabled: server.disabled } : s) }
            : g
        )))
      })
      .finally(() => {
        setBusy(prev => {
          const next = new Set(prev)
          next.delete(key)
          return next
        })
      })
  }

  const flipExpanded = (key: string): void => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  if (groups === null && error === null) {
    return <div className={css.empty}>{t('loading')}</div>
  }
  if (error !== null) {
    return (
      <div className={css.error} role="alert">
        {error}
        <div style={{ marginTop: 8 }}>
          <button type="button" className={css.button} onClick={load}>{t('retry')}</button>
        </div>
      </div>
    )
  }

  return (
    <>
      <p className={css.intro}>{t('mcpIntro')}</p>
      <p className={css.intro}>{t('mcpNoProject')}</p>
      {notice !== null && <div className={css.pill}>{notice}</div>}
      {groups !== null && groups.length === 0 && managed.length === 0 && <div className={css.empty}>{t('empty')}</div>}
      {managed.length > 0 && (
        <div className={css.group}>
          <div className={css.groupHeading}><span>{t('mcpManaged')}</span><span className={css.badge}>{t('mcpReadOnly')}</span></div>
          <p className={css.intro}>{t('mcpManagedHint')}</p>
          {managed.map(server => (
            <div key={server.name} className={css.row}>
              <StatusDot kind={server.state === 'connected' ? 'connected' : server.state === 'disabled' ? 'disabled' : 'enabled'} />
              <span className={css.title}>{server.name}</span>
              <span className={css.desc}>{t(MANAGED_LABELS[server.state])}{server.toolCount !== undefined && ` · ${t('mcpTools', { count: server.toolCount })}`}</span>
            </div>
          ))}
        </div>
      )}
      {groups !== null && groups.length > 0 && groups.every(group => group.scope === 'profile') && (
        <div className={css.pill}>{t('mcpNoPresetServers')}</div>
      )}
      {groups?.map(group => (
        <div key={groupKey(group)} className={css.group}>
          <div className={css.groupHeading}>
            <span>{scopeLabel(group)}</span>
            {group.readOnly && <span className={css.badge}>{t('mcpReadOnly')}</span>}
            <span className={css.count}>{group.servers.length}</span>
          </div>
          {group.path !== '' && <div className={`${css.groupSub} ${css.mono}`}>{group.path}</div>}
          {group.servers.map(server => {
            const key = keyOf(group, server)
            const status = applying.has(key) ? { kind: 'enabled' as const, text: t('mcpApplying') } : statusOf(server)
            const isOpen = expanded.has(key)
            return (
              <div key={key}>
                <div className={css.row}>
                  <StatusDot kind={status.kind} />
                  <span className={css.rowText}>
                    <span className={css.title}>{server.serverName}</span>
                    <span className={css.desc}>{status.text}</span>
                  </span>
                  <span className={css.badge}>{server.transport}</span>
                  <button
                    type="button"
                    className={css.button}
                    aria-expanded={isOpen}
                    onClick={() => { flipExpanded(key) }}
                  >
                    {isOpen ? '−' : '+'}
                  </button>
                  <Toggle
                    label={t('mcpToggle')}
                    checked={!server.disabled}
                    disabled={!server.editable || busy.has(key) || applying.has(key)}
                    onChange={next => { toggle(group, server, next) }}
                  />
                </div>
                {isOpen && (editing === key ? (
                  <McpEditor
                    group={group}
                    server={server}
                    onDone={saved => {
                      setEditing(null)
                      if (saved) load()
                    }}
                  />
                ) : (
                  <>
                    <ServerConfig server={server} />
                    <button
                      type="button"
                      className={css.button}
                      disabled={!server.editable}
                      onClick={() => { setEditing(key) }}
                    >
                      编辑配置
                    </button>
                  </>
                ))}
              </div>
            )
          })}
        </div>
      ))}
    </>
  )
}
