"""检索侧观测层回归：调用/命中/引用率统计与隐私边界。

不依赖 onnx 模型，用 FakeBackend 生成确定性向量；断言写成结构断言，
不写死会漂移的条数/日期/版本号。
"""
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))
from memory_store import MemoryStore  # noqa: E402


class FakeBackend:
    name = "fake"

    def embed(self, texts):
        out = []
        for t in texts:
            rng = np.random.default_rng(hash(t) & 0xFFFFFFFF)
            out.append(rng.random(1024).astype(np.float32))
        return np.stack(out)


def main():
    with tempfile.TemporaryDirectory() as td:
        st = MemoryStore(Path(td) / "t.sqlite", backend=FakeBackend(), snapshot_count=2)
        try:
            r1 = st.add("用户偏好：简洁中文回复", kind="preference")
            r2 = st.add("项目约定：改动前先备份并核对 SHA256", kind="convention")
            st.log_search("简洁中文回复", 5, 0.55, [SimpleNamespace(score=0.81234)], 12)
            st.log_search("SHA256 备份约定", 5, 0.55, [SimpleNamespace(score=0.70111)], 15)
            st.log_search("完全不相关的天文观测", 5, 0.55, [], 9)
            rows = st.conn.execute(
                "SELECT * FROM search_log ORDER BY id"
            ).fetchall()
            assert len(rows) == 3, rows
            assert [r["returned"] for r in rows] == [1, 1, 0]
            assert rows[0]["top_score"] is not None and rows[2]["top_score"] is None
            assert all(len(r["query_hash"]) == 16 for r in rows)
            assert all("简洁" not in r["query_hash"] for r in rows)
            assert set(r["used_at"] for r in rows) == {None}, "未回执前 used_at 应为空"

            # 回执只关联最近一条未标记检索，且只关联一次（幂等边界）。
            st.log_memory_used([r1.id])
            st.log_memory_used([r2.id])
            rows = st.conn.execute("SELECT * FROM search_log ORDER BY id").fetchall()
            assert rows[0]["used_at"] is None and rows[1]["used_at"] is not None
            assert rows[1]["used_count"] == 1

            # 30 分钟窗口外不关联，避免把无上下文的回执误归属到旧检索。
            st.conn.execute(
                "UPDATE search_log SET used_at=NULL WHERE id=?", (rows[1]["id"],)
            )
            st.conn.execute(
                "UPDATE search_log SET ts=? WHERE id=?",
                (int(time.time()) - 3600, rows[1]["id"]),
            )
            st.conn.commit()
            st.log_memory_used([r2.id])
            row = st.conn.execute(
                "SELECT used_at FROM search_log WHERE id=?", (rows[1]["id"],)
            ).fetchone()
            assert row["used_at"] is None, "窗口外检索不应被关联"

            stats = st.search_stats()
            assert stats["totalCalls"] == 3, stats
            assert stats["hitRate"] == round(2 / 3, 4), stats
            assert stats["uniqueQueries"] == 3, stats
            assert stats["avgReturned"] == 0.67, stats
            assert stats["avgTopScore"] > 0, stats
            assert all("query" not in c and "hash" not in c for c in stats["recentCalls"])
            print("SEARCH_OBSERVABILITY_OK")
        finally:
            st.close()
    print("ALL_TESTS_PASS")


if __name__ == "__main__":
    main()
