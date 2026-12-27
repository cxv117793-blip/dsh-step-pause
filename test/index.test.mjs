/**
 * dsh-step-pause 的离线行为测试（不接触运行中的 profile）。
 * 用法：npm test（或 node test/index.test.mjs）
 */
import assert from 'node:assert/strict'
import {
  apply,
  blankEnding,
  Config,
  declaredComplete,
  endedWithToolCall,
  goalAnchors,
  GOAL_SUMMARY_MAX_CHARS,
  isSubagent,
  lastFinishKind,
  shouldAutoResume,
} from '../lib/index.js'

const handlers = []
/** 测试里可替换的 `agents` 服务；undefined 表示「注册表判不了」。 */
let registryValue
const fakeCtx = {
  on(name, fn, opts) {
    handlers.push({ name, fn, opts })
    return () => {}
  },
  get(name) {
    return name === 'agents' ? registryValue : undefined
  },
}

function setup(config, registry) {
  handlers.length = 0
  registryValue = registry
  apply(fakeCtx, config)
  const pre = handlers.filter((h) => h.name === 'agent/pre-step')
  assert.equal(pre.length, 1, '应只注册一个 pre-step 监听器')
  const h = pre[0]
  assert.deepEqual(h.opts, { prepend: true })
  return async (payload, decision) => h.fn(payload, async () => decision)
}

/** 取 `agent/turn-stopping` 监听器（甲方案的兜底钩子）。 */
function turnStoppingHandler() {
  const h = handlers.find((x) => x.name === 'agent/turn-stopping')
  assert.ok(h, '应注册一个 agent/turn-stopping 监听器')
  return h.fn
}

/**
 * 一个能记录 steer 的假 agent。
 * 返回 { agent, steered }，steered 里是每次 steer 收到的消息。
 *
 * 默认让 `session.deriveMessages()` 返回「纯文本收尾」（最后一条 assistant 消息没有
 * tool-call），因为插件的第五道刹车只在**确证是纯文本收尾**时才续跑——这也正是
 * 本机 245 个真实会话里 14/14 次停止的共同形态。
 */
function steerableAgent(extra = {}) {
  const steered = []
  const agent = {
    id: 'main',
    session: {
      id: 'main',
      header: { id: 'main' },
      deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: '进度说明……' }] }],
    },
    steer(message) {
      steered.push(message)
    },
    ...extra,
  }
  return { agent, steered }
}

const agent = { id: 'a1' }
const base = { kind: 'enter', messages: [] }
const payloadOf = (step, turn = 1, extra = {}) => ({ agent, turn, step, signal: { aborted: false }, ...extra })

/** 命名用例运行器：顺序执行、逐条打印 PASS/FAIL、失败不中断，最后汇总并设置退出码。 */
const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push(['PASS', name])
    console.log('PASS  ' + name)
  } catch (error) {
    const detail = String(error?.message ?? error).split('\n')[0]
    results.push(['FAIL', name + ' — ' + detail])
    console.log('FAIL  ' + name + ' — ' + detail)
    if (process.env.TEST_VERBOSE) console.log(error?.stack ?? '')
  }
}

// 1. 只在第 N 步注入，且不重复
await check("只在第 N 步注入，且不重复", async () => {
  const run = setup({ everyNSteps: 3 })
  const seen = []
  for (let step = 1; step <= 7; step++) {
    const d = await run(payloadOf(step), base)
    seen.push(d.messages.length)
  }
  assert.deepEqual(seen, [0, 0, 1, 0, 0, 1, 0], '应在第 3、6 步各注入一次')
})

// 2. 同一 step 重复回调（pre-step 被再次提议）不重复注入
await check("同一 step 重复回调（pre-step 被再次提议）不重复注入", async () => {
  const run = setup({ everyNSteps: 3 })
  const first = await run(payloadOf(3), base)
  const again = await run(payloadOf(3), base)
  assert.equal(first.messages.length, 1)
  assert.equal(again.messages.length, 0, '同一步不应注入两次')
})

// 3. 消息形状与不可变性
await check("消息形状与不可变性", async () => {
  const run = setup({ everyNSteps: 2 })
  const d = await run(payloadOf(2), base)
  assert.equal(d.messages.length, 1)
  const m = d.messages[0]
  assert.equal(m.role, 'user')
  assert.equal(typeof m.id, 'string')
  assert.match(m.id, /^[0-9a-f-]{36}$/)
  assert.equal(m.content.length, 1)
  assert.equal(m.content[0].type, 'text')
  assert.ok(m.content[0].text.includes('第 2 步'), m.content[0].text.slice(0, 60))
  // 默认隐藏：source.kind 不是 'user'，客户端会归为 context 且不渲染，
  // 但 role 仍是 user，模型照常收到这条指令。
  assert.equal(m.source.kind, 'step-pause')
  assert.ok(Object.isFrozen(m) && Object.isFrozen(m.content))
})

// 3b. showPromptInChat=true 时才用 kind:'user' 显示成可见气泡
await check("showPromptInChat=true 时才用 kind:'user' 显示成可见气泡", async () => {
  const run = setup({ everyNSteps: 2, showPromptInChat: true })
  const d = await run(payloadOf(2), base)
  assert.equal(d.messages[0].source.kind, 'user', '开启时应显示')
})

// 4. 保留原批次顺序，自己的消息追加在尾部
await check("保留原批次顺序，自己的消息追加在尾部", async () => {
  const run = setup({ everyNSteps: 2 })
  const existing = [{ id: 'x1', role: 'user', content: [], source: { kind: 'user' } }]
  const d = await run(payloadOf(2), { kind: 'enter', messages: existing })
  assert.equal(d.messages.length, 2)
  assert.equal(d.messages[0], existing[0])
  assert.equal(d.messages[1].source.kind, 'step-pause')
  assert.deepEqual(existing, [{ id: 'x1', role: 'user', content: [], source: { kind: 'user' } }], '不得改动原批次')
})

// 5. reject / aborted / 非 enter 一律原样返回
await check("reject / aborted / 非 enter 一律原样返回", async () => {
  const run = setup({ everyNSteps: 2 })
  const reject = { kind: 'reject' }
  assert.equal(await run(payloadOf(2), reject), reject)
  const aborted = await run(payloadOf(2, 1, { signal: { aborted: true } }), base)
  assert.deepEqual(aborted, base)
  const weird = await run(payloadOf(2), { kind: 'enter' })
  assert.deepEqual(weird, { kind: 'enter' })
})

// 6. 每个轮次重置计数与汇报配额
await check("每个轮次重置计数与汇报配额", async () => {
  // N=2 + 每轮上限 1：第 2 步报一次用掉配额，第 4 步同为检查点但配额已满 → 不报。
  // 换轮后配额重置，第 2 步又能报一次。
  const run = setup({ everyNSteps: 2, maxReportsPerTurn: 1 })
  const counts = []
  for (const [turn, step] of [[1, 1], [1, 2], [1, 3], [1, 4], [2, 1], [2, 2], [2, 3], [2, 4]]) {
    const d = await run(payloadOf(step, turn), base)
    counts.push(d.messages.length)
  }
  assert.deepEqual(counts, [0, 1, 0, 0, 0, 1, 0, 0], '每轮最多 1 次（第 1 步不报），换轮重置')
})

// 7. 自定义提示词占位符
await check("自定义提示词占位符", async () => {
  const run = setup({ everyNSteps: 2, prompt: 'S={{step}} E={{every}} T={{turn}}' })
  const d = await run(payloadOf(4, 3), base)
  assert.equal(d.messages[0].content[0].text, 'S=4 E=2 T=3')
})

// 8. enabled=false 仍然注册，但一次都不注入（可以热开关，不用重载插件）
await check("enabled=false 仍然注册，但一次都不注入（可以热开关，不用重载插件）", async () => {
  const run = setup({ enabled: false, everyNSteps: 2 })
  const d = await run(payloadOf(2), base)
  assert.equal(d.messages.length, 0, '关掉后不注入')
  assert.equal(d, base)
})

// 9. 配置 schema：八个字段都是 .volatile()（设置页只认 volatile 字段），默认值不变
await check("配置 schema：八个字段都是 .volatile()（设置页只认 volatile 字段），默认值不变", async () => {
  const defaults = Config({})
  for (const key of [
    'enabled',
    'everyNSteps',
    'maxReportsPerTurn',
    'prompt',
    'showPromptInChat',
    'mainAgentOnly',
    'autoResume',
    'maxAutoResumesPerTurn',
  ]) {
    assert.equal(typeof defaults[key], 'object', key + ' 应是 volatile 引用')
    assert.equal(typeof defaults[key].get, 'function', key + ' 应能 get()')
  }
  assert.equal(defaults.everyNSteps.get(), 20, '0.4.5 起默认每 20 步汇报一次')
  assert.equal(defaults.enabled.get(), true)
  assert.equal(defaults.maxReportsPerTurn.get(), 0)
  assert.equal(defaults.showPromptInChat.get(), false, '默认隐藏提示词原文')
  assert.equal(defaults.mainAgentOnly.get(), true, '默认只在主智能体里汇报')
  assert.equal(defaults.autoResume.get(), true, '默认开启自动续跑')
  assert.equal(defaults.maxAutoResumesPerTurn.get(), 2, '默认每轮最多续跑 2 次')
  assert.ok(defaults.prompt.get().includes('{{step}}'))

  // schema 的下界停在 1（不是 2）：0.4.1 及以前允许写 everyNSteps: 1，
  // 若在 schema 上收紧到 2，这些老配置会在加载期被 schemastery 直接拒掉，
  // 整个插件条目起不来。向后兼容优先 —— 由 resolveOptions 在运行时夹到 2。
  assert.equal(Config({ everyNSteps: 1 }).everyNSteps.get(), 1, '老配置 everyNSteps: 1 必须仍能加载')
  assert.throws(() => Config({ everyNSteps: 0 }), /expected number >= 1/)
  assert.throws(() => Config({ everyNSteps: 501 }), /expected number <= 500/)

  // 上界同理：0.4.1 的两个上限字段没有 .max()，存量配置可能超出现值。
  // schema 放行，clampInt 在运行时夹到 [0,1000] / [0,20]，不能让老配置加载失败。
  assert.equal(Config({ maxReportsPerTurn: 5000 }).maxReportsPerTurn.get(), 5000)
  assert.equal(Config({ maxAutoResumesPerTurn: 99 }).maxAutoResumesPerTurn.get(), 99)
  assert.throws(() => Config({ maxReportsPerTurn: -1 }), /expected number >= 0/)
})

// 10. 运行中改配置立即生效（volatile 引用是活的，不需要重新加载插件）
await check("运行中改配置立即生效（volatile 引用是活的，不需要重新加载插件）", async () => {
  const options = { everyNSteps: 3, enabled: true }
  const live = {
    get enabled() { return { get: () => options.enabled } },
    get everyNSteps() { return { get: () => options.everyNSteps } },
    get maxReportsPerTurn() { return { get: () => 0 } },
    get prompt() { return { get: () => 'P{{step}}' } },
  }
  const run = setup(live)
  const at3 = await run(payloadOf(3), base)
  assert.equal(at3.messages.length, 1, '第 3 步应注入')
  options.everyNSteps = 2
  const at4 = await run(payloadOf(4), base)
  assert.equal(at4.messages.length, 1, '改成 2 后第 4 步命中')
  assert.equal(at4.messages[0].content[0].text, 'P4', '改 N 后按新值判断')
  options.enabled = false
  const off = await run(payloadOf(6), base)
  assert.equal(off.messages.length, 0, '关掉立即生效')
})

