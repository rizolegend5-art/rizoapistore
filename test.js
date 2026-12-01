'use strict';
// Tests auth in 3 setups: local file store, Vercel entry + (mock) Upstash Redis, Vercel without a database.
const { spawn } = require('child_process'), http = require('http'), assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
require('child_process').execSync('node build-pages.js', { cwd: __dirname });
const mk = (skipViews) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-'));
  fs.cpSync(__dirname, d, { recursive: true, filter: (s) => !new RegExp('[\\\\/](data|node_modules' + (skipViews ? '|views' : '') + ')([\\\\/]|$)').test(s) });
  return d;
};
const sandbox = mk(false);        // normal project (file store test)
const vsandbox = mk(true);        // Vercel-like: NO views/ folder, pages must come from lib/pages.js
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];

function mockRedis(port) { // minimal Upstash REST: GET / SET [NX] / INCR / EXPIRE
  const db = new Map();
  return new Promise((ok) => {
    const s = http.createServer((req, res) => {
      let b = ''; req.on('data', (c) => (b += c));
      req.on('end', () => {
        if (req.headers.authorization !== 'Bearer tok') { res.writeHead(401); return res.end('{"error":"unauthorized"}'); }
        const [c, k, v, o] = JSON.parse(b); let r = null;
        if (c === 'GET') r = db.has(k) ? db.get(k) : null;
        else if (c === 'SET') { if (o === 'NX' && db.has(k)) r = null; else { db.set(k, v); r = 'OK'; } }
        else if (c === 'INCR') { db.set(k, String(Number(db.get(k) || 0) + 1)); r = Number(db.get(k)); }
        else if (c === 'EXPIRE') r = 1;
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ result: r }));
      });
    }).listen(port, () => ok(s));
  });
}
// Simulates Vercel: each api/*.js is its own function; worst case, rewritten routes arrive with req.url = '/api/index'
const SIM = (port) => `require('http').createServer((req, res) => {
  const u = req.url.split('?')[0]; let f;
  if (u === '/' || u === '/index.html') { f = 'index'; req.url = '/api/index'; }
  else if (u === '/health') { f = 'health'; req.url = '/api/health'; }
  else if (u.startsWith('/api/')) f = u.slice(5);
  else { res.writeHead(404); return res.end(); }
  let fn; try { fn = require('./api/' + f + '.js'); } catch { res.writeHead(404); return res.end(); }
  fn(req, res);
}).listen(${port})`;
function launch(port, env, viaVercelEntry) {
  const args = viaVercelEntry ? ['-e', SIM(port)] : ['start.js'];
  const p = spawn('node', args, { cwd: viaVercelEntry ? vsandbox : sandbox, env: { ...process.env, PORT: port, ...env } });
  procs.push(p); p.stderr.on('data', () => {});
  return p;
}
async function up(B) { for (let i = 0; i < 40; i++) { try { await fetch(B + '/health'); return; } catch { await wait(150); } } throw new Error('server did not start'); }

