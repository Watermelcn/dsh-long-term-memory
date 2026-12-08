/**
 * Client half of @watermelcn/dsh-long-term-memory.
 *
 * Registers a `plugins.bundle.config` panel in the plugin's detail page
 * (左侧栏 → 插件 → 跨会话长期记忆). The panel reads state and toggles
 * autoIngest through the Host route `/plugins/long-term-memory/status`.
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

    const DICT = {
      zh: {
        title: '跨会话长期记忆',
        subtitle: '本地 bge-m3 (ONNX) + SQLite，按需检索，用完回执。',
        autoIngest: '自动回填',
        autoHint: '开启后从会话日志增量抽取长期事实并写入（会调用在线 LLM，产生费用）。关闭时只靠手动 memory_add。',
        on: '已开启',
        off: '已关闭',
        saving: '保存中…',
        saved: '已保存，插件正在重载',
        saveFailed: '保存失败',
        retry: '重试',
        memoryCount: '活跃记忆 / 总条数',
        hitsAdopted: '已引用记忆 / 活跃',
        hitsTotal: '累计命中次数',
        snapshots: '快照数',
        lastIngest: '上次回填',
        never: '尚未回填',
        recent: '最近沉淀',
        empty: '暂无记忆。用 memory_add 写入，或开启自动回填。',
        loading: '正在读取状态…',
        loadFailed: '读取状态失败',
        provider: 'Embedding 后端',
        dbPath: '记忆库位置',
        toWhom: '作用域',
        permanent: '永久记忆 / 上限',
        rulesTitle: '使用规则（AGENTS.md）',
        rulesHint: '把「按需检索 + 用完回执」规则写入 AGENTS.md，否则 agent 不会主动检索记忆。',
        rulesInstalled: '已安装',
        rulesOutdated: '需更新',
        rulesMissing: '未安装',
        rulesInstall: '安装 / 更新规则',
        rulesSaving: '安装中…',
        rulesSaved: '规则已写入 AGENTS.md',
        permanentWarning: '永久记忆提醒',
      },
      en: {
        title: 'Cross-session long-term memory',
        subtitle: 'Local bge-m3 (ONNX) + SQLite; search on demand, acknowledge when used.',
        autoIngest: 'Auto backfill',
        autoHint: 'When on, incrementally extracts long-term facts from session logs (calls an online LLM; incurs cost). When off, only manual memory_add writes.',
        on: 'On',
        off: 'Off',
        saving: 'Saving…',
        saved: 'Saved, plugin is reloading',
        saveFailed: 'Save failed',
        retry: 'Retry',
        memoryCount: 'Active / Total memories',
        hitsAdopted: 'Adopted / Active memories',
        hitsTotal: 'Total hits',
        snapshots: 'Snapshots',
        lastIngest: 'Last backfill',
        never: 'Never',
        recent: 'Recent facts',
        empty: 'No memories yet. Use memory_add, or enable auto backfill.',
        loading: 'Loading state…',
        loadFailed: 'Failed to load state',
        provider: 'Embedding backend',
        dbPath: 'Database path',
        toWhom: 'Scope',
        permanent: 'Permanent / limit',
        rulesTitle: 'Usage rules (AGENTS.md)',
        rulesHint: 'Writes "search on demand + acknowledge when used" rules into AGENTS.md; without them the agent won\'t search memory.',
        rulesInstalled: 'Installed',
        rulesOutdated: 'Needs update',
        rulesMissing: 'Not installed',
        rulesInstall: 'Install / update rules',
        rulesSaving: 'Installing…',
        rulesSaved: 'Rules written to AGENTS.md',
        permanentWarning: 'Permanent memory warning',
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

    function ConfigPanel(props) {
      const t = props.t
      const [state, setState] = React.useState({ phase: 'loading' })

      const load = React.useCallback(() => {
        setState((s) => ({ phase: s.payload ? 'ready' : 'loading', payload: s.payload }))
        fetch(ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then((r) => r.json())
          .then((payload) => setState({ phase: 'ready', payload }))
          .catch((error) => setState({ phase: 'ready', payload: { ok: false, error: String(error) } }))
      }, [])

      React.useEffect(() => { load() }, [load])

      const toggle = () => {
        const cur = state.payload && state.payload.autoIngest
        setState((s) => ({ ...s, saving: true }))
        fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ autoIngest: !cur }),
        })
          .then((r) => r.json())
          .then((payload) => {
            if (payload.ok) {
              // 普通字段编辑会触发插件重载，稍后重新读取真实状态
              setState({ phase: 'ready', payload: { ...state.payload, autoIngest: payload.autoIngest }, saved: true, saving: false })
              setTimeout(load, 1500)
            } else {
              setState({ phase: 'ready', payload: state.payload, saveError: payload.error || t('saveFailed'), saving: false })
            }
          })
          .catch((error) => setState({ phase: 'ready', payload: state.payload, saveError: String(error), saving: false }))
      }

      const installRules = () => {
        setState((s) => ({ ...s, rulesSaving: true }))
        fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ action: 'install_rules' }),
        })
          .then((r) => r.json())
          .then((payload) => {
            if (payload.ok) {
              setState((s) => ({ ...s, rulesSaving: false, rulesSaved: true,
                payload: { ...s.payload, rulesInstalled: true, rulesCurrent: true } }))
              setTimeout(load, 800)
            } else {
              setState((s) => ({ ...s, rulesSaving: false, saveError: payload.error || t('saveFailed') }))
            }
          })
          .catch((error) => setState((s) => ({ ...s, rulesSaving: false, saveError: String(error) })))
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
      const recent = Array.isArray(payload.recent) ? payload.recent : []
      return h('div', {
        style: {
          boxSizing: 'border-box', width: '100%', padding: '4px 0', fontSize: '13px',
          color: token('text-primary', 'inherit'), display: 'flex', flexDirection: 'column', gap: '16px',
        },
      },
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

      // 统计
      h('div', { style: { display: 'flex', gap: '24px', flexWrap: 'wrap' } },
        h(Stat, { label: t('memoryCount'), value: `${payload.activeCount ?? 0} / ${payload.count ?? 0}` }),
        h(Stat, { label: t('hitsAdopted'), value: `${payload.hits?.adopted ?? 0} / ${payload.activeCount ?? 0}` }),
        h(Stat, { label: t('hitsTotal'), value: String(payload.hits?.totalHits ?? 0) }),
        h(Stat, { label: t('permanent'), value: `${payload.permanentCount ?? 0} / ${payload.permanentLimit ?? 30}` }),
        h(Stat, { label: t('snapshots'), value: String(payload.snapshots ?? 0) }),
        h(Stat, { label: t('lastIngest'), value: payload.lastIngestAt ? clock(payload.lastIngestAt) : t('never') }),
        h(Stat, { label: t('provider'), value: String(payload.provider || '--') })),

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

      // 最近事实
      h('div', null,
        h('div', { style: { fontSize: '12px', fontWeight: '600', marginBottom: '6px' } }, t('recent')),
        recent.length === 0
          ? h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit') } }, t('empty'))
          : h('ul', { style: { margin: 0, paddingLeft: '18px', ...HINT, color: token('text-secondary', 'inherit') } },
              recent.map((r, i) => h('li', { key: String(r.updated_at ?? i) }, String(r.content || ''))))),

      // 存储信息
      h('div', { style: { ...HINT, color: token('text-tertiary', 'inherit'), wordBreak: 'break-all' } },
        t('dbPath') + ': ' + String(payload.dbPath || ''))
      )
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
