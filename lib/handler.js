'use strict';
// Shared request handler: used by start.js (Katabump/VPS/local) and api/index.js (Vercel).
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const VIEWS = path.join(__dirname, '..', 'views');
// Fresh file if available, otherwise the copy embedded in lib/pages.js (so Vercel never depends on file bundling)
function getPage(name) {
  try { return fs.readFileSync(path.join(VIEWS, name), 'utf8'); }
  catch { const p = require('./pages')[name]; if (!p) throw new Error('page missing: ' + name); return p; }
}
const REST_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

// ---------- storage: Upstash Redis (Vercel) | local file (Katabump/VPS) | none (Vercel w/o DB) ----------
let store;
if (REST_URL && REST_TOKEN) {
  const rc = async (cmd) => {
    const r = await fetch(REST_URL, { method: 'POST', headers: { Authorization: `Bearer ${REST_TOKEN}` }, body: JSON.stringify(cmd) });
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    return j.result;
  };
  store = {
    kind: 'redis', ready: true,
    async get(n) { const v = await rc(['GET', 'rz:u:' + n]); return v ? JSON.parse(v) : null; },
    async create(n, u) { return (await rc(['SET', 'rz:u:' + n, JSON.stringify(u), 'NX'])) === 'OK'; },
    async put(n, u) { await rc(['SET', 'rz:u:' + n, JSON.stringify(u)]); },
    async limited(ip) { return Number((await rc(['GET', 'rz:rl:' + ip])) || 0) >= 10; },
    async strike(ip) { const k = 'rz:rl:' + ip; if ((await rc(['INCR', k])) === 1) await rc(['EXPIRE', k, 600]); },
    secret: () => crypto.createHash('sha256').update('rz|' + REST_TOKEN).digest('hex'),
  };
} else if (process.env.VERCEL) {
  store = { kind: 'none', ready: false, secret: () => crypto.randomBytes(32).toString('hex') };
} else {
  const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  fs.mkdirSync(dir, { recursive: true });
  const UF = path.join(dir, 'users.json');
  let users = {};
  try { users = JSON.parse(fs.readFileSync(UF, 'utf8')); } catch {}
  const flush = () => { const t = UF + '.tmp'; fs.writeFileSync(t, JSON.stringify(users)); fs.renameSync(t, UF); };
  const tries = new Map();
  store = {
    kind: 'file', ready: true,
    async get(n) { return users[n] || null; },
    async create(n, u) { if (users[n]) return false; users[n] = u; flush(); return true; },
    async put(n, u) { users[n] = u; flush(); },
    async limited(ip) { const now = Date.now(), a = (tries.get(ip) || []).filter((t) => now - t < 6e5); tries.set(ip, a); return a.length >= 10; },
    async strike(ip) { tries.set(ip, [...(tries.get(ip) || []), Date.now()]); },
    secret: () => {
      const f = path.join(dir, 'secret.txt');
      try { return fs.readFileSync(f, 'utf8').trim(); } catch { const s = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, s); return s; }
    },
  };
}
const SECRET = process.env.SECRET || store.secret();
const TRY_HOSTS = ['dog.ceo','catfact.ninja','randomfox.ca','api.open-meteo.com','restcountries.com','api.dictionaryapi.dev','api.github.com','ipwho.is','api.agify.io','api.coingecko.com','open.er-api.com','v2.jokeapi.dev','icanhazdadjoke.com','api.chucknorris.io','api.adviceslip.com','uselessfacts.jsph.pl','opentdb.com','pokeapi.co','api.jikan.moe','www.themealdb.com','api.wheretheiss.at','api.aladhan.com','api.alquran.cloud','api.mymemory.translated.net','en.wikipedia.org','randomuser.me','date.nager.at','api.kanye.rest','jsonplaceholder.typicode.com'];
const NO_DB = 'Database not connected yet. Vercel: Storage -> Create Upstash Redis -> connect to this project -> Redeploy.';

