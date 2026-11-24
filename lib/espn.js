'use strict';
// Fetches raw league data from ESPN's (unofficial) fantasy API.
// Runs server-side: ESPN does not allow browser (CORS) requests, and private
// leagues need the espn_s2 + SWID cookies sent with every request.

const BASE = 'https://lm-api-reads.fantasy.espn.com/apis/v3/games';

class EspnError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// espn_s2 can reach us URL-encoded (as browsers send it, %2B %2F %3D) or decoded (the
// extension and phone app decode it). ESPN wants the form it set, so try each form and
// remember the one ESPN accepts.
function cookieVariants(ctx) {
  if (!(ctx.espnS2 && ctx.swid)) return [null];
  let swid = String(ctx.swid).trim().replace(/^%7B/i, '{').replace(/%7D$/i, '}');
  if (!swid.startsWith('{')) swid = `{${swid}`;
  if (!swid.endsWith('}')) swid = `${swid}}`;
  const given = String(ctx.espnS2).trim();
  let decoded = given;
  try { decoded = decodeURIComponent(given); } catch { /* not encoded */ }
  const forms = [['encoded', encodeURIComponent(decoded)], ['as given', given], ['decoded', decoded]]
    .filter(([, v], i, a) => a.findIndex(([, w]) => w === v) === i);
  return forms.map(([label, s2]) => ({ label, cookie: `espn_s2=${s2}; SWID=${swid}` }));
}

async function espnGet(ctx, params, filter, suffix = '') {
  const variants = cookieVariants(ctx);
  const order = ctx.cookieIdx != null ? [ctx.cookieIdx] : variants.map((_, i) => i);
  let last;
  for (const i of order) {
    try {
      const data = await espnGetOnce(ctx, params, filter, suffix, variants[i]?.cookie);
      if (variants[i] && suffix) ctx.cookieIdx = i; // a signed-in-only call worked: keep this form
      return data;
    } catch (e) {
      last = e;
      if (e.status !== 401) throw e;
    }
  }
  throw last;
}

