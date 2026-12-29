# 跨会话长期记忆（dsh-long-term-memory）

## 它做什么

把"用户偏好 / 约定 / 项目事实"这类跨会话事实沉淀到本地 SQLite，用本地 bge-m3
的 ONNX 向量做语义去重与检索。agent 按需检索、用完回执，不注入每轮画像、不把
整个记忆库塞进上下文。使用规则由详情页「安装 / 更新规则」写入 `~/.dsh/AGENTS.md`，
agent 才会主动检索（否则功能等于无效）。

**证据分级（双向 hits）**：普通写入为 weak（hits=0，30 天 TTL）；`memory_add(explicit:true)`
直接写永久 strong。被召回且回答实际引用/转述时用 `memory_used` 回执，hits+1（0→1→2→3）
并刷新 TTL；TTL 到期未被召回 hits-1（3→2→1→0），降到 0 直接快照删除。hits=3 升永久
strong（`expires_at IS NULL`，无 TTL）；过时或超上限降级的 strong 带 60 天 TTL，仍按同样
规则衰减，当前无公开的手动设 TTL 接口。永久记忆上限默认 50（50/100/200 可配），剩 5 条时
详情页提醒手动清理，新写入超限则降级为 60 天 TTL strong 并告警，不自动删除旧记忆。
存量 TTL 不改。

## 工具

| 工具 | 用途 |
|---|---|
| `memory_add` | 记住一条事实（自动去重；矛盾保留较新的一条；返回 evidence/hits） |
| `memory_search` | 语义检索；每条结果附 evidence/adopted；无命中返回"未找到相关记忆"提示而不是空数组 |
| `memory_used` | 回执：本轮回答引用/转述了召回条目内容时传 ids 累计采纳次数（满 3 升级 strong；仅检索到但未引用不要回执） |
| `memory_update` | 按 id 改内容（"之前那条改成 Y"） |
| `memory_delete` | 按 id 删除（留快照） |
| `rules_install` / `rules_check`（内部） | 安装/检查 AGENTS.md 使用规则（详情页按钮触发） |
| `list`（内部） | 分页列出活跃记忆（详情页「记忆管理后台」用） |
| `delete`（内部） | 按 id 删除，route 强制 `confirm:true` + 前端二次确认弹窗，写快照可回滚 |
| `snapshots`（内部） | 列出最近 20 份可回滚快照（只读 GET；含原因/条数/时间，不含 payload） |
| `restore`（内部） | 从快照恢复，route 强制 `confirm:true` + 前端二次确认弹窗；按快照 ID 覆盖回整行 |
| `ingest`（内部） | 从会话日志抽取事实入库（自动回填用，不直接暴露给模型） |
| `sweep`（内部） | 证据分级清理：淘汰过期 weak 与超上限 weak，写快照；宿主每 24h 自动跑 |

## 存储

- 数据库：`~/.dsh/long-term-memory/memories.sqlite`（可用 `dbPath` 配置）
- 向量模型：`python/models/bge-m3`（bge-m3 ONNX，2.13GB，**不入库**，下载方式见 README）
  可用 `modelPath` 或 `MEMORY_MODEL_DIR` 指向别处
- 核心引擎 `python/memory_store.py` 已随本仓库自包含（SQLite + embedding + 去重 + 快照），
  插件只做 CLI 包装与 DSH 注册。

## 自动回填

详情页开关打开后，调度器从 DSH 会话日志（`~/.dsh/sessions/**/session.v4.jsonl.zstd`）
增量抽取长期事实：watermark 用日志行全局递增 seq，存在 `checkpoint_state.json`，
崩溃后接着上次位置继续、不重复抽取。每轮最多处理 `maxSessionsPerRun` 个会话、
每会话最多取 `checkpointBatchSize` 条，摊薄 LLM 账单。

- 触发：turn/end 与 agent 空闲后 debounce `checkpointDebounceSeconds` 秒；
  另有 `checkpointIntervalMinutes` 定时兜底；插件启动 15 秒后跑首轮。
- 详情页状态面板显示：记忆条数、快照数、上次回填时间、最近 5 条事实，
  以及开关。切换开关即时生效（无需重启插件）。
