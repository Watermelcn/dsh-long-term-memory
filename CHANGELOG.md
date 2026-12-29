# 更新日志

本文件由 commit-and-tag-version 自动生成，请勿手工编辑。

## [1.4.1](https://github.com/Watermelcn/dsh-long-term-memory/compare/v1.4.0...v1.4.1) (2026-12-29)

### 🐛 修复

* merge 与 recheck 继承永久 strong 并保持 CLI JSON 协议 ([a5b792a](https://github.com/Watermelcn/dsh-long-term-memory/commit/a5b792a5ee5daf2d2d7b3f5e3b18267c25022531))
* 剥离注入上下文并收紧记忆抽取规则 ([89e2c48](https://github.com/Watermelcn/dsh-long-term-memory/commit/89e2c4845f23ef7bba5722a655b1974746285613))

## [1.4.0](https://github.com/Watermelcn/dsh-long-term-memory/compare/v1.3.1...v1.4.0) (2026-12-29)

### ✨ 新功能

* 桥接路由声明匿名鉴权并支持详情页模型目录选择 ([da8c2b8](https://github.com/Watermelcn/dsh-long-term-memory/commit/da8c2b811c920016319c14b083e799fcffd56633))

### 🐛 修复

* 放行桌面端 dsh-app:// 同源 POST，修复安装规则 403 ([0237fdc](https://github.com/Watermelcn/dsh-long-term-memory/commit/0237fdc9b4ef16fc5f110e874235754dc85f8cec))
* 细分 LLM 桥接错误码并统一补扫诊断与零抽取契约 ([acdb555](https://github.com/Watermelcn/dsh-long-term-memory/commit/acdb5556a21f03fab645f4642bccf507e0175068))

## [1.3.1](https://github.com/Watermelcn/dsh-long-term-memory/compare/v1.3.0...v1.3.1) (2026-12-27)

### 🐛 修复

* 关闭 user_id 覆盖侧门并补全召回护栏与契约口径 ([c6b4615](https://github.com/Watermelcn/dsh-long-term-memory/commit/c6b46157cd0eda6536de6fef5709f319a6a01194))
* 积压增量补扫改为活动后单次延时并补齐诊断 ([03f6199](https://github.com/Watermelcn/dsh-long-term-memory/commit/03f61997272c921fb3beeb49bbb88e31feab570e))
* 补扫持续空闲按周期复查并修正诊断口径 ([b270acd](https://github.com/Watermelcn/dsh-long-term-memory/commit/b270acd06e278d43bfb7a7030e9b17f78981bd87))

## [1.3.0](https://github.com/Watermelcn/dsh-long-term-memory/compare/v1.2.1...v1.3.0) (2026-12-27)

### ✨ 新功能

* weak 记忆首期 TTL 从 15 天延长到 30 天并统一文档口径 ([2d7ab2f](https://github.com/Watermelcn/dsh-long-term-memory/commit/2d7ab2f1dee961ea8ce54e8bb0913742a01eb003))
* 空闲时段按积压探测补扫并加每日 4000 条预算 ([e5cd0ce](https://github.com/Watermelcn/dsh-long-term-memory/commit/e5cd0ce77a81888aa515934cd97256bedaa94735))

### 🐛 修复

* outdated 旧条立即退出召回并区分检索后端故障 ([a599187](https://github.com/Watermelcn/dsh-long-term-memory/commit/a5991872fff9d2151d298aa7ea414a79ce8509ce))
* 封住 memory_update 隐私侧门 ([e1c4ee0](https://github.com/Watermelcn/dsh-long-term-memory/commit/e1c4ee0aefb990103ac98c89859c3f20c61c03e7))
* 放行跨项目经验中的通用命令与版本标识并同步口径 ([615e689](https://github.com/Watermelcn/dsh-long-term-memory/commit/615e68922e44803ccdbd992f41c3bc5af24c32c0))
* 补全 tool output schema 的 ok/status 声明 ([734017e](https://github.com/Watermelcn/dsh-long-term-memory/commit/734017e10633434aa34e23d9b4cd3edbc70c7d36))
* 补齐写入侧敏感禁写红线与显式记忆升格语义 ([7ea905b](https://github.com/Watermelcn/dsh-long-term-memory/commit/7ea905b4438f432c5058dd3cd0751e6f8cd64d3e))
* 重写记忆抽取提示词并补敏感兜底与 LLM 观测 ([91cecf1](https://github.com/Watermelcn/dsh-long-term-memory/commit/91cecf102086fa184f8fc04435d5c47a349de031))

### 📝 文档

* 修正详情页与 README 残留的 30/50/100 旧档位文案 ([b317467](https://github.com/Watermelcn/dsh-long-term-memory/commit/b3174671493c1d781fe682d322b104d25f18daa2))

## [1.2.1](https://github.com/Watermelcn/dsh-long-term-memory/compare/v1.2.0...v1.2.1) (2026-12-24)

## [1.2.0](https://github.com/Watermelcn/dsh-long-term-memory/compare/v1.1.0...v1.2.0) (2026-12-24)

### ✨ 新特性

* 阶段68 插件详情页补永久记忆上限 30/50/100 三档开关 ([76c70af](https://github.com/Watermelcn/dsh-long-term-memory/commit/76c70af))
* 阶段69 精简插件详情页，收敛开发向说明 ([cadbc4d](https://github.com/Watermelcn/dsh-long-term-memory/commit/cadbc4d))

### 📝 文档

* README 补设计取舍与插件页三档上限说明 ([6b83f69](https://github.com/Watermelcn/dsh-long-term-memory/commit/6b83f69))

## [1.1.0](https://github.com/Watermelcn/dsh-long-term-memory/compare/v1.0.1...v1.1.0) (2026-12-24)

### ✨ 新特性

* 阶段60 检索侧观测层，补齐 memory_search 调用与命中统计 ([e4e4be4](https://github.com/Watermelcn/dsh-long-term-memory/commit/e4e4be4f459cfb3a3176e1b8cc14a48826f414b6))
* 阶段63 把 AGENTS.md 记忆规则升级为三层可执行契约 ([3e73313](https://github.com/Watermelcn/dsh-long-term-memory/commit/3e73313ecf1f495b5020d3c5f17804a5e285d023))

### 🔧 杂项

* 阶段65 自动回填默认改为开启 ([8565102](https://github.com/Watermelcn/dsh-long-term-memory/commit/856510210fee31304764e8d886d8d2117e555af5))

## [1.0.1](https://github.com/Watermelcn/dsh-long-term-memory/compare/v1.0.0...v1.0.1) (2026-12-22)

### 🐛 修复

* 公开仓库合规与隐私加固，避免陌生用户崩溃与凭据回显 ([0dd05b1](https://github.com/Watermelcn/dsh-long-term-memory/commit/0dd05b1e4cc5c7b8c27eaeb6efbf1b446e52438f))
* 模型缺失时给出可诊断提示并呈现轻量模型选项 ([2a5ad2f](https://github.com/Watermelcn/dsh-long-term-memory/commit/2a5ad2fa30a573955faf63ec3e4da5b724d2edcc))

### 📝 文档

* 同步 CHANGELOG 中历史重写后的提交链接 ([71e2672](https://github.com/Watermelcn/dsh-long-term-memory/commit/71e26725dc1666060f2cfc6cafe429f9ef1d4c8d))

## [1.0.0](https://github.com/Watermelcn/dsh-long-term-memory/compare/v0.2.3...v1.0.0) (2026-12-22)

### 🐛 修复

* 1.0.0 发布前合规修复（密钥脱敏、并发与 TTL、鉴权与发布清单） ([e681775](https://github.com/Watermelcn/dsh-long-term-memory/commit/f1714307673ca499e96627cbe242c7bd6b17fd5b))

### 🔧 杂项

* 发版工具切至 commit-and-tag-version ([0170251](https://github.com/Watermelcn/dsh-long-term-memory/commit/88439748c94c9bcf4d13c11ae782a17789f2a862))

### [0.2.3](https://github.com/Watermelcn/dsh-long-term-memory/compare/v0.2.2...v0.2.3) (2026-12-20)


### 📝 文档

* improve GitHub discoverability with metadata and README intro ([8873c40](https://github.com/Watermelcn/dsh-long-term-memory/commit/d0f0962067ed89b40573514dc91c00cb66116b9c))


### 🐛 修复

* memory_add output schema 补 warning 字段声明并剥离 null ([be8e762](https://github.com/Watermelcn/dsh-long-term-memory/commit/799b5a87079a29ee41c6f4d86e748cdb54c08dc0))
* 补齐提交前门禁与 id 格式校验，消除合规检查暴露的三处缺口 ([ae49acb](https://github.com/Watermelcn/dsh-long-term-memory/commit/9d59ecde6dd88c55ba40e9f5eb3a410447bbeab0))


### ✨ 新功能

* 阶段47 补齐快照回滚入口与并发安全 ([6e5c4f3](https://github.com/Watermelcn/dsh-long-term-memory/commit/4de9f05901bb64b8203f75ab23ea21ac8f1bf64e))

### [0.2.2](https://github.com/Watermelcn/dsh-long-term-memory/compare/v0.2.1...v0.2.2) (2026-12-09)


### ✨ 新功能

* 统计页增加 hits 统计（已引用/活跃 + 累计命中）(stage41) ([3857b09](https://github.com/Watermelcn/dsh-long-term-memory/commit/933c24865208ab980831b170933c071c84f8e208))
* 阶段42 双向hits衰减+永久记忆上限+画像下线迁AGENTS.md ([8f181ef](https://github.com/Watermelcn/dsh-long-term-memory/commit/eb3550072b82056cb48f47405b859203c2101b01))
* 阶段43 记忆管理后台 分页列表+二次确认删除 ([4fb8b83](https://github.com/Watermelcn/dsh-long-term-memory/commit/3ece7575b805413b15b3d5dd1324d17ba5f394d9))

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
