# AI Agent 雷达

每天固定采集 AI **Agent 开发**方向的最新动态，结合本地知识库，产出情报简报与学习思路。

- 方案文档：[`docs/方案-v1.0.md`](docs/方案-v1.0.md)（定稿）、[`docs/方案-v0.1.md`](docs/方案-v0.1.md)（勘察与选型过程）
- 当前状态：**22 个数据源** · 覆盖 Agent 技术 + AI 商业化/一人创业 · M4 自学习已实现

## 手动触发方式

所有操作都通过 `bin/radar.sh` 一个入口完成。**没有任何后台进程**（M3 才做调度自动化），
运行时机完全由你决定。

### 日常用法（推荐）

```bash
# 一天跑 3-4 次：零 LLM 成本，候选池滚动累积
bash bin/radar.sh --collect-only

# 最后一次跑完整流程：出报告
bash bin/radar.sh
```

**为什么要跑多次**：多个源的 feed 只覆盖很短的时间窗（dev.to 0.4 小时、掘金 2.3 小时、
钛媒体 2.8 小时），一天只跑一次会漏掉大部分内容。采集层是纯代码、零 LLM 成本，
多跑几次几乎无代价。

`bin/radar.sh` 会把当天的候选**累积**在 `data/pool/<日期>.json` 里：
每次采集把新条目并入池子，再对整池聚类打分，所以"早上出现过、中午已滑出 feed"
的条目依然有机会进榜。想从零重来用 `--reset`。

单次完整流程会依次完成：采集 → 生成报告 → 链接校验 → **自学习**（M4 默认开启）。

自学习零 LLM 成本、约 1 秒，且自身带节奏控制（命中率每天更新、权重每周才动），
所以每天跟着跑是安全的，不需要额外调度器。

### 三种模式

```bash
# ① 完整流程（= 日常用法）：采集 + 报告 + 校验 + 自学习（约 5 分钟，1 次 LLM 调用）
bash bin/radar.sh

# ② 只采集：约 30 秒，零 LLM 成本，同时也会跑自学习
bash bin/radar.sh --collect-only

# ③ 只校验：检查当天报告里的链接是否失效，约 30 秒（不跑自学习）
bash bin/radar.sh --check-only
```

选择建议：
- **想先看今天有什么料** → 用 ②，读完 `data/digest/<日期>.json` 觉得值得再跑 ①
- **只想更新产物** → 用 ①
- **报告已生成、想确认没有死链** → 用 ③
- **完全没有 token 预算** → 只用 ②，候选清单本身就是一份可读的资讯列表

### 全部参数

| 参数 | 作用 | 示例 |
|---|---|---|
| （无） | 完整流程 | `bash bin/radar.sh` |
| `--collect-only` | 只采集，不调用 Agent | `bash bin/radar.sh --collect-only` |
| `--check-only` | 只校验报告链接 | `bash bin/radar.sh --check-only` |
| `--list-sources` | 列出所有源及其权重/闸门 | `bash bin/radar.sh --list-sources` |
| `--date <YYYY-MM-DD>` | 指定日期（默认今天） | `bash bin/radar.sh --date 2026-09-29` |
| `--only <id,id>` | 只用指定源采集 | `bash bin/radar.sh --collect-only --only infoq_cn,devto` |
| `--top <N>` | 覆盖输出条数（默认 15） | `bash bin/radar.sh --top 20` |
| `--keep-report` | 刷新 digest 但保留已有报告 | `bash bin/radar.sh --keep-report` |
| `--no-learn` | 关掉自学习环节（**默认开启**） | `bash bin/radar.sh --no-learn` |
| `--budget <秒>` | 采集全局时间预算（默认 300s） | `bash bin/radar.sh --budget 600` |
| `--reset` | 清空当日候选池后重新采集 | `bash bin/radar.sh --reset` |
| `--help` | 用法说明 | `bash bin/radar.sh --help` |

### 常见场景

```bash
# 新接了一个源，想先看它的产出质量（不影响当天 digest 之外的东西）
bash bin/radar.sh --collect-only --only infoq_cn

# 今天已经生成过报告，只想刷新候选（比如上午跑过、下午想看新增）
bash bin/radar.sh --keep-report

# 当天报告不满意，想重新生成（会覆盖 reports/<日期>.md）
bash bin/radar.sh

# 补跑某一天（注意：源接口大多只返回最近几天，历史日期补不出完整数据）
bash bin/radar.sh --date 2026-09-29
```

