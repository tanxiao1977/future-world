#!/usr/bin/env node
/**
 * 采集入口：抓取 → 规范化 → 去重成事件簇 → 打分 → 落库 → 生成当日 digest。
 *
 * 用法：
 *   node src/run-daily.mjs                 采集今天
 *   node src/run-daily.mjs --date 2026-09-29
 *   node src/run-daily.mjs --top 20        覆盖 config/profile.yml 的 top_n
 *   node src/run-daily.mjs --only github,hn
 *
 * 设计原则：单个源失败不终止整轮；失败信息写入 digest.source_stats，供报告与告警使用。
 */
import path from 'node:path'
import { loadConfig } from './lib/config.mjs'
import { normalize, matchExclude } from './normalize.mjs'
import { cluster } from './dedupe.mjs'
import { scoreItems } from './score.mjs'
import {
  ensureDir, writeRaw, saveItems, writeDigest, readItemsSince, writeFileAtomic,
  loadPool, savePool, mergeItem,
} from './store.mjs'
import { buildIndex } from './kb.mjs'

// 适配器按 kind 选择；未声明 kind 的源用其 id（github/hn/arxiv 各有专用适配器）
/**
 * 全局采集时间预算（秒）。实测本机链路会间歇性变慢，每个源最多 4 次重试 × 25 秒超时，
 * 11 个源最坏情况可无上界地跑到十几分钟——曾两次把日常运行卡死。
 * 超预算后不再开始新源，并把未跑的源如实记入 source_stats。
 */
const DEFAULT_BUDGET_SEC = 300

const ADAPTERS = {
  github: () => import('./sources/github.mjs'),
  hn: () => import('./sources/hn.mjs'),
  arxiv: () => import('./sources/arxiv.mjs'),
  anthropic: () => import('./sources/anthropic.mjs'),
  devto: () => import('./sources/devto.mjs'),
  juejin: () => import('./sources/juejin.mjs'),
  rss: () => import('./sources/rss.mjs'),
}

function parseArgs(argv) {
  const args = { date: localDate(), top: null, only: null, budget: null, reset: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--date') args.date = argv[++i]
    else if (a === '--top') args.top = Number(argv[++i])
    else if (a === '--only') args.only = argv[++i].split(',').map((s) => s.trim())
    else if (a === '--budget') args.budget = Number(argv[++i])
    else if (a === '--reset') args.reset = true
    else if (a === '--help' || a === '-h') {
      console.log('用法：node src/run-daily.mjs [--date YYYY-MM-DD] [--top N] [--only github,hn,arxiv] [--budget 秒] [--reset]')
      process.exit(0)
    }
  }
  return args
}

function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 按分数贪心选取，但受来源/组织上限**硬约束**。
 * 实测动机：未加约束时 GitHub 曾占 12/15，且同一组织用多个仓库霸榜。
 *
 * 刻意不做"用剩余条目回填到 topN"：若其他来源凑不出这么多条，正确做法是当天少发几条，
 * 而不是拿第 15 名的 arXiv 论文凑数——实测回填会让上限形同虚设（arXiv 又回到 8/15）。
 */
function selectDiverse(ranked, topN, { maxPerSource = Infinity, maxPerOwner = Infinity, perSourceOverride = {} } = {}) {
  const picked = []
  const leftover = []
  const countSource = new Map()
  const countOwner = new Map()

  let blockedByCap = 0
  for (const item of ranked) {
    if (picked.length >= topN) break
    const primary = item.sources?.[0] ?? item.source
    const owner = ownerKey(item)

    const sourceUsed = countSource.get(primary) ?? 0
    const ownerUsed = owner ? (countOwner.get(owner) ?? 0) : 0
    // 分源上限可覆盖全局上限（社区源信噪比不同，不该与研究源占同样多席位）
    const sourceCap = perSourceOverride[primary] ?? maxPerSource
    if (sourceUsed >= sourceCap || (owner && ownerUsed >= maxPerOwner)) {
      blockedByCap += 1
      continue
    }

    picked.push(item)
    countSource.set(primary, sourceUsed + 1)
    if (owner) countOwner.set(owner, ownerUsed + 1)
  }

  return { picked: picked.sort((a, b) => b.score - a.score), blockedByCap, underfilled: picked.length < topN }
}

