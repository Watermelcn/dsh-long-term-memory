"""阶段98：H1 自动抽取命中重复不 touch（不刷召回计数/TTL/升格），显式写入升格保留。"""
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import cli  # noqa: E402
import llm_client  # noqa: E402
import memory_store  # noqa: E402


class ConstantBackend:
    """所有文本向量相同，保证完全命中 duplicate 分支（sim=1.0）。"""
    def embed(self, texts):
        return np.array(
            [[1.0] + [0.0] * (memory_store.DIM - 1) for _ in texts],
            dtype=np.float32,
        )


def main():
    content = "经验：合并同类查询减少往返"
    with tempfile.TemporaryDirectory() as tmp:
        ms = memory_store.MemoryStore(
            db_path=Path(tmp) / "memories.sqlite",
            backend=ConstantBackend(),
        )
        orig_extract = cli.extract_facts
        try:
            cli.extract_facts = lambda messages: [{"kind": "lesson", "content": content}] * 3
            messages = [{"role": "user", "text": "以后合并同类查询"}, {"role": "assistant", "text": "总结：合并同类查询减少往返"}]
            r1 = cli.cmd_ingest(ms, {"messages": messages})
            assert r1["ok"] and r1["added"] == 1 and r1["extracted"] == 3, r1
            row = ms.conn.execute(
                "SELECT evidence, hits, expires_at, updated_at FROM memories LIMIT 1"
            ).fetchone()
            assert row["evidence"] == "weak" and row["hits"] == 0, tuple(row)
            assert row["expires_at"] is not None, tuple(row)

            time.sleep(1.1)
            r2 = cli.cmd_ingest(ms, {"messages": messages})
            assert r2["ok"] and r2["added"] == 0 and r2["extracted"] == 3, r2
            assert all(f["action"] == "duplicate" for f in r2["facts"]), r2
            row2 = ms.conn.execute(
                "SELECT evidence, hits, expires_at, updated_at FROM memories LIMIT 1"
            ).fetchone()
            assert tuple(row2) == tuple(row), (tuple(row), tuple(row2))

            # 显式 memory_add 命中重复仍按用户主动采纳升格 strong（H1 修复收窄边界）
            r3 = cli.cmd_add(ms, {"content": content, "explicit": True})
            assert r3["action"] in ("updated", "duplicate"), r3
            row3 = ms.conn.execute(
                "SELECT evidence, hits, expires_at FROM memories LIMIT 1"
            ).fetchone()
            assert row3["evidence"] == "strong" and row3["expires_at"] is None, tuple(row3)

            # 默认 touch_on_duplicate=True 仍保留原语义（N2 用户采纳回执等）
            row4 = ms.add(content, kind="lesson", metadata={"source": "test"})
            assert row4.action == "duplicate", row4
        finally:
            cli.extract_facts = orig_extract
            ms.conn.close()

    # 隐私兜底：个人目录绝对路径拦截，通用命令/版本标识不误伤
    assert llm_client._PERSONAL_PATH_RE.search(r"C:\Users\GAXQ7H6\.dsh\foo")
    assert llm_client._PERSONAL_PATH_RE.search("/Users/gao/.dsh/foo")
    assert not llm_client._PERSONAL_PATH_RE.search(r"C:\Workspace\Harness\foo")
    assert not llm_client._PERSONAL_PATH_RE.search("git -c user.email=")
    r_blocked = cli.cmd_add(None, {"content": r"路径 C:\Users\GAXQ7H6\.dsh\x"})
    assert r_blocked["error"] == "SENSITIVE_CONTENT_BLOCKED", r_blocked

    # L2：提示词第 1 节明确允许助手总结/结论，并要求忽略复述原文
    prompt = llm_client.EXTRACT_SYSTEM
    assert "助手对用户问题的总结" in prompt and "忽略助手消息中复述的既有记忆" in prompt
    print("INGEST_DUPLICATE_NO_TOUCH: ALL_PASS")


if __name__ == "__main__":
    main()
