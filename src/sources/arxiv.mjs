/** arXiv：cs.AI / cs.CL / cs.MA 最新提交 —— 方法论源头。 */
import { fetchText } from '../lib/http.mjs'

export const id = 'arxiv'
export const label = 'arXiv 论文'

const API = 'https://export.arxiv.org/api/query'
const PAGE_SIZE = 200
/** arXiv 官方建议请求间隔 3 秒，翻页时必须遵守。 */
const PAGE_DELAY_MS = 3000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const pad = (n) => String(n).padStart(2, '0')
const arxivStamp = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`

export async function fetchItems(cfg) {
  const cats = cfg.categories ?? ['cs.AI']
  const catQuery = cats.map((c) => `cat:${c}`).join(' OR ')
  // 实测教训：`all:"agent"` 会命中多机器人/无人机语境（如 UAV 编队、网格避障），
  // 因此改为在摘要中要求「Agent/LLM 语境」的短语锚点。
  const topicQuery = cfg.abstract_anchors
    .map((a) => `abs:"${a}"`)
    .join(' OR ')
  const search = `(${catQuery}) AND (${topicQuery})`

  // 用提交时间区间限定窗口，而不是"取最新 N 条"。
  // 实测教训：旧方式取 60 条只覆盖 5.5 小时，而匹配条件下的论文约 115–260 条/天，
  // 每天采集一次会漏掉约 77%。改成日期区间后覆盖完整窗口。
  const windowDays = cfg.since_days ?? 2
  const now = new Date()
  const from = new Date(now.getTime() - windowDays * 86_400_000)
  const range = `submittedDate:[${arxivStamp(from)} TO ${arxivStamp(now)}]`
  const fullQuery = `${search} AND ${range}`

  const maxTotal = cfg.max_results ?? 500
  const entries = []
  let serverTotal = null
  for (let start = 0; start < maxTotal; start += PAGE_SIZE) {
    const url = `${API}?search_query=${encodeURIComponent(fullQuery)}`
      + `&sortBy=submittedDate&sortOrder=descending&start=${start}&max_results=${PAGE_SIZE}`
    const xml = await fetchText(url, { accept: 'application/atom+xml' })
    if (serverTotal === null) {
      serverTotal = Number(/<opensearch:totalResults[^>]*>(\d+)</.exec(xml)?.[1] ?? NaN)
    }
    const page = xml.split('<entry>').slice(1)
    entries.push(...page)
    // 不满一页说明已取完；否则按官方建议间隔后再翻页
    if (page.length < PAGE_SIZE || entries.length >= (Number.isFinite(serverTotal) ? serverTotal : Infinity)) break
    await sleep(PAGE_DELAY_MS)
  }
  if (entries.length === 0) {
    throw new Error(`arXiv 未返回任何条目（窗口 ${windowDays} 天，服务端报告总数 ${serverTotal ?? '未知'}）`)
  }

  return entries.map((entry) => {
    const absUrl = text(entry, 'id')
    const categories = [...entry.matchAll(/<category[^>]*term="([^"]+)"/g)].map((m) => m[1])
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/g)].map((m) => text1(m[1]))
    const published = text(entry, 'published')
    const comment = text(entry, 'arxiv:comment')
    return {
      source: id,
      sourceId: `arxiv:${absUrl.split('/abs/')[1] ?? absUrl}`,
      title: text(entry, 'title'),
      url: absUrl.replace('http://', 'https://'),
      summary: text(entry, 'summary'),
      published_at: published,
      extra: {
        categories,
        authors: authors.slice(0, 6),
        primary: primaryCategory(entry),
        // 投稿备注里常带录用信息（如 "Accepted at COLM 2026"）。
        // 这是 arXiv 上稀缺的"重要性证据"，必须在采集层就取到，否则分析环节只能靠联网补抓。
        comment,
        accepted: ACCEPT_PATTERN.test(comment),
      },
      heat: {
        // 跨分类提交通常意味着方法被多个社区关注
        category_count: categories.length,
        author_count: authors.length,
        accepted: ACCEPT_PATTERN.test(comment),
      },
    }
  }).filter((it) => it.title && it.url)
}

/** 录用/见刊信号。 */
const ACCEPT_PATTERN = /\b(accept(ed)?|to appear|to be published|published in|proceedings of|conference on|journal)\b/i

function text(xml, tag) {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(xml)
  return m ? text1(m[1]) : ''
}

/** `<arxiv:primary_category term="cs.AI" .../>` 是自闭合标签，不能用 text() 取。 */
function primaryCategory(entry) {
  const m = /<arxiv:primary_category[^>]*term="([^"]+)"/.exec(entry)
  return m ? m[1] : ''
}

function text1(s) {
  return String(s)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}
