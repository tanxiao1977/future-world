#!/usr/bin/env node
/**
 * 精确率层回归自检：文本匹配规则 + 相关性闸门 + 排除规则。
 *
 * 用法：node src/selftest.mjs
 *
 * 为什么需要它：这一层已经出过四次回归——
 *   ① `/robotic/` 匹配不到 robot/robots
 *   ② `"game theor"` 匹配不到连字符形式 Game-Theoretic
 *   ③ 词边界匹配漏掉全部驼峰复合词（SquidAgent / AgentEvolver / MCPServer …）
 *   ④ 修驼峰时把"数字→大写"也当边界，反而拆坏了 A2A / GPT4 / Web3
 * 这些改动都会**同时影响召回与精确率**，且不会报错、只会静默改变筛选结果。
 * 因此每个案例都固化为断言：已知误杀必须放行，已知噪声必须拦截。
 */
import { loadConfig } from './lib/config.mjs'
import { normalizeForMatch, normalize, matchExclude } from './normalize.mjs'
import { parseListingHtml } from './sources/anthropic.mjs'

const cfg = loadConfig()
const checks = []
const check = (name, ok, detail = '') => checks.push({ name, ok, detail })

// ── 1. 文本规范化（驼峰 / 数字 / 连字符）──────────────────────
const normCases = [
  ['A2A streaming', 'a2a streaming'],
  ['GPT4 tools', 'gpt4 tools'],
  ['Web3 agents', 'web3 agents'],
  ['x402 payments', 'x402 payments'],
  ['SquidAgent', 'squid agent'],
  ['AgentEvolver', 'agent evolver'],
  ['MemoryAgentBench', 'memory agent bench'],
  ['AgentSwarm', 'agent swarm'],
  ['MCPServer', 'mcp server'],
  ['LLMProxy', 'llm proxy'],
  ['RAGFlow', 'rag flow'],
  ['LiteLLM', 'lite llm'],
  ['Game-Theoretic', 'game-theoretic'],
  ['management', 'management'], // 不应被拆
]
for (const [input, want] of normCases) {
  check(`规范化 ${input} → ${want}`, normalizeForMatch(input) === want, `实际 ${normalizeForMatch(input)}`)
}

// ── 2. 已确认的误杀案例：修复后必须放行 ──────────────────────
// 来源：2026-10-09 报告第五节列出的 10 条疑似误杀，逐条核实后确认 9 条属实。
const shouldPass = [
  { t: 'AgentEvolver: System-Wide Self-Evolution Through Task Execution', s: 'An agent can complete a task without improving how it works.', gate: 'topic' },
  { t: 'SquidAgent: Parallelize Wisely, Coordinate Efficiently', s: 'LLM-based agents solve complex multi-step tasks, but sequential execution incurs latency.', gate: 'topic' },
  { t: "Bookkeeping, Composition, or Unreachable Gold? Reading MemoryAgentBench's Conflict-Resolution Scores", s: 'MemoryAgentBench measures selective forgetting.', gate: 'topic' },
  { t: 'AgentCore Payments: Pay-Per-Inference Authorization Over x402', s: 'How AWS AgentCore implements agent-to-agent micropayments using x402.', gate: 'anchor' },
  { t: 'A2A streaming and the task lifecycle: SSE progress updates and push notifications', s: 'The Agent2Agent protocol for long tasks.', gate: 'anchor' },
  { t: '模型分层路由实战：用 LiteLLM 把便宜模型顶上高频任务', s: '小模型 API 价格战。', gate: 'anchor' },
  { t: 'Constitutional Gating for Multi-Agent LLM Negotiation', s: 'a 4-tier swarm (director, three-agent majority vote) wastes model calls.', gate: 'topic' },
  { t: 'VeriFine: Scaling Verification for Self-Improvement in Embodied Reasoning', s: 'experiments on driving and robot navigation tasks.', gate: 'topic' },
  { t: 'Agent Job Boards: Payroll Gap, Wallet Lockout, Human Sign-Off', s: '"One Robot can replace two and a half workmen." – Karel Čapek', gate: 'topic' },
  // 来源：2026-10-14 报告第五节把 harness 主题列为"最该修"（gate:topic 与 gate:anchor
  // 两套闸门各拦下一批）。补词前后由 tmp/harness-cluster-replay.mjs 离线复盘 9 天
  // 6552 条真实条目核实：被拦 37 → 4，且无一例非 harness 条目被顺带放行。
  { t: 'Coupled Harness--Model Evolution for Scientific Equation Discovery', s: 'Coupled evolution of the model and its harness.', gate: 'topic' },
  { t: 'Trace-to-Architecture: Capability Bottleneck Diagnosis for Harness Revision', s: 'Deciding what to revise in an agent harness.', gate: 'topic' },
  { t: 'MoMHa: Multi-Objective Optimization of LLM Harnesses over Accuracy, Safety, and Tokens', s: 'Multi-objective optimization of LLM harnesses.', gate: 'topic' },
  { t: 'Harness Engineering：让模型稳定干活的工程层', s: 'Harness 工程：上下文组装、工具编排、验证回路与状态管理。', gate: 'anchor' },
  { t: '一条 Prompt 在 Harness 中经过了谁？', s: '讲清 Agent Harness 的内循环控制。', gate: 'anchor' },
  // 成本/计费（2026-10-15）：2026-10-14 报告第五节点名掘金《AIcoding 移动端落地，
  // 我们算了一笔真实成本账》。该篇是 gate:anchor 的源，先用"只收具体复合词"解决：
  // 裸词"成本"因实测 92 条放行 / 82 条噪声被否决，改用 成本账 / 每任务成本 / token成本。
  { t: 'AIcoding 移动端落地，我们算了一笔真实成本账', s: '移动端 AI coding 的调用成本与计费口径。', gate: 'anchor' },
  { t: 'GPT-6.1 Sol迁移指南：从token单价转向每任务成本门禁', s: '按每任务成本设置上线门禁。', gate: 'anchor' },
  { t: '用 cost-per-success 做模型选型评测', s: 'Cost per success for model selection.', gate: 'anchor' },
  { t: 'Your AI Cost Metric Improved. Can You Explain Why?', s: 'Reasoning cost and token spend.', gate: 'anchor' },
]
for (const c of shouldPass) {
  const raw = { source: 'test', title: c.t, url: `https://example.test/${encodeURIComponent(c.t)}`, summary: c.s, published_at: null, extra: {}, heat: {} }
  const blocked = matchExclude(raw, cfg.topics)
  const it = normalize(raw, cfg.topics, '2026-01-01', { anchorScope: ['title'] })
  const gateOk = c.gate === 'topic' ? it.topic_weight_title > 0 : it.anchor_hits.length > 0
  check(`误杀已修：${c.t.slice(0, 44)}`, blocked.length === 0 && gateOk,
    blocked.length ? `仍被排除 [${blocked[0]}]` : '闸门未过')
}

