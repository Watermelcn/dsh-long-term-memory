"""长期记忆插件的 Python CLI 包装。

每次调用一个进程：stdin 读一行 JSON 参数，stdout 输出一行 JSON 结果。
存储逻辑在插件本目录 memory_store.py。

命令：add / search / memory_used / sweep / update / delete / restore / snapshots / list / ingest / recheck / status / rules_check / rules_install
环境变量：MEMORY_DB_PATH（默认 ~/.dsh/long-term-memory/memories.sqlite）
          MEMORY_PROVIDER（默认 onnx）
          MEMORY_MIN_SCORE（默认 0.55）
"""
import json
import os
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

HERE = Path(__file__).resolve().parent
# 自包含：核心引擎 memory_store.py 与 llm_client.py 都在本仓库 python/ 目录。
sys.path.insert(0, str(HERE))

from memory_store import MemoryStore, make_backend, MODEL_DIR, DEFAULT_USER_ID  # noqa: E402
from llm_client import extract_facts, llm_judge, llm_merge, last_llm_error, last_llm_error_code, _SENSITIVE_RE, _PERSONAL_PATH_RE  # noqa: E402

DEFAULT_DB = Path(os.environ.get("MEMORY_DB_PATH", str(Path.home() / ".dsh" / "long-term-memory" / "memories.sqlite")))
# 增量 watermark 状态文件（与 checkpoint.js 同口径，不再另起 ingest_state.json）
STATE_FILE = DEFAULT_DB.parent / "checkpoint_state.json"


def _load_state():
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


_URL_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://\S+")
_SECRET_RE = re.compile(r"(?i)(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|token[\"'\s:=]+[A-Za-z0-9_-]{8,})")


def _safe_error(exc: Exception) -> str:
    """统一错误回执：绝不把本机路径、URL、token、API key 或原始异常文本回显进 stdout/会话日志。"""
    text = str(exc)
    if (_SECRET_RE.search(text) or _URL_RE.search(text)
            or re.search(r"[A-Za-z]:[\\/]\S+", text)
            or "MEMORY_LLM_BRIDGE_TOKEN" in text or "x-api-key" in text.lower()
            or "authorization" in text.lower()):
        return "外部服务或文件操作失败（错误详情已脱敏）"
    return "命令执行失败：" + type(exc).__name__


class _NoopBackend:
    """纯 SQLite 操作（status/delete/recheck 等）无需加载 embedding 模型。"""

    name = "noop"

    def embed(self, texts):
        raise RuntimeError("此命令不需要 embedding")


def build_store(need_embedding=True):
    provider = os.environ.get("MEMORY_PROVIDER", "onnx")
    backend = make_backend(provider) if need_embedding else _NoopBackend()
    # 去重阈值可由宿主经环境变量覆盖；起默认 0.85 自动合并 /
    # 0.75 进入 LLM 判定带（judge 新增 merge 判定，融合详略两版）。
    try:
        similar_threshold = float(os.environ.get("MEMORY_SIMILAR_THRESHOLD", "0.85"))
        fuzzy_low = float(os.environ.get("MEMORY_FUZZY_LOW", "0.75"))
    except ValueError:
        similar_threshold, fuzzy_low = 0.85, 0.75
    if not (0 <= fuzzy_low <= similar_threshold <= 1):
        similar_threshold, fuzzy_low = 0.85, 0.75
    try:
        permanent_limit = int(os.environ.get("MEMORY_PERMANENT_LIMIT", "50"))
    except ValueError:
        permanent_limit = 50
    return MemoryStore(
        DEFAULT_DB,
        backend=backend,
        similar_threshold=similar_threshold,
        fuzzy_low=fuzzy_low,
        merger=llm_merge,  # judge 判 merge 时融合详略两版
        permanent_limit=permanent_limit,  # 永久上限 50/100/200
    )


def _text(value, limit=2000):
    return str(value or "")[:limit]


def _blocked_by_sensitive(content: str) -> bool:
    """写入侧公共敏感红线：与抽取侧第 0 节同口径，任何显式意图都不可覆盖。"""
    return bool(_SENSITIVE_RE.search(content))


