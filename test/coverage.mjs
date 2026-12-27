/**
 * 服务端离线测试覆盖率（V8 原生覆盖率，零依赖）。
 *
 * 用法：node test/coverage.mjs [--min 95] [--verbose]
 *   --min <pct>  范围覆盖率低于该阈值时以非零退出码失败（默认 95，传 0 可只看不卡）
 *   --verbose    打印未覆盖范围的源码片段
 *
 * 说明：只统计 lib/index.js（服务端）。客户端 lib/client.js 由 client.test.mjs
 * 用 new Function 加载，V8 不按文件归属，故不纳入；客户端由命名用例 + 变异测试守住。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const target = fileURLToPath(new URL('../lib/index.js', import.meta.url))
const testFile = fileURLToPath(new URL('./index.test.mjs', import.meta.url))

const args = process.argv.slice(2)
const minAt = args.indexOf('--min')
const min = minAt >= 0 ? Number(args[minAt + 1]) : 95
if (!Number.isFinite(min) || min < 0 || min > 100) {
  console.error('--min 需要 0–100 的数字')
  process.exit(2)
}
const verbose = args.includes('--verbose')

const covDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-step-pause-cov-'))
const cleanup = () => fs.rmSync(covDir, { recursive: true, force: true })

let run
try {
  run = spawnSync(process.execPath, [testFile], {
    cwd: root,
    env: { ...process.env, NODE_V8_COVERAGE: covDir },
    encoding: 'utf8',
  })
} catch (error) {
  cleanup()
  console.error('无法启动测试进程：' + error.message)
  process.exit(2)
}

if (run.status !== 0) {
  process.stdout.write(run.stdout ?? '')
  process.stderr.write(run.stderr ?? '')
  cleanup()
  console.error('服务端测试未通过，覆盖率无意义')
  process.exit(run.status ?? 1)
}

const targetLower = target.toLowerCase()
const rangeCounts = new Map()
const functionCounts = new Map()
for (const name of fs.readdirSync(covDir).filter((f) => f.endsWith('.json'))) {
  let data
  try {
    data = JSON.parse(fs.readFileSync(path.join(covDir, name), 'utf8'))
  } catch {
    continue
  }
  for (const script of data.result ?? []) {
    let file
    try {
      file = fileURLToPath(script.url)
    } catch {
      continue
    }
    if (file.toLowerCase() !== targetLower) continue
    for (const fn of script.functions ?? []) {
      const [first, ...rest] = fn.ranges ?? []
      if (!first) continue
      const fkey = first.startOffset + ':' + first.endOffset
      functionCounts.set(fkey, Math.max(functionCounts.get(fkey) ?? 0, first.count))
      for (const range of [first, ...rest]) {
        const key = range.startOffset + ':' + range.endOffset
        rangeCounts.set(key, Math.max(rangeCounts.get(key) ?? 0, range.count))
      }
    }
  }
}
cleanup()

if (rangeCounts.size === 0) {
  console.error('没有采集到 lib/index.js 的覆盖率数据（Node 版本或 NODE_V8_COVERAGE 被环境禁用？）')
  process.exit(2)
}

const source = fs.readFileSync(target, 'utf8')
const lineOf = (offset) => source.slice(0, offset).split('\n').length
const pct = (a, b) => (b === 0 ? 100 : (a / b) * 100)

const ranges = [...rangeCounts.entries()]
const coveredRanges = ranges.filter(([, count]) => count > 0).length
const functions = [...functionCounts.values()]
const coveredFunctions = functions.filter((count) => count > 0).length
const rangePct = pct(coveredRanges, ranges.length)
const functionPct = pct(coveredFunctions, functions.length)

console.log('服务端测试：' + String(run.stdout ?? '').trim().split('\n').pop())
console.log('lib/index.js 函数覆盖：' + coveredFunctions + '/' + functions.length + ' (' + functionPct.toFixed(1) + '%)')
console.log('lib/index.js 范围覆盖：' + coveredRanges + '/' + ranges.length + ' (' + rangePct.toFixed(1) + '%)')

const uncovered = ranges
  .filter(([, count]) => count === 0)
  .sort((a, b) => Number(a[0].split(':')[0]) - Number(b[0].split(':')[0]))
if (uncovered.length) {
  console.log('未覆盖范围 ' + uncovered.length + ' 段：')
  for (const [key] of uncovered) {
    const [start, end] = key.split(':').map(Number)
    const snippet = source.slice(start, Math.min(end, start + 100)).replace(/\s+/g, ' ').trim()
    console.log('  L' + lineOf(start) + '-' + lineOf(end) + '  ' + (verbose ? snippet : snippet.slice(0, 60)))
  }
}

if (rangePct < min) {
  console.error('范围覆盖率 ' + rangePct.toFixed(1) + '% 低于阈值 ' + min + '%')
  process.exit(1)
}