async function espnGetOnce(ctx, params, filter, suffix, cookie) {
  const url = new URL(`${BASE}/${ctx.game}/seasons/${ctx.year}/segments/0/leagues/${ctx.leagueId}${suffix}`);
  for (const [k, v] of params) url.searchParams.append(k, String(v));
  const headers = { Accept: 'application/json', 'User-Agent': 'fantasy-league-stats/1.0' };
  if (cookie) headers.Cookie = cookie;
  if (filter) headers['x-fantasy-filter'] = JSON.stringify(filter);

  let res;
  try {
    res = await fetch(url, { headers, redirect: 'follow' });
  } catch (e) {
    throw new EspnError(`Could not reach ESPN (${e.message})`, 502);
  }
  if (res.status === 401 || res.status === 403) {
    throw new EspnError('This league is private. Add your espn_s2 and SWID cookies (see the help link) and try again.', 401);
  }
  if (res.status === 404) {
    throw new EspnError(`League ${ctx.leagueId} was not found for the ${ctx.year} season.`, 404);
  }
  if (!res.ok) throw new EspnError(`ESPN returned HTTP ${res.status}`, 502);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    // ESPN serves an HTML login page instead of JSON for private leagues without cookies.
    throw new EspnError('ESPN did not return league data. If the league is private, add espn_s2 and SWID.', 401);
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Returns { base, weeks: {scoringPeriodId: weekData}, players: [playercard entries], meta }
 */
async function fetchLeague({ leagueId, year, espnS2, swid, game = 'ffl' }) {
  const ctx = { leagueId, year, espnS2, swid, game };
  const warnings = [];

  const base = await espnGet(ctx, [
    ['view', 'mTeam'], ['view', 'mRoster'], ['view', 'mSettings'],
    ['view', 'mMatchup'], ['view', 'mDraftDetail'], ['view', 'mStatus'],
  ]);

  const status = base.status || {};
  const last = Math.min(
    status.latestScoringPeriod || base.scoringPeriodId || 1,
    status.finalScoringPeriod || 18,
  );
  const sps = Array.from({ length: last }, (_, i) => i + 1);

  const weekList = await mapLimit(sps, 4, async (sp) => {
    try {
      return await espnGet(ctx, [
        ['view', 'mBoxscore'], ['view', 'mMatchupScore'], ['view', 'mTransactions2'],
        ['scoringPeriodId', sp],
      ]);
    } catch (e) {
      warnings.push(`Week ${sp}: ${e.message}`);
      return null;
    }
  });
  const weeks = {};
  sps.forEach((sp, i) => { if (weekList[i]) weeks[sp] = weekList[i]; });

  // Weekly points for every drafted or traded player, including weeks they
  // sat on waivers or someone else's roster. Needed for "drafted team" and trades.
  const ids = new Set();
  for (const p of base.draftDetail?.picks || []) if (p.playerId > 0) ids.add(p.playerId);
  for (const w of Object.values(weeks)) {
    for (const t of w.transactions || []) for (const it of t.items || []) if (it.playerId > 0) ids.add(it.playerId);
  }
  const diag = { playercard: [], activity: null, acceptedProposals: [] };

  // Accepted trades: ESPN's weekly log has the TRADE_ACCEPT record but often not the
  // proposal it accepted, which is the record that lists the players. Fetch those by id.
  const allTx = new Map();
  for (const w of Object.values(weeks)) for (const t of w.transactions || []) allTx.set(t.id, t);
  const missing = [...new Set([...allTx.values()]
    .filter((t) => /^TRADE_(ACCEPT|DECLINE|PROPOSAL)$/.test(t.type) && t.relatedTransactionId && !allTx.has(t.relatedTransactionId))
    .map((t) => t.relatedTransactionId))].slice(0, 400);
  const extraTransactions = [];
  if (missing.length) {
    const tries = [
      { label: 'by id', params: [['view', 'mTransactions2']], filter: { transactions: { filterIds: { value: missing } } } },
      { label: 'by id + type', params: [['view', 'mTransactions2']], filter: { transactions: { filterIds: { value: missing }, filterType: { value: ['TRADE_PROPOSAL', 'TRADE_ACCEPT', 'TRADE_UPHOLD'] } } } },
      { label: 'all proposals', params: [['view', 'mTransactions2']], filter: { transactions: { filterType: { value: ['TRADE_PROPOSAL'] } } } },
      { label: 'all trade records', params: [['view', 'mTransactions2']], filter: { transactions: { filterType: { value: ['TRADE_PROPOSAL', 'TRADE_UPHOLD', 'TRADE_ACCEPT'] } } } },
    ];
    const want = new Set(missing);
    for (const t of tries) {
      try {
        const data = await espnGet(ctx, t.params, t.filter);
        const got = (data.transactions || []).filter((x) => want.has(x.id));
        for (const x of got) { extraTransactions.push(x); want.delete(x.id); }
        diag.acceptedProposals.push(`${t.label}: ${(data.transactions || []).length} returned, ${got.length} were missing trade proposals`);
      } catch (e) {
        diag.acceptedProposals.push(`${t.label}: failed (${e.message})`);
      }
      if (!want.size) break;
    }
    diag.acceptedProposals.push(`found ${missing.length - want.size} of ${missing.length} missing trade proposals`);
    for (const x of extraTransactions) for (const it of x.items || []) if (it.playerId > 0) ids.add(it.playerId);
  }
  base.transactions = (base.transactions || []).concat(extraTransactions);

  const players = await fetchPlayercards(ctx, [...ids], last, warnings, diag);

  // Players on waivers right now, with game logs, for the "vs waivers" player rating
  const freeAgents = await fetchWaiverPool(ctx, last, diag);

  // NFL teams' bye weeks, so a bye doesn't count as a 0-point game in averages
  let proTeams = [];
  try {
    const res = await fetch(`${BASE}/${ctx.game}/seasons/${year}?view=proTeamSchedules_wl`, { headers: { Accept: 'application/json', 'User-Agent': 'fantasy-league-stats/1.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    proTeams = (data.settings?.proTeams || []).filter((t) => t.id > 0).map((t) => ({ id: t.id, abbrev: t.abbrev, byeWeek: t.byeWeek }));
    diag.byes = `ok (${proTeams.filter((t) => t.byeWeek > 0).length} NFL teams with bye weeks)`;
  } catch (e) {
    diag.byes = `failed: ${e.message}`;
  }

  // League activity feed ("Recent Activity"). Needs espn_s2/SWID.
  let activity = [];
  try {
    const r = await fetchActivity(ctx);
    activity = r.topics;
    diag.activity = `ok (${activity.length} trade topics; ${r.note})`;
    if (espnS2 && swid && !activity.length) warnings.push('ESPN accepted your sign-in but its Recent Activity feed had no trades, so trades were pieced together from weekly rosters.');
  } catch (e) {
    diag.activity = `failed: ${e.message}`;
    if (espnS2 && swid) warnings.push('ESPN turned down the saved ESPN sign-in (espn_s2 + SWID), so trades were pieced together from weekly rosters and may be wrong. The two values probably come from different sign-ins. In the phone app, tap "ESPN connected" to disconnect, then sign in again. On a computer, copy both values again from espn.com.');
  }
  diag.signedIn = !!(espnS2 && swid);
  diag.cookieForm = ctx.cookieIdx == null ? 'none accepted' : cookieVariants(ctx)[ctx.cookieIdx].label;

  return { base, weeks, players, activity, proTeams, freeAgents, meta: { leagueId, year, fetchedAt: new Date().toISOString(), warnings, diag } };
}

// ESPN is picky about this filter, so try a few shapes that are known to work
// in different seasons before giving up.
async function fetchPlayercards(ctx, idList, last, warnings, diag) {
  if (!idList.length) return [];
  const y = ctx.year;
  const variants = [
    { size: 50, f: (chunk) => ({ players: { filterIds: { value: chunk }, filterStatsForTopScoringPeriodIds: { value: last, additionalValue: [`00${y}`, `10${y}`] } } }) },
    { size: 50, f: (chunk) => ({ players: { filterIds: { value: chunk }, filterStatsForTopScoringPeriodIds: { value: 16, additionalValue: [`00${y}`, `10${y}`] } } }) },
    { size: 25, f: (chunk) => ({ players: { filterIds: { value: chunk }, filterStatsForTopScoringPeriodIds: { value: 17, additionalValue: [`00${y}`] } } }) },
    { size: 50, view: 'kona_player_info', f: (chunk) => ({ players: { filterIds: { value: chunk }, limit: chunk.length, filterStatsForSplitTypeIds: { value: [1] }, filterStatsForSourceIds: { value: [0, 1] } } }) },
  ];
  for (const [vi, v] of variants.entries()) {
    let out = [];
    let failed = null;
    for (let i = 0; i < idList.length; i += v.size) {
      const chunk = idList.slice(i, i + v.size);
      try {
        const data = await espnGet(ctx, [['view', v.view || 'kona_playercard']], v.f(chunk));
        out = out.concat(data.players || []);
      } catch (e) {
        failed = e.message;
        break;
      }
    }
    const withWeekly = out.filter((p) => (p.player?.stats || []).some((s) => s.statSplitTypeId === 1 && s.statSourceId === 0)).length;
    diag.playercard.push(`variant ${vi + 1}: ${failed ? `failed (${failed})` : `${out.length} players, ${withWeekly} with weekly stats`}`);
    if (!failed && withWeekly > 0) return out;
  }
  warnings.push('Player game logs were unavailable, so drafted-team results only count weeks a player was on someone\'s roster. Weeks a drafted player sat in free agency count as 0.');
  return [];
}

// The most-owned free agents at each position, with weekly game logs.
async function fetchWaiverPool(ctx, last, diag) {
  const slots = { QB: 0, RB: 2, WR: 4, TE: 6, 'D/ST': 16, K: 17 };
  const out = [];
  const notes = [];
  for (const [pos, slot] of Object.entries(slots)) {
    const tries = [
      { players: { filterStatus: { value: ['FREEAGENT', 'WAIVERS'] }, filterSlotIds: { value: [slot] }, sortPercOwned: { sortPriority: 1, sortAsc: false }, limit: 40 } },
      { players: { filterStatus: { value: ['FREEAGENT', 'WAIVERS'] }, filterSlotIds: { value: [slot] }, limit: 40 } },
    ];
    let ids = [], err = null;
    for (const f of tries) {
      try {
        const data = await espnGet(ctx, [['view', 'kona_player_info'], ['scoringPeriodId', last]], f);
        ids = (data.players || []).filter((e) => !e.onTeamId).map((e) => (e.player || e).id).filter((id) => id > 0);
        if (ids.length) break;
      } catch (e) { err = e.message; }
    }
    if (!ids.length) { notes.push(`${pos}: ${err ? `failed (${err})` : 'none'}`); continue; }
    try {
      const data = await espnGet(ctx, [['view', 'kona_playercard']], { players: { filterIds: { value: ids }, filterStatsForTopScoringPeriodIds: { value: last, additionalValue: [`00${ctx.year}`, `10${ctx.year}`] } } });
      const got = (data.players || []).map((e) => e.player || e).filter((p) => p && p.id);
      out.push(...got);
      notes.push(`${pos}: ${got.length}`);
    } catch (e) { notes.push(`${pos}: game logs failed (${e.message})`); }
  }
  diag.waivers = notes.join(', ');
  return out;
}

async function fetchActivity(ctx) {
  // Same request ESPN's own Recent Activity page makes. Two passes, merged by topic id:
  //  - trades only (message type 244), which keeps adds/drops from crowding trades out
  //  - ESPN's full list of transaction types (some leagues return nothing when filtered)
  // Pages can come back short even when more exist (ESPN caps each message type per
  // page), so step by what each page returned and keep going until nothing new comes.
  const typeSets = [[244], [178, 180, 179, 239, 181, 244], null];
  const byId = new Map();
  let note = '';
  for (const types of typeSets) {
    let count = 0, pages = 0, keys = '', err = null;
    const msgTypes = {};
    try {
      for (let offset = 0; offset < 3000 && pages < 80;) {
        const filter = {
          topics: {
            filterType: { value: ['ACTIVITY_TRANSACTIONS'] },
            limit: 50, limitPerMessageSet: { value: 50 }, offset,
            sortMessageDate: { sortPriority: 1, sortAsc: false }, sortFor: { sortPriority: 2, sortAsc: false },
          },
        };
        if (types) filter.topics.filterIncludeMessageTypeIds = { value: types };
        const data = await espnGet(ctx, [['view', 'kona_league_communication']], filter, '/communication/');
        pages++;
        keys = Object.keys(data || {}).join(',');
        const page = data.topics || [];
        let fresh = 0;
        for (const t of page) {
          count++;
          for (const m of t.messages || []) msgTypes[m.messageTypeId] = (msgTypes[m.messageTypeId] || 0) + 1;
          if (!(t.messages || []).some((m) => m.messageTypeId === 244)) continue;
          const id = t.id || JSON.stringify([t.date, (t.messages || []).map((m) => m.targetId)]);
          if (!byId.has(id)) { byId.set(id, t); fresh++; }
        }
        if (!page.length) break;
        offset += page.length; // step by what came back, so a short page never skips topics
        // Trades-only pass: stop once a page brings no new trades
        if (types && types.length === 1 && !fresh) break;
      }
    } catch (e) {
      err = e.message;
      if (!byId.size && e.status === 401) throw e; // sign-in not accepted
    }
    note += `[types ${types ? types.join('/') : 'all'}: ${count} topics in ${pages} pages${err ? `, stopped: ${err}` : ''}, keys ${keys || 'none'}, message types ${JSON.stringify(msgTypes)}] `;
    // The full-list pass is only a fallback; skip the unfiltered one once we have trades
    if (byId.size && types && types.length > 1) break;
  }
  return { topics: [...byId.values()], note };
}

module.exports = { fetchLeague, EspnError, espnGet };
