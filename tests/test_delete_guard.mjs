// 阶段46：验证「记忆管理后台」删除路由的二次确认与 id 格式校验防线。
// 用伪 ctx 加载插件，抓到 DELETE_ROUTE 的 handler，直接喂 req/res，
// 证明：非法 id / 不带 confirm:true 的删除一律被拒，合法 id + confirm:true 才放行。
import { Readable } from 'node:stream'

let registered = []

const fakeCtx = {
  get: () => null,
  fiber: { entry: {} },
  config: {},
  webServer: {
    register(spec) { registered.push(spec); return () => {} },
  },
  on() {}, effect(fn) { try { fn() } catch {} }, slots: { inject() {} },
  inject(names, fn) { try { fn(fakeCtx) } catch {} },
  logger: { info() {}, warn() {}, error() {} },
}

const mod = await import(new URL('../index.js', import.meta.url).href)
try { mod.apply(fakeCtx, {}) } catch (e) { console.log('APPLY_ERR=' + String(e)) }

function findRoute(path) { return registered.find((r) => r.path === path) }
function mockRes() {
  return { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { this.body = body } }
}
function postReq(body) {
  const r = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
  r.method = 'POST'; r.url = '/plugins/long-term-memory/delete'; r.headers = { origin: 'http://127.0.0.1:64675' }
  return r
}

const delRoute = findRoute('/plugins/long-term-memory/delete')
if (!delRoute) { console.log('DELETE_ROUTE_NOT_REGISTERED'); process.exit(2) }

const cases = [
  { name: 'missing_confirm', body: { id: 'abc123456789' }, expect: 'DELETE_NEEDS_CONFIRM' },
  { name: 'confirm_false', body: { id: 'abc123456789', confirm: false }, expect: 'DELETE_NEEDS_CONFIRM' },
  { name: 'bad_id_short', body: { id: 'x', confirm: true }, expect: 'INVALID_ID' },
  { name: 'bad_id_traversal', body: { id: '../../etc/passwd', confirm: true }, expect: 'INVALID_ID' },
  { name: 'bad_json_skipped', body: null, expect: 'BAD_JSON' },
]

let allOk = true
for (const c of cases) {
  const res = mockRes()
  if (c.body === null) {
    const r = Readable.from([Buffer.from('{bad-json', 'utf8')])
    r.method = 'POST'; r.url = '/plugins/long-term-memory/delete'; r.headers = { origin: 'http://127.0.0.1:64675' }
    await delRoute.handler(r, res)
  } else {
    await delRoute.handler(postReq(c.body), res)
  }
  const ok = String(res.body || '').includes(c.expect)
  console.log(`${c.name}: ${ok ? 'PASS' : 'FAIL'} (${res.statusCode} ${res.body})`)
  allOk = allOk && ok
}

// 桌面端 dsh-app:// 同源 POST 无 Origin，放行到参数校验；跨站请求仍须 403。
const noOriginRes = mockRes()
const noOriginReq = Readable.from([Buffer.from('{}', 'utf8')])
noOriginReq.method = 'POST'; noOriginReq.url = '/plugins/long-term-memory/delete'; noOriginReq.headers = {}
await delRoute.handler(noOriginReq, noOriginRes)
const originOk = noOriginRes.statusCode === 400 && String(noOriginRes.body || '').includes('INVALID_ID')
console.log('missing_origin_allowed_to_validation: ' + (originOk ? 'PASS' : 'FAIL') + ' (' + noOriginRes.statusCode + ' ' + noOriginRes.body + ')')
allOk = allOk && originOk

const crossSiteRes = mockRes()
const crossSiteReq = Readable.from([Buffer.from('{}', 'utf8')])
crossSiteReq.method = 'POST'; crossSiteReq.url = '/plugins/long-term-memory/delete'
crossSiteReq.headers = { 'sec-fetch-site': 'cross-site' }
await delRoute.handler(crossSiteReq, crossSiteRes)
const crossOk = crossSiteRes.statusCode === 403 && String(crossSiteRes.body || '').includes('FORBIDDEN_ORIGIN')
console.log('cross_site_origin_rejected: ' + (crossOk ? 'PASS' : 'FAIL') + ' (' + crossSiteRes.statusCode + ' ' + crossSiteRes.body + ')')
allOk = allOk && crossOk

console.log('ROUTE_GUARD_SUMMARY=' + (allOk ? 'ALL_PASS' : 'SOME_FAIL'))
process.exit(allOk ? 0 : 1)