def _scope_user_id(args):
    """账号隔离唯一可信来源：宿主注入的 env，工具入参一律不认。"""
    return os.environ.get("MEMORY_USER_ID") or DEFAULT_USER_ID


def cmd_add(store, args):
    content = _text(args.get("content"))
    # H1：与抽取侧第 0 节共用同一敏感/隐私红线，显式「记住」例外不可覆盖。
    # 只共用 _SENSITIVE_RE 与 _PERSONAL_PATH_RE（个人目录绝对路径），不共用
    # _BLOCKED_IDENT_RE（通用命令/版本标识在可跨项目复用经验中允许保留）。
    if _blocked_by_sensitive(content) or _PERSONAL_PATH_RE.search(content):
        return {"ok": False, "error": "SENSITIVE_CONTENT_BLOCKED", "action": "blocked",
                "detail": "涉及密钥/凭据/会话 id/个人标识或个人目录绝对路径，禁止写入记忆；请只写不含原值的抽象规则。"}
    valid_kinds = ("preference", "convention", "pending", "project", "lesson", "decision", "profile_fact")
    kind = args.get("kind") or "project"
    if kind not in valid_kinds:
        return {"ok": False, "error": "INVALID_KIND", "action": "blocked",
                "detail": f"未知类别 {kind}；允许值：{', '.join(valid_kinds)}"}
    # 用户明确说「记住 X」走绿色通道——直接 strong 永久记忆，不靠 hits 累计。
    # 只认调用方（agent）传来的显式意图，抽取回填（cmd_ingest）不带此标志。
    explicit = bool(args.get("explicit"))
    r = store.add(
        content,
        kind=kind,
        user_id=_scope_user_id(args),
        agent_id=args.get("agent_id"),
        metadata=args.get("metadata") if isinstance(args.get("metadata"), dict) else None,
        strong=explicit,
    )
    # 回执行动/证据等级，便于调用方确认记忆是否被计为"再次提及"
    ev = store.conn.execute(
        "SELECT evidence, hits FROM memories WHERE id=?", (r.id,)
    ).fetchone()
    return {
        "ok": True,
        "action": r.action, "id": r.id,
        "similarity": round(r.similarity, 4), "detail": r.detail,
        "evidence": (ev["evidence"] if ev else None),
        "hits": (ev["hits"] if ev else None),
        "warning": r.warning or None,
    }


def cmd_search(store, args):
    min_score = float(os.environ.get("MEMORY_MIN_SCORE", "0.55"))
    if args.get("min_score") is not None:
        try:
            min_score = float(args["min_score"])
        except (TypeError, ValueError):
            pass
    # L2：阈值钳制到 [0, 1]，防止越界值导致召回语义失真或全量命中。
    min_score = max(0.0, min(1.0, min_score))
    try:
        top_k = max(1, min(20, int(args.get("top_k") or 5)))
    except (TypeError, ValueError):
        top_k = 5
    query = _text(args.get("query"))
    t0 = time.time()
    try:
        hits = store.search(
            query,
            top_k=top_k,
            min_score=min_score,
            user_id=_scope_user_id(args),
            agent_id=args.get("agent_id"),
        )
        store.log_search(query, top_k, min_score, hits, (time.time() - t0) * 1000)
    except Exception as exc:
        # L2：后端故障与「确实没有相关记忆」必须结构化区分，避免误导 agent 编造或断言为空。
        return {"status": "BACKEND_UNAVAILABLE", "found": False, "hits": [],
                "error": type(exc).__name__,
                "note": "检索后端不可用；不要告诉用户没有找到相关记忆。"}
    if not hits:
        return {
            "status": "EMPTY",
            "found": False,
            "hits": [],
            "note": "未找到相关记忆。如实告诉用户没有找到，不要编造。",
        }
    # 附上证据等级/hits，供 agent 判断哪些是 weak（3 次采纳内）
    hit_ids = [h.id for h in hits]
    ev_map = {}
    if hit_ids:
        ph = ",".join("?" for _ in hit_ids)
        for row in store.conn.execute(
            f"SELECT id, evidence, hits FROM memories WHERE id IN ({ph})", hit_ids
        ):
            ev_map[row["id"]] = row
    return {
        "status": "OK",
        "found": True,
        "hits": [
            {
                "id": h.id,
                "content": h.content,
                "score": round(h.score, 4),
                "kind": h.kind,
                "updated_at": h.updated_at,
                "evidence": ev_map[h.id]["evidence"] if h.id in ev_map else None,
                "adopted": ev_map[h.id]["hits"] if h.id in ev_map else None,
            }
            for h in hits
        ],
    }


