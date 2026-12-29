"""阶段101：桥接错误码细分与白名单透出回归（注入 urlopen，不发真实请求）。

覆盖 401/403/429/5xx/URLError 与宿主 e.code 白名单映射；断言脱敏、无 URL/凭据外泄，
且固定错误码能经 cmd_ingest 跨进程契约透出到 Node 侧诊断账本。
"""
import io
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import cli  # noqa: E402
import llm_client  # noqa: E402

MESSAGES = [{"role": "user", "text": "测试"}]
OLD_URL = os.environ.get("MEMORY_LLM_BRIDGE_URL")
OLD_TOKEN = os.environ.get("MEMORY_LLM_BRIDGE_TOKEN")


def with_urlopen(responder):
    orig = urllib.request.urlopen
    urllib.request.urlopen = responder
    return lambda: setattr(urllib.request.urlopen, 'urlopen', orig)


def http_error(status):
    return urllib.error.HTTPError(
        "http://127.0.0.1/secret?token=EXAMPLE", status, "denied", {}, io.BytesIO(b"")
    )


def json_response(payload):
    return io.BytesIO(json.dumps(payload).encode("utf-8"))


def ingest():
    return cli.cmd_ingest(SimpleNamespace(), {"messages": MESSAGES})


def main():
    os.environ["MEMORY_LLM_BRIDGE_URL"] = "http://127.0.0.1:1/plugins/long-term-memory/llm"
    os.environ["MEMORY_LLM_BRIDGE_TOKEN"] = "dummy-bridge-token"
    try:
        cases = [
            ("HTTP 401 → 独立鉴权码", lambda req, timeout: (_ for _ in ()).throw(http_error(401)), "LLM_BRIDGE_UNAUTHORIZED"),
            ("HTTP 403 → 独立鉴权码", lambda req, timeout: (_ for _ in ()).throw(http_error(403)), "LLM_BRIDGE_UNAUTHORIZED"),
            ("HTTP 429 → 限流码", lambda req, timeout: (_ for _ in ()).throw(http_error(429)), "LLM_BRIDGE_RATE_LIMITED"),
            ("HTTP 500 → 不可用码", lambda req, timeout: (_ for _ in ()).throw(http_error(500)), "LLM_BRIDGE_UNAVAILABLE"),
            ("URLError → 流中断码", lambda req, timeout: (_ for _ in ()).throw(urllib.error.URLError("refused")), "LLM_BRIDGE_STREAM_ERROR"),
            ("host code NO_LLM_SERVICE → 白名单码", lambda req, timeout: json_response({"ok": False, "error": "BRIDGE_ERROR", "code": "NO_LLM_SERVICE"}), "LLM_BRIDGE_NO_SERVICE"),
            ("host code ABORTED → 流中断码", lambda req, timeout: json_response({"ok": False, "error": "BRIDGE_ERROR", "code": "ABORTED"}), "LLM_BRIDGE_STREAM_ERROR"),
            ("host code 未知值 → 通用码", lambda req, timeout: json_response({"ok": False, "error": "BRIDGE_ERROR", "code": "https://evil.example/leak"}), "LLM_BRIDGE_ERROR"),
            ("host code 非字符串 → 通用码", lambda req, timeout: json_response({"ok": False, "error": "BRIDGE_ERROR", "code": 401}), "LLM_BRIDGE_ERROR"),
        ]
        for name, responder, expected in cases:
            restore = with_urlopen(responder)
            try:
                res = ingest()
                assert res["ok"] is False and res["error"] == expected, (name, res)
                assert res["llmOk"] is False and res["extracted"] == 0, (name, res)
                assert "EXAMPLE" not in json.dumps(res, ensure_ascii=False), (name, res)
                assert llm_client.last_llm_error_code() == expected, (name, llm_client.last_llm_error_code())
            finally:
                restore()
        print("BRIDGE_ERROR_CODES_PY: ALL_PASS")
    finally:
        if OLD_URL is None:
            os.environ.pop("MEMORY_LLM_BRIDGE_URL", None)
        else:
            os.environ["MEMORY_LLM_BRIDGE_URL"] = OLD_URL
        if OLD_TOKEN is None:
            os.environ.pop("MEMORY_LLM_BRIDGE_TOKEN", None)
        else:
            os.environ["MEMORY_LLM_BRIDGE_TOKEN"] = OLD_TOKEN


if __name__ == "__main__":
    main()