// ---------- sessions / passwords ----------
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const token = (name) => { const p = `${name}.${Date.now() + 30 * 864e5}`; return `${p}.${sign(p)}`; };
async function who(req) {
  if (!store.ready) return null;
  const c = (req.headers.cookie || '').split(/;\s*/).find((x) => x.startsWith('rz='));
  if (!c) return null;
  const [n, exp, sig] = c.slice(3).split('.');
  if (!n || !sig || Number(exp) < Date.now()) return null;
  const good = Buffer.from(sign(`${n}.${exp}`)), got = Buffer.from(sig);
  if (good.length !== got.length || !crypto.timingSafeEqual(good, got)) return null;
  const u = await store.get(n);
  return u ? { n, u } : null;
}
const hashPw = (pw, salt = crypto.randomBytes(16)) => `${salt.toString('hex')}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
function checkPw(pw, stored) {
  const [s, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const send = (res, code, body, headers = {}) => {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  res.writeHead(code, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};
const readBody = async (req) => {
  if (req.body && typeof req.body === 'object') return req.body; // some runtimes pre-parse
  return new Promise((ok, no) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 20000) { req.destroy(); no(new Error('too big')); } });
    req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch { ok({}); } });
  });
};
const pub = (n, u) => ({ name: n, favs: u.favs || [] });

async function handle(req, res, route) {
  // route is passed explicitly by the Vercel api/*.js files, so we never depend on how Vercel rewrites req.url
  let url = route || req.url.split('?')[0];
  if (!route && (url === '/api/index' || url.startsWith('/api/index/'))) url = url.slice(10) || '/';
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  const cookie = (v, age) => ({ 'Set-Cookie': `rz=${v}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${secure}` });
  try {
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      const html = getPage((await who(req)) ? 'index.html' : 'login.html'); // login first: no session = no site
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    if (url === '/health' || url === '/api/health') return send(res, 200, { ok: true, storage: store.kind, node: process.version, vercel: !!process.env.VERCEL });
    if (url === '/api/me') { const s = await who(req); return send(res, 200, { user: s ? pub(s.n, s.u) : null }); }

    if (req.method === 'POST' && (url === '/api/signup' || url === '/api/login')) {
      if (!store.ready) return send(res, 503, { error: NO_DB });
      if (await store.limited(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 10 minutes.' });
      const { username = '', password = '' } = await readBody(req);
      const name = String(username).trim().toLowerCase();
      if (!/^[a-z0-9_]{3,20}$/.test(name)) return send(res, 400, { error: 'Username: 3-20 letters, numbers or _' });
      if (typeof password !== 'string' || password.length < 6 || password.length > 100) return send(res, 400, { error: 'Password must be 6+ characters' });
      let u;
      if (url === '/api/signup') {
        u = { pw: hashPw(password), favs: [], created: Date.now() };
        if (!(await store.create(name, u))) { await store.strike(ip); return send(res, 409, { error: 'Username already taken' }); }
        await store.strike(ip);
      } else {
        u = await store.get(name);
        if (!u || !checkPw(password, u.pw)) { await store.strike(ip); return send(res, 401, { error: 'Wrong username or password' }); }
      }
      return send(res, 200, { user: pub(name, u) }, cookie(token(name), 30 * 86400));
    }
    if (req.method === 'POST' && url === '/api/logout') return send(res, 200, { ok: true }, cookie('', 0));

    if (req.method === 'PUT' && url === '/api/favs') {
      if (!store.ready) return send(res, 503, { error: NO_DB });
      const s = await who(req);
      if (!s) return send(res, 401, { error: 'Login required' });
      const { favs } = await readBody(req);
      if (!Array.isArray(favs) || favs.length > 500) return send(res, 400, { error: 'Bad data' });
      s.u.favs = favs.filter((x) => typeof x === 'string' && x.length <= 80);
      await store.put(s.n, s.u);
      return send(res, 200, { favs: s.u.favs });
    }
    if (req.method === 'GET' && url === '/api/try') { // allow-listed proxy so "Try live" works even when an API blocks browsers (CORS)
      const s = await who(req);
      if (!s) return send(res, 401, { error: 'Login required' });
      let t; try { t = new URL(new URL(req.url, 'http://x').searchParams.get('u')); } catch { return send(res, 400, { error: 'Bad url' }); }
      if (t.protocol !== 'https:' || !TRY_HOSTS.includes(t.hostname)) return send(res, 400, { error: 'API not allowed' });
      const r = await fetch(t, { headers: { Accept: 'application/json', 'User-Agent': 'rizo-api-store' }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
      const body = (await r.text()).slice(0, 500000);
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(body);
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e.message);
    send(res, 500, { error: 'Server error' });
  }
}
module.exports = async (req, res, route) => {
  try { await handle(req, res, route); }
  catch (e) { console.error(e && e.message); try { if (!res.headersSent) res.writeHead(500); res.end(); } catch {} }
};