// 11. 子智能体不汇报，只有主智能体汇报（mainAgentOnly，默认开）
await check("子智能体不汇报，只有主智能体汇报（mainAgentOnly，默认开）", async () => {
  const run = setup({ everyNSteps: 2 })
  // 主智能体：没有 session header，或 header 里没有子会话标记
  const mainAgent = { id: 'main', session: { header: { id: 's1', isSeeded: false } } }
  const dMain = await run(payloadOf(2, 1, { agent: mainAgent }), base)
  assert.equal(dMain.messages.length, 1, '主智能体照常汇报')

  // 子智能体：origin === 'subagent'
  const sub1 = { id: 'sub1', session: { header: { id: 's2', origin: 'subagent', parentSession: 's1' } } }
  const dSub1 = await run(payloadOf(2, 1, { agent: sub1 }), base)
  assert.equal(dSub1.messages.length, 0, '子智能体（origin）不汇报')

  // 子智能体：delegationDepth > 0
  const sub2 = { id: 'sub2', session: { header: { id: 's3', delegationDepth: 2 } } }
  const dSub2 = await run(payloadOf(2, 1, { agent: sub2 }), base)
  assert.equal(dSub2.messages.length, 0, '子智能体（delegationDepth）不汇报')

  // fork（分叉会话）：有 parentSession 但没有 origin / delegationDepth，
  // 它属于用户自己会话的主智能体，必须照常汇报（本机 226 个真实日志里 3 个都是这样）。
  const fork = { id: 'fk', session: { header: { id: 's4', parentSession: 's1', isSeeded: true } } }
  const dFork = await run(payloadOf(2, 1, { agent: fork }), base)
  assert.equal(dFork.messages.length, 1, 'fork 会话按主智能体处理，照常汇报')

  // 读不到 header 且注册表也判不了时不要误伤：当作主智能体，照旧汇报
  const broken = { id: 'b1', session: {} }
  const dBroken = await run(payloadOf(2, 1, { agent: broken }), base)
  assert.equal(dBroken.messages.length, 1, '读不到 header 且无注册表时按主智能体处理')
  const noSession = { id: 'n1' }
  const dNoSession = await run(payloadOf(2, 1, { agent: noSession }), base)
  assert.equal(dNoSession.messages.length, 1, '没有 session 且无注册表时按主智能体处理')
})

// 11d. header 缺失时靠运行时归属兜底（v0.3.0 修的泄漏面）
// 旧版：读不到 header 就当成主智能体 → 没写 origin/delegationDepth 的派生路径
// （外部 SDK、IM 桥接）会被灌入提示词。现在用 AgentRegistry.roots() 判归属。
await check("header 缺失时靠运行时归属兜底（v0.3.0 修的泄漏面）", async () => {
  const subNoHeader = { id: 'sub-no-header', session: { id: 'sub-no-header' } }
  // 注册表里它不在 roots → 是子 agent
  const registry = {
    roots: () => [{ id: 'main', session: { id: 'main' } }],
    get: (id) => (id === 'sub-no-header' ? subNoHeader : undefined),
  }
  const run = setup({ everyNSteps: 2 }, registry)
  const d = await run(payloadOf(2, 1, { agent: subNoHeader }), base)
  assert.equal(d.messages.length, 0, 'header 缺失但注册表判定为子 agent 时不汇报')

  // 同一个注册表里，root 里的主智能体照常汇报
  const mainAgent = { id: 'main', session: { id: 'main' } }
  const dMain = await run(payloadOf(2, 1, { agent: mainAgent }), base)
  assert.equal(dMain.messages.length, 1, 'root 里的主智能体照常汇报')

  // 没有 session 对象、只有 id 的 agent 也能靠注册表判定
  const bare = { id: 'sub-no-header' }
  const dBare = await run(payloadOf(2, 1, { agent: bare }), base)
  assert.equal(dBare.messages.length, 0, '没有 session 时也能靠 id 判定为子 agent')
})

// 11e. 注册表判不了（禁用/未加载/不认识这个 id）时不误伤主智能体
await check("注册表判不了（禁用/未加载/不认识这个 id）时不误伤主智能体", async () => {
  const mainAgent = { id: 'unknown', session: { id: 'unknown' } }
  // 注册表不认识这个 id → 不下结论 → 回退「当作主智能体」
  const registry = { roots: () => [{ id: 'main' }], get: () => undefined }
  const run = setup({ everyNSteps: 2 }, registry)
  const d = await run(payloadOf(2, 1, { agent: mainAgent }), base)
  assert.equal(d.messages.length, 1, '注册表不认识这个 agent 时按主智能体处理')

  // roots 为空（注册表还没登记任何 agent）同样不误伤
  const emptyRegistry = { roots: () => [], get: () => undefined }
  const run2 = setup({ everyNSteps: 2 }, emptyRegistry)
  const d2 = await run2(payloadOf(2, 1, { agent: mainAgent }), base)
  assert.equal(d2.messages.length, 1, 'roots 为空时按主智能体处理')

  // 注册表本身抛错也不能弄坏主循环
  const boomRegistry = {
    roots: () => {
      throw new Error('boom')
    },
    get: () => undefined,
  }
  const run3 = setup({ everyNSteps: 2 }, boomRegistry)
  const d3 = await run3(payloadOf(2, 1, { agent: mainAgent }), base)
  assert.equal(d3.messages.length, 1, '注册表抛错时按主智能体处理')

  // agent 的 session.header 是 getter 且抛错时，也要能靠注册表判定
  const throwyAgent = {
    id: 'sub-no-header',
    get session() {
      throw new Error('session unavailable')
    },
  }
  const run4 = setup({ everyNSteps: 2 }, registry)
  const d4 = await run4(payloadOf(2, 1, { agent: throwyAgent }), base)
  assert.equal(d4.messages.length, 1, 'header 读不到且注册表不认识该 id 时不误伤')
})

// 11f. header 明确说是子智能体时，优先级高于注册表（不必依赖注册表）
await check("header 明确说是子智能体时，优先级高于注册表（不必依赖注册表）", async () => {
  const registry = { roots: () => [{ id: 'sub2', session: { id: 'sub2' } }], get: () => undefined }
  const run = setup({ everyNSteps: 2 }, registry)
  const sub = { id: 'sub2', session: { id: 'sub2', header: { id: 'sub2', origin: 'subagent' } } }
  const d = await run(payloadOf(2, 1, { agent: sub }), base)
  assert.equal(d.messages.length, 0, 'header 说是子智能体就按子智能体处理')
})

// 11b. mainAgentOnly=false 时子智能体也汇报（旧行为，可切回去）
await check("mainAgentOnly=false 时子智能体也汇报（旧行为，可切回去）", async () => {
  const run = setup({ everyNSteps: 2, mainAgentOnly: false })
  const sub = { id: 'sub', session: { header: { id: 's2', origin: 'subagent', parentSession: 's1' } } }
  const d = await run(payloadOf(2, 1, { agent: sub }), base)
  assert.equal(d.messages.length, 1, '关掉限制后子智能体也汇报')
})

// 11c. 主智能体与子智能体各自计数，互不干扰
await check("主智能体与子智能体各自计数，互不干扰", async () => {
  const run = setup({ everyNSteps: 3 })
  const mainAgent = { id: 'main', session: { header: { id: 's1' } } }
  const sub = { id: 'sub', session: { header: { id: 's2', origin: 'subagent' } } }
  const mainSteps = []
  const subSteps = []
  for (let step = 1; step <= 6; step++) {
    mainSteps.push((await run(payloadOf(step, 1, { agent: mainAgent }), base)).messages.length)
    subSteps.push((await run(payloadOf(step, 1, { agent: sub }), base)).messages.length)
  }
  assert.deepEqual(mainSteps, [0, 0, 1, 0, 0, 1], '主智能体按自己的步数汇报')
  assert.deepEqual(subSteps, [0, 0, 0, 0, 0, 0], '子智能体一次都不汇报')
})

// ── 甲方案：turn-stopping 自动续跑 + 四道刹车 ────────────────────────────
// 这一组是本插件唯一可能让对话停不下来的地方，所以每条刹车都单独钉住。

/** 把「第 step 步刚汇报完、模型就此停下」这个场景搭出来。 */
async function stopAtCheckpoint(config, { step = 10, turn = 1, registry, resumeable } = {}) {
  const run = setup(config, registry)
  const { agent, steered } = resumeable ?? steerableAgent()
  // 先走 pre-step 注入汇报提示，让状态记住「本轮在 step 步汇报过」。
  const d = await run(payloadOf(step, turn, { agent }), base)
  assert.equal(d.messages.length, 1, `第 ${step} 步应注入一次汇报提示`)
  const stop = turnStoppingHandler()
  stop({ agent, turn, signal: { aborted: false } })
  return { steered, agent, state: d }
}

// 12a. 正常形态：停在检查点上 → 会被拉回来一次
await check("正常形态：停在检查点上 → 会被拉回来一次", async () => {
  const { steered } = await stopAtCheckpoint({ everyNSteps: 10 })
  assert.equal(steered.length, 1, '停在检查点时应 steer 一次续跑提示')
  const text = steered[0].content[0].text
  assert.ok(text.includes('续跑检查'), '续跑提示应带明确标记')
  assert.ok(text.includes('任务已完成'), '续跑提示必须留出「已完成」的退出出口')
})

// 12b. 刹车二：次数上限（默认 2）用完就不再拉
await check("刹车二：次数上限（默认 2）用完就不再拉", async () => {
  const run = setup({ everyNSteps: 10 })
  const { agent, steered } = steerableAgent()
  const stop = turnStoppingHandler()
  // 先注入第 10 步的汇报提示
  await run(payloadOf(10, 1, { agent }), base)
  // 反复触发 turn-stopping：每次都模拟「又停下了」
  for (let i = 0; i < 5; i++) stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 2, '默认上限 2：最多自动拉回两次，之后放手')
})

// 12c. 刹车二：把上限设成 0 等于彻底关闭自动续跑
await check("刹车二：把上限设成 0 等于彻底关闭自动续跑", async () => {
  const { steered } = await stopAtCheckpoint({ everyNSteps: 10, maxAutoResumesPerTurn: 0 })
  assert.equal(steered.length, 0, '上限为 0 时一次都不续跑')
})

// 12d. 总开关 autoResume=false 时不续跑（只保留提示词引导）
await check("总开关 autoResume=false 时不续跑（只保留提示词引导）", async () => {
  const { steered } = await stopAtCheckpoint({ everyNSteps: 10, autoResume: false })
  assert.equal(steered.length, 0, '关掉 autoResume 后不续跑')
})

// 12e. 刹车一：没到检查点就停（正常收尾）→ 绝不能拉回来
await check("刹车一：没到检查点就停（正常收尾）→ 绝不能拉回来", async () => {
  const run = setup({ everyNSteps: 10 })
  const { agent, steered } = steerableAgent()
  const stop = turnStoppingHandler()
  // 第 10 步汇报后模型继续干活，到第 17 步才自然收尾
  await run(payloadOf(10, 1, { agent }), base)
  await run(payloadOf(17, 1, { agent }), base)
  stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 0, '已经离检查点很远时视为正常收尾，不干预')
})

// 12f. 刹车一：这一步从没汇报过 → 不干预
await check("刹车一：这一步从没汇报过 → 不干预", async () => {
  const run = setup({ everyNSteps: 10 })
  const { agent, steered } = steerableAgent()
  const stop = turnStoppingHandler()
  // 只在第 3 步跑过，第 3 步不是检查点（10 的倍数），所以没有注入
  const d = await run(payloadOf(3, 1, { agent }), base)
  assert.equal(d.messages.length, 0)
  stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 0, '没有汇报记录时不续跑')
})

// 12g. 刹车三：本轮已被取消 → 绝不复活
await check("刹车三：本轮已被取消 → 绝不复活", async () => {
  const run = setup({ everyNSteps: 10 })
  const { agent, steered } = steerableAgent()
  const stop = turnStoppingHandler()
  await run(payloadOf(10, 1, { agent }), base)
  stop({ agent, turn: 1, signal: { aborted: true } })
  assert.equal(steered.length, 0, 'signal 已中止时不续跑')
})

// 12h. 刹车四：子智能体既不汇报也不续跑
await check("刹车四：子智能体既不汇报也不续跑", async () => {
  const run = setup({ everyNSteps: 10 })
  const sub = steerableAgent({
    id: 'sub',
    session: { id: 'sub', header: { id: 'sub', origin: 'subagent' } },
  })
  const stop = turnStoppingHandler()
  // 子智能体连提示词都收不到，自然也没有汇报记录
  const d = await run(payloadOf(10, 1, { agent: sub.agent }), base)
  assert.equal(d.messages.length, 0)
  stop({ agent: sub.agent, turn: 1, signal: { aborted: false } })
  assert.equal(sub.steered.length, 0, '子智能体不续跑')
})

// 12i. 插件关闭时不续跑
await check("插件关闭时不续跑", async () => {
  const run = setup({ everyNSteps: 10, enabled: false })
  const { agent, steered } = steerableAgent()
  const stop = turnStoppingHandler()
  const d = await run(payloadOf(10, 1, { agent }), base)
  assert.equal(d.messages.length, 0, '关闭时不注入汇报提示')
  stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 0, '插件关闭时既不汇报也不续跑')
})

// 12j. 换轮之后上一轮的续跑配额与痕迹都清空
await check("换轮之后上一轮的续跑配额与痕迹都清空", async () => {
  const run = setup({ everyNSteps: 10 })
  const { agent, steered } = steerableAgent()
  const stop = turnStoppingHandler()
  // 第 1 轮：用光配额
  await run(payloadOf(10, 1, { agent }), base)
  for (let i = 0; i < 5; i++) stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 2)
  // 第 2 轮重新计数：第 10 步汇报后又能拉回
  await run(payloadOf(10, 2, { agent }), base)
  stop({ agent, turn: 2, signal: { aborted: false } })
  assert.equal(steered.length, 3, '新一轮重新发放续跑配额')
})

