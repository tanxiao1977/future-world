/** Hacker News（Algolia API）：英文技术社区的真实关注度。 */
import { fetchJson } from '../lib/http.mjs'

export const id = 'hn'
export const label = 'Hacker News'

const API = 'https://hn.algolia.com/api/v1/search'

export async function fetchItems(cfg) {
  const sinceSec = Math.floor((Date.now() - (cfg.since_days ?? 3) * 86_400_000) / 1000)
  const minPoints = cfg.min_points ?? 25
  const perQuery = Math.max(5, Math.ceil((cfg.limit ?? 40) / (cfg.queries ?? ['agent']).length))
  const filters = `created_at_i>${sinceSec},points>${minPoints}`

  const seen = new Map()
  const failures = []

  for (const query of cfg.queries ?? ['agent']) {
    const url = `${API}?query=${encodeURIComponent(query)}&tags=story`
      + `&numericFilters=${encodeURIComponent(filters)}&hitsPerPage=${perQuery}`
    try {
      const json = await fetchJson(url)
      for (const hit of json.hits ?? []) {
        if (!hit.objectID || seen.has(hit.objectID)) continue
        seen.set(hit.objectID, hit)
      }
    } catch (err) {
      failures.push(`${query}: ${err.message}`)
    }
  }

  if (seen.size === 0 && failures.length > 0) {
    throw new Error(`全部 HN 查询失败：${failures.join(' | ')}`)
  }

  return [...seen.values()].map((hit) => ({
    source: id,
    sourceId: `hn:${hit.objectID}`,
    title: hit.title ?? '(untitled)',
    // 无外链的 Ask/Show HN 指向讨论页本身
    url: hit.url ?? `https://news.ycombinator.com/item?id=${hit.objectID}`,
    summary: hit.story_text ? stripHtml(hit.story_text) : '',
    published_at: hit.created_at,
    extra: { hn_id: hit.objectID, num_comments: hit.num_comments ?? 0, discussion: `https://news.ycombinator.com/item?id=${hit.objectID}` },
    heat: { points: hit.points ?? 0, comments: hit.num_comments ?? 0 },
  }))
}

function stripHtml(html) {
  return String(html)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}