/**
 * 若某源有较多条目落在未来，说明它的时间戳时区标注可能有误。
 * 提示应加的修正配置，而不是静默让该源拿到虚高新鲜度。
 */
function warnFuture(source, result, allSources) {
  const n = result.futureItems?.length ?? 0
  if (n === 0) return
  const conf = allSources.find((s) => s.id === source.id)
  if (conf?.timestamp_zone) return // 已配置修正，属正常
  const sample = result.futureItems[0]
  const ahead = ((Date.parse(sample.published_at) - Date.now()) / 3_600_000).toFixed(1)
  console.log(`  ⚠ ${source.id} 有 ${n} 条时间戳落在未来（最早 +${ahead}h）——`
    + `该 feed 的时区标注可能有误，建议在 config/sources.yml 加 \`timestamp_zone: "+08:00"\` 之类的修正`)
}

/** 组织键：目前只有 GitHub 有明确归属；其他源返回 null 表示不参与组织上限。 */
function ownerKey(item) {
  if (item.extra?.owner) return `gh:${item.extra.owner}`
  const t = item.title ?? ''
  if ((item.sources ?? []).includes('github') && t.includes('/')) return `gh:${t.split('/')[0]}`
  return null
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const cfg = loadConfig()
  const day = args.date
  const topN = args.top ?? cfg.profile.top_n ?? 15
  const started = Date.now()

  console.log(`AI Agent 雷达 · 采集 ${day}`)
  console.log('─'.repeat(56))

  const enabled = (cfg.sources.sources ?? []).filter((s) => s.enabled)
  const targets = args.only ? enabled.filter((s) => args.only.includes(s.id)) : enabled

  // 本轮新抓到的条目（并入候选池前的暂存）
  const collectedThisRun = []
  const excludedThisRun = []
  const sourceStats = {}

  /** 抓取并过滤单个源。失败时抛错，由调用方决定是否重试。 */
  async function runSource(source) {
    const loader = ADAPTERS[source.kind ?? source.id]
    if (!loader) throw new Error(`没有适配器（kind=${source.kind ?? source.id}）`)

    const t0 = Date.now()
    const mod = await loader()
    const raw = await mod.fetchItems(source)
    await writeRaw(cfg.paths.raw, day, source.id, {
      source: source.id,
      fetched_at: new Date().toISOString(),
      count: raw.length,
      items: raw,
    })

    // 质量下限：例如 GitHub 仓库的最低 star 数，避免 1★ 玩具项目占用日报席位
    const floor = source.quality_floor ?? {}
    const passed = raw.filter((it) => (it.heat?.stars ?? Number.POSITIVE_INFINITY) >= (floor.min_stars ?? 0))
    const floorDropped = raw.length - passed.length

    // 未来时间戳检测：feed 把时区标错时，条目会落在"未来"，
    // 而新鲜度公式遇到负 age 会被 clamp 成满分——该源就拿到了系统性优势。
    // 实测 InfoQ 中文正是这种情况（北京时间标成 GMT）。此处主动告警，
    // 而不是等人工对比时才发现。
    const futureCutoff = Date.now() + 3600_000
    const futureItems = passed.filter((it) => {
      const t = Date.parse(it.published_at)
      return Number.isFinite(t) && t > futureCutoff
    })

    const items = []
    const localExcluded = []
    const gate = source.gate ?? 'anchor'
    for (const item of passed) {
      const hit = matchExclude(item, cfg.topics)
      if (hit.length > 0) {
        localExcluded.push({ t: String(item.title).slice(0, 120), r: `kw:${hit[0]}`, s: source.id })
        continue
      }
      const normalized = normalize(item, cfg.topics, day, { anchorScope: source.anchor_scope })
      // 两档闸门：
      //   anchor（默认）——标题/摘要须出现 Agent 语境锚点。用于"内容混杂"的批量源。
      //   topic        ——**标题**须命中主题簇。用于厂商源：它们标题常不含 "agent"，
      //                   anchor 会误杀；但也不能只看正文——实测客户案例的营销文案
      //                   含 agent 字样而标题只是"某客户降本 78%"，会挤掉研究类条目。
      const passedGate = gate === 'none'
        ? true
        : gate === 'topic'
          ? (normalized.topic_weight_title ?? 0) > 0
          : normalized.anchor_hits.length > 0
      if (!passedGate) {
        localExcluded.push({
          t: String(item.title).slice(0, 120),
          r: gate === 'topic' ? 'gate:topic' : `gate:anchor(${(source.anchor_scope ?? ['title']).join('+')})`,
          s: source.id,
        })
        continue
      }
      items.push(normalized)
    }

    return {
      items,
      excluded: localExcluded,
      futureItems,
      stats: {
        fetched: raw.length,
        floor_dropped: floorDropped,
        future_timestamps: futureItems.length,
        anchor_dropped: localExcluded.filter((e) => e.r.startsWith('gate:')).length,
        new: items.length,
        failed: false,
        elapsed_ms: Date.now() - t0,
      },
    }
  }

  function report(id, stats, note = '') {
    const notes = []
    if (stats.floor_dropped > 0) notes.push(`质量下限滤掉 ${stats.floor_dropped}`)
    if (stats.anchor_dropped > 0) notes.push(`闸门滤掉 ${stats.anchor_dropped}`)
    notes.push(`保留 ${stats.new}`)
    console.log(`✓ ${id.padEnd(10)} ${String(stats.fetched).padStart(3)} 条 → ${notes.join(' → ')}${note}`)
  }

  const budgetSec = args.budget ?? DEFAULT_BUDGET_SEC
  const deadline = started + budgetSec * 1000
  const skipped = []

  const failed = []
  for (const source of targets) {
    const remainSec = Math.round((deadline - Date.now()) / 1000)
    if (remainSec < 20) {
      skipped.push(source.id)
      sourceStats[source.id] = {
        fetched: 0, new: 0, failed: false, skipped_budget: true,
        error: `时间预算剩余 ${remainSec}s，未开始抓取`,
      }
      console.log(`⏭ ${source.id.padEnd(10)} 跳过（时间预算剩余 ${remainSec}s）`)
      continue
    }
    try {
      const r = await runSource(source)
      collectedThisRun.push(...r.items)
      excludedThisRun.push(...r.excluded)
      sourceStats[source.id] = r.stats
      report(source.id, r.stats, ` (${r.stats.elapsed_ms}ms)`)
      warnFuture(source, r, cfg.sources.sources)
    } catch (err) {
      failed.push({ source, err })
      console.log(`✗ ${source.id.padEnd(10)} 失败：${err.message}`)
    }
  }

  // 失败源在整轮结束后重试一次：实测本机链路抖动明显（blog.google 约 1/3 成功），
  // 分散到其他源抓完之后再试，能显著提高"每天一定采集到"的概率。
  if (failed.length > 0) {
    console.log('')
    console.log(`↻ 重试 ${failed.length} 个失败源：${failed.map((f) => f.source.id).join(', ')}`)
    await new Promise((r) => setTimeout(r, 2000))
    for (const { source } of failed) {
      if (deadline - Date.now() < 20_000) {
        sourceStats[source.id] = { fetched: 0, new: 0, failed: true, error: '时间预算耗尽，未重试', elapsed_ms: 0 }
        console.log(`⏭ ${source.id.padEnd(10)} 跳过重试（预算耗尽）`)
        continue
      }
      try {
        const r = await runSource(source)
        collectedThisRun.push(...r.items)
        excludedThisRun.push(...r.excluded)
        sourceStats[source.id] = { ...r.stats, retried: true }
        report(source.id, r.stats, ` (重试成功, ${r.stats.elapsed_ms}ms)`)
        warnFuture(source, r, cfg.sources.sources)
      } catch (err) {
        sourceStats[source.id] = {
          fetched: 0,
          new: 0,
          failed: true,
          error: err.message,
          elapsed_ms: 0,
        }
        console.log(`✗ ${source.id.padEnd(10)} 重试仍失败：${err.message}`)
      }
    }
  }

  // ── 并入当日候选池 ────────────────────────────────────────
  // 同一天多次采集时，把本轮新条目并进池子，再对**整池**聚类与打分。
  // 这样"早上出现过、中午已滑出 feed"的条目依然有机会进榜。
  if (args.reset) {
    console.log('')
    console.log('（--reset：已清空当日候选池，本轮从零开始）')
  }
  const pool = args.reset
    ? { day, runs: [], items: [], excluded: [] }
    : await loadPool(cfg.paths.pool, day)

  const byUrl = new Map(pool.items.map((it) => [it.url, it]))
  let newInThisRun = 0
  for (const it of collectedThisRun) {
    const prev = byUrl.get(it.url)
    if (prev) byUrl.set(it.url, mergeItem(prev, it))
    else { byUrl.set(it.url, it); newInThisRun += 1 }
  }
  const poolItems = [...byUrl.values()]

  // 排除项按「标题 + 原因」去重后累积
  const exKey = (e) => `${e.s}|${e.t}|${e.r}`
  const exMap = new Map(pool.excluded.map((e) => [exKey(e), e]))
  for (const e of excludedThisRun) exMap.set(exKey(e), e)
  const excluded = [...exMap.values()]

  pool.items = poolItems
  pool.excluded = excluded
  pool.runs.push({
    at: new Date().toISOString(),
    new_items: newInThisRun,
    fetched_this_run: collectedThisRun.length,
    pool_size: poolItems.length,
    elapsed_ms: Date.now() - started,
  })

  if (pool.runs.length > 1) {
    console.log('')
    console.log(`▸ 当日候选池累积：第 ${pool.runs.length} 次采集，本轮新增 ${newInThisRun} 条，池内共 ${poolItems.length} 条`)
  }

  const clusters = cluster(poolItems, { titleSimilarity: cfg.profile.dedupe?.title_similarity ?? 0.85 })

  const scored = scoreItems(clusters, { profile: cfg.profile, weights: cfg.weights })
  const ranked = scored
    .filter((it) => it.score >= (cfg.profile.min_score ?? 0))
    .sort((a, b) => b.score - a.score)

  // 注意键名：配置是下划线（max_per_source），必须显式转换。
  // 这里曾因驼峰/下划线不匹配而静默回落成 Infinity——多样性上限写了却从未生效过。
  const div = cfg.profile.diversity ?? {}
  const selection = selectDiverse(ranked, topN, {
    maxPerSource: div.max_per_source ?? Infinity,
    maxPerOwner: div.max_per_owner ?? Infinity,
    perSourceOverride: div.per_source_override ?? {},
  })
  const top = selection.picked

  // 重复检测下沉到采集层：给每条打上"是否新出现"，而不是让 Agent 凭记忆判断。
  // 这是"报告不重复昨天"从口号变成可验证规则的关键——模型对历史报告的回忆并不可靠。
  const lookbackDays = cfg.profile.repeat_lookback_days ?? 7
  const history = await readItemsSince(cfg.paths.items, lookbackDays)
  const seenBefore = new Map()
  for (const h of history) {
    if (h.first_seen === day) continue
    if (!h.url) continue
    const list = seenBefore.get(h.url) ?? []
    list.push(h.first_seen)
    seenBefore.set(h.url, list)
  }

  const digest = {
    date: day,
    generated_at: new Date().toISOString(),
    elapsed_ms: Date.now() - started,
    source_stats: sourceStats,
    budget: { seconds: budgetSec, skipped_sources: skipped },
    runs: pool.runs.map((r) => ({ at: r.at, new_items: r.new_items, pool_size: r.pool_size })),
    stats: {
      collected: poolItems.length,
      collected_this_run: collectedThisRun.length,
      new_this_run: newInThisRun,
      pool_runs: pool.runs.length,
      clustered: clusters.length,
      merged_away: poolItems.length - clusters.length,
      above_min_score: ranked.length,
      emitted: top.length,
      blocked_by_diversity_cap: selection.blockedByCap,
      new_items: top.filter((it) => !seenBefore.has(it.url)).length,
      repeat_items: top.filter((it) => seenBefore.has(it.url)).length,
    },
    items: top.map((it) => ({
      id: it.id,
      rank: top.indexOf(it) + 1,
      cluster_size: it.cluster_size,
      title: it.title,
      url: it.url,
      sources: it.sources,
      published_at: it.published_at,
      summary: it.summary,
      topics: it.topics,
      matched_keywords: it.matched_keywords,
      // 只在确有录用背书时填充：投稿备注里也有 "25 pages, 4 figures" 这类与重要性无关的内容
      venue: it.extra?.accepted ? it.extra.comment : '',
      // 采集层给出的确定性判断：这条是否在最近 N 天内出现过
      is_new: !seenBefore.has(it.url),
      seen_before: seenBefore.get(it.url) ?? [],
      score: it.score,
      score_detail: it.score_detail,
      heat_by_source: it.heat_by_source,
      members: it.members,
    })),
    // 排除项用短键（t/r/s）压缩：实测原始写法占 digest 的 48%，比 items 还大。
    // 完整原因见 excluded_legend。条目一条不少，Agent 仍能看到全部被丢弃的内容。
    excluded_legend: {
      'kw:*': '命中 exclude.keywords 排除词（* 为具体词）',
      'gate:anchor': '标题/摘要未出现 Agent 语境锚点',
      'gate:topic': '标题未命中任何主题簇',
    },
    excluded,
  }

  await ensureDir(cfg.paths.digest)
  await savePool(cfg.paths.pool, day, pool)
  const digestFile = await writeDigest(cfg.paths.digest, day, digest)
  await ensureDir(path.dirname(cfg.paths.items))
  const written = await saveItems(cfg.paths.items, day, top)

  await ensureDir(cfg.paths.kb)
  const index = buildIndex(path.join(cfg.paths.kb, 'notes'))
  writeFileAtomic(path.join(cfg.paths.kb, 'index.json'), JSON.stringify(index, null, 2))

  console.log('─'.repeat(56))
  console.log(`候选池 ${digest.stats.collected} 条（本轮新增 ${digest.stats.new_this_run}，共 ${digest.stats.pool_runs} 轮采集）`
    + ` → 事件簇 ${digest.stats.clustered}（合并掉 ${digest.stats.merged_away}）`
    + ` → 过阈值 ${digest.stats.above_min_score} → 输出 ${digest.stats.emitted}`)
  if (skipped.length > 0) {
    console.log('')
    console.log(`⏭ ${skipped.length} 个源因时间预算（${budgetSec}s）未抓取：${skipped.join(', ')}`)
    console.log('   产物仍然可用；若频繁出现，说明链路持续变慢，可用 --budget 调大。')
  }
  if (selection.underfilled) {
    console.log(`  注：多样性上限（每源 ${cfg.profile.diversity?.max_per_source ?? '∞'} 条）下只凑出 `
      + `${digest.stats.emitted}/${topN} 条，另有 ${selection.blockedByCap} 条被上限挡下。`)
    console.log('     刻意不回填：宁可当天少发几条，也不用低分条目凑数（回填会让上限形同虚设）。')
  }
  console.log(`排除项 ${excluded.length} 条（避免误杀，已记入 digest.excluded）`)
  console.log(`知识库索引：${index.doc_count} 张卡片`)
  console.log('')
  console.log('Top 5：')
  for (const it of digest.items.slice(0, 5)) {
    const src = it.sources.join('+')
    console.log(`  ${String(it.rank).padStart(2)}. [${it.score.toFixed(3)}] ${it.title.slice(0, 62)}`)
    console.log(`      ${src} · ${it.cluster_size > 1 ? `事件簇×${it.cluster_size} · ` : ''}${it.topics.slice(0, 3).join('/') || '未分类'}`)
  }
  console.log('')
  console.log(`digest: ${path.relative(cfg.root, digestFile)}`)
  console.log(`条目主表已写入 ${written} 条（同日重跑会替换，不重复堆积）`)
  console.log(`总耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`)

  const stillFailed = Object.entries(sourceStats).filter(([, v]) => v.failed)
  if (stillFailed.length > 0) {
    console.log('')
    console.log(`⚠ ${stillFailed.length} 个源最终失败：${stillFailed.map(([k, v]) => `${k}(${v.error})`).join(', ')}`)
    console.log('  （失败源不影响本轮产物，但连续失败应视为源失效信号）')
  }
}

main().catch((err) => {
  console.error(`采集失败：${err.stack ?? err.message}`)
  process.exit(1)
})
