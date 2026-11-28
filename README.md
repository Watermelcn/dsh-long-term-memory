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
| `python/llm_client.py` | 在线 LLM 客户端（MiniMax-M3.1-Flash，仅抽取/模糊判定用） |
| `cordis.patch.yml` | bundle 注册片段 + 默认配置 |

## 依赖（环境准备）

- **Python 3.10+**（开发机用 3.14）；需 pip 安装三个包：
  ```
  pip install onnxruntime numpy tokenizers
  ```
- **bge-m3 ONNX 模型**（约 2.13GB，不入库，见下节）
- 自动回填额外需要：DSH 会话日志（`~/.dsh/sessions/**/session.v4.jsonl.zstd`）
  与凭据文件 `~/.dsh/.credentials.yaml` 中的 `MINIMAX_PSO_API_KEY`（抽取/判定用）。
  不开启自动回填时不需要 LLM key。

## 模型下载（大文件不入库）

ONNX 模型体积约 2.13GB，**按惯例不放进 Git 仓库**。两种方式二选一：

1. 从 ModelScope 下载 BAAI/bge-m3 的 ONNX 版，放到
   `python/models/bge-m3/`（须含 `model.onnx`、`model.onnx_data`、`tokenizer.json`）：
   ```
   https://www.modelscope.cn/models/BAAI/bge-m3
   ```
   （模型 onnx 子目录下的 `model.onnx` / `model.onnx_data` 与根目录的 `tokenizer.json`。）
2. 或把模型放在任意位置，通过配置 `modelPath` 指向该目录；也可用环境变量
   `MEMORY_MODEL_DIR` 指定。插件按「配置 → 本仓库 python/models → 开发目录 mem0-poc/models」
   的顺序自动探测。

若以后发布到 GitHub，可用 Git LFS 或附一个下载脚本，不要把大文件直接提交进仓库。

## 安装

从 DSH 插件页安装本 bundle（或开发期 `plugin_manager install_bundle` 指向本目录）。
装好后可在「左侧栏 → 插件 → 跨会话长期记忆」详情页看到状态面板与自动回填开关。

## 配置（详情页或 bundle config）

| 键 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | 自动探测 | Python 可执行文件；留空依次试 `MEMORY_PYTHON`、PATH 上的 python |
| `dbPath` | `~/.dsh/long-term-memory/memories.sqlite` | 数据库路径 |
| `provider` | `onnx` | `onnx` 或 `ollama`（Ollama 已卸载，仅留接口兼容） |
| `modelPath` | 自动探测 | bge-m3 ONNX 模型目录 |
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

## 隐私

embedding 走本机 ONNX 模型、数据库落本机磁盘；不开启自动回填时 CLI 完全不联网。
开启自动回填后，仅「抽取事实」与「模糊判定」两步会调用在线 LLM（MiniMax），
发送的是会话近期文本片段；可在 `llm_client.py` 更换端点/模型。

设计文档：`../DSH-长期记忆-Mem0自研方案设计.md`；详细用法见 `docs/DETAIL.md`。