_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")


def _checked_id(value):
    """校验记忆 id：仅接受 8-128 位字母/数字/下划线/连字符。
    与记忆管理后台删除路由同口径，挡住空值、超长串、路径穿越（/ \\ .）等脏输入。
    不截断原值：超长串直接判非法，避免 200 位输入被截成 128 位后误判合法。"""
    s = value.strip() if isinstance(value, str) else ""
    return s if _ID_RE.fullmatch(s) else ""


def cmd_update(store, args):
    mid, content = _checked_id(args.get("id")), _text(args.get("content"))
    if not mid or not content:
        return {"ok": False, "error": "update 需要合法 id 与 content"}
    # H2：更新与新增共用同一敏感红线；在 store.update 前拦截，避免快照留存敏感副本。
    if _blocked_by_sensitive(content):
        return {"ok": False, "error": "SENSITIVE_CONTENT_BLOCKED", "action": "blocked",
                "detail": "涉及密钥/凭据/会话 id/个人标识等敏感信息，禁止写入记忆；请只写不含原值的抽象规则。"}
    return {"ok": store.update(mid, content)}


def cmd_memory_used(store, args):
    """agent 引用/转述一条记忆后的回执，hits+1（满 3 转 strong）。

    ids: 本轮回答实际引用/转述了的记忆 id 数组（来自 memory_search 的 hits[].id）。
    判断标准是"本轮回答是否引用/转述了该条目内容"，而不是它是否出现/相似/相关；
    单纯 search 但不引用不调用本命令。
    """
    ids = args.get("ids") if isinstance(args.get("ids"), list) else []
    ids = [_checked_id(x) for x in ids[:20]]
    ids = [x for x in ids if x]
    # L1：按原顺序去重，避免同一条记忆在一次批量回执里重复 hits+1。
    ids = list(dict.fromkeys(ids))
    if not ids:
        return {"ok": False, "error": "memory_used 需要合法的 ids（本轮回答实际引用/转述了的记忆 id 数组）"}
    # 批量回执在同一把写锁内完成，避免并发 memory_used 丢 hits 递增。
    results = []
    store.conn.execute("BEGIN IMMEDIATE")
    try:
        for mid in ids:
            r = store.touch(mid, commit=False)
            results.append({"id": mid, "updated": r})
        store.log_memory_used(ids)
        store.conn.commit()
    except Exception:
        store.conn.rollback()
        raise
    return {"ok": True, "results": results}


def cmd_sweep(store, args):
    """淘汰过期 weak / 超上限 weak，写快照可回滚。"""
    return {"ok": True, **store.sweep(user_id=args.get("user_id"))}


def cmd_delete(store, args):
    mid = _checked_id(args.get("id"))
    if not mid:
        return {"ok": False, "error": "delete 需要合法 id"}
    return {"ok": store.delete(mid, args.get("reason") or "manual")}


def cmd_restore(store, args):
    """从快照恢复记忆（管理后台「快照回滚」入口）。

    强制 confirm:true——防止误触把旧状态盖回来；恢复语义见
    memory_store.restore() 的 docstring（INSERT OR REPLACE 覆盖整行）。
    """
    sid = args.get("snapshot_id")
    if not isinstance(sid, str) or not sid.strip():
        return {"ok": False, "error": "restore 需要 snapshot_id"}
    if args.get("confirm") is not True:
        return {"ok": False, "error": "RESTORE_NEEDS_CONFIRM"}
    return store.restore(sid.strip(), confirm=True)


