# 汇报完就停下：为什么会这样，以及怎么修

这个文档解释 0.4.0 里 `autoResume` / `maxAutoResumesPerTurn` 这两个开关的由来。

如果你只想调参数：打开设置页的「停下后自动拉回来继续」，把「每轮最多自动续跑几次」留在默认的 `2` 就行。

## 现象

插件每 N 步往对话里放一条「说说你现在在干什么」。大多数时候模型说完就接着干活，但有一定概率**说完就停**——这一轮就此结束，得你自己补一句「继续」。

先看这有多严重。用本机真实会话日志统计（`~/.dsh/sessions/` 下所有会话，按注入消息的 `source.kind` 与 `step/end` 的 `data.step` 对齐）：

| 范围 | 检查点数 | 说了就停 | 停率 |
|---|---|---|---|
| 单个高频会话 | 23 | 5 | 21.7% |
| 全部 20 个会话（诊断时的样本） | 170 | 14 | 8.2% |
| 全部会话（后来复跑，样本更大） | 207 | 16 | 7.7% |

单看 7–8% 好像还能忍。但把「停在哪一步」也对齐之后，结论就变了：

> **诊断样本里的 14 次停止，14 次（100%）都恰好结束在注入汇报提示词的那一步。**
> （换成全量样本复跑后是 16/16，形态完全一样。）

这不是模型随机不听话，是结构决定的。

## 根因：没有工具调用的回复等于「这一轮做完了」

DSH 的 agent 驱动器是 `@deepseek-ai/dsh-agent-loop`。它在每一步跑完模型之后，用下面这段代码判断这一轮是否结束（`dsh-agent-loop/lib/index.js` 的 `step()` 末尾）：

```js
if (finish.kind === "max-tokens") return { kind: "max-tokens" };
const toolCalls = message.content.filter((block) => block.type === "tool-call");
if (toolCalls.length === 0) return { kind: "completed" };   // ← 这一轮到此为止
```

也就是说：**一条回复里只要没有任何 `tool-call`，就判定成「已完成」。**

而「用 5-10 行说明当前进度」这个要求，模型越认真执行，越会产出一段干净的纯文本。纯文本没有工具调用，于是必然 `completed`。

一次真实的日志链路（某个会话的连续事件）：

```
seq 3348  user/message       [自动 · 分步暂停 · 第 20 步…]
seq 3349  assistant/message  **进度说明** 1. 正在做什么…    ← 纯文本，无 tool call
seq 3350  step/end
seq 3352  turn/end           reason: completed              ← 这一轮关闭了
seq 3358  user/message       "继续"                          ← 只能人工补
```

所以「说完不要停下来等我确认」这类**言辞上的劝说，永远赢不过驱动器的判据**。旧版提示词里就写着这句，实测照样停 8%。

## 修法一（乙）：让回复在结构上带一次工具调用

不改任何机制，只改提示词，把要求从「写一段汇报」改成「写完汇报，在同一条回复里接着发出下一个工具调用」：

```text
用 5-10 行说明当前进度，然后**在同一条回复里接着发出下一个工具调用**：
...
- 这条回复必须以一次真实的工具调用结束（继续读文件、跑命令、调子智能体等），
  不要只用文字收尾——没有工具调用的回复会让这一轮就此结束；
- 只有原任务确实已经全部做完时，才允许纯文字收尾，并明确写「任务已完成」。
```

最后那条出口很重要：如果只要求「必须有工具调用」而不给退出条件，模型在任务真的做完时会**硬凑一个动作**出来，反而是新的问题。

这一条能覆盖大多数情况，但只是概率性的——模型仍可能不听话。所以还需要第二层。

## 修法二（甲）：在回合关闭前把它拉回来

驱动器的主循环（`dsh-agent-loop/lib/index.js` 的 `turn()`）长这样：

