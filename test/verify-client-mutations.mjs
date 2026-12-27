import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 变异测试：把某处修复临时改回旧行为，确认对应用例会失败。
// 任何一次「改坏了测试还全绿」都说明这条用例是空的。
// 路径从脚本自身位置推导，不写死本机目录，clone 到任何位置都能跑。
const root = fileURLToPath(new URL('..', import.meta.url))
const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const original = fs.readFileSync(clientPath, 'utf8')

/** 旧版「整份值拷进草稿」的保存循环（用来验证跨字段覆盖那条用例确实有效）。 */
const OLD_LOOP_FROM = `				for (const key of Object.keys(draft)) {
					const next = draft[key];`
const OLD_LOOP_TO = `				for (const key of ["enabled", "everyNSteps", "maxReportsPerTurn", "prompt", "showPromptInChat", "mainAgentOnly", "autoResume", "maxAutoResumesPerTurn"]) {
					const next = value[key];`
const OLD_VALUE_FROM = `			const value = draft === null ? base : { ...base, ...draft };`
const OLD_VALUE_TO = `			const value = draft === null ? base : { ...base, ...draft }; void 0;`
const OLD_WRITE_FROM = `				setDraft((prev) => {
					const nextDraft = prev === null ? {} : { ...prev };
					if (Object.is(next, base[key])) delete nextDraft[key];
					else nextDraft[key] = next;
					return Object.keys(nextDraft).length === 0 ? null : nextDraft;
				});`
const OLD_WRITE_TO = `				setDraft({ ...value, [key]: next });`

const mutations = [
  {
    name: '缺陷3：撤掉 draftRef 守卫（外部变更无条件清草稿）',
    edits: [[
      `				if (draftRef.current !== null) {
					// 有草稿：保留内容，只提示「外部已更新，保存时只提交本地改过的字段」。
					// saving / failed 保持原样：写入失败后 Host 的 recover 也会推动 revision，
					// 不能把「没保存成功」的提示顺手抹掉。
					setPhase((prev) => (prev === "idle" ? "stale" : prev));
					return;
				}`,
      ``,
    ]],
    expect: /缺陷3|失败提示/,
  },
  {
    name: '缺陷2：放弃修改不清 texts',
    edits: [[`									setDraft(null);
									setPhase("idle");
									setTexts({});`,
      `									setDraft(null);
									setPhase("idle");`]],
    expect: '缺陷2',
  },
  {
    name: '缺陷4：清空 prompt 存空串而不是 undefined',
    edits: [[`writeDraft("prompt", raw.trim() === "" ? undefined : raw);`, `writeDraft("prompt", raw);`]],
    expect: '缺陷4',
  },
  {
    name: '缺陷1：resetKey 不占用 inFlight',
    edits: [[`				setPhase("saving");
				inFlightRef.current += 1;
				let settled;`, `				setPhase("saving");
				let settled;`]],
    expect: '缺陷1',
    note: '兜底：有 draftRef 守卫时才不可见，组合撤掉会暴露',
  },
  {
    name: '组合：撤掉 inFlight + draftRef 两个守卫（缺陷1 真正失效）',
    edits: [[`				if (inFlightRef.current > 0) return;
				if (draftRef.current !== null) {
					// 有草稿：保留内容，只提示「外部已更新，保存时只提交本地改过的字段」。
					// saving / failed 保持原样：写入失败后 Host 的 recover 也会推动 revision，
					// 不能把「没保存成功」的提示顺手抹掉。
					setPhase((prev) => (prev === "idle" ? "stale" : prev));
					return;
				}`, `				setDraft(null);
				setPhase("idle");
				setTexts({});`]],
    expect: /缺陷1|缺陷3|失败提示/,
  },
  // ── 本轮新增的修复 ────────────────────────────────────────────────
  {
    name: '新1：保存后不清 texts（数字框残留原文）',
    edits: [[`						// 清掉原始文本，数字框改为显示真正保存的值（例如被夹紧后的 500）。
						setTexts({});`, ``]],
    expect: '保存成功后数字框',
  },
  {
    name: '新2：恢复旧快照草稿 + 整份比较（保存覆盖外部更新）',
    edits: [[OLD_LOOP_FROM, OLD_LOOP_TO], [OLD_WRITE_FROM, OLD_WRITE_TO]],
    expect: '外部更新了别的字段',
  },
  {
    name: '新3：resetKey 不从草稿里删键（重置后被旧编辑盖回）',
    edits: [[`				dropTextsKey(key);
				setDraft((prev) => {
					if (prev === null || !Object.prototype.hasOwnProperty.call(prev, key)) return prev;
					const next = { ...prev };
					delete next[key];
					return Object.keys(next).length === 0 ? null : next;
				});
				setPhase("saving");`, `				dropTextsKey(key);
				setPhase("saving");`]],
    expect: '重置已编辑的数字字段',
  },
  {
    name: '新4：revision effect 无条件清 phase（失败提示被抹掉）',
    edits: [[`					setPhase((prev) => (prev === "idle" ? "stale" : prev));
					return;`, `					setPhase("stale");
					return;`]],
    expect: '保存失败后',
  },
  // 注：无草稿分支的 setPhase((prev)=>...) 在「保存失败」时走不到（失败必保留草稿），
  // 是等效变换，不列为变异。草稿被放弃时由 discard 自己把 phase 置回 idle。
  {
    name: '新6：非法文本写入草稿为 undefined',
    edits: [[`					if (!Number.isFinite(n)) {
						// 输入了非法文本（如 "abc"）：草稿保持不动，既不当成「清空」也不写 NaN。
						// 保存按钮会因 textInvalid 禁用；失焦时文本归一化回真实值。
						return;
					}`, `					if (!Number.isFinite(n)) {
						set(key, undefined);
						return;
					}`]],
    expect: '非法文本',
  },
  {
    name: '新7：保存按钮不检查 textInvalid',
    edits: [[`								disabled: !writable || !dirty || phase === "saving" || anyTextInvalid,`, `								disabled: !writable || !dirty || phase === "saving",`]],
    expect: '非法文本',
  },
  {
    name: '新8：prompt 没有恢复默认入口（旧页面）',
    edits: [[`						...(state.user && "prompt" in state.user`, `						...(false && state.user && "prompt" in state.user`]],
    expect: 'prompt',
  },
]