// 12k. turn-stopping 里 agent 没有 steer / 传空 payload 时不能抛错
await check("turn-stopping 里 agent 没有 steer / 传空 payload 时不能抛错", async () => {
  setup({ everyNSteps: 10 })
  const stop = turnStoppingHandler()
  assert.doesNotThrow(() => stop(undefined))
  assert.doesNotThrow(() => stop({}))
  assert.doesNotThrow(() => stop({ agent: { id: 'x' }, turn: 1, signal: { aborted: false } }))
  const throwing = {
    id: 'y',
    steer() {
      throw new Error('boom')
    },
  }
  assert.doesNotThrow(
    () => stop({ agent: throwing, turn: 1, signal: { aborted: false } }),
    'steer 抛错也不许弄坏主循环',
  )
})

// 12l. steer 抛错后不会重复计数（记账在 steer 之前）
await check("steer 抛错后不会重复计数（记账在 steer 之前）", async () => {
  const run = setup({ everyNSteps: 10 })
  let calls = 0
  const agent = {
    id: 'main',
    session: {
      id: 'main',
      header: { id: 'main' },
      deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: '进度说明……' }] }],
    },
    steer() {
      calls += 1
      throw new Error('boom')
    },
  }
  const stop = turnStoppingHandler()
  await run(payloadOf(10, 1, { agent }), base)
  for (let i = 0; i < 5; i++) stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(calls, 2, '即使 steer 一直抛错，配额也只消耗到上限为止')
})

// 12m. shouldAutoResume 纯函数直测（不经过事件，钉住每条判据）
await check("shouldAutoResume 纯函数直测（不经过事件，钉住每条判据）", async () => {
  const okState = {
    turn: 1,
    step: 10,
    injectedTurn: 1,
    injectedStep: 10,
    autoResumes: 0,
    resumedStep: 0,
  }
  const opts = { enabled: true, autoResume: true, maxAutoResumesPerTurn: 2 }
  // endedWithToolCall: false = 确证是纯文本收尾（该救）；undefined / true 都不救。
  const baseInput = {
    state: okState,
    turn: 1,
    opts,
    aborted: false,
    isSubagent: false,
    endedWithToolCall: false,
  }
  assert.equal(shouldAutoResume(baseInput), true, '基准场景应续跑')

  assert.equal(shouldAutoResume({ ...baseInput, isSubagent: true }), false, '子智能体不续跑')
  assert.equal(shouldAutoResume({ ...baseInput, aborted: true }), false, '取消后不续跑')
  assert.equal(
    shouldAutoResume({ ...baseInput, opts: { ...opts, autoResume: false } }),
    false,
    '开关关闭不续跑',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, opts: { ...opts, enabled: false } }),
    false,
    '插件关闭不续跑',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, opts: { ...opts, maxAutoResumesPerTurn: 0 } }),
    false,
    '上限 0 不续跑',
  )
  assert.equal(
    shouldAutoResume({
      ...baseInput,
      state: { ...okState, autoResumes: 2 },
    }),
    false,
    '配额用尽不续跑',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, turn: 2 }),
    false,
    '跨轮不续跑（injectedTurn 不匹配）',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, state: { ...okState, step: 17 } }),
    false,
    '已离检查点很远时不续跑',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, state: { ...okState, injectedStep: 0 } }),
    false,
    '没有汇报记录时不续跑',
  )
  assert.equal(shouldAutoResume({ ...baseInput, state: undefined }), false, '无状态不续跑')
  assert.equal(shouldAutoResume({ ...baseInput, opts: undefined }), false, '无配置不续跑')
  assert.equal(shouldAutoResume(undefined), false, '空输入不续跑')

  // 上一次续跑落下的那一步也算「刚停下」，避免续跑一次后模型再次纯文本收尾时救不回来。
  assert.equal(
    shouldAutoResume({
      ...baseInput,
      state: { ...okState, step: 11, resumedStep: 11 },
    }),
    true,
    '停在续跑之后的那一步时也应再救一次（受配额限制）',
  )
})

// 12n. 刹车五：以 tool call 收尾（工具自己结束了轮次）→ 不救，哪怕正停在检查点上
await check("刹车五：以 tool call 收尾（工具自己结束了轮次）→ 不救，哪怕正停在检查点上", async () => {
  const run = setup({ everyNSteps: 10 })
  const { agent, steered } = steerableAgent({
    session: {
      id: 'main',
      header: { id: 'main' },
      // 最后一条 assistant 消息带 tool-call = 工具自己收尾，属正常结束。
      deriveMessages: () => [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '进度说明……' },
            { type: 'tool-call', toolName: 'todo_write', input: {} },
          ],
        },
      ],
    },
  })
  const stop = turnStoppingHandler()
  await run(payloadOf(10, 1, { agent }), base)
  stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 0, '工具自己收尾时不许强行续跑')
})

// 12o. 刹车五的保守面：读不出结束形态（没有 deriveMessages / 抛错）→ 不救
await check("刹车五的保守面：读不出结束形态（没有 deriveMessages / 抛错）→ 不救", async () => {
  const run = setup({ everyNSteps: 10 })
  const stop = turnStoppingHandler()

  // 有 session 但没有 deriveMessages。
  const noDerive = steerableAgent({ session: { id: 'main', header: { id: 'main' } } })
  await run(payloadOf(10, 1, { agent: noDerive.agent }), base)
  stop({ agent: noDerive.agent, turn: 1, signal: { aborted: false } })
  assert.equal(noDerive.steered.length, 0, '读不出结束形态时宁可不救')

  // deriveMessages 抛错。
  const setup2 = setup({ everyNSteps: 10 })
  const boomer = steerableAgent({
    session: {
      id: 'main',
      header: { id: 'main' },
      deriveMessages() {
        throw new Error('boom')
      },
    },
  })
  await setup2(payloadOf(10, 1, { agent: boomer.agent }), base)
  stop({ agent: boomer.agent, turn: 1, signal: { aborted: false } })
  assert.equal(boomer.steered.length, 0, 'deriveMessages 抛错时宁可不救')

  // 整个 agent 连 session 都没有。
  const run3 = setup({ everyNSteps: 10 })
  const bare = { id: 'main', steer() { bare.count = (bare.count ?? 0) + 1 } }
  await run3(payloadOf(10, 1, { agent: bare }), base)
  stop({ agent: bare, turn: 1, signal: { aborted: false } })
  assert.equal(bare.count ?? 0, 0, '没有 session 时宁可不救')
})

// 12p. endedWithToolCall 纯函数直测
await check("endedWithToolCall 纯函数直测", async () => {
  const withTool = { session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'tool-call' }] }] } }
  const withoutTool = { session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: 'x' }] }] } }
  assert.equal(endedWithToolCall(withTool), true, '带 tool-call 判 true')
  assert.equal(endedWithToolCall(withoutTool), false, '纯文本判 false')
  assert.equal(endedWithToolCall(undefined), undefined, '没 agent 判不了')
  assert.equal(endedWithToolCall({}), undefined, '没 session 判不了')
  assert.equal(endedWithToolCall({ session: {} }), undefined, '没有 deriveMessages 判不了')
  assert.equal(endedWithToolCall({ session: { deriveMessages: () => [] } }), undefined, '空历史判不了')
  assert.equal(
    endedWithToolCall({
      session: {
        deriveMessages: () => {
          throw new Error('boom')
        },
      },
    }),
    undefined,
    '抛错判不了',
  )

  // 尾部可能还挂着用户的续跑消息，要能跳过它们找到最后一条 assistant。
  const trailingUser = {
    session: {
      deriveMessages: () => [
        { role: 'assistant', content: [{ type: 'text', text: '进度' }] },
        { role: 'user', content: [{ type: 'text', text: '[自动 · 分步暂停 · 续跑检查]' }] },
      ],
    },
  }
  assert.equal(endedWithToolCall(trailingUser), false, '跳过尾部 user 消息，取最后一条 assistant')
})

// 12q. declaredComplete 纯函数直测：只认收尾处的宣告
await check("declaredComplete 纯函数直测：只认收尾处的宣告", async () => {
  const withText = (text) => ({
    session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text }] }] },
  })

  assert.equal(declaredComplete(withText('都做完了。\n\n任务已完成。')), true, '结尾写「任务已完成」应判完成')
  assert.equal(declaredComplete(withText('任务已完成。')), true, '只有一行也认得')
  assert.equal(declaredComplete(withText('原任务确实已全部完成，无需继续。')), true, '变体写法也认得')
  assert.equal(declaredComplete(withText('All done.')), true, '英文也认得')

  // 进度汇报里的「已完成什么：」不能误判成完成。
  assert.equal(
    declaredComplete(
      withText('1. 正在做什么：写文件\n2. 已完成什么：创建了 t1.txt\n3. 接下来做什么：创建 t2.txt'),
    ),
    false,
    '正文里的「已完成」不算完成',
  )
  // 完成宣告必须落在收尾处，正文中间提到不算。
  assert.equal(
    declaredComplete(withText('任务已完成的意思是全部做完。\n现在继续创建 t4.txt。')),
    false,
    '正文中间提到不算完成（收尾处还在干活）',
  )
  assert.equal(declaredComplete(withText('')), false, '空文本不判完成')
  assert.equal(declaredComplete(undefined), false, '没 agent 不判完成')
  assert.equal(declaredComplete({}), false, '没 session 不判完成')
  assert.equal(
    declaredComplete({
      session: {
        deriveMessages() {
          throw new Error('boom')
        },
      },
    }),
    false,
    '抛错不判完成（保守方向：宁可继续跑也不误判完成）',
  )
  assert.equal(
    declaredComplete({
      session: {
        deriveMessages: () => [
          { role: 'assistant', content: [{ type: 'text', text: '任务已完成。' }] },
          { role: 'user', content: [{ type: 'text', text: '[自动 · 分步暂停 · 续跑检查]' }] },
        ],
      },
    }),
    true,
    '跳过尾部 user 消息，取最后一条 assistant',
  )

  // 否定词：marker 是纯子串，'全部完成' 正好在「尚未全部完成」里。
  // 少这道检查，插件会在最该续跑的时刻放手。
  assert.equal(declaredComplete(withText('尚未全部完成，下一步继续处理 t3。')), false, '「尚未全部完成」不是完成')
  assert.equal(declaredComplete(withText('还没全部完成')), false, '「还没全部完成」不是完成')
  assert.equal(declaredComplete(withText('not all done yet')), false, '「not all done」不是完成')

  // marker 后面还跟着「继续/接下来」：那是在说下一步，不是在收尾。
  assert.equal(declaredComplete(withText('全部完成，现在继续创建 t4.txt。')), false, '宣告后还要继续，不算收尾')
  assert.equal(declaredComplete(withText('任务已完成。接下来处理 t5。')), false, '「接下来」同理')

  // 但被否掉的「无需继续」是收尾的一部分，不能因此误拒。
  assert.equal(
    declaredComplete(withText('原任务确实已全部完成，无需继续。')),
    true,
    '「无需继续」不应被当成还要干活',
  )

  // 短宣告「已完成」：模型常在收尾只写这三个字。只认行首，句中「我已完成第一步」不算。
  // 少这一条，第六道刹车会在最该放手的时候把轮次拉回来（对话停不下来）。
  assert.equal(declaredComplete(withText('已完成')), true, '行首「已完成」是完成宣告')
  assert.equal(declaredComplete(withText('已完成。')), true, '带句号的短宣告也认')
  assert.equal(declaredComplete(withText('已完成第一步，还剩两步。')), false, '句中「已完成」不是宣告')
  assert.equal(declaredComplete(withText('我已完成第一部分，接下来做第二部分。')), false, '「我已完成…」不是宣告')
  assert.equal(declaredComplete(withText('都已完成。')), true, '「都已完成」是宣告')
  assert.equal(declaredComplete(withText('已完成，现在继续 t4。')), false, '短宣告后还有活，不算收尾')

  // 尾部长度只按真正的字算：标点不该吃掉「语气尾巴」的额度。
  assert.equal(declaredComplete(withText('（任务已完成）')), true, '括号包住的宣告也认')
  assert.equal(declaredComplete(withText('✅ 任务已完成 ✅')), true, '带装饰符的宣告也认')
})

