'use strict';
// Zero-dependency web server: serves the page in /public and a JSON API.
//   POST /api/league  { leagueId, year, espnS2?, swid? }  -> computed stats
//   GET  /api/demo                                       -> stats for a sample league
const http = require('http');
const fs = require('fs');
const path = require('path');
const { fetchLeague } = require('./lib/espn');
const { computeAll } = require('./lib/stats');
const { demoLeague } = require('./lib/mock');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(__dirname, 'public');
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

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
      const key = `${leagueId}:${year}:${body.espnS2 ? 'auth' : 'public'}`;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < CACHE_MS && !body.refresh) return send(res, 200, hit.data);
      const raw = await fetchLeague({ leagueId, year, espnS2: body.espnS2, swid: body.swid });
      const data = computeAll(raw);
      cache.set(key, { at: Date.now(), data });
      return send(res, 200, data);
    }
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });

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
