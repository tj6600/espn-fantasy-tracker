'use strict';
// Zero-dependency web server: serves the page in /public and a JSON API.
//   POST /api/league  { leagueId, year, espnS2?, swid? }  -> computed stats
//   GET  /api/demo                                       -> stats for a sample league
//   GET  /api/demo?asOf=13&live=1                        -> the same league before week 14 ends
//   POST /api/handoff        { espnS2, swid } -> { token }  one-time code for "Connect my phone"
//   POST /api/handoff/claim  { token }        -> { espnS2, swid } (once, within 5 minutes)
// Yahoo (needs YAHOO_CLIENT_ID / YAHOO_CLIENT_SECRET, see README):
//   GET  /auth/yahoo/login, /auth/yahoo/callback   Sign in with Yahoo (OAuth 2.0)
//   POST /api/yahoo/code     { code }   finish sign-in when the redirect is "oob" (local testing)
//   POST /api/yahoo/logout
//   GET  /api/yahoo/status                -> { configured, oob, signedIn }
//   GET  /api/yahoo/leagues?year=YYYY     -> the signed-in person's football leagues
//   POST /api/yahoo/league   { leagueId, year } -> computed stats
//   GET  /api/yahoo/raw?path=…            what Yahoo returns for one API path (troubleshooting)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchLeague } = require('./lib/espn');
const { computeAll } = require('./lib/stats');
const { demoLeague, asOfWeek } = require('./lib/mock');
const yahoo = require('./lib/yahoo');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(__dirname, 'public');
const CACHE_MS = 10 * 60 * 1000;

// Hosting: the site owner's ESPN sign-in can be kept in the host's secret settings
// (environment variables ESPN_S2 and SWID). It's only used for the league IDs listed
// in HOME_LEAGUES (comma-separated), so nobody can use the owner's account to read
// other leagues. Visitors can still paste their own cookies for any league.
const HOME_LEAGUES = new Set(String(process.env.HOME_LEAGUES || '').split(',').map((x) => x.trim()).filter(Boolean));
const OWNER_AUTH = process.env.ESPN_S2 && process.env.SWID ? { espnS2: process.env.ESPN_S2, swid: process.env.SWID } : null;
const cache = new Map();

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

