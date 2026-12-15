/**
 * dsh-step-pause — 每 N 个 agent 步骤暂停一次，输出进度后自动继续。
 *
 * 介入点：`agent/pre-step`（waterfall）。驱动器在组装好本步批次后运行它，
 * 监听器可以拒绝本步，或替换/追加进入本步的消息。
 *
 * 做法：每满 N 步，往本步批次里追加一条 user 消息，要求模型先在对话里
 * 说明进度，然后立即继续原任务。因为它是"本步的输入"而不是新任务，
 * 所以不产生额外回合，也不会把任务挂在等待用户确认上。
 *
 * 消息的 source.kind 决定它在 Chat 里显不显示（见 showPromptInChat）：
 *   - 'user'：显示成一条用户气泡，提示词原文全部可见；
 *   - 其它（默认 'step-pause'）：客户端归类为 context，Chat 里隐藏。
 * 两种情况的 role 都是 'user'，模型照常收到这条指令——请求组装只看 role，
 * 不看 source.kind，所以"隐藏"只是显示层的事。
 *
 * 子智能体不汇报（见 mainAgentOnly）：`agent/pre-step` 对主智能体与
 * subagent / 子智能体一律触发，若不区分，一次派生十几个子智能体就会在
 * 各自的会话里各报一份，刷屏且干扰父级汇总。判定走三道判据（详见
 * `isSubagent`）：会话 header 的 `origin === 'subagent'` / `delegationDepth > 0`；
 * `AgentOptions.subagentDepth > 0`（DSH 0.3.x 的运行时深度，header 缺失时靠它兜底）；
 * 以及兼容旧接口的运行时归属兜底（`AgentRegistry.roots()` 若存在）。
 *
 * 不依赖任何核心包：消息体按 `dsh-llm` 的 `createMessage` 形状手工构造
 * （`{ id, role, content, source }`，id 为裸 UUID）。
 */

import { randomUUID } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'

/**
 * 甲方案的续跑提示词（**刻意不做成配置项**）。
 *
 * 它必须同时做到两件事，任何一件做不到都会变成「对话停不下来」：
 *   1. 给模型一个明确、可判定的继续动作（同一条回复里带工具调用）；
 *   2. 给模型一个明确、可判定的**退出出口**（任务真做完就纯文本收尾）。
 *
 * 因为这是防死循环的最后一道语义闸门，所以写死在代码里，不让设置页改坏。
 */
// v0.6.0：同样带上目标锚点（初始 / 当前长期），续跑时不跑偏。仍不可配置。
const RESUME_PROMPT = [
  '[自动 · 分步暂停 · 续跑检查]',
  '上一步未发出工具调用就要结束了。原任务未完成，本条回复立即说明接着做什么，并发出对应工具调用；对照初始「{{initialGoal}}」与当前长期「{{currentGoal}}」，别跑偏。',
  '确实全部做完，直接纯文字结论并写「任务已完成」，不要硬凑步骤。',
].join('\n')

export const name = 'dsh-step-pause'

/** 不强制依赖任何服务；服务不可用时事件不会到达，自然空转。 */
export const inject = []

/**
 * 默认提示词（v0.6.0 精简重构）。
 *
 * 关键在最后一段：DSH 的驱动器在 `dsh-agent-loop` 的 `step()` 里有一条硬判据
 * （见 `agent-loop.js:1163-1167`）——
 *
 * ```js
 * const toolCalls = message.content.filter((block) => block.type === 'tool-call')
 * if (toolCalls.length === 0) return { kind: 'completed' }
 * ```
 *
 * 只要回复里没有 tool call，这个轮次就判定为「已完成」并关闭。而「用 5-10 行
 * 说明进度」天然会得到一个纯文本回复，于是必然收尾。本机真实日志统计：20 个
 * 会话 170 个检查点里 14 次停止，这 14 次 **100%** 都停在这条提示词所在的那
 * 一步（见 docs/auto-resume.md）。
 *
 * 所以提示词不能只靠「请继续」这种劝说，必须让回复**结构上**带上 tool call：
 * 要求先说明进度、紧接着在同一条回复里发出下一个工具调用。同时给模型一个合法
 * 出口——任务确实做完时允许纯文本收尾，否则会逼它在无事可做时硬凑动作。
 *
 * v0.6.0 重排为「一次性检查点 → 五个字段（含目标核对）→ 写法约束」，
 * 去掉重复叮嘱与空行；目标核对用两个新占位符：
 *   - `{{initialGoal}}`：会话的初始长期目标（最早的人类请求；有结构化 goal 时取首个目标）
 *   - `{{currentGoal}}`：当前长期目标（DSH 结构化 goal 的最新目标；没有登记时是「同初始」）
 * 两者都由 `goalAnchors(agent)` 只读会话历史得到，不新增任何模型调用、不落盘。
 */
const DEFAULT_PROMPT = [
  '[自动 · 分步暂停 · 第 {{step}} 步／每 {{every}} 步]',
  '一次性检查点：本条回复用 ≤8 行小结进度，写完立刻继续；后续步骤不再汇报。',
  '在做｜当前动作与阶段',
  '已做｜本轮 2–3 件具体结果',
  '下一步｜紧接着要做的动作',
  '卡点｜需我决定的事，没有写「无」',
  '目标核对｜初始「{{initialGoal}}」；当前长期「{{currentGoal}}」。一致写「一致」；不一致用一句说明：用户改向照办，自己偏航立即拉回。',
  '写法：只写正文，不新建或改文档、不加标题、不维护或推算步数；本条回复须以真实工具调用收尾；只有任务确实全部做完，才可纯文字结论并写「任务已完成」。',
].join('\n')

export const Config = Schema.object({
  enabled: Schema.boolean()
    .default(true)
    .description('总开关。关掉后插件仍然加载，但不再汇报；可在设置页即时切换。')
    .volatile(),
  everyNSteps: Schema.number()
    .default(20)
    .min(1)
    .max(500)
    .description('每多少个 agent 步骤暂停一次并输出进度（按轮次内的步骤计）。')
    .volatile(),
  maxReportsPerTurn: Schema.number()
    .default(0)
    .min(0)
    .description('每个轮次最多汇报几次；0 表示不限制。用于兜底防止失控轮次刷屏。')
    .volatile(),
  prompt: Schema.string()
    .default(DEFAULT_PROMPT)
    .description('注入的提示词。支持 {{step}} {{every}} {{turn}} {{initialGoal}} {{currentGoal}} 五个占位符。')
    .volatile(),
  showPromptInChat: Schema.boolean()
    .default(false)
    .description('是否在对话里显示注入的提示词原文。默认隐藏：只留你的进度小结。')
    .volatile(),
  mainAgentOnly: Schema.boolean()
    .default(true)
    .description('只在主智能体里汇报，子智能体一律不汇报。默认开：避免并行子任务各报一份。')
    .volatile(),
  autoResume: Schema.boolean()
    .default(true)
    .description(
      '当模型在汇报后停下（这一轮就此结束）时，自动把它拉回来继续。默认开。关掉后只有提示词层面的引导。',
    )
    .volatile(),
  maxAutoResumesPerTurn: Schema.number()
    .default(2)
    .min(0)
    .description(
      '每个轮次最多自动续跑几次；0 表示完全关闭自动续跑。这是防止「对话停不下来」的硬上限。',
    )
    .volatile(),
})

function clampInt(value, fallback, min, max) {
  // `Number(null) === 0`、`Number('') === 0` 这类 JS 怪癖会把「没填」悄悄变成 0，
  // 再被 clamp 抬到 min，于是「没配置」反而成了最频繁的取值。这里显式挡掉。
  if (value === null || value === undefined) return fallback
  if (typeof value === 'string' && value.trim() === '') return fallback
  // 只认数字和数字字符串。布尔与数组会被 Number() 静默强转成有意义的数字：
  //   true -> 1（把 maxAutoResumesPerTurn 从 2 降成 1）、
  //   []   -> 0（等于关掉自动续跑）、[7] -> 7。
  // 配错类型时宁可回落默认值，也不要让插件行为被一个手滑的布尔悄悄改掉。
  if (typeof value !== 'number' && typeof value !== 'string') return fallback
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n, min), max)
}