// 12q3. 真收尾后面跟着交付说明 / 统计数字 / 日期，不能被当成「还没做完」
//
// 真实语料（252 条会话收尾）里绝大多数都是「已完成。<交付说明>」的形态。
// 早期版本用「整条消息里出现分数/百分比就算没做完」，在真机数据上把
// 11 条真收尾误伤了 8 条 —— 因为它们中间写了 `2027/03`、`182 / 166`、`命中率 0%`。
await check("真收尾后面跟着交付说明 / 统计数字 / 日期，不能被当成「还没做完」", async () => {
  const withText = (text) => ({ session: { id: 'm', header: { id: 'm' }, deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text }] }] } })

  assert.equal(
    declaredComplete(withText('已完成。报告写入 health_mood.md（8379 字符 / 3645 汉字 / 166 行），并已把摘要发出。')),
    true,
    '交付说明里的统计数字不该判成「做了一半」',
  )
  assert.equal(
    declaredComplete(withText('已完成核实，结果写入 linux-openeuler.md（2027/03 版本）')),
    true,
    '日期形态 2027/03 不是进度分数',
  )
  assert.equal(
    declaredComplete(withText('全部完成。资源打包、复核、热加载验证都已通过，下面是交付说明。')),
    true,
    '宣告后紧跟交付说明仍是收尾',
  )
  assert.equal(
    declaredComplete(withText('全部做完了。下面是完整交付说明。')),
    true,
    '「全部做完了」+ 交付说明',
  )

  // 反过来：真正的进度分数必须仍然拦住，不能因为放开了日期就把它们漏掉。
  assert.equal(declaredComplete(withText('已完成 5/8')), false, '分数仍是未完成')
  assert.equal(declaredComplete(withText('已完成 60%')), false, '百分比仍是未完成')
  assert.equal(declaredComplete(withText('任务已完成，还剩 1 个')), false, '「还剩 N 个」仍是未完成')
  assert.equal(declaredComplete(withText('已完成 4 个模块，还剩 2 个模块。')), false, '带计数的未完成仍是未完成')

  // 续做信号在句号之后也要能认出来（收尾行分支用宽表）。
  assert.equal(declaredComplete(withText('已完成。然后跑一遍测试')), false, '「然后」后接动词算还有活')
  assert.equal(declaredComplete(withText('任务已完成。随后我会跑测试')), false, '「随后」算还有活')
  assert.equal(declaredComplete(withText('全部完成。现在我来创建 t4.txt')), false, '「现在我来」算还有活')
})

// 12q2. 开头宣告：模型习惯先下结论、再补细节，这种也要认出来
await check("开头宣告：模型习惯先下结论、再补细节，这种也要认出来", async () => {
  const withText = (text) => ({ session: { id: 'm', header: { id: 'm' }, deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text }] }] } })
  // 三条真实样本（session-a721cb0e 误续跑那三次的原文）
  assert.equal(
    declaredComplete(withText('任务已完成。\n\n- 已完成什么：我逐个单独调用了写文件工具…\n- 核对结果：…COUNT=20。\n- 接下来做什么：无。\n- 卡点：无。')),
    true,
    '首行宣告 + 后面跟要点，必须认',
  )
  assert.equal(
    declaredComplete(withText('任务已完成。20 个文件均已逐个通过写文件工具创建完成，并用 ls 核对，COUNT=20。无后续操作。')),
    true,
    '首行宣告 + 一段补充说明，必须认',
  )
  assert.equal(
    declaredComplete(withText('任务已完成。已单独创建 a/n01.txt 至 a/n20.txt…无需继续操作。')),
    true,
    '首行宣告 + 省略号补充，必须认',
  )
  // 开头是别的话，不能因为正文里出现「任务已完成」就判完成
  assert.equal(
    declaredComplete(withText('我先说明一下：任务已完成的部分我已经写好了，接下来继续做剩下的。')),
    false,
    '铺垫半句再说完成，不算',
  )
  // 文件名的点不能被当成句子边界（`a/n01.txt` 里的 `.`）：整句都在说要继续，就要判 false
  assert.equal(
    declaredComplete(withText('创建完 a/n01.txt 后接下来继续创建 a/n02.txt。')),
    false,
    '文件名里的点不能把句子切碎，从而漏掉「接下来继续」',
  )
})

// 12r. 刹车六：模型宣告完成后，即使停在检查点也不救
await check("刹车六：模型宣告完成后，即使停在检查点也不救", async () => {
  const run = setup({ everyNSteps: 10 })
  const { agent, steered } = steerableAgent({
    session: {
      id: 'main',
      header: { id: 'main' },
      deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: '任务已完成。' }] }],
    },
  })
  const stop = turnStoppingHandler()
  await run(payloadOf(10, 1, { agent }), base)
  stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(steered.length, 0, '模型说完成了就不许再拉回来')
})

// 12s. shouldAutoResume 的 declaredDone 判据直测
await check("shouldAutoResume 的 declaredDone 判据直测", async () => {
  const state = {
    turn: 1,
    step: 10,
    injectedTurn: 1,
    injectedStep: 10,
    autoResumes: 0,
    resumedStep: 0,
  }
  const opts = { enabled: true, autoResume: true, maxAutoResumesPerTurn: 2 }
  const baseInput = {
    state,
    turn: 1,
    opts,
    aborted: false,
    isSubagent: false,
    endedWithToolCall: false,
  }
  assert.equal(shouldAutoResume({ ...baseInput, declaredDone: true }), false, '宣告完成后不续跑')
  assert.equal(shouldAutoResume({ ...baseInput, declaredDone: false }), true, '没宣告完成才续跑')
  assert.equal(shouldAutoResume({ ...baseInput, declaredDone: undefined }), true, '未提供该字段时按未宣告处理')
})

// 12t. 两个判据共用同一份会话快照（每次 turn-stopping 只 deriveMessages 一次）
await check("两个判据共用同一份会话快照（每次 turn-stopping 只 deriveMessages 一次）", async () => {
  const run = setup({ everyNSteps: 10 })
  let derivations = 0
  const { agent, steered } = steerableAgent({
    session: {
      id: 'main',
      header: { id: 'main' },
      deriveMessages() {
        derivations += 1
        return [{ role: 'assistant', content: [{ type: 'text', text: '进度说明……' }] }]
      },
    },
  })
  const stop = turnStoppingHandler()
  await run(payloadOf(10, 1, { agent }), base)
  // 注入检查点时模板要读目标锚点，可能翻过历史；这里只数 turn-stopping 期间的次数。
  const beforeStop = derivations
  stop({ agent, turn: 1, signal: { aborted: false } })
  assert.equal(derivations - beforeStop, 1, '一次 turn-stopping 只翻一遍会话历史')
  assert.equal(steered.length, 1, '纯文本收尾照常救回来')

  // 传了快照就不该再去问 session。
  const snapshot = [{ role: 'assistant', content: [{ type: 'text', text: '任务已完成。' }] }]
  const untouched = {
    session: {
      id: 'main',
      deriveMessages() {
        throw new Error('不该被调用：传了快照还去读 session')
      },
    },
  }
  assert.equal(endedWithToolCall(untouched, snapshot), false, '快照优先，不碰 session')
  assert.equal(declaredComplete(untouched, snapshot), true, '快照优先，不碰 session')
})

// 12u. 拿不到 agent 时也不能无限注入
//
// 旧实现每次 `freshState()`，于是幂等闸（injectedTurn/injectedStep）与
// maxReportsPerTurn 全部失效：同一个 (turn, step) 反复进 pre-step 就反复注入。
// 这个分支是防御性的（正常路径上 payload.agent 一定在），但真被走到时
// 「重复注入」比「注入变少」危险得多，所以改成共用一份兜底状态。
await check("拿不到 agent 时也不能无限注入", async () => {
  const run = setup({ everyNSteps: 10 })
  const first = await run(payloadOf(10, 1, { agent: undefined }), base)
  const again = await run(payloadOf(10, 1, { agent: undefined }), base)
  assert.equal(first.messages.length, 1, '没有 agent 时仍然按步数插入')
  assert.equal(again.messages.length, 0, '同一个 (turn, step) 只注入一次，不重复')
})

// 12u2. 兜底状态同样受 maxReportsPerTurn 约束（旧实现在这里也拦不住）
await check("兜底状态同样受 maxReportsPerTurn 约束（旧实现在这里也拦不住）", async () => {
  const run = setup({ everyNSteps: 2, maxReportsPerTurn: 1 })
  const a = await run(payloadOf(2, 1, { agent: undefined }), base)
  const b = await run(payloadOf(4, 1, { agent: undefined }), base)
  assert.equal(a.messages.length, 1, '第 2 步注入')
  assert.equal(b.messages.length, 0, '每轮上限 1 生效，第 4 步不再注入')
})


// 13. 修饰决策时必须保留下游的其它字段（官方 agent-lifecycle 契约：
//     「listeners wrapping next() preserve downstream messages and startsRequestSeries
//      unless replacement is intentional」）。
await check("修饰决策时保留下游的其它字段（agent-lifecycle 契约）", async () => {
  const run = setup({ everyNSteps: 2 })
  const decision = {
    kind: 'enter',
    messages: [],
    startsRequestSeries: true,
    futureField: 'keep-me',
  }
  const out = await run(payloadOf(2, 1), decision)
  assert.equal(out.kind, 'enter')
  assert.equal(out.messages.length, 1, '应追加一条提示')
  assert.equal(out.startsRequestSeries, true, 'startsRequestSeries 必须原样保留')
  assert.equal(out.futureField, 'keep-me', '未知字段也必须原样保留')
  assert.equal(decision.messages.length, 0, '不得就地修改下游决策对象')
})

// 13b. 不干预的路径必须**原样返回同一个对象**，不能包装成新对象。
await check("不干预的路径必须**原样返回同一个对象**，不能包装成新对象", async () => {
  const run = setup({ everyNSteps: 3 })
  const decision = { kind: 'enter', messages: [], startsRequestSeries: true }
  const out = await run(payloadOf(1, 1), decision)
  assert.equal(out, decision, '不干预时必须返回原对象')
})

// 14. blankEnding：末步是不是一条既没有正文、也没有工具调用的空回复
//
// 真实事故（session-05a78471）：模型把工具调用语法当 reasoning 吐了出来，
// 正文与 tool-call 全空，只有 13 个 output token 的 reasoning 残片。
// 驱动器判 completed，于是 391 步的一轮「正常结束」，任务还剩一大半。
await check("blankEnding：末步是不是一条既没有正文、也没有工具调用的空回复", async () => {
  const withContent = (content) => [{ role: 'assistant', content }]

  assert.equal(
    blankEnding(null, withContent([{ type: 'reasoning', text: '</｜｜DSML｜｜ invoke>' }])),
    true,
    '只有 reasoning 的空回复应判为崩溃',
  )
  assert.equal(
    blankEnding(null, withContent([{ type: 'text', text: '任务已完成。' }])),
    false,
    '有正文就不是空回复',
  )
  assert.equal(
    blankEnding(null, withContent([{ type: 'tool-call', name: 'x', arguments: '{}' }])),
    false,
    '有工具调用就不是空回复',
  )
  assert.equal(
    blankEnding(null, withContent([{ type: 'text', text: '   \n\t ' }])),
    true,
    '正文只有空白也算空回复',
  )
  assert.equal(
    blankEnding(null, withContent([
      { type: 'text', text: '接下来跑测试。' },
      { type: 'tool-call', name: 'bash', arguments: '{}' },
    ])),
    false,
    '正文+工具调用当然不是空回复',
  )
  assert.equal(blankEnding(null, withContent([])), true, '完全空的内容也算空回复')

  // 尾部不是 assistant 消息时跳过它，看最后一条 assistant。
  assert.equal(
    blankEnding(null, [
      { role: 'assistant', content: [{ type: 'reasoning', text: '残片' }] },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
    ]),
    true,
    '尾部有 user 消息时仍以最后一条 assistant 为准',
  )
  // 读不出来一律 undefined，由调用方保守处理（不放宽刹车一）。
  assert.equal(blankEnding(null, []), undefined, '空快照判不了')
  assert.equal(blankEnding(null, undefined ?? undefined), undefined, '没快照没 session 判不了')
  assert.equal(
    blankEnding({ session: { deriveMessages: () => [{ role: 'assistant', content: 'oops' }] } }),
    undefined,
    'content 不是数组时判不了',
  )
  assert.equal(
    blankEnding({
      session: {
        deriveMessages() {
          throw new Error('boom')
        },
      },
    }),
    undefined,
    '读 session 抛错时判不了，不冒泡',
  )
})