### 直接调用底层脚本

`radar.sh` 只是编排，三个环节都可以单独跑：

```bash
node src/run-daily.mjs                      # 采集（等价于 --collect-only）
node src/run-daily.mjs --only infoq_cn      # 单源采集
node src/run-daily.mjs --top 20             # 覆盖条数
node src/check-urls.mjs reports/2026-09-29.md          # 详细逐条链接状态
node src/check-urls.mjs reports/2026-09-29.md --quiet  # 只输出汇总

node src/kb.mjs --search "上下文压缩"        # 检索知识库
node src/kb.mjs --reindex                   # 重建知识库索引
node src/kb.mjs --stats                     # 知识库规模
```

### 怎么判断一次运行是否正常

| 信号 | 含义 |
|---|---|
| 每个源一行 `✓ <id> N 条 → ... → 保留 M` | 采集正常 |
| `↻ 重试 N 个失败源` | 本机链路抖动，属正常；重试后仍失败会在末尾汇总 |
| `注：多样性上限（每源 5 条）下只凑出 X/15 条` | 正常，说明当天高质量条目不足，**刻意不用低分条目凑数** |
| `⏭ <源> 跳过（时间预算剩余 Ns）` | 链路持续变慢，超了全局预算。产物仍可用；频繁出现就用 `--budget` 调大 |
| 末尾 `✓ 完成：reports/<日期>.md` | 全流程成功 |
| `⚠ N 个源最终失败` | 需关注，连续多天失败说明源已失效 |
| `⚠ 跳过 N 个异常 digest` | 那天的采集被中断过，重跑一次即可补齐 |
| 退出码非 0 | 采集失败或报告有死链（`check-urls` 只在有 dead 链接时返回 1） |

> 采集有**全局时间预算**（默认 300 秒）。超预算后不再开始新源，并如实记入 `digest.source_stats`；
> digest / items / 原始响应全部**原子写入**（先写临时文件再 rename），中断不会留下残缺文件。

> 时长基线：采集 20–60 秒（视链路抖动），Agent 环节 4–6 分钟，链接校验 30 秒。

## 自检

两层回归测试，都是零依赖、可随时跑：

```bash
node src/selftest.mjs        # 精确率层：文本匹配 / 闸门 / 排除规则（36 项）
node src/learn.mjs --selftest # 自学习层：命中率 / 调权 / 反馈解析（24 项）
```

精确率层这层**出过四次回归**（正则写窄、驼峰漏匹配、数字边界拆坏 A2A 等），
每次都不报错、只静默改变筛选结果，所以每个案例都固化成断言：
**已知误杀必须放行，已知噪声必须拦截。**

## 自学习（M4）

`bin/learn.sh` 是自学习入口，**零 LLM 成本**、可以随时反复跑：

```bash
bash bin/learn.sh              # 运行一次学习周期
bash bin/learn.sh --status     # 只看数据充足性（什么都不算）
bash bin/learn.sh --dry-run    # 算出结论但不写任何文件
bash bin/learn.sh --selftest   # 用合成数据自检逻辑（不必等真实数据）
```

### 三个信号

| 信号 | 来源 | 现状 |
|---|---|---|
| **L3 自监督** | 条目在报告后 3 天内的**热度增长**（GitHub star / HN points），或被其他源再次收录 | ✅ 已启用 |
| **L2 显式** | 报告第 6 行 `score: N /5` 的评分（你手动填） | ⏳ 等评分 |
| **L1 隐式** | 报告条目的编号被后续追问引用 | 未实现 |

### 关键设计

**"观察中"不等于"未命中"。** 窗口（3 天）没走完的条目记为 `pending`，**不计入命中率**——
否则刚发布的条目会被一律算作失败，命中率会被系统性压低。

**可以每天跑，但权重每周才动。** 命中率每天更新，权重受"距上次调整满 7 天"的节奏控制
（`learning.min_days_between_adjust`）。所以它**已经默认挂在每日采集后面**——
直接 `bash bin/radar.sh` 即可，不需要记 `--learn` 这个参数。

**数据不足就明说还差多少**，不出具任何"看起来像结论"的东西。`--status` 的输出：

