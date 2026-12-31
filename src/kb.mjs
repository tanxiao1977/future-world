#!/usr/bin/env node
/**
 * 知识库：纯文本卡片 + BM25 检索（零第三方依赖）。
 *
 * 用法：
 *   node src/kb.mjs --reindex              重建 kb/index.json
 *   node src/kb.mjs --search "上下文压缩"   检索
 *   node src/kb.mjs --stats                查看规模
 *
 * 卡片格式（kb/notes/*.md）：
 *   ---
 *   title: ReAct 循环
 *   tags: [planning, framework]
 *   confidence: low | medium | high
 *   sources: [gh-xxxx, arxiv:2609.12345]
 *   updated: 2026-09-29
 *   ---
 *   # 标题
 *   正文……
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { parseYaml } from './lib/yaml.mjs'
import { ROOT } from './lib/config.mjs'

const K1 = 1.2
const B = 0.75

/** 分词：拉丁词 + 数字串；中文取单字与二元组（中文 BM25 的常用近似）。 */
export function tokenize(text) {
  const lower = String(text ?? '').toLowerCase()
  const out = []
  for (const m of lower.matchAll(/[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*/g)) out.push(m[0])
  for (const m of lower.matchAll(/\d+/g)) out.push(m[0])
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const s = m[0]
    if (s.length === 1) out.push(s)
    else for (let i = 0; i < s.length - 1; i += 1) out.push(s.slice(i, i + 2))
  }
  return out
}

export function parseNote(file) {
  const raw = readFileSync(file, 'utf8')
  let front = {}
  let body = raw
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  if (m) {
    try {
      front = parseYaml(m[1]) ?? {}
    } catch {
      front = {}
    }
    body = raw.slice(m[0].length)
  }
  const heading = /^#\s+(.+)$/m.exec(body)
  const title = front.title ?? heading?.[1]?.trim() ?? path.basename(file, '.md')
  return {
    id: path.basename(file, '.md'),
    path: path.relative(ROOT, file),
    title,
    tags: front.tags ?? [],
    confidence: front.confidence ?? 'unknown',
    sources: front.sources ?? [],
    updated: front.updated ?? null,
    body,
    text: `${title}\n${body}`,
  }
}

export function loadNotes(notesDir) {
  if (!existsSync(notesDir)) return []
  return readdirSync(notesDir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => parseNote(path.join(notesDir, f)))
}

export function buildIndex(notesDir) {
  const notes = loadNotes(notesDir)
  const docs = []
  const df = {}
  let totalLen = 0

  for (const note of notes) {
    const tokens = tokenize(note.text)
    const tf = {}
    for (const t of tokens) tf[t] = (tf[t] ?? 0) + 1
    for (const term of Object.keys(tf)) df[term] = (df[term] ?? 0) + 1
    totalLen += tokens.length
    docs.push({
      id: note.id,
      path: note.path,
      title: note.title,
      tags: note.tags,
      confidence: note.confidence,
      updated: note.updated,
      length: tokens.length,
      tf,
      // 存一份摘要片段，检索结果可直接展示
      excerpt: note.body.replace(/\s+/g, ' ').trim().slice(0, 200),
    })
  }

  return {
    generated_at: new Date().toISOString(),
    doc_count: docs.length,
    avg_length: docs.length ? totalLen / docs.length : 0,
    df,
    docs,
  }
}

export function bm25Search(index, query, k = 5) {
  const terms = [...new Set(tokenize(query))]
  if (terms.length === 0 || index.docs.length === 0) return []

  const N = index.docs.length
  const avgdl = index.avg_length || 1

  const scored = index.docs.map((doc) => {
    let score = 0
    for (const term of terms) {
      const tf = doc.tf[term] ?? 0
      if (tf === 0) continue
      const df = index.df[term] ?? 0
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * doc.length) / avgdl)))
    }
    return { ...doc, score: Number(score.toFixed(4)) }
  })

  return scored
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
}

/** 供其他模块调用：按查询返回知识卡片。索引缺失时自动构建。 */
export function searchKb(kbDir, query, k = 5) {
  const indexFile = path.join(kbDir, 'index.json')
  let index
  if (existsSync(indexFile)) {
    index = JSON.parse(readFileSync(indexFile, 'utf8'))
  } else {
    index = buildIndex(path.join(kbDir, 'notes'))
  }
  return bm25Search(index, query, k)
}

function main() {
  const args = process.argv.slice(2)
  const kbDir = path.join(ROOT, 'kb')
  const notesDir = path.join(kbDir, 'notes')

  if (args.includes('--reindex')) {
    const index = buildIndex(notesDir)
    writeFileSync(path.join(kbDir, 'index.json'), JSON.stringify(index, null, 2), 'utf8')
    console.log(`知识库索引已重建：${index.doc_count} 张卡片 → kb/index.json`)
    return
  }

  if (args.includes('--search')) {
    const query = args[args.indexOf('--search') + 1]
    if (!query) {
      console.error('用法：node src/kb.mjs --search "查询词"')
      process.exit(1)
    }
    const indexFile = path.join(kbDir, 'index.json')
    const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : buildIndex(notesDir)
    const hits = bm25Search(index, query, 8)
    if (hits.length === 0) {
      console.log(`知识库中未找到与「${query}」相关的卡片（共 ${index.doc_count} 张）。`)
      return
    }
    for (const h of hits) {
      console.log(`\n[${h.score.toFixed(3)}] ${h.title}  (${h.path}, confidence=${h.confidence})`)
      console.log(`   ${h.excerpt}`)
    }
    return
  }

  if (args.includes('--stats')) {
    const index = buildIndex(notesDir)
    console.log(`卡片数：${index.doc_count}`)
    console.log(`平均长度：${index.avg_length.toFixed(1)} tokens`)
    console.log(`词表规模：${Object.keys(index.df).length} terms`)
    return
  }

  console.log(readFileSync(new URL(import.meta.url).pathname, 'utf8').split('*/')[0].replace(/^#!.*\n/, ''))
}

if (import.meta.url === `file://${process.argv[1]}`) main()
