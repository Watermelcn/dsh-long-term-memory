// 阶段96：配置变更后 Cordis 会重启插件 fiber，但 webServer 是共享服务、exact 路由表不重建。
// 旧实例若没把 register() 返回的 disposer 交给 ctx.effect 收集，新实例注册第一条路由
// 就会抛 `webserver: duplicate exact route`，详情页 GET 由旧 handler（闭包里是旧 config
// 快照）继续应答，表现为「选了模型又回退到第一个选项」。
//
// 本测试用伪 ctx + 真实 apply() 复现一次完整重启：断言路由被回收、新实例注册成功、
// GET 返回新的 llmModel 且目录仍可用。断言的是真实行为（请求/响应），不读源码文本。
import { Readable } from 'node:stream'

const ROUTE = '/plugins/long-term-memory/status'
const CATALOG = [
  { provider: 'workbuddy', id: 'fast-model', name: '快速' },
  { provider: 'workbuddy', id: 'hy4.1-flash-paid', name: 'Hy4.1 flash' },
]
const llm = {
  async listModels() { return CATALOG.map((m) => ({ ...m })) },
  async isModelInCatalog(provider, id) { return provider === 'workbuddy' && CATALOG.some((m) => m.id === id) },
  async *stream() { yield { type: 'text-delta', text: 'ok' } },
}

// 共享 webServer：重复注册必须像宿主一样抛错，disposer 才能真正删除路由。
const exact = new Map()
const registerErrors = []
const webServer = {
  listenedPort: 64675,
  register(spec) {
    if (exact.has(spec.path)) throw new Error(`webserver: duplicate exact route "${spec.path}"`)
    exact.set(spec.path, spec)
    return () => exact.delete(spec.path)
  },
}
function makeCtx(cfg) {
  const localEffects = []
  // configEditor.edit 的 change 回调收到 config 的拷贝，返回值原地合并回 config 对象，
  // 随后 Cordis loader 用该对象的新快照重启插件 fiber。
  const editor = { async edit(entry, fn) { Object.assign(cfg, fn({ ...cfg })) } }
  return {
    localEffects,
    get: (name) => (name === 'configEditor' ? editor : name === 'llm' ? llm : null),
    fiber: { entry: { id: 'dsh-long-term-memory' } },
    config: cfg,
    webServer,
    on() {},
    effect(fn) {
      try {
        const d = fn()
        if (typeof d === 'function') localEffects.push(d)
      } catch (e) { registerErrors.push(String(e)) }
    },
    slots: { inject() {} },
    inject(names, fn) { try { fn(this) } catch {} },
    logger: { info() {}, warn() {}, error() {} },
  }
}
function disposeAll(ctx) {
  for (const d of ctx.localEffects.splice(0).reverse()) { try { d(); } catch {} }
}
function mockRes() {
  return { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { this.body = body } }
}
function req(method, body) {
  const r = body === undefined ? Readable.from([]) : Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
  r.method = method
  r.url = ROUTE
  r.headers = { origin: 'http://127.0.0.1:64675' }
  return r
}
async function call(route, method, body) {
  const res = mockRes()
  await route.handler(req(method, body), res)
  let data
  try { data = JSON.parse(String(res.body || '{}')) } catch { data = {} }
  return { status: res.statusCode, data, body: String(res.body || '') }
}

const mod = await import(new URL('../index.js', import.meta.url).href)
let allOk = true
function check(name, ok, detail = '') {
  console.log(`${name}: ${ok ? 'PASS' : 'FAIL'}${detail ? ' ' + detail : ''}`)
  allOk = allOk && ok
}

// 1) 首实例：配置面板 + 管理后台 + LLM 桥接共 6 条 exact 路由
const cfgA = { autoIngest: true, llmBackend: 'host', llmModel: 'fast-model' }
const ctxA = makeCtx(cfgA)
try { mod.apply(ctxA, cfgA) } catch (e) { console.log('APPLY_ERR=' + String(e)) }
check('first_instance_routes', exact.size === 6 && exact.has(ROUTE), 'routes=' + [...exact.keys()].join(','))
// 阶段100：桥接路由必须显式声明 auth=anonymous 放行宿主 admission，
// 否则继承宿主默认 required，Python 子进程在 handler 之前就被 401 拦截。
// 订阅额度仍由本路由的 x-memory-token 校验把关。
check('bridge_route_anonymous_auth', exact.get('/plugins/long-term-memory/llm').auth === 'anonymous', 'auth=' + exact.get('/plugins/long-term-memory/llm').auth)
const firstGet = await call(exact.get(ROUTE), 'GET')
check('first_get_model', firstGet.data.llmModel === 'fast-model', 'model=' + firstGet.data.llmModel)

// 2) 用户选择 0.03 档：POST 写回配置，宿主随后重启该插件 fiber
const post = await call(exact.get(ROUTE), 'POST', { llmModel: 'hy4.1-flash-paid' })
check('selection_saved', post.status === 200 && post.data.ok === true &&
  post.data.llmModel === 'hy4.1-flash-paid' && cfgA.llmModel === 'hy4.1-flash-paid',
  post.body.slice(0, 300))
disposeAll(ctxA)
check('routes_released_on_dispose', exact.size === 0, 'remaining=' + [...exact.keys()].join(','))

// 3) 新实例用新 config 快照重新 apply，共享 webServer 不变
const cfgB = { ...cfgA }
const ctxB = makeCtx(cfgB)
try { mod.apply(ctxB, cfgB) } catch (e) { console.log('RESTART_APPLY_ERR=' + String(e)) }
check('restart_no_duplicate_error', registerErrors.length === 0, registerErrors.join(' | '))
check('restart_routes_registered', exact.size === 6 && exact.has(ROUTE), 'routes=' + [...exact.keys()].join(','))
const secondGet = await call(exact.get(ROUTE), 'GET')
check('restart_get_live_model', secondGet.data.llmModel === 'hy4.1-flash-paid',
  'model=' + secondGet.data.llmModel + ' body=' + secondGet.body.slice(0, 300))
const options = Array.isArray(secondGet.data.llmModels) ? secondGet.data.llmModels : []
check('restart_catalog_usable', options.length === 2 &&
  options.some((o) => o.id === 'hy4.1-flash-paid'), 'ids=' + JSON.stringify(options.map((o) => o.id)))

// 4) 再重启一次仍不泄漏（幂等回收）
disposeAll(ctxB)
const ctxC = makeCtx({ ...cfgB })
try { mod.apply(ctxC, cfgB) } catch (e) { console.log('RESTART2_APPLY_ERR=' + String(e)) }
check('third_restart_clean', registerErrors.length === 0 && exact.size === 6,
  'errors=' + registerErrors.length + ' routes=' + exact.size)
disposeAll(ctxC)

console.log('ROUTE_DISPOSAL_SUMMARY=' + (allOk ? 'ALL_PASS' : 'SOME_FAIL'))
process.exit(allOk ? 0 : 1)