def cmd_snapshots(store, args):
    """列出可回滚快照（不含 payload 大字段）。"""
    try:
        limit = max(1, min(100, int(args.get("limit") or 20)))
    except (TypeError, ValueError):
        limit = 20
    return {"ok": True, "snapshots": store.list_snapshots(limit=int(limit))}


def cmd_list(store, args):
    """分页列出活跃记忆，供详情页「记忆管理后台」手动清理。

    只读 SQLite，不加载 embedding；filter=permanent 时只列永久 strong。
    """
    try:
        limit = max(1, min(100, int(args.get("limit") or 20)))
    except (TypeError, ValueError):
        limit = 20
    try:
        offset = max(0, int(args.get("offset") or 0))
    except (TypeError, ValueError):
        offset = 0
    where = "superseded_by IS NULL"
    if args.get("filter") == "permanent":
        where += " AND evidence='strong' AND expires_at IS NULL"
    rows = store.conn.execute(
        f"SELECT id, content, kind, evidence, hits, expires_at, updated_at FROM memories "
        f"WHERE {where} ORDER BY updated_at DESC LIMIT ? OFFSET ?",
        (limit, offset),
    ).fetchall()
    total = store.conn.execute(
        f"SELECT COUNT(*) FROM memories WHERE {where}"
    ).fetchone()[0]
    items = [
        {
            "id": r["id"],
            "content": r["content"],
            "kind": r["kind"],
            "evidence": r["evidence"],
            "hits": r["hits"] or 0,
            "expires_at": r["expires_at"],
            "updated_at": r["updated_at"],
            "permanent": bool(r["evidence"] == "strong" and r["expires_at"] is None),
        }
        for r in rows
    ]
    return {"ok": True, "items": items, "total": total, "limit": limit, "offset": offset}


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
        return {"ok": True, "extracted": 0, "added": 0, "attemptedBatches": 0,
                "llmError": None, "note": "无新消息"}
    store.judge = llm_judge  # 模糊地带用 LLM 判定，替代保守 judge
    facts = extract_facts(messages)
    llm_error = last_llm_error()
    if llm_error:
        # 桥接/模型异常时报告失败：Node 侧不推进 watermark、不消耗预算、计入 failures。
        error_code = last_llm_error_code() or "LLM_UNAVAILABLE"
        return {"ok": False, "error": error_code, "llmOk": False,
                "llmError": llm_error, "extracted": 0, "added": 0, "attemptedBatches": 1}
    added, results = 0, []
    for f in facts:
        r = store.add(
            f["content"],
            kind=f["kind"],
            user_id=args.get("user_id") or "default",
            agent_id=args.get("agent_id"),
            metadata={"source": "ingest"},
            touch_on_duplicate=False,
        )
        if r.action == "added":
            added += 1
        results.append({"content": f["content"], "kind": f["kind"], "action": r.action})
    return {"ok": True, "llmOk": True, "llmError": None,
            "extracted": len(facts), "added": added, "attemptedBatches": 1, "facts": results}


