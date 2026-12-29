"""阶段85：写入侧 H1 敏感禁写、M4 显式重复升格、M2 kind 与 L3 单向摘要契约回归。"""
import contextlib
import io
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


def _merge_strong_check():
    """阶段106：merge 继承旧条永久 strong/不过期与 evidence_reason，不降级为 weak。"""
    class CosineBackend:
        def embed(self, texts):
            return np.array([[0.8, 0.6] + [0.0] * (memory_store.DIM - 2)
                             for _ in texts], dtype=np.float32)

    merged_text = "因用户未系统学过编程语言，回复尽量通俗易懂且简洁，全程中文，直接给答案"
    with tempfile.TemporaryDirectory() as tmp:
        ms = memory_store.MemoryStore(
            db_path=Path(tmp) / "memories.sqlite",
            backend=CosineBackend(),
            judge=lambda a, b: "merge",
            merger=lambda new, old: merged_text,
        )
        v1 = np.array([1.0] + [0.0] * (memory_store.DIM - 1), dtype=np.float32)
        old_id = "oldstrong1"
        ms._insert(old_id, "用户偏好：回复尽量简洁，直接给答案/结果，全程中文", v1,
                   "preference", None, None, None, 1700000000,
                   {"source": "memory_add", "evidence_reason": "user-confirmed-constraint"},
                   strong=True)
        ms.conn.commit()
        assert ms.permanent_count() == 1

        r = ms.add("因用户未系统学过编程语言，希望回复通俗易懂且简洁，全程中文，直接给答案",
                   kind="preference")
        assert r.action == "merged" and r.id != old_id, r
        row = ms.conn.execute(
            "SELECT evidence, expires_at, metadata, superseded_by FROM memories WHERE id=?", (r.id,)
        ).fetchone()
        assert row["evidence"] == "strong" and row["expires_at"] is None, tuple(row)
        assert '"evidence_reason": "user-confirmed-constraint"' in (row["metadata"] or ""), tuple(row)
        assert ms.permanent_count() == 1
        old = ms.conn.execute("SELECT superseded_by FROM memories WHERE id=?", (old_id,)).fetchone()
        assert old["superseded_by"] == r.id
        assert ms.conn.execute("SELECT count(*) FROM snapshots WHERE reason='merge'").fetchone()[0] == 1

        # 显式「记住 X」命中合并且旧条为 weak 时，新条按显式升格为永久 strong
        ms.conn.execute("DELETE FROM memories")
        ms.conn.execute("DELETE FROM snapshots")
        ms.conn.commit()
        ms._insert("oldweak001", "旧条弱记忆，措辞较简略", v1, "lesson", None, None, None,
                   1700000000, {"source": "ingest"}, strong=False)
        ms.conn.commit()
        r2 = ms.add("新条更详细的描述，含因果与判据", kind="lesson", strong=True)
        assert r2.action == "merged", r2
        row2 = ms.conn.execute(
            "SELECT evidence, expires_at FROM memories WHERE id=?", (r2.id,)
        ).fetchone()
        assert row2["evidence"] == "strong" and row2["expires_at"] is None, tuple(row2)
        assert ms.permanent_count() == 1
        ms.conn.close()


def main():
    _merge_strong_check()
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

    # M1：存量重复簇走已有 cmd_recheck（同义不同措辞第二条 → duplicate/merge，不引入人工合并）
    orig_judge = cli.llm_judge
    try:
        with tempfile.TemporaryDirectory() as tmp:
            ms = memory_store.MemoryStore(
                db_path=Path(tmp) / "memories.sqlite",
                backend=FakeBackend(),
                judge=lambda a, b: "same",
            )
            ms.merger = lambda new, old: "因日志密钥会随会话重放泄露给模型服务商，密钥调用须现场读取不回显"
            try:
                # 直接落两条同义不同措辞的存量行（余弦 0.9，避开写入侧自动去重，交由 cmd_recheck 判定）
                def seed(id1, c1, id2, c2, now=1700000000):
                    v1 = np.array([1.0] + [0.0] * (memory_store.DIM - 1), dtype=np.float32).tobytes()
                    v2 = np.array([0.9, 0.43589] + [0.0] * (memory_store.DIM - 2), dtype=np.float32).tobytes()
                    for mid, content, vec in ((id1, c1, v1), (id2, c2, v2)):
                        ms.conn.execute(
                            "INSERT INTO memories (id,content,embedding,kind,created_at,updated_at) VALUES (?,?,?,?,?,?)",
                            (mid, content, vec, "lesson", now, now),
                        )
                    ms.conn.commit()

                seed("aaaa1111", "日志出现密钥会泄露给模型服务商，密钥调用须现场读取不回显",
                     "bbbb2222", "因会话日志会重放给模型服务商，调接口时现场读密钥且绝不回显")
                active = lambda: ms.conn.execute("SELECT count(*) FROM memories WHERE superseded_by IS NULL").fetchone()[0]
                assert active() == 2
                cli.llm_judge = lambda a, b: "same"
                dry = cli.cmd_recheck(ms, {"dry_run": True})
                assert dry["ok"] and len(dry["candidates"]) == 1 and dry["candidates"][0]["verdict"] == "same", dry
                assert dry["changed"] == [] and active() == 2, dry
                res = cli.cmd_recheck(ms, {"dry_run": False})
                assert len(res["changed"]) == 1 and res["changed"][0]["action"] == "dedup", res
                assert active() == 1

                # merge 分支：同义但互补措辞经 merger 融合，仍写快照可回滚
                seed("cccc3333", "宿主 LLM 桥接并发串流会串台，后台调用须串行",
                     "dddd4444", "宿主桥接并发跑多条时会拿到相同回答，实验脚本必须串行",
                     now=1700000100)
                cli.llm_judge = lambda a, b: "merge" if ("并发" in a or "并发" in b) else "same"
                res = cli.cmd_recheck(ms, {"dry_run": False})
                assert any(c["action"] == "merged" for c in res["changed"]), res
                assert active() == 2, active()
                assert "密钥调用须现场读取不回显" in ms.conn.execute(
                    "SELECT group_concat(content) FROM memories WHERE superseded_by IS NULL"
                ).fetchone()[0]
            finally:
                ms.conn.close()
    finally:
        cli.llm_judge = orig_judge

    # 阶段107：cmd_recheck 的 merge 写路径同样继承永久 strong
    _recheck_merge_strong_check()


