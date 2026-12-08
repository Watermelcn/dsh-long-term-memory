"""阶段 1 PoC：本地长期记忆库。

组成：SQLite 存储 + bge-m3 embedding（onnx / ollama 可切换）+ numpy 暴力检索
      + 写入时去重分档（>0.95 / 0.85~0.95 模糊地带 / <0.85）。

设计依据：DSH-长期记忆-Mem0自研方案设计.md 第 3/4/5 节。
PoC 不接 DSH，纯 Python 可独立运行与验收。
"""
import json
import os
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

# 阶段18 证据分级：首次写入 weak/hits=0，累计 3 次"被采纳"才转 strong（永久）。
EVIDENCE_TTL_SECONDS = 14 * 24 * 3600   # weak 记忆 14 天无活跃即淘汰（写快照可回滚）
STRONG_HITS = 3                          # 召回并采纳（memory_used）或再次提及时 +1
MAX_ACTIVE_MEMORIES = 1000               # 上限：先淘汰 weak，strong 超限只告警不删

Judge = Callable[[str, str], str]  # 返回 "same" / "different" / "contradiction"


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
    """备选后端：用户已卸载 Ollama，保留接口证明 provider 可切换。"""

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
    ):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.backend = backend or ONNXBackend()
        self.judge = judge
        # 阶段30：judge 返回 "merge" 时调用，把同一事实的详略两版融合成一条。
        # 默认 None（不融合），只有 cli.py 注入 llm_merge 才启用。
        self.merger = merger
        self.similar_threshold = similar_threshold
        self.fuzzy_low = fuzzy_low
        self.snapshot_count = snapshot_count
        self.conn = sqlite3.connect(str(self.db_path))
        self.conn.row_factory = sqlite3.Row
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
              source_session TEXT,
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
            """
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

        阶段18 约定：所有存量活跃记忆一律重算为 weak/hits=0/14 天有效期，
        不因历史来源豁免（用户 m04502 明确"老数据按新规则重算"）。
        """
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(memories)")}
        added = []
        for name, ddl in (
            ("evidence", "ALTER TABLE memories ADD COLUMN evidence TEXT NOT NULL DEFAULT 'weak'"),
            ("hits", "ALTER TABLE memories ADD COLUMN hits INTEGER NOT NULL DEFAULT 0"),
            ("expires_at", "ALTER TABLE memories ADD COLUMN expires_at INTEGER"),
            ("source_session", "ALTER TABLE memories ADD COLUMN source_session TEXT"),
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
        self.conn.commit()
        if added:
            log = sys.stderr  # 迁移日志走 stderr，不污染 CLI 的 stdout JSON
            print(f"[memory_store] 证据分级迁移：新增列 {','.join(added)}；存量重算 weak/hits=0/14d", file=log)

    def close(self):
        self.conn.close()

    # ---- 内部工具 --------------------------------------------------------
    @staticmethod
    def _new_id() -> str:
        return uuid.uuid4().hex[:12]

    def _snapshot(self, reason: str, rows):
        """变更前写快照（保留最近 N 份），供误合并/误删回滚。"""
        payload = json.dumps(
            [dict(r) for r in rows], ensure_ascii=False, default=str
        )
        self.conn.execute(
            "INSERT INTO snapshots(id, created_at, reason, payload) VALUES (?,?,?,?)",
            (self._new_id(), int(time.time()), reason, payload),
        )

    def _nearest(
        self, query_vec: np.ndarray, user_id, agent_id, run_id, top_k: int = 3
    ):
        """同 scope 内的 top-k（全局记忆 scope=NULL 对所有人可见）。"""
        rows = self.conn.execute(
            """SELECT id, content, embedding FROM memories
               WHERE superseded_by IS NULL
                 AND (scope_user_id  IS NULL OR scope_user_id  = ?)
                 AND (scope_agent_id IS NULL OR scope_agent_id = ?)
                 AND (scope_run_id   IS NULL OR scope_run_id   = ?)""",
            (user_id, agent_id, run_id),
        ).fetchall()
        if not rows:
            return []
        ids = [r["id"] for r in rows]
        contents = [r["content"] for r in rows]
        matrix = np.vstack(
            [np.frombuffer(r["embedding"], dtype=np.float32) for r in rows]
        )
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
    ) -> AddResult:
        content = content.strip()
        if not content:
            raise ValueError("content 不能为空")
        vec = self.backend.embed([content])[0]
        new_id = self._new_id()
        now = int(time.time())

        for old_id, old_content, sim in self._nearest(
            vec, user_id, agent_id, run_id, top_k=3
        ):
            if sim > self.similar_threshold:
                # 高相似 = 再次提及：hits+1、刷新 TTL（阶段18）；strong 不再计数。
                self.touch(old_id, now=now)
                return AddResult("duplicate", old_id, sim, "高相似，计一次再提及")

            if sim >= self.fuzzy_low:
                verdict = self.judge(content, old_content)
                if verdict == "same":
                    # LLM 判同义改写 = 再次提及，同样计一次证据
                    self.touch(old_id, now=now)
                    return AddResult("duplicate", old_id, sim, "LLM 判定同义改写，计一次再提及")
                if verdict == "merge" and self.merger:
                    # 阶段30：同一事实的详略两版 → 融合成一条（信息不丢），
                    # 旧条 superseded_by 新条，新条内容为融合文本并重新算 embedding。
                    merged = str(self.merger(content, old_content) or "").strip()
                    if merged and merged not in (content, old_content):
                        old_row = self.conn.execute(
                            "SELECT * FROM memories WHERE id=?", (old_id,)
                        ).fetchone()
                        if old_row:
                            self._snapshot("merge", [old_row])
                        vec = self.backend.embed([merged])[0]
                        self.conn.execute(
                            "UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?",
                            (new_id, now, old_id),
                        )
                        self.conn.execute(
                            "UPDATE memories SET superseded_by=? WHERE id=?",
                            (new_id, new_id),
                        )
                        self._insert(
                            new_id, merged, vec, kind, user_id, agent_id, run_id, now, metadata
                        )
                        self.conn.commit()
                        return AddResult(
                            "merged", new_id, sim, f"融合旧条 {old_id} 的详略两版为一"
                        )
                    # 融合失败保守当 different，继续检查其它候选
                if verdict == "contradiction":
                    # 矛盾：保留较新，标记旧条被取代；变更前写快照
                    old_row = self.conn.execute(
                        "SELECT * FROM memories WHERE id=?", (old_id,)
                    ).fetchone()
                    self._snapshot("contradiction", [old_row])
                    self.conn.execute(
                        "UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?",
                        (new_id, now, old_id),
                    )
                    self.conn.execute(
                        "UPDATE memories SET superseded_by=? WHERE id=?",
                        (new_id, new_id),
                    )
                    self._insert(
                        new_id, content, vec, kind, user_id, agent_id, run_id, now, metadata
                    )
                    self.conn.commit()
                    return AddResult(
                        "contradiction",
                        new_id,
                        sim,
                        f"矛盾：旧条 {old_id} 已标记 superseded_by",
                    )
                # "different"：继续检查其他候选

        self._insert(new_id, content, vec, kind, user_id, agent_id, run_id, now, metadata,
                     strong=strong)
        self.conn.commit()
        return AddResult("added", new_id, 0.0)

    def _insert(self, nid, content, vec, kind, uid, aid, rid, now, metadata, strong=False):
        meta = dict(metadata or {})
        # metadata 内嵌可读时间戳镜像，便于导出/审计时不查列也能看到时间
        meta.setdefault("timestamp", now)
        meta.setdefault("updated_at", now)
        # 阶段18：session 来源单独存列（TTL/审计用），hits 首次=0，14 天有效期。
        # 阶段37：显式「记住 X」由调用方 strong=True 直接落为永久记忆（带理由留痕），
        # 不经过 hits 累计，与用户意图绑定而非抽取推断。
        session = meta.get("session")
        if strong:
            meta.setdefault("evidence_reason", "explicit-user-instruction")
        self.conn.execute(
            """INSERT INTO memories(
                 id, content, embedding, kind, scope_user_id, scope_agent_id,
                 scope_run_id, created_at, updated_at, metadata,
                 evidence, hits, expires_at, source_session)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                nid,
                content,
                vec.astype(np.float32).tobytes(),
                kind,
                uid,
                aid,
                rid,
                now,
                now,
                json.dumps(meta, ensure_ascii=False),
                "strong" if strong else "weak", 0,
                None if strong else now + EVIDENCE_TTL_SECONDS, session,
            ),
        )

    def touch(self, mid: str, now: int = None):
        """阶段18：一次"被采纳"的证据计数。hits+1、刷新 TTL；满 3 次转 strong（永久）。

        只有两种调用来源：（a）memory_used 回执（agent 明确采纳）；
        （b）add 命中相同内容（再次提及）。单纯 search 不调用本方法。
        返回 None 表示该条已是 strong（幂等）或不存在。
        """
        if now is None:
            now = int(time.time())
        row = self.conn.execute(
            "SELECT evidence, hits FROM memories WHERE id=?", (mid,)
        ).fetchone()
        if not row or row["evidence"] == "strong":
            return None
        hits = row["hits"] + 1
        if hits >= STRONG_HITS:
            self.conn.execute(
                "UPDATE memories SET hits=?, evidence='strong', expires_at=NULL, "
                "last_used_at=?, updated_at=? WHERE id=?",
                (hits, now, now, mid),
            )
        else:
            self.conn.execute(
                "UPDATE memories SET hits=?, expires_at=?, last_used_at=?, updated_at=? WHERE id=?",
                (hits, now + EVIDENCE_TTL_SECONDS, now, now, mid),
            )
        self.conn.commit()
        return {"id": mid, "hits": hits, "evidence": "strong" if hits >= STRONG_HITS else "weak",
                "expires_at": None if hits >= STRONG_HITS else now + EVIDENCE_TTL_SECONDS}

    def sweep(self, now: int = None) -> dict:
        """阶段18：淘汰 14 天无活跃（未达 3 次采纳）的 weak；写快照可回滚。

        先淘汰过期 weak，再在总数超上限时继续淘汰最旧的 weak；
        strong 永不被 TTL 淘汰；若 strong 也已超上限，只告警不删（返回 warnings）。
        """
        if now is None:
            now = int(time.time())
        expired = self.conn.execute(
    "SELECT id, content FROM memories WHERE evidence='weak' AND expires_at IS NOT NULL "
    "AND expires_at<=? AND superseded_by IS NULL",
            (now,),
        ).fetchall()
        removed = []
        for r in expired:
            full = self.conn.execute("SELECT * FROM memories WHERE id=?", (r["id"],)).fetchone()
            self._snapshot("ttl-expired", [full])
            self.conn.execute("DELETE FROM memories WHERE id=?", (r["id"],))
            removed.append(r["id"])

        total = self.conn.execute("SELECT COUNT(*) FROM memories WHERE superseded_by IS NULL").fetchone()[0]
        warnings = []
        if total > MAX_ACTIVE_MEMORIES:
            # 继续按 hits 少、expires_at 早的顺序淘汰 weak，直到降到上限
            excess = total - MAX_ACTIVE_MEMORIES
            extra = self.conn.execute(
    "SELECT id FROM memories WHERE evidence='weak' AND superseded_by IS NULL "
    "ORDER BY hits ASC, expires_at ASC LIMIT ?",
                (excess,),
            ).fetchall()
            for r in extra:
                full = self.conn.execute("SELECT * FROM memories WHERE id=?", (r["id"],)).fetchone()
                self._snapshot("capacity-evict", [full])
                self.conn.execute("DELETE FROM memories WHERE id=?", (r["id"],))
                removed.append(r["id"])
            total -= len(extra)
            if total > MAX_ACTIVE_MEMORIES:
                warnings.append(f"活跃记忆 {total} 条仍超上限 {MAX_ACTIVE_MEMORIES}，其中 strong 过多（只告警不删）")
        self.conn.commit()
        return {"removed": removed, "removed_count": len(removed), "remaining": total, "warnings": warnings}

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
        q = self.backend.embed([query])[0]
        rows = self.conn.execute(
            """SELECT id, content, embedding, kind, created_at, updated_at
               FROM memories
               WHERE superseded_by IS NULL
                 AND (scope_user_id  IS NULL OR scope_user_id  = ?)
                 AND (scope_agent_id IS NULL OR scope_agent_id = ?)
                 AND (scope_run_id   IS NULL OR scope_run_id   = ?)""",
            (user_id, agent_id, run_id),
        ).fetchall()
        if not rows:
            return []
        matrix = np.vstack(
            [np.frombuffer(r["embedding"], dtype=np.float32) for r in rows]
        )
        scores = matrix @ q
        now = int(time.time())
        order = np.argsort(-scores)[:top_k]
        hits = []
        for i in order:
            score = float(scores[i])
            if score < min_score:
                continue
            r = rows[i]
            hits.append(
                Hit(
                    r["id"], r["content"], score, r["kind"], r["created_at"], r["updated_at"]
                )
            )
            self.conn.execute(
                "UPDATE memories SET last_accessed=? WHERE id=?", (now, r["id"])
            )
        self.conn.commit()
        return hits

    # ---- 画像 ------------------------------------------------------------
    def get_profile(self, max_chars: int = 1200, user_id="default") -> dict:
        """三段式画像：偏好 / 约定 / 待确认（无身份板块——通用 agent 不必聚焦使用者身份）。

        来源 kind: preference → 偏好；convention → 约定；pending → 待确认。
        project/lesson/decision 等具体事实不进画像，只在 memory_search 命中时返回。
        阶段37：画像只收 strong（累计 3 次采纳或用户明确「记住 X」）。weak
        自动抽取条目不进画像——进了画像会被当已知事实，不再被检索/引用，hits
        冻结后被 TTL 淘汰，形成循环论证。画像内容随用户调用 memory_search
        命中并 memory_used 回执而自然增长；未被采纳的候选留在记忆库里等验证。
        """
        rows = self.conn.execute(
            """SELECT content, kind, created_at, evidence, hits FROM memories
               WHERE superseded_by IS NULL AND kind IN ('preference','convention','pending')
                 AND evidence='strong'
                 AND (scope_user_id IS NULL OR scope_user_id=?)
               ORDER BY hits DESC, updated_at DESC""",
            (user_id,),
        ).fetchall()
        buckets = {"偏好": [], "约定": [], "待确认": []}
        kind_map = {"preference": "偏好", "convention": "约定", "pending": "待确认"}
        for r in rows:
            buckets[kind_map[r["kind"]]].append(r["content"])
        # 按板块字符预算截断，防画像膨胀
        budget = {"偏好": max_chars // 2, "约定": max_chars // 4, "待确认": max_chars // 4}
        out = {}
        for k, items in buckets.items():
            acc, used = [], 0
            for item in items:
                if used + len(item) > budget[k]:
                    break
                acc.append(item)
                used += len(item)
            out[k] = acc
        return out

    # ---- 维护 ------------------------------------------------------------
    def delete(self, mid: str, reason: str = "manual") -> bool:
        row = self.conn.execute("SELECT * FROM memories WHERE id=?", (mid,)).fetchone()
        if not row:
            return False
        self._snapshot(reason, [row])
        self.conn.execute("DELETE FROM memories WHERE id=?", (mid,))
        self.conn.commit()
        return True

    def update(self, mid: str, content: str) -> bool:
        row = self.conn.execute("SELECT * FROM memories WHERE id=?", (mid,)).fetchone()
        if not row:
            return False
        vec = self.backend.embed([content])[0]
        now = int(time.time())
        self._snapshot("update", [row])
        meta = json.loads(row["metadata"] or "{}")
        meta["updated_at"] = now
        self.conn.execute(
            "UPDATE memories SET content=?, embedding=?, updated_at=?, metadata=? WHERE id=?",
            (content, vec.astype(np.float32).tobytes(), now, json.dumps(meta, ensure_ascii=False), mid),
        )
        self.conn.commit()
        return True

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

    def num_snapshots(self) -> int:
        return self.conn.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0]
