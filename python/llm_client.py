"""LLM 客户端：长期记忆抽取与模糊地带语义判定。

两种后端（由环境变量 MEMORY_LLM_BACKEND 选择，默认 host）：
- host：回调宿主插件的本地桥接路由（MEMORY_LLM_BRIDGE_URL），复用 DSH 自身的
  宿主订阅通道跑 hy4flash。凭据由宿主持有，Python 侧不接触任何 key。
  配置里的 llmModel / provider 由插件经桥接路由传给宿主。
- custom：用户自带的服务，支持两种 API 格式（由 MEMORY_LLM_API_FORMAT 选择）：
  - openai（默认）：POST {base}/chat/completions，Authorization: Bearer
  - anthropic：POST {base}/v1/messages，x-api-key + anthropic-version: 2023-06-01
  适用于 DeepSeek / OpenAI(ChatGPT) / Anthropic / 类网关注入点。
  base_url 与 model 走配置，API key 只从环境变量或凭据文件现场读取，绝不写进
  源码/命令/日志/配置。

仅用标准库 urllib，不引入新依赖。
"""
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

CRED = Path.home() / ".dsh" / ".credentials.yaml"

KINDS = ("preference", "convention", "pending", "project", "lesson", "decision", "profile_fact")

EXTRACT_SYSTEM = """你是长期记忆抽取器。只提取符合以下四类白名单之一、且值得跨会话长期记住的事实。
记忆应极其克制：宁缺毋滥，拿不准就不记。

【四类白名单】
1. 长期偏好：用户"通常/一直/习惯"如何（如"习惯用中文思考""偏好简洁直接的回答"）。
   注意区分——"这次/暂时/今天"的一次性选择不算长期偏好，不要记。
2. 项目级持续约束：用户明确要求"以后都这样/所有项目都遵守"的长期规则（如"原始材料必须落盘""发版前跑回归"）。
   必须是通用、可跨项目复用的规则；只对某个仓库/某段代码局部有效的约定（如"某 fork 仓库提交信息用中文"
   "某项目改行为要同步改注释"）不算，不要记。
3. 因果经验/踩坑：带因果、且可跨项目复用的通用教训（如"thinking 模型 max_tokens 太小会吃光输出"
   "node v24 的 zstdDecompressSync 只解多帧文件的首帧"）。只对当前代码库局部生效的排查结论不算。
4. 反复模式：同一做法在对话中被多次确认或以多种措辞出现，且明显是长期习惯而非一次性任务。

【输出 kind 映射】
- 长期偏好→preference；用户明说的待办/待确认→pending；
- 用户明确要求长期遵守的通用规则→convention；项目结论/决策→project；
- 经验教训/踩坑→lesson；已做出的技术或业务决策→decision。
拿不准属于哪一类的，宁可记 project（只按需召回），也不要记为 preference/convention。
- 经验教训/踩坑即使写成"要…""必须…""应该…"的祈使句，也记 lesson、不升格 convention；
  只有用户明确说"以后所有项目都这样"才进 convention（祈使语气不等于规则）。

【硬性拦截清单——出现以下内容一律不记】
- 具体命令行、配置参数、版本号、命令行参数；
- 针对某个具体报错的排查过程、临时绕过方案、"这次这样改"的局部改动；
- 只对当前代码库/当前仓库有效的临时约定、文件路径、环境依赖或安装步骤；
- 审计/核查/测试产生的一次性数字结果（如"某轮 9 条候选仅 1 条有效""抓 33 条只入库 1 条"）——
  它们会随下一轮失效；只记从中提炼的可复用判据，确有长期价值的状态快照须带日期并标 project。
- 例外：若用户显式说"记住"或"以后所有项目都这样"，即使是上述内容也按其性质记录
  （偏好→preference，规则→convention）。

【输出格式——必须是 JSON 数组，每项一个事实，不要输出 content 字段】
[
  {
    "kind": "preference|convention|pending|project|lesson|decision",
    "subject": "因果主体或事件核心（必填，如『模型抽取上限配置』）",
    "action_or_state": "发生了什么／偏好什么（必填，如『设为 2500 tokens』）",
    "reasoning_or_cause": "原文明确表达的原因（原文有则必填，如『MiniMax thinking 耗尽 800 tokens 导致结果为空』）；原文无原因填空字符串。禁止自行编造原因。",
    "identifiers": ["必须原样保留的模型名、命令、路径、API 名、数字阈值"],
    "discardable_noise": ["时间戳、倍率、信息来源、与旧说法的对比等可丢弃内容"]
  }
]

【字段填写规则（由代码拼接入库文本，你只负责填字段）】
- 因果绑定：若抽取的是策略／限制／配置／结论，且原文有原因，必须填 reasoning_or_cause；
  原因缺失就回原文找，原文确实没有才填空。最终入库文本会写成「因{reason}，{subject}{action}」，
  因此原因里必须写清因果链，不要只写结果。
- subject 写短主语（如『模型抽取上限配置』），action_or_state 写谓语（如『设为 2500 tokens』），
  两者拼起来要能独立成句；不要在 subject 里复述 action。
- identifiers 只列关键点，不要整句复制；代码会检查它们是否出现在最终文本中，缺的会补回。
- 一条只记一个主干事实；时间戳、倍率、来源、与旧说法对比（"取代此前…"）、推导过程一律丢进
  discardable_noise，不要写进前三个字段。字数自然收在 40 字左右，但不得为凑字数砍掉
  reasoning_or_cause 或 identifiers。
- 无值得记的输出 []。不要输出 JSON 以外任何文字。

【其他规则】
1. 只记长期事实，不记一次性闲聊、工具调用、文件内容复述、临时任务细节。
2. 标识符、命令、路径、API 名保持原样不翻译。
3. 同一事实只记一次；对话里反复强调也不重复列。
4. 用户身份信息（职业、职位、角色，如"我是某行业销售经理"）不要记为 preference，
   应记为 project 或不记；这类信息只供 memory_search 按需召回。

【示例】
反例（不要记）：
- 用户说"这次 fork 里用 Compress-Archive 打包失败，换成 .NET ZipFile 就好了" → 一次性排错+具体工具名，不记。
- 用户说"bge-m3 模型放在 C:/Users/xxx/models 目录" → 任务特定路径，不记。
- 用户说"这一轮抓了 33 条线索只入库 1 条" → 一次性数字，不记。
正例（要记）：
- 用户说"我偏好用 .NET ZipFile 而不是 Compress-Archive 做打包" → preference：
  「用户偏好用 .NET ZipFile 而非 Compress-Archive 做文件打包」。
- 用户说"以后所有项目改行为都要同步更新解释为什么的长注释" → convention（用户明确要求的通用规则）。
- 用户说"thinking 模型的 max_tokens 太小会被思考吃光、导致正文为空" → lesson（通用可复用踩坑）。
- 用户说"改写 Git 历史前要先 git bundle 封存完整历史" → lesson（写成"要…"也是踩坑经验，不升格 convention）。
- 用户说"以后所有项目改 Git 历史前都要先 git bundle 封存" → convention（用户明确要求通用规则）。
结构化输出示例：
- 用户说"抽取上限 2500 tokens，因 MiniMax thinking 耗尽 800 tokens 导致结果为空"
  → {"kind":"lesson","subject":"模型抽取上限配置","action_or_state":"设为 2500 tokens",
     "reasoning_or_cause":"MiniMax thinking 耗尽 800 tokens 导致结果为空",
     "identifiers":["MiniMax","2500 tokens","800 tokens"],"discardable_noise":[]}
  最终入库：「因 MiniMax thinking 耗尽 800 tokens 导致结果为空，模型抽取上限配置设为 2500 tokens。」
- 用户说"以后所有项目改行为都要同步更新解释为什么的长注释" → kind=convention，
  subject="修改行为", action_or_state="同步更新解释原因的长注释", reasoning_or_cause=""。
- 用户说"我偏好用 .NET ZipFile 而不是 Compress-Archive 做打包" → kind=preference，
  subject="用户", action_or_state="偏好用 .NET ZipFile 而非 Compress-Archive 做文件打包",
  identifiers=[".NET ZipFile","Compress-Archive"]。"""