// ── 3. 真噪声：必须始终被拦 ────────────────────────────────
const shouldBlock = [
  { t: 'Collision-free Movement on Grids and Beyond', s: 'a team of robots reaches a target formation', why: '机器人避障' },
  { t: 'Threat-Aware Energy-Efficient Deployment for Dynamic UAV Networks', s: 'UAV swarm coordination', why: '无人机编队' },
  { t: 'Strategically Robust Game-Theoretic Multi-Agent Trajectory Optimization', s: 'Advanced Air Mobility with multi-agent collision avoidance', why: '航空博弈论' },
  { t: 'Muslim: A Deployed Arabic Voice AI Platform', s: 'an agentic retrieval system', why: '主题不相关' },
  { t: 'G2MAF: Test-Time Gradient Guidance for Multi-Agent Flow Policies', s: 'We use multi-agent reinforcement learning (MARL) for control', why: 'MARL 无 LLM 语境' },
  { t: 'CollisionGAT: Controller-Agnostic One-Step Collision Screening', s: 'Before a team of robots moves, each step must be checked', why: '多机器人避障' },
  { t: 'Twenty Years of Basketball History', s: 'a retrospective', why: '完全无关' },
]
for (const c of shouldBlock) {
  const raw = { source: 'test', title: c.t, url: `https://example.test/${encodeURIComponent(c.t)}`, summary: c.s, published_at: null, extra: {}, heat: {} }
  const blocked = matchExclude(raw, cfg.topics)
  const it = normalize(raw, cfg.topics, '2026-01-01', { anchorScope: ['title'] })
  const ok = blocked.length > 0 || it.topic_weight_title === 0
  check(`噪声仍拦截：${c.why}`, ok, `漏放：${c.t.slice(0, 44)}`)
}

