/** 规范化：把各源异构返回压成统一条目结构，并做主题关键词命中。 */
import { createHash } from 'node:crypto'

const ENTITIES = [
  [/&quot;/g, '"'], [/&#x27;|&#39;|&apos;/g, "'"], [/&lt;/g, '<'], [/&gt;/g, '>'],
  [/&nbsp;/g, ' '], [/&mdash;/g, '—'], [/&ndash;/g, '–'], [/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))],
  [/&amp;/g, '&'],
]

export function cleanText(input, maxLen = 600) {
  let s = String(input ?? '')
  s = s.replace(/<[^>]+>/g, ' ')
  for (const [re, to] of ENTITIES) s = s.replace(re, to)
  s = s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s
}

/** 归一化 URL：去 fragment、去追踪参数、去 www、去尾斜杠。用于去重与稳定 id。 */
export function normalizeUrl(raw) {
  const fallback = String(raw ?? '').trim()
  try {
    const u = new URL(fallback)
    u.hash = ''
    u.protocol = u.protocol === 'http:' ? 'https:' : u.protocol
    u.hostname = u.hostname.replace(/^www\./i, '').toLowerCase()
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|ref$|source$|fbclid$|gclid$|spm$|from$|share)/i.test(key)) u.searchParams.delete(key)
    }
    u.pathname = u.pathname.replace(/\/+$/, '')
    let out = u.toString()
    if (out.endsWith('/') && u.search === '') out = out.slice(0, -1)
    return out
  } catch {
    return fallback
  }
}

export function idFor(url) {
  return createHash('sha256').update(normalizeUrl(url)).digest('hex').slice(0, 12)
}

/**
 * 匹配前的文本规范化：在驼峰边界插入空格，再统一小写。
 *
 * 实测背景：直接在 `.toLowerCase()` 后的文本上做词边界匹配，会**漏掉全部驼峰复合词**——
 * SquidAgent / AgentEvolver / AgentCore / MemoryAgentBench / Agentforce /
 * MCPServer / LLMProxy / AgentSwarm / RAGFlow 一个都匹配不到
 * （小写后 "squidagent" 里的 "agent" 前面是字母，词边界断言失败）。
 * 这类命名在 AI 项目里极其常见，本期 excluded 中就有 8 条因此被误杀。
 */
export function normalizeForMatch(text) {
  return String(text ?? '')
    // 小写字母 → 大写：SquidAgent → Squid Agent，LiteLLM → Lite LLM
    // 注意**不含数字**：`A2A` / `GPT4` / `Web3` 这类数字后跟大写是同一个词，
    // 早先把数字也算作边界，把 A2A 拆成了 "a2 a"，反而匹配不到。
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    // 连续大写后接小写：MCPServer → MCP Server，RAGFlow → RAG Flow
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
}

/** 关键词匹配：ASCII 词要求词边界（避免 rag 命中 storage、mcp 命中无关词），中文用子串。 */
function keywordHit(haystack, keyword) {
  const kw = keyword.toLowerCase()
  if (/^[\x20-\x7e]+$/.test(kw)) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(haystack)
  }
  return haystack.includes(kw)
}

export function matchTopics(item, topicsCfg) {
  const haystack = normalizeForMatch(
    [item.title, item.summary, (item.extra?.topics ?? []).join(' '), item.extra?.primary ?? ''].join(' '),
  )

  const matched = []
  const hits = []
  for (const cluster of topicsCfg.clusters ?? []) {
    const hitKeywords = (cluster.keywords ?? []).filter((kw) => keywordHit(haystack, kw))
    if (hitKeywords.length > 0) {
      matched.push({ id: cluster.id, name: cluster.name, weight: cluster.weight ?? 1, hits: hitKeywords })
      hits.push(...hitKeywords)
    }
  }
  return { matched, hits: [...new Set(hits)] }
}

/**
 * 仅按标题做的主题匹配，返回命中的主题簇权重和。
 * 用途：厂商源的闸门。厂商 feed 里大量是客户案例/营销文案，正文（summary）常含
 * agent 字样而标题只是"某客户降本 78%"。实测不做这个区分时，这类内容会挤掉研究类条目。
 */
export function topicWeightInTitle(item, topicsCfg) {
  const haystack = normalizeForMatch(item.title)
  let weight = 0
  for (const cluster of topicsCfg.clusters ?? []) {
    if ((cluster.keywords ?? []).some((kw) => keywordHit(haystack, kw))) weight += cluster.weight ?? 1
  }
  return weight
}