/**
 * `.volatile()` 字段在运行时是带 `get()` 的稳定引用（设置页靠它做热更新）；
 * 直接调用 apply 时也可能拿到普通值，两种都要吃得下。
 */
function readOption(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/** 默认隐藏提示词原文：这些 kind 都会被客户端归为 context，Chat 里不渲染。 */
const HIDDEN_SOURCE_KIND = 'step-pause'

/**
 * 「任务已完成」的判定标记。
 *
 * 提示词里和模型约定的是写「任务已完成」四个字，但模型常写成
 * 「原任务确实已全部完成」「全部做完了」这类变体，所以两种语言各收几条。
 * 只在最后一条 assistant 消息的**收尾那一行**里找（跳过 `---`、`✅` 这类纯装饰），
 * 避免正文中间偶尔提到这些词就把还在跑的轮次判成完成。
 */
const COMPLETION_MARKERS = [
  '任务已完成',
  '任务已经完成',
  '任务已全部完成',
  '任务完成',
  '任务结束了',
  '已经完成',
  '已全部完成',
  '全部完成',
  '全部做完',
  '全部搞定',
  '全部结束',
  '到此结束',
  '工作已完成',
  '工作完成',
  '都完成了',
  '都做完了',
  '做完了',
  'task complete',
  'task completed',
  'task is complete',
  'task is done',
  "task's done",
  'all done',
  'all finished',
  'all tasks are complete',
  'everything is done',
  'everything is complete',
  'everything is finished',
  'work is complete',
  'work is done',
  'is completed',
  'task is finished',
]

/**
 * 「话没说完」的信号：出现这些词，说明只是完成了一部分。
 *
 * 为什么单靠尾部字数不够：旧实现只要求 marker 之后不超过 4 个非标点字符，
 * 于是 `已完成 5/8`、`已完成 60%`、`大部分已完成，还剩 3 个` 全部被判成「已完成」——
 * 第六道刹车在这个最该继续的时刻放手，任务做到一半就没下文了。
 * 显式认这些词，比继续调字数阈值可靠得多。
 */
const PENDING_TAIL = /(还剩|还差|剩下|剩余|还余|待办|待做|还没|尚未|未完成|没完成|仍需|仍要|仍有|还有)/u

/** 分数/百分比：`已完成 5/8`、`已完成 60%` 都是进度，不是收尾。 */
const PARTIAL_NUM = /\d+\s*[/／]\s*\d+|\d+\s*[%％]/u

/** 日期形态 `2027/03`、`2027/3/12` 与统计形态 `182 / 166` 都不是「完成了 5/8」。 */
const DATE_LIKE = /\b(19|20)\d{2}\s*[/／-]\s*\d{1,2}(\s*[/／-]\s*\d{1,2})?/gu
/** 两侧都空格的 `182 / 166` 是统计比值（字号、行数、字符数），不是进度分数。 */
const SPACED_RATIO = /\d\s+[/／]\s+\d/gu

/**
 * 否定式收尾里的「未完成信号」不是真的还有活。
 *
 * `所有测试都通过了，没有发现问题，任务已完成。`——句中「未发现问题」的「未」
 * 只是否定「发现问题」；整句仍是收尾宣告。旧实现不做区分，`PENDING_TAIL` 或
 * `PARTIAL_NUM` 一命中就判「没做完」，自动续跑在真收尾时把轮次又拉回来。
 * 只白名单掉「否定词 + 问题类名词」的固定搭配，`还剩 3 个未完成项` 之类的
 * 真进度信号不受影响。
 */
const NEGATED_PENDING_PHRASE =
  /(?:没有|没有任何|并无|不存在|未发现|没有发现|未见|无)(?:任何)?(?:遗留|剩余)?(?:问题|事项|异常|错误|缺陷|待办|遗留|未完成项|未完成的任务|待办事项)/gu

/**
 * 这句「宣告完成」的话里，有没有「其实还没做完」的硬信号。
 *
 * 只查宣告完成的那**一个分句**。真实语料里整条消息到处是 `2027/03`、`182 / 166`、
 * `命中率 0%`——按整条消息查会把绝大多数真收尾判成未完成（实测 11 条真收尾里误伤 8 条）。
 *
 * @param text - 整条消息原文。
 * @param clause - 已切好的宣告分句。
 * @returns `true` 表示这句其实在报进度，不是收尾。
 */
function hasPendingInClause(text, clause) {
  const cleaned = clause.replace(NEGATED_PENDING_PHRASE, '')
  if (PENDING_TAIL.test(cleaned)) return true
  if (!PARTIAL_NUM.test(cleaned)) return false
  // 命中分数/百分比形态后还要排除日期与统计比值：
  //   `已完成 3/5`（真进度） vs `2027/03`（日期） vs `182 / 166`（统计）
  const stripped = cleaned.replace(DATE_LIKE, '').replace(SPACED_RATIO, '')
  return PARTIAL_NUM.test(stripped)
}

/**
 * 否定词：出现在 markers **紧前面**时，说明这句是在说「还没做完」。
 *
 * 为什么必须有这道检查：marker 是纯子串，`'全部完成'` 正好是「尚未**全部完成**」
 * 的子串、`'all done'` 正好是「not **all done** yet」的子串。而「尚未全部完成，
 * 下一步继续处理 t3」恰恰是模型在检查点最自然的措辞之一 —— 一旦判成「已完成」，
 * 第六道刹车就会在这个最需要续跑的时刻放手，插件静默失效。
 */
/**
 * 否定词判定：只看**紧贴在 marker 前面**的词尾。
 *
 * 旧实现是「marker 前面 12 个字符里出现 没有/未/not 就算否定」，结果
 * `现在没有任何遗留问题了，任务已完成。` 被判成未完成——那个「没有」否定的是
 * 「遗留问题」，不是「任务已完成」。误判的代价是自动续跑在真收尾时把轮次拉回来。
 *
 * 改成锚定在 marker 紧前方：
 *   `尚未全部完成` → marker「全部完成」前是「尚未」→ 否定 ✓
 *   `not all done` → marker「all done」前是 `not `（独立单词）→ 否定 ✓
 *   `没有任何遗留问题了，任务已完成` → 紧前方是「了，」→ 不是否定 ✓
 */
const NEGATION_TAIL = /(?:尚未|还没|没有|不是|并未|并非|未能|未|没)\s*$/u
const NEGATION_TAIL_EN = /(?:^|[^a-z0-9_])(?:not|isn't|aren't|wasn't|weren't|don't|doesn't|didn't)\s*$/i
const NEGATION_TAIL_NT = /n't\s*$/i

function negatedRightBefore(text, at) {
  const before = text.slice(Math.max(0, at - 6), at)
  return NEGATION_TAIL.test(before) || NEGATION_TAIL_EN.test(before) || NEGATION_TAIL_NT.test(before)
}

/**
 * 「不用再做」这类收尾从句：它跟在宣告后面只表示「确实结束了」，不算还要干活。
 *
 * 例：「原任务确实已全部完成，**无需继续**。」——`继续` 是表示还要干活的词，
 * 但它被 `无需` 否掉了，属于完成宣告的一部分，不能因此判成「还没完」。
 */
const NO_NEED_TAIL = /[，,]?\s*(无需|不用|不需|不必|没有必要)(再)?(继续|处理|操作|执行|做)[^。.!！~～]*$/u

/** 真正表示「还有下一步」的词：出现在宣告之后，说明这条消息不是在收尾。 */
const CONTINUATION = /(继续|接下来|下一步|还要|仍需|接着)/

/**
 * 只允许出现在**收尾行开头**的完成宣告（比 COMPLETION_MARKERS 更短的措辞）。
 *
 * 模型经常只写两个字「已完成」就收尾。不认它，第六道刹车就会在最该放手的时候
 * 把轮次拉回来 —— 正是「对话停不下来」的那一面。但这几个词太短，出现在句中
 * （「我已完成第一步」）绝不能算数，所以只在行首匹配，且仍要过尾部长度与
 * 否定词两道检查。
 */
const HEAD_COMPLETION_MARKERS = ['已完成', '都已完成', '已经做完']

/** 判定尾部长度时不算数的字符：标点、符号、空白都不该占用「语气尾巴」的额度。 */
const TAIL_NOISE = /[，,、。.!！~～;；:：()（）[\]【】\-—…\s]+/gu

/**
 * 读本步最后一条 assistant 消息，判断它「是不是以一次工具调用收尾」。
 *
 * 为什么需要这道刹车：`dsh-agent-loop` 的 `step()`（`agent-loop.js:1163-1167`）有两种
 * completed —— 纯文本（`toolCalls.length === 0`）和「带了 tool call 但工具自己声明
 * `concludesTurn`」。`agent/turn-stopping` 的 payload 只有 `{turn, signal}`，**拿不到
 * 是哪种**。所以只看「停在检查点」会把后一种也救回来，正好撞上「任务已经做完却被
 * 强行续跑」。
 *
 * 本机 245 个会话、184 条注入、其中 14 次真实停止的统计：**14/14 全部是纯文本收尾**，
 * 没有一次以 tool call 收尾 —— 说明这道刹车在真实数据上零误伤，只砍掉理论上的误救。
 *
 * @param agent - 本步所属的 agent（要能读到 `agent.session`）。
 * @returns `true` 表示最后一条 assistant 消息里含 `tool-call`（不该救）；
 *   `false` 表示纯文本收尾（该救）；`undefined` 表示读不出来（调用方保守处理）。
 */
export function endedWithToolCall(agent, messages) {
  const list = Array.isArray(messages) ? messages : deriveSessionMessages(agent)
  if (list === undefined || list.length === 0) return undefined
  // 从后往前找最后一条 assistant 消息（尾部可能还有我们的注入或工具结果）。
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]
    if (message?.role !== 'assistant') continue
    const content = message.content
    if (!Array.isArray(content)) return undefined
    return content.some((block) => block?.type === 'tool-call')
  }
  return undefined
}

