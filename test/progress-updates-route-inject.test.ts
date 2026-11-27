import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { installProgressUpdates, resolveProgressUpdatesSettings } from '../src/host/progress-updates/index.ts'
import { PROGRESS_UPDATES_PATH } from '../src/host/progress-updates/routes.ts'

/**
 * 回归：右侧面板一直是空态。
 *
 * 根因是读取路由只在 apply 时用 `ctx.get('webServer')` 读一次：宿主里 webServer
 * 比本插件晚上线时那一刻读到 undefined，路由就再也不会注册，浏览器拿到网关兜底的
 * 404，客户端把失败吞掉、面板显示「还没有进展更新」。改成 `ctx.inject` 延迟注入后，
 * 服务什么时候上线都能补上。这里用真实的 Cordis，让服务在插件挂载之后才上线。
 */

type RouteLike = { path: string, handler: (req: unknown, res: unknown) => void }

/** 等 Cordis 把延迟注入的回调跑完。 */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20))

describe('读取路由：webServer 晚于插件上线', () => {
  it('服务后上线也会补注册路由', async () => {
    const ctx = new Context() as unknown as { provide(name: string): void, set(name: string, value: unknown): void }
    const dispose = installProgressUpdates(ctx as never, { settings: () => resolveProgressUpdatesSettings({}) })
    const routes: string[] = []
    ctx.provide('webServer')
    ctx.set('webServer', { register: (route: RouteLike) => { routes.push(route.path); return () => undefined } })
    await settle()
    expect(routes).toEqual([PROGRESS_UPDATES_PATH])
    dispose()
  })

  it('投影单元同样等 sessionProjections 上线再登记', async () => {
    const ctx = new Context() as unknown as { provide(name: string): void, set(name: string, value: unknown): void }
    const dispose = installProgressUpdates(ctx as never, { settings: () => resolveProgressUpdatesSettings({}) })
    const keys: string[] = []
    ctx.provide('sessionProjections')
    ctx.set('sessionProjections', { register: (definition: { key: string }) => { keys.push(definition.key); return () => undefined } })
    await settle()
    expect(keys).toEqual(['progressUpdates'])
    dispose()
  })
})

function invokeRoute(route: RouteLike, headers: Record<string, string>, remoteAddress = '127.0.0.1') {
  let status = 0
  let body = ''
  const res = {
    writeHead: (code: number) => { status = code; return res },
    end: (chunk: string) => { body = chunk },
  }
  route.handler({
    url: PROGRESS_UPDATES_PATH + '?session=s1',
    method: 'GET',
    socket: { remoteAddress },
    headers,
  }, res)
  return { status, body: JSON.parse(body) as Record<string, unknown> }
}

describe('路由鉴权：接入宿主 connection.requestRejection', () => {
  it('connection.requestRejection 返回 undefined 时放行公网可信域名请求', async () => {
    const ctx = new Context() as unknown as { provide(name: string): void, set(name: string, value: unknown): void }
    const dispose = installProgressUpdates(ctx as never, { settings: () => resolveProgressUpdatesSettings({}) })
    let registered: RouteLike | undefined
    ctx.provide('connection')
    ctx.set('connection', { requestRejection: () => undefined })
    ctx.provide('webServer')
    ctx.set('webServer', { register: (route: RouteLike) => { registered = route; return () => undefined } })
    await settle()
    expect(registered).toBeDefined()
    const out = invokeRoute(registered!, { host: 'dsh-win.xylt-space.top' }, '203.0.113.10')
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ updates: [] })
    dispose()
  })

  it('connection.requestRejection 返回 401/403 时对应拦截', async () => {
    const ctx = new Context() as unknown as { provide(name: string): void, set(name: string, value: unknown): void }
    const dispose = installProgressUpdates(ctx as never, { settings: () => resolveProgressUpdatesSettings({}) })
    let registered: RouteLike | undefined
    let rejection: 401 | 403 | undefined = 401
    ctx.provide('connection')
    ctx.set('connection', { requestRejection: () => rejection })
    ctx.provide('webServer')
    ctx.set('webServer', { register: (route: RouteLike) => { registered = route; return () => undefined } })
    await settle()

    const r401 = invokeRoute(registered!, { host: 'dsh-win.xylt-space.top' }, '203.0.113.10')
    expect(r401.status).toBe(401)
    expect(r401.body).toEqual({ ok: false, error: 'unauthorized' })

    rejection = 403
    const r403 = invokeRoute(registered!, { host: 'evil.example.com' }, '203.0.113.10')
    expect(r403.status).toBe(403)
    expect(r403.body).toEqual({ ok: false, error: 'forbidden' })
    dispose()
  })

  it('无 connection 服务时保持原有 loopback 防护', async () => {
    const ctx = new Context() as unknown as { provide(name: string): void, set(name: string, value: unknown): void }
    const dispose = installProgressUpdates(ctx as never, { settings: () => resolveProgressUpdatesSettings({}) })
    let registered: RouteLike | undefined
    ctx.provide('webServer')
    ctx.set('webServer', { register: (route: RouteLike) => { registered = route; return () => undefined } })
    await settle()

    const nonLoopback = invokeRoute(registered!, { host: 'dsh-win.xylt-space.top' }, '203.0.113.10')
    expect(nonLoopback.status).toBe(403)
    expect(nonLoopback.body).toEqual({ ok: false, error: 'forbidden: loopback-only' })

    const loopback = invokeRoute(registered!, { host: '127.0.0.1:49416' }, '127.0.0.1')
    expect(loopback.status).toBe(200)
    expect(loopback.body).toEqual({ updates: [] })
    dispose()
  })
})