```
采集天数：digest 2 天 / raw 2 天  2026-09-28 / 2026-09-29
✅ L3 命中率：2/2 天
⏳ 权重自动调整：2/4 天　还差 2 天
⏳ 趋势与月报：2/7 天　还差 5 天
⏳ L2 报告评分：0/3 篇　还差 3 篇
```

**只改配置和记忆，绝不自动改代码。** 权重调整有单周 ±15% 上限、0.4–2.0 上下限、
以及"命中率差异不够大就不动"的死区。每次调整先备份 `state/weights.json.<日期>.bak`，
再追加 `state/changelog.md`（含旧值 → 新值 + 依据），可一键回滚。

**关键词只提案，不自动应用**——加到词表会直接影响精确率，收益不确定时不动它。
候选新词与"连续零命中关键词"都写进学习报告供你判断。

### 怎么给报告打分

**位置**：报告文件的**第 6 行**，也就是 `reports/<日期>.md` 里那一行。

```bash
# 直接用编辑器打开，改第 6 行即可
vim reports/2026-09-29.md
```

改动前（模板原样）：

```markdown
score: __ /5    note: __________
```

改动后（把 `__` 换成 1–5 的数字，`note:` 后面写一句话理由）：

```markdown
score: 4 /5    note: 必看第 2 条比其他源早一天提到
```

**只有这一处**——不需要改任何配置文件、不需要跑额外命令。
下次运行（`bash bin/radar.sh` 会自动带上自学习）就会被采集进 `state/feedback.jsonl`。

#### 能识别与不能识别的写法（实测）

| 写法 | 结果 |
|---|---|
| `score: 4 /5    note: 理由` | ✅ 识别 |
| `score: 4/5` | ✅ 识别（备注留空） |
| `score: 3.5 /5  note: 学习思路太浅` | ✅ 识别（支持小数） |
| `score: 4 / 5 note: 空格多也能识别` | ✅ 识别 |
| `score: __ /5    note: __________` | ⬜ 忽略（未评分，不产生记录） |
| `## score: 4 /5` | ❌ 忽略（行首必须是 `score:`，不能有 `#`） |
| `score：4/5`（全角冒号） | ❌ 忽略 |
| `score: 7 /5` | ❌ 忽略（超出 1–5 范围，当作没填） |

要点：**行首必须是 ASCII 冒号的 `score:`**，分数在 1–5 之间。

#### 填了之后怎么确认被采集到

```bash
node src/learn.mjs --dry-run    # 看输出里的 "L2 已评分报告：N 篇"
node src/learn.mjs              # 真正写入 state/feedback.jsonl
```

学习报告的第三节会列出所有已采集的评分与备注。

#### 一个已修掉的坑

重跑同一天的报告会**覆盖**它，而提示词模板里那行评分永远是空的 `score: __ /5`。
所以填了评分再重跑，评分会被抹掉——更麻烦的是 `feedback.jsonl` 是从报告重建的，
**已记录的反馈会在下次自学习时一起消失**。

现在 `bin/radar.sh` 会在重跑前后自动保留并还原已有评分，并打印
`已保留重跑前的评分：score: 4 /5 ...`。但如果你手动编辑报告后再手动覆盖，仍需自己留意。

### 产物

| 路径 | 内容 |
|---|---|
| `reports/_learn/<日期>.md` | 学习报告（数据充足性 / 命中率表 / 反馈 / 权重变化 / 关键词提案） |
| `state/feedback.jsonl` | L2 评分（每次运行整体重建，与报告保持一致） |
| `state/weights.json` | 源权重（被 `src/score.mjs` 读取并参与打分） |
| `state/weights.json.<日期>.bak` | 调参前备份 |
| `state/changelog.md` | 审计日志（旧值 → 新值 + 依据 + 回滚命令） |

## 架构

```
bin/radar.sh
  ├─ 1. node src/run-daily.mjs     采集 → 规范化 → 去重成事件簇 → 打分 → digest   （零 LLM）
  ├─ 2. dsh --profile headless     读 digest + 检索知识库 + 近 7 日报告 → 写报告   （唯一用 LLM 的环节）
  ├─ 3. node src/check-urls.mjs    校验报告链接（只删 dead，不误杀链抖动）
  └─ 4. node src/learn.mjs         自学习：命中率回看 → 调权 → 审计        （零 LLM，--learn 时执行）
```

**为什么把采集和思考拆开**：让代码负责"每天一定发生"（可靠、可复现、零成本），
让 Agent 负责"一定被读懂"（理解、关联、生成思路）。

