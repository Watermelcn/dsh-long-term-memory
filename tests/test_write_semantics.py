"""阶段85：写入侧 H1 敏感禁写、M4 显式重复升格、M2 kind 与 L3 单向摘要契约回归。"""
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import cli  # noqa: E402
import memory_store  # noqa: E402


class FakeBackend:
    def embed(self, texts):
        return np.array([[1.0] + [0.0] * (memory_store.DIM - 1) for _ in texts], dtype=np.float32)


def main():
    # H1：手写通道与抽取侧共用敏感红线，显式 explicit=True 也不能覆盖
    res = SimpleNamespace(action="added", id="abcdef12", similarity=0.0, detail="", warning="")
    calls = []
    store = SimpleNamespace(
        add=lambda content, **kw: (calls.append((content, kw)), res)[1],
        conn=SimpleNamespace(execute=lambda *a: SimpleNamespace(
            fetchone=lambda: {"evidence": "strong", "hits": 3})),
    )
    for bad in ("记住我的 token 是 sk-abcdef1234567890", "session_id=xyz-12345",
                "api_key: mysecret", "uid=10086", "https://example.com/a?x=1",
                "凭据在 C:\\Users\\me\\.dsh\\.credentials.yaml"):
        out = cli.cmd_add(store, {"content": bad, "explicit": True})
        assert out["ok"] is False and out["error"] == "SENSITIVE_CONTENT_BLOCKED", (bad, out)
    assert calls == [], calls

    # 阶段84 口径的通用命令/版本标识正例（新增与更新共用）
    good = "Windows 下 git -c user.email= 显式传空值避免回退全局邮箱"

    # H2：memory_update 写路径同样受敏感红线约束，快照也不会留存敏感副本
    upd_calls = []
    upd_store = SimpleNamespace(update=lambda mid, content: (upd_calls.append((mid, content)), True)[1])
    for bad in ("把之前那条改成我的 token 是 sk-abcdef1234567890", "昵称改成 session_id=xyz-12345",
                "api_key: mysecret", "https://example.com/a?x=1",
                "凭据在 C:\\Users\\me\\.dsh\\.credentials.yaml"):
        out = cli.cmd_update(upd_store, {"id": "abcdef12", "content": bad})
        assert out["ok"] is False and out["error"] == "SENSITIVE_CONTENT_BLOCKED", (bad, out)
    assert upd_calls == [], upd_calls
    out = cli.cmd_update(upd_store, {"id": "abcdef12", "content": good})
    assert out["ok"] is True and upd_calls == [("abcdef12", good)], out

    # 阶段84 口径：通用命令/版本标识不该被误拦（写路径）
    out = cli.cmd_add(store, {"content": good, "explicit": True})
    assert out["ok"] is True and len(calls) == 1 and calls[0][1]["strong"] is True, out

    # M2：默认 kind=project、非法 kind 显式报错、profile_fact 合法
    calls.clear()
    cli.cmd_add(store, {"content": good})
    assert calls[0][1]["kind"] == "project", calls
    bad_kind = cli.cmd_add(store, {"content": good, "kind": "unknown_kind"})
    assert bad_kind["ok"] is False and bad_kind["error"] == "INVALID_KIND", bad_kind
    cli.cmd_add(store, {"content": good, "kind": "profile_fact"})
    assert calls[-1][1]["kind"] == "profile_fact", calls

    # M4：真实 SQL 路径——显式「记住 X」命中 duplicate 时升格旧条为永久 strong
    with tempfile.TemporaryDirectory() as tmp:
        ms = memory_store.MemoryStore(
            db_path=Path(tmp) / "memories.sqlite",
            backend=FakeBackend(),
            judge=lambda a, b: "same",
        )
        try:
            r1 = cli.cmd_add(ms, {"content": good, "kind": "lesson"})
            assert r1["action"] == "added", r1
            old_id = r1["id"]
            row = ms.conn.execute(
                "SELECT evidence, hits, expires_at FROM memories WHERE id=?", (old_id,)
            ).fetchone()
            assert row["evidence"] == "weak", tuple(row)
            r2 = cli.cmd_add(ms, {"content": good, "explicit": True})
            assert r2["action"] == "duplicate" and r2["id"] == old_id, r2
            assert "升格为永久 strong" in r2["detail"], r2
            row = ms.conn.execute(
                "SELECT evidence, hits, expires_at FROM memories WHERE id=?", (old_id,)
            ).fetchone()
            assert row["evidence"] == "strong" and row["expires_at"] is None, tuple(row)
        finally:
            ms.conn.close()

    # L3 / M1 文案契约（与代码行为同口径）
    root = Path(__file__).resolve().parents[1]
    js = (root / "index.js").read_text(encoding="utf-8")
    assert "敏感/隐私禁写清单" in js and "一句话单向摘要" in js and "判重写入不受「不要检索」限制" in js
    assert "以后所有项目都这样" in js and "默认及拿不准时兜底" in js
    snippet = (root / "AGENTS-SNIPPET.md").read_text(encoding="utf-8")
    assert "同一禁写清单" in snippet and "不受「不要检索」限制" in snippet
    print("WRITE_SEMANTICS: ALL_PASS")


if __name__ == "__main__":
    main()
