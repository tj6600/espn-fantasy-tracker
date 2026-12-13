'use strict';
// Yahoo Fantasy football support.
//
// Yahoo has an official API (fantasysports.yahooapis.com) behind OAuth 2.0 sign-in.
// This file does two things:
//   1. Sign-in helpers: build the Yahoo login link, swap the returned code for tokens,
//      refresh the 1-hour access token.
//   2. fetchYahooLeague(): reads a Yahoo league and rebuilds it in the same shape
//      lib/espn.js returns, so lib/stats.js computes every stat unchanged.
//
// Yahoo's JSON is awkward (lists come as objects keyed "0","1",…,"count"; a resource's
// fields come as an array of one-key objects), so everything goes through yflat() first.

const crypto = require('crypto');
const { DEFAULT_ELIGIBLE } = require('./stats');

const API = 'https://fantasysports.yahooapis.com/fantasy/v2';
const AUTH = 'https://api.login.yahoo.com/oauth2';

class YahooError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// ---------------------------------------------------------------------------
// Sign-in (OAuth 2.0 authorization code flow)
// ---------------------------------------------------------------------------
const config = () => ({
  clientId: process.env.YAHOO_CLIENT_ID || '',
  clientSecret: process.env.YAHOO_CLIENT_SECRET || '',
  redirectUri: process.env.YAHOO_REDIRECT_URI || '', // empty = <this site>/auth/yahoo/callback; "oob" = copy/paste code
});
const configured = () => !!(config().clientId && config().clientSecret);

