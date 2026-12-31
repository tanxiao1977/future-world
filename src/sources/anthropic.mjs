/**
 * Anthropic News —— 无公开 RSS，只能解析服务端渲染的列表页。
 *
 * ⚠ 这个源在 2026-10 ~ 11 期间因页面改版坏过两次，都是"静默返回 0 条"式的坏
 * （不是 HTTP 报错，是解析出空清单后主动抛错，否则会被当成"今天没新闻"）：
 *
 *   第一次：扁平锚点 <a href="/news/x"> 变成 TableView 行结构；
 *           且链接不再都在 /news/ 下（模型发布页是站根 /claude-haiku-5-5）。
 *   第二次：类名命名规则变了 —— 从
 *             TableView-module-scss-module__bxgyUW__title-link
 *           变成
 *             bxgyUW_title-link
 *           双下划线变单下划线，旧选择器 __title-link 命中 0/24。
 *
 * 结论：**不要拿 CSS Modules 的类名当锚点**。构建配置一变（模块名去留、_ 还是 __）
 * 就再次失效，而两次故障都只坏在类名上。
 *
 * 当前结构（行内语义稳定，类名不可信）：
 *
 *   <li data-listing-row="<uuid>">
 *     <div class="..._title"><a class="..._title-link" href="/news/<slug>">
 *       <span><span><h3 class="font-medium">标题</h3></span></span></a></div>
 *     <div class="..._description"><a href="..."><p>摘要</p></a></div>
 *     <div class="..._category"><a href="/news/announcements">Announcements</a></div>
 *     <div class="..._date"><time>Nov 10, 2026</time></div>
 *     <div class="..._details" aria-hidden="true">
 *       <a class="..._details-title" href="/news/<slug>"><h3>标题</h3></a>
 *     </div>
 *   </li>
 *
 * 因此解析只用两件**语义**事实：
 *   1. 行容器：data-listing-row="（data 属性，不受构建影响）
 *   2. 标题链接：行内**第一个"内部包着 <h3> 的 <a>"** —— 不看 class，
 *      双下划线、单下划线、甚至没有 class 都能命中（实测两种命名均 24/24）
 *   3. 日期：行内裸 <time>
 *
 * 解析抽成纯函数 parseListingHtml(html, {sinceDays, now}) 并导出，由
 * src/selftest.mjs 用固定夹具离线回归。夹具刻意**同时覆盖两种类名命名**，
 * 以后再变至少测试先报警，而不是等到日报缺源才发现。
 */
import { fetchText } from '../lib/http.mjs'

const ORIGIN = 'https://www.anthropic.com'
const DAY_MS = 86_400_000

/**
 * 把列表页 HTML 解析成文章列表。纯函数：不抓网、不读时钟（now 可注入）。
 * @returns {{slug:string,title:string,url:string,published_at:string}[]}
 */
export function parseListingHtml(html, { sinceDays = 14, now = Date.now() } = {}) {
  // 用 data 属性切行：比哈希类名稳定，且天然跳过容器上的
  // data-listing-rows="true"（那个后面跟的是 s，不是引号）。
  const rows = String(html ?? '').split('data-listing-row="').slice(1)
  const cutoff = now - sinceDays * DAY_MS

  const out = []
  const seen = new Set()
  for (const chunk of rows) {
    // 单行可能很长（含 aria-hidden 的 details 区），截断避免跨行误匹配
    const row = chunk.slice(0, 8000)

    const article = titleAnchor(row)
    if (!article) continue

    const published = Date.parse(strip(first(row, /<time[^>]*>([\s\S]*?)<\/time>/)))
    if (!Number.isFinite(published) || published < cutoff) continue
    if (seen.has(article.url)) continue // details 区可能重复同一链接
    seen.add(article.url)

    out.push({
      slug: article.slug,
      title: article.title,
      url: article.url,
      published_at: new Date(published).toISOString(),
    })
  }
  return out
}

/**
 * 行内第一个"包着 <h3> 且 href 能解析成文章"的锚点。
 * **完全不看 class** —— 这是本适配器不再被 CSS Modules 命名变化打断的关键。
 * 标题区与 details 区各有一个这样的锚点，取第一个即标题链接。
 */
function titleAnchor(row) {
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/g
  let m
  while ((m = re.exec(row)) !== null) {
    const h3 = /<h3[^>]*>([\s\S]*?)<\/h3>/.exec(m[2])
    if (!h3) continue // 分类链接、描述链接里没有 h3
    const article = articleUrl(/href="([^"]+)"/.exec(m[1])?.[1])
    if (!article) continue // 外链或列表页本身，继续找下一个
    const title = strip(h3[1])
    if (!title) continue
    return { ...article, title }
  }
  return null
}

export async function fetchItems(cfg) {
  const html = await fetchText(cfg.url, { accept: 'text/html' })
  const parsed = parseListingHtml(html, { sinceDays: cfg.since_days ?? 14 })

  if (parsed.length === 0) {
    throw new Error('Anthropic 列表页解析出 0 条——页面结构可能已变更，需要更新选择器')
  }

  return parsed.slice(0, cfg.limit ?? 20).map((p) => ({
    source: cfg.id,
    sourceId: cfg.id + ':' + p.slug,
    title: p.title,
    url: p.url,
    // 摘要保持为空：本源 gate 是 topic（只看标题），但 matchTopics 会把 summary
    // 算进 keyword 分——塞进描述会改变历史评分口径，属于另一件需单独评估的事。
    summary: '',
    published_at: p.published_at,
    extra: { scraped_from: cfg.url },
    heat: {},
  }))
}

/** 把 href 归一成绝对 URL。只接受站点自身的绝对路径，拒掉外链与列表页本身。 */
function articleUrl(href) {
  if (!href) return null
  let u
  try {
    u = new URL(href, ORIGIN)
  } catch {
    return null
  }
  if (u.hostname !== 'www.anthropic.com' && u.hostname !== 'anthropic.com') return null
  const path = u.pathname.replace(/\/+$/, '')
  // 空路径与 /news 列表页本身不是文章；栏目页（/news/announcements 等）不包 h3，
  // 会被 titleAnchor 自然跳过，不需要额外黑名单。
  if (!path || path === '/news') return null
  return { url: ORIGIN + path, slug: path.replace(/^\//, '').replace(/\//g, '-') }
}

function first(s, re) {
  const m = re.exec(s)
  return m ? m[1] : ''
}

function strip(s) {
  return decode(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function decode(s) {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
}