/**
 * 本步最后一条 assistant 消息是不是**一条没有正文、也没有工具调用的空回复**。
 *
 * 这是 v0.5.0 新增的判据，专门救一类「不是说完就停、而是根本没说出话」的崩溃。
 *
 * 真实事故（session-05a78471，2026-11-02）：模型每一步都会先写 reasoning，再写
 * 正文或 tool-call。那一步它把工具调用语法（`</｜｜DSML｜｜ invoke>`）当成
 * reasoning 吐了出来，正文为空、tool-call 为空，只有 13 个 output token 的
 * reasoning 残片。驱动器 `step()` 里 `toolCalls.length === 0` → `completed`，
 * 于是一轮跑到第 391 步就「正常结束」了，任务还剩一大半。
 *
 * 与「说完就停」的区别就在这一处：**说完了**有正文，**崩溃**没正文。全库
 * 33,905 条 assistant 消息的交叉表里，40 条空白消息有 39 条带 `interrupted: true`
 * 且 `turn/end` 是 `aborted`（用户取消，早在刹车三就 return 了），唯一的 1 条
 * `interrupted: false` + `usage.outputTokens = 13` 正是这次崩溃 —— 形态完全可分。
 *
 * @param agent - 本步所属的 agent（要能读到 `agent.session`）。
 * @param messages - 可选的会话快照，传了就不再翻 session。
 * @returns `true` 表示末步是一条空回复（正文与 tool-call 都没有）；
 *   `false` 表示有正文或工具调用；`undefined` 表示读不出来（调用方保守处理）。
 */
export function blankEnding(agent, messages) {
  const list = Array.isArray(messages) ? messages : deriveSessionMessages(agent)
  if (list === undefined || list.length === 0) return undefined
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]
    if (message?.role !== 'assistant') continue
    const content = message.content
    if (!Array.isArray(content)) return undefined
    const hasToolCall = content.some((block) => block?.type === 'tool-call')
    if (hasToolCall) return false
    const hasText = content.some(
      (block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '',
    )
    return !hasText
  }
  return undefined
}

/**
 * 读一次会话历史快照。
 *
 * `deriveMessages()` 每次调用都返回一个新数组（元素是共享且 deep-frozen 的），
 * 所以同一次 `turn-stopping` 里要问两件事（收尾形态、是否宣告完成）时应当只取一次，
 * 把快照传下去 —— 停止判定发生在每一个可能结束的轮次上，没必要翻两遍。
 *
 * @param agent - 本步所属的 agent。
 * @returns 消息数组；读不出来（无 session / 无 deriveMessages / 抛错）返回 `undefined`。
 */
function deriveSessionMessages(agent) {
  try {
    const session = agent?.session
    if (session === null || session === undefined) return undefined
    if (typeof session.deriveMessages !== 'function') return undefined
    const messages = session.deriveMessages()
    return Array.isArray(messages) ? messages : undefined
  } catch {
    return undefined
  }
}

/** 读 `agent.session.header`；读不到（或抛错）返回 undefined，绝不中断主循环。 */
function readHeader(agent) {
  try {
    const header = agent?.session?.header
    return header === null || header === undefined ? undefined : header
  } catch {
    return undefined
  }
}

/**
 * 模型是不是已经明确宣布「任务已完成」。
 *
 * 这是第六道刹车。默认提示词里和模型约定好了：*只有原任务确实已经全部做完时，
 * 才允许纯文字收尾，并明确写「任务已完成」*。可是 `turn-stopping` 只能看到
 * 「这一轮要结束了」，看不到结束的理由，于是会把「说完了」当成「说完就停」再拉回来。
 *
 * 实测（隔离 profile，`everyNSteps: 2`）：模型在第 6 步已经写下「任务已完成。」，
 * 插件仍然连续 steer 了两次，白烧两个配额才放手 —— 正是「对话停不下来」的形态。
 * 所以必须真的去读那句话。
 *
 * 只看最后一条 assistant 消息的**最后一行**（或结尾 30 字符）：完成宣告总在
 * 收尾处；正文中间的「已完成什么：…」这类进度描述不会命中。
 *
 * @param agent - 本步所属的 agent（要能读到 `agent.session`）。
 * @returns `true` 表示模型已宣告完成（调用方不该再救）。
 */
