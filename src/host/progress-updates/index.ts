/**
 * 「进展更新」宿主半边在本插件里的挂载点。
 *
 * 复刻 Kimi Code 的「进展更新」特性：agent 在多步任务中通过一个**不结束回合**的
 * 工具主动向用户汇报进展。本文件挂四样东西：
 *
 * 1. `progress_update` 工具（tools 服务）；
 * 2. 系统提示词引导（systemPrompt 服务，文本用函数形式，开关关闭时返回空串，
 *    因此设置改动立刻生效、无需重启会话）；
 * 3. `tools/post-execute` 上的催促（默认连续 8 轮**且**超过 3 分钟无进展）：给模型
 *    追加一条提醒（additionalContexts）；
 * 4. `GET /api/dsh-progress-updates/updates` 只读路由 —— 浏览器半边唯一的取数通道。
 *
 * 另外登记一个**会话投影**（`./projection.ts`），把日志里的 `progress_update`
 * 调用折叠成进展。日志是唯一真源：进程内的 `stores` 一重启就没了，而投影是照着
 * 已持久化的事件折出来的，重开对话、刷新页面、宿主重启之后照样读得回来。
 * `stores` 因此降级成两件今天必须留着的事 —— 催促计数，以及投影服务缺席时的
 * 降级路径。
 *
 * **可选服务一律走 `ctx.get()`**：Cordis 里没写进 `inject` 的服务名不能直接当
 * 属性读，否则 apply 当场抛 `cannot get property "..." without inject`，整个插件
 * 降级。`sessions`、`sessionProjections`、`systemPrompt`、`webServer` 在本插件
 * 的 inject 里都没有（前者随 harness 是否装 agent-loop 而定，后者的能力由本模块
 * 自己探测），所以它们必须是**调用时**的可选读取，缺了就退化成更弱的实现，而不是
 * 让插件挂不上。
 *
 * @module dsh-progress-updates/host/progress-updates
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  counterSessionIdOf,
  createNudgeContext,
  stepKeyOf,
  type NudgeAgent,
  type NudgeSessionLookup,
  type TurnBoundaryLookup,
} from './nudge.ts'
import {
  PROGRESS_SECTION_NAME,
  PROGRESS_SECTION_ORDER,
  PROGRESS_UPDATE_LANGUAGES,
  createLanguageNotice,
  progressSectionText,
  resolveLanguageNotice,
  type ProgressUpdateLanguage,
} from './prompt.ts'
import type { IncomingMessage } from 'node:http'
import {
  mergeProjectedUpdates,
  progressUpdatesProjection,
  readProjectedUpdates,
  type ProjectionHandleLike,
  type SessionProjectionServiceLike,
} from './projection.ts'
import { makeProgressUpdatesRoute, type ProgressUpdatesReader } from './routes.ts'
import {
  NUDGE_MIN_INTERVAL_MS,
  NUDGE_THRESHOLD,
  createProgressUpdateStore,
  shouldNudgeTimed,
  type ProgressUpdate,
  type ProgressUpdateStore,
} from './store.ts'
import { NOTIFY_USER_TOOL, createProgressUpdateTool } from './tool.ts'

/** 一次挂载读到的有效设置（由主入口每次重新解析活引用后交进来）。 */
export interface ProgressUpdatesSettings {
  /** 总开关。 */
  enabled: boolean
  /** 催促开关：关闭后只保留工具与提示词，不再注入提醒（也不计数）。 */
  nudge: boolean
  /** 催促阈值：连续多少轮带工具调用却没有进展更新就提醒一次。 */
  nudgeThreshold: number
  /** 催促时间下限（毫秒）：距离上次进展或催促至少间隔这么久才提醒。 */
  nudgeMinIntervalMs?: number
  /** 进展更新的输出语言（只管标题与正文，不影响提示词本身的语言）。 */
  language: ProgressUpdateLanguage
}

/**
 * 设置字段在运行时可能是活引用（volatile）或普通值（手工构造的上下文、测试）。
 *
 * loader 把声明为 `volatile()` 的字段解析成一个 `{ get() }` 活引用，设置保存时
 * 就地写新值并广播 `loader/volatile-update`，**不**重挂插件行；所以这里必须能
 * 跟着引用读到当前值，而不是拿到一份快照。
 */
interface ConfigRef<T> {
  /** 读取当前已提交的值。 */
  get(): T | undefined
}

