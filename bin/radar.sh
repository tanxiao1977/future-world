#!/usr/bin/env bash
# AI Agent 雷达 · 手动触发入口
#
# 用法：
#   bash bin/radar.sh                       采集 + 唤醒 Agent 生成报告（完整流程）
#   bash bin/radar.sh --collect-only        只采集，不调用 Agent（约 30 秒，零 LLM 成本）
#   bash bin/radar.sh --check-only          只校验当天报告的链接（约 30 秒）
#   bash bin/radar.sh --date 2026-09-29     指定日期（默认今天）
#   bash bin/radar.sh --only infoq_cn,devto 只用指定源采集（调试新源时用）
#   bash bin/radar.sh --top 20              覆盖输出条数（默认 15）
#   bash bin/radar.sh --keep-report         采集后不覆盖已有报告（只刷新 digest）
#   bash bin/radar.sh --no-learn            关掉自学习环节（默认开启）
#   bash bin/radar.sh --reset               清空当日候选池后重新采集（默认是累积）
#   bash bin/radar.sh --selftest            跑两层回归自检（不采集、不调用 Agent）
#
# ⚡ 推荐日常节奏（利用"同日累积"提高覆盖面）：
#   bash bin/radar.sh --collect-only   # 一天跑 3-4 次，零 LLM 成本，候选池滚动累积
#   bash bin/radar.sh                  # 最后一次跑完整流程，出报告
# 多个源的 feed 只覆盖几小时（dev.to 0.4h、掘金 2.3h、钛媒体 2.8h），
# 一天只跑一次会漏掉大部分内容；累积机制让多次采集的候选合并成一份日报。
#
# 默认行为说明：自学习（M4）**默认开启**，采集成功后自动跑一次。
# 它零 LLM 成本、约 1 秒，且自身带节奏控制（命中率每天更新、权重每周才动），
# 所以每天跟着采集跑是安全的，也不需要额外调度。
#
# 设计说明：采集层是确定性的（纯 Node，零 LLM 成本），Agent 只做理解与写作。
# 这样"每天一定采集"和"一定被读懂"两件事互不拖累。
#
# 源 id 列表见 config/sources.yml，或运行：bash bin/radar.sh --list-sources

set -euo pipefail
cd "$(dirname "$0")/.."

MODE="full"
DATE_ARG=""
ONLY=""
TOP=""
KEEP_REPORT=0
RUN_LEARN=1      # 自学习默认开启（见文件头说明）
RESET_POOL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --collect-only) MODE="collect"; shift ;;
    --check-only)   MODE="check"; shift ;;
    --list-sources) MODE="list"; shift ;;
    --selftest)     MODE="selftest"; shift ;;
    --date)         DATE_ARG="$2"; shift 2 ;;
    --only)         ONLY="$2"; shift 2 ;;
    --top)          TOP="$2"; shift 2 ;;
    --keep-report)  KEEP_REPORT=1; shift ;;
    --learn)        RUN_LEARN=1; shift ;;   # 兼容旧写法（已是默认）
    --no-learn)     RUN_LEARN=0; shift ;;
    --reset)        RESET_POOL=1; shift ;;
    -h|--help)      sed -n '2,27p' "$0"; exit 0 ;;
    *) echo "未知参数：$1（用 --help 查看用法）" >&2; exit 2 ;;
  esac
done

if [[ "$MODE" == "selftest" ]]; then
  echo "▸ 精确率层自检"
  node src/selftest.mjs
  echo
  echo "▸ 自学习层自检"
  node src/learn.mjs --selftest
  exit 0
fi

if [[ "$MODE" == "list" ]]; then
  node -e '
    const { parseYaml } = await import("./src/lib/yaml.mjs");
    const fs = await import("node:fs");
    for (const s of parseYaml(fs.readFileSync("config/sources.yml","utf8")).sources) {
      // 不用 padEnd 对齐：中文字符显示宽度与代码单元数不一致，对齐反而更乱
      console.log(`${s.enabled ? "✓" : "✗"} ${s.id}  「${s.name}」  权重 ${s.weight}  闸门 ${s.gate || "anchor"}`);
    }
  ' --input-type=module
  exit 0
fi

DATE="${DATE_ARG:-$(date +%F)}"
DIGEST="data/digest/${DATE}.json"
REPORT="reports/${DATE}.md"

echo "══════════════════════════════════════════════════════"
echo " AI Agent 雷达 · ${DATE}${ONLY:+ （仅源：$ONLY）}"
echo "══════════════════════════════════════════════════════"

if [[ "$MODE" == "check" ]]; then
  if [[ ! -f "$REPORT" ]]; then echo "报告不存在：$REPORT" >&2; exit 1; fi
  exec node src/check-urls.mjs "$REPORT"
fi

# ── 1. 采集（确定性，零 LLM 成本）───────────────────────────
echo
echo "▸ 步骤 1/2：采集与筛选"
COLLECT_ARGS=(--date "$DATE")
[[ -n "$ONLY" ]] && COLLECT_ARGS+=(--only "$ONLY")
[[ -n "$TOP" ]] && COLLECT_ARGS+=(--top "$TOP")
[[ "$RESET_POOL" == "1" ]] && COLLECT_ARGS+=(--reset)
node src/run-daily.mjs "${COLLECT_ARGS[@]}"

