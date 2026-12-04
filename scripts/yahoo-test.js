'use strict';
// Checks the Yahoo adapter end to end without the internet: the demo league is served
// back as a fake Yahoo API (in Yahoo's own JSON layout), read through lib/yahoo.js,
// and the stats must match what the same league gives when read the ESPN way.
const assert = require('assert');
const { demoLeague } = require('../lib/mock');
const { computeAll } = require('../lib/stats');
const yahoo = require('../lib/yahoo');

const GK = '461', LID = '777', LK = `${GK}.l.${LID}`;
const POSNAME = { 1: 'QB', 2: 'RB', 3: 'WR', 4: 'TE', 5: 'K', 16: 'DEF' };
const SLOTNAME = Object.fromEntries(Object.entries(yahoo.SLOT).filter(([k]) => !['IR+', 'NA'].includes(k)).map(([k, v]) => [v, k]));

// Yahoo JSON building blocks
const coll = (name, items) => Object.assign(Object.fromEntries(items.map((it, i) => [String(i), { [name]: it }])), { count: items.length });
const fields = (o) => Object.entries(o).map(([k, v]) => ({ [k]: v })).concat([[]]); // Yahoo pads with empty arrays

function fakeYahoo(D, { teamOnly = false } = {}) {
  const year = D.base.seasonId;
  const day = 864e5;
  const weekStart = (w) => Date.UTC(year, 8, 4) + (w - 1) * 7 * day;
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  const lastSp = D.base.status.latestScoringPeriod;

  // Every player and his weekly points
  const P = {};
  const note = (pl) => {
    if (!pl?.id) return;
    const cur = P[pl.id] || { pts: {} };
    cur.id = pl.id; cur.name = pl.fullName || cur.name; cur.pos = pl.defaultPositionId ?? cur.pos; cur.bye = pl.proTeamId ?? cur.bye;
    for (const s of pl.stats || []) if (s.statSourceId === 0 && s.statSplitTypeId === 1) cur.pts[s.scoringPeriodId] = s.appliedTotal;
    P[pl.id] = cur;
  };
  for (const w of Object.values(D.weeks)) for (const m of w.schedule) for (const side of [m.home, m.away]) for (const e of side.rosterForCurrentScoringPeriod.entries) note(e.playerPoolEntry.player);
  for (const c of D.players) note(c.player);
  for (const p of D.freeAgents) note(p);
  for (const t of D.base.teams) for (const e of t.roster.entries) note(e.playerPoolEntry.player);

  const pmeta = (id) => {
    const p = P[id];
    const pos = POSNAME[p.pos];
    const elig = { QB: ['QB'], RB: ['RB', 'W/R/T'], WR: ['WR', 'W/R/T'], TE: ['TE', 'W/R/T'], K: ['K'], DEF: ['DEF'] }[pos].map((x) => ({ position: x }));
    return fields({ player_key: `${GK}.p.${id}`, player_id: String(id), name: { full: p.name, first: '', last: '' }, editorial_team_abbr: `T${p.bye}`,
      bye_weeks: { week: String(p.bye) }, display_position: pos, primary_position: pos, eligible_positions: elig.length === 1 ? elig : elig });
  };
  const points = (id, w) => ({ player_points: { coverage_type: 'week', week: String(w), total: String(P[id].pts[w] ?? 0) } });
  const tmeta = (id) => fields({ team_key: `${LK}.t.${id}`, team_id: String(id) });
  const leagueMeta = { league_key: LK, league_id: LID, name: D.base.settings.name, num_teams: String(D.base.teams.length), season: String(year),
    current_week: String(lastSp), start_week: '1', end_week: String(lastSp), is_finished: '1' };
  const L = (sub) => ({ league: [leagueMeta, sub] });

  // Transactions, newest first like Yahoo
  const txs = [];
  for (const [sp, w] of Object.entries(D.weeks)) {
    for (const t of w.transactions) {
      if (t.type === 'WAIVER' && t.status === 'EXECUTED') {
        const ms = weekStart(Number(sp)) - day;
        txs.push([{ transaction_key: `${GK}.l.${LID}.tr.${t.id}`, transaction_id: t.id, type: 'add/drop', status: 'successful', timestamp: String(ms / 1000), faab_bid: String(t.bidAmount) },
          { players: coll('player', t.items.map((it) => [pmeta(it.playerId), { transaction_data: it.type === 'ADD'
            ? [{ type: 'add', source_type: 'waivers', destination_type: 'team', destination_team_key: `${LK}.t.${it.toTeamId}` }]
            : { type: 'drop', source_type: 'team', source_team_key: `${LK}.t.${it.fromTeamId}`, destination_type: 'waivers' } }])) }]);
      }
      if (t.type === 'TRADE_ACCEPT' && t.status === 'EXECUTED' && t.items.length) {
        const ms = weekStart(Number(sp)) + day;
        txs.push([{ transaction_key: `${GK}.l.${LID}.tr.${t.id}`, transaction_id: t.id, type: 'trade', status: 'successful', timestamp: String(ms / 1000),
          trader_team_key: `${LK}.t.${t.teamId}`, tradee_team_key: `${LK}.t.${t.items[0].toTeamId === t.teamId ? t.items[0].fromTeamId : t.items[0].toTeamId}` },
        { players: coll('player', t.items.map((it) => [pmeta(it.playerId), { transaction_data: [{ type: 'trade', source_type: 'team', source_team_key: `${LK}.t.${it.fromTeamId}`, destination_type: 'team', destination_team_key: `${LK}.t.${it.toTeamId}` }] }])) }]);
      }
    }
  }
  txs.reverse();

  const lineupOf = (w, tid) => {
    for (const m of D.weeks[w]?.schedule || []) for (const side of [m.home, m.away]) if (side.teamId === tid) return side.rosterForCurrentScoringPeriod.entries;
    return null;
  };
  const rosterTeam = (w, tid, entries) => [tmeta(tid), { roster: { coverage_type: 'week', week: String(w), 0: { players: coll('player', entries.map((e) => [pmeta(e.playerId),
    { selected_position: [{ coverage_type: 'week' }, { week: String(w) }, { position: SLOTNAME[e.lineupSlotId] || 'BN' }] },
    { player_stats: { coverage_type: 'week', week: String(w), stats: [{ stat: { stat_id: '4', value: '1' } }, { stat: { stat_id: '5', value: '2' } }] } },
    points(e.playerId, w)])) } } }];

  const routes = [
    [/^games;game_codes=nfl;seasons=(\d+)$/, () => ({ games: coll('game', [[{ game_key: GK, code: 'nfl', season: String(year) }]]) })],
    [/^users;use_login=1\/games;game_codes=nfl;seasons=\d+\/leagues$/, () => ({ users: coll('user', [[{ guid: 'ABC' }, { games: coll('game', [[{ game_key: GK, code: 'nfl' }, { leagues: coll('league', [[{ league_key: LK, league_id: LID, name: D.base.settings.name, season: String(year), num_teams: 10 }]]) }]]) }]]) })],
    [new RegExp(`^league/${LK}/settings$`), () => L({ settings: [{ playoff_start_week: String(D.base.settings.scheduleSettings.matchupPeriodCount + 1), uses_playoff: '1', uses_faab: '1',
      roster_positions: Object.entries(D.base.settings.rosterSettings.lineupSlotCounts).map(([s, c]) => ({ roster_position: { position: SLOTNAME[s], count: c } })) }] })],
    [new RegExp(`^league/${LK}/standings$`), () => L({ standings: [{ teams: coll('team', D.base.teams.map((t) => [[{ team_key: `${LK}.t.${t.id}` }, { team_id: String(t.id) }, { name: t.name }, [],
      { team_logos: [{ team_logo: { size: 'large', url: '' } }] }, { number_of_moves: t.transactionCounter.acquisitions }, { number_of_trades: String(t.transactionCounter.trades) },
      { managers: [{ manager: { manager_id: String(t.id), nickname: D.base.members.find((m) => m.id === t.owners[0]).displayName } }] }],
      { team_points: { coverage_type: 'season', total: '1000' } }, { team_standings: { rank: String(t.rankCalculatedFinal), playoff_seed: String(t.playoffSeed), outcome_totals: {} } }])) }] })],
    [new RegExp(`^league/${LK}/draftresults$`), () => L({ draft_results: coll('draft_result', D.base.draftDetail.picks.map((p) => ({ pick: p.overallPickNumber, round: p.roundId, team_key: `${LK}.t.${p.teamId}`, player_key: `${GK}.p.${p.playerId}` }))) })],
    [new RegExp(`^game/${GK}/game_weeks$`), () => ({ game: [{ game_key: GK }, { game_weeks: coll('game_week', Array.from({ length: 18 }, (_, i) => ({ week: String(i + 1), start: isoDay(weekStart(i + 1)), end: isoDay(weekStart(i + 1) + 4 * day) }))) }] })],
    [new RegExp(`^league/${LK}/teams/roster/players$`), () => L({ teams: coll('team', D.base.teams.map((t) => rosterTeam(lastSp, t.id, t.roster.entries.map((e) => ({ playerId: e.playerId, lineupSlotId: 20 }))))) })],
    [new RegExp(`^league/${LK}/scoreboard;week=(\\d+)$`), (m) => {
      const w = Number(m[1]);
      const ms = D.base.schedule.filter((x) => x.matchupPeriodId === w);
      return L({ scoreboard: { week: String(w), 0: { matchups: coll('matchup', ms.map((x) => ({ week: String(w), status: 'postevent', is_playoffs: x.playoffTierType === 'NONE' ? '0' : '1', is_consolation: '0',
        is_tied: x.winner === 'TIE' ? 1 : 0, winner_team_key: x.winner === 'TIE' ? undefined : `${LK}.t.${x.winner === 'HOME' ? x.home.teamId : x.away.teamId}`,
        0: { teams: coll('team', [x.home, x.away].map((s) => [tmeta(s.teamId), { team_points: { coverage_type: 'week', week: String(w), total: String(s.totalPoints) } }, { team_projected_points: { total: '100' } }])) } }))) } } });
    }],
    [new RegExp(`^league/${LK}/teams/roster;week=(\\d+)/players/stats;type=week;week=\\d+$`), (m) => {
      if (teamOnly) return { status: 400 };
      const w = Number(m[1]);
      // Yahoo has a roster for every team every week, playing or not
      return L({ teams: coll('team', D.base.teams.map((t) => rosterTeam(w, t.id, lineupOf(w, t.id) || [{ playerId: t.roster.entries[0].playerId, lineupSlotId: 20 }]))) });
    }],
    [new RegExp(`^team/${LK}\\.t\\.(\\d+)/roster;week=(\\d+)/players/stats;type=week;week=\\d+$`), (m) => {
      const e = lineupOf(Number(m[2]), Number(m[1]));
      return { team: rosterTeam(Number(m[2]), Number(m[1]), e || [{ playerId: D.base.teams.find((t) => t.id === Number(m[1])).roster.entries[0].playerId, lineupSlotId: 20 }]) };
    }],
    [new RegExp(`^league/${LK}/transactions(?:;start=(\\d+))?$`), (m) => { const s = Number(m[1] || 0); return L({ transactions: coll('transaction', txs.slice(s, s + 25)) }); }],
    [new RegExp(`^league/${LK}/players;status=A;position=(\\w+);sort=PTS;sort_type=season;count=(\\d+)$`), (m) => {
      const ids = D.freeAgents.filter((p) => POSNAME[p.defaultPositionId] === m[1]).map((p) => p.id)
        .sort((a, b) => Object.values(P[b].pts).reduce((x, y) => x + y, 0) - Object.values(P[a].pts).reduce((x, y) => x + y, 0)).slice(0, Number(m[2]));
      return L({ players: coll('player', ids.map((id) => [pmeta(id)])) });
    }],
    [new RegExp(`^league/${LK}/players;player_keys=([^/]+)/stats;type=week;week=(\\d+)$`), (m) => {
      const ids = m[1].split(',').map((k) => Number(k.split('.p.')[1]));
      return L({ players: coll('player', ids.map((id) => [pmeta(id), points(id, Number(m[2]))])) });
    }],
  ];
  const log = [];
  const fetch = async (url, opts) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace('/fantasy/v2/', ''));
    log.push(path);
    assert.strictEqual(u.searchParams.get('format'), 'json');
    assert(/^Bearer /.test(opts.headers.Authorization));
    for (const [re, fn] of routes) {
      const m = path.match(re);
      if (!m) continue;
      const out = fn(m);
      if (out.status) return { ok: false, status: out.status, text: async () => '{"error":{"description":"bad"}}' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ fantasy_content: out }) };
    }
    return { ok: false, status: 400, text: async () => JSON.stringify({ error: { description: `unknown path ${path}` } }) };
  };
  return { fetch, log };
}

