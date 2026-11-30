"""LLM 客户端：长期记忆抽取与模糊地带语义判定。

三种后端（由环境变量 MEMORY_LLM_BACKEND 选择）：
- host：回调宿主插件的本地桥接路由（MEMORY_LLM_BRIDGE_URL），复用 workbuddy
  订阅通道跑 hy4flash。凭据由宿主持有，Python 侧不接触任何 key。
- custom：用户自带服务的 OpenAI 兼容 chat/completions 端点（DeepSeek / OpenAI /
  其它兼容服务）。base_url 与 model 走配置，API key 只从环境变量或凭据文件现场
  读取，绝不写进源码/命令/日志/配置。
- direct：直连 MiniMax anthropic-messages 端点（旧 fallback），凭据
  MINIMAX_PSO_API_KEY 每次调用现场从 ~/.dsh/.credentials.yaml 读取。

仅用标准库 urllib，不引入新依赖。
"""
import json
import os
import re
import urllib.request
from pathlib import Path

DEFAULT_MODEL = "MiniMax-M3.1-Flash"
ENDPOINT = "https://api.minimax.cn/anthropic/v1/messages"
CRED = Path.home() / ".dsh" / ".credentials.yaml"

KINDS = ("preference", "convention", "pending", "project", "lesson", "decision", "profile_fact")

EXTRACT_SYSTEM = """你是长期记忆抽取器。从对话中提取值得跨会话长期记住的事实，分为：
- preference: 用户的偏好、习惯、风格（如"喜欢简洁直接的回答"）
- convention: 用户确立的约定、规则
- pending: 用户明确表示待确认、待办的事项
- project: 项目层面的结论、决策
- lesson: 经验教训、踩过的坑
- decision: 已做出的技术或业务决策

只输出 JSON 数组，每项 {"kind":"...","content":"..."}，kind 必须是上面之一。
严格规则：
1. 只记长期事实，不记一次性闲聊、工具调用、文件内容复述、临时任务细节。
2. content 写成独立、自包含的一句话（脱离上下文也能懂），用中文。
3. 同一事实只记一次；对话里反复强调也不重复列。
4. 没有值得记的输出 []。不要输出 JSON 以外任何文字。
5. 用户身份信息（职业、职位、角色，如"我是某行业销售经理"）不要记为 preference，
   应记为 project 或不记；这类信息只供 memory_search 按需召回，不进常驻画像。
6. 审计/核查/测试产生的一次性数字结果（如"某轮 9 条候选仅 1 条有效""线索库当前保留 4 条"
   "抓 33 条只入库 1 条"）不要记，它们会随下一轮失效；只记从中提炼的可复用规则
   （判据、踩坑、渠道可用性结论）。结果若确实有长期价值，须写成带日期的状态快照
   并标 project，且注明该结论对应的轮次。"""

JUDGE_SYSTEM = """判断两句中文记忆的语义关系，只输出一个词：
- same: 语义相同（同义改写）
- different: 两个不同的事实
- contradiction: 语义冲突矛盾（包括肯定 vs 否定，如"我玩A股"与"我不玩A股"）
不要输出任何其他文字。"""


def _api_key():
    key = os.environ.get("MINIMAX_PSO_API_KEY")
    if key:
        return key
    try:
        text = CRED.read_text(encoding="utf-8")
    except OSError as exc:
        raise RuntimeError(f"无法读取凭据文件: {exc}") from exc
    m = re.search(r"MINIMAX_PSO_API_KEY:\s*(\S+)", text)
    if not m:
        raise RuntimeError("凭据文件中找不到 MINIMAX_PSO_API_KEY")
    return m.group(1).strip()


def _chat_host(system: str, user_text: str, max_tokens: int) -> str:
    """回调宿主插件的本地 LLM 桥接路由，复用 workbuddy 订阅通道。"""
    url = os.environ.get("MEMORY_LLM_BRIDGE_URL")
    if not url:
        raise RuntimeError("host 后端缺少 MEMORY_LLM_BRIDGE_URL")
    body = json.dumps(
        {
            "system": system,
            "text": user_text,
            "max_tokens": max_tokens,
            "model": os.environ.get("MEMORY_LLM_MODEL", "hy4flash"),
            "provider": "workbuddy",
        }
    ).encode("utf-8")
    headers = {"content-type": "application/json"}
    token = os.environ.get("MEMORY_LLM_BRIDGE_TOKEN")
    if token:
        headers["x-memory-token"] = token
    req = urllib.request.Request(
        url,
        data=body,
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=100) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if not data.get("ok"):
        raise RuntimeError("LLM 桥接失败: " + str(data.get("error", "unknown")))
    return str(data.get("answer", "")).strip()