JUDGE_SYSTEM = """判断两句中文记忆的语义关系（句子A=新事实，句子B=已有旧记忆），只输出一个词：
- same: 语义相同（同义改写）
- merge: 两句描述同一核心事实但各有关键细节，需要融合成一条才完整。
  典型：A"主力 HY4 Flash，弃用 MiniMax"，B"主力 HY4 Flash，不改默认配置、手动切换"——
  同指"主力模型切换"事件但关键点不同，应输出 merge。
- different: 两个不同的事实（核心主体/事件不同）
- contradiction: 语义冲突矛盾（包括肯定 vs 否定，如"我玩A股"与"我不玩A股"）
- outdated: 句子B描述的旧事实已被句子A推翻/取代（明确的时间先后，旧结论不再成立）。
  典型：A"我现在改用 HY4 Flash 做主力"，B"用户主力模型是 MiniMax"——
  B 是过期信息，应标 outdated。若只是抽象冲突、无新旧时序，判 contradiction。
注意：详略差异、措辞发散、附加细节不算 different；只有核心事实不同才是 different。
不要把"同一事件的两种表述"判成 different。不要输出任何其他文字。"""

MERGE_SYSTEM = """把两条描述同一核心事实的中文记忆融合成一条最优表述。
要求：
- 保留两条里所有关键细节、因果和标识符，不要丢信息；
- 去掉重复措辞、时间戳、与旧说法的对比；
- 写成一句独立、自包含的中文（脱离上下文也能懂），字数自然收在 60 字左右；
- 只输出融合后的记忆文本，不要解释、不要引号、不要 JSON。"""