module.exports = { fakeYahoo, LID };
if (require.main === module) (async () => {
  // yflat basics
  assert.deepStrictEqual(yahoo.yflat({ 0: { team: [[{ a: 1 }, [], { b: '2' }], { c: { d: 3 } }] }, count: 1 }), [{ a: 1, b: '2', c: { d: 3 } }]);
  assert.deepStrictEqual(yahoo.yflat([{ stat: { v: 1 } }, { stat: { v: 2 } }]), [{ v: 1 }, { v: 2 }]);
  assert.deepStrictEqual(yahoo.yflat({ week: '1', 0: { matchups: { count: 0 } } }), { week: '1', matchups: [] });
  assert.deepStrictEqual(yahoo.parseLeagueInput('https://football.fantasysports.yahoo.com/f1/123456/3'), { gameKey: null, leagueId: '123456' });
  assert.deepStrictEqual(yahoo.parseLeagueInput('461.l.42'), { gameKey: '461', leagueId: '42' });
  // Session cookie round trip
  assert.deepStrictEqual(yahoo.unseal(yahoo.seal({ r: 'tok' })), { r: 'tok' });
  assert.strictEqual(yahoo.unseal('garbage'), null);

  const realFetch = global.fetch;
  for (const teamOnly of [false, true]) {
    const D = demoLeague({ seed: 2025 });
    const fake = fakeYahoo(D, { teamOnly });
    global.fetch = fake.fetch;
    const ctx = { getToken: async () => 'token' };
    const leagues = await yahoo.listLeagues(ctx, 2025);
    assert.deepStrictEqual(leagues.map((l) => l.leagueId), [LID]);
    const raw = await yahoo.fetchYahooLeague(ctx, { leagueId: LID, year: 2025 });
    global.fetch = realFetch;
    const E = computeAll(demoLeague({ seed: 2025 }));
    const Y = computeAll(raw);
    assert.strictEqual(raw.meta.diag.rosterMode, teamOnly ? 'team' : 'league');
    assert.strictEqual(Y.teams.length, E.teams.length);
    assert.strictEqual(Y.league.weeksAnalyzed, E.league.weeksAnalyzed);
    const key = (r) => `${r.teamId}:${r.wins}-${r.losses}-${r.ties}:${r.pf.toFixed(1)}:${r.maxPF.toFixed(1)}`;
    assert.deepStrictEqual(Y.managerStats.map(key).sort(), E.managerStats.map(key).sort(), 'same records, points and max points');
    assert.deepStrictEqual(Y.trueRanks.map((r) => r.allPlayW).sort(), E.trueRanks.map((r) => r.allPlayW).sort(), 'same true records');
    const tsig = (o) => o.trades.trades.map((t) => t.sides.map((s) => s.received.map((p) => p.playerId).sort().join(',')).sort().join('|')).sort();
    assert.deepStrictEqual(tsig(Y), tsig(E), 'same trades');
    for (const tr of Y.trades.trades) for (const s of tr.sides) assert(s.tradeDay.score >= 0 && s.tradeDay.score <= 100, 'trade-day score in range');
    assert.deepStrictEqual(Y.drafted.rows.map((r) => `${r.teamId}:${r.wins}`).sort(), E.drafted.rows.map((r) => `${r.teamId}:${r.wins}`).sort(), 'same drafted-team results');
    const wsum = (o) => JSON.stringify(o.waivers.map((r) => [r.teamId, r.adds, r.drops, r.net, r.faabSpent]).sort());
    assert.strictEqual(wsum(Y), wsum(E), 'same waiver pickups');
    console.log(`Yahoo ${teamOnly ? 'per-team' : 'league-wide'} rosters: ok (${fake.log.length} API calls, ${Y.trades.trades.length} trades)`);
  }

  // The server's sign-in flow and league endpoint, against the same fake Yahoo
  {
    process.env.YAHOO_CLIENT_ID = 'cid'; process.env.YAHOO_CLIENT_SECRET = 'secret';
    const http = require('http');
    const server = require('../server');
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    const D = demoLeague({ seed: 2025 });
    const fake = fakeYahoo(D);
    let tokenCalls = 0;
    global.fetch = async (url, opts) => {
      if (String(url).startsWith('https://api.login.yahoo.com/oauth2/get_token')) {
        tokenCalls++;
        const form = new URLSearchParams(opts.body);
        assert.strictEqual(opts.headers.Authorization, `Basic ${Buffer.from('cid:secret').toString('base64')}`);
        assert(form.get('grant_type') === 'authorization_code' ? form.get('code') === 'good-code' : form.get('refresh_token') === 'refresh-1');
        return { ok: true, status: 200, json: async () => ({ access_token: `access-${tokenCalls}`, refresh_token: 'refresh-1', expires_in: 3600, xoauth_yahoo_guid: 'GUID1' }) };
      }
      return fake.fetch(url, opts);
    };
    const req = (method, path, { body, cookie } = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
        let data = ''; res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
      r.on('error', reject);
      if (body) r.write(JSON.stringify(body));
      r.end();
    });
    const jar = {};
    const keep = (res) => { for (const c of [].concat(res.headers['set-cookie'] || [])) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } };
    const cookie = () => Object.entries(jar).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');

    let r = await req('GET', '/api/yahoo/status');
    assert.deepStrictEqual(JSON.parse(r.body), { configured: true, oob: false, signedIn: false });
    r = await req('POST', '/api/yahoo/league', { body: { leagueId: LID, year: 2025 } });
    assert.strictEqual(r.status, 401, 'needs sign-in');
    r = await req('GET', '/auth/yahoo/login'); keep(r);
    assert.strictEqual(r.status, 302);
    const loc = new URL(r.headers.location);
    assert.strictEqual(loc.origin + loc.pathname, 'https://api.login.yahoo.com/oauth2/request_auth');
    assert.strictEqual(loc.searchParams.get('redirect_uri'), `http://127.0.0.1:${port}/auth/yahoo/callback`);
    const state = loc.searchParams.get('state');
    r = await req('GET', `/auth/yahoo/callback?code=good-code&state=wrong`, { cookie: cookie() });
    assert(/yahooError/.test(r.headers.location), 'state is checked');
    r = await req('GET', '/auth/yahoo/login'); keep(r);
    r = await req('GET', `/auth/yahoo/callback?code=good-code&state=${new URL(r.headers.location).searchParams.get('state')}`, { cookie: cookie() }); keep(r);
    assert.strictEqual(r.headers.location, '/?source=yahoo&yahoo=connected');
    assert(jar.yahoo_session && !jar.yahoo_session.includes('refresh-1'), 'session cookie is encrypted');
    assert(String(r.headers['set-cookie']).includes('HttpOnly'));
    void state;
    r = await req('GET', '/api/yahoo/status', { cookie: cookie() });
    assert.strictEqual(JSON.parse(r.body).signedIn, true);
    r = await req('GET', '/api/yahoo/leagues?year=2025', { cookie: cookie() });
    assert.strictEqual(JSON.parse(r.body).leagues[0].leagueId, LID);
    r = await req('POST', '/api/yahoo/league', { cookie: cookie(), body: { leagueId: `https://football.fantasysports.yahoo.com/f1/${LID}`, year: 2025 } });
    assert.strictEqual(r.status, 200, r.body);
    const data = JSON.parse(r.body);
    assert.strictEqual(data.league.source, 'yahoo');
    assert.strictEqual(data.teams.length, 10);
    assert.strictEqual(tokenCalls, 1, 'access token reused from memory');
    r = await req('POST', '/api/yahoo/logout', { cookie: cookie() }); keep(r);
    r = await req('GET', '/api/yahoo/status', { cookie: cookie() });
    assert.strictEqual(JSON.parse(r.body).signedIn, false);
    server.close();
    global.fetch = realFetch;
    console.log('Yahoo sign-in and server checks passed');
  }
  console.log('Yahoo checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
