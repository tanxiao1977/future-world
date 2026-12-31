/**
 * 规则打分。
 * score = w.source·源权重 + w.freshness·新鲜度 + w.keyword·关键词命中
 *       + w.heat·热度信号 + 事件簇加成
 *
 * 热度按源各自归一：GitHub 看 star 增速、HN 看 points、
 * dev.to 看互动数、arXiv 看跨分类与录用背书。
 * 这样比较的是"在各自平台里有多热"，而不是跨平台绝对值。
 */

const clamp01 = (x) => Math.min(1, Math.max(0, x))

/** 各源热度归一到 0..1（阈值是按实测分布定的经验值）。 */
function heatOf(source, heat) {
  const h = heat ?? {}
  switch (source) {
    case 'github':
      // 7 天窗口下 1400★ ≈ 8.3★/h、1 天 600★ ≈ 25★/h，故以 10★/h 为满分基准
      return clamp01((h.stars_per_hour ?? 0) / 10)
    case 'hn':
      return clamp01((h.points ?? 0) / 300)
    case 'devto':
      // 基准 30：实测该 tag 下 engagement(❤+💬) 分布极度长尾——
      // 100 条样本里 71 条为 0、中位数 0、p90 仅 2、最高 94。
      // 取 30 意味着"互动 30 已是该平台的爆款"。
      return clamp01((h.engagement ?? ((h.reactions ?? 0) + (h.comments ?? 0))) / 30)
    case 'juejin':
      // 基准 15：实测该分类下 digg+comment 中位数 0、p90 仅 2、最高 12。
      // 多数新文章互动为 0，差异主要体现在少数爆款上。
      return clamp01((h.engagement ?? ((h.digg ?? 0) + (h.comments ?? 0))) / 15)
    case 'arxiv':
      // 论文没有外部热度信号，可用的代理指标只有两个：跨分类提交、以及录用备注。
      // 基线刻意压低（全新预印本本身不构成"值得看"的证据），但
      // "Accepted at COLM 2026" 这类备注是真实的第三方背书，应显著加分。
      return clamp01(0.15 + 0.15 * Math.max(0, (h.category_count ?? 1) - 1) + (h.accepted ? 0.35 : 0))
    default:
      return 0.3
  }
}

function freshnessOf(publishedAt, now, windowHours) {
  if (!publishedAt) return 0.5
  const t = Date.parse(publishedAt)
  if (!Number.isFinite(t)) return 0.5
  const ageHours = (now - t) / 3_600_000
  return clamp01(1 - ageHours / windowHours)
}

/** 取该条目各来源中最宽松的窗口（论文投稿周期长，不该按新闻的时效标准惩罚）。 */
function freshnessWindow(item, fallback, bySource) {
  const windows = (item.sources ?? []).map((s) => bySource?.[s] ?? fallback)
  return Math.max(...windows, fallback)
}

/**
 * @param {object[]} items 事件簇
 * @param {{profile: object, weights?: Record<string, number>, now?: number}} opts
 */
export function scoreItems(items, { profile, weights = {}, now = Date.now() }) {
  const w = profile.weights ?? { source: 0.35, freshness: 0.2, keyword: 0.25, heat: 0.2 }
  const windowHours = profile.freshness_window_hours ?? 48
  const windowBySource = profile.freshness_window_hours_by_source ?? {}
  const bonus = profile.cluster_bonus ?? { step: 0.05, cap: 0.15 }

  const maxSourceWeight = Math.max(1e-9, ...items.map((it) => sourceWeight(it, weights)))
  // 关键词分绝对化（不用批内最大归一）：否则一整批都偏弱时，弱条目也会被拉到满分，
  // 使 min_score 失去筛选作用。full_scale 表示"命中这些主题簇权重和即为满分"。
  const keywordScale = profile.keyword_full_scale ?? 2.5

  return items.map((item) => {
    const sw = sourceWeight(item, weights) / maxSourceWeight
    const fresh = freshnessOf(
      item.published_at,
      now,
      freshnessWindow(item, windowHours, windowBySource),
    )
    const keyword = clamp01((item.topic_weight_sum ?? 0) / keywordScale)
    const heat = Math.max(0, ...item.sources.map((s) => heatOf(s, item.heat_by_source?.[s])))

    const clusterBonus = Math.min(bonus.cap, bonus.step * Math.max(0, (item.cluster_size ?? 1) - 1))

    const score = clamp01(
      w.source * sw + w.freshness * fresh + w.keyword * keyword + w.heat * heat + clusterBonus,
    )

    return {
      ...item,
      score: Number(score.toFixed(4)),
      score_detail: {
        source: Number(sw.toFixed(3)),
        freshness: Number(fresh.toFixed(3)),
        keyword: Number(keyword.toFixed(3)),
        heat: Number(heat.toFixed(3)),
        cluster_bonus: Number(clusterBonus.toFixed(3)),
      },
    }
  })
}

function sourceWeight(item, weights) {
  const list = item.sources ?? [item.source]
  return Math.max(...list.map((s) => Number(weights[s] ?? 1) || 0))
}