// 14b. shouldAutoResume 的 blankEnding 判据：放宽刹车一，但仍受配额与其它刹车约束
await check("shouldAutoResume 的 blankEnding 判据：放宽刹车一，但仍受配额与其它刹车约束", async () => {
  const okState = {
    turn: 1,
    step: 21, // 比检查点（第 20 步）晚一步
    injectedTurn: 1,
    injectedStep: 20,
    autoResumes: 0,
    resumedStep: 0,
  }
  const opts = { enabled: true, autoResume: true, maxAutoResumesPerTurn: 2 }
  const baseInput = {
    state: okState,
    turn: 1,
    opts,
    aborted: false,
    isSubagent: false,
    endedWithToolCall: false,
    declaredDone: false,
  }

  assert.equal(
    shouldAutoResume(baseInput),
    false,
    '普通情况下离检查点一步就不救（原有行为不变）',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, blankEnding: true }),
    true,
    '空回复崩溃时放宽刹车一，应该救',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, blankEnding: false }),
    false,
    '明确不是空回复时保持原判据',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, blankEnding: undefined }),
    false,
    '判不了时按未崩溃处理（保守）',
  )

  // 真实事故的步数形态：检查点在第 380 步，崩在第 391 步（差 11 步）。
  assert.equal(
    shouldAutoResume({
      ...baseInput,
      state: { ...okState, step: 391, injectedStep: 380 },
      blankEnding: true,
    }),
    true,
    'session-05a78471 的真实形态（差 11 步）应该被救回来',
  )

  // 其它刹车照旧优先：崩溃也不能越过用户取消 / 配额 / 子智能体 / 关闭开关。
  assert.equal(
    shouldAutoResume({ ...baseInput, blankEnding: true, aborted: true }),
    false,
    '用户取消优先于崩溃续跑',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, blankEnding: true, isSubagent: true }),
    false,
    '子智能体不因崩溃而续跑',
  )
  assert.equal(
    shouldAutoResume({
      ...baseInput,
      blankEnding: true,
      state: { ...okState, autoResumes: 2 },
    }),
    false,
    '配额用尽后崩溃也不救',
  )
  assert.equal(
    shouldAutoResume({
      ...baseInput,
      blankEnding: true,
      opts: { ...opts, autoResume: false },
    }),
    false,
    '关掉自动续跑后崩溃也不救',
  )
  assert.equal(
    shouldAutoResume({ ...baseInput, blankEnding: true, turn: 2 }),
    false,
    '崩溃判据仍要求注入发生在本轮',
  )
  assert.equal(
    shouldAutoResume({
      ...baseInput,
      blankEnding: true,
      state: { ...okState, injectedStep: 0 },
    }),
    false,
    '本轮从未注入过检查点时不救（短轮崩溃覆盖不到，这是已知局限）',
  )
})

// 15a. v0.5.1 服务端回归：完成宣告里的否定式收尾
await check("完成宣告：否定式收尾（没有问题/未发现）与再开工信号", async () => {
  const withText = (text) => ({
    session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text }] }] },
  })

  // 「没有任何遗留问题 / 没有问题 / 未发现问题」是收尾，不是「还没做完」。
  // 旧实现把 marker 前 12 字内出现的「没有/未」当否定词，这些真收尾全被判成未完成，
  // 自动续跑会在已完成时把轮次再拉回来。
  for (const done of [
    '现在没有任何遗留问题了，任务已完成。',
    '没有任何遗留问题了，任务已完成。',
    '现在没有任何问题，任务已完成。',
    '所有测试都通过了，没有发现问题，任务已完成。',
    '检查完毕，未发现问题，任务已完成。',
    '已经没有待办了，任务已完成。',
    '没有任何未完成项，任务已完成。',
    '所有工作都做完了，没有剩余事项。',
    '全部结束。',
    '本次任务到此结束。',
    '所有工作已全部结束，没有问题。',
    'Everything is finished.',
    'Task complete. No issues found.',
    'The work is complete.',
    'All tests pass, there are no problems. All done.',
  ]) {
    assert.equal(declaredComplete(withText(done)), true, '应是完成宣告：' + done)
  }

  // 否定词仍必须锚定在 marker 紧前方：真·未完成不能因为放宽而漏掉。
  for (const notDone of [
    '尚未全部完成，下一步继续处理 t3。',
    '还没全部完成。',
    'not all done yet',
    '还没有完全做完，任务已完成。',
    '还没有全部完成。',
  ]) {
    // 最后一句「任务已完成」在句末，属于真宣告——不在此列；其余必须判 false。
    if (notDone === '还没有完全做完，任务已完成。') continue
    assert.equal(declaredComplete(withText(notDone)), false, '仍是未完成：' + notDone)
  }

  // 宣告后面跟着再开工的信号（不论动词是什么）不算收尾。
  assert.equal(declaredComplete(withText('任务已完成。接下来进入第二阶段。')), false, '宣告后说接着做，不算收尾')
  assert.equal(declaredComplete(withText('第一阶段全部结束，接下来进入第二阶段。')), false, '「全部结束」后仍有下一步')
  assert.equal(declaredComplete(withText('第一阶段全部结束，然后开始第二阶段。')), false, '「然后开始」也要拦住')
  assert.equal(declaredComplete(withText('全部结束，接下来交付报告。')), false, '「接下来交付」同属续做')
  // 而真收尾尾部仍认。
  assert.equal(declaredComplete(withText('全部结束。')), true, '单独的「全部结束」是收尾')
  assert.equal(declaredComplete(withText('任务已完成。无需继续操作。')), true, '「无需继续」豁免不变')
})

// 15b. 子智能体运行时深度：dsh-subagent 0.3.x 把深度写在 AgentOptions.subagentDepth，
// 持久化 header 可能读不到或没写全。旧实现只认 header 和一个不存在的 roots()。
await check("子智能体运行时深度：AgentOptions.subagentDepth 与冷启动 header 不可读", async () => {
  const childByOption = {
    id: 'child-opt',
    options: { provider: 'p', model: 'm', subagentDepth: 1 },
    session: { id: 'child-opt', header: { id: 'child-opt' } },
  }
  // 真实 0.3.0-rc.2 的 AgentRegistry 形状：有 get/list，没有 roots。
  const dshRegistry = {
    get: (id) => (id === 'child-opt' ? childByOption : id === 'main-opt' ? mainAgentForOpt : undefined),
    list: () => [childByOption, mainAgentForOpt],
  }
  const mainAgentForOpt = {
    id: 'main-opt',
    options: { provider: 'p', model: 'm' },
    session: { id: 'main-opt', header: { id: 'main-opt' } },
  }
  assert.equal(isSubagent(childByOption, dshRegistry), true, 'options.subagentDepth=1 应判为子智能体')
  assert.equal(isSubagent(mainAgentForOpt, dshRegistry), false, '顶级 agent 仍为主智能体')
  // 冷启动 header 读不到（抛错）时也能靠运行时深度判。
  const coldChild = {
    id: 'cold',
    options: { subagentDepth: 2 },
    get session() {
      throw new Error('header unavailable')
    },
  }
  assert.equal(isSubagent(coldChild, undefined), true, 'header 不可读时仍能靠运行时深度判为子智能体')
  // fork（有 parentSession / isSeeded，无深度）不受影响。
  const forkByOpt = {
    id: 'fork-opt',
    options: { provider: 'p', model: 'm' },
    session: { id: 'fork-opt', header: { id: 'fork-opt', parentSession: 'p', isSeeded: true } },
  }
  assert.equal(isSubagent(forkByOpt, dshRegistry), false, 'fork 仍是主智能体')

  // 端到端：pre-step 不向「只有 options.subagentDepth」的子智能体注入；
  // 注册表只有 get/list（无 roots）时也不抛错、主智能体照常汇报。
  const runReal = setup({ everyNSteps: 2 }, dshRegistry)
  const dChild = await runReal(payloadOf(2, 1, { agent: childByOption }), base)
  assert.equal(dChild.messages.length, 0, '运行时深度判定的子智能体不汇报')
  const dMain = await runReal(payloadOf(2, 1, { agent: mainAgentForOpt }), base)
  assert.equal(dMain.messages.length, 1, '主智能体照常汇报')
})

const finishEvent = (kind, extra = {}) => ({
  type: 'assistant/message',
  data: {
    stream: [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind } } }],
    ...extra,
  },
})

// 15c. max-tokens 截断不是「说完就停」，也不是空回复崩溃。
await check("lastFinishKind 识别 finish 原因（max-tokens / stop / 无记录）", async () => {
  const agentWithEvents = (events, content) => ({
    session: {
      id: 'm',
      header: { id: 'm' },
      deriveMessages: () => [{ role: 'assistant', content }],
      snapshotEvents: () => events,
    },
  })
  assert.equal(lastFinishKind(agentWithEvents([finishEvent('max-tokens')], [{ type: 'text', text: '半句' }])), 'max-tokens')
  assert.equal(lastFinishKind(agentWithEvents([finishEvent('stop')], [{ type: 'text', text: '完成' }])), 'stop')
  assert.equal(lastFinishKind(agentWithEvents([], [])), undefined, '没有 finish 记录时判不了')
  assert.equal(lastFinishKind({ id: 'old-session-shape' }), undefined, '没有 snapshotEvents 时判不了，不抛错')
  assert.equal(
    lastFinishKind({ session: { snapshotEvents: () => { throw new Error('x') } } }),
    undefined,
    '读事件抛错时返回 undefined',
  )
})

await check("max-tokens 截断：shouldAutoResume 不续跑（含空回复）", async () => {
  const okState = { turn: 1, step: 10, injectedTurn: 1, injectedStep: 10, autoResumes: 0, resumedStep: 0 }
  const opts = { enabled: true, autoResume: true, maxAutoResumesPerTurn: 2 }
  const input = {
    state: okState,
    turn: 1,
    opts,
    aborted: false,
    isSubagent: false,
    endedWithToolCall: false,
    declaredDone: false,
    blankEnding: false,
  }
  assert.equal(shouldAutoResume(input), true, '基准：检查点上纯文本收尾照旧续跑')
  assert.equal(shouldAutoResume({ ...input, finishKind: 'stop' }), true, '正常说完照旧')
  assert.equal(shouldAutoResume({ ...input, finishKind: 'max-tokens' }), false, 'max-tokens 截断不续跑')
  assert.equal(
    shouldAutoResume({ ...input, finishKind: 'max-tokens', blankEnding: true }),
    false,
    '截断的空回复不借空白口子续跑',
  )
})

await check("max-tokens 截断：端到端停在检查点也不续跑，finish=stop 照旧续跑", async () => {
  const run = setup({ everyNSteps: 10 })
  const stop = turnStoppingHandler()
  const truncated = steerableAgent({
    session: {
      id: 'm',
      header: { id: 'm' },
      deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: '我先说明……（被截断' }] }],
      snapshotEvents: () => [finishEvent('max-tokens')],
    },
  })
  await run(payloadOf(10, 1, { agent: truncated.agent }), base)
  stop({ agent: truncated.agent, turn: 1, signal: { aborted: false } })
  assert.equal(truncated.steered.length, 0, 'max-tokens 截断的收尾不该被续跑')

  // 同样停在检查点上、finish 为 stop 的纯文本收尾 → 照常续跑。
  const normalStop = steerableAgent({
    session: {
      id: 'm',
      header: { id: 'm' },
      deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: '进度说明……' }] }],
      snapshotEvents: () => [finishEvent('stop')],
    },
  })
  await run(payloadOf(10, 1, { agent: normalStop.agent }), base)
  stop({ agent: normalStop.agent, turn: 1, signal: { aborted: false } })
  assert.equal(normalStop.steered.length, 1, 'finish=stop 的检查点收尾仍照旧续跑')
})

await check("max-tokens 截断的空回复不是空回复崩溃，不续跑", async () => {
  const run = setup({ everyNSteps: 10 })
  const stop = turnStoppingHandler()
  const truncatedBlank = steerableAgent({
    session: {
      id: 'm',
      header: { id: 'm' },
      deriveMessages: () => [{ role: 'assistant', content: [] }],
      snapshotEvents: () => [finishEvent('max-tokens')],
    },
  })
  await run(payloadOf(10, 1, { agent: truncatedBlank.agent }), base)
  stop({ agent: truncatedBlank.agent, turn: 1, signal: { aborted: false } })
  assert.equal(truncatedBlank.steered.length, 0, 'max-tokens 截断产生的空内容不是崩溃，不该续跑')
})

