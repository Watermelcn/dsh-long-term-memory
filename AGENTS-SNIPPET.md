<!-- dsh-long-term-memory:rules-begin -->
## 长期记忆使用规则（由 @watermelcn/dsh-long-term-memory 安装，请勿手改本段）

你有一个跨会话记忆库。以下规则必须遵守，否则记忆功能等于无效：

- **不确定就检索**：用户提到「之前 / 之前说过 / 历史上 / 我的偏好」，或需要过往对话里的任何具体细节时，先用 `memory_search` 检索，不要凭空猜测，也不要假设当前上下文就是全部。
- **如实转述**：`memory_search` 返回「未找到相关记忆」或结果不相关时，如实告诉用户没找到，不要编造、不要把纲要里没有的内容当事实。
- **引用要回执**：本轮回答若引用 / 转述了 `memory_search` 返回条目中的内容，回答后调用 `memory_used` 回执这些条目的 id（最多 20 个）。仅检索到但没引用不要回执。回执累计 3 次会把该条升为永久记忆。
- **写入明确事实**：用户明确说「记住 X」→ `memory_add`（content=X，explicit:true）；用户说「忘掉 X」→ 先 `memory_search` 找到 id 再 `memory_delete`；用户说「之前那条改成 Y」→ `memory_update`。
- **偏好主动记**：用户明确告知的偏好 / 约定 / 待确认，若记忆库里没有，主动 `memory_add`（explicit:true）记下。
- **冲突以当前为准**：用户当前说法与记忆冲突时以当前对话为准；确认偏好真变了就 `memory_update` 修正。
<!-- dsh-long-term-memory:rules-end -->
