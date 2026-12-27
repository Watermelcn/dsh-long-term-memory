"""阶段83：EXTRACT_SYSTEM / extract_facts / cmd_ingest 行为回归（注入 mock chat）。

覆盖评审 H1（敏感信息禁写不可被显式「记住」覆盖）、M1-M5（kind/判别/幂等边界/
identifiers 拦截/字段必填/不砍因果）、观测层（llmOk/llmError 区分桥接失败与判空）。
"""
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import cli  # noqa: E402
import llm_client  # noqa: E402


def with_mock_chat(responder):
    """注入 chat()，返回 (extract_facts 结果, 调用记录)。"""
    calls = []
    orig = llm_client.chat

    def fake_chat(system, text, **kw):
        calls.append((system, text, kw))
        return responder(system, text, kw)

    llm_client.chat = fake_chat
    return calls, lambda: setattr(llm_client, "chat", orig)


def extract_json(payload, messages=None):
    calls, restore = with_mock_chat(lambda s, t, k: json.dumps(payload, ensure_ascii=False))
    try:
        out = llm_client.extract_facts(messages or [{"role": "user", "text": "测试"}])
    finally:
        restore()
    return out, calls


def fact(**overrides):
    base = {
        "kind": "lesson",
        "subject": "模型输出预算配置",
        "action_or_state": "过小会被思考消耗殆尽致正文为空",
        "reasoning_or_cause": "思考过程吃光输出预算",
        "identifiers": ["max_tokens"],
        "discardable_noise": [],
    }
    base.update(overrides)
    return base


def main():
    # 提示词顶层契约：敏感禁写最高优先级、7 类 kind、输入角色边界、幂等分工
    sys_prompt = llm_client.EXTRACT_SYSTEM
    assert "【0. 最高优先级：敏感与隐私禁写（任何例外都不可覆盖）】" in sys_prompt
    assert "【1. 输入边界】" in sys_prompt
    assert all(k in sys_prompt for k in llm_client.KINDS)
    assert "下游 MemoryStore.add / llm_judge" in sys_prompt

    # 正例：带因果的通用踩坑放行，标识符补回与因果绑定均生效
    out, calls = extract_json([fact()])
    assert len(out) == 1 and out[0]["kind"] == "lesson", out
    assert "因思考过程吃光输出预算，模型输出预算配置过小" in out[0]["content"], out
    assert "max_tokens" in out[0]["content"], out
    assert calls and "敏感与隐私禁写" in calls[0][0]

    # H1：显式「记住」也不能放行敏感凭据 / 会话 id
    out, _ = extract_json([fact(
        subject="记住我的凭据",
        action_or_state="sk-abcdef1234567890, session_id=xyz",
        identifiers=["sk-abcdef1234567890"],
    )])
    assert out == [], out
    out, _ = extract_json([fact(identifiers=["sk-abcdef1234567890"])])
    assert out and "sk-abcdef1234567890" not in out[0]["content"], out

    # M4：拦截列表里的命令行/路径/版本号不得补回正文，合法阈值正常补回
    out, _ = extract_json([fact(identifiers=[
        "--verbose", "C:\\Users\\me\\x", "v1.2.1", "2500 tokens",
    ])])
    assert len(out) == 1, out
    content = out[0]["content"]
    assert "2500 tokens" in content, content
    for bad in ("--verbose", "C:\\Users\\me\\x", "v1.2.1"):
        assert bad not in content, content

    # M5：subject / action_or_state 任一为空即丢弃
    out, _ = extract_json([fact(subject=""), fact(action_or_state="")])
    assert out == [], out

    # M5：长因果句不得为凑字数被砍
    long_reason = "因为宿主桥接在 thinking 模型上会先消耗大量输出预算" * 2
    out, _ = extract_json([fact(reasoning_or_cause=long_reason)])
    assert len(out) == 1 and long_reason in out[0]["content"], out

    # 观测层：LLM 异常 → extract_facts 静默判空，但 last_llm_error 与 cmd_ingest 可区分
    _, restore = with_mock_chat(lambda s, t, k: (_ for _ in ()).throw(RuntimeError("bridge 401")))
    try:
        assert llm_client.extract_facts([{"role": "user", "text": "测试"}]) == []
        assert llm_client.last_llm_error() == "RuntimeError"
        store = SimpleNamespace()
        res = cli.cmd_ingest(store, {"messages": [{"role": "user", "text": "测试"}]})
        assert res["ok"] is False and res["error"] == "LLM_UNAVAILABLE", res
        assert res["llmOk"] is False and res["llmError"] == "RuntimeError", res
        assert res["extracted"] == 0 and res["added"] == 0, res
    finally:
        restore()

    # 成功路径：llmOk=True，llmError=None
    calls, restore = with_mock_chat(lambda s, t, k: json.dumps([fact()], ensure_ascii=False))
    added = []
    store = SimpleNamespace(add=lambda content, **kw: (added.append(content), SimpleNamespace(action="added"))[1])
    try:
        res = cli.cmd_ingest(store, {"messages": [{"role": "user", "text": "测试"}]})
        assert res["ok"] is True and res["llmOk"] is True and res["llmError"] is None, res
        assert res["extracted"] == 1 and res["added"] == 1 and len(added) == 1, res
    finally:
        restore()

    print("EXTRACT_FACTS: ALL_PASS")


if __name__ == "__main__":
    main()
