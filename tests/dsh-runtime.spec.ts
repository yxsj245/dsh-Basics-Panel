/** 在指定的真实 DSH 安装上验证宿主契约；不读取用户凭据或启动替代 GUI。 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { registerArchived } from '../src/features/archived/archived-service.ts'
import { resolveBasicsConfig } from '../src/config.ts'
import * as basics from '../src/index.ts'
import type { BasicsStoredSession, Context } from '../src/context-types.ts'

const runtimeRoot = process.env.DSH_RUNTIME_NODE_MODULES
const load = (name: string) => import(pathToFileURL(join(runtimeRoot!, '@deepseek-ai', name, 'lib', 'index.js')).href)

interface RuntimeFiber {
  await(): Promise<unknown>
  dispose(): Promise<void>
}

interface RuntimeContext {
  webServer: { getOrigin(): string }
  plugin(plugin: unknown, config?: unknown): RuntimeFiber
  emit(target: unknown, event: string, ...args: unknown[]): void
  provide(name: string, value: unknown): void
  get(name: string): unknown
}

const suite = runtimeRoot ? describe : describe.skip
if (!runtimeRoot) console.warn('[dsh-runtime] 未指定 DSH_RUNTIME_NODE_MODULES，真实宿主测试跳过。')

suite('DSH 真实宿主兼容契约', () => {
  it('继承真实 WebServer 与 Token Provider 准入，拒绝来源错误和无效 Cookie', async () => {
    const [{ Context: RealContext }, webServer, connection, token] = await Promise.all([
      load('cordis'), load('dsh-host-webserver'), load('dsh-client-connection'), load('dsh-host-authentication-token'),
    ])
    const root = new RealContext() as RuntimeContext
    const fibers: RuntimeFiber[] = []
    const mount = async (plugin: unknown, config?: unknown) => {
      const fiber = root.plugin(plugin, config)
      fibers.push(fiber)
      await fiber.await()
      return fiber
    }
    const credentials = new Map<string, unknown>()
    // 真实 Token 生成和验证 Cookie，签名密钥与登录账本各用自己的内存记录。
    root.provide('credentials', {
      readRecord: async (key: string) => credentials.get(key),
      modifyRecord: async (key: string, update: (current: unknown) => Promise<unknown>) => {
        const next = await update(credentials.get(key))
        if (next !== undefined) credentials.set(key, next)
        return credentials.get(key)
      },
    })
    root.provide('sessions', { get: () => undefined })
    let reads = 0
    root.provide('skills', { snapshot: async () => { reads++; return { skills: [], complete: true } } })
    try {
      await mount(webServer.default, { host: '127.0.0.1', port: 0, compression: 'none' })
      const plugin = await mount(basics)
      const origin = root.webServer.getOrigin()
      const call = (headers?: Record<string, string>, body = '{invalid') => fetch(`${origin}/basics/api/skills.list`, {
        method: 'POST', headers, body, signal: AbortSignal.timeout(2000),
      })
      expect((await call()).status).toBe(503)
      await mount(connection)
      await mount(token)
      expect((await call()).status).toBe(401)
      // fetch 会重写 Host；用 node:http 发送测试所需的原始请求头。
      const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(`${origin}/basics/api/skills.list`, {
          method: 'POST', headers: { host: 'invalid.example' }, signal: AbortSignal.timeout(2000),
        }, res => { res.resume(); resolve(res.statusCode) })
        req.on('error', reject)
        req.end()
      })
      expect(badHostStatus).toBe(403)
      expect((await call({ origin: 'http://invalid.example' })).status).toBe(403)

      const entries: { url: string }[] = []
      root.emit(root.webServer, 'webserver/entry-url', origin, entries)
      expect(entries).toHaveLength(1)
      const login = await fetch(entries[0]!.url, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
      expect(login.status).toBe(303)
      const cookie = login.headers.get('set-cookie')?.split(';')[0]
      expect(Boolean(cookie)).toBe(true)
      expect((await call({ cookie: `${cookie}tampered` })).status).toBe(401)
      expect(reads).toBe(0)
      const response = await call({ cookie: cookie! }, '{}')
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ ok: true, value: { groups: [], complete: true } })
      expect(reads).toBe(1)
      await plugin.dispose()
      expect((await call({ cookie: cookie! }, '{}')).status).toBe(404)
    } finally {
      for (const fiber of fibers.reverse()) await fiber.dispose()
    }
  }, 10_000)

  it('真实 JSONL 的未物化会话保持归档，物化关闭后按宿主位置删除临时产物', async () => {
    const [{ Context: RealContext }, jsonl, { SESSION_FORMAT_VERSION }] = await Promise.all([
      load('cordis'), load('dsh-session-persistence-jsonl'), load('dsh-session'),
    ])
    const directory = await mkdtemp(join(tmpdir(), 'basics-real-jsonl-'))
    const root = new RealContext() as RuntimeContext
    const fiber = root.plugin(jsonl, { root: directory, compression: 'none' })
    let handle: { flush(): Promise<void>; close(): Promise<void> } | undefined
    try {
      await fiber.await()
      const persistence = root.get('sessionPersistence') as {
        create(header: unknown): Promise<{ flush(): Promise<void>; close(): Promise<void> }>
        list(): Promise<BasicsStoredSession[]>
      }
      const id = `session-${randomUUID()}`
      handle = await persistence.create({ id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), cwd: directory, isSeeded: false })
      let archivedIds = [id]
      const registry = {
        get archivedSessionIds() { return archivedIds }, list: () => [],
        unarchiveSession: async (removed: string) => { archivedIds = archivedIds.filter(item => item !== removed) },
      }
      const ctx = {
        get: (name: string) => name === 'sessionPersistence' ? persistence : name === 'workspaceRegistry' ? registry : undefined,
        sessions: { get: () => undefined },
      } as unknown as Context
      const api = registerArchived({ ctx, resolved: resolveBasicsConfig({ sessionsRoot: directory }), sessionCwdOf: () => directory })
      expect((await persistence.list())[0]?.location).toBeUndefined()
      expect(await api['archived.delete']!({ ids: [id] })).toMatchObject({ changed: [], archivedIds: [id] })
      await handle.flush()
      await handle.close()
      handle = undefined
      const location = (await persistence.list())[0]?.location
      expect(location?.kind).toBe('jsonl')
      expect((await stat(location!.path!)).isFile()).toBe(true)
      expect(await api['archived.delete']!({ ids: [id] })).toMatchObject({ changed: [id], archivedIds: [] })
      await expect(stat(location!.path!)).rejects.toThrow()
    } finally {
      await handle?.close()
      await fiber.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  }, 10_000)

  it('两个 manifest 与当前宿主的兼容门禁一致', async () => {
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    const legacy = JSON.parse(await readFile(new URL('../dsh.plugin.json', import.meta.url), 'utf8'))
    const { evaluatePluginCompatibility } = await load('dsh-app-boot')
    const runtimePackage = JSON.parse(await readFile(join(runtimeRoot!, '@deepseek-ai/dsh/package.json'), 'utf8'))
    expect(evaluatePluginCompatibility(packageJson, {}, runtimePackage.version)).toBeUndefined()
    expect(evaluatePluginCompatibility(packageJson, {}, '0.2.2-rc.1')).toBeDefined()
    expect(evaluatePluginCompatibility(packageJson, {}, '0.3.0-rc.1')).toBeDefined()
    expect(evaluatePluginCompatibility(packageJson, {}, '0.3.0-rc.2')).toBeUndefined()
    expect(evaluatePluginCompatibility(packageJson, {}, '0.4.0-alpha.3')).toBeDefined()
    expect(evaluatePluginCompatibility(packageJson, {}, '0.4.0-rc.1')).toBeUndefined()
    expect(evaluatePluginCompatibility(packageJson, {}, '0.5.0-rc.1')).toBeDefined()
    expect(legacy.version).toBe(packageJson.version)
    expect(legacy.engines.dsh).toBe(packageJson.engines.dsh)
  })
})
