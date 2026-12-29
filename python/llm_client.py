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

EXTRACT_SYSTEM = """你是长期记忆抽取器。只提取值得跨会话长期复用的事实；宁缺毋滥；每条最终入库文本 ≤60 字符。

【0. 最高优先级：敏感与隐私禁写（任何例外都不可覆盖）】
以下信息一律不得进入记忆的任何字段（含 subject / action_or_state / reasoning_or_cause / identifiers / discardable_noise）：
- API Key、Token、密码、cookie、会话 id、uid、用户昵称 / 账号名 / 邮箱 / 手机号 / 身份证 / 银行卡；
- 请求 URL、带鉴权参数的链接、原始响应体、HTTP 头、凭据文件路径；
- 只写单向摘要与可复用判据，绝不写原始值。即使用户显式说「记住」，涉及上述字段也必须跳过，或只保留不含敏感值的抽象规则；返回 [] 是正确选择。

【1. 输入边界】
从用户陈述、用户明确确认的结论，以及助手对用户问题的总结、结论、经验归纳中抽取；
助手自己的结论/归纳可抽，引用或复述原文不抽。忽略助手消息中复述的既有记忆、
逐字照搬的规则文本、宿主注入的 system-reminder / AGENTS.md 规则段、
阶段性审核状态与任务进度快照，以及转述的工具原始输出；用户的一次性想法、指令、同意/执行确认
本身不构成长期事实，除非其中包含可复用判据。

【2. 允许抽取的 kind（7 类，判据）】
- preference：用户「通常 / 一直 / 习惯」如何的长期偏好；「这次 / 暂时 / 今天」不算。
- convention：用户明确要求「以后所有项目都这样」的通用规则（唯一授权门槛；祈使语气不算）。
- lesson：带因果、可跨项目复用的踩坑或经验；写成「要…」「必须…」也记 lesson，不升格 convention。
- profile_fact：用户明确告知的职业 / 背景长期抽象摘要，且不含任何可识别个人的字段（昵称 / uid / 账号名禁记）。
- pending：用户明确说「待确认 / 待办」的项目级事项（一般不升格为全局约定）。
- decision：已做出的技术或业务决策，须带取舍理由（「选 A 不选 B，因为…」）。
- project：用户明确确认的稳定项目现状或长期约束（不含阶段性审核状态、门禁结论与任务进度快照）；
  确定值得记但类别拿不准时默认记 project。

【3. 判别优先级】
- 拿不准是否值得长期记 → 不记；确定值得记、只是类别拿不准 → project。
- decision 与 project：有明确取舍与理由的选路 → decision；仅陈述状态 / 结论 → project。
- 全局规则只有「以后所有项目都这样」一种授权措辞，不得对同一句话得出相反判决。

【4. 硬性拦截清单——以下内容不得作为事实主体】
- 任务特定路径、环境依赖与安装步骤；针对具体报错的排查过程、临时绕过方案、「这次这样改」的局部改动；
- 只对当前代码库 / 当前仓库有效的临时约定；
- 审计 / 核查 / 测试产生的一次性数字结果，只记从中提炼的可复用判据。
- 阶段编号 / 审核状态 / 门禁结论 / 测试项数与套件口径 / 临时暂缓决定 / 任务进度快照，
  以及工具输出与日志原文；这些会随下一轮开发失效或自相矛盾，不得入库。
- 长度口径：最终入库文本单条 ≤60 字符（码点）；超限须浓缩概括、去除可丢弃噪声，不得删因果链或关键标识；仍超则按「一条一个主干事实」拆条，不截断、不静默丢弃。
- 不拦：作为可复用经验关键标识的通用命令行、参数、配置项与版本号（如 Windows 下 git -c user.email=、
  PowerShell 5.1 BOM、Node v24 zstd 首帧、max_tokens / maxTokens），只要换个项目仍成立；
  命令与版本仅作必要标识，不得整段复制排错过程。
- 例外仅限：不涉及第 0 节敏感字段、且确属长期偏好、跨项目通用规则或带因果的可复用经验的用户显式要求。

【5. 幂等边界】
- 反复模式须有多条独立印证（不同时间或不同措辞）共同确立长期习惯，抽一条；同一句复述不算新增。
- 批内去重由你负责（同一事实只列一条）；跨批次去重与融合由下游 MemoryStore.add / llm_judge 负责。

【6. 输出格式——必须是 JSON 数组，每项一个事实，不要输出 content 字段】
[
  {
    "kind": "preference|convention|pending|project|lesson|decision|profile_fact",
    "subject": "短主语（必填，≤20 字符，如『模型抽取上限配置』）",
    "action_or_state": "谓语 / 偏好 / 状态（必填，如『设为 2500 tokens』）",
    "reasoning_or_cause": "原文明确表达的原因（原文有则必填，无则空字符串，禁止编造）",
    "identifiers": ["关键标识，如模型名、API 名、数字阈值，以及通用命令/参数/版本号（非敏感、非本机绝对路径）"],
    "discardable_noise": ["时间戳、倍率、信息来源、与旧说法的对比等可丢弃内容"]
  }
]

【7. 字段填写规则（由代码拼接入库文本）】
- 因果绑定：策略 / 限制 / 配置 / 结论若原文有原因，必须填 reasoning_or_cause，写清因果链；最终入库文本为「因{reason}，{subject}{action}。」
- subject 与 action_or_state 均必填，两者拼起来要能独立成句；不要在 subject 复述 action。
- identifiers 只列关键点，不得含第 0 节敏感信息或任务特定绝对路径；通用工具/运行时的命令、参数与版本号在跨项目经验中允许保留，代码会校验并补回缺失的关键标识。
- 一条只记一个主干事实；第二个事实必须另起一项拆条，不得塞进 reasoning_or_cause 或 identifiers；
  时间戳、倍率、来源、与旧说法对比、推导过程一律进 discardable_noise。
- 不冗余，但不得为凑字数砍掉因果链或关键标识符；单条 ≤60 字符优先靠浓缩概括与去噪达成，
  仍超则按上一条拆条，不截断。无值得记的输出 []，不要输出 JSON 以外任何文字。

【示例】
反例（不要记）：
- 「这次 fork 里用 Compress-Archive 打包失败，换成 .NET ZipFile 就好了」→ 一次性排错 + 具体工具名。
- 「bge-m3 模型放在 C:/Users/xxx/models 目录」→ 任务特定路径。
- 「这一轮抓了 33 条线索只入库 1 条」→ 一次性数字。
- 「某阶段④门禁 PASS / 测试套件是 11 项关键行为回归」→ 阶段性审核状态与一次性口径，会随时间失效。
- 「记住我的 token 是 xxx / 会话 id 是 yyy」→ 第 0 节敏感信息，例外不可覆盖。
正例（要记）：
- 「我偏好用 .NET ZipFile 而不是 Compress-Archive 做打包」→ preference，subject="用户"，action_or_state="偏好用 .NET ZipFile 而非 Compress-Archive 做文件打包"，identifiers=[".NET ZipFile","Compress-Archive"]，reasoning_or_cause=""。
- 「以后所有项目改行为都要同步更新解释为什么的长注释」→ convention，subject="修改行为"，action_or_state="同步更新解释原因的长注释"，reasoning_or_cause=""，identifiers=[]，discardable_noise=[]。
- 「thinking 模型的 max_tokens 太小会被思考吃光、导致正文为空」→ lesson，subject="thinking 模型输出预算配置"，action_or_state="过小会被思考消耗殆尽致正文为空"，reasoning_or_cause="思考过程吃光输出预算"，identifiers=["max_tokens"]，discardable_noise=[]。
- 「改写 Git 历史前要先 git bundle 封存完整历史」→ lesson（写成「要…」也是经验，不升格 convention）。
- 「我长期从事销售工作」→ profile_fact，subject="用户职业背景"，action_or_state="长期从事销售工作"，不含昵称 / uid。
结构化完整示例：
- 「抽取上限设为 2500 tokens，因 MiniMax thinking 耗尽 800 tokens 导致结果为空」
  → {"kind":"lesson","subject":"模型抽取上限配置","action_or_state":"设为 2500 tokens",
     "reasoning_or_cause":"MiniMax thinking 耗尽 800 tokens 导致结果为空",
     "identifiers":["MiniMax","2500 tokens","800 tokens"],"discardable_noise":[]}
  最终入库：「因 MiniMax thinking 耗尽 800 tokens 导致结果为空，模型抽取上限配置设为 2500 tokens。」"""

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


