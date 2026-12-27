<!-- dsh-long-term-memory:rules-begin -->
## 长期记忆使用规则（由 @watermelcn/dsh-long-term-memory 安装，请勿手改本段）

你有一个跨会话记忆库。以下规则必须遵守，否则记忆功能等于无效：

### 检索触发契约
- **必须检索**（命中任一条即查）：
  ① 用户明确指向过往：「之前/上次/我说过/你忘了/按老规矩/继续昨天那个」。
  ② 回答将引用当前上下文没有出处、且只能来自跨会话历史的具体值（路径、命名、版本、决策、约束、偏好），或写出「按你的偏好/按约定/项目里规定」这类断言性回溯措辞 → 先 `memory_search` 再答。
  ③ 用户纠正的是跨会话偏好 / 事实 / 约束，或指出你引用了旧记忆 → 先检索确认是否有旧记忆造成错误，再决定是否 `memory_update`。
- **不要检索**（优先级最高，覆盖上述触发）：自包含任务（如「帮我写个正则」）、用户明说「不用查了直接做」→ 不调用 `memory_search`，也不引用未经检索的记忆。

### 检索结果处理
- `score` 是余弦相关度排序，不等于权威度或时效；多条并存时，不以排序位置默认第一条为最新或最权威，应参考 `updated_at`、`evidence`（weak/strong）、`adopted`（采纳次数 hits）辅助判断。
- 检索到的旧记忆与当前对话冲突时：当前对话优先，按「冲突以当前为准」处理；若判断旧记忆已过时，可先 `memory_search` 找到 id 再 `memory_update` 修正，并在回答中说明依据。
- 检索结果处理：`status=EMPTY` 时如实告知未找到、不编造；`status=BACKEND_UNAVAILABLE` 时如实告知检索不可用，不要断言「没有相关记忆」；不每轮复述「记忆库中没有相关记录」，仅当用户明确指向过往而为空时如实告知。

### 回执与写入
- **引用要回执**：回答若引用 / 转述了 `memory_search` 返回条目中的内容，必须调用 `memory_used` 回执这些条目的 id（最多 20 个）。仅检索到但没引用不要回执。回执与 `add` 命中重复内容才会 `touch`（hits+1、刷新 TTL）；weak 满 3 次转永久 strong，永久 strong 不再计数、永不衰减。weak 30 天未召回即 hits-1、降到 0 当次快照删除；永久超限降级的带 TTL strong 仍在召回，60 天未召回即 hits-1。被新事实判 outdated 的旧条立即标记 `superseded_by` 退出召回（写快照可回滚）；只检索不回执不会续期。判重写入（`memory_add`）不受「不要检索」限制；主动记忆只做写入，重复由 `add` 去重。
- **写入明确事实**：用户明确说「记住 X」→ `memory_add`（content=X，explicit:true）；但密钥 / Token / 密码 / cookie / 会话 id / uid / 昵称 / 邮箱 / 手机号 / 请求 URL / 凭据路径等敏感信息一律不得写入（与抽取侧同一禁写清单，显式「记住」也不能覆盖），只保留不含原值的抽象规则；用户说「忘掉 X」→ 先 `memory_search` 找到 id 再 `memory_delete`；用户说「之前那条改成 Y」→ 先 `memory_search` 找到 id 再 `memory_update`。
- **偏好主动记**：用户明确告知的偏好 / 约定 / 待确认，若记忆库里没有，主动 `memory_add`（写一句话单向摘要，不传 `explicit`，默认 weak；只有用户亲口说「记住 X」才传 `explicit:true`）。`convention` 仅限用户明确说「以后所有项目都这样」的通用规则；`pending` 为项目级事项；拿不准类别用 `project`。
- **冲突以当前为准**：用户当前说法与记忆冲突时以当前对话为准；确认偏好真变了就 `memory_update` 修正。
<!-- dsh-long-term-memory:rules-end -->
