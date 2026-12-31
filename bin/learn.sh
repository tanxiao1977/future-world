#!/usr/bin/env bash
# M4 自学习入口（周更调参 + 命中率回看 + 反馈采集）
#
# 用法：
#   bash bin/learn.sh              运行一次学习周期（不修改任何代码）
#   bash bin/learn.sh --status     只看数据充足性，什么都不算
#   bash bin/learn.sh --dry-run    算出结论但不写任何文件
#   bash bin/learn.sh --selftest   用合成数据自检逻辑（不必等真实数据积累）
#
# 节奏说明：本脚本**可以每天跑**——命中率每天更新，但权重受"距上次调整满 7 天"
# 的节奏控制，不会因为跑得频繁而被带偏。挂到每日采集后面即可（radar.sh --learn）。
#
# 数据不足的能力会自动跳过并在报告里说明还差多少，不会出具"看起来像结论"的东西。

set -euo pipefail
cd "$(dirname "$0")/.."
exec node src/learn.mjs "$@"
