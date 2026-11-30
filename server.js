'use strict';
// RIZO API STORE server — no dependencies, Node 18+. Run: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || process.env.SERVER_PORT || 3000;
const DIR = path.join(__dirname, 'data'), UF = path.join(DIR, 'users.json');
fs.mkdirSync(DIR, { recursive: true });

let users = {};
try { users = JSON.parse(fs.readFileSync(UF, 'utf8')); } catch {}
const save = () => { const t = UF + '.tmp'; fs.writeFileSync(t, JSON.stringify(users)); fs.renameSync(t, UF); };

let SECRET = process.env.SECRET;
if (!SECRET) {
  const f = path.join(DIR, 'secret.txt');
  try { SECRET = fs.readFileSync(f, 'utf8').trim(); } catch { SECRET = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, SECRET); }
}
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const token = (name) => { const p = `${name}.${Date.now() + 30 * 864e5}`; return `${p}.${sign(p)}`; };

function who(req) {
  const c = (req.headers.cookie || '').split(/;\s*/).find((x) => x.startsWith('rz='));
  if (!c) return null;
  const [n, exp, sig] = c.slice(3).split('.');
  if (!n || !sig || Number(exp) < Date.now()) return null;
  const good = Buffer.from(sign(`${n}.${exp}`)), got = Buffer.from(sig);
  if (good.length !== got.length || !crypto.timingSafeEqual(good, got)) return null;
  return users[n] ? n : null;
}

const hashPw = (pw, salt = crypto.randomBytes(16)) => `${salt.toString('hex')}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
function checkPw(pw, stored) {
  const [s, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const tries = new Map(); // simple per-IP brute-force limiter
const limited = (ip) => { const now = Date.now(), a = (tries.get(ip) || []).filter((t) => now - t < 6e5); tries.set(ip, a); return a.length >= 10; };
const strike = (ip) => tries.set(ip, [...(tries.get(ip) || []), Date.now()]);

const send = (res, code, body, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((ok, no) => {
  let d = '';
  req.on('data', (c) => { d += c; if (d.length > 20000) { req.destroy(); no(new Error('too big')); } });
  req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch { ok({}); } });
});
const publicUser = (n) => ({ name: n, favs: users[n].favs || [] });

http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  const cookie = (v, age) => ({ 'Set-Cookie': `rz=${v}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${secure}` });
  try {
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      const page = who(req) ? 'index.html' : 'login.html'; // login first: no session = no site
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', page)));
    }
    if (url === '/health') return send(res, 200, { ok: true, users: Object.keys(users).length });
    if (url === '/api/me') { const n = who(req); return send(res, 200, { user: n ? publicUser(n) : null }); }

    if (req.method === 'POST' && (url === '/api/signup' || url === '/api/login')) {
      if (limited(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 10 minutes.' });
      const { username = '', password = '' } = await readBody(req);
      const name = String(username).trim().toLowerCase();
      if (!/^[a-z0-9_]{3,20}$/.test(name)) return send(res, 400, { error: 'Username: 3-20 letters, numbers or _' });
      if (typeof password !== 'string' || password.length < 6 || password.length > 100) return send(res, 400, { error: 'Password must be 6+ characters' });
      if (url === '/api/signup') {
        if (users[name]) { strike(ip); return send(res, 409, { error: 'Username already taken' }); }
        users[name] = { pw: hashPw(password), favs: [], created: Date.now() };
        save(); strike(ip);
      } else if (!users[name] || !checkPw(password, users[name].pw)) {
        strike(ip); return send(res, 401, { error: 'Wrong username or password' });
      }
      return send(res, 200, { user: publicUser(name) }, cookie(token(name), 30 * 86400));
    }
    if (req.method === 'POST' && url === '/api/logout') return send(res, 200, { ok: true }, cookie('', 0));

    if (req.method === 'PUT' && url === '/api/favs') {
      const n = who(req);
      if (!n) return send(res, 401, { error: 'Login required' });
      const { favs } = await readBody(req);
      if (!Array.isArray(favs) || favs.length > 500) return send(res, 400, { error: 'Bad data' });
      users[n].favs = favs.filter((x) => typeof x === 'string' && x.length <= 80);
      save();
      return send(res, 200, { favs: users[n].favs });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e.message);
    send(res, 500, { error: 'Server error' });
  }
}).listen(PORT, () => console.log(`RIZO API STORE running on port ${PORT}`));