// ── 4. 入口词边界（harness 补词，2026-10-15）────────────────
// harness 按词边界匹配单数/复数名词；动词形态 harnessing 刻意不收
// （语料里 "Harnessing …" 多为修辞，作为主题信号太弱）。
// 这三条用例都只含 harness 一种主题信号，能把补词的效果单独隔离出来。
const harnessBoundary = [
  { t: 'Harness Evolution Hits a Ceiling: When Weight Training Should Begin', want: true, why: '单数 harness 应命中' },
  { t: 'MoMHa: Multi-Objective Optimization of LLM Harnesses over Accuracy', want: true, why: '复数 harnesses 应命中' },
  { t: 'Harnessing the Wind: A Retrospective', want: false, why: '动词 harnessing 不应命中' },
]
for (const c of harnessBoundary) {
  const raw = { source: 'test', title: c.t, url: `https://example.test/${encodeURIComponent(c.t)}`, summary: '', published_at: null, extra: {}, heat: {} }
  const it = normalize(raw, cfg.topics, '2026-01-01', { anchorScope: ['title'] })
  const ok = c.want ? it.topic_weight_title > 0 : it.topic_weight_title === 0
  check(`harness 边界：${c.why}`, ok, `实际 topic_weight_title=${it.topic_weight_title}`)
}

// ── 4b. 成本 / 计费：同一个词在两套闸门里必须区别对待（2026-10-15）──
// 商业簇收「成本 / 计费」；anchor 只收「计费」与英文 cost。
// 中文"成本"进 anchor 会放进 82 条仅摘要命中的噪声（虎嗅/钛客/极客公园用的是
// anchor_scope [title, summary]，而中文关键词是子串匹配），因此刻意排除。
// 这三条用例同时锁住"该进的进得来"和"该拦的拦得住"。
const costBoundary = [
  { t: '《三税：中国零售三十年的成本暗线》', s: '零售成本的三十年变化。', topic: true, anchor: false, why: '中文成本只进商业簇，不满足 anchor' },
  { t: '按量计费与订阅制的取舍', s: '计费口径之争。', topic: true, anchor: true, why: '计费 同时满足簇与 anchor' },
  { t: '用 cost-per-success 做模型选型评测', s: 'Cost per success for model selection.', topic: false, anchor: true, why: '英文 cost 满足 anchor' },
]
for (const c of costBoundary) {
  const raw = { source: 'test', title: c.t, url: `https://example.test/${encodeURIComponent(c.t)}`, summary: c.s, published_at: null, extra: {}, heat: {} }
  const it = normalize(raw, cfg.topics, '2026-01-01', { anchorScope: ['title'] })
  const okTopic = it.topics.includes('AI 商业化') === c.topic
  const okAnchor = it.anchor_hits.length > 0 === c.anchor
  check(`成本/计费边界：${c.why}`, okTopic && okAnchor,
    `商业簇=${it.topics.includes('AI 商业化')}(期望 ${c.topic}) anchor=${it.anchor_hits.length > 0}(期望 ${c.anchor})`)
}

// ── 4c. 中文复合词的拼写陷阱（2026-10-15）─────────────────
// 含中文的关键词走子串匹配（haystack.includes），带不带空格是两个完全不同的串。
// 最初想收的写法是 "token 成本"（带空格），实测 9 天语料命中 0 处、等于白写；
// 真实形态是 "Token成本"（经小写化后由 "token成本" 命中）。这两条把坑钉住。
const spellingCases = [
  { t: '降低 Token成本的三条路径', want: true, why: 'token成本（无空格）应命中' },
  { t: '降低 token 成本的三条路径', want: false, why: 'token 成本（带空格）不应命中' },
]
for (const c of spellingCases) {
  const raw = { source: 'test', title: c.t, url: `https://example.test/${encodeURIComponent(c.t)}`, summary: '', published_at: null, extra: {}, heat: {} }
  const it = normalize(raw, cfg.topics, '2026-01-01', { anchorScope: ['title'] })
  check(`复合词拼写：${c.why}`, (it.anchor_hits.length > 0) === c.want, `实际 anchor_hits=${JSON.stringify(it.anchor_hits)}`)
}

// ── 5. 配置结构完整性 ────────────────────────────────────
const ex = cfg.topics.exclude ?? {}
check('排除配置含三类模式', Array.isArray(ex.patterns) && Array.isArray(ex.patterns_title_only) && Array.isArray(ex.patterns_unless_llm))
check('条件排除依赖 llm_signals', ex.patterns_unless_llm.length === 0 || (ex.llm_signals ?? []).length > 0)
check('llm_signals 不含 agent 本身', !(ex.llm_signals ?? []).some((k) => /^agents?$/.test(String(k).toLowerCase())))
check('主题簇数量与预期一致', cfg.topics.clusters.length === 11, `实际 ${cfg.topics.clusters.length}`)
// 适配器按 `kind ?? id` 解析（与 run-daily.mjs 的 ADAPTERS 一致）：
// github/hn/arxiv 不写 kind，直接用 id 映射。
const KNOWN_ADAPTERS = new Set(['github', 'hn', 'arxiv', 'anthropic', 'rss', 'devto', 'juejin'])
const enabledSources = cfg.sources.sources.filter((s) => s.enabled)
const unresolved = enabledSources.filter((s) => !KNOWN_ADAPTERS.has(s.kind ?? s.id)).map((s) => s.id)
check('每个启用源都能解析到适配器', unresolved.length === 0, `无适配器：${unresolved.join(', ')}`)
const noUrlRss = enabledSources.filter((s) => (s.kind ?? s.id) === 'rss' && !s.url).map((s) => s.id)
check('rss 源都配了 url', noUrlRss.length === 0, `缺 url：${noUrlRss.join(', ')}`)

