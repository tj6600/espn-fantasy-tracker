'use strict';
// One-off test of a "relative positional rating" for one trade:
//   rating = player's avg points per game ÷ the #1 player at his position's avg × 100
// Usage: npm run rating-test -- <leagueId> <season>
// Private leagues: set ESPN_S2 and SWID environment variables first.
const { fetchLeague } = require('../lib/espn');
const { normalize } = require('../lib/stats');

const SIDES = [
  { label: 'JSN + Corum side', names: ['Smith-Njigba', 'Corum'] },
  { label: 'Montgomery + Irving + London side', names: ['David Montgomery', 'Irving', 'Drake London'] },
];

(async () => {
  const [leagueId, yearArg] = process.argv.slice(2);
  if (!leagueId) { console.log('Usage: npm run rating-test -- <leagueId> <season>'); process.exit(1); }
  const year = Number(yearArg) || new Date().getFullYear();
  console.log(`Fetching league ${leagueId}, season ${year}...`);
  const raw = await fetchLeague({ leagueId, year, espnS2: process.env.ESPN_S2, swid: process.env.SWID });
  const L = normalize(raw);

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

  const find = (n) => Object.values(L.players).find((p) => p.name.toLowerCase().includes(n.toLowerCase()));
  console.log(`\n#1 by position (min ${minGames} games):`);
  for (const [pos, t] of Object.entries(top)) console.log(`  ${pos.padEnd(5)} ${t.name} ${t.ppg.toFixed(1)}/wk`);

  for (const side of SIDES) {
    console.log(`\n${side.label}`);
    let total = 0;
    for (const n of side.names) {
      const p = find(n);
      if (!p) { console.log(`  ${n}: not found`); continue; }
      const a = avg[p.id];
      const t = top[p.pos];
      const rating = a && t ? (a.ppg / t.ppg) * 100 : null;
      total += rating || 0;
      console.log(`  ${p.name.padEnd(22)} ${p.pos.padEnd(3)} ${a ? `${a.ppg.toFixed(1)}/wk over ${a.games} games` : 'no games'}   vs #1 ${t ? t.ppg.toFixed(1) : '?'}   rating ${rating == null ? '—' : rating.toFixed(0)}`);
    }
    console.log(`  Total rating: ${total.toFixed(0)}`);
  }
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