/** 一个配置字段：活引用或普通值。 */
export type ProgressUpdatesConfigField<T> = ConfigRef<T> | T | undefined

/** 主入口交给本模块的配置形状（只取本模块认识的字段）。 */
export interface ProgressUpdatesConfigFields {
  /** 总开关字段。 */
  progressUpdates?: ProgressUpdatesConfigField<boolean>
  /** 催促开关字段。 */
  progressUpdatesNudge?: ProgressUpdatesConfigField<boolean>
  /** 催促阈值得字段。 */
  progressUpdatesNudgeThreshold?: ProgressUpdatesConfigField<number>
  /** 催促时间间隔（秒）字段。 */
  progressUpdatesNudgeIntervalSec?: ProgressUpdatesConfigField<number>
  /** 输出语言字段。 */
  progressUpdatesLanguage?: ProgressUpdatesConfigField<ProgressUpdateLanguage>
}

/**
 * 读取一个配置字段，沿着 volatile 活引用取当前值。
 * @param field - 字段本身。
 * @returns 当前值，或字段缺失时的 undefined。
 */
export function readProgressConfigField<T>(field: ProgressUpdatesConfigField<T>): T | undefined {
  if (field === undefined || field === null) return undefined
  if (typeof field === 'object' && typeof (field as ConfigRef<T>).get === 'function') {
    return (field as ConfigRef<T>).get()
  }
  return field as T
}

/**
 * 解析一次读取的有效设置：每次调用都重读活引用，因此设置保存后立刻生效。
 * @param config - 主入口收到的插件配置（活引用或普通值）。
 * @returns 生效的开关与催促阈值。
 */
export function resolveProgressUpdatesSettings(config?: ProgressUpdatesConfigFields): ProgressUpdatesSettings {
  const enabled = readProgressConfigField(config?.progressUpdates)
  const nudge = readProgressConfigField(config?.progressUpdatesNudge)
  const threshold = readProgressConfigField(config?.progressUpdatesNudgeThreshold)
  const intervalSec = readProgressConfigField(config?.progressUpdatesNudgeIntervalSec)
  const language = readProgressConfigField(config?.progressUpdatesLanguage)
  return {
    enabled: enabled !== false,
    // 缺省 = 开着（与 Config schema 的默认值一致）：老配置里没有这个字段。
    nudge: nudge !== false,
    // 缺省就是 store 里那个冻结的 NUDGE_THRESHOLD（8），两处永远不会漂移。
    nudgeThreshold: typeof threshold === 'number' && Number.isSafeInteger(threshold) && threshold > 0
      ? threshold
      : NUDGE_THRESHOLD,
    nudgeMinIntervalMs: typeof intervalSec === 'number' && Number.isFinite(intervalSec) && intervalSec >= 0
      ? Math.round(intervalSec * 1000)
      : NUDGE_MIN_INTERVAL_MS,
    // 白名单校验：配置里写了个不认识的字符串，等于没写（按 auto 处理），
    // 而不是把这串东西原样拼进提示词。
    language: language !== undefined && PROGRESS_UPDATE_LANGUAGES.includes(language) ? language : 'auto',
  }
}

/** 挂载选项。 */
export interface ProgressUpdatesOptions {
  /**
   * 读取当前设置。
   *
   * 必须是**函数**：loader 会把 volatile 字段替换成活引用，设置保存时就地写新值
   * 而不重挂插件行，所以每次用到设置都要重读一次；apply 时求值一次就存下来的
   * 写法会让开关在会话中途失效。
   */
  settings: () => ProgressUpdatesSettings
  /**
   * 当前时刻（Unix 毫秒）；缺省 `Date.now`。
   *
   * 催促的时间下限（{@link NUDGE_MIN_INTERVAL_MS}）必须能被确定地跨过，测试里
   * 「过了 3 分钟」不该真的等 3 分钟，所以时钟是注入点而不是直接读全局。
   */
  now?: () => number
}

/** 本模块读得到的宿主上下文（Cordis Context 结构上满足；测试可用假对象）。 */
export interface ProgressUpdatesContext {
  /** Cordis 的副作用登记：回调返回的 disposer 会随插件卸载执行。 */
  effect?<T>(execute: () => T, label?: string): unknown
  /** Cordis 的事件总线。 */
  on?(event: string, listener: (...args: never[]) => unknown): () => void
  /** 服务查找：**调用时**读可选服务，不触发 inject 断言。 */
  get?(name: string): unknown
  /**
   * Cordis 的延迟注入：服务上线时才调用回调，服务下线时随回调里的 effect 一起撤掉。
   *
   * 只靠 `get()` 在 apply 时读一次不够：`webServer` 这类服务可能比本插件晚上线，
   * 那一刻读到 undefined 就再也不会补注册（面板一直空着就是这么来的）。
   */
  inject?(deps: readonly string[], callback: (scope: ProgressUpdatesContext) => void): unknown
}