// 14c. 端到端：空回复崩溃 → 真的 steer 了续跑提示；正常文本收尾 → 不 steer
await check("端到端：空回复崩溃 → 真的 steer 了续跑提示；正常文本收尾 → 不 steer", async () => {
  const run = setup({ everyNSteps: 10 })
  const stop = turnStoppingHandler()

  // 崩溃形态：第 10 步注入检查点，第 11 步崩成空回复。
  const crashed = steerableAgent({
    session: {
      id: 'main',
      header: { id: 'main' },
      deriveMessages: () => [
        { role: 'assistant', content: [{ type: 'reasoning', text: '</｜｜DSML｜｜ invoke>' }] },
      ],
    },
  })
  await run(payloadOf(10, 1, { agent: crashed.agent }), base)
  await run(payloadOf(11, 1, { agent: crashed.agent }), base)
  stop({ agent: crashed.agent, turn: 1, signal: { aborted: false } })
  assert.equal(crashed.steered.length, 1, '空回复崩溃时应该 steer 一条续跑提示')

  // 正常收尾：同样的步数，但末步有正文 —— 不该被救。
  const normal = steerableAgent({
    session: {
      id: 'main',
      header: { id: 'main' },
      deriveMessages: () => [
        { role: 'assistant', content: [{ type: 'text', text: '任务已完成。' }] },
      ],
    },
  })
  await run(payloadOf(10, 1, { agent: normal.agent }), base)
  await run(payloadOf(11, 1, { agent: normal.agent }), base)
  stop({ agent: normal.agent, turn: 1, signal: { aborted: false } })
  assert.equal(normal.steered.length, 0, '正常收尾在离开检查点后不该被救')
})

// 16. v0.6.0：提示词精简重构 + 目标锚点（初始 / 当前长期，防目标漂移）
await check("v0.6.0：提示词精简重构 + 目标锚点（初始 / 当前长期，防目标漂移）", async () => {
  // 16a. 默认提示词模板本身的硬指标。
  const tpl = Config({}).prompt.get()
  const chars = [...tpl]
  assert.ok(chars.length <= 300, '默认模板应 ≤300 字（旧 414 字），实际 ' + chars.length)
  assert.equal(chars.length, 291, '模板字数锁定，防止以后又悄悄膨胀')
  for (const token of ['{{step}}', '{{every}}', '{{initialGoal}}', '{{currentGoal}}']) {
    assert.ok(tpl.includes(token), '模板应包含占位符 ' + token)
  }
  // 五个报告字段与三条硬约束一个都不能少。
  for (const field of ['在做｜', '已做｜', '下一步｜', '卡点｜', '目标核对｜']) {
    assert.ok(tpl.includes(field), '模板缺少字段 ' + field)
  }
  for (const rule of ['只写正文', '不新建或改文档', '不加标题', '不维护或推算步数', '真实工具调用收尾', '任务已完成', '≤8 行']) {
    assert.ok(tpl.includes(rule), '模板缺少约束：' + rule)
  }
  // 防漂移指令：一致写一致，不一致要区分「用户改向」与「自己偏航」。
  for (const phrase of ['一致写「一致」', '用户改向照办', '偏航立即拉回']) {
    assert.ok(tpl.includes(phrase), '模板缺少防漂移指令：' + phrase)
  }

  // 16b. goalAnchors 纯函数：只读、永不抛错、输出已压缩。
  const mkAgent = ({ messages = [], events = [] } = {}) => ({
    session: {
      id: 'm',
      header: { id: 'm' },
      deriveMessages: () => messages,
      snapshotEvents: () => events,
    },
  })
  const human = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const goalEvent = (data) => ({ type: 'goal/change', data })

  // 只有人类消息：初始 = 最早一条人类消息，当前 = 同初始。
  {
    const a = mkAgent({
      messages: [
        human('  把 dsh-step-pause 的提示词优化到更省 token、更清晰，并防止目标漂移  '),
        human('继续'),
        { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
      ],
    })
    const anchors = goalAnchors(a)
    assert.equal(anchors.initialGoal, '把 dsh-step-pause 的提示词优化到更省 token、更清晰，并防止目标漂移', '初始取最早人类消息并压成单行')
    assert.equal(anchors.currentGoal, '同初始', '没有结构化 goal 时当前就是同初始')
  }
  // 临时确认（「继续」）不会被当成初始目标——因为最早那条才是；但插件自己的提示词、上下文类消息都跳过。
  {
    const a = mkAgent({
      messages: [
        { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>…' }] },
        { role: 'user', source: { kind: 'step-pause' }, content: [{ type: 'text', text: '[自动 · 分步暂停 · 第 20 步]…' }] },
        { role: 'assistant', content: [{ type: 'text', text: '开始' }] },
        human('真正的人类目标：修好插件'),
      ],
    })
    const anchors = goalAnchors(a)
    assert.equal(anchors.initialGoal, '真正的人类目标：修好插件', '上下文消息与插件自己的提示不算初始目标')
  }
  // 结构化 goal：初始取首个目标，当前取最新；clear 之后当前回落到「同初始」，初始不变。
  {
    const a = mkAgent({
      events: [
        goalEvent({ operation: 'create', goal: { objective: '初始目标：让长任务不再黑盒' }, roundsStarted: 0 }),
        goalEvent({ operation: 'edit', goal: { objective: '初始目标：让长任务不再黑盒（补：加状态栏）' }, roundsStarted: 2 }),
      ],
      messages: [human('人类的第一条消息（会被结构化目标盖过）')],
    })
    const anchors = goalAnchors(a)
    assert.equal(anchors.initialGoal, '初始目标：让长任务不再黑盒', '初始目标取首个结构化 goal，而不是最新')
    assert.equal(anchors.currentGoal, '初始目标：让长任务不再黑盒（补：加状态栏）', '当前长期目标取最新结构化 goal')
    // clear 之后：当前回落到「同初始」，初始仍保留最初的目标。
    const cleared = mkAgent({
      events: [
        goalEvent({ operation: 'create', goal: { objective: '旧目标' } }),
        goalEvent({ operation: 'clear', cleared: { id: 'g1', revision: 2 } }),
      ],
    })
    assert.equal(goalAnchors(cleared).initialGoal, '旧目标', 'clear 不影响已记录的初始')
    assert.equal(goalAnchors(cleared).currentGoal, '同初始', 'clear 后当前回落到同初始')
  }
  // 超长目标压缩到上限，且不把代理对（emoji）劈成半个。
  {
    const long = '🎯'.repeat(100) + '结尾'
    const anchors = goalAnchors(mkAgent({ messages: [human(long)] }))
    assert.equal([...anchors.initialGoal].length <= GOAL_SUMMARY_MAX_CHARS, true, '初始目标应截到上限内')
    assert.ok(anchors.initialGoal.endsWith('…'), '超长目标应以省略号结尾')
    assert.equal(anchors.initialGoal.includes('\uFFFD'), false, '不能劈坏 emoji')
    const longCurrent = goalAnchors(mkAgent({ events: [goalEvent({ operation: 'create', goal: { objective: long } })] }))
    assert.equal([...longCurrent.currentGoal].length <= GOAL_SUMMARY_MAX_CHARS, true, '当前目标同样截到上限内')
  }
  // 换行与多空白压成单行。
  assert.equal(goalAnchors(mkAgent({ messages: [human('第一行\n\n  第二行\t第三行')] })).initialGoal, '第一行 第二行 第三行', '多行目标压成单行')
  // 什么都没有 / 全抛错：回落占位文本，不抛。
  assert.deepEqual(goalAnchors(mkAgent()), { initialGoal: '未记录', currentGoal: '同初始' })
  assert.deepEqual(goalAnchors(null), { initialGoal: '未记录', currentGoal: '同初始' })
  assert.deepEqual(goalAnchors({ session: { deriveMessages: () => { throw new Error('x') }, snapshotEvents: () => { throw new Error('y') } } }), { initialGoal: '未记录', currentGoal: '同初始' }, '读取抛错时回落占位文本')
  assert.deepEqual(goalAnchors(undefined), { initialGoal: '未记录', currentGoal: '同初始' })

  // 16c. 端到端：pre-step 注入的提示词里带上了两个目标锚点。
  {
    const target = '给 dsh-step-pause 做提示词优化：更省 token、更清晰、更全面，并防止目标漂移'
    const a = {
      id: 'g1',
      session: {
        id: 'g1',
        header: { id: 'g1' },
        deriveMessages: () => [human(target)],
        snapshotEvents: () => [],
      },
    }
    const run = setup({ everyNSteps: 2 })
    const d = await run(payloadOf(2, 1, { agent: a }), base)
    const text = d.messages[0].content[0].text
    assert.ok(text.includes('初始「' + target + '」'), '注入内容应含初始目标')
    assert.ok(text.includes('当前长期「同初始」'), '没有结构化 goal 时当前长期显示同初始')
    assert.ok(text.includes('第 2 步／每 2 步'), '步数占位符照常渲染')
    assert.equal(/{{|}}/.test(text), false, '所有占位符都应被替换')
    assert.ok([...text].length <= 300, '真实渲染应 ≤300 字，实际 ' + [...text].length)
  }
  // 16d. 结构化 goal 被编辑后，检查点里同时出现「最初」与「现在」，让模型能看出偏航。
  {
    const a = {
      id: 'g2',
      session: {
        id: 'g2',
        header: { id: 'g2' },
        deriveMessages: () => [],
        snapshotEvents: () => [
          goalEvent({ operation: 'create', goal: { objective: '交付可用插件并更新文档' } }),
          goalEvent({ operation: 'edit', goal: { objective: '继续写更多测试' } }),
        ],
      },
    }
    const run = setup({ everyNSteps: 2 })
    const d = await run(payloadOf(2, 1, { agent: a }), base)
    const text = d.messages[0].content[0].text
    assert.ok(text.includes('初始「交付可用插件并更新文档」'))
    assert.ok(text.includes('当前长期「继续写更多测试」'))
  }
  // 16e. 自定义提示词不用目标占位符时，不读会话历史（零开销）。
  {
    let reads = 0
    const a = { id: 'noread', session: { id: 'noread', header: { id: 'noread' }, deriveMessages: () => { reads++; return [] }, snapshotEvents: () => { reads++; return [] } } }
    const run = setup({ everyNSteps: 2, prompt: '只说进度 P{{step}}' })
    const d = await run(payloadOf(2, 1, { agent: a }), base)
    assert.equal(d.messages[0].content[0].text, '只说进度 P2')
    assert.equal(reads, 0, '自定义模板不用目标占位符时不应读会话历史')
  }
  // 16f. 续跑提示词同样带目标锚点，并且仍然短（≤旧版 147 字）。
  {
    const goalText = '把 dsh-step-pause 的续跑提示也带上目标，防止跑偏'
    const { agent, steered } = steerableAgent({
      session: { id: 'main', header: { id: 'main' }, deriveMessages: () => [human(goalText), { role: 'assistant', content: [{ type: 'text', text: '进度……' }] }] },
    })
    const run = setup({ everyNSteps: 10 })
    const stop = turnStoppingHandler()
    await run(payloadOf(10, 1, { agent }), base)
    stop({ agent, turn: 1, signal: { aborted: false } })
    assert.equal(steered.length, 1)
    const text = steered[0].content[0].text
    assert.ok(text.startsWith('[自动 · 分步暂停 · 续跑检查]'), '续跑提示签名不变（真实日志统计脚本靠它识别）')
    assert.ok(text.includes('初始「' + goalText + '」'), '续跑提示应含初始目标')
    assert.ok(text.includes('当前长期「同初始」'), '续跑提示应含当前长期目标')
    assert.ok(text.includes('任务已完成'), '退出出口不变')
    assert.equal(/{{|}}/.test(text), false, '续跑提示里不应残留占位符')
    assert.ok([...text].length <= 200, '带目标后仍在 200 字内，实际 ' + [...text].length)
  }

  // 16g. 整体协调：turn-stopping 按需读会话、且一次 turn-stopping 只读一遍。
  {
    const goalText = '把 dsh-step-pause 整体协调优化一遍'
    const finishStop = { type: 'assistant/message', data: { stream: [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } }] } }
    let derivations = 0
    let snapshots = 0
    const counted = (events = []) => ({
      id: 'main',
      session: {
        id: 'main',
        header: { id: 'main' },
        deriveMessages() {
          derivations += 1
          return [human(goalText), { role: 'assistant', content: [{ type: 'text', text: '进度……' }] }]
        },
        snapshotEvents() {
          snapshots += 1
          return events
        },
      },
      steer: steerableAgent().agent.steer,
    })

    // 关掉自动续跑：turn-stopping 直接放手，历史一次都不读（之前的实现也会读）。
    {
      const a = counted()
      const steered = []
      a.steer = (m) => steered.push(m)
      const run = setup({ everyNSteps: 10, autoResume: false })
      await run(payloadOf(10, 1, { agent: a }), base)
      const beforeD = derivations
      const beforeS = snapshots
      turnStoppingHandler()({ agent: a, turn: 1, signal: { aborted: false } })
      assert.equal(steered.length, 0)
      assert.equal(derivations - beforeD, 0, 'autoResume=false 时 turn-stopping 不应读 deriveMessages')
      assert.equal(snapshots - beforeS, 0, 'autoResume=false 时 turn-stopping 不应读 snapshotEvents')
    }
    // 用户已取消：同样一次都不读。
    {
      const a = counted()
      const steered = []
      a.steer = (m) => steered.push(m)
      const run = setup({ everyNSteps: 10 })
      await run(payloadOf(10, 1, { agent: a }), base)
      const beforeD = derivations
      const beforeS = snapshots
      turnStoppingHandler()({ agent: a, turn: 1, signal: { aborted: true } })
      assert.equal(steered.length, 0)
      assert.equal(derivations - beforeD, 0, '已取消时 turn-stopping 不应读 deriveMessages')
      assert.equal(snapshots - beforeS, 0, '已取消时 turn-stopping 不应读 snapshotEvents')
    }
    // 正常触发续跑：finish 判据、完成宣告判据、空白判据、续跑提示的目标锚点共用同一份快照。
    {
      const a = counted([finishStop])
      const steered = []
      a.steer = (m) => steered.push(m)
      const run = setup({ everyNSteps: 10 })
      await run(payloadOf(10, 1, { agent: a }), base)
      const beforeD = derivations
      const beforeS = snapshots
      turnStoppingHandler()({ agent: a, turn: 1, signal: { aborted: false } })
      assert.equal(steered.length, 1, '正常情况仍应续跑')
      assert.equal(derivations - beforeD, 1, '一次 turn-stopping 只读一遍 deriveMessages，实际 ' + (derivations - beforeD))
      assert.equal(snapshots - beforeS, 1, '一次 turn-stopping 只读一遍 snapshotEvents，实际 ' + (snapshots - beforeS))
      const text = steered[0].content[0].text
      assert.ok(text.includes('初始「' + goalText + '」'), '续跑提示应含初始目标（来自同一份 messages 快照）')
    }
    // 直接调用也接受预取快照：不再问 session。
    {
      const touch = { session: { snapshotEvents() { throw new Error('不该被调用') }, deriveMessages() { throw new Error('不该被调用') } } }
      const snap = [human('预取快照里的目标')]
      assert.deepEqual(goalAnchors(touch, snap, []), { initialGoal: '预取快照里的目标', currentGoal: '同初始' }, 'goalAnchors 应接受预取快照')
      assert.equal(lastFinishKind(touch, [finishStop]), 'stop', 'lastFinishKind 应接受预取事件快照')
    }
  }
})


