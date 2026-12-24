// 阶段46：用最小 React mock 加载 client.js，验证管理后台区块渲染不抛异常。
import { readFileSync } from 'node:fs'

let registeredSlot = null
const mockPayload = {
  ok: true, autoIngest: false, recent: [], count: 0, activeCount: 0,
  provider: 'onnx', permanentCount: 0, permanentLimit: 50, hits: { adopted: 0, totalHits: 0 },
}

const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useCallback: (f) => f,
  useState(initial) {
    const value = typeof initial === 'function' ? initial() : initial
    if (value && typeof value === 'object' && 'phase' in value) {
      return [{ ...value, phase: 'ready', payload: mockPayload }, () => {}]
    }
    return [value, () => {}]
  },
  useEffect() {},
  useRef: (() => {
    const refs = []
    let i = 0
    return (initial) => (refs[i++] ??= { current: initial })
  })(),
}

const fakeCtx = {
  effect(fn) { try { fn() } catch {} },
  locale: { register() {}, bind() { return (k) => 'T:' + k } },
  slots: {
    inject(name, factory) { try { factory() } catch (e) { console.log('INJECT_ERR=' + String(e)) } },
    register(spec, renderFn) { registeredSlot = { spec, render: renderFn }; return spec },
  },
}

let inst = null
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      try { inst = def.factory((name) => (name === 'react' ? React : {})) }
      catch (e) { console.log('FACTORY_ERR=' + String(e)) }
    },
  },
}

const clientSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
try { eval(clientSrc) }
catch (e) { console.log('EVAL_ERR=' + String(e)) }

if (!inst || typeof inst.apply !== 'function') { console.log('NO_APPLY'); process.exit(2) }
try { inst.apply(fakeCtx) } catch (e) { console.log('APPLY_ERR=' + String(e)) }

if (!registeredSlot || typeof registeredSlot.render !== 'function') {
  console.log('NO_SLOT=' + JSON.stringify(registeredSlot).slice(0, 200))
  process.exit(3)
}