export function declaredComplete(agent, messages) {
  const list = Array.isArray(messages) ? messages : deriveSessionMessages(agent)
  if (list === undefined || list.length === 0) return false
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]
    if (message?.role !== 'assistant') continue
    const content = message.content
    if (!Array.isArray(content)) return false
    const text = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    if (text.trim().length === 0) return false

    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    // 从结尾往前找第一条「有实际内容」的行：跳过 `---`、`✅` 这类纯装饰收尾。
    // 只认这一行 —— 正文中间顺口提到「任务已完成」不算数（那多半是在写说明书）。
    let closing = ''
    for (let n = lines.length - 1; n >= 0; n--) {
      if (/[\p{L}\p{N}]/u.test(lines[n])) {
        closing = lines[n]
        break
      }
    }
    if (closing.length === 0) return false
    const lower = closing.toLowerCase().replace(/[。.!！~～\s]+$/u, '')

    // 先看「开篇即宣告」：模型的真实写法几乎都是**开头**先给结论、后面再补充说明。
    //   seq162  `任务已完成。\n\n- 已完成什么：…`（后面跟 4 条要点）
    //   seq169  `任务已完成。20 个文件均已…无后续操作。`
    //   seq176  `任务已完成。已单独创建…无需继续操作。`
    // 这三条在旧实现里全部判 false（只认最后一行 + 尾巴 ≤4 字），
    // 于是第六道刹车在真机上几乎不生效，白烧配额把已完成的轮次又拉回来。
    //
    // 开篇宣告的约束比「收尾宣告」更强，因为句首天然不会被「尚未…」这类否定前缀污染：
    //   1. marker 必须在**第一个分句**内（后面紧跟句号/逗号/换行等边界）；
    //   2. 紧前面的 4 个字符不能是否定词；
    //   3. 整条消息里不能出现「还要/仍需/下一步继续」这类明确的续做信号。
    // 第 3 条是关键安全阀：真在干活时模型不会在开头写「任务已完成」，
    // 万一写了，后面通常也会跟着「接下来做什么：…」，这条能兜住。
    if (announcesCompletionAtHead(text)) return true

    // 三条约束，缺一不可：
    //   1. marker 必须收在句末（允许后面跟几个语气尾巴，如「全部做完了，收工」）。
    //      出现在句子中间的「全部完成」多半是在描述标准或写说明书，不算宣告。
    //   2. marker 紧前面不能是否定词 —— 「尚未全部完成」「not all done yet」。
    //   3. marker 之后不能再有「继续/接下来/下一步」这类表示还有活的词 ——
    //      「全部完成…现在继续创建 t4.txt」不是宣告。唯一豁免是「无需继续」。
    // 整行里只要出现「还剩 / 5/8 / 60%」这类未完成信号，一律不算收尾宣告。
    // 放在 marker 循环外：这类信号往往出现在 marker 之后很远（「任务已完成，还剩 3 个」），
    // 只盯 marker 尾部会漏。这里用的是「收尾那一行」，不是整条消息——
    // 报告正文里的日期和统计比值不该把真收尾一票否决。
    if (hasPendingInClause(closing, lower)) return false

    return COMPLETION_MARKERS.concat(HEAD_COMPLETION_MARKERS).some((marker) => {
      const at = lower.lastIndexOf(marker)
      if (at < 0) return false
      const tail = lower.slice(at + marker.length)
      // 「语气尾巴」只算 marker 所在**这一句**里紧跟的那点内容。
      // 真实语料里绝大多数收尾是「已完成。报告写入 xxx.md」「全部完成。下面是交付说明」——
      // marker 后面跟着整个交付说明，如果按整段量长度，会把真收尾全判成未完成。
      // 句末标点之后是「补充说明」，不是「活儿还没干完」，所以先切句。
      const sameClause = tail.split(/[。！!？?；;，,、\n]/u)[0] ?? ''
      const bare = sameClause.replace(TAIL_NOISE, '')
      // 「语气尾巴」只按真正的字算：`，无需继续。` 里的标点不该把额度吃掉。
      // 收紧到 2：`已完成 4 个模块，还剩 2 个模块` 里的「4个模块」不该被当成语气尾巴。
      // 同一句里的字数额度只算到句末标点为止；
      // 但「接下来/然后/Next」这类续做信号要看**整行剩下的部分**——
      // `任务已完成。接下来处理 t5。` 里那句续做信号正好在句号后面。
      if (bare.length > 2) return false
      // 用宽表：收尾行同样会写「已完成。然后跑一遍测试」，窄表认不出来。
      const afterDeclare = tail.replace(NO_NEED_TAIL, '')
      if (CI_CONTINUATION.test(afterDeclare)) return false
      // 兜底：宣告之后还跟「接下来 / 下一步 / 然后…」并引出再开工动作（进入/开始/交付…），
      // 不算收尾（如「第一阶段全部结束，接下来进入第二阶段」）。只认带动作意图的搭配，
      // 不收裸的「现在/继续」，免得交付说明里的「现在已经全部通过」被误判成未完成。
      if (RESUME_INTENT.test(afterDeclare)) return false
      // marker 之后还挂着数字，几乎都是「已完成 3 个」这种计数，不是收尾。
      if (/\d/u.test(bare)) return false
      return !negatedRightBefore(lower, at)
    })
  }
  return false
}

/**
 * 消息**开头**是不是就在宣布完成。
 *
 * 与 `declaredComplete` 的收尾判定互补：那个要求「宣告收在句末」，
 * 但模型的真实习惯是开头下结论、后面列细节，于是收尾判定大面积漏判。
 *
 * 只在第一个分句内匹配。分句边界是句号、逗号、换行、冒号、分号——
 * 「任务已完成。20 个文件均已创建…」的第一个分句就是「任务已完成」。
 *
 * @param text - 最后一条 assistant 消息的全部文本。
 * @returns `true` 表示开头就宣告了完成。
 */
function announcesCompletionAtHead(text) {
  // 分句边界只认「句号/问叹号/分号/换行」，**不认 `.`**——
  // `a/n01.txt`、`t4.txt` 里的点会把一句话切成两半，导致开头判定失效。
  // 英文句子以 「. 」（句点+空白）或行尾句点收束；不认 `a/n01.txt` 里那种紧跟字符的点。
  const head = text.trimStart().split(/[。！？!?；;\n]|\.(?:\s|$)/u)[0] ?? ''
  if (head.length === 0) return false
  const lower = head.toLowerCase().trim()
  const matched = COMPLETION_MARKERS.concat(HEAD_COMPLETION_MARKERS).some((marker) => {
    const at = lower.indexOf(marker)
    if (at < 0) return false
    // 必须出现在第一个分句的前 8 个字以内：开头就是结论，而不是铺垫半句再宣布。
    if (at > 8) return false
    // 紧前面不能是否定词（「尚未全部完成」）。
    if (negatedRightBefore(lower, at)) return false
    // 同一分句里 marker 之后还得有边界收住，不能是「任务已完成的部分代码…」这种半句。
    // 短宣告（`已完成`）更严格：后面只允许标点，`已完成第一步` 这种一定要排除。
    const isShort = HEAD_COMPLETION_MARKERS.includes(marker)
    const tail = lower.slice(at + marker.length).replace(TAIL_NOISE, '')
    return isShort ? tail.length === 0 : tail.length <= 8
  })
  if (!matched) return false
  // 开头宣告 + 后面还挂着「还剩 / 5/8 / 60%」——这是在报进度，不是收尾。
  // 只查**陈述完成的那一句**，不是整条消息：报告正文里随便一个 `2027/03`、
  // `182 / 166`、`命中率 0%` 都不是「做了一半」的证据。
  if (hasPendingInClause(text, head)) return false
  // 整条消息里若还明确说要接着干，就不算完成（安全阀）。
  // 清理顺序很重要：先把「无需继续」「接下来做什么：无」这类**否定式**抹掉，
  // 再去找续做信号，否则 seq162 的 `- 接下来做什么：无。` 会被当成「还要继续」。
  const whole = text
    .replace(/(无需|不用|不需|不必|没有必要)(再)?(继续|处理|操作|执行|做)/gu, '')
    .replace(/(不需要|不要)(再)?(继续|处理|操作|执行|做)/gu, '')
    .replace(/无后续操作/gu, '')
    .replace(/(接下来做什么|下一步(要|将)?做|卡点)\s*[:：]\s*无/gu, '')
  // 命中任一续做信号就判「没完成」。用词表而不是裸 `继续`，
  // 是因为「继续创建 t4.txt」和「无需继续操作」在裸匹配下无法区分。
  if (CI_CONTINUATION.test(whole)) return false
  // 同收尾分支的兜底：宣告后还跟着带动作意图的再开工信号
  // （如「任务已完成第一阶段。接下来进入第二阶段」）。
  if (RESUME_INTENT.test(whole)) return false
  return true
}

/**
 * 宣告之后仍明确要动手的信号：「接下来 / 下一步 / 然后 / 随后 / 接着」+ 动作意图词。
 * 比 CI_CONTINUATION 宽（收进了「进入 / 开始 / 交付 / 进行 / 验证」等动词），
 * 但不收裸的时间副词，避免把「现在已经全部通过」这类交付说明当成还没做完。
 */
