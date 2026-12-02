# 跨会话长期记忆（dsh-long-term-memory）

## 它做什么

把"用户偏好 / 约定 / 待确认"这类跨会话事实沉淀到本地 SQLite，用本地 bge-m3
的 ONNX 向量做语义去重与检索。画像纲要每轮随系统提示注入，细节按需检索，
不把整个记忆库塞进上下文。

**证据分级**：首次写入为 weak（hits=0，14 天有效期）；本轮回答引用/转述了某条被召回的记忆时用
`memory_used` 回执、或同一事实被再次提及，hits+1 并刷新有效期；累计 3 次升级
strong（永久保留）。weak 过期或超 1000 上限时淘汰并写快照，strong 超限只告警。

## 工具

| 工具 | 用途 |
|---|---|
| `memory_add` | 记住一条事实（自动去重；矛盾保留较新的一条；返回 evidence/hits） |
| `memory_search` | 语义检索；每条结果附 evidence/adopted；无命中返回"未找到相关记忆"提示而不是空数组 |
| `memory_used` | 回执：本轮回答引用/转述了召回条目内容时传 ids 累计采纳次数（满 3 升级 strong；仅检索到但未引用不要回执） |
| `memory_update` | 按 id 改内容（"之前那条改成 Y"） |
| `memory_delete` | 按 id 删除（留快照） |
| `profile_get` | 读取画像纲要（通常已随系统提示注入，无需主动调用） |
| `profile_update` | 新增/修改画像条目 |
| `ingest`（内部） | 从会话日志抽取事实入库（自动回填用，不直接暴露给模型） |
| `sweep`（内部） | 证据分级清理：淘汰过期 weak 与超上限 weak，写快照；宿主每 24h 自动跑 |

## 存储

- 数据库：`~/.dsh/long-term-memory/memories.sqlite`（可用 `dbPath` 配置）
- 向量模型：`python/models/bge-m3`（bge-m3 ONNX，2.13GB，**不入库**，下载方式见 README）
  可用 `modelPath` 或 `MEMORY_MODEL_DIR` 指向别处
- 核心引擎 `python/memory_store.py` 已随本仓库自包含（SQLite + embedding + 去重 + 快照），
  插件只做 CLI 包装与 DSH 注册。

## 自动回填（阶段3）

详情页开关打开后，调度器从 DSH 会话日志（`~/.dsh/sessions/**/session.v4.jsonl.zstd`）
增量抽取长期事实：watermark 用日志行全局递增 seq，存在 `checkpoint_state.json`，
崩溃后接着上次位置继续、不重复抽取。每轮最多处理 `maxSessionsPerRun` 个会话、
每会话最多取 `checkpointBatchSize` 条，摊薄 LLM 账单。

- 触发：turn/end 与 agent 空闲后 debounce `checkpointDebounceSeconds` 秒；
  另有 `checkpointIntervalMinutes` 定时兜底；插件启动 15 秒后跑首轮。
- 详情页状态面板显示：记忆条数、快照数、上次回填时间、最近 5 条事实，
  以及开关。切换开关即时生效（无需重启插件）。
- 开关默认 `false`；开启后「抽取事实/模糊判定」会调用 LLM（默认走 DSH 的
  workbuddy 桥接，也可配自带 API key），产生费用。

## 配置（bundle config）

| 键 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | 自动探测 | Python 可执行文件；留空则依次试环境变量 `MEMORY_PYTHON`、PATH 上的 `python`/`python3` |
| `dbPath` | `~/.dsh/long-term-memory/memories.sqlite` | 数据库路径 |
| `provider` | `onnx` | `onnx` 或 `ollama`（Ollama 已卸载，仅留接口兼容） |
| `minScore` | `0.55` | 检索最低相似度，实测 0.55 能挡住无关查询 |
| `topK` | `5` | 检索返回条数 |
| `profileMaxChars` | `1200` | 画像纲要最大字符数 |
| `userId` | `default` | 跨会话隔离主键 |
| `sectionEnabled` | `true` | 是否注入画像 section |
| `sectionOrder` | `500` | section 排序权重 |
| `autoIngest` | `false` | 自动回填开关（详情页可切） |
| `modelPath` | 自动探测 | bge-m3 ONNX 模型目录 |
| `checkpointBatchSize` / `maxSessionsPerRun` | `40` / `3` | 每轮抽取成本上限 |
| `checkpointIntervalMinutes` / `checkpointDebounceSeconds` | `30` / `20` | 定时兜底 / 触发合并延迟 |
| `llmBackend` / `llmModel` | `host` / `hy4flash` | `host`=workbuddy 桥接（无需 key）；`custom`=自带服务 |
| `llmBaseUrl` / `llmApiFormat` | 空 / `openai` | 仅 custom：基址与格式（`openai` / `anthropic`） |
| `apiKeyEnv` / `apiKeyCred` | 空 | 仅 custom：key 的环境变量名或凭据文件键名（不写 key 本体） |

## 隐私

embedding 走本机（ONNX 模型或本地 Ollama），数据库落本机磁盘。不开启自动回填时 Python CLI 不联网。
开启自动回填后，仅抽取/判定两步调用 LLM：默认走 DSH 的 workbuddy 桥接（有随机 token 鉴权），
或配自带 API key（`custom`，只写引用名现场读取），发送近期会话文本片段。
