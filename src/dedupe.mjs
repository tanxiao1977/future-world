/** 去重与事件簇合并：同一件事被多家报道 → 一个簇，簇大小即热度信号。 */

/** 标题 bigram 集合（中英通用）。 */
function bigrams(text) {
  const norm = String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const grams = new Set()
  for (const part of norm.split(/\s+/).filter(Boolean)) {
    if (part.length <= 2) {
      grams.add(part)
      continue
    }
    for (let i = 0; i < part.length - 1; i += 1) grams.add(part.slice(i, i + 2))
  }
  return grams
}

/** Dice 系数：2|A∩B| / (|A|+|B|)。 */
export function diceSimilarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const g of small) if (large.has(g)) inter += 1
  return (2 * inter) / (a.size + b.size)
}

/**
 * 合并为事件簇。
 * 规则：① URL 归一化后相同 → 直接合并；② 标题 Dice 相似度 >= 阈值 → 合并。
 * @param {object[]} items 已规范化条目
 * @param {{titleSimilarity?: number}} [opts]
 */
export function cluster(items, opts = {}) {
  const threshold = opts.titleSimilarity ?? 0.85
  const groups = []

  for (const item of items) {
    const grams = bigrams(item.title)
    let target = groups.find((g) => g.urlIndex.has(item.url))
    if (!target) {
      target = groups.find((g) => diceSimilarity(grams, g.grams) >= threshold)
    }
    if (target) {
      target.members.push(item)
      target.urlIndex.add(item.url)
      // 标题取更长的一条（信息量更大），gram 集合同步更新
      if (item.title.length > target.title.length) {
        target.title = item.title
        target.grams = bigrams(item.title)
      }
      for (const g of grams) target.grams.add(g)
    } else {
      groups.push({
        members: [item],
        urlIndex: new Set([item.url]),
        grams,
        title: item.title,
      })
    }
  }

  return groups.map((g) => mergeGroup(g.members))
}

function mergeGroup(members) {
  const sources = [...new Set(members.map((m) => m.source))]
  const primary = pickPrimary(members)

  const heatBySource = {}
  for (const m of members) {
    const cur = heatBySource[m.source] ?? {}
    for (const [k, v] of Object.entries(m.heat_by_source[m.source] ?? {})) {
      cur[k] = Math.max(Number(cur[k]) || 0, Number(v) || 0)
    }
    heatBySource[m.source] = cur
  }

  const longestSummary = members
    .map((m) => m.summary)
    .sort((a, b) => b.length - a.length)[0] ?? ''

  const published = members
    .map((m) => m.published_at)
    .filter(Boolean)
    .sort()[0] ?? null

  return {
    ...primary,
    // 代表条目沿用主条目的 id/url/title，但补全多源信息
    sources,
    source_ids: [...new Set(members.flatMap((m) => m.source_ids))],
    url: primary.url,
    title: members.map((m) => m.title).sort((a, b) => b.length - a.length)[0],
    summary: longestSummary,
    published_at: published,
    cluster_size: members.length,
    heat_by_source: heatBySource,
    topics: [...new Set(members.flatMap((m) => m.topics))],
    topic_ids: [...new Set(members.flatMap((m) => m.topic_ids))],
    matched_keywords: [...new Set(members.flatMap((m) => m.matched_keywords))],
    anchor_hits: [...new Set(members.flatMap((m) => m.anchor_hits ?? []))],
    topic_weight_sum: Math.max(...members.map((m) => m.topic_weight_sum ?? 0)),
    members: members.map((m) => ({ source: m.source, url: m.url, title: m.title })),
  }
}

/** 选主条目：优先非 HN 讨论页，其次摘要更长者。 */
function pickPrimary(members) {
  const score = (m) => (/(^|\.)news\.ycombinator\.com$/.test(safeHost(m.url)) ? 0 : 1) * 100 + m.summary.length
  return [...members].sort((a, b) => score(b) - score(a))[0]
}

function safeHost(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}
