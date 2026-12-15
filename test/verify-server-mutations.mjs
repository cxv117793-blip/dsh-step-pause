import fs from 'node:fs'
import { execSync } from 'node:child_process'

// 服务端变异测试：把 v0.5.1 的每处修复临时改回旧行为，确认对应用例会失败。
// v0.6.0 起加入整体协调后的懒读取改造：blankEnding 与 finishKind 现在是 turn-stopping
// 里的 getter，变异对随之更新（不再直接匹配旧的对象字面量）。
const root = 'D:/ai/deepseek/dsh-step-pause'
const file = root + '/lib/index.js'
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
    try {
      out = execSync('node test/index.test.mjs', { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    } catch (e) {
      out = String(e.stdout ?? '') + String(e.stderr ?? '')
    }
    const failed = !/all green\s*$/.test(out.trim())
    const hit = typeof m.expect === 'string' ? (out.includes(m.expect) || out.includes('AssertionError')) : true
    results.push([failed && hit ? 'CAUGHT' : 'MISSED', m.name + (failed ? ' → 对应用例变红' : ' → 没有用例失败')])
  }
} finally {
  fs.writeFileSync(file, original)
}
for (const [st, line] of results) console.log(st.padEnd(8) + line)
const missed = results.filter((r) => r[0] !== 'CAUGHT')
console.log(`\n服务端变异：守住 ${results.length - missed.length}/${results.length}`)
if (missed.length) process.exit(1)
