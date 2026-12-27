"""阶段86：M3 ① outdated 立即退出召回（快照可回滚）与 L2 搜索结构化状态回归。"""
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import cli  # noqa: E402
import memory_store  # noqa: E402


class FakeBackend:
    """新结论与旧结论相似度 0.8（落入 [fuzzy_low=0.75, similar_threshold=0.85) 区间，触发 judge）。"""
    def embed(self, texts):
        vecs = []
        for t in texts:
            v = [0.8, 0.6] + [0.0] * (memory_store.DIM - 2) if "新结论" in t \
                else [1.0] + [0.0] * (memory_store.DIM - 1)
            vecs.append(v)
        return np.array(vecs, dtype=np.float32)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        ms = memory_store.MemoryStore(
            db_path=Path(tmp) / "memories.sqlite",
            backend=FakeBackend(),
            judge=lambda new, old: "outdated",
        )
        try:
            old_text = "旧结论：主力模型仍是 MiniMax"
            new_text = "新结论：主力模型已改为 HY4 Flash"
            r1 = cli.cmd_add(ms, {"content": old_text, "kind": "project"})
            assert r1["action"] == "added", r1
            r2 = cli.cmd_add(ms, {"content": new_text, "kind": "project"})
            assert r2["action"] == "outdated" and r2["id"] != r1["id"], r2
            assert "superseded_by" in r2["detail"] and "退出召回" in r2["detail"], r2
            row = ms.conn.execute(
                "SELECT superseded_by, expires_at FROM memories WHERE id=?", (r1["id"],)
            ).fetchone()
            assert row["superseded_by"] == r2["id"], tuple(row)
            # 立即退出召回靠 superseded_by，不再额外叠加 60 天 STALE_TTL_SECONDS 衰减窗口
            assert row["expires_at"] < int(__import__("time").time()) + 45 * 86400, tuple(row)
            hits_old = ms.search(old_text, top_k=10, min_score=0.5)
            assert all(h.id != r1["id"] for h in hits_old), hits_old
            hits_new = ms.search(new_text, top_k=10, min_score=0.5)
            assert any(h.id == r2["id"] for h in hits_new), hits_new
            snaps = ms.conn.execute("SELECT reason FROM snapshots").fetchall()
            assert any(s["reason"] == "outdated" for s in snaps), snaps
        finally:
            ms.conn.close()

    # L2：后端故障 / 空结果 / 正常命中三种结构化状态
    err_store = SimpleNamespace(search=lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("boom")))
    out = cli.cmd_search(err_store, {"query": "测试"})
    assert out["status"] == "BACKEND_UNAVAILABLE" and out["found"] is False, out
    assert out["error"] == "RuntimeError" and "不要告诉用户没有找到" in out["note"], out

    empty_store = SimpleNamespace(search=lambda *a, **kw: [], log_search=lambda *a, **kw: None)
    out = cli.cmd_search(empty_store, {"query": "测试"})
    assert out["status"] == "EMPTY" and out["found"] is False, out

    hit = SimpleNamespace(id="abcdef12", content="一条记忆", score=0.9, kind="project", updated_at=0)
    ok_store = SimpleNamespace(
        search=lambda *a, **kw: [hit],
        log_search=lambda *a, **kw: None,
        conn=SimpleNamespace(execute=lambda *a: []),
    )
    out = cli.cmd_search(ok_store, {"query": "测试"})
    assert out["status"] == "OK" and out["found"] is True and len(out["hits"]) == 1, out

    root = Path(__file__).resolve().parents[1]
    snippet = (root / "AGENTS-SNIPPET.md").read_text(encoding="utf-8")
    assert "BACKEND_UNAVAILABLE" in snippet and "superseded_by" in snippet
    js = (root / "index.js").read_text(encoding="utf-8")
    assert "BACKEND_UNAVAILABLE" in js
    print("RECALL_SEMANTICS: ALL_PASS")


if __name__ == "__main__":
    main()
