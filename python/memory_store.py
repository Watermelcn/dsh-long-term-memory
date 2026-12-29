"""本地长期记忆库。

组成：SQLite 存储 + bge-m3 embedding（onnx / ollama 可切换）+ numpy 暴力检索
       + 写入时去重分档（>0.95 / 0.85~0.95 模糊地带 / <0.85）。

纯 Python 可独立运行与验收。
"""
import ast
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

import numpy as np

ROOT = Path(__file__).parent
# 模型路径：环境变量优先（本机可指向已下载的模型），否则用本仓库 python/models/bge-m3。
MODEL_DIR = Path(os.environ.get("MEMORY_MODEL_DIR", str(ROOT / "models" / "bge-m3")))
MAX_LEN = 512
DIM = 1024

# 双向 hits 衰减模型：
# - 召回（memory_used 回执 / 再次提及）hits+1：0→1→2→3；
# - TTL 到期未召回 hits-1：3→2→1→0；**hits 从 1 降到 0 直接快照删除**，无等待期。
# - weak（hits 0/1/2）TTL 30 天；strong 带 TTL（outdated/超限降级）TTL 60 天；
#   永久 strong（hits=3 且 expires_at IS NULL）无 TTL，不衰减，计永久上限。
EVIDENCE_TTL_SECONDS = 30 * 24 * 3600    # weak 记忆 30 天未召回 → hits-1
STALE_TTL_SECONDS = 60 * 24 * 3600       # 过时/降级 strong 60 天未召回 → hits-1
SNAPSHOT_TTL_SECONDS = 60 * 24 * 3600    # 快照与 superseded 历史行 60 天后清理（UTC）
STRONG_HITS = 3                          # 召回并采纳（memory_used）或再次提及 +1 到此即永久
MAX_ACTIVE_MEMORIES = 1000               # 软上限：只告警，不自动删除（避免误删）
PERMANENT_LIMIT_DEFAULT = 50             # 永久记忆上限（可配 50/100/200）
PERMANENT_WARN_OFFSET = 5                # 距上限 N 条起提醒手动清理
PERMANENT_LIMITS = (50, 100, 200)        # 允许的档位
DEFAULT_USER_ID = "default"              # 单用户本地插件的固定归属；严格按此过滤，禁止 NULL 通配

Judge = Callable[[str, str], str]  # 返回 same/merge/different/contradiction/outdated


def l2_normalize(emb: np.ndarray) -> np.ndarray:
    norm = np.linalg.norm(emb, axis=1, keepdims=True)
    return emb / np.clip(norm, 1e-9, None)


# --------------------------------------------------------------------------
# Embedding 后端：接口一致，索引（同一模型族）可跨后端复用
# --------------------------------------------------------------------------
class ONNXBackend:
    name = "onnx"

    def __init__(self, model_dir: Path = MODEL_DIR):
        import onnxruntime as ort
        from tokenizers import Tokenizer

        opts = ort.SessionOptions()
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.sess = ort.InferenceSession(
            str(model_dir / "model.onnx"), opts, providers=["CPUExecutionProvider"]
        )
        self.tok = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
        self.tok.enable_truncation(max_length=MAX_LEN)
        self.tok.enable_padding(pad_id=1, pad_token="[PAD]")

    def embed(self, texts) -> np.ndarray:
        import onnxruntime as ort  # noqa: F401  确保依赖可用

        enc = self.tok.encode_batch(list(texts))
        ids = np.array([e.ids for e in enc], dtype=np.int64)
        mask = np.array([e.attention_mask for e in enc], dtype=np.int64)
        emb = self.sess.run(None, {"input_ids": ids, "attention_mask": mask})[1]
        return l2_normalize(emb.astype(np.float32))


class OllamaBackend:
    """备选后端：通过本机 Ollama 服务生成 embedding。"""

    name = "ollama"

    def __init__(self, base_url: str = "http://localhost:11434", model: str = "bge-m3-gguf"):
        import json as _json
        import urllib.request

        self.url = base_url.rstrip("/") + "/api/embed"
        self.model = model
        self._request = urllib.request.Request
        self._urlopen = urllib.request.urlopen
        self._json = _json

    def embed(self, texts) -> np.ndarray:
        payload = self._json.dumps({"model": self.model, "input": list(texts)}).encode()
        req = self._request(self.url, data=payload, headers={"Content-Type": "application/json"})
        with self._urlopen(req, timeout=60) as resp:
            data = self._json.loads(resp.read())
        return l2_normalize(np.asarray(data["embeddings"], dtype=np.float32))


def make_backend(provider: str = "onnx", **kwargs):
    if provider == "onnx":
        return ONNXBackend(**kwargs)
    if provider == "ollama":
        return OllamaBackend(**kwargs)
    raise ValueError(f"未知 provider: {provider}（可选 onnx / ollama）")


def conservative_judge(new: str, old: str) -> str:
    """PoC 默认 judge：模糊地带一律当不同事实，绝不误合并（保守）。"""
    return "different"


# --------------------------------------------------------------------------
# 结果对象
# --------------------------------------------------------------------------
@dataclass
class AddResult:
    action: str  # added / duplicate / contradiction
    id: str
    similarity: float
    detail: str = ""
    warning: str = ""


@dataclass
class Hit:
    id: str
    content: str
    score: float
    kind: str
    created_at: int
    updated_at: int


