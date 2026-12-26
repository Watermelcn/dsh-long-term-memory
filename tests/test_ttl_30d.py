"""阶段79：weak 首期 30 天 TTL 与「升级刷新为 30 天」语义回归。"""
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))
from memory_store import EVIDENCE_TTL_SECONDS, MemoryStore  # noqa: E402

DAY = 86400


class FakeBackend:
    name = "fake"

    def embed(self, texts):
        out = []
        for t in texts:
            rng = np.random.default_rng(hash(t) & 0xFFFFFFFF)
            out.append(rng.random(1024).astype(np.float32))
        return np.stack(out)


def main():
    assert EVIDENCE_TTL_SECONDS == 30 * DAY, EVIDENCE_TTL_SECONDS
    with tempfile.TemporaryDirectory() as td:
        st = MemoryStore(Path(td) / "t.sqlite", backend=FakeBackend(), snapshot_count=2)
        try:
            r = st.add("TTL 测试：升级刷新", kind="lesson")
            mid = r.id
            row = st.conn.execute("SELECT hits,expires_at,created_at FROM memories WHERE id=?", (mid,)).fetchone()
            assert row["hits"] == 0 and row["expires_at"] - row["created_at"] == 30 * DAY, dict(row)
            t0 = row["created_at"]
            st.sweep(now=t0 + 29 * DAY)
            assert st.conn.execute("SELECT COUNT(*) FROM memories WHERE id=?", (mid,)).fetchone()[0] == 1
            # hits 0→1：刷新为 30 天窗口，不是按 hits 累积成 60 天
            t1 = t0 + 29 * DAY
            t = st.touch(mid, now=t1)
            assert t["hits"] == 1 and t["expires_at"] - t1 == 30 * DAY, t
            st.sweep(now=t1 + 29 * DAY)
            assert st.conn.execute("SELECT COUNT(*) FROM memories WHERE id=?", (mid,)).fetchone()[0] == 1
            # hits 1→0：直接快照删除
            st.sweep(now=t1 + 30 * DAY)
            assert st.conn.execute("SELECT COUNT(*) FROM memories WHERE id=?", (mid,)).fetchone()[0] == 0
            assert any(s["reason"] == "hits-zero" for s in st.list_snapshots())
            # hits=0 首期 30 天到点同样直接删除
            r2 = st.add("TTL 测试：首期未召回", kind="profile_fact")
            mid2 = r2.id
            c2 = st.conn.execute("SELECT created_at FROM memories WHERE id=?", (mid2,)).fetchone()[0]
            st.sweep(now=c2 + 29 * DAY)
            assert st.conn.execute("SELECT COUNT(*) FROM memories WHERE id=?", (mid2,)).fetchone()[0] == 1
            st.sweep(now=c2 + 30 * DAY)
            assert st.conn.execute("SELECT COUNT(*) FROM memories WHERE id=?", (mid2,)).fetchone()[0] == 0
        finally:
            st.conn.close()
    print("TTL_30D: PASS")


if __name__ == "__main__":
    main()
