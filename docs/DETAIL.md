# 跨会话长期记忆（dsh-long-term-memory）

## 它做什么

把"用户偏好 / 约定 / 待确认"这类跨会话事实沉淀到本地 SQLite，用本地 bge-m3
的 ONNX 向量做语义去重与检索。画像纲要每轮随系统提示注入，细节按需检索，
不把整个记忆库塞进上下文。

## 工具

| 工具 | 用途 |
|---|---|
| `memory_add` | 记住一条事实（自动去重；矛盾保留较新的一条） |
| `memory_search` | 语义检索；无命中返回"未找到相关记忆"提示而不是空数组 |
| `memory_update` | 按 id 改内容（"之前那条改成 Y"） |
| `memory_delete` | 按 id 删除（留快照） |
| `profile_get` | 读取画像纲要（通常已随系统提示注入，无需主动调用） |
| `profile_update` | 新增/修改画像条目 |

## 存储

- 数据库：`~/.dsh/long-term-memory/memories.sqlite`（可用 `dbPath` 配置）
- 向量模型：`../mem0-poc/models/bge-m3`（bge-m3 ONNX，2.13GB，随进程加载，无常驻服务）
- 所有逻辑在 `../mem0-poc/memory_store.py`，插件只做 CLI 包装与 DSH 注册。

## 配置（bundle config）

| 键 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | 自动探测 | Python 可执行文件；留空则依次试环境变量 `MEMORY_PYTHON`、已知 Python314 路径、PATH 上的 `python` |
| `dbPath` | `~/.dsh/long-term-memory/memories.sqlite` | 数据库路径 |
| `provider` | `onnx` | `onnx` 或 `ollama`（Ollama 已卸载，仅留接口兼容） |
| `minScore` | `0.55` | 检索最低相似度，实测 0.55 能挡住无关查询 |
| `topK` | `5` | 检索返回条数 |
| `profileMaxChars` | `1200` | 画像纲要最大字符数 |
| `userId` | `default` | 跨会话隔离主键 |
| `sectionEnabled` | `true` | 是否注入画像 section |
| `sectionOrder` | `500` | section 排序权重 |

## 隐私

文本只在本地处理：embedding 走本机 ONNX 模型，数据库落在本机磁盘。
Python CLI 不联网、不上传任何内容。
