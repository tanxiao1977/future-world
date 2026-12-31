/**
 * 通用 RSS/Atom 适配器（一个适配器服务多个源，源 id 取自 config）。
 *
 * 实测各源的日期格式并不统一，全部交给 Date.parse 处理：
 *   RFC822 +0800  Mon, 28 Sep 2026 16:32:19 +0800   （雷峰网）
 *   RFC822 GMT    Mon, 28 Sep 2026 08:25:47 GMT      （IT之家）
 *   自定义        2026-09-28 15:28:22  +0800          （36氪）
 *   ISO           2026-09-28T15:28:22Z
 */
import { fetchText } from '../lib/http.mjs'

/**
 * 从时间字符串里取出**标注的**时区偏移（分钟，东为正）。
 * 支持 `GMT`/`UTC`/`Z`、`+0800`、`+08:00`、`-0500`。
 */
export function statedOffsetMinutes(raw) {
  const s = String(raw ?? '').trim()
  if (/(GMT|UTC|Z)\s*$/i.test(s)) return 0
  const m = /([+-])(\d{2}):?(\d{2})\s*$/.exec(s)
  if (m) return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))
  return 0
}

/** 解析配置里的时区偏移写法（如 `+08:00`、`-0500`）为分钟。 */
export function parseZoneOffset(spec) {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(String(spec).trim())
  if (!m) throw new Error(`无法解析时区偏移：${JSON.stringify(spec)}（应形如 "+08:00"）`)
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))
}

/**
 * 修正 feed 的时区标注错误。
 *
 * 实测案例：InfoQ 中文的 pubDate 标着 `GMT`，实际是北京时间（UTC+8）。
 * 结果是所有条目时间晚 8 小时、落在"未来"，而新鲜度公式 `1 - age/窗口`
 * 遇到负 age 会被 clamp 成满分 —— 该源因此拿到系统性的不应得优势。
 *
 * 修正方式：把"标注的壁钟时间"按**正确时区**重新解释，
 *   真实时刻 = 解析结果 - (正确偏移 - 标注偏移)
 */
export function correctTimezone(raw, parsedMs, correctOffsetMin) {
  const stated = statedOffsetMinutes(raw)
  return parsedMs - (correctOffsetMin - stated) * 60_000
}

function toIso(dateStr, cfg) {
  const t = Date.parse(dateStr)
  if (!Number.isFinite(t)) return null
  if (cfg.timestamp_zone === undefined) return new Date(t).toISOString()
  return new Date(correctTimezone(dateStr, t, parseZoneOffset(cfg.timestamp_zone))).toISOString()
}

export async function fetchItems(cfg) {
  const xml = await fetchText(cfg.url, {
    accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
  })

  const isAtom = /<feed[\s>]/.test(xml.slice(0, 2000))
  const blocks = isAtom ? matchBlocks(xml, 'entry') : matchBlocks(xml, 'item')
  if (blocks.length === 0) {
    throw new Error(`feed 中没有可解析的条目（${isAtom ? 'Atom' : 'RSS'}）：${cfg.url}`)
  }

  const cutoff = Date.now() - (cfg.since_days ?? 7) * 86_400_000

  return blocks
    .map((block) => toItem(block, cfg, isAtom))
    .filter((it) => it.title && it.url)
    .filter((it) => {
      // 源给不出日期的条目一律保留，交给新鲜度打分处理
      if (!it.published_at) return true
      return Date.parse(it.published_at) >= cutoff
    })
    .slice(0, cfg.limit ?? 30)
}

function matchBlocks(xml, tag) {
  return [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1])
}

function toItem(block, cfg, isAtom) {
  const title = text(block, 'title')
  const url = isAtom ? atomLink(block) : text(block, 'link')
  // 取最长的一个候选正文字段，而不是按顺序取第一个非空。
  // 实测教训：钛媒体的 <description> 只有 34 字符（占位），正文在 <content:encoded>
  // 里（5900+ 字符）；原来的实现完全没读这个字段，导致它的"摘要"恒为空——
  // 相关性闸门因此永远拦下它，报告里也没有任何可读内容。
  // content:encoded 是 WordPress 系 feed 的标准字段，中文媒体大量使用。
  const raw = ['description', 'summary', 'content', 'content:encoded']
    .map((tag) => text(block, tag))
    .reduce((longest, cur) => (cur.length > longest.length ? cur : longest), '')
  const dateStr = isAtom
    ? (text(block, 'published') || text(block, 'updated'))
    : (text(block, 'pubDate') || text(block, 'dc:date') || text(block, 'date'))

  return {
    source: cfg.id,
    sourceId: `${cfg.id}:${url || title}`,
    title,
    url,
    summary: stripHtml(raw).slice(0, 600),
    published_at: dateStr ? toIso(dateStr, cfg) : null,
    extra: { feed: cfg.url, category: text(block, 'category') },
    heat: {},
  }
}

/** 取第一个同名标签的内容，支持 CDATA 包裹。 */
function text(block, name) {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(block)
  if (!m) return ''
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(m[1])
  return decodeEntities(cdata ? cdata[1] : m[1]).trim()
}

/** Atom 用 `<link href="..."/>` 而非文本内容。 */
function atomLink(block) {
  const alt = /<link[^>]*rel="alternate"[^>]*href="([^"]+)"/.exec(block)
  if (alt) return alt[1]
  const any = /<link[^>]*href="([^"]+)"/.exec(block)
  return any ? any[1] : ''
}

function stripHtml(html) {
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim()
}

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
}
