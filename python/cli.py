"""长期记忆插件的 Python CLI 包装。

每次调用一个进程：stdin 读一行 JSON 参数，stdout 输出一行 JSON 结果。
真正的存储逻辑复用 mem0-poc/memory_store.py（单一真相源，不复制）。

命令：add / search / update / delete / profile_get / profile_update / status
环境变量：MEMORY_DB_PATH（默认 ~/.dsh/long-term-memory/memories.sqlite）
          MEMORY_PROVIDER（默认 onnx）
          MEMORY_MIN_SCORE（默认 0.55）
"""
import json
import os
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

HERE = Path(__file__).resolve().parent
# 自包含：核心引擎 memory_store.py 与 llm_client.py 都在本仓库 python/ 目录。
# 仅当同目录找不到时，回退到开发时的 ../mem0-poc（老部署兼容）。
if (HERE / "memory_store.py").exists():
    sys.path.insert(0, str(HERE))
else:
    sys.path.insert(0, str(HERE.parent.parent / "mem0-poc"))

from memory_store import MemoryStore, make_backend  # noqa: E402
from llm_client import extract_facts, llm_judge  # noqa: E402

DEFAULT_DB = Path(os.environ.get("MEMORY_DB_PATH", str(Path.home() / ".dsh" / "long-term-memory" / "memories.sqlite")))
# 增量 watermark 状态文件（与 DB 同目录）
STATE_FILE = DEFAULT_DB.parent / "ingest_state.json"


def _load_state():
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _save_state(state):
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")


class _NoopBackend:
    """纯 SQLite 操作（profile_get/status/delete）无需加载 embedding 模型。"""

    name = "noop"

    def embed(self, texts):
        raise RuntimeError("此命令不需要 embedding")


def build_store(need_embedding=True):
    provider = os.environ.get("MEMORY_PROVIDER", "onnx")
    backend = make_backend(provider) if need_embedding else _NoopBackend()
    return MemoryStore(DEFAULT_DB, backend=backend)


def _text(value, limit=2000):
    return str(value or "")[:limit]


def cmd_add(store, args):
    kind = args.get("kind") or "profile_fact"
    if kind not in ("preference", "convention", "pending", "project", "lesson", "decision", "profile_fact"):
        kind = "profile_fact"
    r = store.add(
        _text(args.get("content")),
        kind=kind,
        user_id=args.get("user_id"),
        agent_id=args.get("agent_id"),
        metadata=args.get("metadata") if isinstance(args.get("metadata"), dict) else None,
    )
    return {"action": r.action, "id": r.id, "similarity": round(r.similarity, 4), "detail": r.detail}


def cmd_search(store, args):
    min_score = float(os.environ.get("MEMORY_MIN_SCORE", "0.55"))
    if args.get("min_score") is not None:
        try:
            min_score = float(args["min_score"])
        except (TypeError, ValueError):
            pass
    top_k = max(1, min(20, int(args.get("top_k") or 5)))
    hits = store.search(
        _text(args.get("query")),
        top_k=top_k,
        min_score=min_score,
        user_id=args.get("user_id"),
        agent_id=args.get("agent_id"),
    )
    if not hits:
        return {
            "found": False,
            "hits": [],
            "note": "未找到相关记忆。如实告诉用户没有找到，不要编造。",
        }
    return {
        "found": True,
        "hits": [
            {
                "id": h.id,
                "content": h.content,
                "score": round(h.score, 4),
                "kind": h.kind,
                "updated_at": h.updated_at,
            }
            for h in hits
        ],
    }


def cmd_update(store, args):
    mid, content = _text(args.get("id"), 128), _text(args.get("content"))
    if not mid or not content:
        return {"ok": False, "error": "update 需要 id 与 content"}
    return {"ok": store.update(mid, content)}


def cmd_delete(store, args):
    mid = _text(args.get("id"), 128)
    if not mid:
        return {"ok": False, "error": "delete 需要 id"}
    return {"ok": store.delete(mid, args.get("reason") or "manual")}


def cmd_profile_get(store, args):
    max_chars = max(200, min(2400, int(args.get("max_chars") or 1200)))
    return store.get_profile(max_chars=max_chars, user_id=args.get("user_id") or "default")