def _diag(context: str, exc: Exception):
    """诊断只记异常类别，绝不记录 URL / 响应体 / 凭据。"""
    if os.environ.get("MEMORY_LLM_DEBUG") == "1":
        sys.stderr.write(f"[memory-llm] {context}: {type(exc).__name__}\n")


def _safe_http_error(kind: str, exc: Exception) -> RuntimeError:
    """把 urllib 异常折叠为不含 URL / token 的固定文案。"""
    status = getattr(exc, "code", None)
    return RuntimeError(f"{kind} 返回 HTTP {status}" if status else f"{kind} 网络不可用")


def _chat_host(system: str, user_text: str, max_tokens: int) -> str:
    """回调宿主插件的本地 LLM 桥接路由，复用宿主订阅通道。"""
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
    try:
        with urllib.request.urlopen(req, timeout=100) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise _safe_http_error("LLM 桥接", exc) from None
    except urllib.error.URLError:
        raise RuntimeError("LLM 桥接网络不可用") from None
    except (ValueError, TypeError):
        raise RuntimeError("LLM 桥接返回格式异常") from None
    if not data.get("ok"):
        raise RuntimeError("LLM 桥接失败（错误详情已脱敏）")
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
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", ref):
            raise RuntimeError("凭据键名格式非法")
        try:
            lines = CRED.read_text(encoding="utf-8").splitlines()
        except OSError:
            raise RuntimeError("无法读取凭据文件") from None
        for line in lines:
            m = re.match(r"^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*[\"']?([^\"'\s#]+)", line)
            if m and m.group(1) == ref:
                return m.group(2)
        raise RuntimeError("凭据文件中找不到指定键名")
    raise RuntimeError("custom 后端缺少 API key：请配置 apiKeyEnv / apiKeyCred 或环境变量 MEMORY_LLM_API_KEY")


def _chat_custom_openai(system: str, user_text: str, max_tokens: int, base: str, model: str) -> str:
    """OpenAI 兼容 chat/completions 格式。"""
    url = base if base.endswith("/chat/completions") else base + "/chat/completions"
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
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise _safe_http_error("custom(openai)", exc) from None
    except urllib.error.URLError:
        raise RuntimeError("custom(openai) 网络不可用") from None
    except (ValueError, TypeError):
        raise RuntimeError("custom(openai) 返回格式异常") from None
    choices = data.get("choices") or []
    if not choices:
        raise RuntimeError("custom(openai) 返回空 choices")
    return str(choices[0].get("message", {}).get("content") or "").strip()


def _chat_custom_anthropic(system: str, user_text: str, max_tokens: int, base: str, model: str) -> str:
    """Anthropic messages 格式：POST {base}/v1/messages，x-api-key + anthropic-version。"""
    url = base if base.endswith("/v1/messages") else base.rstrip("/") + "/v1/messages"
    body = json.dumps({
        "model": model,
        "max_tokens": max_tokens,
        "system": system,
        "messages": [{"role": "user", "content": user_text}],
    }).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "x-api-key": _custom_api_key(),
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise _safe_http_error("custom(anthropic)", exc) from None
    except urllib.error.URLError:
        raise RuntimeError("custom(anthropic) 网络不可用") from None
    except (ValueError, TypeError):
        raise RuntimeError("custom(anthropic) 返回格式异常") from None
    parts = [b.get("text", "") for b in data.get("content", []) if b.get("type") == "text"]
    return "".join(parts).strip()


