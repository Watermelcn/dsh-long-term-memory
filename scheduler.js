/**
 * 积压增量补扫调度器（阶段90 引入，阶段91 起持续空闲每轮重排）：最后一次活动后单次延时触发，而非固定周期轮询 + 时间戳双条件。
 * 消除 setInterval 与空闲门槛的相位错位（180–360s 漂移），且外部依赖全部注入，
 * 可被调度器级行为测试用假时钟 / 假 ctx.on 直接驱动。
 */
const IDLE_RE = /idle|done|complete|finished|end|stopped/i;

/** 只认已知字符串形状；空串或未知形状返回 "unknown"，不刷新空闲计时。 */
export function classifyStatus(status) {
  const s = typeof status === "string"
    ? status
    : status?.kind ?? status?.state ?? status?.phase ?? "";
  if (typeof s !== "string" || !s) return "unknown";
  return IDLE_RE.test(s) ? "idle" : "active";
}

export function createIdleBackfillScheduler({
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  unrefTimer = (t) => { if (typeof t?.unref === "function") t.unref(); },
  getConfig,
  getRunning = () => false,
  probe,
  backfill,
  log = () => {},
  warn = () => {},
  state = {},
  persistSkip = null,
} = {}) {
  const idleSecs = (cfg) => Math.max(30, Number(cfg.checkpointBackfillIdleSeconds) || 180);
  let idleTimer = null;
  let lastActivityAt = now();
  let pendingAfterLock = false;

  const recordSkip = (reason, extra = {}) => {
    state.lastBackfillSkip = {
      at: now(),
      reason,
      idleAgeSec: Math.max(0, Math.floor((now() - lastActivityAt) / 1000)),
      ...extra,
    };
    // 持久化钩子由宿主注入；单测无钩子时不落盘，不污染真实账本。
    try { persistSkip?.(reason, extra); } catch (error) { warn("持久化跳过原因失败：" + String(error?.message ?? error)); }
  };

  const arm = () => {
    const cfg = getConfig();
    if (!cfg?.autoIngest) return;
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = setTimer(() => { idleTimer = null; fire(); }, idleSecs(cfg) * 1000);
    unrefTimer(idleTimer);
  };

  /** 有新活动：刷新空闲起点并重建单次延时计时。 */
  const noteActivity = () => {
    lastActivityAt = now();
    arm();
  };

  const fire = async () => {
    const cfg = getConfig();
    if (!cfg?.autoIngest) { recordSkip("disabled"); return; }
    if (getRunning()) { pendingAfterLock = true; recordSkip("running"); return; }
    try {
      let probeResult;
      try {
        probeResult = probe(cfg);
      } catch (error) {
        const msg = String(error?.message ?? error);
        recordSkip("probe-error", { error: msg });
        warn("积压增量补扫探测失败：" + msg);
        return;
      }
      if (probeResult?.budgetExhausted) {
        recordSkip("budget-exhausted", { budget: probeResult.budget });
        return;
      }
      if (!probeResult?.pending) {
        recordSkip("no-pending", { examined: probeResult?.examined ?? 0 });
        return;
      }
      try {
        const report = await backfill(cfg, probeResult);
        const failures = report?.failures?.length ?? 0;
        state.lastBackfill = {
          at: now(),
          status: report?.error || failures ? "error" : "done",
          pending: probeResult.pending,
          failures,
          skipReason: null,
          report,
        };
        state.lastBackfillSkip = null;
        if (report?.ingested || report?.skipped) {
          log(`积压增量补扫: pending=${probeResult.pending} ingested=${report.ingested} facts=${report.facts} added=${report.added} budget=${report.dailyBudget?.messages}/${report.dailyBudget?.limit} exhausted=${Boolean(report.budgetExhausted)}`);
        }
      } catch (error) {
        const msg = String(error?.message ?? error);
        state.lastBackfill = { at: now(), status: "error", pending: probeResult.pending, failures: 0, error: msg };
        warn("积压增量补扫失败：" + msg);
      }
    } finally {
      // 持续空闲时每 idleSecs 复查下一轮（消耗预算内积压）；有活动由 noteActivity 清除重建，无相位漂移。
      // running 分支在 try 之外已 return，由 onLockReleased() 接管，不在此重复重排。
      arm();
    }
  };

  /** 实时 tick 释放 running 锁后调用：被锁挡下的补扫机会补跑，不丢弃。 */
  const onLockReleased = () => {
    if (!pendingAfterLock) return false;
    pendingAfterLock = false;
    const cfg = getConfig();
    if (cfg?.autoIngest && now() - lastActivityAt >= idleSecs(cfg) * 1000) {
      fire();
    } else {
      arm();
    }
    return true;
  };

  const getState = () => ({
    lastBackfill: state.lastBackfill ?? null,
    lastBackfillSkip: state.lastBackfillSkip ?? null,
    idleAgeSec: Math.max(0, Math.floor((now() - lastActivityAt) / 1000)),
    armed: Boolean(idleTimer),
    pendingAfterLock,
  });

  const dispose = () => {
    if (idleTimer) { clearTimer(idleTimer); idleTimer = null; }
    pendingAfterLock = false;
  };

  return { noteActivity, arm, fire, onLockReleased, getState, dispose };
}