def cmd_recheck(store, args):
    """存量去重：两两比对 active 条目，相似度在 [fuzzy_low, similar_threshold]
    区间的调 judge；判 same 的旧条标记 superseded_by 并写快照（可回滚）；
    判 merge 的把两条融合成一条包含全部关键细节的新记忆（）；
    判 contradiction 不动（矛盾需要结合上下文人工确认）。
    dry_run=true 只返回候选不写库。
    """
    import time

    import numpy as np

    dry_run = bool(args.get("dry_run", False))
    try:
        limit = max(1, min(500, int(args.get("limit") or 200)))
    except (TypeError, ValueError):
        limit = 200
    rows = store.conn.execute(
        "SELECT id, content, kind, embedding, updated_at FROM memories "
        "WHERE superseded_by IS NULL ORDER BY updated_at DESC LIMIT ?",
        (limit,),
    ).fetchall()
    vecs = np.stack(
        [np.frombuffer(r["embedding"], dtype=np.float32) for r in rows]
    )
    norms = np.linalg.norm(vecs, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    unit = vecs / norms
    sims = unit @ unit.T

    store.judge = llm_judge
    by_time = {r["id"]: r["updated_at"] for r in rows}
    content_by_id = {r["id"]: r["content"] for r in rows}
    candidates = []
    for i in range(len(rows)):
        for j in range(i + 1, len(rows)):
            sim = float(sims[i][j])
            if sim >= store.similar_threshold:
                tier = "auto"
            elif sim >= store.fuzzy_low:
                tier = "judge"
            else:
                continue
            # 存量清理全部经 LLM 判定：历史条目是按旧阈值入库的，其中
            # 0.85~0.95 当初正是 judge 判 different 才被保留，不能只看相似度合并。
            verdict = llm_judge(rows[i]["content"], rows[j]["content"])
            candidates.append(
                {"a": rows[i]["id"], "b": rows[j]["id"], "sim": round(sim, 4),
                 "tier": tier, "verdict": verdict}
            )

    # 锁外预计算融合文本与 embedding（网络/CPU 密集），锁内只复核+落盘，
    # 避免持写锁做 LLM 调用导致 busy_timeout=5000 下其他写入者超时。
    prepared = {}
    if not dry_run:
        for c in candidates:
            if c["verdict"] not in ("same", "merge"):
                continue
            older, newer = sorted((c["a"], c["b"]), key=lambda mid: by_time[mid])
            pair = (older, newer)
            if pair in prepared:
                continue
            if c["verdict"] == "merge" and store.merger:
                merged = str(store.merger(content_by_id[newer], content_by_id[older]) or "").strip()
                if merged and merged not in (content_by_id[newer], content_by_id[older]):
                    vec = store.backend.embed([merged])[0].astype("float32").tobytes()
                    prepared[pair] = ("merged", merged, vec)
                    continue
            prepared[pair] = ("dedup",)

    changed = []
    if not dry_run:
        # 写阶段（复核 old_row/new_row → 快照 → 合并/去重 → 提交）
        # 全程持写锁，避免与 autoIngest / sweep 并发时互相覆盖；异常回滚。
        store.conn.execute("BEGIN IMMEDIATE")
        try:
            consumed = set()
            for c in candidates:
                if c["verdict"] not in ("same", "merge"):
                    continue
                a, b = c["a"], c["b"]
                if a in consumed or b in consumed:
                    continue  # 一条已参与融合/去重，避免链式重复合并
                older, newer = sorted((a, b), key=lambda mid: by_time[mid])
                op = prepared.get((older, newer))
                if not op:
                    continue
                old_row = store.conn.execute(
                    "SELECT * FROM memories WHERE id=?", (older,)
                ).fetchone()
                new_row = store.conn.execute(
                    "SELECT * FROM memories WHERE id=?", (newer,)
                ).fetchone()
                if not old_row or not new_row or old_row["superseded_by"] is not None or new_row["superseded_by"] is not None:
                    continue
                if op[0] == "merged":
                    store._snapshot("recheck-merge", [old_row, new_row])
                    now = int(time.time())
                    # 与 add() 的 merge 分支同口径：任一侧为永久 strong 时，融合结果继承永久 strong。
                    old_permanent = (old_row["evidence"] == "strong" and old_row["expires_at"] is None)
                    new_permanent = (new_row["evidence"] == "strong" and new_row["expires_at"] is None)
                    inherit_strong = old_permanent or new_permanent
                    merge_meta = json.loads(new_row["metadata"] or "{}")
                    if not isinstance(merge_meta, dict):
                        merge_meta = {}
                    if inherit_strong:
                        src_meta = json.loads(old_row["metadata"] or "{}") if old_permanent else merge_meta
                        if isinstance(src_meta, dict) and src_meta.get("evidence_reason"):
                            merge_meta["evidence_reason"] = src_meta["evidence_reason"]
                        merge_meta.pop("demoted_reason", None)
                    merge_meta["updated_at"] = now
                    store.conn.execute(
                        "UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?",
                        (newer, now, older),
                    )
                    store.conn.execute(
                        "UPDATE memories SET content=?, embedding=?, updated_at=?, evidence=?, expires_at=?, metadata=? WHERE id=?",
                        (op[1], op[2], now, "strong" if inherit_strong else new_row["evidence"],
                         None if inherit_strong else new_row["expires_at"],
                         json.dumps(merge_meta, ensure_ascii=False), newer),
                    )
                    if inherit_strong:
                        warn = store._check_permanent_limit(now, newer, new_row["scope_user_id"] or DEFAULT_USER_ID)
                    entry = {"old": older, "new": newer, "action": "merged", "sim": c["sim"], "tier": c["tier"]}
                    if inherit_strong and warn:
                        entry["warning"] = warn
                    changed.append(entry)
                else:
                    store._snapshot("recheck-dedup", [old_row])
                    store.conn.execute(
                        "UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?",
                        (newer, int(time.time()), older),
                    )
                    changed.append({"old": older, "new": newer, "action": "dedup", "sim": c["sim"], "tier": c["tier"]})
                consumed.update((a, b))
            store.conn.commit()
        except Exception:
            store.conn.rollback()
            raise
    return {
        "ok": True,
        "scanned": len(rows),
        "candidates": candidates,
        "changed": changed,
        "dry_run": dry_run,
    }


RULES_BEGIN = "<!-- dsh-long-term-memory:rules-begin -->"
RULES_END = "<!-- dsh-long-term-memory:rules-end -->"
_RULES_ROOT = (Path.home() / ".dsh").resolve()


def _rules_snippet():
    """读取本仓库的 AGENTS-SNIPPET.md（UTF-8，无 BOM）。"""
    path = HERE.parent / "AGENTS-SNIPPET.md"
    if not path.exists():
        raise FileNotFoundError("找不到 AGENTS-SNIPPET.md")
    text = path.read_text(encoding="utf-8-sig")
    if "\ufffd" in text:
        raise ValueError("AGENTS-SNIPPET.md 解码异常（乱码）")
    if RULES_BEGIN not in text or RULES_END not in text:
        raise ValueError("AGENTS-SNIPPET.md 缺少哨兵标记")
    return text.strip() + "\n"


def _checked_rules_path(value):
    """只允许 ~/.dsh/AGENTS.md 或 ~/.dsh/AGENTS-*.md，挡住路径穿越与符号链接。"""
    raw = value if value is not None else (_RULES_ROOT / "AGENTS.md")
    p = Path(raw)
    if ".." in p.parts or p.is_symlink():
        return None
    try:
        resolved = p.expanduser().resolve(strict=False)
    except OSError:
        return None
    valid_name = (resolved.name == "AGENTS.md"
                  or (resolved.name.startswith("AGENTS-") and resolved.name.endswith(".md")))
    if resolved.parent != _RULES_ROOT or not valid_name:
        return None
    return resolved


def _atomic_write_bytes(target: Path, data: bytes):
    """字节级原子替换，避免半写入；备份与正文共用同一写入路径。"""
    tmp = target.with_name(f".{target.name}.tmp-{uuid.uuid4().hex[:8]}")
    try:
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, target)
    finally:
        if tmp.exists():
            tmp.unlink()


