/**
 * Client half of @watermelcn/dsh-long-term-memory.
 *
 * Registers a `plugins.bundle.config` panel in the plugin's detail page
 * (左侧栏 → 插件 → 跨会话长期记忆). The panel reads state and toggles
 * autoIngest and selects the memory LLM through the Host route
 * `/plugins/long-term-memory/status`.
 * Configuration is saved by the Host via ctx.configEditor (never by writing
 * cordis.patch.yml directly from here).
 *
 * Only node/browser globals + React from the module loader: no host package
 * imports, so it works from the workspace-junction install.
 */
window.__ModuleLoader__.load({
  id: '@watermelcn/dsh-long-term-memory',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'longTermMemoryConfig'
    const ROUTE = '/plugins/long-term-memory/status'
    const LIST_ROUTE = '/plugins/long-term-memory/list'
    const DELETE_ROUTE = '/plugins/long-term-memory/delete'
    const SNAPSHOTS_ROUTE = '/plugins/long-term-memory/snapshots'
    const RESTORE_ROUTE = '/plugins/long-term-memory/restore'

    const DICT = {
      zh: {
        title: '跨会话长期记忆',
        subtitle: '本地 bge-m3 (ONNX) + SQLite，按需检索，用完回执。',
        autoIngest: '自动回填',
        autoHint: '开启后自动从会话日志沉淀长期事实（会调用 LLM，产生费用）；关闭后仅手动写入。',
        on: '已开启',
        off: '已关闭',
        saving: '保存中…',
        saved: '已保存，插件正在重载',
        saveFailed: '保存失败',
        retry: '重试',
        memoryCount: '活跃记忆 / 总条数',
        hitsAdopted: '已引用记忆 / 活跃',
        hitsTotal: '累计命中次数',
        loading: '正在读取状态…',
        loadFailed: '读取状态失败',
        permanent: '永久记忆 / 上限',
        permanentLimit: '永久记忆上限',
        permanentLimitHint: '达到上限后不再新增永久记忆。',
        llmModel: '插件 LLM 模型',
        llmModelHint: '只列宿主订阅通道的可用模型；切换会改变记忆抽取/判定所用模型与计费倍率，需自行确认。',
        llmModelEmpty: '宿主模型目录暂不可用，请稍后重试',
        rulesTitle: '使用规则（AGENTS.md）',
        rulesHint: '写入检索规则，让 agent 按需调用记忆。',
        rulesInstalled: '已安装',
        rulesOutdated: '需更新',
        rulesMissing: '未安装',
        rulesInstall: '安装 / 更新规则',
        rulesSaving: '安装中…',
        rulesSaved: '规则已写入 AGENTS.md',
        permanentWarning: '永久记忆提醒',
        manageTitle: '记忆管理后台',
        manageHint: '列出活跃记忆；删除前需二次确认，并可回滚。',
        snapTitle: '快照回滚',
        snapHint: '恢复会用快照内容覆盖当前记忆，请谨慎操作。',
        snapLoad: '加载快照',
        snapLoading: '加载中…',
        snapEmpty: '暂无快照',
        snapRestore: '恢复',
        snapItem: '{reason} · {n} 条 · {time}',
        snapConfirmTitle: '确认从这份快照恢复？',
        snapConfirmHint: '此操作会用快照内容覆盖当前记忆，请确认。',
        snapConfirm: '确认恢复',
        snapCancel: '取消',
        snapRestoring: '恢复中…',
        snapDone: '已恢复',
        snapFailed: '恢复失败',
        manageLoad: '加载列表',
        manageLoading: '加载中…',
        manageEmpty: '暂无活跃记忆',
        manageFilterAll: '全部活跃',
        manageFilterPermanent: '仅永久记忆',
        managePrev: '上一页',
        manageNext: '下一页',
        managePage: '第 {p} 页 / 共 {n} 页',
        deleteBtn: '删除',
        deleteConfirmTitle: '确认删除这条记忆？',
        deleteConfirmHint: '删除会留快照可回滚，界面上一键不可撤销。',
        deleteConfirm: '确认删除',
        deleteCancel: '取消',
        deleteDeleting: '删除中…',
        deleteDone: '已删除',
        deleteFailed: '删除失败',
        confirmRequired: '请确认后再删除',
        permanentBadge: '永久',
        hitsBadge: 'hits',
      },
      en: {
        title: 'Cross-session long-term memory',
        subtitle: 'Local bge-m3 (ONNX) + SQLite; search on demand, acknowledge when used.',
        autoIngest: 'Auto backfill',
        autoHint: 'Automatically distills long-term facts from session logs (calls an LLM; incurs cost). Off = manual writes only.',
        on: 'On',
        off: 'Off',
        saving: 'Saving…',
        saved: 'Saved, plugin is reloading',
        saveFailed: 'Save failed',
        retry: 'Retry',
        memoryCount: 'Active / Total memories',
        hitsAdopted: 'Adopted / Active memories',
        hitsTotal: 'Total hits',
        loading: 'Loading state…',
        loadFailed: 'Failed to load state',
        permanent: 'Permanent / limit',
        permanentLimit: 'Permanent memory limit',
        permanentLimitHint: 'No new permanent memories are added once the limit is reached.',
        llmModel: 'Memory LLM model',
        llmModelHint: 'Lists models from the host subscription channel only; switching changes the model used for extraction and its credit multiplier.',
        llmModelEmpty: 'Host model catalog unavailable; retry later',
        rulesTitle: 'Usage rules (AGENTS.md)',
        rulesHint: 'Writes retrieval rules so the agent searches memory on demand.',
        rulesInstalled: 'Installed',
        rulesOutdated: 'Needs update',
        rulesMissing: 'Not installed',
        rulesInstall: 'Install / update rules',
        rulesSaving: 'Installing…',
        rulesSaved: 'Rules written to AGENTS.md',
        permanentWarning: 'Permanent memory warning',
        diagTitle: 'Ingest diagnostics',
        diagIdle: 'No recent run (stale)',
        diagStatus: 'Status',
        diagAttempts: 'Ingest attempts',
        diagLastError: 'Last error code',
        diagLastIngest: 'Last ingest',
        diagBackfill: 'Backfill',
        diagFailedKeys: 'Failed sessions',
        manageTitle: 'Memory manager',
        manageHint: 'Active memories; deletion asks for confirmation and can be rolled back.',
        snapTitle: 'Snapshot rollback',
        snapHint: 'Restoring overwrites current memories with the snapshot. Use with care.',
        snapLoad: 'Load snapshots',
        snapLoading: 'Loading…',
        snapEmpty: 'No snapshots',
        snapRestore: 'Restore',
        snapItem: '{reason} · {n} item(s) · {time}',
        snapConfirmTitle: 'Restore from this snapshot?',
        snapConfirmHint: 'This overwrites current memories with the snapshot. Please confirm.',
        snapConfirm: 'Confirm restore',
        snapCancel: 'Cancel',
        snapRestoring: 'Restoring…',
        snapDone: 'Restored',
        snapFailed: 'Restore failed',
        manageLoad: 'Load list',
        manageLoading: 'Loading…',
        manageEmpty: 'No active memories',
        manageFilterAll: 'All active',
        manageFilterPermanent: 'Permanent only',
        managePrev: 'Prev',
        manageNext: 'Next',
        managePage: 'Page {p} / {n}',
        deleteBtn: 'Delete',
        deleteConfirmTitle: 'Delete this memory?',
        deleteConfirmHint: 'A rollback snapshot is kept; deletion cannot be undone with one click.',
        deleteConfirm: 'Confirm delete',
        deleteCancel: 'Cancel',
        deleteDeleting: 'Deleting…',
        deleteDone: 'Deleted',
        deleteFailed: 'Delete failed',
        confirmRequired: 'Please confirm before deleting',
        permanentBadge: 'Permanent',
        hitsBadge: 'hits',
      },
    }

    // 宿主详情页实际使用的 alias 变量是 label-* / state-* / border-l4；
    // 早先用的 text-* / border-base / accent 在宿主里根本不存在，会全部回退成
    // inherit，导致说明文字颜色和字号与详情页其余文字不一致。这里集中映射。
    const ALIAS = {
      'text-primary': 'label-primary',
      'text-secondary': 'label-secondary',
      'text-tertiary': 'label-tertiary',
      'text-danger': 'state-error-primary',
      'text-success': 'state-success-primary',
      'border-base': 'border-l4',
      'accent': 'state-business-primary',
    }
    const token = (name, fallback) => 'var(--dsw-alias-' + (ALIAS[name] || name) + ', ' + fallback + ')'
    // 详情页说明性文字统一用 12px / 18px（宿主 guideHint / templateHint 同款）
    const HINT = { fontSize: '12px', lineHeight: '18px' }
    // 后端 status.lastIngestAt 是 Unix 秒（Python int(st_mtime)），JS Date 需要毫秒。
    // 兼容：10 位秒乘 1000；13 位毫秒直接用。秒/毫秒错位会显示成 1970。
    const clock = (sec) => {
      if (!sec) return '--'
      const ms = sec < 1e12 ? sec * 1000 : sec
      const d = new Date(ms)
      if (isNaN(d.getTime())) return '--'
      const p = (n) => (n < 10 ? '0' : '') + String(n)
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    }

    function Stat(props) {
      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '92px' },
      },
      h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, props.label),
      h('div', { style: { fontSize: '15px', fontWeight: '600', color: token('text-primary', 'inherit') } }, props.value))
    }

    // 统一 JSON 响应校验，避免把 HTML 错误页当 JSON 解析导致误导性提示。
    const requestJson = async (url, options) => {
      const r = await fetch(url, options)
      const ct = r.headers?.get?.("content-type") || ""
      if (!r.ok || !ct.includes("application/json")) {
        throw new Error("请求失败 (HTTP " + r.status + ")")
      }
      return r.json()
    }

    function ConfigPanel(props) {
      const t = props.t
      const [state, setState] = React.useState({ phase: 'loading' })

      const load = React.useCallback(() => {
        setState((s) => ({ phase: s.payload ? 'ready' : 'loading', payload: s.payload }))
        requestJson(ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then((payload) => setState({ phase: 'ready', payload }))
          .catch((error) => setState({ phase: 'ready', payload: { ok: false, error: String(error) } }))
      }, [])

      React.useEffect(() => { load() }, [load])

      // 请求序号 + 可取消刷新定时器用 ref 跨渲染共享：并发点击时旧响应不得覆盖新状态，
      // 组件卸载时清理定时器，避免对已卸载实例 setState。
      const seqRef = React.useRef(0)
      const timerRef = React.useRef(null)
      const scheduleRefresh = (delay) => {
        if (timerRef.current) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(() => { timerRef.current = null; load() }, delay)
      }
      React.useEffect(() => () => {
        if (timerRef.current) clearTimeout(timerRef.current)
      }, [])

      const toggle = () => {
        const cur = state.payload && state.payload.autoIngest
        const seq = ++seqRef.current
        setState((s) => ({ ...s, saving: true }))
        requestJson(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ autoIngest: !cur }),
        })
          .then((payload) => {
            if (seq !== seqRef.current) return
            if (payload.ok) {
              // 普通字段编辑会触发插件重载，稍后重新读取真实状态
              setState((s) => ({ ...s, phase: 'ready',
                payload: { ...(s.payload || {}), autoIngest: payload.autoIngest }, saved: true, saving: false }))
              scheduleRefresh(1500)
            } else {
              setState((s) => ({ ...s, phase: 'ready', payload: s.payload,
                saveError: payload.error || t('saveFailed'), saving: false }))
            }
          })
          .catch((error) => {
            if (seq !== seqRef.current) return
            setState((s) => ({ ...s, phase: 'ready', payload: s.payload, saveError: String(error), saving: false }))
          })
      }

      const LIMIT_OPTIONS = [50, 100, 200]
      const setLimit = (value) => {
        if (!LIMIT_OPTIONS.includes(value)) return
        const cur = state.payload && Number(state.payload.permanentLimit)
        if (cur === value) return
        const seq = ++seqRef.current
        setState((s) => ({ ...s, limitSaving: true, limitSaved: false, limitError: null }))
        requestJson(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ permanentLimit: value }),
        })
          .then((payload) => {
            if (seq !== seqRef.current) return
            if (payload.ok) {
              setState((s) => ({ ...s, phase: 'ready',
                payload: { ...(s.payload || {}), permanentLimit: payload.permanentLimit }, limitSaved: true, limitSaving: false }))
              scheduleRefresh(1500)
            } else {
              setState((s) => ({ ...s, phase: 'ready', payload: s.payload,
                limitError: payload.error || t('saveFailed'), limitSaving: false }))
            }
          })
          .catch((error) => {
            if (seq !== seqRef.current) return
            setState((s) => ({ ...s, phase: 'ready', payload: s.payload,
              limitError: String(error), limitSaving: false }))
          })
      }

      // 用户自选插件 LLM：只提交一个 id，由后端按宿主模型目录校验后写 profile。
      const setLlmModel = (value) => {
        const options = Array.isArray(state.payload?.llmModels) ? state.payload.llmModels : []
        if (!options.some((o) => o && o.id === value)) return
        if (value === state.payload?.llmModel) return
        const seq = ++seqRef.current
        setState((s) => ({ ...s, llmModelSaving: true, llmModelSaved: false, llmModelError: null }))
        requestJson(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ llmModel: value }),
        })
          .then((result) => {
            if (seq !== seqRef.current) return
            if (result.ok) {
              setState((s) => ({ ...s, llmModelSaving: false, llmModelSaved: true,
                payload: { ...(s.payload || {}), llmModel: result.llmModel } }))
              scheduleRefresh(1500)
            } else {
              setState((s) => ({ ...s, llmModelSaving: false,
                llmModelError: result.error || t('saveFailed') }))
            }
          })
          .catch((error) => {
            if (seq !== seqRef.current) return
            setState((s) => ({ ...s, llmModelSaving: false, llmModelError: String(error) }))
          })
      }

      const installRules = () => {
        const seq = ++seqRef.current
        setState((s) => ({ ...s, rulesSaving: true }))
        requestJson(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ action: 'install_rules' }),
        })
          .then((payload) => {
            if (seq !== seqRef.current) return
            if (payload.ok) {
              setState((s) => ({ ...s, rulesSaving: false, rulesSaved: true,
                payload: { ...s.payload, rulesInstalled: true, rulesCurrent: true } }))
              scheduleRefresh(800)
            } else {
              setState((s) => ({ ...s, rulesSaving: false, saveError: payload.error || t('saveFailed') }))
            }
          })
          .catch((error) => {
            if (seq !== seqRef.current) return
            setState((s) => ({ ...s, rulesSaving: false, saveError: String(error) }))
          })
      }

      // 记忆管理后台——分页列表 + 二次确认删除。
      const PAGE_SIZE = 20
      const loadList = React.useCallback((filter, offset) => {
        const f = filter || state.manageFilter || 'all'
        const o = offset == null ? (state.manageOffset || 0) : offset
        setState((s) => ({ ...s, manageLoading: true, manageFilter: f, manageOffset: o }))
        const q = '?filter=' + (f === 'permanent' ? 'permanent' : 'all') +
          '&limit=' + PAGE_SIZE + '&offset=' + o
        requestJson(LIST_ROUTE + q, { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then((data) => setState((s) => ({ ...s, manageLoading: false, manageData: data })))
          .catch((error) => setState((s) => ({ ...s, manageLoading: false, manageData: { ok: false, error: String(error) } })))
      }, [state.manageFilter, state.manageOffset])

      const askDelete = (item) => setState((s) => ({ ...s, confirmTarget: item, deleteDone: false }))
      const cancelDelete = () => setState((s) => ({ ...s, confirmTarget: null, deleting: false }))

      // 只有带 confirm:true 才会被后端接受；这里前端再做一层显式二次确认。
      const doDelete = () => {
        const target = state.confirmTarget
        if (!target) return
        setState((s) => ({ ...s, deleting: true }))
        requestJson(DELETE_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ id: target.id, confirm: true }),
        })
          .then((result) => {
            if (result.ok) {
              setState((s) => ({ ...s, deleting: false, confirmTarget: null, deleteDone: true }))
              loadList(state.manageFilter, state.manageOffset)
              setTimeout(() => setState((s) => ({ ...s, deleteDone: false })), 2000)
              load() // 刷新统计（活跃数/永久数/提醒）
            } else {
              setState((s) => ({ ...s, deleting: false, deleteError: result.error || t('deleteFailed') }))
            }
          })
          .catch((error) => setState((s) => ({ ...s, deleting: false, deleteError: String(error) })))
      }

      // 快照回滚——列出快照 + 二次确认恢复。
      const loadSnapshots = React.useCallback(() => {
        setState((s) => ({ ...s, snapLoading: true }))
        requestJson(SNAPSHOTS_ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then((data) => setState((s) => ({ ...s, snapLoading: false, snapData: data })))
          .catch((error) => setState((s) => ({ ...s, snapLoading: false, snapData: { ok: false, error: String(error) } })))
      }, [])

      const askRestore = (snap) => setState((s) => ({ ...s, restoreTarget: snap, restoreDone: false, restoreError: null }))
      const cancelRestore = () => setState((s) => ({ ...s, restoreTarget: null, restoring: false }))

      // 只带 snapshot_id + confirm:true（写路径最小化），后端有独立校验。
      const doRestore = () => {
        const target = state.restoreTarget
        if (!target) return
        setState((s) => ({ ...s, restoring: true }))
        requestJson(RESTORE_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ snapshot_id: target.id, confirm: true }),
        })
          .then((result) => {
            if (result.ok) {
              setState((s) => ({ ...s, restoring: false, restoreTarget: null, restoreDone: true }))
              loadList(state.manageFilter, state.manageOffset)
              loadSnapshots()
              load()
              setTimeout(() => setState((s) => ({ ...s, restoreDone: false })), 2000)
            } else {
              setState((s) => ({ ...s, restoring: false, restoreError: result.error || t('snapFailed') }))
            }
          })
          .catch((error) => setState((s) => ({ ...s, restoring: false, restoreError: String(error) })))
      }

      const payload = state.payload
      if (state.phase === 'loading' || !payload) {
        return h('div', { style: { ...HINT, color: token('text-secondary', 'inherit') } }, t('loading'))
      }
      if (!payload.ok) {
        return h('div', null,
          h('div', { style: { ...HINT, color: token('text-danger', '#CE5A5A'), marginBottom: '8px' } }, t('loadFailed') + ': ' + String(payload.error || '')),
          h('button', { type: 'button', onClick: load, style: btnStyle() }, t('retry')))
      }

      const on = Boolean(payload.autoIngest)
      const modelOptions = Array.isArray(payload.llmModels) ? payload.llmModels : []
      return h('div', {
        style: {
          boxSizing: 'border-box', width: '100%', padding: '4px 0', fontSize: '13px',
          color: token('text-primary', 'inherit'), display: 'flex', flexDirection: 'column', gap: '16px',
        },
      }, [
      // 标题+副标题
      h('div', null,
        h('div', { style: { fontSize: '15px', fontWeight: '600' } }, t('title')),
        h('div', { style: { ...HINT, marginTop: '4px', color: token('text-tertiary', 'inherit') } }, t('subtitle'))),

      // 自动回填开关
      h('div', {
        style: {
          border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.22)'),
          borderRadius: '10px', padding: '12px 14px',
          background: token('bg-elevated', 'transparent'),
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '14px',
        },
      },
      h('div', { style: { flex: '1 1 auto' } },
        h('div', { style: { fontWeight: '600', marginBottom: '4px' } }, t('autoIngest')),
        h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('autoHint')),
        state.saveError ? h('div', { style: { ...HINT, color: token('text-danger', '#CE5A5A'), marginTop: '4px' } }, state.saveError) : null,
        state.saved ? h('div', { style: { ...HINT, color: token('text-success', '#3FA46A'), marginTop: '4px' } }, t('saved')) : null),
      h('button', {
        type: 'button', onClick: toggle, disabled: Boolean(state.saving),
        style: {
          flex: '0 0 auto', minWidth: '88px', font: 'inherit', cursor: state.saving ? 'default' : 'pointer',
          padding: '6px 14px', borderRadius: '999px',
          border: '1px solid ' + (on ? token('accent', '#4C7DF0') : token('border-base', 'rgba(127,127,127,0.3)')),
          background: on ? token('accent', '#4C7DF0') : 'transparent',
          color: on ? '#fff' : token('text-primary', 'inherit'),
        },
      }, state.saving ? t('saving') : (on ? t('on') : t('off')))),

      // 用户自选插件 LLM（与宿主会话 LLM 选择器同源的目录）
      h('div', {
        style: {
          border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.22)'),
          borderRadius: '10px', padding: '12px 14px',
          background: token('bg-elevated', 'transparent'),
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '14px',
        },
      },
      h('div', { style: { flex: '1 1 auto' } },
        h('div', { style: { fontWeight: '600', marginBottom: '4px' } }, t('llmModel')),
        h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('llmModelHint')),
        state.llmModelError ? h('div', { style: { ...HINT, color: token('text-danger', '#CE5A5A'), marginTop: '4px' } }, state.llmModelError) : null,
        state.llmModelSaved ? h('div', { style: { ...HINT, color: token('text-success', '#3FA46A'), marginTop: '4px' } }, t('saved')) : null),
      h('select', {
        value: String(payload.llmModel ?? ''),
        disabled: Boolean(state.llmModelSaving) || modelOptions.length === 0,
        onChange: (e) => setLlmModel(e.target.value),
        style: {
          flex: '0 0 auto', maxWidth: '260px', font: 'inherit',
          cursor: state.llmModelSaving ? 'default' : 'pointer',
          padding: '6px 10px', borderRadius: '8px',
          border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.3)'),
          background: token('bg-elevated', 'transparent'),
          color: token('text-primary', 'inherit'),
        },
      }, modelOptions.length === 0
        ? [h('option', { key: 'empty', value: String(payload.llmModel ?? '') }, t('llmModelEmpty'))]
        : modelOptions.map((o) => h('option', { key: o.id, value: o.id },
            o.name + ' (' + o.id + ')' + (o.badge ? ' · ' + o.badge : ''))))),

      // 永久记忆上限（50/100/200 三档）
      h('div', {
        style: {
          border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.22)'),
          borderRadius: '10px', padding: '12px 14px',
          background: token('bg-elevated', 'transparent'),
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '14px',
        },
      },
      h('div', { style: { flex: '1 1 auto' } },
        h('div', { style: { fontWeight: '600', marginBottom: '4px' } }, t('permanentLimit')),
        h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('permanentLimitHint')),
        state.limitError ? h('div', { style: { ...HINT, color: token('text-danger', '#CE5A5A'), marginTop: '4px' } }, state.limitError) : null,
        state.limitSaved ? h('div', { style: { ...HINT, color: token('text-success', '#3FA46A'), marginTop: '4px' } }, t('saved')) : null),
      h('div', { style: { flex: '0 0 auto', display: 'flex', gap: '6px' } },
        LIMIT_OPTIONS.map((opt) => {
          const active = Number(payload.permanentLimit ?? 50) === opt
          return h('button', {
            key: String(opt), type: 'button', disabled: Boolean(state.limitSaving),
            'aria-pressed': active ? 'true' : 'false', onClick: () => setLimit(opt),
            style: {
              font: 'inherit', cursor: state.limitSaving ? 'default' : 'pointer',
              padding: '5px 12px', borderRadius: '999px',
              border: '1px solid ' + (active ? token('accent', '#4C7DF0') : token('border-base', 'rgba(127,127,127,0.3)')),
              background: active ? token('accent', '#4C7DF0') : 'transparent',
              color: active ? '#fff' : token('text-primary', 'inherit'),
            },
          }, String(opt))
        }))),

      // 统计
      h('div', { style: { display: 'flex', gap: '24px', flexWrap: 'wrap' } },
        h(Stat, { label: t('memoryCount'), value: `${payload.activeCount ?? 0} / ${payload.count ?? 0}` }),
        h(Stat, { label: t('hitsAdopted'), value: `${payload.hits?.adopted ?? 0} / ${payload.activeCount ?? 0}` }),
        h(Stat, { label: t('hitsTotal'), value: String(payload.hits?.totalHits ?? 0) }),
        h(Stat, { label: t('permanent'), value: `${payload.permanentCount ?? 0} / ${payload.permanentLimit ?? 50}` })),

      // 持久化诊断（阶段99）：早退/解压失败/LLM 失败统一可读，陈旧 lastTick 不显示成功态
      (() => {
        const lastTick = payload.lastTick || null;
        const a = payload.lastAttempt || null;
        const bf = payload.lastBackfill || null;
        const stale = !lastTick?.at || (Date.now() - lastTick.at > 5 * 60 * 1000);
        const status = stale
          ? (a?.reason ? t('diagIdle') + ' (' + String(a.reason) + ')' : t('diagIdle'))
          : String(lastTick.status || 'unknown');
        const errCode = a?.errorCode || lastTick?.error || '—';
        const failedCount = Object.keys(payload.failed || {}).length;
        return h('div', {
          style: {
            ...HINT,
            border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.22)'),
            borderRadius: '8px', padding: '8px 12px',
            display: 'flex', gap: '20px', flexWrap: 'wrap',
            color: stale || a?.status === 'error' ? token('text-danger', '#CE5A5A') : token('text-secondary', 'inherit'),
          },
        },
          h('span', null, t('diagTitle') + ' · ' + status),
          h('span', null, t('diagAttempts') + ': ' + String(a?.attempts ?? 0)),
          h('span', null, t('diagLastError') + ': ' + String(errCode)),
          h('span', null, t('diagLastIngest') + ': ' + clock(payload.lastIngestAt)),
          h('span', null, t('diagBackfill') + ': ' + String(bf?.status ?? '—') + (bf?.failures ? ' (' + bf.failures + ')' : '')),
          h('span', null, t('diagFailedKeys') + ': ' + String(failedCount)),
          a?.at ? h('span', null, clock(a.at)) : null);
      })(),

      // 永久记忆上限提醒
      payload.warning ? h('div', {
        style: { ...HINT, color: token('text-danger', '#CE5A5A'), border: '1px solid ' + token('text-danger', '#CE5A5A'), borderRadius: '8px', padding: '8px 12px' },
      }, t('permanentWarning') + ': ' + String(payload.warning)) : null,

      // 使用规则安装
      h('div', {
        style: {
          border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.22)'),
          borderRadius: '10px', padding: '12px 14px',
          background: token('bg-elevated', 'transparent'),
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '14px',
        },
      },
        h('div', { style: { flex: '1 1 auto' } },
          h('div', { style: { fontWeight: '600', marginBottom: '4px' } },
            t('rulesTitle') + ' · ' + (payload.rulesCurrent ? t('rulesInstalled') : payload.rulesInstalled ? t('rulesOutdated') : t('rulesMissing'))),
          h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('rulesHint')),
          state.rulesSaved ? h('div', { style: { ...HINT, color: token('text-success', '#3FA46A'), marginTop: '4px' } }, t('rulesSaved')) : null),
        h('button', {
          type: 'button', onClick: installRules, disabled: Boolean(state.rulesSaving),
          style: { ...btnStyle(), flex: '0 0 auto' },
        }, state.rulesSaving ? t('rulesSaving') : t('rulesInstall'))),

      // 记忆管理后台（列表 + 二次确认删除）
      h('div', {
        style: {
          border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.22)'),
          borderRadius: '10px', padding: '12px 14px',
          background: token('bg-elevated', 'transparent'),
        },
      },
        h('div', { style: { fontWeight: '600', marginBottom: '4px' } }, t('manageTitle')),
        h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit'), marginBottom: '10px' } }, t('manageHint')),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', onClick: () => loadList(state.manageFilter === 'permanent' ? 'all' : state.manageFilter, 0),
            style: btnStyle(),
          }, t('manageLoad')),
          h('button', {
            type: 'button',
            onClick: () => loadList(state.manageFilter === 'permanent' ? 'all' : 'permanent', 0),
            style: {
              ...btnStyle(),
              border: '1px solid ' + (state.manageFilter === 'permanent' ? token('accent', '#4C7DF0') : token('border-base', 'rgba(127,127,127,0.3)')),
            },
          }, state.manageFilter === 'permanent' ? t('manageFilterAll') : t('manageFilterPermanent')),
          state.deleteDone ? h('span', { style: { ...HINT, color: token('text-success', '#3FA46A') } }, t('deleteDone')) : null,
          state.deleteError ? h('span', { style: { ...HINT, color: token('text-danger', '#CE5A5A') } }, state.deleteError) : null),
        state.manageLoading
          ? h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('manageLoading'))
          : (state.manageData && Array.isArray(state.manageData.items))
            ? h('div', null,
                state.manageData.items.length === 0
                  ? h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('manageEmpty'))
                  : h('ul', {
                      style: {
                        margin: '0 0 8px', padding: '0', listStyle: 'none',
                        display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '320px', overflowY: 'auto',
                      },
                    }, state.manageData.items.map((item) =>
                      h('li', {
                        key: item.id,
                        style: {
                          display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '10px',
                          border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.18)'),
                          borderRadius: '6px', padding: '6px 8px',
                        },
                      },
                        h('div', { style: { flex: '1 1 auto', minWidth: 0, ...HINT, color: token('text-secondary', 'inherit'), wordBreak: 'break-word' } },
                          h('div', null, String(item.content || '')),
                          h('div', { style: { color: token('text-tertiary', 'inherit'), marginTop: '2px' } },
                            (item.permanent ? t('permanentBadge') + ' · ' : '') +
                            t('hitsBadge') + '=' + String(item.hits ?? 0) + ' · ' + String(item.kind || '') +
                            (item.updated_at ? ' · ' + clock(item.updated_at) : ''))),
                        h('button', {
                          type: 'button', onClick: () => askDelete(item),
                          style: { ...btnStyle(), flex: '0 0 auto', color: token('text-danger', '#CE5A5A') },
                        }, t('deleteBtn'))))),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                  h('button', {
                    type: 'button', disabled: (state.manageOffset || 0) <= 0,
                    onClick: () => loadList(state.manageFilter, Math.max(0, (state.manageOffset || 0) - PAGE_SIZE)),
                    style: { ...btnStyle(), opacity: (state.manageOffset || 0) <= 0 ? 0.4 : 1 },
                  }, t('managePrev')),
                  h('span', { style: HINT }, t('managePage').replace('{p}', String(Math.floor((state.manageOffset || 0) / PAGE_SIZE) + 1))
                    .replace('{n}', String(Math.max(1, Math.ceil((state.manageData.total || 0) / PAGE_SIZE))))),
                  h('button', {
                    type: 'button', disabled: (state.manageOffset || 0) + PAGE_SIZE >= (state.manageData.total || 0),
                    onClick: () => loadList(state.manageFilter, (state.manageOffset || 0) + PAGE_SIZE),
                    style: { ...btnStyle(), opacity: (state.manageOffset || 0) + PAGE_SIZE >= (state.manageData.total || 0) ? 0.4 : 1 },
                  }, t('manageNext'))))
            : null),

      // 快照回滚区（高级维护，默认折叠；含加载按钮 + 快照列表 + 恢复入口）。
      h('details', {
        style: {
          marginTop: '12px', border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.18)'),
          borderRadius: '10px', padding: '12px 14px',
          background: token('bg-elevated', 'transparent'),
        },
      },
        h('summary', { style: { cursor: 'pointer', fontWeight: '600' } }, t('snapTitle')),
        h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit'), marginBottom: '10px' } }, t('snapHint')),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap' } },
          h('button', { type: 'button', onClick: loadSnapshots, style: btnStyle() }, t('snapLoad')),
          state.restoreDone ? h('span', { style: { ...HINT, color: token('text-success', '#3FA46A') } }, t('snapDone')) : null,
          state.restoreError ? h('span', { style: { ...HINT, color: token('text-danger', '#CE5A5A') } }, state.restoreError) : null),
        state.snapLoading
          ? h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('snapLoading'))
          : (state.snapData && Array.isArray(state.snapData.snapshots))
            ? (state.snapData.snapshots.length === 0
              ? h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('snapEmpty'))
              : h('ul', {
                  style: {
                    margin: '0', padding: '0', listStyle: 'none',
                    display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '220px', overflowY: 'auto',
                  },
                }, state.snapData.snapshots.map((snap) =>
                  h('li', {
                    key: snap.id,
                    style: {
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
                      border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.18)'),
                      borderRadius: '6px', padding: '6px 8px',
                    },
                  },
                    h('div', { style: { flex: '1 1 auto', minWidth: 0, ...HINT, color: token('text-secondary', 'inherit'), wordBreak: 'break-word' } },
                      t('snapItem').replace('{reason}', String(snap.reason || ''))
                        .replace('{n}', String(snap.count ?? 0))
                        .replace('{time}', clock(snap.created_at))),
                    h('button', {
                      type: 'button', onClick: () => askRestore(snap),
                      style: { ...btnStyle(), flex: '0 0 auto' },
                    }, t('snapRestore'))))))
            : null),

      // 二次确认弹窗：显示完整内容，点「确认删除」才真正调用删除路由。
      state.confirmTarget ? h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: 9999,
          background: 'rgba(0,0,0,0.45)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px',
        },
        onClick: cancelDelete,
      },
        h('div', {
          style: {
            maxWidth: '520px', width: '100%', borderRadius: '12px', padding: '18px 20px',
            background: token('bg-elevated', 'var(--dsw-bg-elevated, #fff)'),
            boxShadow: '0 12px 40px rgba(0,0,0,0.35)',
            color: token('text-primary', 'inherit'),
          },
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { style: { fontSize: '15px', fontWeight: '700', marginBottom: '8px' } }, t('deleteConfirmTitle')),
          h('div', {
            style: {
              ...HINT, color: token('text-secondary', 'inherit'), marginBottom: '10px',
              padding: '8px 10px', borderRadius: '6px',
              background: 'rgba(127,127,127,0.10)', wordBreak: 'break-word',
            },
          }, String(state.confirmTarget.content || '')),
          h('div', { style: { ...HINT, color: token('text-danger', '#CE5A5A'), marginBottom: '14px' } }, t('deleteConfirmHint')),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
            h('button', { type: 'button', onClick: cancelDelete, disabled: Boolean(state.deleting), style: btnStyle() }, t('deleteCancel')),
            h('button', {
              type: 'button', onClick: doDelete, disabled: Boolean(state.deleting),
              style: { ...btnStyle(), border: '1px solid ' + token('text-danger', '#CE5A5A'), color: token('text-danger', '#CE5A5A') },
            }, state.deleting ? t('deleteDeleting') : t('deleteConfirm')))))
      : null,

      // 恢复二次确认弹窗——显示快照原因/条数，点「确认恢复」才真正调用恢复路由。
      state.restoreTarget ? h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: 9999,
          background: 'rgba(0,0,0,0.45)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px',
        },
        onClick: cancelRestore,
      },
        h('div', {
          style: {
            maxWidth: '520px', width: '100%', borderRadius: '12px', padding: '18px 20px',
            background: token('bg-elevated', 'var(--dsw-bg-elevated, #fff)'),
            boxShadow: '0 12px 40px rgba(0,0,0,0.35)',
            color: token('text-primary', 'inherit'),
          },
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { style: { fontSize: '15px', fontWeight: '700', marginBottom: '8px' } }, t('snapConfirmTitle')),
          h('div', {
            style: {
              ...HINT, color: token('text-secondary', 'inherit'), marginBottom: '10px',
              padding: '8px 10px', borderRadius: '6px',
              background: 'rgba(127,127,127,0.10)', wordBreak: 'break-word',
            },
          }, String(state.restoreTarget.reason || '') + ' · ' + String(state.restoreTarget.count ?? 0) + ' · ' + clock(state.restoreTarget.created_at)),
          h('div', { style: { ...HINT, color: token('text-danger', '#CE5A5A'), marginBottom: '14px' } }, t('snapConfirmHint')),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
            h('button', { type: 'button', onClick: cancelRestore, disabled: Boolean(state.restoring), style: btnStyle() }, t('snapCancel')),
            h('button', {
              type: 'button', onClick: doRestore, disabled: Boolean(state.restoring),
              style: { ...btnStyle(), border: '1px solid ' + token('accent', '#4C7DF0'), color: token('accent', '#4C7DF0') },
            }, state.restoring ? t('snapRestoring') : t('snapConfirm')))))
      : null,
      ])
    }

    function btnStyle() {
      return {
        font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: '6px',
        border: '1px solid ' + token('border-base', 'rgba(127,127,127,0.3)'),
        background: token('bg-elevated', 'transparent'), color: token('text-primary', 'inherit'),
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), NS + ': dictionaries')
        const t = ctx.locale.bind(NS)
        // bundle 级配置面板：key 用包名，渲染在描述和 rows 之间
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: '@watermelcn/dsh-long-term-memory',
          locale: NS,
        }, () => h(ConfigPanel, { t })))
      },
    }
  },
})