```js
if (turnEnds && this.inbox.nextStep.length === 0) {
  await this.dispatch.serial("agent/turn-stopping", { turn, signal });
  signal.throwIfAborted();
}
if (turnEnds && this.inbox.nextStep.length === 0) break;
```

关键在**顺序**：先 `await` 派发 `agent/turn-stopping` 事件，**之后**才重新检查 `inputs.nextStep` 是否为空来决定要不要 `break`。

所以监听器只要在这个事件里往 `next-step` 投一条消息，循环就不会结束。

投递用 `agent.steer()`：

```js
send(message, target, wakeup) {
  const wakingAfterAbort = wakeup && this.phase.kind !== "idle" && this.phase.abort.signal.aborted;
  const resolvedTarget = wakingAfterAbort ? "next-turn" : target;
  this.inbox.splice(resolvedTarget, Infinity, 0, [message]);
  if (wakeup) this.wakeDriver(wakingAfterAbort);
}
followup(input) { this.send(input, "next-turn", true); }
steer(input)    { this.send(input, "next-step", true); }   // ← 用这个
inject(input)   { this.send(input, "next-step", false); }
```

`steer` 落进 `next-step` 并唤醒驱动器，正好接上主循环的那个检查。官方文档的说法是：

> `agent/turn-stopping` 在本可完成的轮次关闭前运行，并可通过 steer 使其保持打开。

## 但「能拉回来」也意味着「可能停不下来」

这是必须认真对待的风险：自动续跑本质上是在跟用户抢方向盘。所以七条刹车（外加一条针对崩溃的例外）都是**默认保守**——任何一条不满足就放手，让这一轮正常结束。

判断逻辑收在一个纯函数 `shouldAutoResume()` 里，逐条可测：

### 刹车一：只在「刚刚停在检查点上」时才救

```js
const atCheckpoint = state.step === state.injectedStep
const atResumedStep = Number.isInteger(state.resumedStep) && state.step === state.resumedStep
const crashedAtStep = crashed === true
if (!atCheckpoint && !atResumedStep && !crashedAtStep) return false
```

只有「这一轮刚刚结束的那一步，正好是注入汇报提示词的那一步」才考虑续跑。这精确对应实测里「14 次停止全部落在检查点」的形态。

如果模型汇报完又干了七八步才自然收尾（任务真做完了），那**不是**我们要救的场景，绝不干预。

`atResumedStep` 是给「救了之后它又纯文本收尾」留的——但那仍然受配额限制，不会无限循环。

`crashedAtStep` 是 v0.5.0 加的第三条例外，见下一节。

### 刹车一之例外：末步是一条空回复（崩溃）

2026-11-02 的真实事故（`session-05a78471`）：一轮跑到第 391 步时，模型把工具调用语法当成 reasoning 吐了出来——

```
"  </｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>"
```

正文为空、tool-call 为空，只有 13 个 output token 的残片。驱动器 `step()` 里 `toolCalls.length === 0` → `completed`，于是这一轮「正常结束」，任务还剩一大半。检查点在第 380 步，它崩在第 391 步，**差 11 步**——正好落在刹车一管不到的地方。

判据是本步新增的 `blankEnding(agent, messages)`：末条 assistant 消息里既没有 `text`（trim 后非空）、也没有 `tool-call` → `true`。它只在**本轮已经注入过检查点**之后才可能起作用（前面 `injectedTurn !== turn` 先拦住），并且仍要过"尊重取消 / 不碰子智能体 / 只救纯文本收尾 / 说完成就放手 / 配额"这五道。

**为什么不能只放宽距离**：要把这 11 步包进来得放宽到 K=12，本机 137 个正常收尾轮次里会误伤 100 个（73%），因为正常收尾离检查点的距离分布是——距 0 步 9.5%、1 步 2.9%、2–3 步 15.3%、4–6 步 13.1%、**7–12 步 32.1%、13–20 步 25.5%**。"离检查点远"跟"正常收尾"高度重合，没法用距离区分。