/** 工具注册面。 */
interface ToolsService {
  register(tool: ToolDefinition): () => void
}

/** 提示词分节注册面。 */
interface SystemPromptService {
  section(section: { name: string, order: number, text: () => string }): () => void
}

/** 只读路由注册面。 */
interface WebServerService {
  register(route: WebRoute): () => void
}

/** 宿主连接鉴权面（可选，复用 trustedHosts + bindHost + loopback + 签名 Cookie）。 */
interface ConnectionServiceLike {
  requestRejection?(request: IncomingMessage): 401 | 403 | undefined
}

/** 日志面（可选）。 */
interface LoggerService {
  warn(message: string): void
}

/** pre-step 事件的载荷里本模块会读的部分。 */
interface PreStepPayloadLike {
  /** 本步的 agent。 */
  agent?: unknown
  /** 取消信号。 */
  signal?: { aborted?: boolean }
}

/** 一条 pre-step 决策里本模块会读的部分。 */
interface PreStepDecisionLike {
  /** enter / reject。 */
  kind?: string
  /** 本步的输入消息。 */
  messages?: unknown[]
}

/**
 * 判断一个值是不是普通对象。
 * @param value - 任意值。
 * @returns 是非 null 的对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 会话服务里本模块会读的部分（结构化类型，不绑定具体 SDK 版本）。
 *
 * 比 `nudge.ts` 的 {@link NudgeSessionLookup} 多两样：`get` 交出**会话对象**
 * （投影要拿它当入参，而不只是读 `header`），`list` 交出活跃会话，用来把子孙
 * 找回来。两个成员都按可选声明：少哪个就少一条路径，而不是让插件挂不上。
 */
interface SessionsLookup {
  /** 查一个活跃会话。 */
  get?(id: string): SessionLike | undefined
  /** 当前活跃的全部会话。 */
  list?(): readonly SessionLike[]
}

/** 一条会话记录里本模块会读的部分（投影按对象寻址，血缘按 header 走）。 */
interface SessionLike {
  /** 不可变元数据：id 与父会话。 */
  readonly header?: {
    readonly id?: unknown
    readonly parentSession?: unknown
  }
}

/** 血缘回溯的深度上限：与 `nudge.ts` 的 `counterSessionIdOf` 同一个数。 */
const LINEAGE_DEPTH_LIMIT = 16

/**
 * 找出一个会话的全部子孙（广度优先，只看 `sessions.list()` 里活跃的那些）。
 *
 * 重开对话之后历史子孙并不在 `list()` 里 —— 那时它们各自的进展本来就取不到，
 * 这里能做的只是把**当前活跃**的那几支合进来，剩下的等它们 attach。
 * @param rootId - 祖先会话 id。
 * @param sessions - 会话服务。
 * @returns 子孙会话（不含根自己），按发现顺序。
 */
function descendantSessionsOf(rootId: string, sessions: SessionsLookup): SessionLike[] {
  const list = sessions.list
  if (typeof list !== 'function') return []
  let all: readonly SessionLike[]
  try {
    all = list.call(sessions)
  } catch {
    return []
  }
  if (!Array.isArray(all) || all.length === 0) return []

  /** 父会话 id → 直接子会话。 */
  const childrenOf = new Map<string, SessionLike[]>()
  for (const session of all) {
    const parent = typeof session?.header?.parentSession === 'string' ? session.header.parentSession : undefined
    if (parent === undefined) continue
    const bucket = childrenOf.get(parent)
    if (bucket === undefined) childrenOf.set(parent, [session])
    else bucket.push(session)
  }

  const found: SessionLike[] = []
  const seen = new Set<string>([rootId])
  let frontier: string[] = [rootId]
  // 血缘深度天然有限；上限只是防一条损坏的日志把这里变成死循环。
  for (let depth = 0; depth < LINEAGE_DEPTH_LIMIT && frontier.length > 0; depth += 1) {
    const next: string[] = []
    for (const parentId of frontier) {
      for (const child of childrenOf.get(parentId) ?? []) {
        const childId = typeof child.header?.id === 'string' ? child.header.id : undefined
        // 没有 id 的会话进不了下一层，也去不了重；直接收进结果即可。
        if (childId !== undefined) {
          if (seen.has(childId)) continue
          seen.add(childId)
          next.push(childId)
        }
        found.push(child)
      }
    }
    frontier = next
  }
  return found
}

