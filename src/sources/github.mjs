/** GitHub 新项目：最近 N 天创建、按 star 降序 —— 工程侧最硬的早期信号。 */
import { fetchJson } from '../lib/http.mjs'

export const id = 'github'
export const label = 'GitHub 新项目'

const API = 'https://api.github.com/search/repositories'

function isoDaysAgo(days) {
  const d = new Date(Date.now() - days * 86_400_000)
  return d.toISOString().slice(0, 10)
}

export async function fetchItems(cfg) {
  const since = isoDaysAgo(cfg.since_days ?? 2)
  const queries = cfg.queries ?? [{ label: 'core', terms: ['agent'] }]
  const perQuery = Math.max(5, Math.ceil((cfg.limit ?? 40) / queries.length))

  const seen = new Map()
  const failures = []

  for (const { label, terms } of queries) {
    if (terms.length > 6) {
      throw new Error(`GitHub 查询 ${label} 有 ${terms.length} 个词，超过 API 上限 6（最多 5 个 OR）`)
    }
    const q = `(${terms.join(' OR ')}) in:name,description created:>${since}`
    const url = `${API}?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${perQuery}`
    try {
      const json = await fetchJson(url, { headers: { accept: 'application/vnd.github+json' } })
      for (const repo of json.items ?? []) {
        if (!repo.full_name || seen.has(repo.full_name)) continue
        seen.set(repo.full_name, { repo, label })
      }
      // 搜索 API 未鉴权约 10 次/分钟，多查询间主动间隔，避免自触发 429
      if (queries.length > 1) await new Promise((r) => setTimeout(r, 1200))
    } catch (err) {
      failures.push(`${label}: ${err.message}`)
    }
  }

  if (seen.size === 0 && failures.length > 0) {
    throw new Error(`全部 GitHub 查询失败：${failures.join(' | ')}`)
  }

  return [...seen.values()].map(({ repo, label }) => ({
    source: id,
    sourceId: `github:${repo.full_name}`,
    title: repo.full_name,
    url: repo.html_url,
    summary: repo.description ?? '',
    published_at: repo.created_at,
    extra: { language: repo.language, topics: repo.topics ?? [], query_label: label, owner: repo.owner?.login ?? '' },
    heat: {
      stars: repo.stargazers_count ?? 0,
      forks: repo.forks_count ?? 0,
      stars_per_hour: hoursSince(repo.created_at) > 0
        ? (repo.stargazers_count ?? 0) / hoursSince(repo.created_at)
        : 0,
    },
  }))
}

function hoursSince(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return 0
  return Math.max((Date.now() - t) / 3_600_000, 0.5)
}
