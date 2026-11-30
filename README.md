# @local/dsh-long-term-memory

DSH host-only bundle：跨会话长期记忆（阶段 1–5 全部完成）。

把「用户偏好 / 约定 / 待确认」这类跨会话事实沉淀到本地 SQLite，用本地 bge-m3
的 ONNX 向量做语义去重与检索；画像纲要每轮随系统提示注入，细节按需检索，不把
整个记忆库塞进上下文。可选自动回填：从 DSH 会话日志增量抽取长期事实（默认关闭）。

## 目录结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：6 个记忆工具 + 动态画像 section + 自动回填调度 + 配置面板路由 |
| `client.js` | Client 半：插件详情页的开关与状态面板（`plugins.bundle.config` slot） |
| `checkpoint.js` | 增量调度器：解压会话日志、按全局 seq 增量抽取、控制每轮成本 |
| `python/cli.py` | 一行 JSON 进、一行 JSON 出的 CLI（add/search/update/delete/profile_*/ingest/status） |
| `python/memory_store.py` | 核心存储引擎（本仓库自包含） |
| `python/llm_client.py` | LLM 客户端（默认经宿主桥接跑 hy4flash，抽取/模糊判定用；MiniMax 直连留作 fallback） |
| `cordis.patch.yml` | bundle 注册片段 + 默认配置 |

## 依赖（环境准备）

- **Python 3.10+**（开发机用 3.14）。
- **Embedding 后端二选一**（见下节）：
  - `onnx`（默认，推荐）：pip 装 `onnxruntime numpy tokenizers`，模型放本地。
  - `ollama`（备选）：本机装 Ollama 并导入 bge-m3 GGUF，无需 pip 装 onnxruntime。
- 自动回填额外需要：DSH 会话日志（`~/.dsh/sessions/**/session.v4.jsonl.zstd`）。
  LLM 默认走**宿主桥接**（`llmBackend: host`）：插件用 `ctx.get("llm")` 复用 workbuddy
  订阅跑 hy4flash，Python 子进程回调宿主本地路由，**无需任何额外 API key**。
  仅当显式切 `llmBackend: direct`（MiniMax 直连 fallback）时才需要
  `~/.dsh/.credentials.yaml` 中的 `MINIMAX_PSO_API_KEY`。不开启自动回填时不需要 LLM。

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
   `MEMORY_MODEL_DIR` 指定。插件按「配置 → 本仓库 python/models → 开发目录 mem0-poc/models」
   的顺序自动探测。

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
| `profileMaxChars` | `1200` | 画像纲要最大字符数 |
| `userId` | `default` | 跨会话隔离主键 |
| `sectionEnabled` | `true` | 是否注入画像 section |
| `sectionOrder` | `500` | section 排序权重 |
| `autoIngest` | `false` | 自动回填开关（详情页可切；开启会产生 LLM 费用） |
| `checkpointBatchSize` | `40` | 每个会话每轮最多抽取的消息数 |
| `maxSessionsPerRun` | `3` | 每轮最多处理几个会话（摊薄账单） |
| `checkpointIntervalMinutes` | `30` | 定时兜底周期 |
| `checkpointDebounceSeconds` | `20` | turn/end 后合并触发延迟 |
| `llmBackend` | `host` | `host`（默认，经宿主桥接跑 hy4flash，无需 key）或 `direct`（MiniMax 直连 fallback） |
| `llmModel` | `hy4flash` | 宿主 workbuddy provider 下的模型 id |
| `llmExtractMaxTokens` | `2500` | 抽取输出预算（thinking 会占用，需留余量） |
| `llmJudgeMaxTokens` | `64` | 判定输出预算（16 会被 thinking 吃光） |

## 隐私

embedding 走本机（ONNX 模型或本地 Ollama 服务）、数据库落本机磁盘；不开启自动回填时 CLI 完全不联网。
开启自动回填后，仅「抽取事实」与「模糊判定」两步调用 LLM：默认走**宿主桥接**，
由 DSH 用自身订阅通道跑 hy4flash，插件与 Python 子进程都不持有 API key，
发送的是会话近期文本片段；切 `llmBackend: direct` 才走 MiniMax 直连（需凭据）。

设计文档：`../DSH-长期记忆-Mem0自研方案设计.md`；详细用法见 `docs/DETAIL.md`。
