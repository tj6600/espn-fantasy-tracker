'use strict';
// Zero-dependency web server: serves the page in /public and a JSON API.
//   POST /api/league  { leagueId, year, espnS2?, swid? }  -> computed stats
//   GET  /api/demo                                       -> stats for a sample league
//   POST /api/handoff        { espnS2, swid } -> { token }  one-time code for "Connect my phone"
//   POST /api/handoff/claim  { token }        -> { espnS2, swid } (once, within 5 minutes)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchLeague } = require('./lib/espn');
const { computeAll } = require('./lib/stats');
const { demoLeague } = require('./lib/mock');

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
    if (url.pathname === '/api/config') {
      // Lets the page open straight to the home league
      return send(res, 200, { homeLeagues: [...HOME_LEAGUES] });
    }
    if (url.pathname === '/api/demo') {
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

    // The trade builder's valuation code is shared with the server
    if (url.pathname === '/trade-eval.js') {
      return fs.readFile(path.join(__dirname, 'lib', 'trade-eval.js'), (err, buf) => (err ? send(res, 404, 'Not found', 'text/plain') : send(res, 200, buf, TYPES['.js'])));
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
    console.error(e);
    send(res, e.status && e.status < 600 ? e.status : 500, { error: e.message || 'Something went wrong' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Fantasy league stats running at http://localhost:${PORT}`));
}
module.exports = server;