## 数据源（22 个）

> 其中 **3 个走官方 API**（GitHub / dev.to / 掘金），因为它们能翻页且带热度指标；
> 其余走 RSS 或 HTML 解析。

按类型分四组。`闸门` 一列见下方说明。

| 组 | 源 | 抓法 | 闸门 | 热度信号 |
|---|---|---|---|---|
| 开源/社区 | GitHub | 最近 7 天创建、按 star 降序（两条查询） | anchor | star 增速 |
| | Hacker News | Algolia API，5 组关键词，points > 25 | anchor | points |
| | dev.to (agents) | **官方 API**（100 条/48h，带互动数） | anchor | 互动数 ❤+💬 |
| | 掘金 | **官方 API**（`sort_type=300` 最新流 + 翻页，100 条/42h） | anchor | 互动数 👍+💬 |
| 学术 | arXiv | cs.AI / cs.CL / cs.MA，摘要锚点 | anchor | 跨分类数 + 录用背书 |
| 厂商官方 | Anthropic News | HTML 列表页解析（无 RSS） | topic（标题） | — |
| | OpenAI News | RSS | topic（标题） | — |
| | Google DeepMind | RSS | topic（标题） | — |
| 工程媒体 | InfoQ 中文 | RSS | anchor | — |
| | InfoQ English | RSS | anchor | — |
| | 量子位 | RSS | anchor | — |
| | 雷峰网 | RSS | anchor | — |
| | 极客公园 | RSS | anchor（标题+摘要） | — |
| | 虎嗅 | RSS（独立子域 `rss.huxiu.com`） | anchor（标题+摘要） | — |
| | 钛媒体 | RSS（正文在 `content:encoded`） | anchor（标题+摘要） | — |
| **商业/创业** | TechCrunch | RSS | topic（标题） | — |
| | The Information | RSS（付费媒体，只有标题导语） | topic（标题） | — |
| | SaaStr | RSS | topic（标题） | — |
| | The Neuron | RSS | topic（标题） | — |
| | Trends.vc | RSS | topic（标题） | — |
| | Lenny's Newsletter | RSS | topic（标题） | — |
| | 人人都是产品经理 | RSS | topic（标题） | — |

**源码选择**：掘金有可用的内部 API（`api.juejin.cn` 的 `recommend_cate_feed`），
实测返回**几个月前的推荐流**（5 月、7 月的标题党内容）。官方 RSS 是 2 小时内的时序流，
因此用 RSS 而非 API。

**社区源限流**：`diversity.per_source_override` 对 dev.to 与掘金各限 2 条——
UGC 平台条目同质化程度高（实测 dev.to 单日 5 条里 4 条同主题），不该与研究类源占同样多席位。

**两档闸门**：
- `anchor` —— 标题/摘要须出现 Agent 语境锚点。用于内容混杂的批量源。
- `topic` —— **标题**须命中主题簇。用于厂商源与商业源：它们标题常不含 "agent"
  （如 "Anthropic's prospectus details losses"），但也不能免检，
  否则客户案例（"某客户降本 78%"）会白占席位。

**11 个主题簇**：框架/运行时、协议/互操作、上下文工程、工具调用、规划推理、多智能体、
评测可观测、安全护栏、自进化 —— 以上偏技术；**AI 商业化、一人创业/独立开发** —— 偏商业。

**实测淘汰的源**（记录在案，避免重复尝试）：

| 源 | 实测结果 |
|---|---|
| IT之家 | RSS 有效，但最新 30 条全是手机/汽车/家电/游戏，Agent 相关为 0 |
| Google AI Blog | RSS 有效，但 10/10 是企业宣传 |
| 36氪 | `/feed` 间歇性返回反爬壳页 |
| 机器之心 | `/rss` 已废弃为 HTML，首页是 3.3KB JS 空壳 |
| 博客园 | `/rss` 返回 0 条 |
| 少数派 | 消费数码为主，Agent 密度低 |
| lobste.rs | `/t/ai.rss` 偏通用 ML 评论，Agent 垂直密度低 |
| 虎嗅主站 | `www.huxiu.com/rss/`、`/feed` 全部 404（**feed 在独立子域，见上表**） |
| InfoQ 英文其他栏目 | 与主 feed 内容重复 |
| Product Hunt | feed 有效但 35 条里 0 条过闸门（标题只有产品名+一句 tagline），且不含点赞数据无法判断哪个发布值得看 |
| Indie Hackers / 创业邦 / a16z / Ben's Bites / Starter Story | 无可用 feed（404） |
| Reddit r/SaaS、r/indiehackers | 本机网络不可达 |
| The Bootstrapped Founder | feed 有效但最新文章是 2026-04-03，已停更 5 个月 |
| 其他 | InfoQ 451 (实为 UA 问题，已解决) / 开源中国 403 / SegmentFault 410 / V2EX 不可达 / HuggingFace 不可达 / RSSHub 不可达 |

