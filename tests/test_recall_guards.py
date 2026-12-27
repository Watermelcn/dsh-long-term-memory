"""阶段89：召回与账号隔离护栏回归（H1-a/L1/L2/L4）。"""
import os
import sys
import tempfile
import time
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
    old_env = os.environ.get("MEMORY_USER_ID")
    try:
        # H1-a：工具入参 user_id 一律无效，唯一可信来源是宿主注入 env
        os.environ["MEMORY_USER_ID"] = "default"
        assert cli._scope_user_id({"user_id": "other"}) == "default"
        os.environ["MEMORY_USER_ID"] = "alice"
        assert cli._scope_user_id({"user_id": "bob"}) == "alice"
        add_kw, search_kw = [], []
        res = SimpleNamespace(action="added", id="abcdef12", similarity=0.0, detail="", warning="")
        store = SimpleNamespace(
            add=lambda content, **kw: (add_kw.append(kw), res)[1],
            search=lambda query, **kw: (search_kw.append(kw), [])[1],
            conn=SimpleNamespace(execute=lambda *a: SimpleNamespace(fetchone=lambda: None)),
            log_search=lambda *a: None,
        )
        cli.cmd_add(store, {"content": "一条普通偏好", "user_id": "bob"})
        cli.cmd_search(store, {"query": "偏好", "user_id": "bob"})
        assert add_kw[0]["user_id"] == "alice" and search_kw[0]["user_id"] == "alice"

        # L2：min_score 钳制在 [0, 1]
        search_kw.clear()
        for raw, want in ((9.9, 1.0), (-5, 0.0), ("bad", 0.55)):
            cli.cmd_search(store, {"query": "q", "min_score": raw})
            assert search_kw[-1]["min_score"] == want, (raw, search_kw[-1])

        # L1：批量回执按原顺序去重
        touched = []
        s2 = SimpleNamespace(
            touch=lambda mid, commit=False: (touched.append(mid), True)[1],
            log_memory_used=lambda ids: None,
            conn=SimpleNamespace(execute=lambda *a: None, commit=lambda: None, rollback=lambda: None),
        )
        out = cli.cmd_memory_used(s2, {"ids": ["abcdef12", "abcdef12", "12345678", "bad"]})
        assert out["ok"] and touched == ["abcdef12", "12345678"], (out, touched)

        # L4：只增的 search_log 同样受 60 天保留期约束（同一 sweep 写锁）
        with tempfile.TemporaryDirectory() as tmp:
            st = memory_store.MemoryStore(Path(tmp) / "mem.sqlite", backend=FakeBackend())
            now = int(time.time())
            st.conn.execute("INSERT INTO search_log(ts,query_hash,returned) VALUES (?,?,?)",
                            (now - 61 * 86400, "old00000000000000", 0))
            st.conn.execute("INSERT INTO search_log(ts,query_hash,returned) VALUES (?,?,?)",
                            (now - 86400, "new00000000000000", 1))
            st.conn.commit()
            st.sweep(now=now)
            hashes = [r[0] for r in st.conn.execute("SELECT query_hash FROM search_log")]
            st.conn.close()
            assert hashes == ["new00000000000000"], hashes
    finally:
        if old_env is None:
            os.environ.pop("MEMORY_USER_ID", None)
        else:
            os.environ["MEMORY_USER_ID"] = old_env
    print("RECALL_GUARDS: PASS")


if __name__ == "__main__":
    main()