**为什么"有没有正文"能区分**：全库 33,905 条 assistant 消息的交叉表——

| 形态 | 条数 | `interrupted` | `turn/end` | `usage.outputTokens` |
|---|---|---|---|---|
| 空白 | 39 | `true` | `aborted` | 缺失（流被截断） |
| 空白 | **1** | **`false`** | **`completed`** | **13** ← 这次崩溃 |
| 有正文/工具 | 33,865 | — | 各种 | 有 |

39 条空白全是用户点了停止，早在刹车三（`aborted === true`）就 `return false` 了；唯一的 1 条非中断空白就是这次崩溃。**在 716 个真实收尾轮次上跑一遍：`blankEnding` 判 `true` 40 次，其中 39 次是 aborted（被刹车三拦掉），剩 1 次是崩溃。误伤 0。**

**局限**：短轮崩溃救不了——一轮只跑 5 步、还没到第一个检查点就崩的，`injectedTurn !== turn` 会先返回 false。那属于驱动器的责任。

### 刹车二：每轮最多救 N 次（默认 2，0 = 关）

```js
const used = Number.isInteger(state.autoResumes) ? state.autoResumes : 0
if (used >= limit) return false
```

换轮时 `autoResumes` 归零（新的一轮重新发配额）。这是用户明确要求的「小心让对话无法停止」的最后一道硬闸。

记账发生在 `steer()` **之前**：即使 steer 抛错也不会重复计数导致超配额。失败时只回滚 `pendingResume`（否则下一步会被误当成「刚从续跑回来」，污染 `resumedStep` 判据），**配额照样消耗** —— 让「steer 一直失败」这种异常也被上限硬性封顶，而不是无限重试。

### 刹车三：用户已经取消，绝不复活

`payload.signal.aborted === true` 时直接返回 `false`。用户按了停止，插件不许擅自把它叫回来。

### 刹车四：不碰子智能体

与 `mainAgentOnly` 一致。子智能体既不汇报也不续跑——否则一次并行派生会在十几个子会话里各被拉一次。

### 刹车五：只救「纯文本收尾」，工具自己结束的轮次不碰

这一条是**真机压测压出来的**。`dsh-agent-loop` 判定一轮结束有两条路（`step()`，`agent-loop.js:1163-1167`）：

```js
const toolCalls = message.content.filter((block) => block.type === 'tool-call')
if (toolCalls.length === 0) return { kind: 'completed' }        // 纯文本收尾
const { concluded } = await executeToolCalls(...)
return concluded ? { kind: 'completed' } : null                  // 工具自己宣布收尾
```

`turn-stopping` 的 payload 只有 `{turn, signal}`，**拿不到是哪一种**。所以插件自己去会话历史里看：`endedWithToolCall(agent, messages)` 从会话历史尾部倒着找最后一条 assistant 消息（尾部可能还挂着我们的续跑消息或工具结果，要跳过），看 `content` 里有没有 `tool-call`。

第六道刹车（`declaredComplete`）要读同一份历史，而 `deriveMessages()` **每次调用都返回一个新数组**，所以在 `turn-stopping` 里只取一次快照、传给两个判据：`deriveSessionMessages(agent)` → `endedWithToolCall(agent, messages)` / `declaredComplete(agent, messages)`。两个函数各自也接受省略 `messages`，那时自己再去读一次（单测里直测纯函数时就走这条）。

```js
if (endedByTool !== false) return false // 只有确证是纯文本收尾才救；读不出来也不救
```

为什么要这么严：第二类（工具自己 `concludeTurn()`）意味着任务**真的**做完了（`todo_write` 全勾完、`plan-mode` 提交方案、子智能体返回），此时拉回来就是纯粹捣乱。把「读不出来」当「可以救」，正好撞上「让对话停不下来」这条红线。

真机复现：任务「依次创建 3 个文件」，N=2。第 6 步模型已经写完总结、`task` 工具也报告完成，插件还是连 steer 两次，白烧两个配额。加上这道刹车后同样的任务在第 7 步干净结束。