const RESUME_INTENT =
  /(?:接下来|下一步|然后|随后|接着)\s*(?:我|我们|会|要|将|再|去|来)?\s*(?:开始|进入|继续|着手|进行|交付|验证|测试|检查|修复|补|改|写|读|跑|做|执行|构建|处理|创建|创建|安装|提交|推送)/u

/**
 * 开头宣告场景下的续做信号（比 `CONTINUATION` 更宽）。
 *
 * 为什么要单独一张表：`CONTINUATION` 只管「接着/接下来…」这种紧贴宣告的中文措辞，
 * 真实漏判集中在两类——
 *   英文：`All done.\nNow let me create t5.txt.` / `All done: t1..t3.\nNext: create t4.txt.`
 *   中文时间副词：`任务已完成。随后我会跑测试` / `已完成。然后跑一遍测试`
 * 这些都是「已经做完一批、接着还要干」，判成完成会让轮次就此结束。
 */
// 注意：这张表是**正则源码**，它本身不区分大小写，因为 `.test()` 用的实例带着 `u` 旗标。
// 从 JS 字符串/正则字面量上跑 `String.prototype.replace` 造出来的实例
// 必须自己带旗标，否则英文信号（`Now let me`）永远匹配不上。
const CI_CONTINUATION = new RegExp(
  [
    '接下来(做|要|将|会|处理|创建|写|修|改|跑|读|构建)',
    '下一步(要|将|会|做|处理|创建|写)',
    '还要(继续|做|创建|处理)',
    '仍需(继续|处理)',
    '接着(做|创建|处理|写)',
    '继续(创建|写|做|处理|执行|构建|修|改|跑|读)',
    '(?<![a-z])(next|then)\\b',
    'now let me',
    'moving on',
    '现在(我|来|就|继续|开始|跑|去|处理|创建|写|做|执行|构建|修|改|读)',
    '随后(我|会|要|再|还)?',
    '然后(我|我们)?(会|要|再|去|来|跑|写|做|创建|处理)',
    '稍后',
    '下面(我|来)',
  ].join('|'),
  'iu',
)

/**
 * 从运行时归属判断：这个 agent 是顶层 root，还是被某个父 agent 创建的。
 *
 * 依据是 `dsh-agent` 的 `AgentRegistry.roots()`——官方文档原话：「所有存活的
 * 顶层 agent；顶层 agent 是在没有所属 agent 上下文的情况下创建的。**持久化的
 * 会话谱系不影响这个运行时关系，所以被恢复的 fork 仍可能是 root**」。
 * 也就是说 roots 里的成员一定是主智能体，不在 roots 里的存活 agent 一定是子
 * agent——它不依赖 header 是否写全，正好补上 header 缺失那一档。
 *
 * @returns `true`/`false` 是注册表给出的确定答案；`undefined` 表示判不了
 *   （没注册表、没 id、id 不在注册表里、或调用抛错），由调用方兜底。
 */
function ownedByParent(agent, registry) {
  try {
    if (registry === null || registry === undefined) return undefined
    if (typeof registry.roots !== 'function') return undefined
    const id = agent?.session?.id ?? agent?.id
    if (typeof id !== 'string' || id.length === 0) return undefined
    const sameId = (candidate) => (candidate?.session?.id ?? candidate?.id) === id
    const roots = registry.roots()
    if (!Array.isArray(roots) || roots.length === 0) return undefined
    const isRoot = roots.some(sameId)
    // 注册表不认识这个 id（例如测试里的假 agent）时不下结论，
    // 免得把「查不到」当成「是子 agent」而静默吞掉主智能体的汇报。
    if (!isRoot && typeof registry.get === 'function' && registry.get(id) === undefined) return undefined
    return !isRoot
  } catch {
    return undefined
  }
}

/**
 * 判断当前步骤属于哪个 agent：是不是子智能体。
 *
 * 两道判据，任一能给出确定答案就用它：
 *
 * 1. **会话 header**（`agent.session.header`，`dsh-subagent` 创建子会话时写入）
 *    —— `origin === 'subagent'` 或 `delegationDepth > 0` 即子智能体。
 *    **不能只看 `parentSession` 非空**：用户手动 fork（分叉）出来的会话同样有
 *    `parentSession`，但它是主智能体（本机 226 个真实会话里，3 个 fork 会话都是
 *    `origin=undefined` / `delegationDepth=0` / `isSeeded=true`，而 111 个真子
 *    智能体全是 `origin='subagent'`）。把 fork 当成子智能体会让分叉会话里再也
 *    不汇报，因此这里刻意不认 `parentSession`。
 *
 * 2. **运行时归属**（`AgentRegistry.roots()`，见 `ownedByParent`）—— 覆盖
 *    header 缺失或没写全的情况。这是 v0.3.0 补上的泄漏面：旧版读不到 header
 *    就保守当成主智能体，于是任何没写 `origin`/`delegationDepth` 的派生路径
 *    （外部 SDK、IM 桥接）都会被灌入提示词。注册表的归属关系是运行时事实，
 *    不受 header 写法影响。
 *
 * 两道都判不了时才保守返回 false（当作主智能体），与旧版一致——原则是
 * 「实在不认识就照旧汇报」，绝不静默吞掉主智能体的进度。
 *
 * @param agent - 本步所属的 agent。
 * @param registry - 可选，`ctx.get('agents')` 拿到的 `AgentRegistry`。
 */
export function isSubagent(agent, registry) {
  const header = readHeader(agent)
  if (header !== undefined) {
    if (header.origin === 'subagent') return true
    if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  }
  // 运行时深度（dsh-subagent 0.3.x 起把子智能体深度写在 AgentOptions.subagentDepth 上，
  // `delegationDepthOf(agent) = max(header.delegationDepth ?? 0, options.subagentDepth ?? 0)`）。
  // 旧实现只认 header 与一个并不存在的 `AgentRegistry.roots()`，于是冷启动或
  // 持久化 header 缺字段的子智能体会被当成主智能体、被灌入进度提示词。
  if (runtimeSubagentDepth(agent) > 0) return true
  const owned = ownedByParent(agent, registry)
  if (owned !== undefined) return owned
  return false
}

/** 读 `agent.options.subagentDepth`：读不到或不是非负整数时返回 0。 */
function runtimeSubagentDepth(agent) {
  try {
    const raw = agent?.options?.subagentDepth
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0
  } catch {
    return 0
  }
}

/**
 * 读本步最后一条 assistant 消息的 finish 原因（`'stop'` / `'tool-calls'` /
 * `'max-tokens'` …），读不到返回 `undefined`。
 *
 * 为什么需要它：`agent/turn-stopping` 的 payload 只有 `{turn, signal}`，分不出
 * 「模型正常说完」和「输出撞到 max-tokens 被截断」——两者都会让 `step()` 返回
 * `{kind:'completed'}` 并关闭轮次。设计约定里写明「超 token 不碰」，
 * 但旧实现读不到这个事实，截断后的半句话会被当成「说完就停」再续跑。真实事件里
 * 有 finish 记录（`assistant/message` / `assistant/attempt` 的 `stream` 末尾）。
 *
 * @param agent - 本步所属的 agent。
 * @param events - 可选的会话事件快照（`snapshotEvents()` 的结果），避免重复读取。
 * @returns finish kind 字符串；无 session / 无事件 API / 抛错时 `undefined`。
 */
