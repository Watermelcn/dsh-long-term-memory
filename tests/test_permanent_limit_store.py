"""永久上限存储层行为回归（H2 / M2）。

覆盖：add() 新永久超限降级、touch() 回执升级超限降级、超限告警不静默、
      永久配额按 scope_user_id 隔离。用 fake backend，不依赖 ONNX 模型。
"""
import sys
import tempfile
import time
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
            v = rng.random(1024).astype(np.float32)
            # _nearest 直接做点积，须归一化成余弦相似度，避免误判重复。
            out.append(v / np.linalg.norm(v))
        return np.stack(out)


def _row(store, mid):
    return store.conn.execute(
        "SELECT hits, evidence, expires_at, "
        "json_extract(metadata, '$.demoted_reason') AS demoted "
        "FROM memories WHERE id=?", (mid,)
    ).fetchone()


def main():
    backend = FakeBackend()
    with tempfile.TemporaryDirectory() as td:
        st = MemoryStore(Path(td) / "t.sqlite", backend=backend, permanent_limit=50)
        # 缩小上限专测边界语义，避免构造 50 条噪声数据。
        st.permanent_limit = 3
        try:
            for i in range(3):
                r = st.add("A 永久事实 %d" % i, strong=True, user_id="A")
                assert not r.warning or "降级" not in r.warning, r
            assert st.permanent_count("A") == 3
            assert st.permanent_count("B") == 0, "配额必须按用户隔离"
            w_b = st.permanent_warning("B")
            assert not w_b or "超出上限" not in w_b, w_b

            # H2：回执升级（hits 2→3）触发降级，不再绕过上限，且返回警告。
            r_a = st.add("A 待升级", user_id="A")
            st.touch(r_a.id)
            st.touch(r_a.id)
            res = st.touch(r_a.id)
            row = _row(st, r_a.id)
            assert res and res.get("warning") and "降级" in res["warning"], res
            assert row["hits"] == 3 and row["evidence"] == "strong", dict(row)
            assert row["expires_at"] is not None and row["demoted"] == "permanent-limit", dict(row)
            assert st.permanent_count("A") == 3, "降级后不应继续占永久配额"
            print("TOUCH_UPGRADE_DEMOTE_OK")

            # M2：B 用户独立配额，其回执升级可正常永久化。
            r_b = st.add("B 待升级", user_id="B")
            for _ in range(3):
                st.touch(r_b.id)
            row_b = _row(st, r_b.id)
            assert row_b["evidence"] == "strong" and row_b["expires_at"] is None, dict(row_b)
            assert st.permanent_count("B") == 1, "A 的满额不应挤占 B"
            print("USER_QUOTA_ISOLATION_OK")

            # 历史遗留超限（例如调低上限后）必须给出超限提示，不再静默返回 None。
            extra = st._new_id()
            st._insert(extra, "A 历史遗留永久", backend.embed(["legacy-over"])[0],
                       "profile_fact", "A", None, None, int(time.time()), {}, strong=True)
            st.conn.commit()
            assert st.permanent_count("A") == 4
            w_a = st.permanent_warning("A")
            assert w_a and "超出上限" in w_a, w_a
            print("OVER_LIMIT_WARNING_OK")

            # add() 新永久超限降级契约不回归。
            r_new = st.add("A 新写入永久", strong=True, user_id="A")
            assert "降级" in r_new.warning, r_new
            row_new = _row(st, r_new.id)
            assert row_new["expires_at"] is not None, dict(row_new)
            print("ADD_LIMIT_DEMOTE_OK")
        finally:
            st.close()
    print("ALL_TESTS_PASS")


if __name__ == "__main__":
    main()