真机实测过滤这道刹车的价值：本机 245 个会话、184 次注入、14 次真实停止，**14 次全部是纯文本收尾，工具收尾 0 次** ⇒ 这道刹车在真实数据上零误伤。

### 刹车六：模型自己说「任务已完成」就放手

第五道刹车解决的是「工具结束」，但纯文本收尾里还有一种**正经收尾**：模型写完了全部工作，回一句「任务已完成」。插件在提示词里就是这么约定的（`DEFAULT_PROMPT` 的第三条「写法要求」），所以必须认这句话，否则约定形同虚设。

`declaredComplete(agent)` 取最后一条 assistant 消息，把文本块拼起来，拆行后**从结尾往前找第一条有实际内容的行**（跳过 `---`、`✅` 这类纯装饰），只在这一行里找标记：

```js
const COMPLETION_MARKERS = [
  '任务已完成', '任务已经完成', '任务已全部完成', '已经完成', '已全部完成',
  '全部完成', '全部做完', '全部搞定', '都完成了', '都做完了', '做完了',
  'task complete', 'task completed', 'task is complete', 'task is done', "task's done",
  'all done', 'all finished', 'all tasks are complete',
  'everything is done', 'everything is complete',
]
```

判据：`if (declaredDone === true) return false`。读不出、抛错一律按「没宣告完成」处理——方向是保守的：宁可多跑一步，也不误判完成把活丢下。

**为什么比初版多了一倍标记**：初版 13 条漏掉 `任务已经完成`、`都完成了`、`做完了`、`Task is done` 这些最常见的中文变体，
结果是**真做完了反而不认**——第六道刹车在最该放手时把轮次拉回来，白烧额度（v0.4.9 修复）。

六条约束缺一不可（前四条是初版，后两条是修 bug 补的；v0.4.9 又把前三条收紧过）：

1. **marker 必须收在分句末尾**，同一分句里 marker 之后最多再跟 2 个非标点字符。
   出现在句子中间的多半是在描述标准或写说明书。数尾巴长度时先剥掉标点与符号（`TAIL_NOISE`），
   否则 `（任务已完成）` 里的括号会把额度吃光。
   > v0.4.8 及以前的额度是 4 个字符，于是 `已完成，还差 2 个`、`大部分已完成，还剩 3 个` 照样漏网。
   > 收紧到 2 之后，真正的收尾（`全部做完了，收工`）仍然通过，报进度的过不去。
2. **marker 紧前方不能是否定词**（v0.5.1 起只看紧贴 marker 的词尾：`尚未|还没|没有|不是|并未|并非|未能|未|没` / `not|isn't|aren't|…`）。
   `'全部完成'` 是「尚未**全部完成**」的子串、`'all done'` 是「not **all done** yet」的子串 ——
   少了这条，「尚未全部完成，下一步继续处理 t3」会被判成已完成，第六道刹车恰恰在最该救的时刻放手。
   > 回看窗口原来是 4 个字符，`尚未真正全部完成`、`还没能全部完成` 会从缝隙里溜过去（v0.4.9 修）。
   > v0.5.0 及以前是「marker 前 12 字内出现 没有/未 就算否定」，会把 `现在没有任何遗留问题了，任务已完成。`
   > `所有测试都通过了，没有发现问题，任务已完成。` 这类真收尾判成未完成；v0.5.1 改成锚定词尾，
   > 并白名单掉「没有问题 / 未发现问题 / 没有剩余事项」这类否定式收尾里的假「未完成信号」。