const results = []
try {
  for (const m of mutations) {
    let mutated = original
    let applicable = true
    for (const [from, to] of m.edits) {
      if (!mutated.includes(from)) { applicable = false; break }
      mutated = mutated.replace(from, to)
    }
    if (!applicable) {
      results.push(['SKIP', m.name + ' — 找不到要替换的源码'])
      continue
    }
    fs.writeFileSync(clientPath, mutated)
    let out = ''
    try {
      out = execFileSync(process.execPath, ['test/client.test.mjs'], { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    } catch (e) {
      out = String(e.stdout ?? '') + String(e.stderr ?? '')
    }
    const failedNames = out.split('\n').filter((l) => l.startsWith('FAIL')).map((l) => l.slice(6))
    const matched = typeof m.expect === 'string' ? (n) => n.includes(m.expect) : (n) => m.expect.test(n)
    const caught = failedNames.some(matched)
    const tag = caught ? 'CAUGHT' : m.note ? 'SUBSUMED' : 'MISSED'
    results.push([tag, m.name + ' → ' + (failedNames.length ? failedNames.join(' / ') : '没有用例失败')])
  }
} finally {
  fs.writeFileSync(clientPath, original)
}

for (const [st, line] of results) console.log(st.padEnd(8) + line)
const missed = results.filter((r) => r[0] === 'MISSED')
const subsumed = results.filter((r) => r[0] === 'SUBSUMED')
const caught = results.filter((r) => r[0] === 'CAUGHT')
const skipped = results.filter((r) => r[0] === 'SKIP')
console.log('')
console.log(`守住 ${caught.length} 处，冗余兜底 ${subsumed.length} 处，漏测 ${missed.length} 处，跳过 ${skipped.length} 处`)
if (missed.length || skipped.length) {
  console.log('这些修复撤掉后没有任何用例失败，等于没测：')
  for (const [, line] of missed.concat(skipped)) console.log('  - ' + line)
  process.exit(1)
}
console.log('没有漏测')