async function suite(B, label, checkFile) {
  let cookie = '';
  const call = async (m, p, body, ck = cookie) => {
    const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { s: r.status, j: await r.json().catch(() => ({})), sc: r.headers.get('set-cookie') };
  };
  const page = async (ck) => (await fetch(B + '/', { headers: ck ? { Cookie: ck } : {} })).text();
  let t = await page(); assert(t.includes('data-page="login"') && !t.includes('Every free API'), label + ': logged-out must get login page');
  assert.strictEqual((await call('GET', '/api/me')).j.user, null);
  assert.strictEqual((await call('POST', '/api/signup', { username: 'a', password: '123456' })).s, 400);
  assert.strictEqual((await call('POST', '/api/signup', { username: 'rizo', password: '123' })).s, 400);
  const su = await call('POST', '/api/signup', { username: 'Rizo', password: 'secret123' });
  assert.strictEqual(su.s, 200); assert.strictEqual(su.j.user.name, 'rizo'); assert(/HttpOnly/.test(su.sc));
  cookie = su.sc.split(';')[0];
  assert.strictEqual((await call('GET', '/api/me')).j.user.name, 'rizo');
  t = await page(cookie); assert(t.includes('Every free API') && !t.includes('data-page="login"'), label + ': logged-in must get the site');
  assert.strictEqual((await call('POST', '/api/signup', { username: 'rizo', password: 'other123' })).s, 409);
  assert.strictEqual((await call('PUT', '/api/favs', { favs: ['Dog Photos', 'Weather'] })).s, 200);
  assert.deepStrictEqual((await call('GET', '/api/me')).j.user.favs, ['Dog Photos', 'Weather']);
  assert.strictEqual((await call('PUT', '/api/favs', { favs: ['x'] }, '')).s, 401);
  assert.strictEqual((await call('GET', '/api/try?u=' + encodeURIComponent('https://dog.ceo/api/breeds/image/random'), null, '')).s, 401);
  assert.strictEqual((await call('GET', '/api/try?u=' + encodeURIComponent('https://evil.example.com/x'))).s, 400);
  assert.strictEqual((await call('GET', '/api/try?u=' + encodeURIComponent('http://dog.ceo/api'))).s, 400);
  assert.strictEqual((await call('GET', '/api/try?u=' + encodeURIComponent('https://169.254.169.254/latest'))).s, 400);
  assert.strictEqual((await call('GET', '/api/me', null, 'rz=rizo.' + (Date.now() + 1e9) + '.fakesig')).j.user, null);
  assert.strictEqual((await call('POST', '/api/logout')).s, 200);
  assert((await page('rz=')).includes('data-page="login"'));
  assert.strictEqual((await call('POST', '/api/login', { username: 'rizo', password: 'wrongpass' }, '')).s, 401);
  const li = await call('POST', '/api/login', { username: 'rizo', password: 'secret123' }, '');
  assert.strictEqual(li.s, 200); assert.deepStrictEqual(li.j.user.favs, ['Dog Photos', 'Weather']);
  if (checkFile) assert(!fs.readFileSync(path.join(sandbox, 'data', 'users.json'), 'utf8').includes('secret123'), 'password stored in plain text!');
  console.log('ok  ' + label);
}

(async () => {
  // 1) local file store (Katabump / VPS)
  launch(3911, {}); await up('http://127.0.0.1:3911');
  assert.strictEqual((await (await fetch('http://127.0.0.1:3911/health')).json()).storage, 'file');
  await suite('http://127.0.0.1:3911', 'file store (start.js)', true);

  // 2) exact Vercel entry (api/index.js) with VERCEL=1 + Upstash-style Redis
  const redis = await mockRedis(3912);
  launch(3913, { VERCEL: '1', UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:3912', UPSTASH_REDIS_REST_TOKEN: 'tok' }, true);
  await up('http://127.0.0.1:3913');
  assert.strictEqual((await (await fetch('http://127.0.0.1:3913/health')).json()).storage, 'redis');
  await suite('http://127.0.0.1:3913', 'vercel-style functions + redis, no views/ folder', false);
  redis.close();

  // 3) Vercel with no database: must not crash, must explain what to do
  launch(3914, { VERCEL: '1', UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '', KV_REST_API_URL: '', KV_REST_API_TOKEN: '' }, true);
  await up('http://127.0.0.1:3914');
  const home = await fetch('http://127.0.0.1:3914/'); assert.strictEqual(home.status, 200);
  assert((await home.text()).includes('data-page="login"'));
  const r = await fetch('http://127.0.0.1:3914/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"username":"rizo","password":"secret123"}' });
  assert.strictEqual(r.status, 503); assert((await r.json()).error.includes('Upstash'));
  console.log('ok  vercel without database -> clear 503 message');
  fs.rmSync(vsandbox, { recursive: true, force: true });
  console.log('\nAll tests passed.');
})().catch((e) => { console.error('TEST FAILED:', e.message); process.exitCode = 1; })
  .finally(() => { procs.forEach((p) => p.kill()); fs.rmSync(sandbox, { recursive: true, force: true }); });