def _custom_api_key() -> str:
    """用户自带服务的 API key：只从环境变量或凭据文件现场读取，不回显。"""
    key = os.environ.get("MEMORY_LLM_API_KEY")
    if key:
        return key
    env_name = os.environ.get("MEMORY_LLM_API_KEY_ENV", "").strip()
    if env_name:
        key = os.environ.get(env_name)
        if key:
            return key
    ref = os.environ.get("MEMORY_LLM_API_KEY_CRED", "").strip()
    if ref:
        try:
            text = CRED.read_text(encoding="utf-8")
        except OSError as exc:
            raise RuntimeError(f"无法读取凭据文件: {exc}") from exc
        m = re.search(re.escape(ref) + r":\s*(\S+)", text)
        if m:
            return m.group(1).strip()
        raise RuntimeError(f"凭据文件中找不到 {ref}")
    raise RuntimeError("custom 后端缺少 API key：请配置 apiKeyEnv / apiKeyCred 或环境变量 MEMORY_LLM_API_KEY")


def _chat_custom(system: str, user_text: str, max_tokens: int) -> str:
    """用户自带服务的 OpenAI 兼容 chat/completions 端点。"""
    base = os.environ.get("MEMORY_LLM_BASE_URL", "").strip().rstrip("/")
    if not base:
        raise RuntimeError("custom 后端缺少 baseUrl")
    url = base if base.endswith("/chat/completions") else base + "/chat/completions"
    model = os.environ.get("MEMORY_LLM_MODEL", "").strip()
    if not model:
        raise RuntimeError("custom 后端缺少 model")
    body = json.dumps({
        "model": model,
        "max_tokens": max_tokens,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user_text},
        ],
    }).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "authorization": "Bearer " + _custom_api_key(),
            "content-type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    choices = data.get("choices") or []
    if not choices:
        raise RuntimeError("custom 后端返回空 choices: " + str(data.get("error", "")))
    return str(choices[0].get("message", {}).get("content") or "").strip()


def _chat_direct(system: str, user_text: str, max_tokens: int) -> str:
    """直连 MiniMax anthropic-messages 端点（旧路径，作为 fallback）。"""
    body = json.dumps(
        {
            "model": os.environ.get("MEMORY_LLM_MODEL", DEFAULT_MODEL),
            "max_tokens": max_tokens,
            "system": system,
            "messages": [{"role": "user", "content": user_text}],
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        ENDPOINT,
        data=body,
        headers={
            "x-api-key": _api_key(),
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=40) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    parts = [b.get("text", "") for b in data.get("content", []) if b.get("type") == "text"]
    return "".join(parts).strip()


def chat(system: str, user_text: str, max_tokens: int = 600) -> str:
    """按 MEMORY_LLM_BACKEND 分派：host / custom / direct。"""
    backend = os.environ.get("MEMORY_LLM_BACKEND", "direct")
    if backend == "host":
        return _chat_host(system, user_text, max_tokens)
    if backend == "custom":
        return _chat_custom(system, user_text, max_tokens)
    return _chat_direct(system, user_text, max_tokens)


def _strip_fence(text: str) -> str:
    t = text.strip()
    if t.startswith("```"):
        t = t.split("\n", 1)[-1]
        if "```" in t:
            t = t.rsplit("```", 1)[0]
    return t.strip()


def extract_facts(messages: list) -> list:
    """messages: [{"role":"user|assistant","text":"..."}] -> [{kind,content}]"""
    if not messages:
        return []
    lines = []
    for m in messages[-40:]:
        role = "用户" if m.get("role") == "user" else "助手"
        text = str(m.get("text") or "")[:1500]
        if text.strip():
            lines.append(f"[{role}] {text}")
    if not lines:
        return []
    try:
        # thinking 模型会占用输出预算，800 常被 thinking 吃光导致 content 为空。
        # 留足预算（默认 2500，可由 MEMORY_LLM_EXTRACT_MAX_TOKENS 覆盖）。
        budget = int(os.environ.get("MEMORY_LLM_EXTRACT_MAX_TOKENS", "2500"))
        raw = chat(EXTRACT_SYSTEM, "\n".join(lines), max_tokens=budget)
        data = json.loads(_strip_fence(raw))
    except Exception:
        return []
    if not isinstance(data, list):
        return []
    facts = []
    for item in data:
        if not isinstance(item, dict):
            continue
        kind = item.get("kind")
        content = str(item.get("content") or "").strip()
        if kind in KINDS and 4 <= len(content) <= 400:
            facts.append({"kind": kind, "content": content})
    return facts


def llm_judge(new: str, old: str) -> str:
    """给 MemoryStore.add 的 judge 回调：返回 same/different/contradiction。"""
    try:
        # thinking 模型（hy4flash）的 16-token 预算会被 thinking 吃光导致 content 空，
        # 判定需留余量（默认 64，可由 MEMORY_LLM_JUDGE_MAX_TOKENS 覆盖）。
        budget = int(os.environ.get("MEMORY_LLM_JUDGE_MAX_TOKENS", "64"))
        raw = chat(
            JUDGE_SYSTEM,
            f"句子A：{new}\n句子B：{old}",
            max_tokens=budget,
        ).lower()
    except Exception:
        return "different"  # 判定失败一律保守当不同，绝不误合并
    if "contradiction" in raw:
        return "contradiction"
    if re.search(r"\bsame\b", raw):
        return "same"
    return "different"
