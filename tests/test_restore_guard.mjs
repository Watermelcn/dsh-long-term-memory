// 阶段47：验证「快照回滚」恢复路由的二次确认与 id 格式校验防线。
// 用伪 ctx 加载插件，抓到 RESTORE_ROUTE 的 handler，直接喂 req/res，
// 证明：非法 id / 不带 confirm:true 的恢复一律被拒，合法 id + confirm:true 才放行。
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
function postReq(body, method = 'POST') {
  const r = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
  r.method = method; r.url = '/plugins/long-term-memory/restore'; r.headers = { origin: 'http://127.0.0.1:64675' }
  return r
}

const restoreRoute = findRoute('/plugins/long-term-memory/restore')
const snapshotsRoute = findRoute('/plugins/long-term-memory/snapshots')
if (!restoreRoute || !snapshotsRoute) { console.log('RESTORE_ROUTES_NOT_REGISTERED'); process.exit(2) }

const cases = [
  { name: 'missing_confirm', body: { snapshot_id: 'abc123456789' }, expect: 'RESTORE_NEEDS_CONFIRM' },
  { name: 'confirm_false', body: { snapshot_id: 'abc123456789', confirm: false }, expect: 'RESTORE_NEEDS_CONFIRM' },
  { name: 'bad_id_short', body: { snapshot_id: 'x', confirm: true }, expect: 'INVALID_SNAPSHOT_ID' },
  { name: 'bad_id_traversal', body: { snapshot_id: '../../etc/passwd', confirm: true }, expect: 'INVALID_SNAPSHOT_ID' },
  { name: 'bad_json_skipped', body: null, expect: 'BAD_JSON' },
]

let allOk = true
for (const c of cases) {
  const res = mockRes()
  if (c.body === null) {
    const r = Readable.from([Buffer.from('{bad-json', 'utf8')])
    r.method = 'POST'; r.url = '/plugins/long-term-memory/restore'; r.headers = { origin: 'http://127.0.0.1:64675' }
    await restoreRoute.handler(r, res)
  } else {
    await restoreRoute.handler(postReq(c.body), res)
  }
  const ok = String(res.body || '').includes(c.expect)
  console.log(`${c.name}: ${ok ? 'PASS' : 'FAIL'} (${res.statusCode} ${res.body})`)
  allOk = allOk && ok
}

// snapshots 是只读 GET 路由，POST 应被 405 拒绝。
const res405 = mockRes()
await snapshotsRoute.handler(postReq({}, 'POST'), res405)
const methodOk = res405.statusCode === 405
console.log('snapshots_post_rejected: ' + (methodOk ? 'PASS' : 'FAIL') + ' (status=' + res405.statusCode + ')')
allOk = allOk && methodOk

// 桌面端 dsh-app:// 同源 POST 无 Origin，放行到参数校验；跨站请求仍须 403。
const noOriginRes = mockRes()
const noOriginReq = Readable.from([Buffer.from('{}', 'utf8')])
noOriginReq.method = 'POST'; noOriginReq.url = '/plugins/long-term-memory/restore'; noOriginReq.headers = {}
await restoreRoute.handler(noOriginReq, noOriginRes)
const originOk = noOriginRes.statusCode === 400 && String(noOriginRes.body || '').includes('INVALID_SNAPSHOT_ID')
console.log('missing_origin_allowed_to_validation: ' + (originOk ? 'PASS' : 'FAIL') + ' (' + noOriginRes.statusCode + ' ' + noOriginRes.body + ')')
allOk = allOk && originOk

const crossSiteRes = mockRes()
const crossSiteReq = Readable.from([Buffer.from('{}', 'utf8')])
crossSiteReq.method = 'POST'; crossSiteReq.url = '/plugins/long-term-memory/restore'
crossSiteReq.headers = { 'sec-fetch-site': 'cross-site' }
await restoreRoute.handler(crossSiteReq, crossSiteRes)
const crossOk = crossSiteRes.statusCode === 403 && String(crossSiteRes.body || '').includes('FORBIDDEN_ORIGIN')
console.log('cross_site_origin_rejected: ' + (crossOk ? 'PASS' : 'FAIL') + ' (' + crossSiteRes.statusCode + ' ' + crossSiteRes.body + ')')
allOk = allOk && crossOk

console.log('RESTORE_GUARD_SUMMARY=' + (allOk ? 'ALL_PASS' : 'SOME_FAIL'))
process.exit(allOk ? 0 : 1)