function authorizeUrl(redirectUri, state) {
  const u = new URL(`${AUTH}/request_auth`);
  u.searchParams.set('client_id', config().clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('language', 'en-us');
  if (state) u.searchParams.set('state', state);
  return u.toString();
}

async function tokenRequest(params) {
  const { clientId, clientSecret } = config();
  let res;
  try {
    res = await fetch(`${AUTH}/get_token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
    });
  } catch (e) {
    throw new YahooError(`Could not reach Yahoo sign-in (${e.message})`, 502);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const why = data.error_description || data.error || `HTTP ${res.status}`;
    throw new YahooError(`Yahoo sign-in failed: ${why}`, 401);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 60 * 1000,
    guid: data.xoauth_yahoo_guid || null,
  };
}
const exchangeCode = (code, redirectUri) => tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
const refreshTokens = (refreshToken, redirectUri) => tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, redirect_uri: redirectUri || 'oob' });

// The browser keeps the sign-in in an encrypted, HttpOnly cookie that only this server
// can read. Short-lived access tokens are kept in memory and refreshed as needed.
function sealKey() {
  const secret = process.env.SESSION_SECRET || config().clientSecret || 'dev-only-secret';
  return crypto.createHash('sha256').update(`yahoo-session:${secret}`).digest();
}
function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}
function unseal(str) {
  try {
    const buf = Buffer.from(String(str), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', sealKey(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Yahoo JSON -> plain objects
// ---------------------------------------------------------------------------
const isNum = (k) => /^\d+$/.test(k);
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const oneKey = (x) => (isObj(x) && Object.keys(x).length === 1 ? Object.keys(x)[0] : null);

function yflat(node) {
  if (Array.isArray(node)) {
    const items = node.filter((x) => !(Array.isArray(x) && x.length === 0));
    // [{stat:…},{stat:…}] -> list
    const k = items.length > 1 ? oneKey(items[0]) : null;
    if (k && items.every((x) => oneKey(x) === k)) return items.map((x) => yflat(x[k]));
    // [ [{a},{b}], {c} ] -> {a, b, c}
    const out = {};
    for (const it of items) {
      const v = yflat(it);
      if (isObj(v)) Object.assign(out, v);
    }
    return out;
  }
  if (!isObj(node)) return node;
  const keys = Object.keys(node);
  if (keys.length === 1 && keys[0] === 'count') return []; // empty list
  if (keys.some(isNum)) {
    const nums = keys.filter(isNum).sort((a, b) => a - b);
    const unwrap = (v) => (oneKey(v) ? yflat(v[oneKey(v)]) : yflat(v));
    // {"0":{team:…},"1":{team:…},"count":2} -> [team, team]
    if ('count' in node) return nums.map((n) => unwrap(node[n]));
    // {"week":"1","0":{matchups:…}} -> {week, matchups}
    const out = {};
    for (const k2 of keys) if (!isNum(k2)) out[k2] = yflat(node[k2]);
    for (const n of nums) { const v = yflat(node[n]); if (isObj(v)) Object.assign(out, v); }
    return out;
  }
  const out = {};
  for (const k2 of keys) out[k2] = yflat(node[k2]);
  return out;
}
// A field that's a list when there are several and a bare object when there's one
function many(v, key) {
  if (v == null) return [];
  if (Array.isArray(v)) return v;
  if (isObj(v) && key && key in v && Object.keys(v).length === 1) return [v[key]];
  return [v];
}
const num = (x) => (x == null || x === '' ? null : Number(x));
const idFromKey = (key, marker) => { const m = String(key || '').match(new RegExp(`\\.${marker}\\.(\\d+)$`)); return m ? Number(m[1]) : null; };

// ---------------------------------------------------------------------------
// Positions: Yahoo names -> ESPN slot/position ids used by stats.js
// ---------------------------------------------------------------------------
const SLOT = {
  QB: 0, RB: 2, 'W/R': 3, WR: 4, 'W/T': 5, TE: 6, 'Q/W/R/T': 7, 'W/R/T': 23,
  DT: 8, DE: 9, LB: 10, DL: 11, CB: 12, S: 13, DB: 14, D: 15, DEF: 16, K: 17, P: 18,
  BN: 20, IR: 21, 'IR+': 21, NA: 21,
};
const POS = { QB: 1, RB: 2, WR: 3, TE: 4, K: 5, P: 7, DT: 9, DE: 10, DL: 10, LB: 11, CB: 12, DB: 12, S: 13, DEF: 16 };

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------
async function yget(ctx, path, { tries = 3, raw = false } = {}) {
  const url = `${API}/${path}${path.includes('?') ? '&' : '?'}format=json`;
  let lastStatus = 0;
  for (let attempt = 1; ; attempt++) {
    const token = await ctx.getToken(lastStatus === 401);
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': 'fantasy-league-stats/1.0' } });
    } catch (e) {
      if (attempt < tries) { await sleep(500 * attempt); continue; }
      throw new YahooError(`Could not reach Yahoo (${e.message})`, 502);
    }
    ctx.calls = (ctx.calls || 0) + 1;
    lastStatus = res.status;
    const text = await res.text();
    if (res.ok) {
      try { const j = JSON.parse(text); return raw ? j : yflat(j.fantasy_content); } catch { throw new YahooError('Yahoo sent something that was not league data.', 502); }
    }
    const msg = (() => { try { const j = JSON.parse(text); return j.error?.description || j.error?.message || ''; } catch { return (text.match(/<description>([^<]*)</) || [])[1] || ''; } })();
    if (res.status === 401 && attempt < 2) continue; // token expired: refresh once
    if ((res.status === 999 || res.status === 429 || res.status >= 500) && attempt < tries) { await sleep(1500 * attempt); continue; }
    if (res.status === 401) throw new YahooError('Yahoo sign-in expired. Sign in with Yahoo again.', 401);
    if (res.status === 999 || res.status === 429) throw new YahooError('Yahoo is limiting requests right now. Wait a minute and try again.', 429);
    const e = new YahooError(msg ? `Yahoo: ${msg}` : `Yahoo returned HTTP ${res.status}`, res.status === 400 || res.status === 404 ? 404 : 502);
    e.yahooStatus = res.status;
    throw e;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  }));
  return out;
}

async function gameKeyFor(ctx, year) {
  const fc = await yget(ctx, `games;game_codes=nfl;seasons=${year}`);
  const g = many(fc.games, 'game')[0];
  if (!g?.game_key) throw new YahooError(`Yahoo has no NFL fantasy game for the ${year} season.`, 404);
  return String(g.game_key);
}

// The signed-in person's football leagues for a season
async function listLeagues(ctx, year) {
  const fc = await yget(ctx, `users;use_login=1/games;game_codes=nfl;seasons=${year}/leagues`);
  const user = many(fc.users, 'user')[0] || {};
  const out = [];
  for (const g of many(user.games, 'game')) {
    for (const l of many(g.leagues, 'league')) {
      if (!l?.league_key) continue;
      out.push({ leagueId: String(l.league_id), leagueKey: l.league_key, name: l.name, season: num(l.season), numTeams: num(l.num_teams), url: l.url || null });
    }
  }
  return out;
}

// Accepts "123456", "461.l.123456", or a league URL like .../f1/123456
function parseLeagueInput(input) {
  const s = String(input || '').trim();
  let m = s.match(/^(\d+)\.l\.(\d+)$/);
  if (m) return { gameKey: m[1], leagueId: m[2] };
  m = s.match(/\/f1\/(\d+)/) || s.match(/^(\d{1,12})$/);
  if (m) return { gameKey: null, leagueId: m[1] };
  return null;
}

// ---------------------------------------------------------------------------
// Player conversion
// ---------------------------------------------------------------------------
function makeRegistry(year) {
  const players = {}; // id -> { player (ESPN-shaped), pts: {week: points} }
  const proTeams = {}; // abbr -> { id, abbrev, byeWeek }
  const proTeamId = (abbr) => {
    if (!abbr) return null;
    const k = String(abbr).toUpperCase();
    if (!proTeams[k]) proTeams[k] = { id: Object.keys(proTeams).length + 1, abbrev: k, byeWeek: null };
    return proTeams[k].id;
  };
  const add = (yp) => {
    const id = num(yp.player_id) ?? idFromKey(yp.player_key, 'p');
    if (id == null) return null;
    const posName = String(yp.primary_position || yp.display_position || '').split(',')[0].trim();
    const posId = POS[posName] ?? null;
    const elig = many(yp.eligible_positions, 'position').map((x) => (isObj(x) ? x.position : x)).map((p) => SLOT[p]).filter((x) => x != null);
    const eligibleSlots = [...new Set([...(DEFAULT_ELIGIBLE[posId] || []), ...elig, 20, 21])];
    const team = proTeamId(yp.editorial_team_abbr);
    const bye = num(yp.bye_weeks?.week);
    if (team && bye) proTeams[String(yp.editorial_team_abbr).toUpperCase()].byeWeek = bye;
    const cur = players[id] || { pts: {} };
    cur.player = {
      id,
      fullName: yp.name?.full || cur.player?.fullName || `Player ${id}`,
      defaultPositionId: posId ?? cur.player?.defaultPositionId,
      proTeamId: team ?? cur.player?.proTeamId,
      eligibleSlots: eligibleSlots.length > 2 ? eligibleSlots : (cur.player?.eligibleSlots || eligibleSlots),
    };
    cur.key = yp.player_key || cur.key;
    players[id] = cur;
    return id;
  };
  const setPts = (id, week, yp) => {
    const pp = yp.player_points;
    if (!pp || String(pp.coverage_type || 'week') !== 'week') return null;
    const w = num(pp.week) ?? week;
    const total = num(pp.total);
    if (total == null || Number.isNaN(total)) return null;
    players[id].pts[w] = total;
    return total;
  };
  // ESPN-shaped stats: actual weekly points, plus a stand-in projection (Yahoo's API
  // has no player projections): the player's average over his last 4 games before that week.
  const statsOf = (id) => {
    const p = players[id];
    const bye = proTeams[Object.keys(proTeams).find((k) => proTeams[k].id === p.player.proTeamId)]?.byeWeek;
    const weeks = Object.keys(p.pts).map(Number).sort((a, b) => a - b);
    const out = [];
    for (const w of weeks) out.push({ scoringPeriodId: w, seasonId: year, statSourceId: 0, statSplitTypeId: 1, appliedTotal: p.pts[w] });
    const maxW = weeks.length ? weeks[weeks.length - 1] + 1 : 0;
    for (let w = 2; w <= maxW; w++) {
      const prior = weeks.filter((x) => x < w && x !== bye).slice(-4).map((x) => p.pts[x]);
      if (prior.length) out.push({ scoringPeriodId: w, seasonId: year, statSourceId: 1, statSplitTypeId: 1, appliedTotal: Math.round((prior.reduce((a, b) => a + b, 0) / prior.length) * 10) / 10 });
    }
    return out;
  };
  const espnPlayer = (id) => ({ ...players[id].player, stats: statsOf(id) });
  return { players, proTeams, add, setPts, espnPlayer };
}

// ---------------------------------------------------------------------------
// Whole league
// ---------------------------------------------------------------------------
/**
 * ctx: { getToken(forceRefresh) -> access token }
 * Returns the same shape as lib/espn.js fetchLeague: { base, weeks, players, activity, proTeams, freeAgents, meta }
 */
async function fetchYahooLeague(ctx, { leagueId: input, year }) {
  const parsed = parseLeagueInput(input);
  if (!parsed) throw new YahooError('Yahoo league ID should be the number after /f1/ in your Yahoo league URL.', 400);
  const warnings = [];
  const diag = { source: 'yahoo' };
  const gameKey = parsed.gameKey || await gameKeyFor(ctx, year);
  const lk = `${gameKey}.l.${parsed.leagueId}`;
  diag.leagueKey = lk;
  const R = makeRegistry(year);

  let league;
  try {
    league = (await yget(ctx, `league/${lk}/settings`)).league;
  } catch (e) {
    if (e.yahooStatus === 400 || e.yahooStatus === 404 || e.status === 404) {
      throw new YahooError(`Couldn't open Yahoo league ${parsed.leagueId} for ${year}. Check the ID and season, and that you're a member of the league.`, 404);
    }
    throw e;
  }
  const S = league.settings || {};
  const startWeek = num(league.start_week) || 1;
  const endWeek = num(league.end_week) || 17;
  const curWeek = Math.min(num(league.current_week) || endWeek, endWeek);
  const finished = String(league.is_finished) === '1';
  const lastWeek = finished ? endWeek : curWeek;
  const playoffStart = num(S.playoff_start_week) || (String(S.uses_playoff) === '0' ? endWeek + 1 : endWeek - 2);
  const regCount = playoffStart - 1;
  const numTeams = num(league.num_teams) || 0;

  const slotCounts = {};
  for (const rp of many(S.roster_positions, 'roster_position')) {
    const slot = SLOT[rp.position];
    if (slot == null) continue;
    slotCounts[slot] = (slotCounts[slot] || 0) + (num(rp.count) || 1);
  }

  const [standingsFc, draftFc, weeksFc, rostersFc] = await Promise.all([
    yget(ctx, `league/${lk}/standings`),
    yget(ctx, `league/${lk}/draftresults`).catch((e) => { warnings.push(`Draft results unavailable: ${e.message}`); return null; }),
    yget(ctx, `game/${gameKey}/game_weeks`).catch(() => null),
    yget(ctx, `league/${lk}/teams/roster/players`).catch((e) => { warnings.push(`Current rosters unavailable: ${e.message}`); return null; }),
  ]);

  // Teams
  const teamsY = many(standingsFc.league?.standings?.teams, 'team');
  const members = [];
  const teams = teamsY.map((t) => {
    const id = num(t.team_id) ?? idFromKey(t.team_key, 't');
    const mgrs = many(t.managers, 'manager');
    const owners = mgrs.map((m, i) => {
      const mid = `${id}-${m.manager_id || m.guid || i}`;
      members.push({ id: mid, displayName: m.nickname && m.nickname !== '--hidden--' ? m.nickname : `Manager ${id}` });
      return mid;
    });
    const logo = many(t.team_logos, 'team_logo')[0];
    const st = t.team_standings || {};
    return {
      id, name: t.name, abbrev: (t.name || `T${id}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() || `T${id}`,
      owners, logo: logo?.url || null,
      playoffSeed: num(st.playoff_seed),
      rankCalculatedFinal: finished ? num(st.rank) : null,
      transactionCounter: { acquisitions: num(t.number_of_moves), trades: num(t.number_of_trades) },
      roster: { entries: [] },
    };
  });
  const teamById = Object.fromEntries(teams.map((t) => [t.id, t]));
  const teamIdOf = (key) => idFromKey(key, 't');

  // Current rosters
  for (const t of many(rostersFc?.league?.teams, 'team')) {
    const team = teamById[num(t.team_id) ?? teamIdOf(t.team_key)];
    if (!team) continue;
    for (const yp of many(t.roster?.players, 'player')) {
      const pid = R.add(yp);
      if (pid == null) continue;
      team.roster.entries.push({ playerId: pid, lineupSlotId: SLOT[yp.selected_position?.position] ?? 20, _pid: pid });
    }
  }

  // Week dates, to place transactions in weeks
  const weekDates = many(weeksFc?.game?.game_weeks, 'game_week').map((w) => ({ week: num(w.week), start: Date.parse(`${w.start}T00:00:00-05:00`), end: Date.parse(`${w.end}T23:59:59-05:00`) }))
    .filter((w) => w.week && !Number.isNaN(w.end)).sort((a, b) => a.week - b.week);
  const weekOfTime = (ms) => {
    if (!weekDates.length || !ms) return null;
    const w = weekDates.find((x) => ms <= x.end);
    return Math.max(startWeek, Math.min(w ? w.week : weekDates[weekDates.length - 1].week + 1, lastWeek + 1));
  };

  // Scoreboards (every played week plus the rest of the regular season) and weekly lineups
  const schedWeeks = [];
  for (let w = startWeek; w <= Math.max(lastWeek, Math.min(regCount, endWeek)); w++) schedWeeks.push(w);
  const playedWeeks = schedWeeks.filter((w) => w <= lastWeek);
  const schedule = [];
  const weeks = {};
  let rosterMode = 'league';
  const scoreboardFailed = new Set();
  await mapLimit(schedWeeks, 4, async (w) => {
    try {
      const fc = await yget(ctx, `league/${lk}/scoreboard;week=${w}`);
      for (const m of many(fc.league?.scoreboard?.matchups, 'matchup')) {
        const sides = many(m.teams, 'team');
        if (sides.length < 2) continue;
        const side = (t) => ({ teamId: num(t.team_id) ?? teamIdOf(t.team_key), totalPoints: num(t.team_points?.total) ?? 0 });
        const [home, away] = sides.map(side);
        const status = String(m.status || '');
        let winner = 'UNDECIDED';
        if (status === 'postevent') {
          if (String(m.is_tied) === '1') winner = 'TIE';
          else if (m.winner_team_key) winner = teamIdOf(m.winner_team_key) === home.teamId ? 'HOME' : 'AWAY';
          else winner = home.totalPoints > away.totalPoints ? 'HOME' : home.totalPoints < away.totalPoints ? 'AWAY' : 'TIE';
        }
        const playoff = String(m.is_playoffs) === '1' || w > regCount;
        const tier = !playoff ? 'NONE' : String(m.is_consolation) === '1' ? 'LOSERS_CONSOLATION_LADDER' : 'WINNERS_BRACKET';
        schedule.push({ id: `${w}-${home.teamId}-${away.teamId}`, matchupPeriodId: w, home, away, winner, playoffTierType: tier });
      }
    } catch (e) { scoreboardFailed.add(w); warnings.push(`Week ${w} scoreboard: ${e.message}`); }
  });
  await mapLimit(playedWeeks, 3, async (w) => {
    const entriesByTeam = {};
    const take = (t) => {
      const tid = num(t.team_id) ?? teamIdOf(t.team_key);
      entriesByTeam[tid] = many(t.roster?.players, 'player').map((yp) => {
        const pid = R.add(yp);
        if (pid == null) return null;
        const pts = R.setPts(pid, w, yp);
        return { playerId: pid, lineupSlotId: SLOT[yp.selected_position?.position] ?? 20, _pid: pid, _pts: pts ?? 0 };
      }).filter(Boolean);
    };
    try {
      if (rosterMode === 'league') {
        try {
          const fc = await yget(ctx, `league/${lk}/teams/roster;week=${w}/players/stats;type=week;week=${w}`);
          for (const t of many(fc.league?.teams, 'team')) take(t);
        } catch (e) {
          if (e.status === 401 || e.status === 429) throw e;
          rosterMode = 'team';
        }
      }
      if (rosterMode === 'team') {
        await mapLimit(teams, 3, async (team) => {
          const fc = await yget(ctx, `team/${lk}.t.${team.id}/roster;week=${w}/players/stats;type=week;week=${w}`);
          if (fc.team) take(fc.team);
        });
      }
    } catch (e) { warnings.push(`Week ${w} lineups: ${e.message}`); }
    weeks[w] = { entriesByTeam };
  });
  diag.rosterMode = rosterMode;

  // Draft
  const picks = many(draftFc?.league?.draft_results, 'draft_result').filter((d) => d.player_key).map((d) => {
    const overall = num(d.pick), round = num(d.round);
    return { overallPickNumber: overall, roundId: round, roundPickNumber: numTeams ? overall - (round - 1) * numTeams : overall,
      playerId: idFromKey(d.player_key, 'p'), teamId: teamIdOf(d.team_key), keeper: false, _key: d.player_key };
  });

  // Transactions: adds, drops, trades. Yahoo pages them, 25 at a time on some leagues.
  const txY = [];
  const seenTx = new Set();
  try {
    for (let start = 0, page = 0; page < 60; page++) {
      const fc = await yget(ctx, page === 0 ? `league/${lk}/transactions` : `league/${lk}/transactions;start=${start}`);
      const list = many(fc.league?.transactions, 'transaction');
      let fresh = 0;
      for (const t of list) { const k = t.transaction_key || t.transaction_id; if (!seenTx.has(k)) { seenTx.add(k); txY.push(t); fresh++; } }
      if (!fresh || list.length < 25) break;
      start += list.length;
    }
  } catch (e) {
    if (!txY.length) warnings.push(`Transactions unavailable: ${e.message}`);
  }
  const transactions = [];
  for (const t of txY) {
    if (t.status && String(t.status) !== 'successful') continue;
    const ms = (num(t.timestamp) || 0) * 1000;
    const sp = weekOfTime(ms) || startWeek;
    const items = [];
    let waiver = false;
    for (const yp of many(t.players, 'player')) {
      const pid = R.add(yp);
      const td = Array.isArray(yp.transaction_data) ? yp.transaction_data[0] : yp.transaction_data || {};
      if (pid == null || !td.type) continue;
      if (td.type === 'add') {
        if (td.source_type === 'waivers') waiver = true;
        items.push({ playerId: pid, fromTeamId: 0, toTeamId: teamIdOf(td.destination_team_key), type: 'ADD' });
      } else if (td.type === 'drop') {
        items.push({ playerId: pid, fromTeamId: teamIdOf(td.source_team_key), toTeamId: 0, type: 'DROP' });
      } else if (td.type === 'trade') {
        items.push({ playerId: pid, fromTeamId: teamIdOf(td.source_team_key), toTeamId: teamIdOf(td.destination_team_key), type: 'TRADE' });
      }
    }
    if (!items.length) continue;
    const id = `y${t.transaction_id || t.transaction_key}`;
    if (String(t.type) === 'trade') {
      transactions.push({ id, type: 'TRADE_ACCEPT', status: 'EXECUTED', scoringPeriodId: sp, teamId: teamIdOf(t.tradee_team_key) || items[0].toTeamId,
        proposedDate: ms, processDate: ms, items: items.filter((it) => it.type === 'TRADE') });
    } else {
      const teamId = items.find((it) => it.type === 'ADD')?.toTeamId || items.find((it) => it.type === 'DROP')?.fromTeamId;
      transactions.push({ id, type: waiver ? 'WAIVER' : 'FREEAGENT', status: 'EXECUTED', scoringPeriodId: sp, teamId,
        bidAmount: waiver ? (num(t.faab_bid) ?? null) : null, proposedDate: ms, processDate: ms, items: items.filter((it) => it.type !== 'TRADE') });
    }
  }

  // Game logs for drafted and traded players in weeks they weren't on any lineup
  // (sat in free agency), and for the best players on waivers now.
  const onLineup = {};
  for (const [w, wk] of Object.entries(weeks)) for (const list of Object.values(wk.entriesByTeam)) for (const e of list) (onLineup[e.playerId] = onLineup[e.playerId] || new Set()).add(Number(w));
  const keyOf = (pid) => R.players[pid]?.key || `${gameKey}.p.${pid}`;
  const wanted = new Set();
  for (const p of picks) if (p.playerId) wanted.add(p.playerId);
  for (const t of transactions) for (const it of t.items) wanted.add(it.playerId);

  const freeAgentIds = [];
  try {
    await mapLimit(['QB', 'RB', 'WR', 'TE', 'K', 'DEF'], 3, async (pos) => {
      const fc = await yget(ctx, `league/${lk}/players;status=A;position=${pos};sort=PTS;sort_type=season;count=12`);
      for (const yp of many(fc.league?.players, 'player')) { const pid = R.add(yp); if (pid != null) freeAgentIds.push(pid); }
    });
  } catch (e) { diag.waivers = `failed: ${e.message}`; }
  if (!diag.waivers) diag.waivers = `${freeAgentIds.length} players`;

  // week -> player ids still missing a score that week
  const need = {};
  for (const w of playedWeeks) {
    const list = [];
    for (const pid of new Set([...wanted, ...freeAgentIds])) if (!onLineup[pid]?.has(w) && R.players[pid]?.pts[w] == null) list.push(pid);
    if (list.length) need[w] = list;
  }
  const jobs = [];
  for (const [w, list] of Object.entries(need)) for (let i = 0; i < list.length; i += 25) jobs.push({ w: Number(w), ids: list.slice(i, i + 25) });
  let logFails = 0;
  await mapLimit(jobs, 4, async ({ w, ids }) => {
    try {
      const fc = await yget(ctx, `league/${lk}/players;player_keys=${ids.map(keyOf).join(',')}/stats;type=week;week=${w}`);
      for (const yp of many(fc.league?.players, 'player')) { const pid = R.add(yp); if (pid != null) R.setPts(pid, w, yp); }
    } catch (e) { logFails++; diag.gameLogError = e.message; }
  });
  diag.gameLogs = `${jobs.length} requests, ${logFails} failed`;
  if (logFails && logFails === jobs.length) warnings.push('Yahoo game logs for players off rosters were unavailable, so weeks a player sat in free agency count as 0.');

  // ---- Build the ESPN-shaped league ----
  const entry = (e, pts) => ({ playerId: e.playerId, lineupSlotId: e.lineupSlotId, playerPoolEntry: { id: e.playerId, appliedStatTotal: pts, player: R.espnPlayer(e.playerId) } });
  for (const t of teams) t.roster.entries = t.roster.entries.map((e) => entry(e, 0));
  const weeksOut = {};
  for (const w of playedWeeks) {
    // Like ESPN, only teams that played that week have a lineup (playoff weeks leave some out)
    const all = weeks[w]?.entriesByTeam || {};
    const played = new Set(schedule.filter((m) => m.matchupPeriodId === w).flatMap((m) => [m.home.teamId, m.away.teamId]));
    const byTeam = played.size ? Object.fromEntries(Object.entries(all).filter(([tid]) => played.has(Number(tid)))) : (schedWeeks.length && !scoreboardFailed.has(w) ? {} : all);
    weeksOut[w] = {
      // One "matchup" per team carrying its lineup; stats.js only reads the lineups from here
      schedule: Object.entries(byTeam).map(([tid, list]) => ({ matchupPeriodId: w, home: { teamId: Number(tid), rosterForCurrentScoringPeriod: { entries: list.map((e) => entry(e, e._pts)) } } })),
      transactions: transactions.filter((t) => t.scoringPeriodId === w),
    };
  }
  const matchupPeriods = {};
  for (let w = startWeek; w <= endWeek; w++) matchupPeriods[w] = [w];

  const base = {
    id: Number(parsed.leagueId), seasonId: year,
    settings: { name: league.name || `Yahoo league ${parsed.leagueId}`, rosterSettings: { lineupSlotCounts: slotCounts }, scheduleSettings: { matchupPeriods, matchupPeriodCount: regCount, playoffTeamCount: String(S.uses_playoff) === '0' ? 0 : num(S.num_playoff_teams) || null } },
    status: { latestScoringPeriod: lastWeek, finalScoringPeriod: endWeek, currentMatchupPeriod: curWeek, firstScoringPeriod: startWeek },
    members, teams, schedule: schedule.sort((a, b) => a.matchupPeriodId - b.matchupPeriodId),
    draftDetail: { picks: picks.filter((p) => p.playerId && p.teamId) },
    transactions: transactions.filter((t) => !weeksOut[t.scoringPeriodId]),
  };
  const players = Object.keys(R.players).map((id) => ({ player: R.espnPlayer(Number(id)) }));
  const fa = new Set(freeAgentIds);
  for (const t of teams) for (const e of t.roster.entries) fa.delete(e.playerId);
  const freeAgents = [...fa].map((id) => R.espnPlayer(id));
  const proTeams = Object.values(R.proTeams).map((t) => ({ id: t.id, abbrev: t.abbrev, byeWeek: t.byeWeek || 0 }));

  warnings.push('Yahoo league: Yahoo doesn\'t share trade offers, failed waiver claims or player projections, so those parts are blank, and "projections" are each player\'s average over his last 4 games.');
  diag.calls = ctx.calls;
  return { base, weeks: weeksOut, players, activity: [], proTeams, freeAgents, meta: { source: 'yahoo', leagueId: parsed.leagueId, leagueKey: lk, year, fetchedAt: new Date().toISOString(), warnings, diag } };
}

module.exports = {
  YahooError, configured, config, authorizeUrl, exchangeCode, refreshTokens, seal, unseal,
  yflat, many, yget, listLeagues, fetchYahooLeague, parseLeagueInput, SLOT, POS,
};
