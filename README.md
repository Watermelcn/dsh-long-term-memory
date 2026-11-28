# @local/dsh-long-term-memory

DSH host-only bundle：跨会话长期记忆最小版（阶段 2）。

- `index.js` — 注册 6 个记忆工具 + 动态画像 section
- `python/cli.py` — 一行 JSON 进、一行 JSON 出的 CLI，复用 `../mem0-poc/memory_store.py`
- `cordis.patch.yml` — bundle 注册片段

设计文档：`../DSH-长期记忆-Mem0自研方案设计.md`

详细用法见 `docs/DETAIL.md`。