3. **marker 之后不能再出现续做信号**（`CI_CONTINUATION`，比早期那 5 个词的 `CONTINUATION` 宽得多：
   含 `然后 / 随后 / 现在 / 稍后 / 下面 / 接着 / 继续 / no need to …` 的中英文动词搭配）。
   `'全部完成，现在继续创建 t4.txt。'` 不是宣告。唯一豁免是 `'无需继续'` 这类被否掉的收尾从句
   （`NO_NEED_TAIL` 先剥掉再判），否则「原任务确实已全部完成，无需继续。」会被误拒。
   > 早期只用 5 个词，认不出 `然后跑一遍测试`、`Now let me create t5.txt`（v0.4.9 修）。
4. **短宣告只认行首**。模型经常只写三个字「已完成」就收尾；不认它，第六道刹车就在最该放手时把轮次拉回来。
   但这类词太短，「我已完成第一步」里的 `已完成` 绝不能算数，所以 `HEAD_COMPLETION_MARKERS`
   （`已完成 / 都已完成 / 已经做完`）**只在行首**匹配，且仍要过第 1、3 条检查。

> 只看最后一条**有内容的行**，而不是「整段最后 30 个字符」。第一版用的后者，
> 在 `'任务已完成的意思是全部做完。\n现在继续创建 t4.txt。'` 上会误判成完成——那句「任务已完成」是在写说明，不是在宣告。

5. **开头宣告同样算数**。模型的真实习惯是「先下结论、再补细节」：`任务已完成。` 单独成行，
   后面紧跟 4 条要点或一段补充说明。只看最后一行的话，这类消息会被判成「没宣告完成」，
   第六道刹车在最该放手时反而把轮次拉回来（真机实测 `session-a721cb0e` 连救 2 次，全是这种形态）。
   所以另设 `announcesCompletionAtHead()`：marker 必须落在**第一个分句的前 8 个字内**，
   且该分句里 marker 之后只允许标点（短宣告）或 ≤8 个字的尾巴，并同样要过否定词与续做信号两项检查。
   - 分句边界用 `/[。！？!?；;\n]/u`，**刻意不含 `.`** —— `a/n01.txt`、`t4.txt` 里的点会把句子切碎，
     让「创建完 a/n01.txt 后接下来继续创建 a/n02.txt」漏掉续做动词。
   - 先抹掉否定式从句（`无需继续` / `无后续操作` / `接下来做什么：无` 这类）再找续做信号，
     否则进度模板的第 3 行会把每一份汇报都判成「还要继续」。

6. **整条宣告里必须没有「还没完」的硬信号**（`hasPendingInClause()`）。两类词：
   - `PENDING_TAIL`：`还剩|还差|剩下|剩余|还余|待办|待做|还没|尚未|未完成|没完成|仍需|仍要|仍有|还有`
   - `PARTIAL_NUM`：分数 `5/8` 或百分比 `60%`

   `已完成 5/8`、`已完成 60%`、`任务已完成，还剩 1 个` 全是进度，不是收尾。
   > 这里踩过一个坑：`PARTIAL_NUM` 一开始拿**整条消息**匹配，结果把交付说明里的 `2027/03`（日期）、
   > `182 / 166`（渲染统计）、`命中率 0%` 全当成进度分数，**真收尾被误伤 8/11 条**。
   > 现在只查宣告完成的**那一个分句**，并且先剥掉 `DATE_LIKE` 与 `SPACED_RATIO` 两种形态再复测。

**真机语料回归**（v0.4.9 重做，脚本 `_probe/audit2/compare-oldnew.mjs`）：252 条纯文本收尾，
两版都判完成 **8 条（3.2%）**、只有旧版判完成 **0 条（0.0%）**、只有新版判完成 **1 条（0.4%）**、
都判未完成 **243 条（96.4%）**。也就是说收紧判定没有误伤任何一条真实收尾，
同时又补上了初版漏掉的那条真宣告（样本是「世界观考据工作已经完成并交付」）。

### 刹车七：被 max-tokens 截断的回复不救（v0.5.1）

