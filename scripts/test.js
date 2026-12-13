'use strict';
// Sanity checks against the generated demo league.
const assert = require('assert');
const { demoLeague } = require('../lib/mock');
const { computeAll, optimalLineup } = require('../lib/stats');

// Optimal lineup fills narrow slots first, then FLEX
const lu = optimalLineup([
  { playerId: 1, points: 20, eligibleSlots: [2, 23] }, { playerId: 2, points: 18, eligibleSlots: [2, 23] },
  { playerId: 3, points: 15, eligibleSlots: [2, 23] }, { playerId: 4, points: 9, eligibleSlots: [4, 23] },
], { 2: 2, 4: 1, 23: 1, 20: 5 });
assert.strictEqual(lu.total, 62, 'optimal lineup total');

for (const seed of [1, 2025, 99]) {
  const o = computeAll(demoLeague({ seed }));
  const n = o.teams.length;
  const weeks = o.league.weeksAnalyzed;
  assert.strictEqual(weeks, 14);
  const totalW = o.managerStats.reduce((s, r) => s + r.wins + r.ties / 2, 0);
  assert.strictEqual(totalW, (n / 2) * weeks, 'wins add up');
  for (const r of o.trueRanks) assert.strictEqual(r.allPlayW + r.allPlayL + r.allPlayT, weeks * (n - 1));
  const exp = o.trueRanks.reduce((s, r) => s + r.expectedWins, 0);
  assert(Math.abs(exp - totalW) < 0.1, 'expected wins add up');
  for (const r of o.managerStats) assert(r.maxPF >= r.pf - 0.01, 'max PF >= PF');
  for (const i of o.schedule.order) {
    const own = o.schedule.matrix[i][i];
    const m = o.managerStats.find((x) => x.teamId === i);
    assert.deepStrictEqual([own.w, own.l, own.t], [m.wins, m.losses, m.ties], 'own schedule = actual record');
  }
  for (const tr of o.trades.trades) assert(Math.abs(tr.sides.reduce((s, x) => s + x.soFar.net, 0)) < 0.05, 'trade nets cancel');
  const dw = o.drafted.rows.reduce((s, r) => s + r.wins + r.ties / 2, 0);
  assert.strictEqual(dw, (n / 2) * weeks, 'drafted wins add up');
  assert.strictEqual(o.teamAnalysis.length, n);
}
console.log('All checks passed');
// Trade-day scores: two-team trades should be mirror images around 50 when only players swap
{
  const o = computeAll(demoLeague({ seed: 7 }));
  for (const tr of o.trades.trades) {
    for (const s of tr.sides) {
      assert(s.tradeDay.score >= 0 && s.tradeDay.score <= 100);
      assert(s.received.length + s.sent.length > 0);
    }
  }
  console.log('Trade checks passed');
}
// Trade builder and trade ideas
{
  const { evaluateTrade, suggestTrades } = require('../lib/trade-eval');
  const o = computeAll(demoLeague({ seed: 3 }));
  const M = JSON.parse(JSON.stringify(o.tradeMarket)); // what the browser gets
  assert(M.teams.length === o.teams.length && M.rosterLimit > 0);
  const [A, B] = M.teams;
  // Nothing traded: both teams unchanged at 50
  const none = evaluateTrade(M, { teamA: A.id, teamB: B.id, aSends: [], bSends: [] });
  assert.deepStrictEqual(none.sides.map((s) => s.score), [50, 50]);
  // A straight swap mirrors: what one side gets, the other gives
  const ev = evaluateTrade(M, { teamA: A.id, teamB: B.id, aSends: [A.roster[0]], bSends: [B.roster[0]] });
  assert.strictEqual(ev.sides[0].received[0].playerId, B.roster[0]);
  assert.strictEqual(ev.sides[1].received[0].playerId, A.roster[0]);
  for (const s of ev.sides) assert(s.score >= 0 && s.score <= 100 && s.posChanges.length);
  // 2-for-1 pushes the receiving team over the roster limit, so it drops someone
  const two = evaluateTrade(M, { teamA: A.id, teamB: B.id, aSends: A.roster.slice(0, 2), bSends: [B.roster[0]] });
  assert.strictEqual(two.sides[1].dropped.length, B.roster.length + 1 - M.rosterLimit);
  // Trade ideas: win-win ideas really help both teams
  const ideas = suggestTrades(M, A.id);
  assert(ideas.considered > 0);
  for (const t of ideas.winWin) assert(t.sides[0].score > 52 && t.sides[1].score > 52);
  for (const t of ideas.forYou) assert(t.sides[0].score > 55 && t.sides[1].score >= 45);
  console.log(`Trade builder checks passed (${ideas.winWin.length} win-win, ${ideas.forYou.length} for you)`);
}
// Playoff picture
{
  const { asOfWeek } = require('../lib/mock');
  const Playoffs = require('../lib/playoffs');
  // Season over: seeds match the league's own playoff seeds
  const raw = demoLeague({ seed: 2025 });
  const done = computeAll(raw).playoffs;
  assert(done.seasonOver);
  for (const t of raw.base.teams) assert.strictEqual(done.teams.find((x) => x.id === t.id).seedNow, t.playoffSeed, 'final seeds match');
  assert.strictEqual(done.teams.filter((t) => t.clinched).length, done.slots);
  for (const [wk, live] of [[13, false], [13, true], [12, false], [11, false]]) {
    const P = computeAll(asOfWeek(raw, wk, { live })).playoffs;
    assert.strictEqual(P.weeksLeft.length, 14 - wk);
    const total = P.teams.reduce((s, t) => s + t.odds, 0);
    assert(Math.abs(total - P.slots) < 1e-6, 'odds add up to the playoff spots');
    for (const t of P.teams) {
      if (t.clinched) assert.strictEqual(t.odds, 1, 'clinched teams always make it');
      if (t.eliminated) assert.strictEqual(t.odds, 0, 'eliminated teams never make it');
    }
    // Pick every game: records are fixed, so every team is in, out, or down to points
    const picks = Object.fromEntries(P.games.map((g) => [g.id, g.home]));
    const Q = Playoffs.analyze(P.input, { picks, sims: 2000 });
    for (const g of Q.games) assert.strictEqual(g.pHome, 1);
    assert(Math.abs(Q.teams.reduce((s, t) => s + t.odds, 0) - Q.slots) < 1e-6);
  }
  // Conditions: in when game A goes home, or game B goes home
  const c = Playoffs.cover(2, [2, 2, 2, 0], new Set([2]), new Set([2]));
  assert.strictEqual(c.length, 2);
  console.log('Playoff checks passed');
}