def _recheck_merge_strong_check():
    """阶段107：cmd_recheck 的 merge 写路径同样继承永久 strong，不降级为 weak。"""
    orig_judge = cli.llm_judge
    try:
        with tempfile.TemporaryDirectory() as tmp:
            ms = memory_store.MemoryStore(
                db_path=Path(tmp) / "memories.sqlite",
                backend=FakeBackend(),
                judge=lambda a, b: "merge",
            )
            ms.merger = lambda new, old: "因密钥随会话重放会泄露给模型服务商，密钥调用须现场读取不回显"
            try:
                now = 1700000000
                v1 = np.array([1.0] + [0.0] * (memory_store.DIM - 1), dtype=np.float32).tobytes()
                v2 = np.array([0.9, 0.43589] + [0.0] * (memory_store.DIM - 2), dtype=np.float32).tobytes()
                ms.conn.execute(
                    "INSERT INTO memories (id,content,embedding,kind,evidence,expires_at,created_at,updated_at,metadata,scope_user_id) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    ("older001", "密钥随会话重放会泄露给模型服务商，调用须现场读取", v1, "lesson",
                     "strong", None, now, now,
                     '{"evidence_reason": "user-confirmed-constraint"}', "default"),
                )
                ms.conn.execute(
                    "INSERT INTO memories (id,content,embedding,kind,evidence,expires_at,created_at,updated_at,metadata,scope_user_id) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    ("newer002", "因日志会重放给模型服务商，调接口时现场读密钥且绝不回显", v2, "lesson",
                     "weak", now + 2592000, now + 10, now + 10,
                     '{"source": "ingest", "demoted_reason": "permanent-limit"}', "default"),
                )
                ms.conn.commit()
                cli.llm_judge = lambda a, b: "merge"
                res = cli.cmd_recheck(ms, {"dry_run": False})
                assert any(c["action"] == "merged" for c in res["changed"]), res
                row = ms.conn.execute("SELECT * FROM memories WHERE id='newer002'").fetchone()
                assert row["evidence"] == "strong" and row["expires_at"] is None, tuple(row)
                assert '"evidence_reason": "user-confirmed-constraint"' in (row["metadata"] or ""), tuple(row)
                assert ms.conn.execute("SELECT superseded_by FROM memories WHERE id='older001'").fetchone()[0] == "newer002"
                assert ms.permanent_count() == 1
                assert "demoted_reason" not in (row["metadata"] or "")

                # 永久上限触发降级时，警告必须走返回值而非 stdout（CLI 协议是单行 JSON）
                ms.permanent_limit = 0
                v3 = np.array([0.0, 0.0, 1.0] + [0.0] * (memory_store.DIM - 3), dtype=np.float32).tobytes()
                v4 = np.array([0.0, 0.0, 0.9, 0.43589] + [0.0] * (memory_store.DIM - 4), dtype=np.float32).tobytes()
                ms.conn.execute(
                    "INSERT INTO memories (id,content,embedding,kind,evidence,expires_at,created_at,updated_at,metadata,scope_user_id) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    ("older003", "因密钥随会话重放会泄露给模型服务商，密钥调用须现场读取", v3, "lesson",
                     "strong", None, now + 20, now + 20, '{"source": "memory_add"}', "default"),
                )
                ms.conn.execute(
                    "INSERT INTO memories (id,content,embedding,kind,evidence,expires_at,created_at,updated_at,metadata,scope_user_id) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    ("newer004", "因日志会重放给模型服务商，调接口时现场读密钥且绝不回显", v4, "lesson",
                     "weak", now + 2592000, now + 30, now + 30, '{"source": "ingest"}', "default"),
                )
                ms.conn.commit()
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    res2 = cli.cmd_recheck(ms, {"dry_run": False})
                assert buf.getvalue() == "", buf.getvalue()
                merged2 = [c for c in res2["changed"] if c.get("action") == "merged" and c.get("new") == "newer004"]
                assert merged2 and "warning" in merged2[0], res2
                row2 = ms.conn.execute("SELECT evidence,expires_at FROM memories WHERE id='newer004'").fetchone()
                assert row2["evidence"] == "strong" and row2["expires_at"] is not None, tuple(row2)
            finally:
                ms.conn.close()
    finally:
        cli.llm_judge = orig_judge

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
