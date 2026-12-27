// 阶段93：桌面端 dsh-app:// 同源 POST 无 Origin 的回归防护。
import assert from 'node:assert/strict';
import { createSameOrigin } from '../index.js';

const allow = createSameOrigin({ webServer: { listenedPort: 52053 } });
const fallback = createSameOrigin({ webServer: { server: { address: () => ({ port: 52053 }) } } });

// DSH 桌面端页面运行在自定义 scheme dsh-app://app/（opaque origin），同源 POST 不发 Origin。
assert.equal(allow({ method: 'POST', headers: { accept: 'application/json' } }), true);
assert.equal(allow({ method: 'POST', headers: { referer: 'dsh-app://app/plugins/' } }), true);
assert.equal(fallback({ method: 'POST', headers: {} }), true);

// 跨站与带 Origin 的非本机来源仍拒绝。
assert.equal(allow({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } }), false);
assert.equal(allow({ method: 'POST', headers: { origin: 'http://evil.com:52053' } }), false);
assert.equal(allow({ method: 'POST', headers: { origin: 'null' } }), false);
assert.equal(allow({ method: 'POST', headers: { origin: 'dsh-app://app' } }), false);

// 带 Origin 时保留本机 loopback + 严格端口校验。
assert.equal(allow({ method: 'POST', headers: { origin: 'http://127.0.0.1:52053' } }), true);
assert.equal(allow({ method: 'POST', headers: { origin: 'http://localhost:52053' } }), true);
assert.equal(allow({ method: 'POST', headers: { origin: 'http://127.0.0.1:52054' } }), false);

console.log('SAME_ORIGIN: ALL_PASS');