> 接源踩坑一：`infoq.cn` 对 curl 默认 UA（`curl/8.x`）返回 **451 Unavailable For Legal Reasons**，
> 一度被误判为整站封禁；换成任意自定义 UA 即 200。**探测源时必须用与生产代码一致的请求头。**
>
> 接源踩坑三：**必须读 `<content:encoded>`。** 钛媒体的 `<description>` 只有 34 字符（占位），
> 正文在 `<content:encoded>`（5900+ 字符）里。原来的适配器只读 `description`/`summary`/`content`，
> 导致它的"摘要"恒为空——闸门永远拦下它、报告里也没有可读内容。这是 WordPress 系 feed 的
> 标准字段，中文媒体大量使用。修复后钛媒体 0→3 条、极客公园 4→18 条、虎嗅 2→10 条。
>
> 反向案例：**InfoQ 中文的摘要是故意截断的**（内容就是"点击查看原文>"7 个字符），
> 这是源本身的策略而非适配器问题，只能依赖标题，报告里无法引用其正文。
>
> 接源踩坑二：**8 条样本不足以判断一个源的内容分布。** 掘金最初被判为"内容是 Flutter/MySQL
> 通用开发、与 Agent 无关"并淘汰——那是只看 8 条得出的结论。扩到全部 20 条后发现
> Agent 相关内容占 6/20（"隔离内网下 AI Agent 工程实战"、"走向 Memory OS：企业私有化 Agent
> 设计与实现"等），判断有误，已更正并接入。

## 目录

```
config/    topics.yml（9 个主题簇 + 排除规则）· sources.yml · profile.yml（打分 / 多样性 / 自学习参数）
src/       采集与处理链（Node ESM，零第三方依赖）
bin/       radar.sh 手动入口
prompts/   daily-radar.md —— headless Agent 的任务提示词
reports/_learn/  自学习报告
kb/        知识库：notes/*.md 卡片 + index.json（BM25）
state/     weights.json（源权重）· feedback.jsonl（L2 评分）· changelog.md（调参审计）
docs/      方案文档
```

## 设计要点（踩过的坑）

1. **GitHub 搜索 API 每条查询最多 5 个 OR 运算符**，`in:name,description` 下带引号的多词短语匹配不到结果。
2. **GitHub 查询窗口 2 天 → 7 天**：2 天窗口 40 个席位有 29 个被刷仓库的组织占据，7 天窗口能捞出 1400★ 级项目。
3. **arXiv 的 `all:"agent"` 会命中多机器人/UAV 语境**，改用摘要锚点短语，并加正则排除区分 MARL 与 LLM 多智能体。
4. **关键词分必须绝对化**，用批内最大值归一会让弱批次集体满分，使 `min_score` 失效。
5. **本机链路抖动明显**：同一链接可能两次失败第三次成功，因此"连接失败"绝不能当死链。
6. **正则写窄会漏放**：排除词 `/robotic/` 匹配不到 `robot`/`robots`，
   导致多机器人避障论文（摘要首句 "a team of robots moves"）混进榜首；已改为 `\brobot(s|ic|ics)?\b`。
7. **社区源需要单独限流**：dev.to 单日 5 条里 4 条都是"agent + 记忆"，其中两条实质是同一作者讲同一个项目。
   已加 `diversity.per_source_override`（dev.to 限 2 条）。标题相似度去重接不住"换标题的同类内容"。
8. **等权时源权重（0.35）不参与区分**，arXiv 初始权重设为 0.8（新预印本作为重要性证据弱于高星项目/高分讨论）。
9. **词边界匹配会漏掉全部驼峰复合词**：在 `toLowerCase()` 后的文本上做 `\b` 匹配，
   `SquidAgent` / `AgentEvolver` / `AgentCore` / `MemoryAgentBench` / `MCPServer` /
   `LLMProxy` / `RAGFlow` 一个都匹配不到——而这类命名在 AI 项目里极其常见。
   已加 `normalizeForMatch()`：在驼峰边界插入空格后再匹配。
   ⚠️ 修这个时**必须保留含数字的名称**：早先把"数字→大写"也当边界，把 `A2A` 拆成了 `a2 a`。