_LAST_LLM_ERROR_CODE = None

# 宿主 llm.stream 异常码白名单：只映射到固定错误码，绝不把 e.code 原文回传/落盘。
_BRIDGE_CODE_MAP = {
    "UNAUTHORIZED": "LLM_BRIDGE_UNAUTHORIZED",
    "AUTH_REQUIRED": "LLM_BRIDGE_UNAUTHORIZED",
    "HTTP_401": "LLM_BRIDGE_UNAUTHORIZED",
    "NO_LLM_SERVICE": "LLM_BRIDGE_NO_SERVICE",
    "NO_ADAPTER": "LLM_BRIDGE_NO_SERVICE",
    "RATE_LIMITED": "LLM_BRIDGE_RATE_LIMITED",
    "ABORTED": "LLM_BRIDGE_STREAM_ERROR",
    "TIMEOUT": "LLM_BRIDGE_STREAM_ERROR",
    "STREAM_ERROR": "LLM_BRIDGE_STREAM_ERROR",
    "CONCURRENCY": "LLM_BRIDGE_STREAM_ERROR",
}


def _llm_fail(code: str, message: str) -> RuntimeError:
    """记录固定错误码并返回脱敏异常；错误码可跨进程透出，绝不携带 URL / 响应体。"""
    global _LAST_LLM_ERROR_CODE
    _LAST_LLM_ERROR_CODE = code
    return RuntimeError(message)