export function matchExclude(item, topicsCfg) {
  // 领域类正则只看**标题**：它们在正文里的出现往往只是顺带提及——
  // 实测 VeriFine 因正文一句 "driving and robot navigation tasks" 被误杀，
  // Agent Job Boards 更极端：命中的是正文里卡雷尔·恰佩克的一句引文
  // （"One Robot can replace two and a half workmen."）。
  const titleHay = normalizeForMatch(item.title)
  const haystack = normalizeForMatch([item.title, item.summary].join(' '))
  const ex = topicsCfg.exclude ?? {}
  const hits = (ex.keywords ?? []).filter((kw) => keywordHit(haystack, kw))
  for (const pattern of ex.patterns ?? []) {
    if (testPattern(pattern, haystack)) hits.push(`/${pattern}/`)
  }
  // 条件排除：命中即排除，但若全文含 LLM 语境则豁免。
  // 用途：multi-agent 在 MARL（多机器人强化学习）与 LLM 多智能体语境下是两回事。
  // 无条件排除会误杀 "Improving LLM Collaboration via Multi-Agent Preference Learning"
  // 这类真正的 LLM 多智能体论文——它只是用到了 RL 方法。
  // 领域类正则只作用于标题（见上）；同义消歧类仍看全文
  for (const pattern of ex.patterns_title_only ?? []) {
    if (testPattern(pattern, titleHay)) hits.push(`/${pattern}/`)
  }
  const llmContext = (ex.llm_signals ?? []).some((kw) => keywordHit(haystack, kw))
  if (!llmContext) {
    for (const pattern of ex.patterns_unless_llm ?? []) {
      if (testPattern(pattern, haystack)) hits.push(`/${pattern}/（无 LLM 语境）`)
    }
  }
  return hits
}

function testPattern(pattern, haystack) {
  try {
    return new RegExp(pattern, 'i').test(haystack)
  } catch {
    return false // 非法正则跳过，不影响整轮
  }
}

/**
 * 相关性闸门：条目是否包含 Agent 语境锚点。
 * scope 决定检查哪些字段——默认只查标题（最强信号）。
 * 动机（实测）：arXiv 摘要里出现 "multi-agent"/"planning" 的机器人编队论文、
 * 或只提到 "benchmark"/"retrieval" 的通用论文，会靠泛词拿到高分挤进日报。
 */
export function matchAnchor(item, topicsCfg, scope = ['title']) {
  const parts = []
  for (const field of scope) {
    if (field === 'title') parts.push(item.title)
    else if (field === 'summary') parts.push(item.summary)
    else if (field === 'repo_topics') parts.push((item.extra?.topics ?? []).join(' '))
  }
  const haystack = normalizeForMatch(parts.join(' '))
  return (topicsCfg.anchor?.keywords ?? []).filter((kw) => keywordHit(haystack, kw))
}

/**
 * @param {object} raw 源适配器返回的条目
 * @param {object} topicsCfg 解析后的 config/topics.yml
 * @param {string} day YYYY-MM-DD
 */
export function normalize(raw, topicsCfg, day, opts = {}) {
  const anchorScope = opts.anchorScope ?? ['title']
  const url = normalizeUrl(raw.url)
  const item = {
    id: idFor(url),
    source: raw.source,
    sources: [raw.source],
    source_ids: [raw.sourceId].filter(Boolean),
    title: cleanText(raw.title, 200),
    url,
    raw_url: raw.url,
    summary: cleanText(raw.summary, 600),
    published_at: toIso(raw.published_at),
    first_seen: day,
    cluster_size: 1,
    heat_by_source: { [raw.source]: raw.heat ?? {} },
    extra: raw.extra ?? {},
  }
  const { matched, hits } = matchTopics(item, topicsCfg)
  item.topics = matched.map((m) => m.name)
  item.topic_ids = matched.map((m) => m.id)
  item.matched_keywords = hits
  item.topic_weight_sum = matched.reduce((sum, m) => sum + m.weight, 0)
  item.topic_weight_title = topicWeightInTitle(item, topicsCfg)
  item.anchor_hits = matchAnchor(item, topicsCfg, anchorScope)
  item.anchor_scope = anchorScope
  return item
}

export function toIso(value) {
  if (!value) return null
  const t = Date.parse(value)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}