def _chat_custom(system: str, user_text: str, max_tokens: int) -> str:
    """用户自带服务：按 MEMORY_LLM_API_FORMAT 选 openai / anthropic 格式。"""
    base = os.environ.get("MEMORY_LLM_BASE_URL", "").strip().rstrip("/")
    if not base:
        raise RuntimeError("custom 后端缺少 baseUrl")
    model = os.environ.get("MEMORY_LLM_MODEL", "").strip()
    if not model:
        raise RuntimeError("custom 后端缺少 model")
    fmt = os.environ.get("MEMORY_LLM_API_FORMAT", "openai").strip().lower()
    if fmt == "anthropic":
        return _chat_custom_anthropic(system, user_text, max_tokens, base, model)
    if fmt == "openai":
        return _chat_custom_openai(system, user_text, max_tokens, base, model)
    raise RuntimeError(f"未知的 MEMORY_LLM_API_FORMAT: {fmt}（仅支持 openai / anthropic）")


def chat(system: str, user_text: str, max_tokens: int = 600) -> str:
    """按 MEMORY_LLM_BACKEND 分派：host / custom。"""
    backend = os.environ.get("MEMORY_LLM_BACKEND", "host").strip().lower()
    if backend == "custom":
        return _chat_custom(system, user_text, max_tokens)
    return _chat_host(system, user_text, max_tokens)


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
    except Exception as exc:
        _diag("extract_facts", exc)
        return []
    if not isinstance(data, list):
        return []
    facts = []
    for item in data:
        if not isinstance(item, dict):
            continue
        kind = item.get("kind")
        if kind not in KINDS:
            continue
        # 结构化提取——从 JSON 字段拼文本，代码负责因果绑定与标识符补全，
        # 不再让 LLM 自己权衡"骨架 vs 细节"（自然语言描述管不住）。
        subject = str(item.get("subject") or "").strip()
        action = str(item.get("action_or_state") or "").strip()
        reason = str(item.get("reasoning_or_cause") or "").strip()
        identifiers = item.get("identifiers") or []
        if not isinstance(identifiers, list):
            identifiers = []
        identifiers = [str(x).strip() for x in identifiers if str(x).strip()]
        if not subject and not action:
            continue
        content = f"因{reason}，{subject}{action}。" if reason else f"{subject}{action}。"
        # 标识符校验：LLM 可能因浓缩漏掉关键点，代码检查并补回（不盲扫正则，
        # 只核对结构化 identifiers 字段里列出的内容）。
        for ident in identifiers:
            if ident not in content:
                content += f"（关键标识：{ident}）"
        content = content.strip()
        if 4 <= len(content) <= 400:
            facts.append({"kind": kind, "content": content})
    return facts


def llm_judge(new: str, old: str) -> str:
    """给 MemoryStore.add 的 judge 回调：返回 same/merge/different/contradiction/outdated。"""
    try:
        # thinking 模型（hy4flash）的 16-token 预算会被 thinking 吃光导致 content 空，
        # 判定需留余量（默认 64，可由 MEMORY_LLM_JUDGE_MAX_TOKENS 覆盖）。
        budget = int(os.environ.get("MEMORY_LLM_JUDGE_MAX_TOKENS", "64"))
        raw = chat(
            JUDGE_SYSTEM,
            f"句子A：{new}\n句子B：{old}",
            max_tokens=budget,
        ).lower()
    except Exception as exc:
        _diag("llm_judge", exc)
        return "different"  # 判定失败一律保守当不同，绝不误合并
    # 锚定单 token 输出。否定/复合句（"not same" / "same or different"）
    # 一律判 different，绝不因子串匹配误合并或误标过时。
    m = re.fullmatch(r"\s*(same|merge|different|contradiction|outdated)\s*[.!。；;]?\s*", raw)
    return m.group(1) if m else "different"


def llm_merge(new: str, old: str) -> str:
    """把同一核心事实的详略两版融合成一条（judge 返回 merge 时调用）。

    失败时返回空串，MemoryStore.add 会保守当 different 继续新增，绝不丢数据。
    """
    try:
        budget = int(os.environ.get("MEMORY_LLM_MERGE_MAX_TOKENS", "600"))
        merged = chat(
            MERGE_SYSTEM,
            f"记忆A：{new}\n记忆B：{old}",
            max_tokens=budget,
        ).strip()
    except Exception as exc:
        _diag("llm_merge", exc)
        return ""
    return merged