// "Connect my phone": a signed-in computer hands its ESPN sign-in to a phone through a
// random one-time code. Codes live only in memory, work once, and expire in 5 minutes.
const HANDOFF_MS = 5 * 60 * 1000;
const handoffs = new Map();
function sweepHandoffs() { const now = Date.now(); for (const [k, v] of handoffs) if (v.expires < now) handoffs.delete(k); }
const sameSite = (req) => { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

let demoCache = null;
const demoAsOf = new Map();

// ---------- Yahoo sign-in ----------
// The browser holds the Yahoo refresh token in an encrypted HttpOnly cookie that only
// this server can read. Access tokens (1 hour) are kept in memory and refreshed as needed.
const YCOOKIE = 'yahoo_session';
const YSTATE = 'yahoo_state';
const accessTokens = new Map(); // refresh token -> { accessToken, expiresAt, refreshToken }
const refreshing = new Map(); // refresh token -> pending refresh
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const isHttps = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || !!req.socket.encrypted;
const siteOrigin = (req) => `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;
const yahooRedirect = (req) => yahoo.config().redirectUri || `${siteOrigin(req)}/auth/yahoo/callback`;
function addCookie(res, req, name, value, maxAgeSec) {
  const c = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps(req) ? '; Secure' : ''}`;
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, c) : c);
}
function saveYahooSession(res, req, tokens) {
  accessTokens.set(tokens.refreshToken, tokens);
  addCookie(res, req, YCOOKIE, yahoo.seal({ r: tokens.refreshToken, g: tokens.guid }), 90 * 24 * 3600);
}
function yahooCtx(req, res) {
  const s = yahoo.unseal(cookies(req)[YCOOKIE]);
  if (!s?.r) throw Object.assign(new Error('Sign in with Yahoo first.'), { status: 401 });
  return {
    session: s,
    async getToken(force) {
      const cur = accessTokens.get(s.r);
      if (!force && cur && cur.expiresAt > Date.now()) return cur.accessToken;
      if (!refreshing.has(s.r)) {
        refreshing.set(s.r, yahoo.refreshTokens(s.r, yahooRedirect(req)).finally(() => setTimeout(() => refreshing.delete(s.r), 5000)));
      }
      let t;
      try { t = await refreshing.get(s.r); } catch (e) {
        addCookie(res, req, YCOOKIE, '', 0);
        throw Object.assign(new Error('Your Yahoo sign-in expired. Sign in with Yahoo again.'), { status: 401 });
      }
      const next = { ...t, refreshToken: t.refreshToken || s.r, guid: t.guid || s.g };
      accessTokens.set(s.r, next);
      if (next.refreshToken !== s.r) { saveYahooSession(res, req, next); s.r = next.refreshToken; }
      return next.accessToken;
    },
  };
}
const yahooYear = (y) => { const n = Number(y) || new Date().getFullYear(); return n >= 2010 && n <= 2100 ? n : new Date().getFullYear(); };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/handoff' && req.method === 'POST') {
      if (!sameSite(req)) return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req);
      const espnS2 = String(body.espnS2 || '').trim(), swid = String(body.swid || '').trim();
      if (!espnS2 || !swid) return send(res, 400, { error: 'Connect ESPN on this device first.' });
      sweepHandoffs();
      if (handoffs.size > 500) return send(res, 429, { error: 'Too many open codes, try again in a few minutes.' });
      const token = crypto.randomBytes(18).toString('base64url');
      handoffs.set(token, { espnS2, swid, expires: Date.now() + HANDOFF_MS });
      return send(res, 200, { token, expiresInSec: HANDOFF_MS / 1000 });
    }
    if (url.pathname === '/api/handoff/claim' && req.method === 'POST') {
      if (!sameSite(req)) return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req);
      sweepHandoffs();
      const h = handoffs.get(String(body.token || ''));
      if (!h) return send(res, 404, { error: 'This code expired or was already used. Make a new one on your computer.' });
      handoffs.delete(String(body.token));
      return send(res, 200, { espnS2: h.espnS2, swid: h.swid });
    }
    // ---------- Yahoo ----------
    if (url.pathname === '/auth/yahoo/login') {
      if (!yahoo.configured()) return send(res, 503, 'Yahoo sign-in is not set up on this site yet (YAHOO_CLIENT_ID / YAHOO_CLIENT_SECRET).', 'text/plain; charset=utf-8');
      const state = crypto.randomBytes(16).toString('base64url');
      addCookie(res, req, YSTATE, state, 600);
      res.writeHead(302, { Location: yahoo.authorizeUrl(yahooRedirect(req), state), 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/auth/yahoo/callback') {
      const back = (q) => { res.writeHead(302, { Location: `/?source=yahoo${q}`, 'Cache-Control': 'no-store' }); res.end(); };
      addCookie(res, req, YSTATE, '', 0);
      if (url.searchParams.get('error')) return back(`&yahooError=${encodeURIComponent(url.searchParams.get('error_description') || url.searchParams.get('error'))}`);
      const code = url.searchParams.get('code');
      if (!code || !url.searchParams.get('state') || url.searchParams.get('state') !== cookies(req)[YSTATE]) return back(`&yahooError=${encodeURIComponent('Sign-in link expired. Try again.')}`);
      try {
        saveYahooSession(res, req, await yahoo.exchangeCode(code, yahooRedirect(req)));
        return back('&yahoo=connected');
      } catch (e) {
        return back(`&yahooError=${encodeURIComponent(e.message)}`);
      }
    }
    if (url.pathname === '/api/yahoo/code' && req.method === 'POST') {
      if (!sameSite(req)) return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req);
      const code = String(body.code || '').trim();
      if (!code) return send(res, 400, { error: 'Paste the code Yahoo showed you.' });
      saveYahooSession(res, req, await yahoo.exchangeCode(code, yahooRedirect(req)));
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/yahoo/logout' && req.method === 'POST') {
      const s = yahoo.unseal(cookies(req)[YCOOKIE]);
      if (s?.r) accessTokens.delete(s.r);
      addCookie(res, req, YCOOKIE, '', 0);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/yahoo/status') {
      return send(res, 200, { configured: yahoo.configured(), oob: yahooRedirect(req) === 'oob', signedIn: !!yahoo.unseal(cookies(req)[YCOOKIE])?.r });
    }
    if (url.pathname === '/api/yahoo/leagues') {
      const ctx = yahooCtx(req, res);
      return send(res, 200, { leagues: await yahoo.listLeagues(ctx, yahooYear(url.searchParams.get('year'))) });
    }
    if (url.pathname === '/api/yahoo/raw') {
      // Troubleshooting: what Yahoo sends for one API path, read with the visitor's own sign-in.
      // e.g. /api/yahoo/raw?path=league/461.l.12345/scoreboard;week=1
      const p = String(url.searchParams.get('path') || '');
      if (!/^[\w.;=,/-]+$/.test(p) || p.includes('..')) return send(res, 400, { error: 'Give a Yahoo API path, like league/461.l.12345/settings' });
      const ctx = yahooCtx(req, res);
      return send(res, 200, { raw: await yahoo.yget(ctx, p, { raw: true }), flat: await yahoo.yget(ctx, p) });
    }
    if (url.pathname === '/api/yahoo/league' && req.method === 'POST') {
      const body = await readBody(req);
      const year = yahooYear(body.year);
      if (!yahoo.parseLeagueInput(body.leagueId)) return send(res, 400, { error: 'Yahoo league ID should be the number after /f1/ in your Yahoo league URL.' });
      const ctx = yahooCtx(req, res);
      // Cached per Yahoo account, so one person's sign-in never serves another person's league
      const who = ctx.session.g || crypto.createHash('sha256').update(ctx.session.r).digest('hex').slice(0, 16);
      const key = `yahoo:${String(body.leagueId).trim()}:${year}:${who}`;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < CACHE_MS && !body.refresh) return send(res, 200, hit.data);
      const raw = await yahoo.fetchYahooLeague(ctx, { leagueId: body.leagueId, year });
      const data = computeAll(raw);
      cache.set(key, { at: Date.now(), data });
      return send(res, 200, data);
    }

    if (url.pathname === '/api/config') {
      // Lets the page open straight to the home league
      return send(res, 200, { homeLeagues: [...HOME_LEAGUES] });
    }
    if (url.pathname === '/api/demo') {
      // asOf: the demo as it looked partway through the season (for the playoff picture)
      const asOf = Math.floor(Number(url.searchParams.get('asOf')));
      if (asOf >= 1 && asOf <= 13) {
        const live = url.searchParams.get('live') === '1';
        const key = `${asOf}:${live}`;
        if (!demoAsOf.has(key)) demoAsOf.set(key, computeAll(asOfWeek(demoLeague(), asOf, { live })));
        return send(res, 200, demoAsOf.get(key));
      }
      demoCache = demoCache || computeAll(demoLeague());
      return send(res, 200, demoCache);
    }
    if (url.pathname === '/api/league' && req.method === 'POST') {
      const body = await readBody(req);
      const leagueId = String(body.leagueId || '').trim();
      const year = Number(body.year) || new Date().getFullYear();
      if (!/^\d{1,12}$/.test(leagueId)) return send(res, 400, { error: 'League ID should be the number after leagueId= in your ESPN league URL.' });
      if (year < 2018) return send(res, 400, { error: 'ESPN only serves this level of detail for 2018 and later seasons.' });
      if (!(body.espnS2 && body.swid) && OWNER_AUTH && HOME_LEAGUES.has(leagueId)) { body.espnS2 = OWNER_AUTH.espnS2; body.swid = OWNER_AUTH.swid; }
      const key = `${leagueId}:${year}:${body.espnS2 ? 'auth' : 'public'}`;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < CACHE_MS && !body.refresh) return send(res, 200, hit.data);
      const raw = await fetchLeague({ leagueId, year, espnS2: body.espnS2, swid: body.swid });
      const data = computeAll(raw);
      cache.set(key, { at: Date.now(), data });
      return send(res, 200, data);
    }
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });

    // The trade builder's and playoff picture's code is shared with the server
    if (url.pathname === '/trade-eval.js' || url.pathname === '/playoffs.js') {
      return fs.readFile(path.join(__dirname, 'lib', url.pathname.slice(1)), (err, buf) => (err ? send(res, 404, 'Not found', 'text/plain') : send(res, 200, buf, TYPES['.js'])));
    }
    // Static files
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC)) return send(res, 403, 'Forbidden', 'text/plain');
    fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, 'Not found', 'text/plain');
      send(res, 200, buf, TYPES[path.extname(file)] || 'application/octet-stream');
    });
  } catch (e) {
    if (!(e.status >= 400 && e.status < 500)) console.error(e);
    send(res, e.status && e.status < 600 ? e.status : 500, { error: e.message || 'Something went wrong' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Fantasy league stats running at http://localhost:${PORT}`));
}
module.exports = server;