# 采集成功后的所有退出路径都会走到这里（含 Agent 失败与中断的情况）：
# 采集产物已经落盘，自学习就应该跑，不该因为后面的环节出问题而漏掉。
run_learn() {
  if [[ "$RUN_LEARN" != "1" ]]; then return 0; fi
  echo
  echo "▸ 附加步骤：M4 自学习（零 LLM 成本，周更调参由脚本自己控节奏）"
  node src/learn.mjs || echo "⚠ 自学习环节失败（不影响上面的采集与报告产物）" >&2
}

if [[ "$MODE" == "collect" ]]; then
  echo
  echo "（--collect-only：已跳过 Agent 环节）"
  echo "候选文件：$DIGEST"
  run_learn
  exit 0
fi

if [[ "$KEEP_REPORT" == "1" && -f "$REPORT" ]]; then
  echo
  echo "（--keep-report：digest 已刷新，保留已有报告 ${REPORT} 不重新生成）"
  run_learn
  exit 0
fi

if [[ ! -f "$DIGEST" ]]; then
  echo "采集未产出 digest，终止：$DIGEST" >&2
  exit 1
fi

# ── 2. Agent 理解与写作 ────────────────────────────────────
echo
echo "▸ 步骤 2/2：唤醒 Agent 生成报告（dsh --profile headless）"

# 把配额一并注入上下文，避免模板里的数字与 config/profile.yml 漂移
CANDIDATES=$(node -e "
  const d=require('./${DIGEST}');const s=d.stats;
  console.log(s.collected+' 条候选 / '+s.clustered+' 个事件簇 / 本轮输出 '+s.emitted+' 条（新出现 '+s.new_items+' / 跟进 '+s.repeat_items+'）');
")
QUOTA=$(node --input-type=module -e '
  const { loadConfig } = await import("./src/lib/config.mjs");
  const p = loadConfig().profile;
  console.log(`必看 ${p.must_see} / 扫一眼 ${p.glance} / 其余 ${p.top_n - p.must_see - p.glance}（合计 ${p.top_n}）`);
')

# 当日重跑时 reports/<DATE>.md 已存在：必须明确告知，否则 Agent 会把"自己上一次的产物"
# 当成需要避让的历史报告，反而写出一份残缺的跟进版。
# 重跑会覆盖报告，而提示词的模板里那行评分永远是空的。
# 若用户在重跑前已经填过评分，必须先存下来、生成后再还原——
# 否则评分被抹掉，而且 feedback.jsonl 是从报告重建的，已记录的反馈会一起消失。
PRESERVED_SCORE=""
if [[ -f "$REPORT" ]]; then
  PRESERVED_SCORE=$(node -e '
    const fs = require("fs");
    const t = fs.readFileSync(process.argv[1], "utf8");
    const m = /^score:\s*(\d(?:\.\d)?)\s*\/\s*5.*$/m.exec(t);
    const n = m ? Number(m[1]) : NaN;
    process.stdout.write(m && n >= 1 && n <= 5 ? m[0] : "");
  ' "$REPORT")
fi

REGEN_NOTE=""
if [[ -f "$REPORT" ]]; then
  REGEN_NOTE="注意：${REPORT} 已存在，这是**当日重跑**。请直接覆盖它，不要把它当作需要避让的历史报告；判断重复与否只依据 digest 里的 is_new / seen_before 字段。"
fi

TASK="$(cat prompts/daily-radar.md)

──────── 本次上下文 ────────
日期：${DATE}
当日候选文件：${DIGEST}
报告输出路径：${REPORT}
候选池规模：${CANDIDATES}
报告配额：${QUOTA}
最近报告目录：reports/
知识库卡片目录：kb/notes/
${REGEN_NOTE}

请按上面的步骤与硬约束完成今天的报告。工作目录即项目根目录。"

set +e
dsh --profile headless "$TASK"
AGENT_STATUS=$?
set -e

echo
if [[ $AGENT_STATUS -ne 0 ]]; then
  echo "⚠ Agent 环节失败（exit ${AGENT_STATUS}）。采集产物仍可用：$DIGEST" >&2
  run_learn
  exit $AGENT_STATUS
fi

if [[ ! -f "$REPORT" ]]; then
  echo "⚠ Agent 未产出报告文件：$REPORT" >&2
  run_learn
  exit 1
fi

# 还原重跑前的评分（新报告若已自带评分则不覆盖）
if [[ -n "$PRESERVED_SCORE" ]]; then
  node -e '
    const fs = require("fs");
    const [file, line] = [process.argv[1], process.argv[2]];
    const t = fs.readFileSync(file, "utf8");
    if (/^score:\s*[0-9]/m.test(t)) process.exit(0);
    const out = t.replace(/^score:.*$/m, line);
    if (out !== t) {
      fs.writeFileSync(file, out, "utf8");
      console.log(`已保留重跑前的评分：${line.trim()}`);
    }
  ' "$REPORT" "$PRESERVED_SCORE"
fi

# ── 3. 链接校验 ────────────────────────────────────────────
echo
echo "▸ 校验报告链接"
set +e
node src/check-urls.mjs "$REPORT" --quiet
CHECK_STATUS=$?
set -e

echo
if [[ $CHECK_STATUS -eq 0 ]]; then
  echo "✓ 完成：$REPORT"
else
  echo "⚠ 报告中存在死链，请检查上述 dead 链接并删除对应条目。" >&2
fi

run_learn
exit $CHECK_STATUS