/**
 * 已挂载的模块登记表，走一个 global symbol：同一个包的两份模块实例（npm 拷贝与
 * 仓库 link）仍然共享一次判定，而重复注册同名工具或同名提示词分节会让宿主启动
 * 失败。
 */
const MOUNTED = Symbol.for('dsh-progress-updates.mounted-modules')

/** 本模块在登记表里的名字。 */
const MODULE_ID = 'progress-updates'

/**
 * 把一条催促挂到一个 post-execute 决策上，同时保住该决策原有的附加上下文。
 * @param decision - `next()` 交回来的决策。
 * @param context - 要追加的催促上下文。
 * @returns 追加后的决策（形状不变）。
 */
function withNudge(decision: PostToolDecision, context: UserMessage): PostToolDecision {
  const additionalContexts = [...decision.additionalContexts ?? [], context]
  if (decision.kind === 'block') {
    return { kind: 'block', feedback: decision.feedback, additionalContexts }
  }
  if (decision.value !== undefined) {
    return { kind: 'accept', value: decision.value, additionalContexts }
  }
  if (decision.content !== undefined) {
    return { kind: 'accept', content: decision.content, additionalContexts }
  }
  return { kind: 'accept', additionalContexts }
}

/**
 * 单实例守卫：本模块已挂载时放弃本次安装。
 * @param ctx - 宿主上下文。
 * @returns 释放函数（交出挂载权）；已经挂载过时返回 undefined。
 */
function claimMount(ctx: ProgressUpdatesContext): (() => void) | undefined {
  const registry = globalThis as { [MOUNTED]?: unknown }
  const existing = registry[MOUNTED]
  const mounted = existing instanceof Set ? existing as Set<string> : new Set<string>()
  if (existing !== mounted) registry[MOUNTED] = mounted
  if (mounted.has(MODULE_ID)) return undefined
  mounted.add(MODULE_ID)
  const release = (): void => { mounted.delete(MODULE_ID) }
  // 两条释放路径：调用方自己卸（返回值），以及整个上下文被拆掉时兜底。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => release, 'dsh-progress-updates: progress updates mount')
  }
  return release
}

/**
 * 挂载「进展更新」的宿主半边。
 * @param ctx - 宿主插件上下文。
 * @param options - 挂载选项（设置读取器）。
 * @returns 卸载函数；重复挂载时返回一个空操作。
 */
