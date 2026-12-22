# 贡献与版本管理约定

## 提交信息：Conventional Commits

从现在起，所有 commit message 必须遵守 [Conventional Commits](https://www.conventionalcommits.org/) 格式：

```
<type>: <简短描述>
```

允许的类型（与 `.versionrc.json` 一致）：

| type | 用途 | 版本影响 |
|---|---|---|
| `feat` | 新功能 | minor |
| `fix` | 修 bug | patch |
| `perf` | 性能优化 | patch |
| `refactor` | 重构（无新功能/无修复） | 无 |
| `docs` | 只改文档 | 无 |
| `chore` | 杂项、依赖、构建 | 无 |
| `revert` | 回滚之前的提交 | 无 |

示例：

```
feat: 新增记忆回执工具 memory_used
fix: 修复 node v24 下 zstd 只解首帧导致回填不落盘
docs: README 加 Ollama 后端链接
```

历史上（阶段1-18）的中文 commit 是迁移前的遗留，不受此约束；从阶段19开始按规范写。

## 版本号：commit-and-tag-version

版本号由 [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version) 根据 commit 类型自动推导，**不手工编辑 `package.json` 的 `version` 字段**：

1. 本地准备好 devDependencies：`npm install`（使用 npmmirror 镜像可加速）。
2. 完成一批改动并提交后，执行：

   ```bash
   npx commit-and-tag-version
   ```

3. 它会自动完成三件事：
   - 按 commit 类型决定升 patch / minor / major
   - 更新 `package.json` 的 `version` 并生成 `CHANGELOG.md`（由 `.versionrc.json` 定义分组与中文标题）
   - 打一个 `vX.Y.Z` 的 git tag

4. 推 GitHub 时记得 `git push --follow-tags`，让 tag 一起上去。

## 其他约定

- 改动前先做文件级备份并核对 SHA256，改完跑回归验证，并在本地变更记录（如 `dsh-changelog.md`）记下「改了什么 / 为什么 / 怎么验证 / 怎么回滚」，保留可回滚的 Git 基线提交。
- DSH 插件详情页读取的是 `package.json` 的 `version` 字段；commit-and-tag-version 更新后重载插件即生效。