`step()` 有两种 `completed`：正常说完（`finish: stop` 且无工具调用）和输出撞到长度上限
（`finish: max-tokens`）。后者不是「说完就停」，续跑大概率再次撞上限。旧实现读不到 finish 原因，
照常续跑；而且空正文的截断还会被 `blankEnding` 的崩溃口子当成空回复崩溃。

v0.5.1 起 `turn-stopping` 读会话事件里末尾一条 `assistant/message` / `assistant/attempt` 的
`stream`，取最后一条 `finish` 记录的 `reason.kind`（`lastFinishKind(agent)`）：
`shouldAutoResume({ …, finishKind })` 在 `finishKind === 'max-tokens'` 时直接放手；
同时 `blankEnding` 对此类回复一律按 `false` 传入，不让崩溃口子为截断开。
读不到 finish（旧日志、无 `snapshotEvents`、抛错）时与旧行为一致，按未截断处理。

真实日志只读核验（2026-12-15，471 个会话）：末尾带 finish 记录的 `assistant/message` 共 397 条，
`lastFinishKind` 与原始 stream 逐条一致（stop 321、tool-calls 76，样本中无 max-tokens，43 条旧事件无 finish 记录）。

### 还有一层：续跑提示词写死，不可配置

`RESUME_PROMPT` 刻意**不做成配置项**。它必须同时做到两件事：

1. 给模型一个明确、可判定的继续动作（同一条回复里带工具调用）；
2. 给模型一个明确、可判定的**退出出口**（任务真做完就纯文本收尾，并写明「任务已完成」）。

如果让设置页改这段，很容易改出一个「永远继续」的语义——那就真停不下来了。所以它是代码里的常量：

```text
[自动 · 分步暂停 · 续跑检查]
上一步未发出工具调用就要结束了。原任务未完成，本条回复立即说明接着做什么，并发出对应工具调用；对照初始「{{initialGoal}}」与当前长期「{{currentGoal}}」，别跑偏。
确实全部做完，直接纯文字结论并写「任务已完成」，不要硬凑步骤。
```

模板 148 字（v0.5.x 为 147 字），其中 `{{initialGoal}}` / `{{currentGoal}}` 由 `goalAnchors(agent, messages, events)` 填入（v0.6.0）。`turn-stopping` 里所有判据与这两个锚点**共用同一份会话快照**：`deriveMessages()` 与 `snapshotEvents()` 按需惰性读取、每次 `turn-stopping` 至多各读一遍；开关关闭 / 已取消 / 子智能体等前置闸门先放手时，两者一次都不读（v0.6.0 整体协调）。

## 想彻底不要这个行为

三种关法，任选：

| 做法 | 效果 |
|---|---|
| 设置页关掉「停下后自动拉回来继续」（`autoResume: false`） | 完全不做续跑，只留提示词引导 |
| 把「每轮最多自动续跑几次」填 `0`（`maxAutoResumesPerTurn: 0`） | 同上，效果等价 |
| 只改提示词 | 回到 v0.3.0 那种纯文案引导，8% 的停止率会回来 |

手写 `cordis.patch.yml` 也可以：

```yaml
- id: dsh-step-pause
  name: dsh-step-pause
  config:
    autoResume: false
```

## 成本

自动续跑本身几乎不花钱——它只是把一条约 100 token 的短提示塞进 `next-step`，让原本要结束的那一轮多跑一步。真正的成本是那多出来的一步（也就是模型本来没做的那次工具调用 + 后续）。按 `docs/cost.md` 的单价，一次续跑通常在 0.001–0.005 元量级，且只在真的发生「说了就停」时才触发（实测 8%）。

## 相关文件

