#!/usr/bin/env node
/**
 * 报告死链校验：抽出 Markdown 中的 URL 并逐个探测。
 *
 * 用法：
 *   node src/check-urls.mjs reports/2026-09-28.md
 *   node src/check-urls.mjs reports/2026-09-28.md --quiet
 *
 * 退出码：0 = 没有 dead 链接；1 = 存在 dead 链接（应据此删除对应条目）。
 * blocked / inconclusive 不计为失败——本机链路抖动明显，且部分站点拒绝脚本访问。
 */
import { readFileSync, existsSync } from 'node:fs'
import { probeUrl } from './lib/http.mjs'

const args = process.argv.slice(2)
const file = args.find((a) => !a.startsWith('--'))
const quiet = args.includes('--quiet')

if (!file) {
  console.error('用法：node src/check-urls.mjs <报告文件.md>')
  process.exit(2)
}
if (!existsSync(file)) {
  console.error(`文件不存在：${file}`)
  process.exit(2)
}

const text = readFileSync(file, 'utf8')
const urls = new Set()
for (const m of text.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) urls.add(m[1])
// 这条正则没有捕获组，必须用 m[0]。曾误写成 m[1]：会往集合里塞 undefined，
// 且非 Markdown 形式的裸 URL 会被静默丢掉，并产生一条无法解释的 inconclusive。
for (const m of text.matchAll(/(?<![("])\bhttps?:\/\/[^\s)>,]+/g)) urls.add(m[0])

const list = [...urls]
if (list.length === 0) {
  console.error('未在文件中找到任何 URL——报告不符合"每条动态必须带原文链接"的要求。')
  process.exit(2)
}

const byKind = { ok: [], blocked: [], inconclusive: [], dead: [] }
// 顺序探测：并发会放大本机链路抖动，导致把可达链接误判为失败
for (const url of list) {
  const r = await probeUrl(url)
  byKind[r.kind].push({ url, status: r.status, error: r.error })
  if (!quiet) {
    const mark = { ok: '✓', blocked: '⚠', inconclusive: '?', dead: '✗' }[r.kind]
    console.log(`${mark} ${String(r.status || '-').padStart(4)} [${r.kind}] ${url}`)
  }
}

console.log('')
console.log(`共 ${list.length} 个 URL：ok ${byKind.ok.length} / blocked ${byKind.blocked.length}`
  + ` / inconclusive ${byKind.inconclusive.length} / dead ${byKind.dead.length}`)

for (const d of byKind.dead) console.log(`✗ 死链（必须删除对应条目）：${d.url} — HTTP ${d.status}`)
for (const b of byKind.blocked) console.log(`⚠ 站点拒绝脚本访问（链接有效，保留）：${b.url} — HTTP ${b.status}`)
for (const i of byKind.inconclusive) console.log(`? 无法判定（链路抖动，保留）：${i.url} — ${i.error}`)

if (byKind.dead.length > 0) {
  console.error('\n校验失败：报告中存在死链。')
  process.exit(1)
}
console.log('\n校验通过：无死链。')
