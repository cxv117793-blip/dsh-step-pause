import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 服务端变异测试：把每处修复临时改回旧行为，确认对应用例会失败。
// v0.6.0 起加入整体协调后的懒读取改造：blankEnding 与 finishKind 现在是 turn-stopping
// 里的 getter，变异对随之更新（不再直接匹配旧的对象字面量）。
// 路径从脚本自身位置推导，不写死本机目录，clone 到任何位置都能跑。
const root = fileURLToPath(new URL('..', import.meta.url))
const file = fileURLToPath(new URL('../lib/index.js', import.meta.url))
const original = fs.readFileSync(file, 'utf8')

const mutations = [
  {
    name: '完成宣告：撤销否定词锚定（回到「前面 12 字出现没有/未即否定」）',
    edits: [[`function negatedRightBefore(text, at) {
  const before = text.slice(Math.max(0, at - 6), at)
  return NEGATION_TAIL.test(before) || NEGATION_TAIL_EN.test(before) || NEGATION_TAIL_NT.test(before)
}`,
      `function negatedRightBefore(text, at) {
  const before = text.slice(Math.max(0, at - 12), at)
  return /(尚未|还没|没有|不是|并未|并非|未能|未|not|isn't|aren't|n't)/i.test(before)
}`]],
    expect: '应是完成宣告',
  },
  {
    name: '完成宣告：撤销「没有问题 / 未发现」白名单',
    edits: [[`  const cleaned = clause.replace(NEGATED_PENDING_PHRASE, '')`, `  const cleaned = clause`]],
    expect: '应是完成宣告',
  },
  {
    name: '完成宣告：撤销宣告后再开工兜底',
    edits: [[`  if (RESUME_INTENT.test(afterDeclare)) return false`, `  if (false) return false`]],
    expect: '不算收尾',
  },
  {
    name: '完成宣告：漏掉「全部结束」标记',
    edits: [[`  '全部结束',\n`, ``]],
    expect: '应是完成宣告',
  },
  {
    name: '子智能体：不认 AgentOptions.subagentDepth',
    edits: [[`  if (runtimeSubagentDepth(agent) > 0) return true`, `  if (false) return true`]],
    expect: 'options.subagentDepth',
  },
  {
    name: 'max-tokens：shouldAutoResume 不看 finishKind',
    edits: [[`  if (finishKind === 'max-tokens') return false`, `  if (false) return false`]],
    expect: 'max-tokens 截断',
  },
  {
    name: 'max-tokens：turn-stopping 不把 blankEnding 封成 false（截断空回复借空白口子续跑）',
    edits: [[`        get blankEnding() {
          const kind = lastFinishKind(agent, events())
          return kind === 'max-tokens' ? false : blankEnding(agent, messages())
        },`,
      `        get blankEnding() {
          return blankEnding(agent, messages())
        },`],
      [`  if (finishKind === 'max-tokens') return false`, `  if (false) return false`]],
    expect: '不是崩溃',
  },
  {
    name: 'max-tokens：turn-stopping 的 finishKind getter 恒返回 undefined',
    edits: [[`        get finishKind() {
          return lastFinishKind(agent, events())
        },`,
      `        get finishKind() {
          return undefined
        },`]],
    expect: 'max-tokens',
  },
  // ── 测试补强：新增的边界用例同样要做变异验证 ─────────────────────────────
  {
    name: '配置容错：纯空白字符串不回落默认（被 Number 成 0 再夹到 2）',
    edits: [[`  if (typeof value === 'string' && value.trim() === '') return fallback`, `  if (false) return fallback`]],
    expect: '纯空白字符串',
  },
  {
    name: '配置容错：布尔被 Number 强转成数字',
    edits: [[`  if (typeof value !== 'number' && typeof value !== 'string') return fallback`, `  if (false) return fallback`]],
    expect: '布尔',
  },
  {
    name: '配置容错：volatile get() 抛错不再兜底',
    edits: [[`    try {
      return value.get()
    } catch {
      return undefined
    }`, `    try {
      return value.get()
    } catch (e) {
      throw e
    }`]],
    expect: 'volatile get()',
  },
  {
    name: '目标锚点：clear 不再把当前目标回落为「同初始」',
    edits: [[`        if (data.operation === 'clear') {
          currentGoal = undefined
          continue
        }`, `        if (false) {
          currentGoal = undefined
          continue
        }`]],
    expect: 'clear 后 current',
  },
  {
    name: 'lastFinishKind：不认 assistant/attempt 事件',
    edits: [[`      if (event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt') continue`, `      if (event?.type !== 'assistant/message') continue`]],
    expect: 'assistant/attempt',
  },
]

const results = []
try {
  for (const m of mutations) {
    let mutated = original
    let ok = true
    for (const [from, to] of m.edits) {
      if (!mutated.includes(from)) { ok = false; break }
      mutated = mutated.replace(from, to)
    }
    if (!ok) { results.push(['SKIP', m.name + ' — 找不到要替换的源码']); continue }
    fs.writeFileSync(file, mutated)
    let out = ''
    let exitOk = true
    try {
      out = execFileSync(process.execPath, ['test/index.test.mjs'], { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    } catch (e) {
      exitOk = false
      out = String(e.stdout ?? '')
    }
    // 只认「命名用例 FAIL 行」：语法错/崩溃导致退出码非 0 但没有 FAIL 行不算守住；
    // 失败的不是 expect 指定的那个用例也不算守住（旧实现只查 AssertionError，等于白查）。
    const failedLines = out.split('\n').filter((l) => l.startsWith('FAIL')).map((l) => l.slice(6))
    const failed = !exitOk && failedLines.length > 0
    const hit = failedLines.some((l) => (typeof m.expect === 'string' ? l.includes(m.expect) : m.expect.test(l)))
    const tag = failed && hit ? 'CAUGHT' : failed ? 'WRONG-FAIL' : 'MISSED'
    results.push([tag, m.name + ' → ' + (failedLines.length ? failedLines.join(' / ') : '没有用例失败')])
  }
} finally {
  fs.writeFileSync(file, original)
}
for (const [st, line] of results) console.log(st.padEnd(10) + line)
const caught = results.filter((r) => r[0] === 'CAUGHT')
const missed = results.filter((r) => r[0] !== 'CAUGHT')
console.log(`\n服务端变异：守住 ${caught.length}/${results.length}`)
if (missed.length) {
  console.log('这些修复撤掉后没有对应用例失败（或失败的不是预期用例），等于没测：')
  for (const [, line] of missed) console.log('  - ' + line)
  process.exit(1)
}