export function lastFinishKind(agent, events) {
  try {
    const list = Array.isArray(events) ? events : readSessionEvents(agent)
    if (!Array.isArray(list)) return undefined
    for (let i = list.length - 1; i >= 0; i--) {
      const event = list[i]
      if (event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt') continue
      const stream = event.data?.stream
      if (!Array.isArray(stream)) return undefined
      for (let j = stream.length - 1; j >= 0; j--) {
        const record = stream[j]
        if (record?.type === 'chunk' && record.chunk?.type === 'finish') {
          const kind = record.chunk.reason?.kind
          return typeof kind === 'string' ? kind : undefined
        }
      }
      return undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

/** 配置可能未经 schema 处理（例如直接构造 apply），这里再兜一次底。 */
function resolveOptions(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const enabled = readOption(raw.enabled)
  const everyNSteps = readOption(raw.everyNSteps)
  const maxReportsPerTurn = readOption(raw.maxReportsPerTurn)
  const prompt = readOption(raw.prompt)
  const showPromptInChat = readOption(raw.showPromptInChat)
  const mainAgentOnly = readOption(raw.mainAgentOnly)
  const autoResume = readOption(raw.autoResume)
  const maxAutoResumesPerTurn = readOption(raw.maxAutoResumesPerTurn)
  return {
    enabled: enabled === undefined ? true : Boolean(enabled),
    // 兜底必须与 schema 默认值一致（20）。旧值是 5，一旦配置绕过 schema
    // （直接构造 apply、或设置页传了裸对象）就会静默变成每 5 步汇报一次。
    // 下界是 2：N=1 会让「每 N 步」退化成「每一步都汇报」，每一步都要多写
    // 十几行进度再发工具调用，成本与延迟都会翻一个数量级，而且续跑配额
    // 会在最开始两步就被烧光。这不是用户想要的「每 N 步」。
    //
    // 但 schema 的下界必须留在 1：0.4.1 及以前允许写 everyNSteps: 1，凡是
    // 真写过的配置，升级到 0.4.2 时会被 schemastery 在加载期直接拒掉
    // （ValidationError: $.everyNSteps expected number >= 2），整个插件
    // 条目起不来。向后兼容优先：schema 放行，这里静默夹到 2。
    everyNSteps: clampInt(everyNSteps, 20, 2, 500),
    // 上界同理只放在这里，不写进 schema：0.4.1 的 schema 没有 .max()，
    // 存量配置里可能就有大于 1000 / 20 的值，schema 收紧会让它们整体加载失败。
    maxReportsPerTurn: clampInt(maxReportsPerTurn, 0, 0, 1000),
    prompt:
      typeof prompt === 'string' && prompt.trim().length > 0 ? prompt : DEFAULT_PROMPT,
    showPromptInChat: showPromptInChat === undefined ? false : Boolean(showPromptInChat),
    mainAgentOnly: mainAgentOnly === undefined ? true : Boolean(mainAgentOnly),
    autoResume: autoResume === undefined ? true : Boolean(autoResume),
    maxAutoResumesPerTurn: clampInt(maxAutoResumesPerTurn, 2, 0, 20),
  }
}

function renderPrompt(template, vars) {
  return template.replace(/\{\{\s*(step|every|turn|initialGoal|currentGoal)\s*\}\}/g, (_, key) => String(vars[key]))
}

/** 目标摘要的字数上限：初始 / 当前各最多 60 字，保证最坏情况下整条提示词仍短于 v0.5.x。 */
export const GOAL_SUMMARY_MAX_CHARS = 60
const GOAL_FALLBACK_INITIAL = '未记录'
const GOAL_FALLBACK_CURRENT = '同初始'
const AUTO_PROMPT_PREFIX = '[自动 · 分步暂停'

/** 把一段目标文本压成单行并截到 `max` 字（超出加省略号，总长不超过 max）。 */
function compactGoal(text, max = GOAL_SUMMARY_MAX_CHARS) {
  const oneLine = String(text).replace(/\s+/g, ' ').trim()
  const chars = [...oneLine]
  if (chars.length <= max) return oneLine
  return chars.slice(0, Math.max(0, max - 1)).join('').replace(/[\s,，。.;；:：、-]+$/u, '') + '…'
}

/**
 * 只读地从会话历史取出两个目标锚点：
 *   - `initialGoal`：会话的初始长期目标。优先取最早的结构化 goal（`goal/change` 里首个非清除目标），
 *     没有登记时取第一条真正来自人类的用户消息（`source.kind === 'user'` 且不是本插件自己注入的提示）。
 *   - `currentGoal`：当前长期目标。取会话里最近一次非清除的结构化 goal；没有登记时是「同初始」。
 *
 * 为什么要提醒目标：长任务跑了几十步，模型容易被眼前的小目标带走（修一个测试忘了最初要交付什么）；
 * 每 N 步把初始目标与当前长期目标并排给模型看一眼，是最便宜的防漂移手段——纯文本、零额外模型调用。
 * 这里不把「最近一条人类消息」当目标：真实日志里那通常是「继续」「重启完了」这类短确认或临时 Bug 报告，
 * 当作长期目标会误导模型；用户中途明确改向时，模型在上下文里看得到，模板里也写明「用户改向照办」。
 *
 * 任何读取失败都回落占位文本，绝不抛错、绝不弄坏主循环。
 *
 * @param agent - 本步所属 agent。
 * @param messages - 可选的会话消息快照（`deriveMessages()` 的结果），避免重复读取。
 * @param events - 可选的会话事件快照（`snapshotEvents()` 的结果），避免重复读取。
 * @returns `{ initialGoal, currentGoal }` 两个已压缩好的字符串。
 */
export function goalAnchors(agent, messages, events) {
  let initialGoal
  let currentGoal
  try {
    const list = Array.isArray(events) ? events : readSessionEvents(agent)
    if (list !== undefined) {
      for (const event of list) {
        if (event?.type !== 'goal/change') continue
        const data = event.data
        if (data === null || typeof data !== 'object') continue
        if (data.operation === 'clear') {
          currentGoal = undefined
          continue
        }
        const objective = data.goal?.objective
        if (typeof objective !== 'string' || objective.trim() === '') continue
        if (initialGoal === undefined) initialGoal = objective
        currentGoal = objective
      }
    }
  } catch {
    // 读不到结构化目标就只靠人类消息兜底。
  }
  try {
    const list = Array.isArray(messages) ? messages : deriveSessionMessages(agent)
    if (Array.isArray(list)) {
      for (const message of list) {
        if (message?.role !== 'user') continue
        if (message?.source?.kind !== 'user') continue
        const content = message.content
        if (!Array.isArray(content)) continue
        const text = content
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
          .trim()
        if (text === '' || text.startsWith(AUTO_PROMPT_PREFIX)) continue
        if (initialGoal === undefined) initialGoal = text
        break
      }
    }
  } catch {
    // 读不到人类消息就用「未记录」。
  }
  return {
    initialGoal: compactGoal(initialGoal ?? GOAL_FALLBACK_INITIAL),
    currentGoal: compactGoal(currentGoal ?? GOAL_FALLBACK_CURRENT),
  }
}

/** 读一次 `agent.session.snapshotEvents()`；读不到返回 undefined。 */
function readSessionEvents(agent) {
  try {
    const session = agent?.session
    if (session === null || session === undefined) return undefined
    if (typeof session.snapshotEvents !== 'function') return undefined
    const events = session.snapshotEvents()
    return Array.isArray(events) ? events : undefined
  } catch {
    return undefined
  }
}

/** 按 `dsh-llm` 的 createMessage 形状构造一条不可变 user 消息。 */
function createNoticeMessage(text, showInChat) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    // source.kind 只影响 Chat 的显示，不影响模型是否收到：
    // 客户端的 input-message 定义里，kind === 'user' 才画成气泡，其它一律
    // 归为 context，并被 isVisibleChatNode 过滤掉（普通 context 不可见）。
    // 请求组装只看 role，所以隐藏后模型仍会照常读到这段指令。
    source: Object.freeze({ kind: showInChat ? 'user' : HIDDEN_SOURCE_KIND }),
  })
}

/**
 * 甲方案的唯一决策点：这一轮到底该不该被「拉回来继续」。
 *
 * 这是整个插件里唯一可能让对话停不下来的地方，所以做成纯函数、逐条可测，
 * 并且**默认全部走保守分支**——任何一条不满足就返回 false（放手让轮次正常结束）。
 *
 * 五道刹车，缺一不可：
 *
 * 1. **触发条件极窄**：只有当「这一轮刚刚结束的那一步，正好是注入汇报提示词的
 *    那一步」时才考虑续跑。这正是实测里 14/14 次停止的共同形态——模型读完汇报
 *    指令、输出纯文本、没有 tool call，于是 `completed`。其它任何原因的结束
 *    （正常收尾、被拒绝、超 token、用户取消、报错）一律不碰。
 * 2. **次数上限**：每轮最多自动续跑 `maxAutoResumesPerTurn` 次（默认 2，0=关闭），
 *    用完之后无论什么情况都不再续跑。用户明确要求「小心让对话无法停止」，
 *    这是最后一道硬闸。
 * 3. **尊重用户的取消**：signal 已中止 / 轮次因为 aborted 结束，立刻放手。
 * 4. **不碰子智能体**：与 mainAgentOnly 一致，子智能体不汇报也不续跑。
 * 5. **只救纯文本收尾**：驱动器有两种 `completed`——「回复里没有 tool call」和
 *    「有 tool call 但工具自己结束了轮次（`concludesTurn`）」。后者是任务真的做完了。
 *    `turn-stopping` 的 payload 只有 `{turn, signal}`，拿不到结束原因，只能从会话
 *    历史反推：读不出就当作「不该救」。本机 245 个会话 / 184 条注入 / 14 次真实停止
 *    的统计是 14/14 全为纯文本收尾，所以这道刹车在真实数据上零误伤。
 *
 * @param input.state - 该 agent 的运行状态（含 turn / injectedStep / autoResumes）。
 * @param input.turn - 本轮轮次号。
 * @param input.opts - 已解析的配置。
 * @param input.aborted - 本轮是否已被取消。
 * @param input.isSubagent - 该 agent 是否为子智能体。
 * @param input.endedWithToolCall - 本步最后一条 assistant 消息是否以 tool call 收尾
 *   （`true` 说明是「工具自己结束了轮次」，属正常收尾，不该救；`undefined` 表示判不了）。
 * @param input.declaredDone - 模型是否已在最后一条 assistant 消息里明确宣告「任务已完成」。
 * @param input.blankEnding - 末步是不是一条既无正文也无工具调用的空回复（崩溃形态，
 *   见 `blankEnding()`）。`true` 时放宽刹车一：不再要求「正好停在检查点」。
 * @param input.finishKind - 本步的 finish 原因（见 `lastFinishKind()`）。`'max-tokens'`
 *   表示输出被长度上限截断，属「非正常收尾」，和用户取消一样不续跑。
 * @returns 是否应该 steer 一条续跑提示。
 */
export function shouldAutoResume(input) {
  // 只立即解构纯值字段。endedWithToolCall / declaredDone / blankEnding / finishKind
  // 在读到时才求值：调用方可以传 getter，让前置闸门（开关、取消、子智能体、
  // max-tokens 截断）先放手时完全不翻会话历史；需要时也只读一次（调用方缓存快照）。
  const { state, turn, opts, aborted, isSubagent: child } = input ?? {}
  if (state === undefined || state === null) return false
  if (opts === undefined || opts === null) return false

  // 刹车四：不碰子智能体。
  if (child === true) return false
  // 刹车三：用户/系统已经取消，绝不复活。
  if (aborted === true) return false
  // 总开关与自动续跑开关。
  if (opts.enabled !== true) return false
  if (opts.autoResume !== true) return false
  // 刹车七：输出撞到 max-tokens 被截断——不是「说完就停」，不续跑。
  // 截断后的空正文也不是崩溃（见 blankEnding 的判据说明），不能借那道口子开口。
  const finishKind = input.finishKind
  if (finishKind === 'max-tokens') return false

  // 刹车五：是「工具自己结束了这一轮」（`concludesTurn`），不是「说完就停」。
  // 只在**确证**是纯文本收尾时才救；判不了（undefined）一律不救——把「读不出」
  // 当成「可以救」会在任务已做完时强行续跑，正是用户明确警告过的风险方向。
  // 但空回复（连正文都没有）不是「收尾」，是崩溃：那种情况下 endedWithToolCall
  // 也是 false，所以这一道不拦它，由下面的刹车一决定要不要放宽。
  if (input.endedWithToolCall !== false) return false

  // 刹车六：模型已经明确说「任务已完成」，放它走。
  // 提示词里就是这么约定的，但驱动器判定只看有没有 tool call，不看这句话；
  // 不读它就等于白写的约定（实测里白烧两个配额才停）。
  if (input.declaredDone === true) return false

  // 刹车二：次数上限（0 = 关闭）。用 `>=` 而不是 `>`，确保上限被严格尊重。
  const limit = opts.maxAutoResumesPerTurn
  if (typeof limit !== 'number' || limit <= 0) return false

  // 刹车一：必须「刚刚停在检查点上」，而不是在检查点之后又干了很久才自然收尾。
  // 这正是实测里 14/14 次停止的共同形态：模型读完汇报指令 → 输出纯文本 →
  // 没有 tool call → 判 completed。若已经离检查点很远，就当作正常收尾，不干预。
  //
  // 例外（v0.5.0）：末步是**空回复**时不受这条距离限制。空回复不是「说完了」，
  // 是「根本没说出话」——真实事故里一轮跑到第 391 步（检查点在第 380 步，差 11 步）
  // 就因为一次工具调用语法损坏而结束。把这一例也纳入「正好停在检查点」，覆盖它
  // 需要把距离放宽到 12 步，会误伤 100/137 个正常收尾（73%）；而「有没有正文」
  // 这个判据在 143 个真实轮次里只命中那 1 次崩溃，零误伤，所以用它开口子。
  if (state.injectedTurn === undefined) return false
  if (state.injectedTurn !== turn) return false
  if (!Number.isInteger(state.injectedStep) || state.injectedStep <= 0) return false

  // 允许三种「刚停下」：停在注入提示词那一步、停在上一次续跑落下的那一步，
  // 或末步是一条空回复（崩溃）。三者之外的结束一律视为正常收尾。
  const atCheckpoint = state.step === state.injectedStep
  const atResumedStep = Number.isInteger(state.resumedStep) && state.step === state.resumedStep
  const crashedAtStep = input.blankEnding === true
  if (!atCheckpoint && !atResumedStep && !crashedAtStep) return false

  const used = Number.isInteger(state.autoResumes) ? state.autoResumes : 0
  if (used >= limit) return false

  return true
}

export function apply(ctx, config) {
  // 每次进入步骤时重新读取配置：volatile 字段被设置页改写后立即生效，
  // 不必等插件重新加载。
  const options = () => resolveOptions(config)

  // 运行时归属判据的服务：没注册时 `ctx.get` 返回 undefined，我们用 undefined
  // 表示「判不了」，而不是抛错——插件不强依赖 agent 注册表。
  const registry = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    } catch {
      return undefined
    }
  }

  /** 打一行日志。宿主没有 logger 时退回 console，绝不因为日志本身抛错。 */
  const logWarn = (context, message, error) => {
    try {
      const logger = context?.logger
      if (logger !== undefined && typeof logger.warn === 'function') {
        logger.warn(`[dsh-step-pause] ${message}`, error)
      } else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(`[dsh-step-pause] ${message}`, error)
      }
    } catch {
      // 日志失败不影响主流程。
    }
  }

  /** agent -> 计数状态。用 WeakMap，agent 释放后自动回收。 */
  const states = new WeakMap()

  /**
   * 兜底状态：给不了真 agent 时用。
   *
   * 为什么不能每次 new 一个：pre-step 里的幂等闸（`injectedTurn/injectedStep`）和
   * `maxReportsPerTurn` 都靠状态跨调用累计。旧实现在这里直接 `return freshState()`，
   * 于是同一 (turn, step) 连续走到时会**每次都注入**（实测 1,1,1），配额也永不耗尽。
   *
   * 现在归一到一个进程内单例上。它只影响「agent 不是对象」这一条防御分支
   * （正常路径上 payload.agent 一定在），退化行为是「所有无 agent 调用共享一份计数」，
   * 比「无限注入」安全得多——最坏情况是注入变少，而不是停不下来。
   */
  let fallbackState

  function stateOf(agent) {
    if (agent === null || typeof agent !== 'object') {
      if (fallbackState === undefined) fallbackState = freshState()
      return fallbackState
    }
    let state = states.get(agent)
    if (state === undefined) {
      state = freshState()
      states.set(agent, state)
    }
    return state
  }

  function freshState() {
    return {
      turn: undefined,
      step: 0,
      reports: 0,
      injectedTurn: undefined,
      injectedStep: 0,
      autoResumes: 0,
      pendingResume: false,
      resumedStep: 0,
    }
  }

  function decorate(decision, payload) {
    // 只处理允许进入的步骤；被拒绝的步骤不需要汇报。
    if (decision === undefined || decision === null) return decision
    if (decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    if (payload === undefined || payload === null) return decision
    if (payload.signal !== undefined && payload.signal.aborted) return decision

    const opts = options()
    if (!opts.enabled) return decision

    // 子智能体不汇报：只让主智能体（用户直接对话的那个）出进度小结。
    if (opts.mainAgentOnly && isSubagent(payload.agent, registry())) return decision

    const state = stateOf(payload.agent)

    if (state.turn !== payload.turn) {
      state.turn = payload.turn
      state.step = 0
      state.reports = 0
      // 新的一轮：自动续跑的配额重新发放，上一轮的续跑痕迹一并清掉。
      state.autoResumes = 0
      state.pendingResume = false
      state.resumedStep = 0
    }

    const reportedStep = Number.isInteger(payload.step) && payload.step > 0 ? payload.step : state.step + 1
    state.step = Math.max(state.step, reportedStep)

    // 我们上一次 steer 把这一轮拉了回来，现在第一个后继步骤真正开跑了：
    // 记下它，供 shouldAutoResume 判断「刚刚停下」是否发生在续跑之后。
    if (state.pendingResume === true) {
      state.pendingResume = false
      state.resumedStep = reportedStep
    }

    if (state.injectedTurn === payload.turn && state.injectedStep === reportedStep) return decision
    // 第 1 步还没有任何可汇报的工作，跳过（N=1 时从第 2 步开始）。
    if (reportedStep < 2) return decision
    if (reportedStep % opts.everyNSteps !== 0) return decision
    if (opts.maxReportsPerTurn > 0 && state.reports >= opts.maxReportsPerTurn) return decision

    // 自定义提示词没用到目标占位符时不必读会话历史（默认模板与续跑提示都用到了）。
    const wantsGoals = /\{\{\s*(initialGoal|currentGoal)\s*\}\}/.test(opts.prompt)
    const anchors = wantsGoals ? goalAnchors(payload.agent) : { initialGoal: '', currentGoal: '' }
    const text = renderPrompt(opts.prompt, {
      step: reportedStep,
      every: opts.everyNSteps,
      turn: payload.turn,
      initialGoal: anchors.initialGoal,
      currentGoal: anchors.currentGoal,
    })

    state.injectedTurn = payload.turn
    state.injectedStep = reportedStep
    state.reports += 1

    return {
      ...decision,
      messages: [...decision.messages, createNoticeMessage(text, opts.showPromptInChat)],
    }
  }

  // prepend：先挂上、让下游处理完再追加我们的消息，保持批次顺序稳定。
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      // next() 只能调用一次，先取回下游决策再决定是否修饰。
      const decision = await next()
      try {
        return decorate(decision, payload)
      } catch (error) {
        // 任何意外都不许弄坏主循环：退回未干预的决策。
        logWarn(ctx, 'pre-step decorate failed', error)
        return decision
      }
    },
    { prepend: true },
  )

  /**
   * 甲方案：回合关闭前的最后一道硬兜底。
   *
   * `dsh-agent-loop` 的循环体（`agent-loop.js:1000-1007`）是：
   *
   * ```js
   * if (turnEnds && this.inbox.nextStep.length === 0) {
   *   await this.dispatch.serial('agent/turn-stopping', { turn, signal })
   *   signal.throwIfAborted()
   * }
   * if (turnEnds && this.inbox.nextStep.length === 0) break
   * ```
   *
   * 注意顺序：先 await 本事件，**之后**才重新检查 `nextStep` 是否为空。所以只要
   * 监听器在这里 `steer()` 一条消息进 `next-step`，循环就不会 break——官方文档
   * 原话也是「`agent/turn-stopping` 在本可完成的轮次关闭前运行，并可通过 steer
   * 使其保持打开」。
   *
   * 所有「该不该救」的判断都收在 `shouldAutoResume` 里（纯函数、逐条可测），
   * 这里只负责调用与记账。异常一律吞掉：兜底失败最多是「照常结束」，绝不能
   * 反过来把主循环弄坏。
   */
  ctx.on('agent/turn-stopping', (payload) => {
    try {
      const agent = payload?.agent
      if (agent === null || agent === undefined) return
      if (typeof agent.steer !== 'function') return

      const opts = options()
      const state = states.get(agent)
      if (state === undefined) return

      const aborted = payload?.signal !== undefined && payload.signal.aborted === true
      const child = opts.mainAgentOnly && isSubagent(agent, registry())

      // 会话快照按需惰性读取、只读一次：不开续跑（或不需要判刹车）的轮次
      // 完全不必翻历史；真需要时，所有判据 + 续跑提示里的目标锚点共用同一份快照。
      // deriveMessages() 每次调用都返回新数组、snapshotEvents() 也要拷贝，长会话下这是 O(n)。
      let messagesSnapshot
      let eventsSnapshot
      const messages = () => {
        if (messagesSnapshot === undefined) messagesSnapshot = deriveSessionMessages(agent)
        return messagesSnapshot
      }
      const events = () => {
        if (eventsSnapshot === undefined) eventsSnapshot = readSessionEvents(agent)
        return eventsSnapshot
      }
      const resume = shouldAutoResume({
        state,
        turn: payload?.turn,
        opts,
        aborted,
        isSubagent: child,
        // 惰性 getter：刹车三/四/总开关/max-tokens 任一先放手时，历史一次都不读。
        get endedWithToolCall() {
          return endedWithToolCall(agent, messages())
        },
        get declaredDone() {
          return declaredComplete(agent, messages())
        },
        // 截断的空回复不算「空回复崩溃」，blankEnding 的口子不能为它开。
        get blankEnding() {
          const kind = lastFinishKind(agent, events())
          return kind === 'max-tokens' ? false : blankEnding(agent, messages())
        },
        get finishKind() {
          return lastFinishKind(agent, events())
        },
      })
      if (!resume) return

      // 先记账再 steer。这么排的理由有两条：
      //   1. steer 抛错时不会因为「没记成账」而在下一次 turn-stopping 里无限重试
      //      —— 失败也照样消耗一次配额，重试次数被上限硬性封顶；
      //   2. 记账时刻即「已决定干预」时刻，后续任何异常都不该让账目与实际 decide 脱节。
      // 失败时只回滚 pendingResume 并留一行日志：pendingResume 若残留，下一步会被
      // 误当成「刚从续跑回来」，从而污染 resumedStep 这道判据。
      state.autoResumes += 1
      state.pendingResume = true

      try {
        const anchors = goalAnchors(agent, messages(), events())
        const resumeText = renderPrompt(RESUME_PROMPT, {
          step: state.step,
          every: 0,
          turn: payload?.turn,
          initialGoal: anchors.initialGoal,
          currentGoal: anchors.currentGoal,
        })
        agent.steer(createNoticeMessage(resumeText, opts.showPromptInChat))
      } catch (error) {
        state.pendingResume = false
        logWarn(ctx, 'steer failed, this turn will end as usual', error)
      }
    } catch (error) {
      // 放手让轮次正常结束。
      logWarn(ctx, 'turn-stopping handler failed', error)
    }
  })
}
