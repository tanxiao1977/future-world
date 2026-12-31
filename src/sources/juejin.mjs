/**
 * 掘金官方内容 API —— 替代只有 20 条 / 2.3 小时窗口的 RSS。
 *
 * 实测（**注意排序参数，这是我最初判断错误的根源**）：
 *   sort_type=200  推荐流 → 返回几个月前的文章（5月/7月/3月），标题党居多
 *   sort_type=300  最新流 → 返回当天文章，配合 cursor 翻页 100 条覆盖 44 小时
 *
 * 最初我用 200 测了一次就判定"掘金 API 内容质量差、不可用"，属参数用错。
 * RSS 20 条 / 2.3h → API 100 条 / 44h，窗口覆盖率 9% → 100%。
 *
 * 额外收益：API 带 view/digg/collect/comment 四个互动指标，
 * 使掘金成为第四个可被 L3 命中率评估的源。
 */
import { postJson } from '../lib/http.mjs'

export const id = 'juejin'
export const label = '掘金'

const API = 'https://api.juejin.cn/recommend_api/v1/article/recommend_cate_feed'
/** 掘金分类 id：人工智能 */
const CATE_AI = '6809637773935378440'
const PAGE_SIZE = 20
const PAGE_DELAY_MS = 700

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function fetchItems(cfg) {
  const pages = Math.max(1, cfg.pages ?? 5)
  const cutoff = Date.now() - (cfg.since_days ?? 3) * 86_400_000

  const byId = new Map()
  let cursor = '0'
  const failures = []

  for (let page = 0; page < pages; page += 1) {
    let json
    try {
      json = await postJson(API, {
        cate_id: cfg.cate_id ?? CATE_AI,
        cursor,
        id_type: 2,
        limit: PAGE_SIZE,
        // 300 = 按时间最新；200 是推荐流（会返回几个月前的内容）
        sort_type: cfg.sort_type ?? 300,
      }, { timeoutMs: 20_000 })
    } catch (err) {
      failures.push(`page${page + 1}: ${err.message}`)
      break
    }

    const list = json?.data ?? []
    if (list.length === 0) break
    for (const entry of list) {
      const a = entry.article_info ?? entry
      if (a?.article_id && !byId.has(a.article_id)) byId.set(a.article_id, a)
    }
    if (!json.has_more || json.cursor === cursor) break
    cursor = json.cursor
    await sleep(PAGE_DELAY_MS)
  }

  if (byId.size === 0 && failures.length > 0) {
    throw new Error(`掘金 API 全部请求失败：${failures.join(' | ')}`)
  }

  return [...byId.values()]
    .map((a) => {
      const digg = a.digg_count ?? 0
      const comment = a.comment_count ?? 0
      const collect = a.collect_count ?? 0
      return {
        source: id,
        sourceId: `juejin:${a.article_id}`,
        title: a.title,
        url: `https://juejin.cn/post/${a.article_id}`,
        summary: a.brief_content ?? '',
        published_at: a.ctime ? new Date(Number(a.ctime) * 1000).toISOString() : null,
        extra: {
          category_id: a.category_id,
          reading_time: a.read_time,
          is_original: a.is_original === 1,
        },
        heat: {
          views: a.view_count ?? 0,
          digg,
          comments: comment,
          collects: collect,
          // 与 dev.to 一致：用"点赞 + 评论"作为互动指标。
          // 实测新发布文章的互动普遍为 0（100 条样本里 60 条为 0、最高 12），
          // 这本身是 L3 要追踪的信号——现在为 0、之后涨起来的才算"命中"。
          engagement: digg + comment,
        },
      }
    })
    .filter((it) => it.title && it.url)
    .filter((it) => {
      const t = Date.parse(it.published_at)
      return !Number.isFinite(t) || t >= cutoff
    })
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))
    .slice(0, cfg.limit ?? 100)
}