// 17. 配置容错：未经 schema 的裸配置、非法类型与抛错的 volatile 引用都回落默认值
await check("配置容错：未经 schema 的裸配置与非法值回落默认", async () => {
  const injects = async (config, step) => {
    const run = setup(config)
    const a = steerableAgent()
    return (await run(payloadOf(step, 1, { agent: a.agent }), base)).messages.length
  }
  assert.equal(await injects(undefined, 20), 1, '无配置时按默认每 20 步注入')
  assert.equal(await injects(undefined, 10), 0, '默认 N=20 时第 10 步不注入')
  assert.equal(await injects({ everyNSteps: '  ' }, 20), 1, '纯空白字符串回落默认 20')
  assert.equal(await injects({ everyNSteps: '  ' }, 2), 0, '纯空白字符串回落默认 20（不是被 Number 成 0 再夹到 2）')
  assert.equal(await injects({ everyNSteps: 'abc' }, 20), 1, '非数字字符串回落默认 20')
  assert.equal(await injects({ everyNSteps: 'abc' }, 2), 0, '非数字字符串回落默认 20（不是夹到 2）')
  assert.equal(await injects({ everyNSteps: true }, 2), 0, '布尔不当作数字（true 不应变成 N=2）')
  assert.equal(await injects({ everyNSteps: '10' }, 10), 1, '数字字符串 10 可用')
  assert.equal(await injects({ everyNSteps: 1 }, 1), 0, 'N=1 运行时夹到 2（第 1 步仍不汇报）')
  assert.equal(await injects({ everyNSteps: 1 }, 2), 1, 'N=1 夹到 2 后第 2 步命中')
  assert.equal(await injects({ everyNSteps: 9999 }, 500), 1, 'N 上界夹到 500')
  assert.equal(await injects({ everyNSteps: 10.9 }, 10), 1, '小数 N 截断为 10')
  assert.equal(await injects({ everyNSteps: { get() { throw new Error('boom') } } }, 20), 1, 'volatile get() 抛错时回落默认 N=20')

  // maxReportsPerTurn 非法值回落 0（不限）：三次都应注入
  {
    const run = setup({ everyNSteps: 2, maxReportsPerTurn: 'abc' })
    const a = steerableAgent()
    for (const s of [2, 4, 6]) {
      const d = await run(payloadOf(s, 1, { agent: a.agent }), base)
      assert.equal(d.messages.length, 1, 'maxReportsPerTurn 非法回落 0（不限），第 ' + s + ' 步应注入')
    }
  }
  // prompt 空白 / 非字符串回落默认模板
  {
    const run = setup({ everyNSteps: 2, prompt: '   ' })
    const a = steerableAgent()
    const d = await run(payloadOf(2, 1, { agent: a.agent }), base)
    assert.ok(d.messages[0].content[0].text.includes('一次性检查点'), '空白 prompt 回落默认模板')
  }
  {
    const run = setup({ everyNSteps: 2, prompt: 123 })
    const a = steerableAgent()
    const d = await run(payloadOf(2, 1, { agent: a.agent }), base)
    assert.ok(d.messages[0].content[0].text.includes('一次性检查点'), '非字符串 prompt 回落默认模板')
  }
  // maxAutoResumesPerTurn 负数夹到 0（关闭续跑）
  {
    const run = setup({ everyNSteps: 10, maxAutoResumesPerTurn: -5 })
    const a = steerableAgent()
    const stop = turnStoppingHandler()
    await run(payloadOf(10, 1, { agent: a.agent }), base)
    stop({ agent: a.agent, turn: 1, signal: { aborted: false } })
    assert.equal(a.steered.length, 0, 'maxAutoResumesPerTurn 负数夹到 0，不续跑')
  }
})

// 18. lastFinishKind 边界：缺事件 API / 畸形 stream / 无 kind 一律 undefined
await check("lastFinishKind 边界：缺事件 API / 畸形 stream / 无 kind 返回 undefined", async () => {
  const ev = (event) => ({ snapshotEvents: () => [event] })
  const finish = (kind) => ({ type: 'chunk', chunk: { type: 'finish', reason: { kind } } })
  assert.equal(lastFinishKind({}, []), undefined, '空事件')
  assert.equal(lastFinishKind({ session: {} }, undefined), undefined, '无 snapshotEvents')
  assert.equal(lastFinishKind({ session: { snapshotEvents() { throw new Error('boom') } } }), undefined, 'snapshotEvents 抛错')
  assert.equal(lastFinishKind({ session: { snapshotEvents: () => 'nope' } }), undefined, 'snapshotEvents 返回非数组')
  assert.equal(lastFinishKind({ session: ev({ type: 'user/message' }) }), undefined, '没有 assistant 事件')
  assert.equal(lastFinishKind({ session: ev({ type: 'assistant/message', data: { stream: 'x' } }) }), undefined, 'stream 不是数组')
  assert.equal(lastFinishKind({ session: ev({ type: 'assistant/message', data: { stream: [{ type: 'chunk', chunk: { type: 'text' } }] } }) }), undefined, '没有 finish 块')
  assert.equal(lastFinishKind({ session: ev({ type: 'assistant/message', data: { stream: [{ type: 'chunk', chunk: { type: 'finish', reason: {} } }] } }) }), undefined, 'finish 没有字符串 kind')
  assert.equal(lastFinishKind({ session: ev({ type: 'assistant/message', data: { stream: [finish(42)] } }) }), undefined, 'finish kind 非字符串')
  assert.equal(lastFinishKind({ session: ev({ type: 'assistant/attempt', data: { stream: [{ type: 'other' }, finish('max-tokens')] } }) }), 'max-tokens', 'assistant/attempt 也认')
  assert.equal(
    lastFinishKind({ session: { snapshotEvents: () => [{ type: 'assistant/message', data: { stream: [finish('stop')] } }, { type: 'assistant/message', data: { stream: [] } }] } }),
    undefined,
    '最后一条 assistant 事件没有 finish 时不往前翻',
  )
  const revoked = Proxy.revocable([], {})
  revoked.revoke()
  assert.equal(lastFinishKind({}, revoked.proxy), undefined, '事件快照读取抛错 → undefined')
})

// 19. goalAnchors 边界：清理 / 无效 goal / 截断 / 读取异常
await check("goalAnchors 边界：清理 / 无效 goal / 截断 / 读取异常", async () => {
  const goalEvent = (data) => ({ type: 'goal/change', data })
  const human = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  // 无效 data / 空 objective 被跳过；clear 之后 current 回到「同初始」，initial 保留
  const events = [
    goalEvent(null),
    goalEvent({ operation: 'create', goal: { objective: '   ' } }),
    goalEvent({ operation: 'create', goal: { objective: '目标A' } }),
    goalEvent({ operation: 'clear' }),
  ]
  assert.deepEqual(goalAnchors({}, [], events), { initialGoal: '目标A', currentGoal: '同初始' }, 'clear 后 current 回落，initial 保留')
  // clear 后再立新目标：initial 仍取最早，current 取最新
  const events2 = [
    goalEvent({ operation: 'create', goal: { objective: '目标A' } }),
    goalEvent({ operation: 'clear' }),
    goalEvent({ operation: 'edit', goal: { objective: '目标B' } }),
  ]
  assert.deepEqual(goalAnchors({}, [], events2), { initialGoal: '目标A', currentGoal: '目标B' }, 'clear 后再立新目标')
  // 结构化目标读不到时回落到人类消息；非 user 来源、空文本、插件自己的提示都被跳过
  const messages = [
    { role: 'user', source: { kind: 'step-pause' }, content: [{ type: 'text', text: '插件提示' }] },
    { role: 'user', source: { kind: 'user' }, content: 'not-array' },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '[自动 · 分步暂停 · 第 20 步] 提示' }] },
    { role: 'assistant', source: { kind: 'user' }, content: [{ type: 'text', text: '助手说的' }] },
    human('真正的人类目标'),
  ]
  assert.deepEqual(goalAnchors({}, messages, []), { initialGoal: '真正的人类目标', currentGoal: '同初始' }, '回落取第一条真正的人类消息')
  // 读取异常：events/messages 都读不到 → 占位文本
  const broken = { session: { snapshotEvents() { throw new Error('e') }, deriveMessages() { throw new Error('m') } } }
  assert.deepEqual(goalAnchors(broken), { initialGoal: '未记录', currentGoal: '同初始' }, '读取异常回落占位文本')
  // 快照非数组：按读不到处理
  assert.deepEqual(goalAnchors({ session: { snapshotEvents: () => 'x', deriveMessages: () => 'y' } }, undefined, undefined), { initialGoal: '未记录', currentGoal: '同初始' }, '快照非数组按读不到处理')
  // 超长目标压成单行、总长不超过 60 且以省略号结尾
  const long = '第一行目标\n' + '很长'.repeat(80)
  const r = goalAnchors({}, [human(long)], [])
  assert.equal([...r.initialGoal].length, 60, '截断后总长正好 60')
  assert.ok(r.initialGoal.endsWith('…'), '截断后以省略号结尾')
  assert.ok(!r.initialGoal.includes('\n'), '多行压成单行')
  // 遍历本身抛错：两段读取各自兜底，互不影响
  const throwingEvents = []
  Object.defineProperty(throwingEvents, Symbol.iterator, { value() { throw new Error('events boom') } })
  assert.deepEqual(goalAnchors({}, [human('人类目标')], throwingEvents), { initialGoal: '人类目标', currentGoal: '同初始' }, '结构化事件遍历抛错时回落到人类消息')
  const throwingMessages = []
  Object.defineProperty(throwingMessages, Symbol.iterator, { value() { throw new Error('messages boom') } })
  assert.deepEqual(goalAnchors({}, throwingMessages, []), { initialGoal: '未记录', currentGoal: '同初始' }, '消息遍历抛错时回落占位文本')
})

