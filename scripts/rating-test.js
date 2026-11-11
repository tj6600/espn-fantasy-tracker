'use strict';
// One-off test of a "relative positional rating" for one trade:
//   vs #1:      rating = player's avg ÷ the #1 player at his position's avg × 100
//   vs waivers: rating = (player's avg − best free agent's avg) ÷ (#1's avg − best free agent's avg) × 100
//               0 = no better than the best player on waivers, 100 = as good as the #1
// Usage: npm run rating-test -- <leagueId> <season>
// Private leagues: set ESPN_S2 and SWID environment variables first.
const { fetchLeague, espnGet } = require('../lib/espn');
const { normalize } = require('../lib/stats');

const SLOT_OF = { QB: 0, RB: 2, WR: 4, TE: 6, 'D/ST': 16, K: 17 };
const POS_OF = { 1: 'QB', 2: 'RB', 3: 'WR', 4: 'TE', 5: 'K', 16: 'D/ST' };

// Players on waivers right now at one position, most-owned first
async function freeAgents(ctx, slot, sp) {
  const tries = [
    { players: { filterStatus: { value: ['FREEAGENT', 'WAIVERS'] }, filterSlotIds: { value: [slot] }, sortPercOwned: { sortPriority: 1, sortAsc: false }, limit: 40 } },
    { players: { filterStatus: { value: ['FREEAGENT', 'WAIVERS'] }, filterSlotIds: { value: [slot] }, limit: 40 } },
  ];
  let lastErr;
  for (const f of tries) {
    try {
      const data = await espnGet(ctx, [['view', 'kona_player_info'], ['scoringPeriodId', sp]], f);
      const list = (data.players || []).filter((e) => !e.onTeamId);
      if (list.length) return list.map((e) => e.player || e).filter((p) => p && p.id);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no free agents returned');
}
// Weekly game logs for a list of player ids (same request the site uses)
async function gameLogs(ctx, ids, last) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const data = await espnGet(ctx, [['view', 'kona_playercard']], { players: { filterIds: { value: ids.slice(i, i + 50) }, filterStatsForTopScoringPeriodIds: { value: last, additionalValue: [`00${ctx.year}`, `10${ctx.year}`] } } });
    out.push(...(data.players || []).map((e) => e.player || e));
  }
  return out;
}

const SIDES = [
  { label: 'JSN + Corum side', names: ['Smith-Njigba', 'Corum'] },
  { label: 'Montgomery + Irving + London side', names: ['David Montgomery', 'Irving', 'Drake London'] },
];

(async () => {
  const [leagueId, yearArg] = process.argv.slice(2);
  if (!leagueId) { console.log('Usage: npm run rating-test -- <leagueId> <season>'); process.exit(1); }
  const year = Number(yearArg) || new Date().getFullYear();
  console.log(`Fetching league ${leagueId}, season ${year}...`);
  const ctx = { leagueId, year, espnS2: process.env.ESPN_S2, swid: process.env.SWID, game: 'ffl' };
  const raw = await fetchLeague(ctx);
  const L = normalize(raw);
  const last = L.status.latestScoringPeriod || Math.max(...Object.keys(L.lineups).map(Number));
  const byeOfTeam = Object.fromEntries((raw.proTeams || []).map((t) => [t.id, t.byeWeek]));

  // Avg per game: weeks the player has a score (byes have none)
  const avg = {};
  for (const [pid, wk] of Object.entries(L.weekly)) {
    const v = Object.values(wk).filter((x) => x != null);
    if (v.length) avg[pid] = { ppg: v.reduce((a, b) => a + b, 0) / v.length, games: v.length };
  }
  const maxGames = Math.max(...Object.values(avg).map((a) => a.games));
  const minGames = Math.ceil(maxGames / 2); // the #1 must have played at least half the weeks
  const top = {};
  for (const [pid, a] of Object.entries(avg)) {
    const pos = L.players[pid]?.pos;
    if (!pos || a.games < minGames) continue;
    if (!top[pos] || a.ppg > top[pos].ppg) top[pos] = { ...a, name: L.players[pid].name };
  }

  // Best player on waivers at each position (by avg per game, byes skipped)
  const fa = {};
  console.log(`\nBest on waivers right now (min ${minGames} games):`);
  for (const pos of Object.keys(top)) {
    try {
      const list = await freeAgents(ctx, SLOT_OF[pos], last);
      const logs = await gameLogs(ctx, list.map((p) => p.id), last);
      for (const p of logs) {
        const bye = byeOfTeam[p.proTeamId];
        const v = (p.stats || []).filter((x) => x.statSourceId === 0 && x.statSplitTypeId === 1 && x.scoringPeriodId > 0 && x.scoringPeriodId <= last && (!x.seasonId || x.seasonId === year) && !(x.scoringPeriodId === bye && !x.appliedTotal)).map((x) => x.appliedTotal || 0);
        if (v.length < minGames || POS_OF[p.defaultPositionId] !== pos) continue;
        const ppg = v.reduce((a, b) => a + b, 0) / v.length;
        if (!fa[pos] || ppg > fa[pos].ppg) fa[pos] = { ppg, games: v.length, name: p.fullName };
      }
      console.log(`  ${pos.padEnd(5)} ${fa[pos] ? `${fa[pos].name} ${fa[pos].ppg.toFixed(1)}/wk` : `none with ${minGames}+ games (checked ${list.length})`}`);
    } catch (e) {
      console.log(`  ${pos.padEnd(5)} couldn't load waivers (${e.message})`);
    }
  }

  const find = (n) => Object.values(L.players).find((p) => p.name.toLowerCase().includes(n.toLowerCase()));
  console.log(`\n#1 by position (min ${minGames} games):`);
  for (const [pos, t] of Object.entries(top)) console.log(`  ${pos.padEnd(5)} ${t.name} ${t.ppg.toFixed(1)}/wk`);

  for (const side of SIDES) {
    console.log(`\n${side.label}`);
    let total = 0, totalW = 0;
    for (const n of side.names) {
      const p = find(n);
      if (!p) { console.log(`  ${n}: not found`); continue; }
      const a = avg[p.id];
      const t = top[p.pos];
      const w = fa[p.pos];
      const rating = a && t ? (a.ppg / t.ppg) * 100 : null;
      const vsW = a && t && w ? ((a.ppg - w.ppg) / (t.ppg - w.ppg)) * 100 : null;
      total += rating || 0;
      totalW += Math.max(0, vsW || 0);
      console.log(`  ${p.name.padEnd(22)} ${p.pos.padEnd(3)} ${a ? `${a.ppg.toFixed(1)}/wk over ${a.games} games` : 'no games'}   vs #1: ${rating == null ? '—' : rating.toFixed(0)}   vs waivers: ${vsW == null ? '—' : vsW.toFixed(0)}`);
    }
    console.log(`  Total vs #1: ${total.toFixed(0)}   Total vs waivers: ${totalW.toFixed(0)} (players below waiver level count as 0)`);
  }
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
