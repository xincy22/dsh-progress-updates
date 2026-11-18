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
