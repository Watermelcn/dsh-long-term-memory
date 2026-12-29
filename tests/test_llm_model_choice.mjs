// 阶段95：验证「用户自选插件 LLM」的真实行为，而不是读源码文本。
//
// 契约：
//  - 详情页目录与宿主会话 LLM 选择器同源（ctx.llm.listModels("workbuddy")），
//    只投射 id/name/badge，不把适配器返回的其余字段下发到浏览器。
//  - POST 只接受宿主目录内真实存在的 id（ctx.llm.isModelInCatalog），
//    不扩大桥接路由的可用模型集合、不让 BRIDGE_TOKEN 持有者切换 provider/倍率。
//  - 桥接路由忽略请求体里的 model，只用 current().llmModel；配置原地更新后立即生效。
// 本测试用伪 ctx + 真实 apply()，抓 ROUTE / LLM_ROUTE handler 直接喂 req/res，
// 并用 child_process 透传式 spy 捕获子进程 env 中的桥接 token。
import { Readable } from 'node:stream'
import { createRequire } from 'node:module'

const ROUTE = '/plugins/long-term-memory/status'
const LLM_ROUTE = '/plugins/long-term-memory/llm'
const require = createRequire(import.meta.url)
const cp = require('node:child_process')
const { promisify } = require('node:util')
const origExecFile = cp.execFile
let capturedEnv = null
cp.execFile = function (file, args, options, callback) {
  if (options && options.env && options.env.MEMORY_LLM_BRIDGE_TOKEN) capturedEnv = options.env
  return origExecFile.call(this, file, args, options, callback)
}
// execFile 自带 promisify.custom（返回 {stdout, stderr}）；包装后必须补回自定义实现，
// 否则 promisify 走通用分支只 resolve stdout，callCli 解构出 undefined 而报 .trim 错误。
cp.execFile[promisify.custom] = function (file, args, options) {
  return new Promise((resolve, reject) => {
    cp.execFile(file, args, options, (err, stdout, stderr) => {
      if (err) reject(err)
      else resolve({ stdout, stderr })
    })
  })
}

const CATALOG = [
  { provider: 'workbuddy', id: 'hy4flash', name: 'Hy4 flash', creditMultiplier: 0.03, secret: 'must-not-leak' },
  { provider: 'workbuddy', id: 'hy4.1-flash-paid', name: 'Hy4.1 flash', badge: { text: '0.03 档', tone: 'info' } },
  { provider: 'workbuddy', id: 'hy4.1-flash', name: 'Hy4.1 flash (free)', badge: { text: '限时免费' } },
]
const streamCalls = []
const llm = {
  async listModels(provider) {
    if (provider !== 'workbuddy') return []
    return CATALOG.map((m) => ({ ...m }))
  },
  async isModelInCatalog(provider, model) {
    return provider === 'workbuddy' && CATALOG.some((m) => m.id === model)
  },
  async *stream(options) {
    streamCalls.push(options)
    yield { type: 'text-delta', text: 'ok' }
  },
}

const liveCfg = { autoIngest: true, permanentLimit: 50, llmBackend: 'host', llmModel: 'hy4flash' }
const registered = []
const edits = []
const editor = {
  async edit(entry, fn) {
    const before = { ...liveCfg }
    const patch = fn(liveCfg)
    Object.assign(liveCfg, patch) // 模拟 configEditor 原地更新，current() 立即读到新值
    const changed = Object.keys(patch).filter((k) => patch[k] !== before[k])
    edits.push({ entry, changed, patch: { ...patch } })
  },
}
const ctx = {
  get: (name) => (name === 'configEditor' ? editor : name === 'llm' ? llm : null),
  fiber: { entry: { id: 'dsh-long-term-memory' } },
  config: liveCfg,
  webServer: {
    listenedPort: 64675,
    register(spec) { registered.push(spec); return () => {} },
  },
  on() {},
  effect(fn) { try { fn() } catch {} },
  slots: { inject() {} },
  inject(names, fn) { try { fn(ctx) } catch {} },
  logger: { info() {}, warn() {}, error() {} },
}

const mod = await import(new URL('../index.js', import.meta.url).href)
try { mod.apply(ctx, liveCfg) } catch (e) { console.log('APPLY_ERR=' + String(e)) }
const route = registered.find((r) => r.path === ROUTE)
const bridge = registered.find((r) => r.path === LLM_ROUTE)
if (!route || !bridge) { console.log('ROUTES_NOT_REGISTERED'); process.exit(2) }