# --------------------------------------------------------------------------
# 记忆库
# --------------------------------------------------------------------------
class MemoryStore:
    def __init__(
        self,
        db_path: Path,
        backend=None,
        judge: Judge = conservative_judge,
        similar_threshold: float = 0.85,  # 与 cli.py / index.js 默认值保持一致；直接判重为 sim > 阈值
        fuzzy_low: float = 0.75,  # sim in [fuzzy_low, similar_threshold] 进入 LLM judge（含 merge）
        snapshot_count: int = 20,
        merger: Optional[Callable] = None,
        permanent_limit: int = PERMANENT_LIMIT_DEFAULT,
    ):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.backend = backend or ONNXBackend()
        self.judge = judge
        # judge 返回 "merge" 时调用，把同一事实的详略两版融合成一条。
        # 默认 None（不融合），只有 cli.py 注入 llm_merge 才启用。
        self.merger = merger
        # 永久记忆上限，取 50/100/200 三档，非法值回退默认。
        self.permanent_limit = (permanent_limit if permanent_limit in PERMANENT_LIMITS
                                else PERMANENT_LIMIT_DEFAULT)
        self.similar_threshold = similar_threshold
        self.fuzzy_low = fuzzy_low
        self.snapshot_count = max(1, int(snapshot_count or 20))
        self.conn = sqlite3.connect(str(self.db_path))
        self.conn.row_factory = sqlite3.Row
        # 并发原子性——多进程（autoIngest / sweep / 手动删改）抢同一 SQLite 时，
        # 写锁等待 5s 再报 SQLITE_BUSY，避免清理类操作直接崩掉。
        self.conn.execute("PRAGMA busy_timeout=5000")
        self._init_schema()

    # ---- schema ----------------------------------------------------------
    def _init_schema(self):
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS memories (
              id TEXT PRIMARY KEY,
              content TEXT NOT NULL,
              embedding BLOB NOT NULL,
              kind TEXT NOT NULL,
              scope_user_id TEXT,
              scope_agent_id TEXT,
              scope_run_id TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              last_accessed INTEGER,
              superseded_by TEXT,
              metadata TEXT,
              evidence TEXT NOT NULL DEFAULT 'weak',
              hits INTEGER NOT NULL DEFAULT 0,
              expires_at INTEGER,
              last_used_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_scope
              ON memories(scope_user_id, scope_agent_id, scope_run_id);
            CREATE TABLE IF NOT EXISTS snapshots (
              id TEXT PRIMARY KEY,
              created_at INTEGER NOT NULL,
              reason TEXT NOT NULL,
              payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS state (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS search_log (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              ts INTEGER NOT NULL,
              query_hash TEXT NOT NULL,
              top_k INTEGER,
              min_score REAL,
              returned INTEGER NOT NULL,
              top_score REAL,
              elapsed_ms INTEGER,
              used_count INTEGER,
              used_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_search_log_ts ON search_log(ts);
            """
        )
        self.conn.commit()
        # 存量 scope_user_id 为 NULL 的旧记忆一次性幂等归属到默认账号，
        # 之后所有查询严格按 scope_user_id = ? 过滤，杜绝跨账号 NULL 通配命中。
        self.conn.execute(
            "UPDATE memories SET scope_user_id=? WHERE scope_user_id IS NULL",
            (DEFAULT_USER_ID,),
        )
        # 存量隐私字段一次性脱敏清空（会话 id 不落盘），新库不再建该列。
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(memories)")}
        if "source_session" in cols:
            self.conn.execute(
                "UPDATE memories SET source_session=NULL WHERE source_session IS NOT NULL"
            )
        self.conn.execute(
            "UPDATE memories SET metadata=json_remove(metadata,'$.session') "
            "WHERE metadata IS NOT NULL AND json_type(metadata,'$.session') IS NOT NULL"
        )
        self.conn.commit()
        self._migrate_evidence()
        # 索引依赖新增列，必须在迁移补列之后再建（老库 CREATE TABLE 时还没有这些列）。
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_evidence_expiry ON memories(evidence, expires_at)"
        )
        self.conn.commit()

    def _migrate_evidence(self):
        """老库补列 + 重算证据字段。幂等：已迁移过则空操作。

        约定：所有存量活跃记忆首次补列时重算为 weak/hits=0/短 TTL，
        不因历史来源豁免（用户 m04502 明确"老数据按新规则重算"）；
        迁移只针对真正新增的列，已有列的库不再触动存量 TTL。
        """
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(memories)")}
        added = []
        for name, ddl in (
            ("evidence", "ALTER TABLE memories ADD COLUMN evidence TEXT NOT NULL DEFAULT 'weak'"),
            ("hits", "ALTER TABLE memories ADD COLUMN hits INTEGER NOT NULL DEFAULT 0"),
            ("expires_at", "ALTER TABLE memories ADD COLUMN expires_at INTEGER"),
            ("last_used_at", "ALTER TABLE memories ADD COLUMN last_used_at INTEGER"),
        ):
            if name not in cols:
                self.conn.execute(ddl)
                added.append(name)
        now = int(time.time())
        # 只重算本次真正新增列的行（老库）；已有列的库不动，避免每次启动重置 hits。
        if "evidence" in added or "hits" in added:
            self.conn.execute(
                "UPDATE memories SET evidence='weak', hits=0, "
                "expires_at=created_at+?, last_used_at=NULL "
                "WHERE superseded_by IS NULL",
                (EVIDENCE_TTL_SECONDS,),
            )
        # 存量 TTL 不批量重算。
        # 永久 = evidence='strong' AND expires_at IS NULL（由列推导，无需新增列）。
        # 存量 strong 保持原 TTL 不动，等待人工或上限降级逻辑逐步收敛。
        self.conn.commit()
        if added:
            log = sys.stderr  # 迁移日志走 stderr，不污染 CLI 的 stdout JSON
            print(f"[memory_store] 证据分级迁移：新增列 {','.join(added)}；存量重算 weak/hits=0/{EVIDENCE_TTL_SECONDS//86400}d", file=log)

    def close(self):
        self.conn.close()

    # ---- 内部工具 --------------------------------------------------------
    @staticmethod
    def _new_id() -> str:
        return uuid.uuid4().hex[:12]

    def _snapshot(self, reason: str, rows):
        """变更前写快照（保留最近 N 份），供误合并/误删回滚。

        写入后立即裁剪到最近 snapshot_count 份——快照本身也是实体，
        不能只写不删，否则数据库随每次删改无限膨胀。
        """
        payload = json.dumps(
            [dict(r) for r in rows], ensure_ascii=False, default=str
        )
        self.conn.execute(
            "INSERT INTO snapshots(id, created_at, reason, payload) VALUES (?,?,?,?)",
            (self._new_id(), int(time.time()), reason, payload),
        )
        self.conn.execute(
            "DELETE FROM snapshots WHERE id NOT IN "
            "(SELECT id FROM snapshots ORDER BY created_at DESC, rowid DESC LIMIT ?)",
            (self.snapshot_count,),
        )
        # M5：快照同为落盘实体，超过 60 天保留期即清理，与文档口径一致。
        self.conn.execute(
            "DELETE FROM snapshots WHERE created_at <= ?",
            (int(time.time()) - SNAPSHOT_TTL_SECONDS,),
        )

    def restore(self, snapshot_id: str, confirm: bool = False) -> dict:
        """从快照恢复记忆（管理后台「快照回滚」入口的后端）。

        语义逐字说明：把快照 payload 里的每一行按 INSERT OR REPLACE 覆盖回
        memories 表——已删除的恢复新增，被 superseded/改内容的恢复原状态。
        该次变更新产生的记忆不在快照里，不会自动删除，需手动清理。
        必须 confirm=True：防止误触把旧状态盖回来。
        """
        if not confirm:
            return {"ok": False, "error": "RESTORE_NEEDS_CONFIRM"}
        if not re.fullmatch(r"[A-Fa-f0-9_-]{8,128}", snapshot_id or ""):
            return {"ok": False, "error": "INVALID_SNAPSHOT_ID"}
        # 清理/回滚类操作：BEGIN IMMEDIATE 拿到写锁，read-compute-write 同一把锁内完成。
        # 快照读取也放进锁内，避免并发裁剪把刚读的快照删掉造成陈旧回滚。
        self.conn.execute("BEGIN IMMEDIATE")
        restored, skipped = [], []
        try:
            row = self.conn.execute(
                "SELECT id, reason, payload FROM snapshots WHERE id=?", (snapshot_id,)
            ).fetchone()
            if not row:
                self.conn.rollback()
                return {"ok": False, "error": "SNAPSHOT_NOT_FOUND"}
            try:
                items = json.loads(row["payload"])
            except (ValueError, TypeError):
                self.conn.rollback()
                return {"ok": False, "error": "BAD_SNAPSHOT_PAYLOAD"}
            if not isinstance(items, list) or not items:
                self.conn.rollback()
                return {"ok": False, "error": "EMPTY_SNAPSHOT"}
            for item in items:
                if not isinstance(item, dict):
                    skipped.append({"id": None, "reason": "bad-row"})
                    continue
                mid = item.get("id")
                if not isinstance(mid, str) or not re.fullmatch(r"[A-Fa-f0-9_-]{8,128}", mid):
                    skipped.append({"id": mid, "reason": "bad-id"})
                    continue
                emb = item.get("embedding")
                # 快照用 default=str 序列化，bytes 落成 "b'\\x..'" 文本，需还原。
                if isinstance(emb, str):
                    try:
                        emb = ast.literal_eval(emb)
                    except (ValueError, SyntaxError):
                        emb = None
                if not isinstance(emb, (bytes, bytearray)):
                    skipped.append({"id": mid, "reason": "bad-embedding"})
                    continue
                if len(emb) != DIM * 4:
                    skipped.append({"id": mid, "reason": "bad-embedding-dim"})
                    continue
                # M4：逐字段类型校验，防止损坏快照把回滚后的库写成脏数据。
                content = item.get("content")
                kind = item.get("kind")
                metadata_val = item.get("metadata")
                int_fields = ("created_at", "updated_at", "last_accessed",
                              "hits", "expires_at", "last_used_at")
                bad_ints = any(
                    item.get(f) is not None and (isinstance(item.get(f), bool)
                                                 or not isinstance(item.get(f), int))
                    for f in int_fields
                )
                if (not isinstance(content, str) or not isinstance(kind, str)
                        or (metadata_val is not None and not isinstance(metadata_val, str))
                        or bad_ints):
                    skipped.append({"id": mid, "reason": "bad-fields"})
                    continue
                self.conn.execute(
                    "INSERT OR REPLACE INTO memories("
                    "id, content, embedding, kind, scope_user_id, scope_agent_id, "
                    "scope_run_id, created_at, updated_at, superseded_by, "
                    "metadata, evidence, hits, expires_at, last_used_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        mid, content, bytes(emb), kind,
                        item.get("scope_user_id") or DEFAULT_USER_ID,
                        item.get("scope_agent_id"),
                        item.get("scope_run_id"),
                        item.get("created_at") or int(time.time()),
                        item.get("updated_at") or int(time.time()),
                        item.get("superseded_by"), metadata_val,
                        item.get("evidence") if item.get("evidence") in ("weak", "strong") else "weak",
                        item.get("hits") or 0, item.get("expires_at"),
                        item.get("last_used_at"),
                    ),
                )
                restored.append(mid)
            self.conn.commit()
        except Exception:
            self.conn.rollback()
            raise
        return {
            "ok": True, "restored": restored, "restored_count": len(restored),
            "skipped": skipped, "reason": row["reason"],
        }

    def list_snapshots(self, limit: int = 30) -> list[dict]:
        """列出可回滚快照（不含 payload，避免大字段下发）。"""
        rows = self.conn.execute(
            "SELECT id, created_at, reason, length(payload) AS bytes, payload "
            "FROM snapshots ORDER BY created_at DESC, rowid DESC LIMIT ?",
            (max(1, min(100, limit)),),
        ).fetchall()
        out = []
        for r in rows:
            item = dict(r)
            # payload 已用于计数，但不能下发（大字段），从返回字典剔除。
            item.pop("payload", None)
            # 快照条数 = payload JSON 数组长度（真实值，给前端展示）。
            try:
                item["count"] = len(json.loads(r["payload"]))
            except (ValueError, TypeError):
                item["count"] = 0
            out.append(item)
        return out

    def _nearest(
        self, query_vec: np.ndarray, user_id, agent_id, run_id, top_k: int = 3
    ):
        """同 scope 内的 top-k（严格按 scope_user_id 过滤，禁止 NULL 通配跨账号命中）。"""
        user_id = user_id or DEFAULT_USER_ID
        rows = self.conn.execute(
            """SELECT id, content, embedding FROM memories
               WHERE superseded_by IS NULL
                 AND scope_user_id = ?
                 AND (scope_agent_id IS NULL OR scope_agent_id = ?)
                 AND (scope_run_id   IS NULL OR scope_run_id   = ?)""",
            (user_id, agent_id, run_id),
        ).fetchall()
        if not rows:
            return []
        # M4：单条坏 embedding 隔离，不让全库检索崩掉。
        valid = [(r["id"], r["content"], r["embedding"]) for r in rows
                 if isinstance(r["embedding"], (bytes, bytearray))
                 and len(r["embedding"]) == DIM * 4]
        if not valid:
            return []
        ids = [x[0] for x in valid]
        contents = [x[1] for x in valid]
        matrix = np.vstack([np.frombuffer(x[2], dtype=np.float32) for x in valid])
        if matrix.shape[1] != query_vec.shape[0]:
            raise ValueError(
                f"维度不匹配：库内 {matrix.shape[1]} 维，查询 {query_vec.shape[0]} 维"
                "（换 embedding 模型后必须重建索引）"
            )
        scores = matrix @ query_vec
        order = np.argsort(-scores)[:top_k]
        return [(ids[i], contents[i], float(scores[i])) for i in order]

    # ---- 写入 ------------------------------------------------------------
    def add(
        self,
        content: str,
        kind: str = "profile_fact",
        user_id: Optional[str] = None,
        agent_id: Optional[str] = None,
        run_id: Optional[str] = None,
        metadata: Optional[dict] = None,
        strong: bool = False,
        touch_on_duplicate: bool = True,
    ) -> AddResult:
        content = content.strip()
        if not content:
            raise ValueError("content 不能为空")
        user_id = user_id or DEFAULT_USER_ID
        now = int(time.time())
        vec = self.backend.embed([content])[0]
        new_id = self._new_id()

        # 锁外完成候选读取与 LLM 判定（judge/merger 是网络请求），
        # 不持写锁，避免 busy_timeout=5000 下其他写入者超时；锁内只做复核与落盘。
        plan = None
        for old_id, old_content, sim in self._nearest(
            vec, user_id, agent_id, run_id, top_k=3
        ):
            if sim > self.similar_threshold:
                plan = ("duplicate", old_id, sim, "高相似，计一次再提及")
                break
            if sim >= self.fuzzy_low:
                verdict = self.judge(content, old_content)
                if verdict == "same":
                    plan = ("duplicate", old_id, sim, "LLM 判定同义改写，计一次再提及")
                    break
                if verdict == "merge" and self.merger:
                    merged = str(self.merger(content, old_content) or "").strip()
                    if merged and merged not in (content, old_content):
                        new_vec = self.backend.embed([merged])[0]
                        plan = ("merge", old_id, sim, merged, new_vec)
                        break
                if verdict == "outdated":
                    plan = ("outdated", old_id, sim)
                    break
                if verdict == "contradiction":
                    plan = ("contradiction", old_id, sim)
                    break

        action, result_id, sim, detail, warning = "added", new_id, 0.0, "", None
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            if plan is not None:
                kind_plan, old_id, sim = plan[0], plan[1], plan[2]
                old_row = self.conn.execute(
                    "SELECT * FROM memories WHERE id=? AND superseded_by IS NULL "
                    "AND scope_user_id=?", (old_id, user_id),
                ).fetchone()
                if old_row:
                    if kind_plan == "duplicate":
                        # 自动抽取路径（touch_on_duplicate=False）无用户回执，
                        # 重复命中只计 duplicate，不刷 TTL、不升格 strong；
                        # memory_add 判重与 memory_used 回执保留原有续期语义。
                        if touch_on_duplicate:
                            self.touch(old_id, now=now, commit=False)
                        action, result_id, detail = "duplicate", old_id, plan[3]
                        # M4：显式「记住 X」命中重复时，必须把旧条升格为永久 strong，
                        # 否则工具承诺的「直接转为 strong 永久记忆」落空。
                        if strong:
                            old = self.conn.execute(
                                "SELECT evidence, expires_at FROM memories WHERE id=?", (old_id,)
                            ).fetchone()
                            if old and not (old["evidence"] == "strong" and old["expires_at"] is None):
                                self.conn.execute(
                                    "UPDATE memories SET evidence='strong', expires_at=NULL, "
                                    "last_used_at=?, updated_at=? WHERE id=?",
                                    (now, now, old_id),
                                )
                                warning = self._check_permanent_limit(now, old_id, user_id)
                                detail += "；显式记忆已升格为永久 strong"
                            else:
                                detail += "；已是永久 strong"
                    elif kind_plan == "merge":
                        merged, new_vec = plan[3], plan[4]
                        # 融合只是把同一事实的详略两版合一，不得把旧条的永久/strong
                        # 降级为 30 天 TTL 的 weak；显式「记住 X」同样继承。
                        inherit_strong = strong or (
                            old_row["evidence"] == "strong" and old_row["expires_at"] is None
                        )
                        merge_meta = dict(metadata or {})
                        if inherit_strong and "evidence_reason" not in merge_meta:
                            try:
                                old_meta = json.loads(old_row["metadata"] or "{}")
                                if isinstance(old_meta, dict) and old_meta.get("evidence_reason"):
                                    merge_meta["evidence_reason"] = old_meta["evidence_reason"]
                            except (ValueError, TypeError):
                                pass
                        self._snapshot("merge", [old_row])
                        self.conn.execute(
                            "UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?",
                            (new_id, now, old_id),
                        )
                        self._insert(new_id, merged, new_vec, kind, user_id, agent_id, run_id, now,
                                     merge_meta, strong=inherit_strong)
                        if inherit_strong:
                            warning = self._check_permanent_limit(now, new_id, user_id)
                        action, result_id = "merged", new_id
                        detail = f"融合旧条 {old_id} 的详略两版为一"
                        if inherit_strong:
                            detail += "；继承永久 strong"
                    elif kind_plan == "outdated":
                        self._snapshot("outdated", [old_row])
                        self.conn.execute(
                            "UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?",
                            (new_id, now, old_id),
                        )
                        self._insert(new_id, content, vec, kind, user_id, agent_id, run_id, now,
                                     metadata, strong=strong)
                        action, result_id = "outdated", new_id
                        detail = f"旧条 {old_id} 已过时并标记 superseded_by，退出召回"
                    elif kind_plan == "contradiction":
                        self._snapshot("contradiction", [old_row])
                        self.conn.execute(
                            "UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?",
                            (new_id, now, old_id),
                        )
                        self._insert(new_id, content, vec, kind, user_id, agent_id, run_id, now, metadata)
                        action, result_id = "contradiction", new_id
                        detail = f"矛盾：旧条 {old_id} 已标记 superseded_by"
            if action == "added":
                self._insert(new_id, content, vec, kind, user_id, agent_id, run_id, now,
                             metadata, strong=strong)
            if strong and action in ("added", "outdated"):
                warning = self._check_permanent_limit(now, result_id, user_id)
            self.conn.commit()
        except Exception:
            self.conn.rollback()
            raise
        return AddResult(action, result_id, sim, detail, warning or "")

    # metadata 只收本端计算字段，拒绝透传浏览器/agent 传入的 uid/昵称/会话 id/URL/token
    _META_ALLOWED = frozenset({
        "source", "timestamp", "updated_at", "evidence_reason",
        "demoted_reason", "outdated_by", "outdated_at",
    })

    def _insert(self, nid, content, vec, kind, uid, aid, rid, now, metadata, strong=False):
        meta = {k: v for k, v in (metadata or {}).items()
                if isinstance(k, str) and k in self._META_ALLOWED}
        # metadata 内嵌可读时间戳镜像，便于导出/审计时不查列也能看到时间
        meta.setdefault("timestamp", now)
        meta.setdefault("updated_at", now)
        # 显式「记住 X」由调用方 strong=True 直接落为永久记忆（带理由留痕），
        # 不经过 hits 累计，与用户意图绑定而非抽取推断。
        if strong:
            meta.setdefault("evidence_reason", "explicit-user-instruction")
        self.conn.execute(
            """INSERT INTO memories(
                 id, content, embedding, kind, scope_user_id, scope_agent_id,
                 scope_run_id, created_at, updated_at, metadata,
                 evidence, hits, expires_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                nid,
                content,
                vec.astype(np.float32).tobytes(),
                kind,
                uid or DEFAULT_USER_ID,
                aid,
                rid,
                now,
                now,
                json.dumps(meta, ensure_ascii=False),
                "strong" if strong else "weak", 0,
                None if strong else now + EVIDENCE_TTL_SECONDS,
            ),
        )

    def touch(self, mid: str, now: int = None, commit: bool = True):
        """一次"被采纳"的证据计数。hits+1、刷新 TTL；满 3 次转 strong（永久）。

        只有两种调用来源：（a）memory_used 回执（agent 明确采纳）；
        （b）add 命中相同内容（再次提及）。单纯 search 不调用本方法。
        永久 strong（expires_at IS NULL）不再计数（幂等）；带 TTL 的 strong
        （过时/降级）被再次采纳则刷新 60 天窗口（仍保留其 TTL，不做永久化）。
        返回 None 表示该条是永久 strong 或不存在。
        """
        if now is None:
            now = int(time.time())
        if commit:
            self.conn.execute("BEGIN IMMEDIATE")
        try:
            row = self.conn.execute(
                "SELECT evidence, hits, expires_at, scope_user_id FROM memories WHERE id=?", (mid,)
            ).fetchone()
            if not row or (row["evidence"] == "strong" and row["expires_at"] is None):
                if commit:
                    self.conn.rollback()
                return None  # 永久 strong 幂等或不存在
            result = self._apply_touch(mid, row, now, row["scope_user_id"] or DEFAULT_USER_ID)
            if commit:
                self.conn.commit()
            return result
        except Exception:
            if commit:
                self.conn.rollback()
            raise

    def _apply_touch(self, mid: str, row, now: int, user_id: Optional[str] = None):
        """在已持有写锁的事务内执行一次 hits+1 与 TTL 刷新。"""
        hits = (row["hits"] or 0) + 1
        warning = None
        if hits >= STRONG_HITS:
            # 只有非 strong 的普通升级路径才转永久；过时的 strong 再次采纳不复活为永久。
            if row["evidence"] != "strong":
                self.conn.execute(
                    "UPDATE memories SET hits=?, evidence='strong', expires_at=NULL, "
                    "last_used_at=?, updated_at=? WHERE id=?",
                    (hits, now, now, mid),
                )
                # 与 add() 共用同一上限守卫：回执升级超限时降级为 60 天 TTL strong。
                warning = self._check_permanent_limit(now, mid, user_id)
                expires = self.conn.execute(
                    "SELECT expires_at FROM memories WHERE id=?", (mid,)
                ).fetchone()["expires_at"]
            else:
                expires = now + STALE_TTL_SECONDS
                self.conn.execute(
                    "UPDATE memories SET hits=?, expires_at=?, last_used_at=?, updated_at=? WHERE id=?",
                    (hits, expires, now, now, mid),
                )
        else:
            ttl = STALE_TTL_SECONDS if row["evidence"] == "strong" else EVIDENCE_TTL_SECONDS
            expires = now + ttl
            self.conn.execute(
                "UPDATE memories SET hits=?, expires_at=?, last_used_at=?, updated_at=? WHERE id=?",
                (hits, expires, now, now, mid),
            )
        return {"id": mid, "hits": hits,
                "evidence": "strong" if hits >= STRONG_HITS or row["evidence"] == "strong" else "weak",
                "expires_at": expires, "warning": warning}

    def _delete_with_snapshot(self, mid: str, reason: str):
        """快照后删除一条记忆（hits 归零删除 / 容量淘汰共用，均可回滚）。"""
        full = self.conn.execute("SELECT * FROM memories WHERE id=?", (mid,)).fetchone()
        if full:
            self._snapshot(reason, [full])
        self.conn.execute("DELETE FROM memories WHERE id=?", (mid,))

    def permanent_count(self, user_id: Optional[str] = None) -> int:
        """永久记忆条数 = 该用户 strong 且 expires_at IS NULL（未被取代）。"""
        user_id = user_id or DEFAULT_USER_ID
        return self.conn.execute(
            "SELECT COUNT(*) FROM memories WHERE evidence='strong' AND expires_at IS NULL "
            "AND superseded_by IS NULL AND scope_user_id=?", (user_id,)
        ).fetchone()[0]

    def permanent_warning(self, user_id: Optional[str] = None) -> Optional[str]:
        """距永久上限 5 条起提醒；已超限时同样提醒，不静默。"""
        remaining = self.permanent_limit - self.permanent_count(user_id)
        if remaining < 0:
            return ("您的永久记忆已超出上限。请前往记忆管理后台手动清理不需要的记忆。"
                    f"（当前上限 {self.permanent_limit}，超出 {-remaining} 条）")
        if 0 <= remaining <= PERMANENT_WARN_OFFSET:
            return ("您的永久记忆即将达到上限。请前往记忆管理后台手动清理不需要的记忆。"
                    f"（当前上限 {self.permanent_limit}，剩余 {remaining} 条）")
        return None

    def _check_permanent_limit(self, now: int, new_id: str,
                               user_id: Optional[str] = None) -> Optional[str]:
        """该条转为 permanent 超限时：只把本条降级为带 TTL 的 strong，不删旧记忆。

        add() 新增与 touch() 升级永久共用；必须在写事务内调用，返回警告文案。
        """
        # _insert 已执行，count 含本次新条：<= 上限才不降级（避免差一错误把第 limit 条降级）
        if self.permanent_count(user_id) <= self.permanent_limit:
            return self.permanent_warning(user_id)
        # 超限：新条降级为 60 天 TTL 的 strong（仍在库、可检索、会衰减）
        self.conn.execute(
            "UPDATE memories SET evidence='strong', expires_at=?, "
            "metadata=json_set(COALESCE(metadata,'{}'),'$.demoted_reason','permanent-limit') "
            "WHERE id=?",
            (now + STALE_TTL_SECONDS, new_id),
        )
        return (f"永久记忆已达上限 {self.permanent_limit}，新记忆已降级为 60 天 TTL 的 strong "
                "（不删除任何旧记忆）。请前往记忆管理后台手动清理不需要的记忆。")

    def sweep(self, now: int = None, user_id: Optional[str] = None) -> dict:
        """双向衰减 sweep：

        - 任意记忆 TTL 到点且未召回 → hits-1 并重置窗口；
          weak 重置 30 天，带 TTL 的 strong（过时/超限降级）重置 60 天；
        - **hits 从 1 降到 0 → 直接快照删除**（无 30 天等待期）；
        - 永久 strong（expires_at IS NULL）无 TTL，永不衰减；
        - 不按总量自动淘汰（避免误删）；永久上限只提醒+新条降级，不删旧记忆。
        """
        if now is None:
            now = int(time.time())
        # read-compute-write（SELECT 过期 → 逐个删/衰减 → 计数）全程持写锁，
        # 避免与 autoIngest / 手动删改并发时互相覆盖；异常回滚。
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            expired = self.conn.execute(
                "SELECT id, evidence, hits FROM memories WHERE expires_at IS NOT NULL "
                "AND expires_at<=? AND superseded_by IS NULL",
                (now,),
            ).fetchall()
            decayed, removed = [], []
            for r in expired:
                hits = (r["hits"] or 0) - 1
                if hits <= 0:
                    # hits 1→0：直接删除（与 2→1、3→2 的等待期不同）
                    self._delete_with_snapshot(r["id"], "hits-zero")
                    removed.append(r["id"])
                else:
                    ttl = STALE_TTL_SECONDS if r["evidence"] == "strong" else EVIDENCE_TTL_SECONDS
                    self.conn.execute(
                        "UPDATE memories SET hits=?, expires_at=?, updated_at=? WHERE id=?",
                        (hits, now + ttl, now, r["id"]),
                    )
                    decayed.append({"id": r["id"], "hits": hits, "evidence": r["evidence"]})

            # M5：快照与 superseded 历史行同样受 60 天保留期约束（UTC 日历秒）
            cutoff = now - SNAPSHOT_TTL_SECONDS
            self.conn.execute(
                "DELETE FROM memories WHERE superseded_by IS NOT NULL "
                "AND COALESCE(updated_at, created_at) <= ?", (cutoff,)
            )
            self.conn.execute("DELETE FROM snapshots WHERE created_at <= ?", (cutoff,))
            # L4：只增的观测日志同样受 60 天保留期约束（同一写锁内）。
            self.conn.execute("DELETE FROM search_log WHERE ts <= ?", (cutoff,))

            total = self.conn.execute(
                "SELECT COUNT(*) FROM memories WHERE superseded_by IS NULL"
            ).fetchone()[0]
            warnings = []
            total_warning = self.permanent_warning(user_id)
            if total_warning:
                warnings.append(total_warning)
            self.conn.commit()
        except Exception:
            self.conn.rollback()
            raise
        return {
            "removed": removed, "removed_count": len(removed),
            "decayed": decayed, "decayed_count": len(decayed),
            "remaining": total, "warnings": warnings,
        }

    # ---- 检索 ------------------------------------------------------------
    def search(
        self,
        query: str,
        top_k: int = 5,
        min_score: float = 0.0,
        user_id: Optional[str] = None,
        agent_id: Optional[str] = None,
        run_id: Optional[str] = None,
    ) -> list[Hit]:
        user_id = user_id or DEFAULT_USER_ID
        q = self.backend.embed([query])[0]
        rows = self.conn.execute(
            """SELECT id, content, embedding, kind, created_at, updated_at
               FROM memories
               WHERE superseded_by IS NULL
                 AND scope_user_id = ?
                 AND (scope_agent_id IS NULL OR scope_agent_id = ?)
                 AND (scope_run_id   IS NULL OR scope_run_id   = ?)""",
            (user_id, agent_id, run_id),
        ).fetchall()
        if not rows:
            return []
        # M4：单条坏 embedding 隔离；S5：读接口纯读，不写 last_accessed。
        valid = [(r["id"], r["content"], r["embedding"], r["kind"],
                  r["created_at"], r["updated_at"]) for r in rows
                 if isinstance(r["embedding"], (bytes, bytearray))
                 and len(r["embedding"]) == DIM * 4]
        if not valid:
            return []
        matrix = np.vstack([np.frombuffer(x[2], dtype=np.float32) for x in valid])
        scores = matrix @ q
        order = np.argsort(-scores)[:top_k]
        hits = []
        for i in order:
            score = float(scores[i])
            if score < min_score:
                continue
            x = valid[i]
            hits.append(Hit(x[0], x[1], score, x[3], x[4], x[5]))
        return hits

    # ---- 维护 ------------------------------------------------------------
    def delete(self, mid: str, reason: str = "manual") -> bool:
        # 快照 + 删除同一把写锁，避免并发下丢了快照或重复删。
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            row = self.conn.execute("SELECT * FROM memories WHERE id=?", (mid,)).fetchone()
            if not row:
                self.conn.rollback()
                return False
            self._snapshot(reason, [row])
            self.conn.execute("DELETE FROM memories WHERE id=?", (mid,))
            self.conn.commit()
            return True
        except Exception:
            self.conn.rollback()
            raise

    def update(self, mid: str, content: str) -> bool:
        # 锁外算 embedding，锁内复核+快照+更新，全程单事务
        vec = self.backend.embed([content])[0]
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            row = self.conn.execute("SELECT * FROM memories WHERE id=?", (mid,)).fetchone()
            if not row:
                self.conn.rollback()
                return False
            now = int(time.time())
            self._snapshot("update", [row])
            try:
                meta = json.loads(row["metadata"] or "{}")
                if not isinstance(meta, dict):
                    meta = {}
            except (ValueError, TypeError):
                meta = {}
            meta["updated_at"] = now
            self.conn.execute(
                "UPDATE memories SET content=?, embedding=?, updated_at=?, metadata=? WHERE id=?",
                (content, vec.astype(np.float32).tobytes(), now, json.dumps(meta, ensure_ascii=False), mid),
            )
            self.conn.commit()
            return True
        except Exception:
            self.conn.rollback()
            raise

    # ---- checkpoint watermark -------------------------------------------
    def get_state(self, key: str, default=None):
        row = self.conn.execute("SELECT value FROM state WHERE key=?", (key,)).fetchone()
        return row["value"] if row else default

    def set_state(self, key: str, value):
        self.conn.execute(
            "INSERT INTO state(key, value) VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, str(value)),
        )
        self.conn.commit()

    def count(self) -> int:
        """总行数（含 superseded 的历史行）——用于插件页 total 展示。"""
        return self.conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0]

    def active_count(self) -> int:
        """活跃记忆数（排除 superseded_by 非空的历史行）——用于插件页 active 展示。"""
        return self.conn.execute(
            "SELECT COUNT(*) FROM memories WHERE superseded_by IS NULL"
        ).fetchone()[0]

    def hit_stats(self) -> dict:
        """活跃记忆的 hits 统计：被引用过的条数与累计命中次数。"""
        row = self.conn.execute(
            "SELECT COUNT(*) FILTER (WHERE hits > 0), COALESCE(SUM(hits), 0) "
            "FROM memories WHERE superseded_by IS NULL"
        ).fetchone()
        return {"adopted": row[0], "totalHits": row[1]}

    # ---- 检索侧观测（不进记忆库、不影响 hits、不落 query 原文或会话 id） ----
    def log_search(self, query, top_k, min_score, hits, elapsed_ms):
        """记一次 memory_search 调用。观测失败绝不破坏主检索链路。"""
        try:
            qh = hashlib.sha256((query or "").encode("utf-8")).hexdigest()[:16]
            raw_score = getattr(hits[0], "score", None) if hits else None
            top_score = round(float(raw_score), 4) if raw_score is not None else None
            self.conn.execute(
                "INSERT INTO search_log(ts, query_hash, top_k, min_score, returned, "
                "top_score, elapsed_ms) VALUES (?,?,?,?,?,?,?)",
                (
                    int(time.time()), qh,
                    int(top_k) if top_k is not None else None,
                    float(min_score) if min_score is not None else None,
                    len(hits), top_score,
                    int(elapsed_ms) if elapsed_ms is not None else None,
                ),
            )
            self.conn.commit()
        except Exception:
            pass

    def log_memory_used(self, ids):
        """在调用方同一写事务内，把回执近似关联（非精确会话绑定）到最近一条未标记的检索。

        CLI 每次是独立进程，没有会话 id（也不允许落盘），故只在 30 分钟窗口内
        关联最近一次未标记检索；窗口外不关联，避免误归属。
        """
        now = int(time.time())
        row = self.conn.execute(
            "SELECT id FROM search_log WHERE used_at IS NULL AND ts >= ? "
            "ORDER BY id DESC LIMIT 1",
            (now - 1800,),
        ).fetchone()
        if row:
            self.conn.execute(
                "UPDATE search_log SET used_count=?, used_at=? WHERE id=?",
                (len(ids), now, row["id"]),
            )

    def search_stats(self) -> dict:
        """检索机制运行情况汇总：调用频率、命中率、引用率、查询去重数。"""
        now = int(time.time())
        row = self.conn.execute(
            "SELECT COUNT(*) AS total, "
            "COUNT(*) FILTER (WHERE ts >= ?) AS d1, "
            "COUNT(*) FILTER (WHERE ts >= ?) AS d7, "
            "COUNT(*) FILTER (WHERE returned > 0) AS hits, "
            "COUNT(*) FILTER (WHERE used_count > 0) AS used, "
            "COALESCE(ROUND(AVG(returned), 2), 0) AS avg_ret, "
            "COALESCE(ROUND(AVG(top_score), 4), 0) AS avg_top, "
            "COUNT(DISTINCT query_hash) AS uniq "
            "FROM search_log",
            (now - 86400, now - 7 * 86400),
        ).fetchone()
        total = row["total"]
        recent = [
            {
                "ts": r["ts"], "returned": r["returned"],
                "topScore": r["top_score"], "elapsedMs": r["elapsed_ms"],
                "usedCount": r["used_count"],
            }
            for r in self.conn.execute(
                "SELECT ts, returned, top_score, elapsed_ms, used_count "
                "FROM search_log ORDER BY id DESC LIMIT 10"
            )
        ]
        return {
            "totalCalls": total,
            "last24hCalls": row["d1"],
            "last7dCalls": row["d7"],
            "hitRate": round(row["hits"] / total, 4) if total else 0.0,
            "usedRate": round(row["used"] / total, 4) if total else 0.0,
            "avgReturned": row["avg_ret"],
            "avgTopScore": row["avg_top"],
            "uniqueQueries": row["uniq"],
            "recentCalls": recent,
        }

    def num_snapshots(self) -> int:
        return self.conn.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0]