// 20. 畸形消息输入：三个纯函数保守返回、不抛错
await check("畸形消息输入：endedWithToolCall / blankEnding / declaredComplete 保守返回", async () => {
  assert.equal(endedWithToolCall({}, []), undefined, '空消息 → undefined')
  assert.equal(endedWithToolCall({}, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]), undefined, '没有 assistant 消息 → undefined')
  assert.equal(endedWithToolCall({}, [{ role: 'assistant', content: 'text' }]), undefined, 'content 非数组 → undefined')
  assert.equal(endedWithToolCall({}, [{ role: 'assistant', content: [{ type: 'tool-call' }] }]), true, '含 tool-call → true')
  assert.equal(endedWithToolCall({}, [{ role: 'assistant', content: [{ type: 'text', text: 'x' }] }]), false, '纯文本 → false')
  assert.equal(endedWithToolCall({ session: { deriveMessages: () => 'nope' } }), undefined, 'deriveMessages 返回非数组 → undefined')

  assert.equal(blankEnding({}, []), undefined, '空消息 → undefined')
  assert.equal(blankEnding({}, [{ role: 'assistant', content: 'x' }]), undefined, 'content 非数组 → undefined')
  assert.equal(blankEnding({}, [{ role: 'assistant', content: [{ type: 'text', text: '   ' }] }]), true, '只有空白文本算空回复')
  assert.equal(blankEnding({}, [{ role: 'assistant', content: [{ type: 'tool-call' }] }]), false, '有 tool-call 不算空回复')

  assert.equal(declaredComplete({}, []), false, '空消息 → false')
  assert.equal(declaredComplete({}, [{ role: 'assistant', content: 'text' }]), false, 'content 非数组 → false')
  assert.equal(declaredComplete({}, [{ role: 'assistant', content: [{ type: 'text', text: '---\n✅\n' }] }]), false, '只有装饰符号 → false')
  assert.equal(declaredComplete({}, [{ role: 'assistant', content: [{ type: 'text', text: '已完成 3 个' }] }]), false, 'marker 后跟数字计数不算收尾')
})

// 21. isSubagent 畸形输入与注册表异常不误伤主智能体
await check("isSubagent 畸形输入与注册表异常不误伤", async () => {
  const headerBoom = { id: 'h1', session: { get header() { throw new Error('boom') } } }
  assert.equal(isSubagent(headerBoom), false, 'header 抛错时按主智能体处理')
  const optionsBoom = { id: 'o1', session: { header: { id: 'o1' } }, get options() { throw new Error('boom') } }
  assert.equal(isSubagent(optionsBoom), false, 'options 抛错时按主智能体处理')
  assert.equal(isSubagent({ id: 'r1', session: { header: { id: 'r1' } } }, { roots() { throw new Error('boom') } }), false, 'roots 抛错不误伤')
  assert.equal(
    isSubagent({ id: 'r2', session: { header: { id: 'r2' } } }, { roots: () => [{ id: 'main' }], get() { throw new Error('boom') } }),
    false,
    'get 抛错不误伤',
  )
  assert.equal(isSubagent({ id: 'r3', session: { header: { id: 'r3' } } }, {}), false, '无 roots 时按主智能体')
  assert.equal(isSubagent({ session: { header: {} } }, { roots: () => [{ id: 'main' }], get: () => undefined }), false, '没有 id 时不下结论')
  assert.equal(isSubagent({ id: 'r4', session: { header: { delegationDepth: 1 } } }, { roots: () => [{ id: 'r4' }] }), true, 'header delegationDepth > 0 仍优先判子智能体')
})

// 22. 异常兜底：decorate 抛错 / logger 抛错 / turn-stopping 外层异常都不弄坏主循环
await check("异常兜底：decorate 抛错 / logger 抛错 / turn-stopping 外层异常都不弄坏主循环", async () => {
  const decision = { kind: 'enter', messages: [] }
  const boomPayload = { agent: { id: 'a' }, get turn() { throw new Error('turn boom') }, step: 2, signal: { aborted: false } }
  const mkCtx = (logger) => ({
    ...(logger ? { logger } : {}),
    on(name, fn, opts) { handlers.push({ name, fn, opts }); return () => {} },
    get() { return undefined },
  })

  // decorate 内部异常 → 捕获、记日志、原样返回下游 decision
  {
    const warns = []
    handlers.length = 0
    apply(mkCtx({ warn: (...args) => warns.push(args) }), { everyNSteps: 2 })
    const h = handlers.find((x) => x.name === 'agent/pre-step')
    const d = await h.fn(boomPayload, async () => decision)
    assert.equal(d, decision, '异常时返回下游原决策（同一对象）')
    assert.equal(warns.length, 1, '应记一条 warn，实际 ' + warns.length)
    assert.ok(String(warns[0][0]).includes('pre-step decorate failed'), '日志应标明 pre-step 失败，实际 ' + warns[0][0])
  }
  // logger.warn 自己也抛错 → 吞掉，仍返回原决策
  {
    handlers.length = 0
    apply(mkCtx({ warn() { throw new Error('logger boom') } }), { everyNSteps: 2 })
    const h = handlers.find((x) => x.name === 'agent/pre-step')
    const d = await h.fn(boomPayload, async () => decision)
    assert.equal(d, decision, 'logger 抛错也不影响主流程')
  }
  // turn-stopping 外层：options 读取抛错 → 吞掉并记日志，不 steer
  {
    const warns = []
    let steered = 0
    handlers.length = 0
    apply(mkCtx({ warn: (...args) => warns.push(args) }), { everyNSteps: 2, get enabled() { throw new Error('config boom') } })
    const stop = handlers.find((x) => x.name === 'agent/turn-stopping').fn
    assert.doesNotThrow(() => stop({ agent: { id: 'a3', steer() { steered += 1 } }, turn: 1, signal: { aborted: false } }))
    assert.equal(steered, 0, '配置读取抛错时不得 steer')
    assert.equal(warns.length, 1, '应记一条 warn')
    assert.ok(String(warns[0][0]).includes('turn-stopping handler failed'), '日志应标明 turn-stopping 失败，实际 ' + warns[0][0])
  }
  // ctx.get 抛错：registry() 兜底返回 undefined，主智能体照常汇报
  {
    handlers.length = 0
    const ctx = { on(name, fn, opts) { handlers.push({ name, fn, opts }); return () => {} }, get() { throw new Error('registry boom') } }
    apply(ctx, { everyNSteps: 2 })
    const h = handlers.find((x) => x.name === 'agent/pre-step')
    const d = await h.fn(
      { agent: { id: 'g1', session: { header: { id: 'g1' } } }, turn: 1, step: 2, signal: { aborted: false } },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(d.messages.length, 1, 'ctx.get 抛错时按无注册表处理，照常汇报')
  }
  // ctx 没有 get 方法：registry() 返回 undefined，照常工作
  {
    handlers.length = 0
    const ctx = { on(name, fn, opts) { handlers.push({ name, fn, opts }); return () => {} } }
    apply(ctx, { everyNSteps: 2 })
    const h = handlers.find((x) => x.name === 'agent/pre-step')
    const d = await h.fn(
      { agent: { id: 'ng', session: { header: { id: 'ng' } } }, turn: 1, step: 2, signal: { aborted: false } },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(d.messages.length, 1, 'ctx 无 get 时按无注册表处理，照常汇报')
    // decision 为 undefined / payload 为 undefined 时原样返回
    assert.equal(await h.fn({ agent: { id: 'ng' }, turn: 1, step: 4, signal: { aborted: false } }, async () => undefined), undefined, 'next() 返回 undefined 时原样返回')
    const dec = { kind: 'enter', messages: [] }
    assert.equal(await h.fn(undefined, async () => dec), dec, 'payload 缺失时原样返回 decision')
  }
  // payload 缺 step：按内部计数递增（第一次 1 跳过，第二次 2 注入）
  {
    const run = setup({ everyNSteps: 2 })
    const a = steerableAgent()
    const noStep = { agent: a.agent, turn: 1, signal: { aborted: false } }
    assert.equal((await run(noStep, base)).messages.length, 0, '无 step 时第一次按第 1 步跳过')
    assert.equal((await run(noStep, base)).messages.length, 1, '无 step 时第二次按第 2 步注入')
  }
})

// 23. 监听器生命周期：只通过 ctx.on 注册、卸载时全部可释放，多实例状态互不干扰
await check("监听器生命周期：只通过 ctx.on 注册、卸载全部释放、多实例状态互不干扰", async () => {
  const makeCtx = () => {
    const entries = []
    const disposers = []
    return {
      entries,
      ctx: {
        on(name, fn, opts) {
          const entry = { name, fn, opts }
          entries.push(entry)
          const dispose = () => {
            const i = entries.indexOf(entry)
            if (i >= 0) entries.splice(i, 1)
          }
          disposers.push(dispose)
          return dispose
        },
        get() { return undefined },
      },
      disposeAll() { for (const d of disposers) d() },
    }
  }
  const a = makeCtx()
  const b = makeCtx()
  apply(a.ctx, { everyNSteps: 2 })
  apply(b.ctx, { everyNSteps: 2 })
  assert.deepEqual(a.entries.map((x) => x.name).sort(), ['agent/pre-step', 'agent/turn-stopping'], '应只通过 ctx.on 注册两个监听')
  // 两个实例各自记账：同一个 agent 对象在 A 里第 2 步只注入一次，B 仍有自己的状态
  const shared = { id: 'shared', session: { header: { id: 'shared' } } }
  const preA = a.entries.find((x) => x.name === 'agent/pre-step')
  const preB = b.entries.find((x) => x.name === 'agent/pre-step')
  const payload = payloadOf(2, 1, { agent: shared })
  const next = async () => ({ kind: 'enter', messages: [] })
  assert.equal((await preA.fn(payload, next)).messages.length, 1, 'A 第 2 步注入')
  assert.equal((await preA.fn(payload, next)).messages.length, 0, 'A 同一 (turn, step) 不重复注入')
  assert.equal((await preB.fn(payload, next)).messages.length, 1, 'B 的状态独立，仍会注入一次')
  // 卸载 A：监听全部释放，B 不受影响
  a.disposeAll()
  assert.equal(a.entries.length, 0, 'A 卸载后监听应清空')
  assert.equal(b.entries.length, 2, 'B 的监听不受 A 卸载影响')
})

// 24. shouldAutoResume 防御分支
await check("shouldAutoResume 防御分支：非法配额/开关类型不续跑，非法计数按 0", async () => {
  const okState = { turn: 1, step: 10, injectedTurn: 1, injectedStep: 10, autoResumes: 0, resumedStep: 0 }
  const opts = { enabled: true, autoResume: true, maxAutoResumesPerTurn: 2 }
  const baseInput = { state: okState, turn: 1, opts, aborted: false, isSubagent: false, endedWithToolCall: false }
  assert.equal(shouldAutoResume({ ...baseInput, opts: { ...opts, maxAutoResumesPerTurn: '2' } }), false, '配额不是数字时不续跑')
  assert.equal(shouldAutoResume({ ...baseInput, opts: { ...opts, enabled: 1 } }), false, 'enabled 必须是严格 true')
  assert.equal(shouldAutoResume({ ...baseInput, opts: { ...opts, autoResume: 1 } }), false, 'autoResume 必须是严格 true')
  assert.equal(shouldAutoResume({ ...baseInput, state: { ...okState, autoResumes: 'x' } }), true, '计数非法时按 0 处理')
  assert.equal(shouldAutoResume({ ...baseInput, finishKind: 'max-tokens' }), false, 'max-tokens 截断不续跑')
})

// 25. 续跑后第一步记入 resumedStep，再次纯文本收尾仍可再救（受配额约束）
await check("续跑后第一步记入 resumedStep，再次纯文本收尾仍可再救（受配额约束）", async () => {
  const run = setup({ everyNSteps: 10 })
  const a = steerableAgent()
  const stop = turnStoppingHandler()
  await run(payloadOf(10, 1, { agent: a.agent }), base)
  stop({ agent: a.agent, turn: 1, signal: { aborted: false } })
  assert.equal(a.steered.length, 1, '检查点纯文本收尾 → 第一次续跑')
  const d = await run(payloadOf(11, 1, { agent: a.agent }), base)
  assert.equal(d.messages.length, 0, '第 11 步不是检查点，不注入')
  stop({ agent: a.agent, turn: 1, signal: { aborted: false } })
  assert.equal(a.steered.length, 2, '续跑后的第一步再次纯文本收尾 → 第二次续跑')
  await run(payloadOf(12, 1, { agent: a.agent }), base)
  stop({ agent: a.agent, turn: 1, signal: { aborted: false } })
  assert.equal(a.steered.length, 2, '配额（默认 2）用尽后不再续跑')
})

const failed = results.filter((r) => r[0] === 'FAIL')
console.log('')
if (failed.length) {
  console.log('server tests FAILED: ' + failed.length + '/' + results.length)
  process.exitCode = 1
} else {
  console.log('server tests all green (' + results.length + ' checks)')
}