- 判定逻辑：`lib/index.js` 的 `shouldAutoResume()`、`RESUME_PROMPT`、`agent/turn-stopping` 监听
- 提示词：`lib/index.js` 的 `DEFAULT_PROMPT`
- 设置页控件：`lib/client.js`（`autoResume` 开关 与 `maxAutoResumesPerTurn` 数字框）
- 测试：`test/index.test.mjs` 第 12 组（12a–12u，含 12q2 开头宣告），覆盖七条刹车、配额耗尽、换轮重置、与 steer 抛错、`endedWithToolCall` 与 `declaredComplete` 的直测、两个判据共用同一份会话快照、没有 agent 时不串号；第 13 组是「不改下游决策」的契约测试（`startsRequestSeries` / 未知字段必须原样保留、不就地修改下游对象、不干预时返回同一对象）；第 14 组（14a/14b/14c）是 v0.5.0 的空回复崩溃：`blankEnding` 直测 10 条、`shouldAutoResume` 的放宽与"其它刹车仍然优先"10 条、以及端到端 2 条（崩溃真 steer、正常收尾不 steer）；第 15 组是 v0.5.1 回归：否定式收尾与宣告变体、运行时子智能体深度、`lastFinishKind` 与 max-tokens 不续跑（含端到端）；第 16 组是 v0.6.0 的提示词 v3 与目标锚点：模板字数锁定、五字段与防漂移指令、`goalAnchors` 的全部回落与截断、续跑提示带锚点 ≤200 字、以及整体协调后的懒读取与快照共用

---

## English summary

**Problem.** After the plugin asks the model to summarise progress, the turn sometimes just ends. Measured on this machine's real session logs: 14 of 170 checkpoints (8.2%) ended without continuing — and **all 14 ended exactly on the step where the prompt was injected**. Re-running the same check over a larger sample gives 16 of 207 (7.7%), same shape; after v0.4.0 the measured rate is **1 of 139 (0.7%)**.

**Root cause.** `dsh-agent-loop`'s `step()` marks a turn `completed` whenever the reply contains no `tool-call` block. A well-behaved "write 5-10 lines of progress" reply is plain text, so it always trips that rule. No amount of "please keep going" in the prompt can beat that check.

**Fix 1 (prompt).** Ask for the progress text *and* a real tool call in the same reply, with an explicit escape hatch ("only if the task is genuinely done, finish with text and say so") so the model doesn't invent busywork.

**Fix 2 (hard backstop).** Listen on `agent/turn-stopping`. The driver awaits that event *before* re-checking whether `next-step` is empty, so a `steer()` from the listener keeps the turn open — documented as "can be kept open by steering".

**Seven brakes (plus one crash exception), all defaulting to "let it end":**
1. Only rescue when the turn stopped exactly on the checkpoint step (the shape seen in all 14/14 stops of the diagnostic sample) — **or** when the closing step is a blank reply, see brake 1b.
1b. A blank final reply (no `text`, no `tool-call` inside the last assistant message) is a crash, not a finish, so the step-distance rule is waived for it (v0.5.0). Real incident `session-05a78471`: the model emitted tool-call syntax as reasoning, the driver saw zero tool calls and marked the turn `completed` at step 391 while the checkpoint was at step 380. Measured on 716 real turn endings, `blankEnding()` fires 40 times: 39 are user aborts (already stopped by brake 3) and 1 is that crash — **zero false positives**. Widening the distance instead would need K=12 and would misfire on 100 of 137 normal endings (73%), because 32% of normal endings land 7–12 steps past a checkpoint.
2. At most `maxAutoResumesPerTurn` rescues per turn (default 2; `0` disables), reset each turn.
3. Never revive a turn whose signal was aborted.
4. Never touch child agents.
5. Only rescue a reply that ended **without any tool call** — a tool that called `concludeTurn()`, or a state we cannot read, is left alone.
6. Back off as soon as the model's closing line says "任务已完成 / all done".
7. Never rescue a `max-tokens` truncation (v0.5.1): read the final `finish.reason.kind` from the last `assistant/message` / `assistant/attempt` stream; a truncated reply is neither "finished speaking" nor a blank-reply crash.

The resume prompt is a hard-coded constant, deliberately not configurable, because it carries the "this is genuinely finished" exit that keeps the loop from becoming endless.