def _atomic_write_text(target: Path, text: str):
    """显式 UTF-8 无 BOM 原子替换，避免半写入与 Set-Content 的 BOM/乱码事故。"""
    _atomic_write_bytes(target, text.encode("utf-8"))


def cmd_rules_check(store, args):
    """检查目标 AGENTS.md 是否已安装/是否最新（只读，不改动）。"""
    target = _checked_rules_path(args.get("path"))
    if target is None:
        return {"installed": False, "current": False, "path": "", "note": "INVALID_RULES_PATH"}
    if not target.exists():
        return {"installed": False, "current": False, "path": str(target), "note": "文件不存在"}
    text = target.read_text(encoding="utf-8-sig")
    snippet = _rules_snippet()
    begin = text.find(RULES_BEGIN)
    end = text.rfind(RULES_END)
    installed = begin >= 0 and end > begin
    current = installed and text[begin:end + len(RULES_END)].strip() == snippet.strip()
    return {"installed": installed, "current": current, "path": str(target)}


def cmd_rules_install(store, args):
    """把【使用规则】幂等写入目标 AGENTS.md（带哨兵，重复调用只更新标记段）。"""
    target = _checked_rules_path(args.get("path"))
    if target is None:
        return {"ok": False, "error": "INVALID_RULES_PATH"}
    snippet = _rules_snippet()
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        original_bytes = b""
    else:
        original_bytes = target.read_bytes()
    original = original_bytes.decode("utf-8-sig")
    begin = original.find(RULES_BEGIN)
    end = original.rfind(RULES_END)
    if begin >= 0 and end > begin:
        merged = original[:begin] + snippet + original[end + len(RULES_END):]
        action = "updated"
    else:
        sep = "" if not original or original.endswith("\n") else "\n"
        merged = original + sep + "\n" + snippet
        action = "appended"
    # 备份原文件（字节级一致 + UTC 时间戳不覆盖历史备份，便于回滚）
    backup = None
    if original_bytes:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
        bak = target.with_name(f"{target.name}.bak-{stamp}")
        _atomic_write_bytes(bak, original_bytes)
        backup = str(bak)
    # 显式 UTF-8、无 BOM 原子写入（禁止 Set-Content）
    _atomic_write_text(target, merged)
    return {"ok": True, "action": action, "path": str(target),
            "bytes": len(merged.encode("utf-8")), "backup": backup}


