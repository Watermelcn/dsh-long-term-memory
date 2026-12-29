# @watermelcn/dsh-long-term-memory

**Cross-session long-term memory for DeepSeek Harness — local bge-m3 ONNX embeddings + SQLite.
No external memory service, no API key required.**

把「用户偏好 / 约定 / 项目事实」这类跨会话事实沉淀到本地 SQLite，用本地 bge-m3
的 ONNX 向量做语义去重与检索；agent 按需检索、用完回执，不把整个记忆库塞进上下文。
自动回填：从 DSH 会话日志增量抽取长期事实（默认开启；会调用 LLM 产生费用，可在插件详情页一键关闭）。

License: [MIT](./LICENSE) — Copyright (c) 2026 Watermelcn.

## 设计取舍：安装一次，按需使用

- **安装较重**：首次需要本机 bge-m3 向量模型（完整 ONNX 约 2.13 GB，或 Ollama GGUF 约 418 MB）与 Python 依赖；一次装好后长期复用，不依赖外部记忆服务或 API key。
- **使用轻量**：不在每轮会话注入记忆内容，因而没有每轮固定的记忆 token 开销，也不会因召回结果逐轮变化而主动重写稳定前缀；仅当 agent 按需调用 `memory_search` 时才按返回内容计费（与其他工具输出一样，进入会话历史后若触发上下文压缩，仍按常规计费）。
- **按需检索 + 用完回执**：安装一次使用规则后，agent 在需要过往偏好/约定/事实时检索，回答引用后通过 `memory_used` 回执累计采纳；记忆库再大也不会常驻在每一轮提示词里。
- **本地可治理**：embedding 与数据库都在本机；证据分级、TTL 衰减、永久记忆上限（50 / 100 / 200 三档，详情页可切换）与快照回滚，避免记忆无限膨胀。

## 快速开始

1. **安装 bundle**：在 DSH「插件 → 插件市场」搜索 `Watermelcn/dsh-long-term-memory` 一键安装；
   或在终端执行 `dsh plugin --profile web add github:Watermelcn/dsh-long-term-memory`
   （Desktop 版请走插件市场安装；本仓库仅通过 GitHub 分发，未发布到 npm）。
2. **装使用规则（必做）**：插件详情页点「安装 / 更新规则」，把 `memory_search` 引导写入
   `~/.dsh/AGENTS.md` —— 不装规则，agent 不会主动检索，功能等于无效。
