#!/usr/bin/env node
/**
 * M4 自学习：周更调参 + L3 自监督命中率 + L2 显式反馈采集。
 *
 * 用法：
 *   node src/learn.mjs              运行一次学习周期（数据不足的能力自动跳过）
 *   node src/learn.mjs --status     只看数据充足性，不做任何计算
 *   node src/learn.mjs --dry-run    算出结论但不写任何文件
 *   node src/learn.mjs --selftest   用合成数据自检逻辑（不等真实数据积累）
 *
 * 设计原则（与 docs/方案-v1.0.md 第 9 节一致）：
 *   1. 只改配置和记忆，绝不自动改代码。
 *   2. 单周变化有上下限，留死区，避免噪声驱动的抖动。
 *   3. 每次调整写审计日志（旧值 → 新值 + 依据），可回滚。
 *   4. 数据不足时**明确说明还差多少**并跳过，不出具任何"看起来像结论"的东西。
 */
import { readdirSync, existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { loadConfig, ROOT } from './lib/config.mjs'
import { normalizeUrl } from './normalize.mjs'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const dayMs = 86_400_000
const shiftDay = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * dayMs).toISOString().slice(0, 10)

// ────────────────────────────────────────────────────────────
// 数据加载
// ────────────────────────────────────────────────────────────

/** 列出目录下的 `YYYY-MM-DD.json` 文件所代表的日期（用于 data/digest/）。 */
export function listDays(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => DAY_RE.test(f.replace(/\.json$/, '')) && f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, '')).sort()
}

/**
 * 列出目录下的 `YYYY-MM-DD/` 子目录（用于 data/raw/）。
 * 注意二者结构不同：digest 是"每天一个文件"，raw 是"每天一个目录"。
 * 曾把 listDays 用在 raw 上，结果恒为空数组，导致命中率回看全部落空。
 */
export function listRawDays(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && DAY_RE.test(e.name))
    .map((e) => e.name).sort()
}

/**
 * 载入每日 digest。
 *
 * 会**跳过空 digest** 并单独报告：实测一次被中断的采集留下过 2295 字节、0 条条目的
 * 残缺文件，若当成"正常的一天"读进去，会静默把当天算成"什么都没报道"，
 * 让命中率的分母凭空少一天而无人察觉。
 */
export function loadDigests(digestDir) {
  const out = new Map()
  const skipped = []
  for (const day of listDays(digestDir)) {
    try {
      const digest = JSON.parse(readFileSync(path.join(digestDir, `${day}.json`), 'utf8'))
      const n = (digest.items ?? []).length
      const collected = digest.stats?.collected ?? null
      if (n === 0) {
        skipped.push({ day, reason: collected === 0 ? '候选池为 0（全部源失败？）' : '条目数为 0（疑似写入中断）' })
        continue
      }
      out.set(day, digest)
    } catch (err) {
      skipped.push({ day, reason: `JSON 解析失败：${err.message}` })
    }
  }
  return { digests: out, skipped }
}

/**
 * 建立"日期 → 归一化 URL → {source, heat}"索引，供命中率回看使用。
 * 数据来源是 data/raw/<date>/<source>.json —— 它保存的是**全量抓取结果**，
 * 因此即使某条目后来没再进过 top15，也能查到它的热度变化。
 */
export function buildHeatIndex(rawDir, days) {
  const index = new Map()
  // 索引覆盖 raw/ 下所有有数据的日期，而不是只覆盖调用方给的那几天：
  // "采集过但没出 digest" 的日子同样能提供回看数据（自检发现）。
  const allDays = [...new Set([...days, ...listRawDays(rawDir)])].sort()
  for (const day of allDays) {
    const dir = path.join(rawDir, day)
    if (!existsSync(dir)) continue
    const byUrl = new Map()
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      let payload
      try {
        payload = JSON.parse(readFileSync(path.join(dir, file), 'utf8'))
      } catch {
        continue
      }
      for (const item of payload.items ?? []) {
        if (!item.url) continue
        const key = normalizeUrl(item.url)
        const prev = byUrl.get(key)
        // 同一 URL 可能被多个源抓到，保留第一条（并记录所有的源，用于跨源收录判断）
        if (prev) prev.sources.add(item.source)
        else byUrl.set(key, { source: item.source, sources: new Set([item.source]), heat: item.heat ?? {} })
      }
    }
    index.set(day, byUrl)
  }
  return index
}

// ────────────────────────────────────────────────────────────
// L3 自监督命中率
// ────────────────────────────────────────────────────────────

/** 各源"热度"的可比指标。没有指标的源只能靠跨源收录信号。 */
function heatMetric(source, heat) {
  if (!heat) return null
  if (source === 'github') return Number.isFinite(heat.stars) ? heat.stars : null
  if (source === 'hn') return Number.isFinite(heat.points) ? heat.points : null
  // 掘金同为互动数（接入 API 后成为第四个可被 L3 评估的源）
  if (source === 'juejin') {
    if (Number.isFinite(heat.engagement)) return heat.engagement
    return (heat.digg ?? 0) + (heat.comments ?? 0)
  }
  // dev.to 用互动数：接入 API 后它成为第三个可被 L3 评估的源
  if (source === 'devto') {
    if (Number.isFinite(heat.engagement)) return heat.engagement
    const sum = (heat.reactions ?? 0) + (heat.comments ?? 0)
    return sum
  }
  return null
}