def cmd_profile_update(store, args):
    """画像条目更新：给 id 就改内容，否则按 kind 新增一条画像事实。"""
    mid = _text(args.get("id"), 128)
    content = _text(args.get("content"))
    if not content:
        return {"ok": False, "error": "profile_update 需要 content"}
    if mid:
        return {"ok": store.update(mid, content)}
    kind = args.get("kind") or "preference"
    if kind not in ("preference", "convention", "pending"):
        kind = "preference"
    r = store.add(
        content,
        kind=kind,
        user_id=args.get("user_id") or "default",
        agent_id=args.get("agent_id"),
    )
    return {"ok": True, "action": r.action, "id": r.id}


def cmd_ingest(store, args):
    """增量抽取会话日志中的长期事实并入库。

    args:
      messages: [{"role":"user|assistant","text":"..."}] —— 由 Node 侧从
                session.v4.jsonl.zstd 解出后传入（Node 内置 zstd，无需 pip）
      session_key: 日志标识（用于 watermark，可选）
      since_seq:   上次处理的 seq（可选，由 Node 侧管理则留空）
    watermark 的真正管理在 Node 侧；这里只做"抽取+judge+入库"。
    """
    messages = args.get("messages") if isinstance(args.get("messages"), list) else []
    if not messages:
        return {"ok": True, "extracted": 0, "added": 0, "note": "无新消息"}
    store.judge = llm_judge  # 模糊地带用 LLM 判定，替代保守 judge
    facts = extract_facts(messages)
    added, results = 0, []
    for f in facts:
        r = store.add(
            f["content"],
            kind=f["kind"],
            user_id=args.get("user_id") or "default",
            agent_id=args.get("agent_id"),
            metadata={"source": "ingest", "session": args.get("session_key")},
        )
        if r.action == "added":
            added += 1
        results.append({"content": f["content"], "kind": f["kind"], "action": r.action})
    return {"ok": True, "extracted": len(facts), "added": added, "facts": results}


def cmd_status(store, _args):
    """插件详情页展示用的状态：条数、快照数、最近事实、上次回填时间。"""
    try:
        rows = store.conn.execute(
            "SELECT content, kind, updated_at FROM memories "
            "WHERE superseded_by IS NULL ORDER BY updated_at DESC LIMIT 5"
        ).fetchall()
        recent = [
            {"content": r["content"], "kind": r["kind"], "updated_at": r["updated_at"]}
            for r in rows
        ]
    except Exception:
        recent = []
    last_ingest_at = None
    try:
        checkpoint = STATE_FILE.parent / "checkpoint_state.json"
        if checkpoint.exists():
            last_ingest_at = int(checkpoint.stat().st_mtime)
    except Exception:
        pass
    return {
        "dbPath": str(DEFAULT_DB),
        "provider": os.environ.get("MEMORY_PROVIDER", "onnx"),
        "count": store.count(),
        "snapshots": store.num_snapshots(),
        "recent": recent,
        "lastIngestAt": last_ingest_at,
    }


COMMANDS = {
    "add": cmd_add,
    "search": cmd_search,
    "update": cmd_update,
    "delete": cmd_delete,
    "profile_get": cmd_profile_get,
    "profile_update": cmd_profile_update,
    "ingest": cmd_ingest,
    "status": cmd_status,
}


def main():
    try:
        # 优先从 argv[1] 指定的 UTF-8 文件读参数（Windows 管道 stdin 会按
        # ANSI 码页 mangle 中文）；没有文件参数时才退回 stdin。
        if len(sys.argv) > 1 and sys.argv[1] and not sys.argv[1].startswith("--"):
            with open(sys.argv[1], "r", encoding="utf-8") as fh:
                raw = fh.read()
        else:
            raw = sys.stdin.read()
        args = json.loads(raw) if raw.strip() else {}
        if not isinstance(args, dict):
            raise ValueError("参数必须是 JSON 对象")
        command = (args.pop("command", "") or "").strip()
        fn = COMMANDS.get(command)
        if not fn:
            raise ValueError("未知命令：" + command + "（可选 " + "/".join(COMMANDS) + "）")
        no_embedding = command in ("profile_get", "status", "delete")
        store = build_store(need_embedding=not no_embedding)
        try:
            result = fn(store, args)
        finally:
            store.close()
        sys.stdout.write(json.dumps(result, ensure_ascii=False))
    except Exception as exc:  # 错误也用 JSON 返回，便于宿主解析
        sys.stdout.write(json.dumps({"error": str(exc)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