let ok = true
try {
  const wrapper = registeredSlot.render()
  const ConfigPanel = wrapper && wrapper.type && typeof wrapper.type === 'function' ? wrapper.type : null
  if (!ConfigPanel) { console.log('NO_CONFIG_PANEL=' + JSON.stringify(wrapper).slice(0, 150)); ok = false }
  else {
    const out = ConfigPanel(wrapper.props)
    const str = JSON.stringify(out)
    const hasManage = str.includes('manageTitle')
    const hasModalCode = clientSrc.includes('deleteConfirmTitle')
    console.log('SCENE_DEFAULT: ' + (hasManage ? 'PASS' : 'FAIL') + ' manageBlock=' + hasManage + ' modalCode=' + hasModalCode)
    ok = ok && hasManage && hasModalCode

    // 阶段68：永久记忆上限三档开关必须渲染，且与 payload.permanentLimit 对齐。
    const limitButtons = (node, acc = []) => {
      if (!node || typeof node !== 'object') return acc
      if (!Array.isArray(node) && node.props && node.props['aria-pressed'] !== undefined) acc.push(node)
      for (const c of (Array.isArray(node) ? node : (node.children || []))) limitButtons(c, acc)
      return acc
    }
    const opts50 = limitButtons(out).map((n) => String(n.children[0]))
    const active50 = limitButtons(out).filter((n) => n.props['aria-pressed'] === 'true').map((n) => String(n.children[0]))
    const hasI18n = clientSrc.includes('permanentLimit:') && clientSrc.includes('permanentLimitHint:')
    const limitOk = JSON.stringify(opts50) === '["50","100","200"]' && JSON.stringify(active50) === '["50"]' && hasI18n
    console.log('SCENE_LIMIT_50: ' + (limitOk ? 'PASS' : 'FAIL') + ' opts=' + JSON.stringify(opts50) + ' active=' + JSON.stringify(active50) + ' i18n=' + hasI18n)
    ok = ok && limitOk

    mockPayload.permanentLimit = 100
    const out100 = ConfigPanel(wrapper.props)
    const active100 = limitButtons(out100).filter((n) => n.props['aria-pressed'] === 'true').map((n) => String(n.children[0]))
    const limit100Ok = JSON.stringify(active100) === '["100"]'
    console.log('SCENE_LIMIT_100: ' + (limit100Ok ? 'PASS' : 'FAIL') + ' active=' + JSON.stringify(active100))
    ok = ok && limit100Ok

    // 阶段69：插件页只保留用户决策所需内容，开发观测项不渲染；快照区默认折叠。
    const devKeys = ['lastIngest', 'provider', 'dbPath', 'recent', 'snapshots']
    const foundDev = devKeys.filter((k) => str.includes('T:' + k))
    const slimOk = foundDev.length === 0
    console.log('SCENE_SLIM: ' + (slimOk ? 'PASS' : 'FAIL') + ' devKeys=' + JSON.stringify(foundDev))
    ok = ok && slimOk

    const findNode = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc
      if (!Array.isArray(node) && pred(node)) acc.push(node)
      for (const c of (Array.isArray(node) ? node : (node.children || []))) findNode(c, pred, acc)
      return acc
    }
    const details = findNode(out, (n) => n.type === 'details')
    const snapCollapsed = details.length === 1 && !details[0].props.open && JSON.stringify(details[0]).includes('snapTitle')
    console.log('SCENE_SNAP_COLLAPSED: ' + (snapCollapsed ? 'PASS' : 'FAIL') + ' details=' + details.length)
    ok = ok && snapCollapsed

    // 阶段72：统计行只包 2 个 Stat，后续区块是外层 column 的直接子节点（防止括号错位导致 flex-wrap 横排）
    const rootChildren = Array.isArray(out.children[0]) ? out.children[0] : [out.children[0]]
    const statsWraps = findNode(out, (n) => n.type === 'div' && n.props && n.props.style && n.props.style.flexWrap === 'wrap' && n.props.style.gap === '24px')
    const statLabels = statsWraps[0] ? statsWraps[0].children.map((c) => JSON.stringify(c)) : []
    const statsContentOk = statLabels.length === 4 &&
      statLabels[0].includes('T:memoryCount') && statLabels[1].includes('T:hitsAdopted') &&
      statLabels[2].includes('T:hitsTotal') && statLabels[3].includes('T:permanent')
    const statsOk = statsWraps.length === 1 && statsContentOk
    const topStrings = rootChildren.map((n) => JSON.stringify(n))
    const siblingsOk = topStrings.some((s) => s.includes('T:rulesTitle')) &&
      topStrings.some((s) => s.includes('T:manageTitle')) &&
      topStrings.some((s) => s.includes('snapTitle'))
    console.log('SCENE_LAYOUT: ' + (statsOk && siblingsOk ? 'PASS' : 'FAIL') +
      ' statsChildren=' + (statsWraps[0] ? statsWraps[0].children.length : 'NONE') +
      ' statsContent=' + statsContentOk + ' siblings=' + siblingsOk)
    ok = ok && statsOk && siblingsOk

    // M3：函数式状态更新 + 请求序号防止乱序旧响应覆盖新状态
    const origUseState = React.useState, origUseEffect = React.useEffect, origUseRef = React.useRef
    const origFetch = globalThis.fetch, origSetTimeout = globalThis.setTimeout, origClearTimeout = globalThis.clearTimeout
    try {
      let cur = { phase: 'ready', payload: { ok: true, autoIngest: true, permanentLimit: 50 } }
      React.useState = (init) => [cur, (v) => { cur = typeof v === 'function' ? v(cur) : v }]
      React.useEffect = () => {}
      const refs = []
      let hookIdx = 0
      React.useRef = (init) => { const i = hookIdx++; return (refs[i] ??= { current: init }) }
      globalThis.setTimeout = () => 0
      globalThis.clearTimeout = () => {}
      const resolvers = []
      globalThis.fetch = () => new Promise((resolve) => resolvers.push(resolve))
      const jsonRes = (data) => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => data })
      hookIdx = 0
      const btn200 = findNode(ConfigPanel(wrapper.props), (n) => n.type === 'button' && String(n.children[0]) === '200')[0]
      btn200.props.onClick()
      hookIdx = 0
      const btn100 = findNode(ConfigPanel(wrapper.props), (n) => n.type === 'button' && String(n.children[0]) === '100')[0]
      btn100.props.onClick()
      resolvers[1](jsonRes({ ok: true, permanentLimit: 100 }))
      await new Promise((r) => origSetTimeout(r, 0))
      resolvers[0](jsonRes({ ok: true, permanentLimit: 200 }))
      await new Promise((r) => origSetTimeout(r, 0))
      const seqOk = resolvers.length === 2 && cur.payload.permanentLimit === 100 &&
        cur.limitSaved === true && cur.limitSaving === false
      console.log('SCENE_REQUEST_SEQ: ' + (seqOk ? 'PASS' : 'FAIL') +
        ' permanentLimit=' + cur.payload.permanentLimit + ' limitSaved=' + cur.limitSaved)
      ok = ok && seqOk
    } finally {
      React.useState = origUseState; React.useEffect = origUseEffect
      React.useRef = origUseRef
      globalThis.fetch = origFetch; globalThis.setTimeout = origSetTimeout; globalThis.clearTimeout = origClearTimeout
    }
  }
} catch (e) { console.log('RENDER_ERR=' + String(e)); ok = false }

console.log('CLIENT_RENDER_SUMMARY=' + (ok ? 'ALL_PASS' : 'SOME_FAIL'))
process.exit(ok ? 0 : 1)