/**
 * 计算每个被报道条目的命中情况。
 *
 * 三种状态：
 *   hit     观察窗口内热度增长达阈值
 *   miss    观察窗口已走完且未达阈值
 *   pending 窗口尚未走完 —— **不计入命中率**（否则会冤枉刚发布的条目）
 */
export function computeHits(digests, heatIndex, { windowDays, thresholds, latestDay }) {
  const results = []

  for (const [day, digest] of digests) {
    for (const item of digest.items ?? []) {
      const key = normalizeUrl(item.url)
      const baselineSource = (item.sources ?? [])[0]
      const baselineHeat = item.heat_by_source?.[baselineSource] ?? {}
      const baseline = heatMetric(baselineSource, baselineHeat)

      const series = []
      let hit = false
      let crossSource = null

      for (let k = 1; k <= windowDays; k += 1) {
        const probeDay = shiftDay(day, k)
        if (probeDay > latestDay) break
        const bucket = heatIndex.get(probeDay)
        if (!bucket) continue
        const later = bucket.get(key)
        if (!later) continue

        // 跨源收录：被别的源也抓到，说明这件事本身在扩散
        if (crossSource === null && [...later.sources].some((s) => s !== baselineSource)) {
          crossSource = probeDay
          hit = true
        }

        if (baseline !== null) {
          const now = heatMetric(later.source, later.heat) ?? heatMetric(baselineSource, later.heat)
          if (now !== null) {
            series.push({ day: probeDay, value: now })
            const threshold = thresholds[baselineSource] ?? 0.2
            if (baseline > 0 && (now - baseline) / baseline >= threshold) hit = true
          }
        }
      }

      const windowClosed = shiftDay(day, windowDays) <= latestDay
      // 可评估 = 拿得到热度序列，或被其他源收录过。
      // 之前这个变量算了却没用上，导致**拿不到任何数据的条目也被记为 miss**：
      // 实测 65 条"已评估"里 53 条属于这种情况，把命中率从真实的 33% 稀释成 6%，
      // 并让除 github 外的所有源都被错误降权。
      const measurable = (baseline !== null && series.length > 0) || crossSource !== null

      results.push({
        day,
        rank: item.rank,
        title: item.title,
        url: item.url,
        source: baselineSource,
        baseline,
        series,
        growth: measurable && baseline > 0 ? (series.at(-1).value - baseline) / baseline : null,
        crossSource,
        measurable,
        status: hit ? 'hit'
          : !windowClosed ? 'pending'
            : !measurable ? 'unmeasurable'   // 窗口关了但仍无数据：无从判断，不得记为 miss
              : 'miss',
      })
    }
  }
  return results
}

export function summarizeBySource(hits, { minItemsPerSource }) {
  const bySource = new Map()
  let unmeasurable = 0
  for (const h of hits) {
    // 只统计"能判断"的条目：pending（窗口未关）与 unmeasurable（无数据）都不进分母
    if (h.status === 'pending') continue
    if (h.status === 'unmeasurable') { unmeasurable += 1; continue }
    const row = bySource.get(h.source) ?? { source: h.source, hits: 0, miss: 0, growths: [], crossSource: 0 }
    if (h.status === 'hit') row.hits += 1
    else row.miss += 1
    if (h.growth !== null) row.growths.push(h.growth)
    if (h.crossSource) row.crossSource += 1
    bySource.set(h.source, row)
  }

  const rows = [...bySource.values()].map((r) => {
    const evaluated = r.hits + r.miss
    return {
      source: r.source,
      evaluated,
      hits: r.hits,
      miss: r.miss,
      hitRate: evaluated > 0 ? r.hits / evaluated : null,
      avgGrowth: r.growths.length > 0 ? r.growths.reduce((a, b) => a + b, 0) / r.growths.length : null,
      crossSource: r.crossSource,
      sufficient: evaluated >= minItemsPerSource,
    }
  }).sort((a, b) => b.evaluated - a.evaluated)

  const totalEval = rows.reduce((a, r) => a + r.evaluated, 0)
  const totalHits = rows.reduce((a, r) => a + r.hits, 0)
  return { rows, totalEval, totalHits, unmeasurable, baselineRate: totalEval > 0 ? totalHits / totalEval : null }
}

// ────────────────────────────────────────────────────────────
// L2 显式反馈
// ────────────────────────────────────────────────────────────

