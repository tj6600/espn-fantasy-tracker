'use strict';
// Prints a summary of what ESPN returns for a league, to debug missing data.
// Usage:  npm run diagnose -- <leagueId> <season>
// Private leagues: set ESPN_S2 and SWID environment variables first.
// The output contains no cookies or personal info and is safe to share.
const { fetchLeague } = require('../lib/espn');
const { computeAll } = require('../lib/stats');

(async () => {
  const [leagueId, yearArg] = process.argv.slice(2);
  if (!leagueId) {
    console.log('Usage: npm run diagnose -- <leagueId> <season>');
    process.exit(1);
  }
  const year = Number(yearArg) || new Date().getFullYear();
  console.log(`Fetching league ${leagueId}, season ${year}...`);
  const raw = await fetchLeague({ leagueId, year, espnS2: process.env.ESPN_S2, swid: process.env.SWID });
  const b = raw.base;
  const count = (arr, key) => arr.reduce((m, x) => { const k = key(x); m[k] = (m[k] || 0) + 1; return m; }, {});

  const txs = new Map();
  for (const w of Object.values(raw.weeks)) for (const t of w.transactions || []) txs.set(t.id, t);
  for (const t of b.transactions || []) txs.set(t.id, { ...t, fetchedById: true });
  const list = [...txs.values()];

  console.log('\n== League ==');
  console.log({ teams: (b.teams || []).length, status: b.status && { latest: b.status.latestScoringPeriod, final: b.status.finalScoringPeriod, current: b.status.currentMatchupPeriod }, draftPicks: (b.draftDetail?.picks || []).length, weeksFetched: Object.keys(raw.weeks).length });
  console.log('\n== Transactions (mTransactions2) ==');
  console.log('total:', list.length);
  console.log('by type/status:', count(list, (t) => `${t.type} / ${t.status}`));
  console.log('item types:', count(list.flatMap((t) => t.items || []), (i) => i.type));
  const tradeLike = list.filter((t) => String(t.type).includes('TRADE'));
  const sample = tradeLike.find((t) => t.type === 'TRADE_ACCEPT') || tradeLike[0];
  if (sample) {
    const t = sample;
    console.log('trade accepts with player items:', tradeLike.filter((x) => x.type === 'TRADE_ACCEPT' && (x.items || []).length).length, 'of', tradeLike.filter((x) => x.type === 'TRADE_ACCEPT').length);
    console.log('sample trade:', JSON.stringify({ type: t.type, status: t.status, scoringPeriodId: t.scoringPeriodId, teamId: t.teamId, items: (t.items || []).map((i) => ({ type: i.type, fromTeamId: i.fromTeamId, toTeamId: i.toTeamId })) }));
  }
  console.log('\n== Accepted trade proposals ==');
  for (const line of raw.meta.diag.acceptedProposals || []) console.log(line);
  console.log('\n== Activity feed ==');
  console.log('signed in (ESPN_S2 + SWID set):', !!raw.meta.diag.signedIn, '| cookie form ESPN accepted:', raw.meta.diag.cookieForm);
  console.log(raw.meta.diag.activity);
  if (raw.activity[0]) console.log('sample:', JSON.stringify((raw.activity[0].messages || []).slice(0, 2).map((m) => ({ messageTypeId: m.messageTypeId, from: m.from, to: m.to, for: m.for, hasTarget: !!m.targetId }))));
  console.log('\n== NFL bye weeks ==');
  console.log(raw.meta.diag.byes);
  console.log('\n== Waiver pool (free agents loaded per position) ==');
  console.log(raw.meta.diag.waivers);
  console.log('\n== Player game logs ==');
  for (const line of raw.meta.diag.playercard) console.log(line);

  const out = computeAll(raw);
  console.log('\n== Result ==');
  console.log({ tradesFound: out.trades.trades.length, waiverClaims: out.waivers.reduce((s, w) => s + w.claims, 0), weeksAnalyzed: out.league.weeksAnalyzed });
  const dbg = out.league.tradeDebug || {};
  console.log('teams:', out.teams.map((t) => `${t.id}=${t.name}`).join(', '));
  console.log('trade detection:', { rosterMoves: dbg.rosterMoves, fromLog: dbg.fromLog, fromRosters: dbg.fromRosters });
  for (const t of out.trades.trades) console.log(`  week ${t.week}: ${t.sides.map((s) => `team ${s.teamId} gets ${s.received.map((p) => p.name).join(' + ') || 'nothing'}`).join(' | ')}`);
  if ((dbg.possibleMissed || []).length) {
    console.log('\nlogged trades NOT counted (owner by week: team id or FA):');
    for (const m of dbg.possibleMissed) {
      console.log(`  ${m.type}/${m.status} week ${m.week}`);
      for (const p of m.players) console.log(`    ${p.name}: ${p.from} -> ${p.to}   [${p.owners}]`);
    }
  }
  const O = out.tradeOffers;
  console.log('\n== Trade offers ==');
  console.log({ ...O.league, unknownSender: O.unknownSender });
  console.log('warnings:', out.league.warnings);

  // Full trade data for troubleshooting (no cookies or account info)
  const nameById = {};
  for (const t of b.teams || []) for (const e of t.roster?.entries || []) { const p = e.playerPoolEntry?.player; if (p) nameById[p.id] = p.fullName; }
  for (const p of raw.players || []) { const pl = p.player || p; if (pl?.id) nameById[pl.id] = pl.fullName; }
  for (const w of Object.values(raw.weeks)) for (const m of w.schedule || []) for (const s of [m.home, m.away]) for (const e of s?.rosterForCurrentScoringPeriod?.entries || []) { const p = e.playerPoolEntry?.player; if (p) nameById[p.id] = p.fullName; }
  const dump = {
    teams: out.teams.map((t) => ({ id: t.id, name: t.name })),
    tradeTransactions: tradeLike.map((t) => ({ id: t.id, type: t.type, status: t.status ?? null, week: t.scoringPeriodId, teamId: t.teamId, proposedDate: t.proposedDate, processDate: t.processDate, expirationDate: t.expirationDate ?? null, fields: Object.keys(t).sort().join(','), relatedTransactionId: t.relatedTransactionId ?? null, fetchedById: !!t.fetchedById,
      items: (t.items || []).map((i) => ({ type: i.type, player: nameById[i.playerId] || i.playerId, fromTeamId: i.fromTeamId, toTeamId: i.toTeamId })) })),
    activityTopics: (raw.activity || []).map((t) => ({ id: t.id, date: t.date, messages: (t.messages || []).map((m) => ({ type: m.messageTypeId, player: nameById[m.targetId] || m.targetId, from: m.from, to: m.to, for: m.for })) })),
    tradeOffers: out.tradeOffers,
    tradesFound: out.trades.trades.map((t) => ({ week: t.week, sides: t.sides.map((s) => ({ teamId: s.teamId, gets: s.received.map((p) => p.name) })) })),
    detection: out.league.tradeDebug,
  };
  require('fs').writeFileSync('trade-debug.json', JSON.stringify(dump, null, 2));
  console.log('\nWrote trade-debug.json in this folder. Send that file if trades still look wrong.');
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