export function installProgressUpdates(ctx: ProgressUpdatesContext, options: ProgressUpdatesOptions): () => void {
  const release = claimMount(ctx)
  if (release === undefined) return () => undefined

  /** 每次调用重新读服务：宿主树可能在本模块挂载之后才 settle，读一次存下来会漏。 */
  const serviceOf = <T>(name: string): T | undefined => {
    const read = ctx.get
    return typeof read === 'function' ? read.call(ctx, name) as T | undefined : undefined
  }

  /** 登记一个副作用；上下文没有 effect 时立即执行（测试用假上下文）。 */
  const track = (execute: () => unknown, label: string): void => {
    if (typeof ctx.effect === 'function') ctx.effect(execute, label)
    else execute()
  }

  /** 延迟注入时拿到的 fiber，卸载时一并释放。 */
  const injectedFibers: unknown[] = []

  /**
   * 等一个可选服务上线再登记副作用；服务下线、重新上线时会跟着撤掉、重登。
   *
   * 上下文没有 `inject`（测试里的假上下文）时退回旧行为：apply 时读一次。
   * @param name - 服务名。
   * @param execute - 拿到服务后登记副作用，返回它的释放函数。
   * @param label - effect 标签。
   */
  const withService = <T>(name: string, execute: (service: T | undefined) => unknown, label: string): void => {
    const inject = ctx.inject
    if (typeof inject !== 'function') {
      track(() => execute(serviceOf<T>(name)), label)
      return
    }
    injectedFibers.push(inject.call(ctx, [name], (scope) => {
      const service = typeof scope.get === 'function' ? scope.get(name) as T | undefined : undefined
      if (typeof scope.effect === 'function') scope.effect(() => execute(service), label)
      else execute(service)
    }))
  }

  /** 会话查找表：够把子会话回溯到顶层祖先即可。 */
  const sessionsOf = (): NudgeSessionLookup | undefined => serviceOf<NudgeSessionLookup>('sessions')

  /** 会话投影服务：只用来读 turnBoundary，把同一个模型步里的多条工具结果合并成一轮。 */
  const projectionsOf = (): TurnBoundaryLookup | undefined => serviceOf<TurnBoundaryLookup>('sessionProjections')

  /**
   * 会话投影服务：登记/读取进展折叠。
   *
   * 与 {@link projectionsOf} 是同一个服务的两份结构化视图（`nudge` 那边只读
   * `turnBoundary`，这里读写进展键），分开写是为了让各自的类型面只声明自己真正
   * 用到的成员。服务缺席（老宿主、没装 agent-loop）时是 undefined。
   */
  const sessionProjectionsOf = (): SessionProjectionServiceLike | undefined =>
    serviceOf<SessionProjectionServiceLike>('sessionProjections')

  type ProjectionRegistrationState =
    | { kind: 'legacy' }
    | { kind: 'pending' }
    | { kind: 'ready'; handle: ProjectionHandleLike }
    | { kind: 'failed' }

  /** 当前投影登记状态：现代宿主返回 thenable 时在 pending/failed 窗口不回退 deprecated stateOf。 */
  let projectionState: ProjectionRegistrationState = { kind: 'legacy' }

  /**
   * 登记进展折叠单元。服务缺席时**安静跳过**：这是可选服务，缺了只是回到内存
   * 实现（今天的行为），不是一次安装失败。
   */
  withService<SessionProjectionServiceLike>('sessionProjections', (projections) => {
    if (typeof projections?.register !== 'function') {
      projectionState = { kind: 'legacy' }
      return () => {
        projectionState = { kind: 'legacy' }
      }
    }
    let disposed = false
    let localState: ProjectionRegistrationState = { kind: 'legacy' }
    try {
      const result = projections.register(progressUpdatesProjection())
      const isThenable =
        result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof (result as PromiseLike<unknown>).then === 'function'
      if (isThenable) {
        localState = { kind: 'pending' }
        projectionState = localState
        void Promise.resolve(result).then((handle) => {
          if (disposed) {
            if (typeof result !== 'function' && handle !== null && typeof handle === 'object' && typeof (handle as ProjectionHandleLike).dispose === 'function') {
              void Promise.resolve((handle as ProjectionHandleLike).dispose!()).catch(() => undefined)
            }
            return
          }
          if (handle !== null && typeof handle === 'object' && typeof (handle as ProjectionHandleLike).stateOf === 'function') {
            localState = { kind: 'ready', handle: handle as ProjectionHandleLike }
            projectionState = localState
          } else {
            localState = { kind: 'failed' }
            projectionState = localState
          }
        }).catch(() => {
          if (disposed) return
          localState = { kind: 'failed' }
          projectionState = localState
        })
      } else {
        localState = { kind: 'legacy' }
        projectionState = localState
      }
      return () => {
        disposed = true
        if (projectionState === localState) {
          projectionState = { kind: 'legacy' }
        }
        if (typeof result === 'function') return (result as () => unknown)()
        if (localState.kind === 'ready' && typeof localState.handle.dispose === 'function') {
          return localState.handle.dispose()
        }
        return undefined
      }
    } catch (error) {
      // 同一个键被另一份模块实例登记过、服务正在拆除：都只是"这次没登记上"。
      const failedState: ProjectionRegistrationState = { kind: 'failed' }
      localState = failedState
      projectionState = failedState
      serviceOf<LoggerService>('logger')?.warn(
        '[dsh-progress-updates] progress updates projection not registered: ' + String(error),
      )
      return () => {
        if (projectionState === failedState) {
          projectionState = { kind: 'legacy' }
        }
      }
    }
  }, 'dsh-progress-updates: progress update projection')

  /** 读当前时刻：设置与计数都按它走，测试可注入。 */
  const clock = (): number => options.now?.() ?? Date.now()

  /** 会话维度状态；键是计数会话 id（子会话已归并到顶层祖先）。 */
  const stores = new Map<string, ProgressUpdateStore>()

  /** 已经计过数的「步」：同一个模型步里的后续工具结果不再重复计数。 */
  const countedSteps = new Map<string, string>()

  /**
   * 取一个计数会话的 store，按需创建。
   * @param key - 计数会话 id。
   * @returns 该会话的 store。
   */
  const storeOf = (key: string): ProgressUpdateStore => {
    let store = stores.get(key)
    if (store === undefined) {
      store = createProgressUpdateStore(clock())
      stores.set(key, store)
    }
    return store
  }

  /**
   * 一次工具调用归属的计数会话 id。
   * @param exec - 工具执行上下文（或任意带 agent 的对象）。
   * @returns 计数会话 id；判定不出来时归入 `session` 这一桶。
   */
  const counterKeyOf = (exec: unknown): string =>
    counterSessionIdOf((exec as { agent?: NudgeAgent } | undefined)?.agent, sessionsOf()) ?? 'session'

  /**
   * 从会话日志折叠出来的进展 —— 面板的**首选**取数路径。
   *
   * 读三样东西，任缺其一就返回 undefined，让调用方回退到内存实现：
   * 会话服务、投影服务，以及"这个 id 对应的会话对象"。最后一件事在重开对话之后
   * 并不必然成立：`sessions` 里只有**活跃**会话，历史会话要等宿主 attach 上来
   * 才读得到 —— 那之前面板显示的是内存里那一份（通常为空），attach 之后同一个
   * 轮询请求就能读到完整历史。
   *
   * 合并范围是**整棵委派树**：今天的语义是一个子会话的进展归并到顶层祖先的桶里，
   * 折叠之后靠 `header.parentSession` 把子孙找回来（与 `nudge.ts` 的 lineage
   * 走法同一套，深度上限 16 是防一条损坏的日志把这里变成死循环），按 `at` 升序
   * 排 —— 子会话汇报的进展因此落在它真正发生的那个时间点上，而不是全排在最后。
   * @param sessionId - 浏览器问的会话 id。
   * @returns 合并后的进展；这条路径不可用时 undefined。
   */
  const projectionUpdatesOf = (sessionId: string): readonly ProgressUpdate[] | undefined => {
    if (sessionId === '') return undefined
    if (projectionState.kind === 'pending' || projectionState.kind === 'failed') return undefined
    const sessions = sessionsOf() as SessionsLookup | undefined
    if (sessions === undefined) return undefined
    const projections = sessionProjectionsOf()
    if (projections === undefined) return undefined

    let own: unknown
    try {
      own = sessions.get?.(sessionId)
    } catch {
      return undefined
    }
    if (own === undefined) return undefined
    const handle = projectionState.kind === 'ready' ? projectionState.handle : undefined
    const updates = readProjectedUpdates(projections, own, handle)
    if (updates === undefined) return undefined

    const lists: (readonly ProgressUpdate[])[] = [updates]
    for (const child of descendantSessionsOf(sessionId, sessions)) {
      // 单个子孙读不起来只是少一份历史，不该让整次读取降级。
      const childUpdates = readProjectedUpdates(projections, child, handle)
      if (childUpdates !== undefined) lists.push(childUpdates)
    }
    return lists.length === 1 ? updates : mergeProjectedUpdates(lists)
  }

  /**
   * 浏览器半边的读取面：给定会话 id 就交出那个会话的进展快照。
   *
   * **先投影、后内存**：投影是从已持久化的会话日志折出来的，重开对话、刷新页面、
   * 宿主重启之后都还在；内存 `stores` 只在投影这条路不可用时兜底（老宿主没有
   * 投影服务、会话还没 attach、或者压根没装会话服务）。
   *
   * 请求不带 session（或带一个本进程没见过的 id）时，回退到那个"合成会话桶"：
   * 这是单会话部署里的常态，也是插件第一次被调用、祖先血缘还没建立时的落点。
   */
  const reader: ProgressUpdatesReader = {
    updatesOf: (sessionId: string) => {
      const projected = projectionUpdatesOf(sessionId)
      if (projected !== undefined) return projected
      const direct = stores.get(sessionId)
      if (direct !== undefined) return direct.state().updates
      if (sessionId !== '') {
        // 允许用未归并的子会话 id 查询：回溯到它的计数会话。
        const merged = counterSessionIdOf({ id: sessionId }, sessionsOf())
        const parent = merged === undefined ? undefined : stores.get(merged)
        if (parent !== undefined) return parent.state().updates
        return []
      }
      const fallback = stores.get('session')
      return fallback === undefined ? [] : fallback.state().updates
    },
  }

  // 工具：始终注册。开关关闭时 execute 返回 displayed:false，而不是抛错。
  track(() => {
    const tools = serviceOf<ToolsService>('tools')
    if (tools === undefined) {
      serviceOf<LoggerService>('logger')?.warn('[dsh-progress-updates] progress updates tool skipped: no tools service')
      return () => undefined
    }
    const tool = createProgressUpdateTool({
      isEnabled: () => options.settings().enabled,
      sink: () => ({
        push: (update: ProgressUpdate, source?: string) => {
          if (!options.settings().enabled) return false
          // 进展落进会话 store 就够浏览器读到了：路由直接从同一个 store 取数。
          // store.push 只负责写入列表，轮次归零由 execute 之后的 post-execute
          // （exec.name === NOTIFY_USER_TOOL 那条分支）统一处理，这里不重复做。
          // 分桶键是 sink 的第二个实参：来源不写进进展本身（wire 上没有这个字段）。
          storeOf(source ?? 'session').push(update)
          return true
        },
      }),
      sourceOf: exec => counterKeyOf(exec),
    })
    return tools.register(tool)
  }, 'dsh-progress-updates: progress update tool')

  // 提示词引导：文本恒定，不随开关、不随语言档位变化——系统提示属于缓存前缀，
  // 会话中途改字会让整段前缀失效并重新计费；开关的语义交给工具（关闭时 execute
  // 返回 displayed:false），语言档位（zh/en）交给下面那条尾部消息。systemPrompt 是
  // 可选服务：没装它的宿主上这条引导不存在，插件照样工作。
  track(() => {
    const systemPrompt = serviceOf<SystemPromptService>('systemPrompt')
    if (systemPrompt === undefined) return () => undefined
    return systemPrompt.section({
      name: PROGRESS_SECTION_NAME,
      order: PROGRESS_SECTION_ORDER,
      text: progressSectionText(),
    })
  }, 'dsh-progress-updates: progress update prompt section')

  // 语言档位（zh/en）是**可变**的：进系统提示词分节就会在会话中途改写那段前缀，
  // 整段缓存作废（Kimi Code 按内容前缀命中）。所以分节恒为通用档位，固定语言的
  // 要求改由这里追加一条**尾部用户消息**投递：末尾追加不改已发前缀。
  //
  // 投递规则只有一条：**模型当前知道的档位与设置里的不一致时才投一次**。第一次设
  // 成 zh/en 投一次；同一个档位重复设置不重复投；切回 auto 也投一次（模型还记着
  // 「一律用中文」，不撤销它就会一直用中文）。
  //
  // 与宿主自己的换模型通知同形（packages/core/agent/src/model-selection.ts）：
  // agent/pre-step 是瀑布事件，必须先 await next() 再把结果原样交回去；本模块是
  // 旁路，读设置失败、造消息失败都只吞掉自己，绝不破坏转交。
  /** 每个会话记住的「模型已经知道的语言档位」。 */
  const rememberedLanguages = new WeakMap<object, ProgressUpdateLanguage>()

  /**
   * 取一个会话的桶键。
   * @param agent - pre-step 载荷里的 agent。
   * @returns 桶键；认不出会话时 undefined。
   */
  const languageBucketOf = (agent: unknown): object | undefined => {
    if (!isRecord(agent)) return undefined
    const session = agent['session']
    if (isRecord(session)) return session
    return agent
  }

  const disposePreStepListener = ctx.on?.('agent/pre-step', (async (
    payload: PreStepPayloadLike,
    next: () => Promise<PreStepDecisionLike | undefined>,
  ): Promise<PreStepDecisionLike | undefined> => {
    const decision = await next()
    try {
      if (decision === undefined || decision.kind === 'reject') return decision
      if (payload?.signal?.aborted === true) return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      // 空决策这一步本来就不发模型请求（agent-loop 见到空消息就跳过这一轮）：
      // 塞一条消息进去会把「不请求」变成「请求」，那是行为变更，不是通知。
      if (messages.length === 0) return decision
      const bucket = languageBucketOf(payload?.agent)
      if (bucket === undefined) return decision
      // 不能缓存 options.settings() 的结果：它是活引用，每一步都要重读。
      const outcome = resolveLanguageNotice(options.settings().language, rememberedLanguages.get(bucket))
      if (outcome.notice === undefined) {
        rememberedLanguages.set(bucket, outcome.remembered)
        return decision
      }
      const notice = createLanguageNotice(outcome.notice.text, outcome.notice.summary)
      rememberedLanguages.set(bucket, outcome.remembered)
      return { ...decision, messages: [...messages, notice] }
    } catch {
      // 旁路：任何一步失败都不该影响这一步本身，更不该吞掉 next() 的结果。
      return decision
    }
  }) as never)

  // 浏览器半边的取数路由。开关关闭时也照常注册：客户端要靠它拿到"当前为空"这个
  // 事实，才能把面板渲染成空态而不是报错。
  // 走延迟注入：webServer 可能比本插件晚上线，apply 时读一次会永远漏掉这条路由，
  // 浏览器拿到的是网关兜底的 404，面板于是一直是空态。
  withService<WebServerService>('webServer', (webServer) => {
    if (typeof webServer?.register !== 'function') return () => undefined
    return webServer.register(makeProgressUpdatesRoute(reader, {
      authorize: (req) => {
        const connection = serviceOf<ConnectionServiceLike>('connection')
        if (typeof connection?.requestRejection !== 'function') return undefined
        const rejection = connection.requestRejection(req)
        return rejection === undefined ? true : rejection
      },
    }))
  }, 'dsh-progress-updates: progress update route')

  // 催促：在工具结果之后计数，达到阈值 **且** 距上次进展/催促超过时间下限就追加
  // 一条提醒，并把计数与时钟一起归零。计数按会话维度（子会话归并到顶层祖先），
  // 按模型步去重（一次并行调用多个工具只算一轮），且每条工具结果最多注入一次。
  const disposeListener = ctx.on?.('tools/post-execute', (async (
    exec: ToolExecution,
    _result: unknown,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    // 不能缓存 options.settings() 的结果：它是活引用，每轮都要重读。
    const current = options.settings()
    if (!current.enabled) return decision
    // 催促有独立开关：关掉之后连计数也不记——不再往模型上下文里塞任何提醒，
    // 工具与提示词照旧（那是「汇报」能力，不是「催促」能力）。
    if (!current.nudge) return decision
    const now = clock()
    const key = counterKeyOf(exec)
    const store = storeOf(key)
    if (exec.name === NOTIFY_USER_TOOL) {
      // 模型自己报了进展：计数归零，不催促。它所在的那一步也不算进轮次。
      store.markUpdated(now)
      const reportedStep = stepKeyOf((exec as { agent?: NudgeAgent }).agent, projectionsOf())
      if (reportedStep !== undefined) countedSteps.set(key, reportedStep)
      return decision
    }
    // 同一个模型步里的第二条及以后的工具结果不重复计数。
    const step = stepKeyOf((exec as { agent?: NudgeAgent }).agent, projectionsOf())
    if (step !== undefined) {
      if (countedSteps.get(key) === step) return decision
      countedSteps.set(key, step)
    }
    store.bumpRound()
    // 两个条件同时满足才催：轮次够（默认 NUDGE_THRESHOLD）且距上次进展/催促超过
    // 时间下限（默认 3 分钟）。轮次阈值只有一个来源：设置值。
    const due = shouldNudgeTimed(
      store.state(),
      current.nudgeThreshold,
      now,
      current.nudgeMinIntervalMs ?? NUDGE_MIN_INTERVAL_MS,
    )
    if (!due) return decision
    const nudges = store.markNudged(now).nudges
    return withNudge(decision, createNudgeContext(nudges))
  }) as never)

  // 卸载时清掉会话状态并交出挂载权，避免同一进程内的下一份挂载读到上一份的计数
  // ——也避免一个已经卸掉的实例把后面每一次重新挂载都挡在门外。
  return () => {
    disposeListener?.()
    if (typeof disposePreStepListener === 'function') disposePreStepListener()
    for (const fiber of injectedFibers.splice(0)) {
      const dispose = (fiber as { dispose?: () => unknown } | undefined)?.dispose
      if (typeof dispose !== 'function') continue
      try {
        void Promise.resolve(dispose.call(fiber)).catch(() => undefined)
      } catch {
        // fiber 已经随上下文拆掉：没有东西可释放。
      }
    }
    stores.clear()
    countedSteps.clear()
    // rememberedLanguages 是 WeakMap：键（会话对象）消失时条目自动释放，没有 clear()。
    release()
  }
}