/** 解析报告顶部的 `score: N /5    note: ...` */
export function parseFeedback(reportsDir) {
  if (!existsSync(reportsDir)) return []
  const out = []
  for (const file of readdirSync(reportsDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()) {
    const text = readFileSync(path.join(reportsDir, file), 'utf8')
    const m = /^score:\s*(\d(?:\.\d)?)\s*\/\s*5\s*(.*)$/m.exec(text)
    if (!m) continue
    const score = Number(m[1])
    // 拒绝越界值（如 `score: 7 /5`）：宁可当作没填，也不要把坏数据带进统计
    if (!Number.isFinite(score) || score < 1 || score > 5) continue
    const tail = m[2] ?? ''
    const note = /note:\s*(.*)$/.exec(tail)?.[1]?.trim() ?? ''
    out.push({ date: file.replace('.md', ''), score, note: note === '' || /^_+$/.test(note) ? '' : note })
  }
  return out
}

// ────────────────────────────────────────────────────────────
// 调参
// ────────────────────────────────────────────────────────────

/**
 * 依据命中率调整源权重。
 * 只调整"评估条目数足够"的源，且单周变化幅度、上下限都受配置约束。
 */
export function adjustWeights(summary, currentWeights, adj) {
  const changes = []
  // 基线为 0（全都没命中）时不做任何调整：那是整个雷达的问题，不是某个源的相对表现，
  // 而且 `0 <= 0` 会让降权分支无条件成立（自检发现）。
  if (!summary.baselineRate) return changes

  const evaluable = summary.rows.filter((r) => r.sufficient && r.hitRate !== null)
  // 只有一个源可比较时没有相对信号，调权没有依据
  if (evaluable.length < 2) return changes

  const upper = summary.baselineRate * adj.upper_ratio
  const lower = summary.baselineRate * adj.lower_ratio

  for (const row of evaluable) {
    const from = Number(currentWeights[row.source] ?? 1)
    if (!Number.isFinite(from)) continue

    let to = from
    if (row.hitRate >= upper) to = from * (1 + adj.max_step)
    else if (row.hitRate <= lower) to = from * (1 - adj.max_step)

    to = Math.min(adj.max, Math.max(adj.min, Number(to.toFixed(2))))
    if (to !== from) {
      changes.push({
        source: row.source,
        from,
        to,
        reason: `命中率 ${(row.hitRate * 100).toFixed(0)}% vs 基线 ${(summary.baselineRate * 100).toFixed(0)}%`
          + `（${row.hits}/${row.evaluated}），单周幅度上限 ±${(adj.max_step * 100).toFixed(0)}%`,
      })
    }
  }
  return changes
}

/**
 * 最近一次**生效的**权重调整日期，记在 state/weights.json 的 `_last_adjusted` 里。
 *
 * 早期实现是从 changelog.md 里正则找最后一个 `## 日期`。那样有个问题：
 * 调整被回滚时（`cp weights.json.bak weights.json`），changelog 里的记录仍在，
 * 节奏判断会误以为"刚调过"，把下一次合法调整推迟 7 天。
 * 记在 weights.json 里则随回滚一起复原，语义正确。
 */
export function lastAdjustDate(weightsPath) {
  const w = readJsonSafe(weightsPath)
  return typeof w?._last_adjusted === 'string' ? w._last_adjusted : null
}

function readJsonSafe(file) {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / dayMs)
}

