# @watermelcn/dsh-long-term-memory

**Cross-session long-term memory for DeepSeek Harness — local bge-m3 ONNX embeddings + SQLite.
No external memory service, no API key required.**

把「用户偏好 / 约定 / 项目事实」这类跨会话事实沉淀到本地 SQLite，用本地 bge-m3
的 ONNX 向量做语义去重与检索；agent 按需检索、用完回执，不把整个记忆库塞进上下文。
可选自动回填：从 DSH 会话日志增量抽取长期事实（默认关闭）。

## 快速开始（3 步）

1. **安装 bundle**：DSH 插件页安装 `@watermelcn/dsh-long-term-memory`，或开发期
   `plugin_manager install_bundle` 指向本目录。
2. **装使用规则**（必做）：插件详情页点「安装 / 更新规则」，把 `memory_search` 引导写入
   `~/.dsh/AGENTS.md`——不装规则，agent 不会主动检索，功能等于无效。
3. **准备 embedding**：默认 ONNX 路线，从 [ModelScope BAAI/bge-m3](https://www.modelscope.cn/models/BAAI/bge-m3)
   下载 ONNX 权重放到 `python/models/bge-m3/`（见下方「模型与 Embedding 后端」）。

License: [MIT](./LICENSE) — Copyright (c) 2026 Watermelcn.

## GitHub 用户安装后：集成 AGENTS.md（必做）

记忆功能依赖 agent **知道去检索**——不写使用规则，agent 不会主动调用 `memory_search`，
功能等于无效。安装后二选一：

1. **一键安装（推荐）**：打开插件详情页，点「安装 / 更新规则」。插件会把
   `AGENTS-SNIPPET.md` 的内容写入 `~/.dsh/AGENTS.md`（带哨兵标记、幂等、自动备份 `.bak-stage42-rules`）。
2. **手动集成**：把本仓库 `AGENTS-SNIPPET.md` 里两个哨兵之间的内容复制到你自己的
   `AGENTS.md`（全局或项目级均可）。仓库升级后规则有变化，重新复制或点一键更新即可。

规则段落用 `<!-- dsh-long-term-memory:rules-begin -->` / `:rules-end -->` 包裹，重复安装只替换
标记之间的内容，不动你手写的其他规则。

## 记忆管理后台（手动清理）

插件详情页底部有「记忆管理后台」：分页列出活跃记忆（可按「仅永久记忆」筛选），每条
带「删除」按钮。点删除会先弹出确认框显示完整内容，**必须再点「确认删除」才会真正删除**
（后端 route 也强制 `confirm:true`，杜绝误触/误调）。删除会写快照，可回滚。
永久记忆达上限的提醒就是让你来这里手动清理的。

旁边的「快照回滚」区可加载最近 20 份快照并逐份恢复：点「恢复」经二次确认后按快照
ID 覆盖回整行，已删的恢复、被改的还原；该次变更新增的记忆不在快照里，需手动清理。
恢复 route 同样强制 `confirm:true` 与 ID 格式校验。

## 目录结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：5 个记忆工具 + 自动回填调度 + 证据分级清理 + 配置面板路由（含规则安装） |
| `client.js` | Client 半：插件详情页的开关与状态面板（`plugins.bundle.config` slot） |
| `checkpoint.js` | 增量调度器：解压会话日志、按全局 seq 增量抽取、控制每轮成本 |
| `python/cli.py` | 一行 JSON 进、一行 JSON 出的 CLI（add/search/update/delete/list/ingest/memory_used/sweep/status/rules_check/rules_install） |
| `python/memory_store.py` | 核心存储引擎（本仓库自包含，含 weak/strong 分级与 TTL 淘汰） |
| `python/llm_client.py` | LLM 客户端（默认经宿主桥接跑 hy4flash；`custom` 支持 openai / anthropic 两种 API 格式） |
| `cordis.patch.yml` | bundle 注册片段 + 默认配置 |

## 依赖（环境准备）

- **Python 3.10+**（开发机用 3.14）。
- **Embedding 后端二选一**（见下节）：
  - `onnx`（默认，推荐）：pip 装 `onnxruntime numpy tokenizers`，模型放本地。
  - `ollama`（备选）：本机装 Ollama 并导入 bge-m3 GGUF，无需 pip 装 onnxruntime。
- 自动回填额外需要：DSH 会话日志（`~/.dsh/sessions/**/session.v4.jsonl.zstd`），
  以及一个可用的 LLM 后端（二选一，见下节）。不开启自动回填时不需要 LLM。

## LLM 后端（二选一）

自动回填的「抽取事实」与「模糊判定」两步要调 LLM。两种后端：

| `llmBackend` | 说明 | 需要的凭据 |
|---|---|---|
| `host`（默认） | **即 workbuddy 桥接通道**：复用 DSH 自身的模型订阅（provider=workbuddy，默认 hy4flash）。插件用 `ctx.get("llm")` 调用，Python 子进程回调宿主本地桥接路由（随机 token 鉴权），**无需任何额外 API key**。模型 id 由 `llmModel` 配置。 | 无（用 DSH 已有订阅） |
| `custom` | 用户自带服务，支持两种 API 格式（由 `llmApiFormat` 选择）：**openai**（`chat/completions`，Bearer）适用 DeepSeek / OpenAI(ChatGPT) / Azure / vLLM / 本地 Ollama；**anthropic**（`/v1/messages`，x-api-key + anthropic-version）适用 Anthropic / MiniMax 等兼容端点或类 workbuddy 的网关注入点。 | 你自己的 key |

`custom` 用法（key 本体**不写进配置、不进日志**，只写引用名）：

```yaml
# OpenAI 兼容格式（DeepSeek 示例）
llmBackend: custom
llmApiFormat: openai
llmBaseUrl: https://api.deepseek.com       # 也可 https://api.openai.com/v1 等
llmModel: deepseek-chat                    # 该服务上的模型 id
apiKeyEnv: DEEPSEEK_API_KEY                # 方式一：key 所在的环境变量名
# apiKeyCred: DEEPSEEK_PSO_API_KEY         # 方式二：~/.dsh/.credentials.yaml 里的键名（二选一）
```
```yaml
# Anthropic messages 格式（MiniMax / Anthropic 示例）
llmBackend: custom
llmApiFormat: anthropic
llmBaseUrl: https://api.minimax.cn/anthropic  # 拼出 .../v1/messages
llmModel: MiniMax-M3.1-Flash
apiKeyEnv: MINIMAX_API_KEY
```

Python 侧读取顺序：`MEMORY_LLM_API_KEY` 环境变量 → `apiKeyEnv` 指向的环境变量 →
`apiKeyCred` 指向的凭据文件键；现场读取、不回显。若只需一次性测试，也可直接设
`MEMORY_LLM_API_KEY`，而不改任何配置文件。

## 模型与 Embedding 后端（二选一）

插件支持两种本地 embedding 后端，向量维度一致（1024），索引可跨后端复用；
切换只需改配置 `provider`，不用重建记忆库。

### 方案 A：ONNX（默认，推荐）

本机实测 4 条短文本约 0.13s，进程内运行、无常驻服务。模型约 2.13GB，
**按惯例不放进 Git 仓库**。获取方式：

1. 从 ModelScope 下载 BAAI/bge-m3 的 ONNX 版，放到
   `python/models/bge-m3/`（须含 `model.onnx`、`model.onnx_data`、`tokenizer.json`）：
   ```
   https://www.modelscope.cn/models/BAAI/bge-m3
   ```
   （模型 onnx 子目录下的 `model.onnx` / `model.onnx_data` 与根目录的 `tokenizer.json`。）
2. 或把模型放在任意位置，通过配置 `modelPath` 指向该目录；也可用环境变量
   `MEMORY_MODEL_DIR` 指定。插件按「配置 → 本仓库 python/models/bge-m3」的顺序探测。

### 方案 B：Ollama（备选）

适合本机已经装了 Ollama、不想再下 2GB ONNX 权重的用户。配置 `provider: ollama`，
后端走 `http://localhost:11434/api/embed`，默认模型名 `bge-m3-gguf`。

1. 安装 Ollama：https://ollama.com/download
2. 官方模型库里的 bge-m3：https://ollama.com/library/bge-m3
   （`ollama pull bge-m3` 走官方源可能很慢；下面的 GGUF + create 更快。）
3. 更快的导入方式——从 ModelScope 下 GGUF，再用 `ollama create` 导入：
   ```
   https://www.modelscope.cn/models/gpustack/bge-m3-GGUF
   ```
   选 `bge-m3-Q4_K_M.gguf`（约 418MB），写 `Modelfile`：
   ```
   FROM <下载路径>/bge-m3-Q4_K_M.gguf
   PARAMETER num_ctx 8192
   ```
   然后 `ollama create bge-m3-gguf -f Modelfile`。模型名需与配置 `ollamaModel`
   （默认 `bge-m3-gguf`）一致；若不同，在 bundle config 里改 `ollamaModel`。

若以后发布到 GitHub，大权重文件可用 Git LFS 或附下载脚本，不要把模型直接提交进仓库；
Ollama 路线则完全不需要在仓库里放模型。

## 安装

从 DSH 插件页安装本 bundle（或开发期 `plugin_manager install_bundle` 指向本目录）。
装好后可在「左侧栏 → 插件 → 跨会话长期记忆」详情页看到状态面板与自动回填开关。

## 配置（详情页或 bundle config）

| 键 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | 自动探测 | Python 可执行文件；留空依次试 `MEMORY_PYTHON`、PATH 上的 python |
| `dbPath` | `~/.dsh/long-term-memory/memories.sqlite` | 数据库路径 |
| `provider` | `onnx` | `onnx`（默认，进程内）或 `ollama`（走 localhost:11434） |
| `modelPath` | 自动探测 | bge-m3 ONNX 模型目录（仅 `provider=onnx` 用） |
| `ollamaModel` | `bge-m3-gguf` | Ollama 模型名（仅 `provider=ollama` 用） |
| `minScore` | `0.55` | 检索最低相似度（实测能挡住无关查询） |
| `topK` | `5` | 检索返回条数 |
| `userId` | `default` | 跨会话隔离主键 |
| `permanentLimit` | `30` | 永久记忆上限：30 / 50 / 100 三档 |
| `rulesPath` | 空（= `~/.dsh/AGENTS.md`） | 使用规则安装路径（详情页一键安装） |
| `autoIngest` | `false` | 自动回填开关（详情页可切；开启会产生 LLM 费用） |
| `checkpointBatchSize` | `40` | 每个会话每轮最多抽取的消息数 |
| `maxSessionsPerRun` | `3` | 每轮最多处理几个会话（摊薄账单） |
| `checkpointIntervalMinutes` | `30` | 定时兜底周期 |
| `checkpointDebounceSeconds` | `20` | turn/end 后合并触发延迟 |
| `llmBackend` | `host` | `host`（默认，workbuddy 桥接无需 key）/ `custom`（用户自带服务） |
| `llmModel` | `hy4flash` | 宿主 workbuddy 通道模型 id；`custom` 下改为该服务的模型（如 `deepseek-chat`） |
| `llmBaseUrl` | 空 | 仅 `custom`：API 基址（`openai` 拼 `/chat/completions`，`anthropic` 拼 `/v1/messages`） |
| `llmApiFormat` | `openai` | 仅 `custom`：`openai`（chat/completions，Bearer）或 `anthropic`（/v1/messages，x-api-key） |
| `apiKeyEnv` | 空 | 仅 `custom`：API key 所在环境变量名（不写 key 本体） |
| `apiKeyCred` | 空 | 仅 `custom`：`~/.dsh/.credentials.yaml` 中 key 的键名（与 `apiKeyEnv` 二选一） |
| `llmExtractMaxTokens` | `2500` | 抽取输出预算（thinking 会占用，需留余量） |
| `llmJudgeMaxTokens` | `64` | 判定输出预算（16 会被 thinking 吃光） |

## 证据分级与生命周期（原理）

每条记忆首次写入为弱证据（weak，hits=0，15 天有效期）；被 `memory_search` 召回且本轮
回答实际引用/转述时通过 `memory_used` 回执，hits+1 并刷新有效期（15 天）；累计 3 次
升级为强证据（strong，hits 保留累计值、不再衰减/删除，仅告警）。未召回则 hits 逐次
递减（3→2→1→0），hits=0 且过期时清理；strong 条目可手动设 TTL 后自然淘汰。no-op 的
TTL 不改存量；永久记忆上限默认 30（可在 30/50/100 中选），临近上限（剩 5 条）在详情页
提醒手动清理，不自动删除；超出上限的新永久记忆不会被拒绝，而是降级为 60 天 TTL 的强证据。

## 隐私

embedding 走本机（ONNX 模型或本地 Ollama 服务）、数据库落本机磁盘；不开启自动回填时 CLI 完全不联网。
开启自动回填后，仅「抽取事实」与「模糊判定」两步调用 LLM：默认走**宿主桥接
（workbuddy 通道）**，由 DSH 用自身订阅跑 hy4flash，桥接路由有启动随机 token 鉴权，
插件与 Python 子进程都不持有 API key，发送的是会话近期文本片段。切
`llmBackend: custom` 才使用外部服务，用你自己的 key（只写引用名，现场读取不回显）。

两个本地路由都做了鉴权：状态/配置路由校验 Origin 的协议、主机名与端口与宿主一致（非法 Origin 返回 403；无 Origin 的本地子进程直连不受此限），
LLM 桥接路由必须带启动随机 token（缺失返回 401），防止本机其他进程盗用订阅额度或改配置。

详细用法见 `docs/DETAIL.md`。