// ── 6. Anthropic 列表页解析（改版回归，已坏两次）──────────────
// 两次故障都是"静默返回 0 条"式的坏：解析出空清单后主动抛错，否则会被当成
// "今天没新闻"。两次根因相同 —— 拿 CSS Modules 类名当锚点，而命名规则会随
// 构建配置变化（__title-link → _title-link，双下划线变单下划线，命中 0/24）。
// 夹具刻意用**三种类名写法**（双下划线 / 单下划线 / 完全没有 class）覆盖同样的行，
// 断言解析完全不受类名影响：以后命名再变，这里是第一个报警的地方。
const anthropicFixture = [
  // a) 旧的双下划线命名
  '<li data-listing-row="a"><div class="TableView-module-scss-module__bxgyUW__title">',
  '<a class="TableView-module-scss-module__bxgyUW__title-link" href="/news/foo-bar">',
  '<span><span><h3 class="font-medium">Foo&#x27;s bar</h3></span></span></a></div>',
  '<div class="__category"><a class="TopicLink__link" href="/news/announcements">Announcements</a></div>',
  '<div class="__date"><time>Oct 21, 2026</time></div></li>',
  // b) 新的单下划线命名 + 站根路径（模型发布页）
  '<li data-listing-row="b"><div class="bxgyUW_title"><a class="bxgyUW_title-link" href="/claude-haiku-5-5">',
  '<span><h3 class="font-medium">Introducing Claude Haiku 5.5</h3></span></a></div>',
  '<div class="bxgyUW_date"><time>Oct 20, 2026</time></div></li>',
  // c) 连 class 都没有 —— 只看"包着 h3 的 a"
  '<li data-listing-row="c"><div><a href="/news/no-class-post"><span><h3>No class at all</h3></span></a></div>',
  '<div><time>Oct 19, 2026</time></div></li>',
  // d) 窗口外
  '<li data-listing-row="d"><div><a class="bxgyUW_title-link" href="/news/too-old"><h3>Too old</h3></a></div>',
  '<div><time>Sep 1, 2026</time></div></li>',
  // e) 重复链接
  '<li data-listing-row="e"><div><a class="bxgyUW_title-link" href="/news/foo-bar"><h3>Duplicate link</h3></a></div>',
  '<div><time>Oct 21, 2026</time></div></li>',
].join('')
const anthropic = parseListingHtml(anthropicFixture, { sinceDays: 14, now: Date.parse('Oct 22, 2026') })
check('Anthropic 解析：条数（窗口外与重复被剔除）', anthropic.length === 3, `实际 ${anthropic.length} 条`)
check('Anthropic 解析：双下划线类名 + 实体解码', anthropic.some((p) => p.url === 'https://www.anthropic.com/news/foo-bar' && p.title === "Foo's bar"), JSON.stringify(anthropic.map((p) => [p.url, p.title])))
check('Anthropic 解析：单下划线类名 + 站根路径', anthropic.some((p) => p.url === 'https://www.anthropic.com/claude-haiku-5-5'), JSON.stringify(anthropic.map((p) => p.url)))
check('Anthropic 解析：无 class 也能命中', anthropic.some((p) => p.url === 'https://www.anthropic.com/news/no-class-post'), JSON.stringify(anthropic.map((p) => p.url)))
check('Anthropic 解析：栏目链接不得被当成文章', !anthropic.some((p) => p.url.includes('/news/announcements')), JSON.stringify(anthropic.map((p) => p.url)))

// ── 输出 ────────────────────────────────────────────────
console.log('精确率层回归自检')
console.log('─'.repeat(60))
let failed = 0
for (const c of checks) {
  if (!c.ok) failed += 1
  console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.ok || !c.detail ? '' : `\n    → ${c.detail}`}`)
}
console.log('─'.repeat(60))
console.log(failed === 0 ? `全部 ${checks.length} 项通过` : `${failed}/${checks.length} 项失败`)
process.exit(failed === 0 ? 0 : 1)