- 详情页「快照回滚」区：加载最近 20 份快照，点「恢复」经二次确认弹窗后按快照 ID
  覆盖回整行。恢复语义=`INSERT OR REPLACE`：已删的恢复、被改的还原；**该次变更新增的
  记忆不在快照里，不会自动删除，需在管理后台手动清理**。写路径只带 `snapshot_id`
  + `confirm:true`，route 独立校验 ID 格式（与删除同口径）与二次确认，非法输入 400 拒绝。
- 开关默认 `true`；开启后「抽取事实/模糊判定」会调用 LLM（默认走 DSH 宿主桥接，
  也可配自带 API key），产生费用；可在详情页一键关闭。
- 积压全量补扫：最后一次活动满 `checkpointBackfillIdleSeconds`（默认 180 秒）后触发，
  持续空闲则每 `idleSecs` 复查一轮（有新活动会清除重建计时，无相位漂移），
  与实时通道**共用** `checkpointBackfillDailyBudget`（默认 4000 条/日，UTC 日历日）预算，
  每轮最多 `checkpointBackfillSessions`（默认 5）个会话 × `checkpointBatchSize` 条。
  **从编号 1 正序补齐**：实时通道与补扫都从会话首条开始按 seq 正序推进 watermark，
  用户陈述与助手总结均纳入抽取（工具输出不在日志内）；预算截断时 watermark 停在已摄入
  的最后一条 seq，不跳过未摄入部分；补扫按日志 mtime 正序、最旧优先，实时通道按 mtime 倒序。
  详情页状态接口的 `lastBackfill` 返回上次补扫结果与跳过原因（`no-pending`/
   `running`/`budget-exhausted`/`disabled`/`probe-error`），便于区分「未触发」与「调用失败」。

## 配置（bundle config）

| 键 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | 自动探测 | Python 可执行文件；留空则依次试环境变量 `MEMORY_PYTHON`、PATH 上的 `python`/`python3` |
| `dbPath` | `~/.dsh/long-term-memory/memories.sqlite` | 数据库路径 |
| `provider` | `onnx` | `onnx`（默认，进程内）或 `ollama`（走 localhost:11434，需本机装 Ollama） |
| `minScore` | `0.55` | 检索最低相似度，实测 0.55 能挡住无关查询 |
| `topK` | `5` | 检索返回条数 |
| `userId` | `default` | 跨会话隔离主键 |
| `permanentLimit` | `50` | 永久记忆上限（50/100/200 三档） |
| `rulesPath` | 空（= `~/.dsh/AGENTS.md`） | AGENTS.md 使用规则安装路径 |
| `autoIngest` | `true` | 自动回填开关（默认开启，详情页可切） |
| `modelPath` | 自动探测 | bge-m3 ONNX 模型目录 |
| `checkpointBatchSize` / `maxSessionsPerRun` | `40` / `3` | 每轮抽取成本上限 |
| `checkpointIntervalMinutes` / `checkpointDebounceSeconds` | `30` / `20` | 定时兜底 / 触发合并延迟 |
| `checkpointBackfillIdleSeconds` / `checkpointBackfillSessions` / `checkpointBackfillDailyBudget` | `180` / `5` / `4000` | 活动后单次延时 / 每轮最多会话数 / 实时与补扫共用的每日条数预算（UTC 日界） |
| `llmBackend` / `llmModel` | `host` / `hy4flash` | `host`=宿主桥接（无需 key），模型由详情页下拉从宿主目录选择、不跟随宿主默认自动切换；`custom`=自带服务 |
| `llmBaseUrl` / `llmApiFormat` | 空 / `openai` | 仅 custom：基址与格式（`openai` / `anthropic`） |
| `apiKeyEnv` / `apiKeyCred` | 空 | 仅 custom：key 的环境变量名或凭据文件键名（不写 key 本体） |
| `similarThreshold` / `fuzzyLow` | `0.85` / `0.75` | 去重分档：`>0.85` 判重复；`[0.75,0.85]` 调 LLM 判定；`<0.75` 新增 |
| `llmMergeMaxTokens` | `600` | 融合输出预算 |

## 隐私

embedding 走本机（ONNX 模型或本地 Ollama），数据库落本机磁盘。不开启自动回填时常规 CLI
命令不联网；但 `memory_add` 落入 `[fuzzyLow, similarThreshold]` 模糊区时仍会调用 LLM 判定。
开启自动回填后，抽取/判定两步调用 LLM：默认走 DSH 宿主桥接（有随机 token 鉴权），
或配自带 API key（`custom`，只写引用名现场读取），发送近期会话文本片段。