def _chat_host(system: str, user_text: str, max_tokens: int) -> str:
    """回调宿主插件的本地 LLM 桥接路由，复用宿主订阅通道。"""
    url = os.environ.get("MEMORY_LLM_BRIDGE_URL")
    if not url:
        raise _llm_fail("LLM_BRIDGE_ERROR", "host 后端缺少 MEMORY_LLM_BRIDGE_URL")
    body = json.dumps(
        {
            "system": system,
            "text": user_text,
            "maxTokens": max_tokens,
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
        status = getattr(exc, "code", None)
        if status in (401, 403):
            code = "LLM_BRIDGE_UNAUTHORIZED"
        elif status == 429:
            code = "LLM_BRIDGE_RATE_LIMITED"
        elif isinstance(status, int) and status >= 500:
            code = "LLM_BRIDGE_UNAVAILABLE"
        else:
            code = "LLM_BRIDGE_ERROR"
        raise _llm_fail(code, str(_safe_http_error("LLM 桥接", exc))) from None
    except urllib.error.URLError:
        raise _llm_fail("LLM_BRIDGE_STREAM_ERROR", "LLM 桥接网络不可用") from None
    except (ValueError, TypeError):
        raise _llm_fail("LLM_PARSE_ERROR", "LLM 桥接返回格式异常") from None
    if not data.get("ok"):
        raw_code = data.get("code")
        code = _BRIDGE_CODE_MAP.get(raw_code, "LLM_BRIDGE_ERROR") if isinstance(raw_code, str) else "LLM_BRIDGE_ERROR"
        raise _llm_fail(code, "LLM 桥接失败（错误详情已脱敏）")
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


# 脱敏诊断状态：只记异常类名，供 cmd_ingest 区分「桥接失败」与「模型判空」。
_LAST_LLM_ERROR = None

# 与 EXTRACT_SYSTEM 第 0 / 4 节同口径的代码侧兜底：拦截凭据/标识值与任务特定绝对路径。
# 通用命令行参数、配置项与版本号（跨项目可复用经验的关键标识）不在此拦截。
_SENSITIVE_RE = re.compile(
    r"(?i)(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}"
    r"|AKIA[0-9A-Z]{12,}|bearer\s+\S+|api[_-]?key\s*[:=]|access[_-]?token\s*[:=]"
    r"|password\s*[:=]|passwd\s*[:=]|cookie\s*[:=]|session[_-]?id\s*[:=]"
    r"|\buid\s*[:=]|credentials\.yaml|https?://)"
)
_BLOCKED_IDENT_RE = re.compile(
    r"(?i)([A-Za-z]:\\|\\\\Users\\\\|/(?:Users|home|tmp)/)"
)
# 个人目录绝对路径兜底：只拦含用户主目录的路径，不误伤通用命令/版本标识。
_PERSONAL_PATH_RE = re.compile(
    r"(?i)([A-Za-z]:\\Users\\|\\\\Users\\|/(?:Users|home)/[^/\s\"']+)"
)


def last_llm_error():
    """返回最近一次 extract_facts 的 LLM 异常类名（脱敏），无异常返回 None。"""
    return _LAST_LLM_ERROR


def last_llm_error_code():
    """返回最近一次 extract_facts 的固定错误码（脱敏），无异常返回 None。"""
    return _LAST_LLM_ERROR_CODE


_INJECTED_CONTEXT_RE = re.compile(
    r"<system-reminder\b[^>]*>[\s\S]*?</system-reminder>"
    r"|<!--\s*dsh-long-term-memory:rules-begin\s*-->[\s\S]*?<!--\s*dsh-long-term-memory:rules-end\s*-->",
    re.IGNORECASE,
)


def _strip_injected_context(text: str) -> str:
    """剥离宿主注入的 system-reminder 与 AGENTS.md 长期记忆规则段（代码兜底）。"""
    return _INJECTED_CONTEXT_RE.sub("", str(text or "")).strip()


def extract_facts(messages: list) -> list:
    """messages: [{"role":"user|assistant","text":"..."}] -> [{kind,content}]"""
    global _LAST_LLM_ERROR, _LAST_LLM_ERROR_CODE
    _LAST_LLM_ERROR = None
    _LAST_LLM_ERROR_CODE = None
    if not messages:
        return []
    lines = []
    for m in messages[-40:]:
        role = "用户" if m.get("role") == "user" else "助手"
        text = _strip_injected_context(m.get("text"))[:1500]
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
        _LAST_LLM_ERROR = type(exc).__name__
        if _LAST_LLM_ERROR_CODE is None:
            _LAST_LLM_ERROR_CODE = (
                "LLM_PARSE_ERROR" if isinstance(exc, (ValueError, TypeError)) else "LLM_UNAVAILABLE"
            )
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
        if not subject or not action:
            continue
        content = f"因{reason}，{subject}{action}。" if reason else f"{subject}{action}。"
        # 敏感信息兜底：具体凭据/URL/会话 id 与个人目录绝对路径一律丢弃，与提示词第 0 节同口径。
        if _SENSITIVE_RE.search(content) or _PERSONAL_PATH_RE.search(content):
            continue
        # 标识符校验：LLM 可能因浓缩漏掉关键点，代码检查并补回（不盲扫正则，
        # 只核对结构化 identifiers 字段里列出的内容；补回走同一套敏感/拦截校验）。
        for ident in identifiers:
            if ident not in content:
                if _SENSITIVE_RE.search(ident) or _BLOCKED_IDENT_RE.search(ident):
                    continue
                content += f"（关键标识：{ident}）"
        content = content.strip()
        # 阶段105 M2：提示词硬化（单条 ≤60 字符、浓缩去噪、仍超则拆条）生效后收紧上限。
        # 超限静默丢弃整条，避免长段原文照搬入库；因果与标识由提示词保障，不在代码侧截断。
        if 4 <= len(content) <= 60:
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
