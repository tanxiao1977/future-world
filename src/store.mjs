/** 落库：原始响应、条目主表、当日 digest。全部纯文本、可 diff。 */
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises'
import { existsSync, writeFileSync, renameSync } from 'node:fs'
import path from 'node:path'

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

/**
 * 原子写入：先写临时文件再 rename。
 *
 * 实测动机：一次被中断的采集留下了 2295 字节的**残缺 digest**（0 条条目），
 * 而 `writeFile` 直接覆盖原文件，中断就会把好文件也破坏掉。
 * rename 在同一文件系统内是原子的，因此"要么旧的完整版，要么新的完整版"。
 */
export function writeFileAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, file)
}

/** 原始响应落盘，便于追溯与重放。 */
export async function writeRaw(rawDir, day, sourceId, payload) {
  const dir = path.join(rawDir, day)
  await ensureDir(dir)
  const file = path.join(dir, `${sourceId}.json`)
  writeFileAtomic(file, JSON.stringify(payload, null, 2))
  return file
}

async function readLines(file) {
  if (!existsSync(file)) return []
  const text = await readFile(file, 'utf8')
  return text.split('\n').filter((l) => l.trim() !== '')
}

/**
 * 追加当日条目到主表。幂等：重新跑同一天会整体替换该天的记录，不会重复堆积。
 * @returns {Promise<number>} 该天最终记录数
 */
export async function saveItems(file, day, items) {
  await ensureDir(path.dirname(file))
  const kept = (await readLines(file)).filter((line) => {
    try {
      return JSON.parse(line).first_seen !== day
    } catch {
      return false // 丢弃无法解析的脏行
    }
  })
  const added = items.map((it) => JSON.stringify(stripInternal(it)))
  const all = [...kept, ...added]
  writeFileAtomic(file, all.length ? `${all.join('\n')}\n` : '')
  return added.length
}

/** 只保留跨天复用需要的字段，去掉 members 等簇内明细（digest 中保留）。 */
function stripInternal(item) {
  const { members, score_detail, ...rest } = item
  return rest
}

export async function writeDigest(dir, day, digest) {
  await ensureDir(dir)
  const file = path.join(dir, `${day}.json`)
  writeFileAtomic(file, JSON.stringify(digest, null, 2))
  return file
}

export async function readDigest(dir, day) {
  const file = path.join(dir, `${day}.json`)
  if (!existsSync(file)) return null
  return JSON.parse(await readFile(file, 'utf8'))
}

/** 读取最近 N 天的条目主表，用于"避免与昨天重复"和 M4 命中率回看。 */
export async function readItemsSince(file, days) {
  const now = Date.now()
  const cutoff = new Date(now - days * 86_400_000).toISOString().slice(0, 10)
  // 上界同样必要：`first_seen` 若因日期传错、时钟偏差或数据导入而落在未来，
  // 只判下界会把它当成"历史"，于是**当天的每一条都被误判为已看过**、
  // 整份报告退化成"背景项"。实测踩过一次（测试残留的 2099 日期污染了 items.jsonl）。
  const upper = new Date(now + 86_400_000).toISOString().slice(0, 10)
  const out = []
  let futureRows = 0
  for (const line of await readLines(file)) {
    try {
      const o = JSON.parse(line)
      if (!o.first_seen) continue
      if (o.first_seen > upper) { futureRows += 1; continue }
      if (o.first_seen >= cutoff) out.push(o)
    } catch {
      /* 跳过脏行 */
    }
  }
  if (futureRows > 0) {
    console.warn(`⚠ items 主表中有 ${futureRows} 条未来日期的记录已被忽略（疑似日期传错或数据污染）`)
  }
  return out
}

/**
 * ── 当日候选池 ────────────────────────────────────────────
 *
 * 动机：多个源（dev.to / 掘金 / 钛媒体 / 虎嗅）的 feed 只覆盖几小时，
 * 一天采集一次会漏掉大部分内容。解法是**一天采集多次**，
 * 但原实现里 digest 与 items 对同一天是**覆盖**而非累积，
 * 多跑几次也只有最后一次的候选会留下来。
 *
 * 池子保存的是**归一化后的条目**（聚类之前），键为归一化 URL。
 * 每次采集把新条目并入池子，再对整池聚类、打分、取 top N，
 * 因此"早上发现的、中午已不在 feed 里的"条目依然有机会进榜。
 */
export async function loadPool(dir, day) {
  const file = path.join(dir, `${day}.json`)
  if (!existsSync(file)) return { day, runs: [], items: [], excluded: [] }
  try {
    const pool = JSON.parse(await readFile(file, 'utf8'))
    return {
      day,
      runs: pool.runs ?? [],
      items: pool.items ?? [],
      excluded: pool.excluded ?? [],
    }
  } catch {
    // 池子损坏（如写入中断）时退回空池，而不是让整轮采集失败
    return { day, runs: [], items: [], excluded: [] }
  }
}

export async function savePool(dir, day, pool) {
  await ensureDir(dir)
  writeFileAtomic(path.join(dir, `${day}.json`), JSON.stringify(pool))
}

/** 合并同一条目的两次采集结果：热度取各源各指标的最大值，其余取并集。 */
export function mergeItem(oldItem, fresh) {
  const maxHeat = (a = {}, b = {}) => {
    const out = { ...a }
    for (const [src, h] of Object.entries(b)) {
      const cur = out[src] ?? {}
      const merged = { ...cur }
      for (const [k, v] of Object.entries(h ?? {})) {
        merged[k] = Math.max(Number(cur[k]) || 0, Number(v) || 0)
      }
      out[src] = merged
    }
    return out
  }
  const union = (a = [], b = []) => [...new Set([...a, ...b])]
  const earliest = (a, b) => {
    const ta = Date.parse(a); const tb = Date.parse(b)
    if (!Number.isFinite(ta)) return b
    if (!Number.isFinite(tb)) return a
    return ta <= tb ? a : b
  }
  return {
    ...fresh,
    sources: union(oldItem.sources, fresh.sources),
    source_ids: union(oldItem.source_ids, fresh.source_ids),
    heat_by_source: maxHeat(oldItem.heat_by_source, fresh.heat_by_source),
    published_at: earliest(oldItem.published_at, fresh.published_at),
    // 摘要取更长的（信息更多）
    summary: (fresh.summary?.length ?? 0) >= (oldItem.summary?.length ?? 0) ? fresh.summary : oldItem.summary,
    topics: union(oldItem.topics, fresh.topics),
    topic_ids: union(oldItem.topic_ids, fresh.topic_ids),
    matched_keywords: union(oldItem.matched_keywords, fresh.matched_keywords),
    topic_weight_sum: Math.max(oldItem.topic_weight_sum ?? 0, fresh.topic_weight_sum ?? 0),
    topic_weight_title: Math.max(oldItem.topic_weight_title ?? 0, fresh.topic_weight_title ?? 0),
    anchor_hits: union(oldItem.anchor_hits, fresh.anchor_hits),
  }
}

export async function appendFeedback(file, record) {
  await ensureDir(path.dirname(file))
  await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
}
