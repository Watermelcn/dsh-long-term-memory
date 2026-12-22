# 更新日志

本文件由 commit-and-tag-version 自动生成，请勿手工编辑。

## [1.0.0](https://github.com/Watermelcn/dsh-long-term-memory/compare/v0.2.3...v1.0.0) (2026-12-22)

### 🐛 修复

* 1.0.0 发布前合规修复（密钥脱敏、并发与 TTL、鉴权与发布清单） ([e681775](https://github.com/Watermelcn/dsh-long-term-memory/commit/e681775d86fe9d56f2999649212e185ef63ce701))

### 🔧 杂项

* 发版工具切至 commit-and-tag-version ([0170251](https://github.com/Watermelcn/dsh-long-term-memory/commit/0170251932bc62c62b6a7725299d8888dd26b9c0))

### [0.2.3](https://github.com/Watermelcn/dsh-long-term-memory/compare/v0.2.2...v0.2.3) (2026-12-20)


### 📝 文档

* improve GitHub discoverability with metadata and README intro ([8873c40](https://github.com/Watermelcn/dsh-long-term-memory/commit/8873c4023aa0167e34f6d7432b5b7bc99ea6dd1d))


### 🐛 修复

* memory_add output schema 补 warning 字段声明并剥离 null ([be8e762](https://github.com/Watermelcn/dsh-long-term-memory/commit/be8e762e791f7af767a3733f03a9e8e715bf5cd8))
* 补齐提交前门禁与 id 格式校验，消除合规检查暴露的三处缺口 ([ae49acb](https://github.com/Watermelcn/dsh-long-term-memory/commit/ae49acbb8c8b60fe463c13b866e7330eaf3dcb7f))


### ✨ 新功能

* 阶段47 补齐快照回滚入口与并发安全 ([6e5c4f3](https://github.com/Watermelcn/dsh-long-term-memory/commit/6e5c4f30f56e452fee1c5dc4d6532180f9e4c976))

### [0.2.2](https://github.com/Watermelcn/dsh-long-term-memory/compare/v0.2.1...v0.2.2) (2026-12-09)


### ✨ 新功能

* 统计页增加 hits 统计（已引用/活跃 + 累计命中）(stage41) ([3857b09](https://github.com/Watermelcn/dsh-long-term-memory/commit/3857b099523ce9e4ae28cec6dfe8f55b49361ad7))
* 阶段42 双向hits衰减+永久记忆上限+画像下线迁AGENTS.md ([8f181ef](https://github.com/Watermelcn/dsh-long-term-memory/commit/8f181ef9318c6684c032d68e989821bb028619b2))
* 阶段43 记忆管理后台 分页列表+二次确认删除 ([4fb8b83](https://github.com/Watermelcn/dsh-long-term-memory/commit/4fb8b835f6f4d47e85f914b0891461a54413ad2d))

### [0.2.1](https://github.com/Watermelcn/dsh-long-term-memory/compare/v0.2.0...v0.2.1) (2026-12-08)


### 🐛 修复

* 回执判定锚点改为本轮回答实际引用/转述召回条目，弃用 score 代理 c241db1
* 抽取规则加40字浓缩+正反例，存量浓缩经验证不落地 00f3f38
* 插件版 MemoryStore 类默认阈值对齐 0.88/0.75 3fcf1df
* 收紧记忆抽取白名单，拦截一次性产物与仓库局部约定 0abe969
* 自动合并阈值回调至0.85并同步类默认值（阶段32实验结论） 24ea6c2
* 踩坑经验写成祈使句不升格 convention + 清理画像污染 c72c78b


### ✨ 新功能

* 画像引导语补 memory_search 检索提醒(阶段38) 41fcd18
* 画像收窄为strong-only+显式记忆直接strong(阶段37) 5697cd3
* 结构化抽取 Schema + merge 融合判定 + 去重阈值 0.88/0.75 68d512e


### 📝 文档

* 修正 standard-version 生成的 changelog 中的 commit hash d73004f
* 发布前清理README/CHANGELOG/CONTRIBUTING中的本机路径(stage39) f2d805a
* 实验脚本切HY4重跑重审，排除MiniMax推荐选项 792e8bb
* 统一阈值边界与存储路径注释，消除文档歧义 cecc4f1
* 还原MiniMax中立标注，按HY4结果更新454条存量（保留字体一致性偏好） f37fd67

## 0.2.0 (2026-12-01)


### ↩️ 回滚

* Revert "阶段10b: autoHint 字号/颜色对齐宿主 meta.description" 63e4f86


### 🔧 杂项

* 引入 Conventional Commits 与 standard-version 版本管理 f18b2c8

## 0.1.1 (2026-11-28)

### 🐛 修复

* 修复插件面板回填时间的 1970 显示（秒/毫秒单位归一）

## 0.1.0 (2026-11-27)

初始基线：阶段1-3 完成本地 bge-m3 ONNX + SQLite 跨会话记忆、6 个记忆工具、每轮画像纲要注入、自动回填骨架。

> 历史阶段4-18（含大量功能与修复）发生在 Conventional Commits 规范引入之前，未逐条列入本文件。