3. **准备依赖与模型**：
   ```bash
   pip install onnxruntime numpy tokenizers
   ```
   从 [ModelScope BAAI/bge-m3](https://www.modelscope.cn/models/BAAI/bge-m3) 下载 ONNX 权重，
   放到 `python/models/bge-m3/`（须含 `model.onnx`、`model.onnx_data`、`tokenizer.json`）。

装好后可在「插件 → 跨会话长期记忆」详情页切换自动回填（默认开启）、永久记忆上限（50 / 100 / 200）并安装使用规则。

## 集成 AGENTS.md（必做）

记忆功能依赖 agent **知道去检索**——不写使用规则，agent 不会主动调用 `memory_search`，
功能等于无效。安装后二选一：

1. **一键安装（推荐）**：打开插件详情页，点「安装 / 更新规则」。插件会把
   `AGENTS-SNIPPET.md` 的内容写入 `~/.dsh/AGENTS.md`（带哨兵标记、幂等、自动备份 `.bak`）。
2. **手动集成**：把本仓库 `AGENTS-SNIPPET.md` 里两个哨兵之间的内容复制到你自己的
   `AGENTS.md`（全局或项目级均可）。仓库升级后规则有变化，重新复制或点一键更新即可。

规则段落用 `<!-- dsh-long-term-memory:rules-begin -->` / `:rules-end -->` 包裹，重复安装只替换
标记之间的内容，不动你手写的其他规则。

## 模型与 Embedding 后端（按体积/精度自选）

插件支持两种本地 embedding 后端，向量维度一致（1024），索引可跨后端复用；
切换只需改配置 `provider`，不用重建记忆库。模型权重不放进 Git 仓库，由你按需选择：

| 方案 | `provider` | 体积 | 精度 / 前提 | 适合谁 |
|---|---|---|---|---|
| **A. 完整 ONNX（默认）** | `onnx` | 约 2.13 GB | bge-m3 fp32，精度最高；进程内运行，无常驻服务，需 `pip install onnxruntime numpy tokenizers` | 追求最佳召回、磁盘充裕 |
| **B. Ollama + GGUF（轻量）** | `ollama` | 约 418 MB（Q4_K_M） | 量化模型向量精度略低于 fp32（无同口径评测，不报具体掉点）；需本机安装并启动 Ollama | 想省 1.7 GB 磁盘、已有 Ollama |

### 方案 A：完整 ONNX

1. 从 ModelScope 下载 BAAI/bge-m3 的 ONNX 版，放到
   `python/models/bge-m3/`（`model.onnx` 子目录下的 `model.onnx` / `model.onnx_data`
   与根目录的 `tokenizer.json`）：
   https://www.modelscope.cn/models/BAAI/bge-m3
2. 或把模型放在任意位置，通过配置 `modelPath` 指向该目录；也可用环境变量
   `MEMORY_MODEL_DIR` 指定。探测顺序：`modelPath` → `MEMORY_MODEL_DIR` → 本仓库 `python/models/bge-m3`。

### 方案 B：Ollama + GGUF（轻量）

配置 `provider: ollama`，后端走 `http://localhost:11434/api/embed`，模型名固定为 `bge-m3-gguf`。

1. 安装 Ollama：https://ollama.com/download
2. 官方模型库里的 bge-m3：https://ollama.com/library/bge-m3
3. 也可从 ModelScope 下 GGUF 再用 `ollama create` 导入：
   https://www.modelscope.cn/models/gpustack/bge-m3-GGUF
   选 `bge-m3-Q4_K_M.gguf`（约 418MB），写 `Modelfile`：
   ```
   FROM <下载路径>/bge-m3-Q4_K_M.gguf
   PARAMETER num_ctx 8192
   ```
   然后 `ollama create bge-m3-gguf -f Modelfile`。

### 模型未就绪时

`provider: onnx` 但未下载权重时，写记忆（`memory_add`）与检索（`memory_search`）会返回
`MODEL_NOT_READY` 及上述修复指引；`status` 路由与只读管理操作（列表 / 删除 / 快照）仍可正常使用。
插件详情页状态中的 `modelReady` 字段可用来确认 ONNX 权重是否就位。

## LLM 后端（自动回填用，二选一）

自动回填的「抽取事实」与「模糊判定」两步要调 LLM。不开启自动回填时不需要 LLM。

| `llmBackend` | 说明 | 需要的凭据 |
|---|---|---|
| `host`（默认） | 复用 DSH 自身的模型订阅（默认 hy4flash）。插件用 `ctx.get("llm")` 调用，Python 子进程回调宿主本地桥接路由（随机 token 鉴权），**无需任何额外 API key**。模型 id 由 `llmModel` 配置。 | 无（用 DSH 已有订阅） |
| `custom` | 用户自带服务，支持 `openai`（`chat/completions`，Bearer）适用 DeepSeek / OpenAI / Azure / vLLM / 本地 Ollama，以及 `anthropic`（`/v1/messages`，x-api-key + anthropic-version）适用 Anthropic / MiniMax 等兼容端点。 | 你自己的 key |

`host` 通道的模型由用户在详情页「插件 LLM 模型」下拉里选择：选项与宿主会话 LLM 选择器同源，
来自 `ctx.llm.listModels("workbuddy")`；保存时后端用 `ctx.llm.isModelInCatalog` 校验，
只接受目录内真实存在的 id，不会随宿主默认模型自动切换，也不扩大桥接路由可用的模型集合。
桥接路由不采信请求体里的 `model`，只用当前 `llmModel`；配置原地更新后立即生效，无需重载插件。
不同模型的计费倍率不同，切换由用户显式选择并自行确认。

`custom` 用法（key 本体**不写进配置、不进日志**，只写引用名）：

```yaml
# OpenAI 兼容格式（DeepSeek 示例）
llmBackend: custom
llmApiFormat: openai
llmBaseUrl: https://api.deepseek.com       # 也可 https://api.openai.com/v1 等
llmModel: deepseek-chat                    # 该服务上的模型 id
apiKeyEnv: MY_DEEPSEEK_API_KEY             # 方式一：key 所在的环境变量名
# apiKeyCred: MY_DEEPSEEK_API_KEY          # 方式二：~/.dsh/.credentials.yaml 里的键名（二选一）
```
```yaml
# Anthropic messages 格式（MiniMax / Anthropic 示例）
llmBackend: custom
llmApiFormat: anthropic
llmBaseUrl: https://api.minimax.cn/anthropic  # 拼出 .../v1/messages
llmModel: MiniMax-M3.1-Flash
apiKeyEnv: MINIMAX_API_KEY
```

密钥解析顺序：

- **插件模式**：宿主侧先读 `apiKeyEnv` 指向的环境变量，再读 `apiKeyCred` 指向的
  `~/.dsh/.credentials.yaml` 顶层键名，只经子进程环境变量 `MEMORY_LLM_API_KEY` 传递。
  外部直接设置的 `MEMORY_LLM_API_KEY` 不会透传；一次性测试请改用 `apiKeyEnv: MEMORY_LLM_API_KEY`。
- **直接运行 `python/cli.py`**：按顺序读 `MEMORY_LLM_API_KEY` → `apiKeyEnv` 指向的环境变量 →
  `apiKeyCred` 指向的凭据文件键。现场读取、不回显。

## 配置（详情页或 bundle config）

| 键 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | 自动探测 | Python 可执行文件；留空依次试 `MEMORY_PYTHON`、PATH 上的 python |
| `dbPath` | `~/.dsh/long-term-memory/memories.sqlite` | 数据库路径 |
| `provider` | `onnx` | `onnx`（默认，进程内）或 `ollama`（走 localhost:11434） |
| `modelPath` | 自动探测 | bge-m3 ONNX 模型目录（仅 `provider=onnx` 用） |
| `minScore` | `0.55` | 检索最低相似度 |
| `topK` | `5` | 检索返回条数 |
| `userId` | `default` | 跨会话隔离主键 |
| `permanentLimit` | `50` | 永久记忆上限：50 / 100 / 200 三档（详情页一键切换） |
| `rulesPath` | 空（= `~/.dsh/AGENTS.md`） | 使用规则安装路径（详情页一键安装） |
| `autoIngest` | `true` | 自动回填开关（默认开启，详情页可切；开启会产生 LLM 费用） |
| `checkpointBatchSize` | `40` | 每个会话每轮最多抽取的消息数 |
| `maxSessionsPerRun` | `3` | 每轮最多处理几个会话（摊薄账单） |
| `checkpointIntervalMinutes` | `30` | 定时兜底周期 |
| `checkpointDebounceSeconds` | `20` | turn/end 后合并触发延迟 |
| `llmBackend` | `host` | `host`（默认，宿主桥接无需 key）/ `custom`（用户自带服务） |
| `llmModel` | `hy4flash` | `host` 通道模型 id（详情页下拉可选，只接受宿主目录内 id）；`custom` 下改为该服务的模型（如 `deepseek-chat`） |
| `llmBaseUrl` | 空 | 仅 `custom`：API 基址（`openai` 拼 `/chat/completions`，`anthropic` 拼 `/v1/messages`） |
| `llmApiFormat` | `openai` | 仅 `custom`：`openai` 或 `anthropic` |
| `apiKeyEnv` | 空 | 仅 `custom`：API key 所在环境变量名（不写 key 本体） |
| `apiKeyCred` | 空 | 仅 `custom`：`~/.dsh/.credentials.yaml` 中 key 的顶层键名（与 `apiKeyEnv` 二选一） |
| `similarThreshold` | `0.85` | 相似度高于此值判为重复（hits+1、不新增） |
| `fuzzyLow` | `0.75` | 低于此值直接新增；`[fuzzyLow, similarThreshold]` 落入模糊区，调 LLM 判定 |
| `llmExtractMaxTokens` | `2500` | 抽取输出预算（thinking 会占用，需留余量） |
| `llmJudgeMaxTokens` | `64` | 判定输出预算 |
| `llmMergeMaxTokens` | `600` | 融合输出预算 |

## 证据分级与生命周期

- 普通写入为弱证据（weak，hits=0，30 天 TTL）；`memory_add(explicit:true)` 直接写强证据
  （strong，永久，无 TTL），用于用户明确要求记住的事实。
- 被 `memory_search` 召回且本轮回答实际引用/转述时，通过 `memory_used` 回执，hits+1 并刷新
  TTL；累计 3 次升级为永久 strong（`expires_at IS NULL`），不再衰减/删除。
- TTL 到期未召回则 hits 逐次递减（3→2→1→0），降到 0 直接快照删除。过时或超上限降级的
  strong 带 60 天 TTL，仍会按同样规则衰减；当前没有公开的手动设 TTL 接口。
- 永久记忆上限默认 50（可在 50/100/200 中选），剩 5 条时详情页提醒手动清理，不自动删除旧记忆；
  超出上限的新永久记忆会降级为 60 天 TTL 的 strong。存量 TTL 不批量重算。

## 隐私

embedding 走本机（ONNX 模型或本地 Ollama 服务），数据库落本机磁盘。自动回填默认开启，
安装后即会从会话日志抽取长期事实并调用 LLM（详见下段）；在详情页关闭自动回填后，常规
CLI 命令不联网；但 `memory_add` 写入的相似度落入 `[fuzzyLow, similarThreshold]` 模糊区时仍会
调用 LLM 做去重/融合判定。

开启自动回填后，「抽取事实」与「模糊判定」调 LLM：默认走**宿主桥接**（随机 token 鉴权），
插件与 Python 子进程都不持有 API key，发送的是会话近期文本片段。切 `llmBackend: custom`
才使用外部服务，用你自己的 key（只写引用名，现场读取不回显）。

本地路由均做鉴权：状态/管理路由校验 Origin 的协议、主机名与端口与宿主一致（非法 Origin 返回
403；POST 状态变更路由要求明确 Origin），LLM 桥接路由必须带启动随机 token（缺失返回 401）。
工具返回值与错误日志统一脱敏，不回显本机路径、URL 或凭据。

## 记忆管理后台（手动清理）

插件详情页底部有「记忆管理后台」：分页列出活跃记忆（可按「仅永久记忆」筛选），每条带「删除」
按钮。点删除会先弹出确认框显示完整内容，**必须再点「确认删除」才会真正删除**（后端 route 也
强制 `confirm:true`，杜绝误触/误调）。删除会写快照，可回滚。
永久记忆达上限的提醒就是让你来这里手动清理的。

折叠的「快照回滚」高级区可加载最近 20 份快照并逐份恢复：点「恢复」经二次确认后按快照 ID 覆盖回
整行，已删的恢复、被改的还原；该次变更新增的记忆不在快照里，需手动清理。恢复 route 同样强制
`confirm:true` 与 ID 格式校验。

详细用法见 [docs/GUIDE.md](./docs/GUIDE.md)。