10. **领域正则不能看正文**：`robot` / `swarm` 之类只应判定标题。
   实测 `VeriFine` 因正文一句 "driving and robot navigation tasks" 被误杀；
   `Agent Job Boards` 更极端——命中的是正文里恰佩克的一句引文
   （"One Robot can replace two and a half workmen."）。
11. **API 的排序参数决定内容质量**：掘金的 `sort_type=200`（推荐流）返回几个月前的标题党内容，
   而 `sort_type=300`（最新流）返回当天文章。我最初用 200 测了一次就判定"API 不可用"，
   属参数用错——**同一接口换个参数，结论完全相反**。
12. **`fetchWithRetry` 曾静默丢弃 method/body**：只转发 headers/signal/redirect，
    导致 `postJson` 实际发出 GET（掘金返回 `err_no=2`）。新增 POST 类适配器时必须先验证这一点。
13. **feed 会把时区标错**：InfoQ 中文的 `pubDate` 标 `GMT`、实际是北京时间，
   导致全部条目时间晚 8 小时落在"未来"，而新鲜度公式遇负 age 会被 clamp 成**满分**，
   该源因此拿到系统性优势。已加通用修正机制（`timestamp_zone`）**与自动检测**：
   任何源出现未来时间戳都会告警并给出修正建议。
14. **RSS 只给最新 N 条，API 往往能翻页**：dev.to 的 RSS 是 12 条/0.4 小时窗口，
    官方 API 是 100 条/48 小时——**约 137 倍差距**。且 API 带互动数，
    使 dev.to 成为第三个可被 L3 命中率评估的源。
15. **"取最新 N 条"会系统性漏内容**：arXiv 取 60 条只覆盖 5.5 小时，而匹配条件的论文
    约 115–260 条/天——每天采集一次漏掉约 77%。改用 `submittedDate:[…]` 日期区间查询后
    变为 328 条覆盖 59.4 小时。
16. **同日重跑是覆盖而非累积**：原来一天跑 3 次也只有最后一次的候选留下，
    等于"提高采集频率"这条路被堵死。已加 `data/pool/<日期>.json` 候选池，
    每次采集并入池子、对整池重算，并记录每轮新增数。
17. **arXiv 没有热度信号**，但 `<arxiv:comment>` 里常带录用信息（60 条中 12 条），采集层已提取为 `venue` 并加分。
18. **配置键名驼峰/下划线不一致会静默失效**：`max_per_source` 因与代码里的 `maxPerSource` 对不上，
   默认成 `Infinity`，**多样性上限写了却从未生效**。已修复并改为硬约束（不回填凑数）。
19. **中文源与短标题条目需要裸词 `agent`**：主题簇原先只有多词短语，导致它们 `kw` 恒为 0、
   结构性落榜。已补 `agent` / `agents` / `agentic` / `智能体`。
20. **失败源整轮结束后重试**：本机链路抖动明显（blog.google 三次里失败两次），
    分轮重试显著提高"每天一定采集到"的概率。

完整实施记录见 [`docs/M1-实施记录.md`](docs/M1-实施记录.md) 与 [`docs/M2-实施记录.md`](docs/M2-实施记录.md)。

## 下一步

- **M3**：调度自动化（本机无 crontab / systemd —— 需常驻守护进程，届时确认）
  - 有了同日累积后，M3 的价值更大了：**采集可高频、报告仍每天一次**
  - 建议顺带加两件事：采集的**全局时间预算**（防链路变慢时无上界地卡住），
    以及 digest **原子写入**（防中断留下残缺文件）
- ~~**M4**：自学习闭环~~ ✅ 已实现（L1 隐式反馈未实现，其余三块就绪）

M2 遗留（记录在案，非遗漏）：
- 「连续 3 天无重复」机制已就绪但需 3 个真实自然日才能验证
- 厂商**模型发布**（`Introducing GPT-6 Sol and Luna` 等）会被主题闸门滤掉——这是
  "聚焦 Agent 开发"的直接代价；若需要应新增独立板块，而非放宽闸门