/** 从高分条目里发现候选新词；只产出提案，不自动改配置。 */
export function proposeKeywords(hits, topicsCfg, { minCount = 3 } = {}) {
  const existing = new Set(
    (topicsCfg.clusters ?? []).flatMap((c) => (c.keywords ?? []).map((k) => k.toLowerCase())),
  )
  const stop = new Set(['the', 'a', 'an', 'and', 'or', 'for', 'with', 'from', 'that', 'this', 'are', 'was',
    'how', 'why', 'what', 'when', 'into', 'over', 'using', 'based', 'via', 'new', 'your', 'you', 'its',
    'can', 'not', 'but', 'all', 'more', 'most', 'than', 'then', 'they', 'their', 'them', '我们的', '一个'])

  const counts = new Map()
  for (const h of hits) {
    if (h.status !== 'hit') continue
    for (const raw of String(h.title).toLowerCase().split(/[^a-z0-9\u4e00-\u9fff-]+/)) {
      const term = raw.trim()
      if (term.length < 4 || stop.has(term) || existing.has(term) || /^\d+$/.test(term)) continue
      counts.set(term, (counts.get(term) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= minCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([term, count]) => ({ term, count }))
}

/** 统计主题簇关键词在窗口内的命中次数，连续零命中即为淘汰候选。 */
export function keywordUsage(digests, topicsCfg) {
  const used = new Map()
  for (const digest of digests.values()) {
    for (const item of digest.items ?? []) {
      for (const kw of item.matched_keywords ?? []) used.set(kw, (used.get(kw) ?? 0) + 1)
    }
  }
  const unused = []
  for (const cluster of topicsCfg.clusters ?? []) {
    for (const kw of cluster.keywords ?? []) {
      if (!used.has(kw)) unused.push({ cluster: cluster.name, keyword: kw })
    }
  }
  return { used, unused }
}

// ────────────────────────────────────────────────────────────
// 报告渲染
// ────────────────────────────────────────────────────────────

function sufficiencyLine(ok, current, needed, unit) {
  return `${ok ? '✅ 已启用' : '⏳ 数据不足'} | ${current} ${unit} | ≥${needed} ${unit}`
}

export function renderLearningReport({ today, digests, hitSummary, feedback, weightChanges, proposals, unused, cfg, lastAdjust = null, cadenceOk = true, sinceAdjust = Infinity, skippedDigests = [] }) {
  const L = cfg.profile.learning
  const days = digests.size
  const ratedDays = feedback.length
  const canWeight = days >= L.min_days_for_weight_adjust
    && hitSummary.totalEval >= L.min_items_for_weight_adjust && cadenceOk
  const canTrend = days >= L.min_days_for_trend

  const out = []
  out.push(`# 雷达自学习报告 · ${today}`)
  out.push('')
  out.push(`> 采集天数 ${days} 天（${[...digests.keys()].join(' / ') || '无'}）· 本次运行不修改任何代码`)
  if (skippedDigests.length > 0) {
    out.push('>')
    out.push(`> ⚠ 跳过 ${skippedDigests.length} 个异常 digest：${skippedDigests.map((s) => `\`${s.day}\`（${s.reason}）`).join('、')}。`
      + '这通常说明那天的采集被中断过，重跑一次即可补齐。')
  }
  out.push('')

  out.push('## 一、数据充足性')
  out.push('')
  out.push('| 能力 | 状态 | 当前 | 门槛 |')
  out.push('|---|---|---|---|')
  out.push(`| L3 命中率计算 | ${sufficiencyLine(days >= L.min_days_for_hitrate, days, L.min_days_for_hitrate, '天')} |`)
  out.push(`| 权重自动调整 | ${sufficiencyLine(canWeight, days, L.min_days_for_weight_adjust, '天')} |`)
  out.push(`| 趋势与月报 | ${sufficiencyLine(canTrend, days, L.min_days_for_trend, '天')} |`)
  out.push(`| L2 报告评分 | ${sufficiencyLine(ratedDays >= L.min_rated_days_for_report, ratedDays, L.min_rated_days_for_report, '篇')} |`)
  out.push('')
  if (!canWeight) {
    if (!cadenceOk) {
      out.push(`> ⏳ **本周不调权**（节奏控制）：上次生效调整 ${lastAdjust}，距今 ${sinceAdjust} 天，`
        + `满 ${L.min_days_between_adjust} 天才移动权重。命中率仍照常计算。`)
    } else {
      out.push(`> ⏳ **权重尚未开始自动调整**：需要 ≥${L.min_days_for_weight_adjust} 天采集数据且`
        + ` ≥${L.min_items_for_weight_adjust} 条可评估条目，当前 ${days} 天 / ${hitSummary.totalEval} 条。`)
      const gap = Math.max(0, L.min_days_for_weight_adjust - days)
      out.push(gap > 0 ? `> 按每天 1 次采集计，约 ${gap} 天后自动启用。` : '> 已满足天数，等待足够条目被评估。')
    }
    out.push('')
  }

  out.push('## 二、L3 命中率（自监督）')
  out.push('')
  if (hitSummary.totalEval === 0) {
    out.push('尚未产生可评估条目——需要至少两天的原始数据（`data/raw/<日期>/`）才能回看热度变化。')
  } else {
    out.push(`判定口径：条目在报告后 ${L.hit_window_days} 天内热度增长达阈值即记命中`
      + `（GitHub ${(L.hit_growth_threshold.github * 100).toFixed(0)}% / HN ${(L.hit_growth_threshold.hn * 100).toFixed(0)}%），`
      + `或被其他源再次收录。**观察窗口未走完的条目记为"观察中"，不计入命中率。**`)
    out.push('')
    out.push(`整体命中率 **${(hitSummary.baselineRate * 100).toFixed(0)}%**（${hitSummary.totalHits}/${hitSummary.totalEval}，仅计入**能判断**的条目）`)
    if (hitSummary.unmeasurable > 0) {
      out.push('')
      out.push(`> 另有 **${hitSummary.unmeasurable} 条窗口已关闭但拿不到任何热度数据**，`
        + `它们**不计入命中率**——没有数据不等于失败。`)
      out.push(`> 这也是各源命中率差异的主要来源：只有 GitHub / HN / dev.to / 掘金 有热度指标，`
        + `其余源的条目大多落在这一类里，因而**不会**被这次调权波及。`)
    }
    out.push('')
    out.push('| 源 | 已评估 | 命中 | 未命中 | 命中率 | 平均热度增长 | 跨源收录 | 样本是否足够 |')
    out.push('|---|---|---|---|---|---|---|---|')
    for (const r of hitSummary.rows) {
      out.push(`| ${r.source} | ${r.evaluated} | ${r.hits} | ${r.miss} | `
        + `${r.hitRate === null ? '-' : (r.hitRate * 100).toFixed(0) + '%'} | `
        + `${r.avgGrowth === null ? '-' : (r.avgGrowth * 100).toFixed(1) + '%'} | ${r.crossSource} | `
        + `${r.sufficient ? '✓' : `✗（<${L.min_items_per_source}）`} |`)
    }
    const pending = 0
    out.push('')
    out.push(`> 只有 GitHub / HN 有可比的热度指标，其他源只能靠"跨源收录"信号，`
      + `因此它们的样本积累更慢。样本不足的源不参与调权。`)
  }
  out.push('')

  out.push('## 三、L2 报告评分')
  out.push('')
  if (ratedDays === 0) {
    out.push(`尚未收到任何评分。评分方式是**直接在报告里填**第 6 行的空位：`)
    out.push('')
    out.push('```')
    out.push('score: 4 /5    note: 必看第 2 条比其他源更早一天提到')
    out.push('```')
    out.push('')
    out.push('填完后下次运行本脚本即可采集到。')
  } else {
    const avg = feedback.reduce((a, f) => a + f.score, 0) / feedback.length
    out.push(`已评分 ${ratedDays} 篇，平均 ${avg.toFixed(2)} / 5`)
    out.push('')
    out.push('| 日期 | 评分 | 备注 |')
    out.push('|---|---|---|')
    for (const f of feedback) out.push(`| ${f.date} | ${f.score} | ${f.note || '—'} |`)
  }
  out.push('')

  out.push('## 四、源权重调整')
  out.push('')
  if (weightChanges.length === 0) {
    out.push(canWeight
      ? '本次无需调整（各源命中率都在基线死区内）。'
      : '数据不足，本次未调整。')
  } else {
    out.push('| 源 | 旧权重 | 新权重 | 依据 |')
    out.push('|---|---|---|---|')
    for (const c of weightChanges) out.push(`| ${c.source} | ${c.from} | ${c.to} | ${c.reason} |`)
  }
  out.push('')

  out.push('## 五、候选新词（仅提案，需人工确认）')
  out.push('')
  if (proposals.length === 0) {
    out.push('暂无候选。候选来自"命中条目"标题中的高频新词，需累积足够命中样本后才会出现。')
  } else {
    out.push('这些词反复出现在**被验证有效**的条目里，但不在 `config/topics.yml` 中。确认后可加入对应主题簇：')
    out.push('')
    out.push('| 候选词 | 出现次数 |')
    out.push('|---|---|')
    for (const p of proposals) out.push(`| \`${p.term}\` | ${p.count} |`)
  }
  out.push('')

  out.push('## 六、零命中关键词（淘汰候选）')
  out.push('')
  if (unused.length === 0) {
    out.push('所有关键词在窗口内都至少命中过一次。')
  } else {
    out.push(`窗口内**一次都没命中**的关键词共 ${unused.length} 个。注意：窗口 ${digests.size} 天，`
      + `样本还小，不足以据此删除；连续多周零命中才应考虑淘汰。`)
    out.push('')
    for (const u of unused.slice(0, 20)) out.push(`- \`${u.keyword}\`（${u.cluster}）`)
    if (unused.length > 20) out.push(`- …另有 ${unused.length - 20} 个`)
  }
  out.push('')

  out.push('---')
  out.push('')
  out.push('数据不足的能力会自动跳过，无需人工干预；积累够天数后本报告会自动开始出具结论。')
  out.push('')
  return out.join('\n')
}

// ────────────────────────────────────────────────────────────
// 主流程
// ────────────────────────────────────────────────────────────

function todayStr() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

async function run({ dryRun }) {
  const cfg = loadConfig()
  const L = cfg.profile.learning
  const today = todayStr()

  const { digests, skipped: skippedDigests } = loadDigests(cfg.paths.digest)
  const days = [...digests.keys()]
  const latestDay = days.at(-1) ?? today

  // 索引覆盖 raw/ 下**所有**有数据的日期：只按 digest 日期建索引会让
  // "采集过但没出 digest" 的日子从回看窗口里消失（自检发现）。
  const heatDays = [...new Set([...listRawDays(cfg.paths.raw), ...days])].sort()
  const heatIndex = buildHeatIndex(cfg.paths.raw, heatDays)
  const hits = computeHits(digests, heatIndex, {
    windowDays: L.hit_window_days,
    thresholds: L.hit_growth_threshold,
    latestDay,
  })
  const hitSummary = summarizeBySource(hits, { minItemsPerSource: L.min_items_per_source })

  const feedback = parseFeedback(cfg.paths.reports)
  // 节奏控制：命中率每天都能算，但权重只在距上次调整满 N 天时移动
  const weightsPath = path.join(ROOT, 'state/weights.json')
  const lastAdjust = lastAdjustDate(weightsPath)
  const sinceAdjust = lastAdjust ? daysBetween(lastAdjust, today) : Infinity
  const cadenceOk = sinceAdjust >= (L.min_days_between_adjust ?? 7)

  const canWeight = days.length >= L.min_days_for_weight_adjust
    && hitSummary.totalEval >= L.min_items_for_weight_adjust
    && cadenceOk
  const weightChanges = canWeight ? adjustWeights(hitSummary, cfg.weights, L.weight_adjust) : []

  const proposals = proposeKeywords(hits, cfg.topics)
  const { unused } = keywordUsage(digests, cfg.topics)

  console.log(`AI Agent 雷达 · 自学习周期 ${today}`)
  console.log('─'.repeat(56))
  console.log(`采集天数 ${days.length} 天 | 已报道条目 ${hits.length} 条 | 可评估 ${hitSummary.totalEval} 条`)
  if (skippedDigests.length > 0) {
    console.log(`⚠ 跳过 ${skippedDigests.length} 个异常 digest：${skippedDigests.map((s) => `${s.day}（${s.reason}）`).join('、')}`)
    console.log('   这通常意味着那天的采集被中断过，重跑一次即可补齐。')
  }
  console.log(`L3 命中率：${hitSummary.baselineRate === null ? '尚不可计算' : `${(hitSummary.baselineRate * 100).toFixed(0)}%`}`
    + ` | 观察中（窗口未走完）：${hits.filter((h) => h.status === 'pending').length} 条`)
  console.log(`L2 已评分报告：${feedback.length} 篇`)
  const weightWhy = canWeight
    ? `${weightChanges.length} 项`
    : days.length < L.min_days_for_weight_adjust ? `跳过（需 ≥${L.min_days_for_weight_adjust} 天，当前 ${days.length} 天）`
      : hitSummary.totalEval < L.min_items_for_weight_adjust ? `跳过（需 ≥${L.min_items_for_weight_adjust} 条可评估，当前 ${hitSummary.totalEval} 条）`
        : `跳过（节奏控制：距上次调整 ${sinceAdjust} 天，需满 ${L.min_days_between_adjust} 天）`
  console.log(`权重调整：${weightWhy}`)
  console.log(`候选新词：${proposals.length} 个 | 零命中关键词：${unused.length} 个`)

  const markdown = renderLearningReport({
    today, digests, hitSummary, feedback, weightChanges, proposals, unused, cfg,
    lastAdjust, cadenceOk, sinceAdjust, skippedDigests,
  })

  if (dryRun) {
    console.log('')
    console.log('（--dry-run：以下内容不会写入任何文件）')
    console.log('')
    console.log(markdown)
    return
  }

  // 1) L2 反馈落库：整体重建而非合并。
  // parseFeedback 每次都会读完 reports/ 下所有报告，所以重建是完整且幂等的；
  // 合并会让"报告被删/改名"后 feedback.jsonl 留下悬空记录，让反馈与事实脱钩。
  const fbFile = path.join(ROOT, 'state/feedback.jsonl')
  const body = feedback.slice().sort((a, b) => a.date.localeCompare(b.date)).map((e) => JSON.stringify(e)).join('\n')
  writeFileSync(fbFile, body === '' ? '' : `${body}\n`, 'utf8')

  // 2) 权重调整：先备份再写，并记审计日志
  if (weightChanges.length > 0) {
    const wFile = path.join(ROOT, 'state/weights.json')
    copyFileSync(wFile, `${wFile}.${today}.bak`)
    const prev = readJsonSafe(wFile) ?? {}
    const next = { ...prev }
    for (const c of weightChanges) next[c.source] = c.to
    next._last_adjusted = today
    writeFileSync(wFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8')

    const log = path.join(ROOT, 'state/changelog.md')
    const lines = [
      '',
      `## ${today}`,
      '',
      `数据基础：${days.length} 天采集 / ${hitSummary.totalEval} 条可评估 / 整体命中率 ${(hitSummary.baselineRate * 100).toFixed(0)}%`,
      '',
    ]
    for (const c of weightChanges) lines.push(`- \`${c.source}\` 权重 ${c.from} → ${c.to}：${c.reason}`)
    lines.push('', `回滚：\`cp state/weights.json.${today}.bak state/weights.json\``, '')
    writeFileSync(log, readFileSync(log, 'utf8') + lines.join('\n'), 'utf8')
  }

  // 3) 学习报告
  const outDir = path.join(cfg.paths.reports, '_learn')
  mkdirSync(outDir, { recursive: true })
  const outFile = path.join(outDir, `${today}.md`)
  writeFileSync(outFile, markdown, 'utf8')

  console.log('')
  console.log(`学习报告：${path.relative(ROOT, outFile)}`)
  if (weightChanges.length > 0) {
    console.log(`权重已更新 ${weightChanges.length} 项，审计日志：state/changelog.md（备份 state/weights.json.${today}.bak）`)
  }
}

// ────────────────────────────────────────────────────────────
// 自检：用合成数据验证逻辑，不必等真实数据积累
// ────────────────────────────────────────────────────────────

function selftest() {
  const tmp = path.join(ROOT, '.selftest-learn')
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(path.join(tmp, 'digest'), { recursive: true })
  mkdirSync(path.join(tmp, 'raw'), { recursive: true })

  const days = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05']
  // gh_hot: 每天都涨 50%（应命中）；gh_cold: 完全不动（应未命中）
  const gh = (day, starsHot, starsCold) => ({
    source: 'github', fetched_at: day, count: 2,
    items: [
      { source: 'github', sourceId: 'github:a/hot', title: 'hot', url: 'https://github.com/a/hot', heat: { stars: starsHot } },
      { source: 'github', sourceId: 'github:a/cold', title: 'cold', url: 'https://github.com/a/cold', heat: { stars: starsCold } },
    ],
  })
  const stars = [100, 150, 225, 337, 505]
  for (const [i, day] of days.entries()) {
    mkdirSync(path.join(tmp, 'raw', day), { recursive: true })
    writeFileSync(path.join(tmp, 'raw', day, 'github.json'), JSON.stringify(gh(day, stars[i], 50)))
  }
  // 第 3 天（观察窗口内）HN 也抓到了 hot，用于验证"跨源收录"。
  // 注意必须落在 windowDays 之内——放到窗口外代码会正确地忽略它。
  writeFileSync(path.join(tmp, 'raw', '2026-01-03', 'hn.json'), JSON.stringify({
    source: 'hn', count: 1,
    items: [{ source: 'hn', sourceId: 'hn:1', title: 'hot on hn', url: 'https://github.com/a/hot', heat: { points: 200 } }],
  }))

  const mkItem = (rank, url, title, stars) => ({
    rank, title, url, sources: ['github'], heat_by_source: { github: { stars } },
    score: 0.7, matched_keywords: ['agent'], is_new: true,
  })
  writeFileSync(path.join(tmp, 'digest', '2026-01-01.json'), JSON.stringify({
    date: '2026-01-01',
    items: [mkItem(1, 'https://github.com/a/hot', 'hot', 100), mkItem(2, 'https://github.com/a/cold', 'cold', 50)],
  }))
  writeFileSync(path.join(tmp, 'digest', '2026-01-05.json'), JSON.stringify({
    date: '2026-01-05', items: [mkItem(1, 'https://github.com/a/new', 'new', 10)],
  }))

  const { digests: loaded, skipped: skipped0 } = loadDigests(path.join(tmp, 'digest'))
  // 刻意只传 digest 日期：验证索引自身会补齐 raw/ 下的其余日期
  const index = buildHeatIndex(path.join(tmp, 'raw'), listDays(path.join(tmp, 'digest')))
  const hits = computeHits(loaded, index, { windowDays: 3, thresholds: { github: 0.15 }, latestDay: '2026-01-05' })

  const checks = []
  const hot = hits.find((h) => h.title === 'hot')
  const cold = hits.find((h) => h.title === 'cold')
  const fresh = hits.find((h) => h.title === 'new')
  checks.push(['热度增长的条目判为 hit', hot?.status === 'hit', hot?.status])
  checks.push(['热度不动的条目判为 miss', cold?.status === 'miss', cold?.status])
  checks.push(['窗口未走完的条目判为 pending（不冤枉新条目）', fresh?.status === 'pending', fresh?.status])
  checks.push(['跨源收录被识别', hot?.crossSource === '2026-01-03', String(hot?.crossSource)])
  checks.push(['热度序列按天记录', hot?.series.length === 3, `series=${hot?.series.length}`])
  checks.push(['增长率计算正确（100→337 应为 237%）', Math.abs((growthOf(hot) - 2.37)) < 0.001, String(growthOf(hot))])

  const summary = summarizeBySource(hits, { minItemsPerSource: 1 })
  checks.push(['命中率统计排除 pending', summary.totalEval === 2, `evaluated=${summary.totalEval}`])

  // 关键回归：窗口已关闭但**拿不到热度数据**的条目，必须记为 unmeasurable 而不是 miss。
  // 这个 bug 曾让 65 条里 53 条无数据条目被计为未命中，把命中率从 33% 稀释成 6%，
  // 并导致除 github 外的所有源被错误降权。
  const ghost = {
    day: '2026-01-01', rank: 1, title: 'no-data item', url: 'https://example.com/ghost',
    source: 'somesource', baseline: null, series: [], growth: null, crossSource: null,
    measurable: false, status: 'unmeasurable',
  }
  const gs = summarizeBySource([...hits, ghost], { minItemsPerSource: 1 })
  checks.push(['无数据条目不计入命中率分母', gs.totalEval === 2, `evaluated=${gs.totalEval}`])
  checks.push(['无数据条目被单独计数', gs.unmeasurable === 1, `unmeasurable=${gs.unmeasurable}`])
  checks.push(['整体命中率 = 1/2', Math.abs(summary.baselineRate - 0.5) < 1e-9, String(summary.baselineRate)])

  const adjCfg = { max_step: 0.15, min: 0.4, max: 2, upper_ratio: 1.2, lower_ratio: 0.8 }
  const changes = adjustWeights(summary, { github: 1.0 }, adjCfg)
  const zeroBaseline = adjustWeights(
    { rows: [{ source: 'a', evaluated: 5, hits: 0, miss: 5, hitRate: 0, sufficient: true },
             { source: 'b', evaluated: 5, hits: 0, miss: 5, hitRate: 0, sufficient: true }],
      totalEval: 10, totalHits: 0, baselineRate: 0 },
    { a: 1.0, b: 1.0 }, adjCfg,
  )
  checks.push(['全员命中率为 0 → 不调权（是雷达整体问题，非单源表现）', zeroBaseline.length === 0, JSON.stringify(zeroBaseline)])
  checks.push(['只有一个源可比较 → 不调权（没有相对信号）', changes.length === 0, JSON.stringify(changes)])

  const two = [
    { source: 'a', evaluated: 10, hits: 9, miss: 1, hitRate: 0.9, sufficient: true },
    { source: 'b', evaluated: 10, hits: 1, miss: 9, hitRate: 0.1, sufficient: true },
  ]
  const s2 = { rows: two, totalEval: 20, totalHits: 10, baselineRate: 0.5 }
  const c2 = adjustWeights(s2, { a: 1.0, b: 1.0 }, { max_step: 0.15, min: 0.4, max: 2, upper_ratio: 1.2, lower_ratio: 0.8 })
  checks.push(['高命中率源上调 15%', c2.find((c) => c.source === 'a')?.to === 1.15, JSON.stringify(c2.find((c) => c.source === 'a'))])
  checks.push(['低命中率源下调 15%', c2.find((c) => c.source === 'b')?.to === 0.85, JSON.stringify(c2.find((c) => c.source === 'b'))])
  const clamped = adjustWeights(
    { rows: [
        { source: 'a', evaluated: 10, hits: 10, miss: 0, hitRate: 1.0, sufficient: true },
        { source: 'b', evaluated: 10, hits: 2, miss: 8, hitRate: 0.2, sufficient: true }],
      totalEval: 20, totalHits: 12, baselineRate: 0.6 },
    { a: 0.42, b: 1.0 }, { max_step: 0.15, min: 0.4, max: 2, upper_ratio: 1.2, lower_ratio: 0.8 },
  )
  checks.push(['单周涨幅受 ±15% 限制（0.42×1.15=0.483→0.48）', clamped.find((c) => c.source === 'a')?.to === 0.48,
    JSON.stringify(clamped.find((c) => c.source === 'a'))])
  const floored = adjustWeights(
    { rows: [
        { source: 'a', evaluated: 10, hits: 10, miss: 0, hitRate: 1.0, sufficient: true },
        { source: 'b', evaluated: 10, hits: 0, miss: 10, hitRate: 0.0, sufficient: true }],
      totalEval: 20, totalHits: 10, baselineRate: 0.5 },
    { a: 1.0, b: 0.41 }, { max_step: 0.15, min: 0.4, max: 2, upper_ratio: 1.2, lower_ratio: 0.8 },
  )
  checks.push(['权重下限生效（0.41×0.85=0.349→0.40）', floored.find((c) => c.source === 'b')?.to === 0.40,
    JSON.stringify(floored.find((c) => c.source === 'b'))])
  const skipped = adjustWeights(
    { rows: [
        { source: 'a', evaluated: 10, hits: 9, miss: 1, hitRate: 0.9, sufficient: true },
        { source: 'b', evaluated: 1, hits: 1, miss: 0, hitRate: 1.0, sufficient: false }],
      totalEval: 11, totalHits: 10, baselineRate: 0.909 },
    { a: 1.0, b: 1.0 }, { max_step: 0.15, min: 0.4, max: 2, upper_ratio: 1.2, lower_ratio: 0.8 },
  )
  checks.push(['样本不足的源不参与调权', skipped.length === 0, JSON.stringify(skipped)])

  // L2 解析
  mkdirSync(path.join(tmp, 'reports'), { recursive: true })
  writeFileSync(path.join(tmp, 'reports', '2026-01-02.md'), '# t\n\nscore: 4 /5    note: 必看第 2 条更有价值\n\n## x\n')
  writeFileSync(path.join(tmp, 'reports', '2026-01-03.md'), '# t\n\nscore: __ /5    note: __________\n\n## x\n')
  const fb = parseFeedback(path.join(tmp, 'reports'))
  // 残缺 digest（0 条目）必须被跳过并报告，而不是当成"正常的一天"
  writeFileSync(path.join(tmp, 'digest', '2026-01-04.json'), JSON.stringify({ date: '2026-01-04', items: [], stats: { collected: 0 } }))
  const corrupt = loadDigests(path.join(tmp, 'digest'))
  checks.push(['正常的 digest 全部载入', corrupt.digests.size === 2, `size=${corrupt.digests.size}`])
  checks.push(['0 条目的残缺 digest 被跳过并报告', corrupt.skipped.length === 1 && corrupt.skipped[0].day === '2026-01-04',
    JSON.stringify(corrupt.skipped)])
  checks.push(['无异常时 skipped 为空', skipped0.length === 0, JSON.stringify(skipped0)])

  writeFileSync(path.join(tmp, 'reports', '2026-01-04.md'), '# t\n\nscore: 7 /5 note: 越界\n')
  writeFileSync(path.join(tmp, 'reports', '2026-01-05.md'), '# t\n\nscore: 3.5 /5 note: 小数\n')
  const fb2 = parseFeedback(path.join(tmp, 'reports'))
  checks.push(['越界分数被拒绝（7/5 不算数）', !fb2.some((f) => f.score > 5), JSON.stringify(fb2.map((f) => f.score))])
  checks.push(['小数分数被接受', fb2.some((f) => f.score === 3.5), JSON.stringify(fb2.map((f) => f.score))])
  checks.push(['L2 只采集已填写的评分', fb.length === 1 && fb[0].score === 4, JSON.stringify(fb)])
  checks.push(['L2 备注被正确解析', fb[0]?.note === '必看第 2 条更有价值', fb[0]?.note])

  rmSync(tmp, { recursive: true, force: true })

  console.log('M4 自检（合成数据，不需要真实积累）')
  console.log('─'.repeat(56))
  let failed = 0
  for (const [name, ok, detail] of checks) {
    if (!ok) failed += 1
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `  → 实际：${detail}`}`)
  }
  console.log('─'.repeat(56))
  console.log(failed === 0 ? `全部 ${checks.length} 项通过` : `${failed}/${checks.length} 项失败`)
  process.exit(failed === 0 ? 0 : 1)
}

function growthOf(hit) {
  if (!hit || hit.series.length === 0 || !hit.baseline) return null
  return Number(((hit.series.at(-1).value - hit.baseline) / hit.baseline).toFixed(4))
}

// ────────────────────────────────────────────────────────────

// 只有作为主程序运行时才执行 CLI。
// 否则 `import { loadDigests } from './learn.mjs'` 会顺带跑完整个学习周期——
// 模块被导入不该有副作用（后续月报、测试都要 import 它）。
const args = process.argv.slice(2)
const isMain = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`

if (!isMain) {
  // 被 import：只暴露函数，什么都不做
} else if (args.includes('--selftest')) {
  selftest()
} else if (args.includes('--status')) {
  const cfg = loadConfig()
  const { digests, skipped } = loadDigests(cfg.paths.digest)
  const L = cfg.profile.learning
  const feedback = parseFeedback(cfg.paths.reports)
  console.log('M4 数据充足性')
  console.log('─'.repeat(56))
  const rawDays = listRawDays(cfg.paths.raw)
  console.log(`采集天数：digest ${digests.size} 天 / raw ${rawDays.length} 天  ${[...digests.keys()].join(' / ') || '（无）'}`)
  if (skipped.length > 0) console.log(`⚠ 跳过异常 digest：${skipped.map((s) => `${s.day}（${s.reason}）`).join('、')}`)
  console.log(`已评分报告：${feedback.length} 篇`)
  console.log('')
  const rows = [
    ['L3 命中率', digests.size >= L.min_days_for_hitrate, digests.size, L.min_days_for_hitrate, '天'],
    ['权重自动调整', digests.size >= L.min_days_for_weight_adjust, digests.size, L.min_days_for_weight_adjust, '天'],
    ['趋势与月报', digests.size >= L.min_days_for_trend, digests.size, L.min_days_for_trend, '天'],
    ['L2 报告评分', feedback.length >= L.min_rated_days_for_report, feedback.length, L.min_rated_days_for_report, '篇'],
  ]
  for (const [name, ok, cur, need, unit] of rows) {
    const gap = ok ? '' : `　还差 ${Math.max(0, need - cur)} ${unit}`
    console.log(`${ok ? '✅' : '⏳'} ${name}：${cur}/${need} ${unit}${gap}`)
  }
} else {
  run({ dryRun: args.includes('--dry-run') }).catch((err) => {
    console.error(`自学习运行失败：${err.stack ?? err.message}`)
    process.exit(1)
  })
}