def cmd_status(store, args):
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
        # 只读展示模型是否就绪（ONNX 检查本地权重文件；ollama 由用户另行启动服务，此处不探测）
        "modelReady": (MODEL_DIR / "model.onnx").is_file()
            if os.environ.get("MEMORY_PROVIDER", "onnx") == "onnx" else None,
        "count": store.count(),          # total：含 superseded 历史行
        "activeCount": store.active_count(),  # active：排除 superseded
        "hits": store.hit_stats(),       # 活跃记忆 hits：adopted / totalHits
        "searchStats": store.search_stats(),  # 检索侧观测：调用/命中/引用率（不落 query 原文）
        "snapshots": store.num_snapshots(),
        "recent": recent,
        "lastIngestAt": last_ingest_at,
        # 永久记忆上限与提醒
        "permanentCount": store.permanent_count(args.get("user_id") or DEFAULT_USER_ID),
        "permanentLimit": store.permanent_limit,
        "warning": store.permanent_warning(args.get("user_id") or DEFAULT_USER_ID),
    }


COMMANDS = {
    "add": cmd_add,
    "search": cmd_search,
    "update": cmd_update,
    "delete": cmd_delete,
    "restore": cmd_restore,
    "snapshots": cmd_snapshots,
    "ingest": cmd_ingest,
    "recheck": cmd_recheck,
    "memory_used": cmd_memory_used,
    "sweep": cmd_sweep,
    "status": cmd_status,
    "list": cmd_list,
    "rules_check": cmd_rules_check,
    "rules_install": cmd_rules_install,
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
        no_embedding = command in ("status", "list", "delete", "restore", "snapshots", "memory_used", "sweep", "rules_check", "rules_install")
        try:
            store = build_store(need_embedding=not no_embedding)
        except Exception as exc:
            # 模型加载失败单独给出可诊断提示，但不回显本机路径/URL/凭据。
            # 凭据错误发生在 fn(store, args) 阶段，不会被这里误判。
            if no_embedding:
                raise
            sys.stdout.write(json.dumps({
                "code": "MODEL_NOT_READY",
                "hint": (
                    "embedding 模型未就绪：请下载 bge-m3 ONNX 权重到 python/models/bge-m3，"
                    "或配置 modelPath / MEMORY_MODEL_DIR；也可配置 provider: ollama "
                    "使用轻量 GGUF 模型（约 418MB）。"
                ),
                "reason": type(exc).__name__,
            }, ensure_ascii=False))
            sys.exit(2)
        try:
            result = fn(store, args)
        finally:
            store.close()
        sys.stdout.write(json.dumps(result, ensure_ascii=False))
    except Exception as exc:  # 错误也用 JSON 返回，便于宿主解析
        sys.stdout.write(json.dumps({"error": _safe_error(exc)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