let allOk = true
function check(name, ok, detail = '') {
  console.log(`${name}: ${ok ? 'PASS' : 'FAIL'}${detail ? ' ' + detail : ''}`)
  allOk = allOk && ok
}
function mockRes() {
  return { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { this.body = body } }
}
function req(method, body, headers = {}) {
  const r = body === undefined ? Readable.from([]) : Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
  r.method = method
  r.url = ROUTE
  r.headers = { origin: 'http://127.0.0.1:64675', ...headers }
  return r
}
async function post(body) {
  const res = mockRes()
  await route.handler(req('POST', body), res)
  let data = {}
  try { data = JSON.parse(String(res.body || '{}')) } catch {}
  return { status: res.statusCode, data }
}

// 1) GET 返回宿主目录投影 + 当前 llmModel
const getRes = mockRes()
await route.handler(req('GET'), getRes)
let status = {}
try { status = JSON.parse(String(getRes.body || '{}')) } catch {}
const options = Array.isArray(status.llmModels) ? status.llmModels : []
check('get_exposes_provider', status.llmProvider === 'workbuddy',
  'provider=' + status.llmProvider + ' body=' + String(getRes.body || '').slice(0, 400))
check('get_exposes_current_model', status.llmModel === 'hy4flash', 'model=' + status.llmModel)
check('get_exposes_host_catalog', options.length === 3 && options.every((o) => o.id && o.name),
  'ids=' + JSON.stringify(options.map((o) => o.id)))
check('catalog_projection_minimal', options.every((o) =>
  Object.keys(o).every((k) => ['id', 'name', 'badge'].includes(k)) &&
  !JSON.stringify(o).includes('must-not-leak')), JSON.stringify(options[0]))
check('badge_text_projected', options[1].badge === '0.03 档', JSON.stringify(options[1]))
check('bridge_token_captured', typeof capturedEnv?.MEMORY_LLM_BRIDGE_TOKEN === 'string' &&
  capturedEnv.MEMORY_LLM_BRIDGE_TOKEN.length > 0)

// 2) 合法选择：白名单 patch + 原地更新
const editsBefore = edits.length
const okPost = await post({ llmModel: 'hy4.1-flash-paid' })
check('valid_model_accepted', okPost.status === 200 && okPost.data.ok === true &&
  okPost.data.llmModel === 'hy4.1-flash-paid', JSON.stringify(okPost))
check('editor_patch_whitelist', edits.length === editsBefore + 1 &&
  edits[edits.length - 1].changed.join(',') === 'llmModel' &&
  edits[edits.length - 1].entry.id === 'dsh-long-term-memory',
  JSON.stringify(edits[edits.length - 1]?.changed))
check('live_cfg_updated', liveCfg.llmModel === 'hy4.1-flash-paid')

// 3) 非法选择一律拒绝且不写 profile
for (const [name, body] of [
  ['unknown_id_rejected', { llmModel: 'not-in-catalog' }],
  ['bad_id_chars_rejected', { llmModel: '../evil' }],
  ['non_string_rejected', { llmModel: 123 }],
  ['empty_id_rejected', { llmModel: '' }],
]) {
  const before = edits.length
  const r = await post(body)
  check(name, r.status === 400 && r.data.error === 'INVALID_LLM_MODEL' && edits.length === before,
    `${r.status} ${JSON.stringify(r.data)}`)
}

// 4) 桥接路由只信 current().llmModel，忽略 body.model（含任意 id）
const token = capturedEnv?.MEMORY_LLM_BRIDGE_TOKEN
const bridgeRes = mockRes()
await bridge.handler(req('POST', {
  model: 'not-in-catalog', system: 's', text: 'hi', maxTokens: 32,
}, { 'x-memory-token': token }), bridgeRes)
check('bridge_streams_selected_model', streamCalls.length === 1 &&
  streamCalls[0].model === 'hy4.1-flash-paid' &&
  streamCalls[0].provider === 'workbuddy',
  'calls=' + JSON.stringify(streamCalls.map((c) => ({ provider: c.provider, model: c.model }))))
check('bridge_ok', String(bridgeRes.body || '').includes('"ok":true'), String(bridgeRes.body))

// 5) 无 token 仍被拒（原有防护不回归）
const unauth = mockRes()
await bridge.handler(req('POST', { text: 'hi' }, {}), unauth)
check('bridge_token_required', unauth.statusCode === 401 && String(unauth.body).includes('UNAUTHORIZED'),
  unauth.statusCode + ' ' + String(unauth.body))

// 6) 模型 id 为空时不把空串传给 llm.stream
liveCfg.llmModel = ''
const noModel = mockRes()
await bridge.handler(req('POST', { text: 'hi', model: 'hy4flash' }, { 'x-memory-token': token }), noModel)
check('empty_model_rejected', String(noModel.body || '').includes('NO_LLM_MODEL') &&
  streamCalls.length === 1, String(noModel.body))

console.log('LLM_MODEL_CHOICE_SUMMARY=' + (allOk ? 'ALL_PASS' : 'SOME_FAIL'))
process.exit(allOk ? 0 : 1)
