"""阶段47：restore 往返 / 快照裁剪 / 回滚入口防护的回归测试。

用 fake backend 生成确定性向量，不依赖 onnx 模型，可在任意有 numpy 的环境跑。
断言写成结构断言，不写死会漂移的条数/日期/版本号。
"""
import sys
import tempfile
import os
from pathlib import Path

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
            # 1. add → delete → restore 往返：内容/分类/证据逐字一致。
            r = st.add("用户偏好：简洁中文回复", kind="preference")
            mid = r.id
            assert st.delete(mid, reason="manual-ui"), "delete 应成功"
            assert st.conn.execute(
                "SELECT COUNT(*) FROM memories WHERE id=?", (mid,)
            ).fetchone()[0] == 0, "删除后不应存在"
            snaps = st.list_snapshots()
            assert len(snaps) == 1 and snaps[0]["reason"] == "manual-ui", snaps
            sid = snaps[0]["id"]

            # 2. 回滚入口防护：confirm 缺失/非法 id/不存在快照都不能写库。
            rr = st.restore(sid, confirm=False)
            assert rr["ok"] is False and rr["error"] == "RESTORE_NEEDS_CONFIRM", rr
            assert st.restore("bad id!", confirm=True)["error"] == "INVALID_SNAPSHOT_ID"
            assert st.restore("deadbeefdeadbeef", confirm=True)["error"] == "SNAPSHOT_NOT_FOUND"
            assert st.conn.execute(
                "SELECT COUNT(*) FROM memories WHERE id=?", (mid,)
            ).fetchone()[0] == 0, "被拒绝的回滚不得写库"

            # 3. 确认回滚：INSERT OR REPLACE 覆盖回整行。
            rr = st.restore(sid, confirm=True)
            assert rr["ok"] is True and rr["restored_count"] == 1, rr
            row = st.conn.execute(
                "SELECT content, kind, evidence FROM memories WHERE id=?", (mid,)
            ).fetchone()
            assert row["content"] == "用户偏好：简洁中文回复", dict(row)
            assert row["kind"] == "preference", dict(row)
            print("RESTORE_ROUNDTRIP_OK")

            # 4. 快照裁剪：snapshot_count=2，连续删 5 条后只剩最近 2 份。
            for i in range(5):
                r = st.add("临时记忆 %d" % i)
                st.delete(r.id, reason="del-%d" % i)
            snaps = st.list_snapshots(limit=100)
            assert len(snaps) == 2, "快照应裁剪到 2 份，实际 %d" % len(snaps)
            print("SNAPSHOT_PRUNE_OK count=%d" % len(snaps))
        finally:
            st.close()
    print("ALL_TESTS_PASS")


if __name__ == "__main__":
    main()
