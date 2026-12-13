'use strict';
// Generates a fake, fully played-out league in the exact shape ESPN's API returns.
// Used for the "Try the demo" button and for tests.
const { optimalLineup, DEFAULT_ELIGIBLE } = require('./stats');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = ['Jalen', 'Marcus', 'Tyler', 'Devin', 'Chris', 'Andre', 'Josh', 'Malik', 'Brandon', 'Isaiah', 'Caleb', 'Derrick', 'Jordan', 'Trey', 'Kyle', 'Darius', 'Nate', 'Cole', 'Logan', 'Xavier', 'Miles', 'Evan', 'Rashad', 'Quinn'];
const LAST = ['Carter', 'Brooks', 'Hayes', 'Mitchell', 'Reed', 'Coleman', 'Bennett', 'Foster', 'Graham', 'Hughes', 'Jennings', 'Kirby', 'Lawson', 'Moss', 'Nash', 'Owens', 'Price', 'Rhodes', 'Sutton', 'Tate', 'Vance', 'Walsh', 'Young', 'Ziegler'];
const CITIES = ['Arlington', 'Bay City', 'Cedar Falls', 'Dover', 'Eastport', 'Fairview', 'Glendale', 'Harbor', 'Ironwood', 'Juniper', 'Kingston', 'Lakeside', 'Milford', 'Northgate', 'Oakridge', 'Pinecrest'];
const TEAM_NAMES = ['Gridiron Gurus', 'Fourth & Long', 'The Waiver Wire', 'Hail Mary Heroes', 'Red Zone Rebels', 'Blitz Brigade', 'End Zone Elite', 'Pigskin Prophets', 'Sunday Funday', 'Touchdown Tycoons', 'Bench Warmers', 'Fantasy Phantoms'];
const OWNERS = ['Alex P.', 'Jamie R.', 'Sam T.', 'Riley M.', 'Casey L.', 'Jordan K.', 'Taylor B.', 'Morgan D.', 'Drew S.', 'Avery H.', 'Quinn F.', 'Parker W.'];

function demoLeague({ teamsCount = 10, seed = 2025 } = {}) {
  const rand = rng(seed);
  const normal = () => { let u = 0, v = 0; while (!u) u = rand(); while (!v) v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  const year = 2025;
  const REG = 14, LAST_SP = 17;
  const slotCounts = { 0: 1, 2: 2, 4: 2, 6: 1, 23: 1, 16: 1, 17: 1, 20: 7, 21: 1 };

  // Player pool: [positionId, count, top mean, bottom mean, sd]
  const tiers = [[1, 32, 23, 11, 7], [2, 64, 19, 3, 7], [3, 80, 18, 3, 7], [4, 32, 13, 2, 5], [5, 32, 9, 6, 4], [16, 32, 10, 4, 5]];
  const players = [];
  let pid = 1000;
  const usedNames = new Set();
  const defNames = CITIES.concat(CITIES.map((c) => `${c} North`));
  for (const [posId, count, top, bot, sd] of tiers) {
    for (let i = 0; i < count; i++) {
      let name;
      if (posId === 16) name = `${defNames[i % defNames.length]} D/ST`;
      else {
        do { name = `${FIRST[Math.floor(rand() * FIRST.length)]} ${LAST[Math.floor(rand() * LAST.length)]}`; } while (usedNames.has(name));
        usedNames.add(name);
      }
      const base = top - ((top - bot) * i) / (count - 1);
      const trueMean = Math.max(1, base + normal() * 3); // breakouts and busts
      const bye = 5 + Math.floor(rand() * 10);
      const pts = {};
      for (let sp = 1; sp <= LAST_SP; sp++) {
        pts[sp] = sp === bye ? 0 : Math.round(Math.max(posId === 16 ? -4 : 0, trueMean + normal() * sd) * 10) / 10;
        if (sp !== bye && rand() < 0.03) pts[sp] = 0; // injury / inactive
      }
      players.push({ id: pid++, fullName: name, defaultPositionId: posId, eligibleSlots: DEFAULT_ELIGIBLE[posId], adp: base + normal() * 2.5, pts, byeWeek: bye });
    }
  }
  const byId = Object.fromEntries(players.map((p) => [p.id, p]));

  // Snake draft with simple roster needs
  const teams = Array.from({ length: teamsCount }, (_, i) => ({ id: i + 1, roster: [] }));
  const available = new Set(players.map((p) => p.id));
  const picks = [];
  const need = { 1: 2, 2: 5, 3: 5, 4: 2, 5: 1, 16: 1 };
  const posValue = { 1: 0.75, 2: 1.15, 3: 1.05, 4: 0.95, 5: 0.25, 16: 0.3 };
  const ROUNDS = 16;
  for (let r = 1; r <= ROUNDS; r++) {
    const order = r % 2 ? teams : [...teams].reverse();
    order.forEach((t, idx) => {
      const count = (pos) => t.roster.filter((id) => byId[id].defaultPositionId === pos).length;
      const cands = [...available].map((id) => byId[id]).filter((p) => {
        if ((p.defaultPositionId === 5 || p.defaultPositionId === 16) && r < 13) return false;
        return count(p.defaultPositionId) < need[p.defaultPositionId];
      });
      const late = r >= 15;
      const best = cands.sort((a, b) => b.adp * (late ? 1 : posValue[b.defaultPositionId]) - a.adp * (late ? 1 : posValue[a.defaultPositionId]))[0]
        || [...available].map((id) => byId[id])[0];
      if (late) {
        const k = cands.find((p) => p.defaultPositionId === (count(5) ? 16 : 5) && count(p.defaultPositionId) === 0);
        if (k) { take(k); return; }
      }
      take(best);
      function take(p) {
        available.delete(p.id);
        t.roster.push(p.id);
        picks.push({ overallPickNumber: picks.length + 1, roundId: r, roundPickNumber: idx + 1, playerId: p.id, teamId: t.id, keeper: false });
      }
    });
  }

  // Round-robin schedule
  const ids = teams.map((t) => t.id);
  const rr = [];
  const rot = [...ids];
  for (let w = 0; w < teamsCount - 1; w++) {
    const pairs = [];
    for (let i = 0; i < teamsCount / 2; i++) pairs.push([rot[i], rot[teamsCount - 1 - i]]);
    rr.push(pairs);
    rot.splice(1, 0, rot.pop());
  }
  const regPairs = Array.from({ length: REG }, (_, w) => rr[w % rr.length]);

  const recent = (p, sp) => { const v = []; for (let s = Math.max(1, sp - 3); s < sp; s++) v.push(p.pts[s]); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : p.adp; };
  const projOf = (p, sp) => (p.pts[sp] === 0 && sp >= 5 && sp <= 14 && p.byeWeek === sp ? 0 : Math.round(Math.max(0, 0.65 * p.adp + 0.35 * recent(p, sp)) * 10) / 10);
  const statsFor = (p, sp) => [
    { scoringPeriodId: sp, seasonId: year, statSourceId: 0, statSplitTypeId: 1, appliedTotal: p.pts[sp] },
    { scoringPeriodId: sp, seasonId: year, statSourceId: 1, statSplitTypeId: 1, appliedTotal: projOf(p, sp) },
    { scoringPeriodId: 0, seasonId: year, statSourceId: 1, statSplitTypeId: 0, appliedTotal: Math.round(Math.max(0, p.adp) * 17 * 10) / 10 },
  ];
  const transactions = {};
  const weeksSchedule = {};
  const schedule = [];
  let mid = 1;
  const rec = Object.fromEntries(ids.map((id) => [id, { wins: 0, losses: 0, ties: 0, pointsFor: 0, pointsAgainst: 0 }]));
  const txCount = Object.fromEntries(ids.map((id) => [id, { acquisitions: 0, drops: 0, trades: 0 }]));
  const skill = Object.fromEntries(ids.map((id) => [id, 0.5 + rand() * 0.5])); // lineup-setting skill
  const tradeWeeks = new Set([4, 6, 8, 10, 11]);
  let txId = 1;

  const setLineup = (t, sp) => {
    const cand = t.roster.map((id) => {
      const p = byId[id];
      const proj = 0.6 * p.adp + 0.4 * recent(p, sp) + normal() * (1 - skill[t.id]) * 6;
      return { playerId: id, points: p.pts[sp] === 0 && rand() < 0.5 * skill[t.id] ? -99 : proj, eligibleSlots: p.eligibleSlots };
    });
    const { lineup } = optimalLineup(cand, slotCounts);
    const slotOf = Object.fromEntries(lineup.map((x) => [x.playerId, x.slot]));
    return t.roster.map((id) => {
      const p = byId[id];
      return {
        playerId: id, lineupSlotId: slotOf[id] ?? 20,
        playerPoolEntry: {
          id, appliedStatTotal: p.pts[sp],
          player: { id, fullName: p.fullName, proTeamId: p.byeWeek, defaultPositionId: p.defaultPositionId, eligibleSlots: p.eligibleSlots, stats: statsFor(p, sp) },
        },
      };
    });
  };
  const teamById = Object.fromEntries(teams.map((t) => [t.id, t]));

  let seeds = null;
  for (let sp = 1; sp <= LAST_SP; sp++) {
    transactions[sp] = [];
    // Waiver moves: each team may swap its weakest bench player for the hottest free agent
    if (sp > 1) {
      for (const t of teams) {
        if (rand() > 0.55) continue;
        const fa = [...available].map((id) => byId[id]).filter((p) => p.defaultPositionId !== 5 && p.defaultPositionId !== 16)
          .sort((a, b) => recent(b, sp) - recent(a, sp))[0];
        const drop = [...t.roster].map((id) => byId[id]).filter((p) => p.defaultPositionId !== 5 && p.defaultPositionId !== 16)
          .sort((a, b) => (0.5 * a.adp + 0.5 * recent(a, sp)) - (0.5 * b.adp + 0.5 * recent(b, sp)))[0];
        if (!fa || !drop || recent(fa, sp) < 0.5 * drop.adp + 0.5 * recent(drop, sp) + 2) continue;
        t.roster = t.roster.filter((id) => id !== drop.id).concat(fa.id);
        available.delete(fa.id); available.add(drop.id);
        txCount[t.id].acquisitions++; txCount[t.id].drops++;
        const bid = 1 + Math.floor(rand() * 15);
        transactions[sp].push({ id: `tx${txId++}`, type: 'WAIVER', status: 'EXECUTED', scoringPeriodId: sp, teamId: t.id, bidAmount: bid, items: [
          { playerId: fa.id, fromTeamId: 0, toTeamId: t.id, type: 'ADD' }, { playerId: drop.id, fromTeamId: t.id, toTeamId: 0, type: 'DROP' }] });
        // Rival claims on the same player that lost out
        for (const o of teams) {
          if (o.id === t.id || rand() > 0.12) continue;
          transactions[sp].push({ id: `tx${txId++}`, type: 'WAIVER', status: 'FAILED_INVALIDPLAYERSOURCE', scoringPeriodId: sp, teamId: o.id, bidAmount: Math.floor(rand() * bid),
            items: [{ playerId: fa.id, fromTeamId: 0, toTeamId: o.id, type: 'ADD' }] });
        }
        if (rand() < 0.08) {
          transactions[sp].push({ id: `tx${txId++}`, type: 'WAIVER', status: 'FAILED_ROSTERLIMIT', scoringPeriodId: sp, teamId: t.id, bidAmount: 0,
            items: [{ playerId: [...available][Math.floor(rand() * 20)], fromTeamId: 0, toTeamId: t.id, type: 'ADD' }] });
        }
      }
    }
    // Trades
    if (tradeWeeks.has(sp)) {
      const [a, b] = [...ids].sort(() => rand() - 0.5).slice(0, 2).map((id) => teamById[id]);
      const pickFrom = (t) => t.roster.map((id) => byId[id]).filter((p) => [2, 3, 4].includes(p.defaultPositionId)).sort((x, y) => y.adp - x.adp)[1 + Math.floor(rand() * 4)];
      const pa = pickFrom(a), pb = pickFrom(b);
      const extra = rand() < 0.4 ? a.roster.map((id) => byId[id]).filter((p) => p.id !== pa.id && [2, 3].includes(p.defaultPositionId)).sort((x, y) => y.adp - x.adp)[4] : null;
      const items = [{ playerId: pa.id, fromTeamId: a.id, toTeamId: b.id, type: 'TRADE' }, { playerId: pb.id, fromTeamId: b.id, toTeamId: a.id, type: 'TRADE' }];
      if (extra) items.push({ playerId: extra.id, fromTeamId: a.id, toTeamId: b.id, type: 'TRADE' });
      for (const it of items) {
        teamById[it.fromTeamId].roster = teamById[it.fromTeamId].roster.filter((id) => id !== it.playerId);
        teamById[it.toTeamId].roster.push(it.playerId);
      }
      // keep rosters at 16 by dropping a bench body from whoever received more
      for (const t of [a, b]) while (t.roster.length > 16) {
        const d = t.roster.map((id) => byId[id]).filter((p) => p.defaultPositionId !== 5 && p.defaultPositionId !== 16).sort((x, y) => x.adp - y.adp)[0];
        t.roster = t.roster.filter((id) => id !== d.id); available.add(d.id); txCount[t.id].drops++;
      }
      for (const t of [a, b]) while (t.roster.length < 16) {
        const f = [...available].map((id) => byId[id]).filter((p) => p.defaultPositionId !== 5 && p.defaultPositionId !== 16).sort((x, y) => y.adp - x.adp)[0];
        t.roster.push(f.id); available.delete(f.id); txCount[t.id].acquisitions++;
      }
      txCount[a.id].trades++; txCount[b.id].trades++;
      // Shaped like real ESPN logs: the proposal shows as PENDING, the receiving team's
      // accept has no status, and an EXECUTED accept (by the sender) marks processing.
      const t0 = Date.UTC(year, 8, 1) + sp * 7 * 864e5;
      const proposal = { id: `tx${txId++}`, type: 'TRADE_PROPOSAL', status: 'PENDING', scoringPeriodId: sp, teamId: a.id, proposedDate: t0, items };
      const accept = { id: `tx${txId++}`, type: 'TRADE_ACCEPT', scoringPeriodId: sp, teamId: b.id, relatedTransactionId: proposal.id, proposedDate: t0 + 3 * 36e5, items: [] };
      const processed = { id: `tx${txId++}`, type: 'TRADE_ACCEPT', status: 'EXECUTED', scoringPeriodId: sp, teamId: a.id, relatedTransactionId: proposal.id, proposedDate: t0 + 24 * 36e5, items };
      transactions[sp].push(proposal, accept, processed);
      // Offers that didn't go through: declined, cancelled by the sender, or expired.
      // Like real ESPN, the original proposal is sometimes missing from the log.
      for (let k = 0; k < 3; k++) {
        const [x, y] = [...ids].sort(() => rand() - 0.5).slice(0, 2).map((id) => teamById[id]);
        const offerItems = [{ playerId: x.roster[2], fromTeamId: x.id, toTeamId: y.id, type: 'TRADE' }, { playerId: y.roster[2], fromTeamId: y.id, toTeamId: x.id, type: 'TRADE' }];
        const sent = t0 - 2 * 864e5 + k * 36e5;
        const orig = { id: `tx${txId++}`, type: 'TRADE_PROPOSAL', status: 'PENDING', scoringPeriodId: sp, teamId: x.id, proposedDate: sent, items: offerItems };
        const showOrig = rand() < 0.5;
        if (showOrig) transactions[sp].push(orig);
        const r = rand();
        const copy = (at) => ({ id: `tx${txId++}`, type: 'TRADE_PROPOSAL', status: 'CANCELED', scoringPeriodId: sp, teamId: x.id, relatedTransactionId: orig.id, proposedDate: at, items: offerItems });
        if (r < 0.45) {
          const at = sent + 5 * 36e5;
          transactions[sp].push({ id: `tx${txId++}`, type: 'TRADE_DECLINE', status: 'EXECUTED', scoringPeriodId: sp, teamId: y.id, relatedTransactionId: orig.id, proposedDate: at, items: [] });
          if (showOrig || rand() < 0.5) transactions[sp].push(copy(at + 200));
        } else if (r < 0.75) transactions[sp].push(copy(sent + 2.5 * 36e5));
        else if (showOrig) transactions[sp].push(copy(sent + 2 * 864e5));
      }
      // A trade that was accepted and then vetoed: the players never move
      const vb = teams.find((t) => t.id !== a.id && t.id !== b.id);
      const vetoItems = [{ playerId: a.roster[0], fromTeamId: a.id, toTeamId: vb.id, type: 'TRADE' }, { playerId: vb.roster[0], fromTeamId: vb.id, toTeamId: a.id, type: 'TRADE' }];
      const vAccept = { id: `tx${txId++}`, type: 'TRADE_ACCEPT', scoringPeriodId: sp, teamId: vb.id, items: vetoItems };
      transactions[sp].push(vAccept, { id: `tx${txId++}`, type: 'TRADE_VETO', status: 'EXECUTED', scoringPeriodId: sp, relatedTransactionId: vAccept.id, items: [] });
    }

    // Matchups for this period
    let pairs;
    let tier = 'NONE';
    if (sp <= REG) pairs = regPairs[sp - 1];
    else {
      if (!seeds) seeds = [...ids].sort((x, y) => rec[y].wins - rec[x].wins || rec[y].pointsFor - rec[x].pointsFor);
      tier = 'WINNERS_BRACKET';
      if (sp === 15) pairs = [[seeds[0], seeds[3]], [seeds[1], seeds[2]]];
      else if (sp === 16) {
        const prev = schedule.filter((m) => m.matchupPeriodId === 15);
        const win = (m) => (m.winner === 'HOME' ? m.home.teamId : m.away.teamId);
        const lose = (m) => (m.winner === 'HOME' ? m.away.teamId : m.home.teamId);
        pairs = [[win(prev[0]), win(prev[1])], [lose(prev[0]), lose(prev[1])]];
      } else pairs = [];
    }
    weeksSchedule[sp] = [];
    for (const [h, a] of pairs) {
      const he = setLineup(teamById[h], sp), ae = setLineup(teamById[a], sp);
      const tot = (es) => Math.round(es.filter((e) => ![20, 21].includes(e.lineupSlotId)).reduce((s, e) => s + e.playerPoolEntry.appliedStatTotal, 0) * 100) / 100;
      const hp = tot(he), ap = tot(ae);
      const m = {
        id: mid++, matchupPeriodId: sp, playoffTierType: tier,
        winner: hp > ap ? 'HOME' : hp < ap ? 'AWAY' : 'TIE',
        home: { teamId: h, totalPoints: hp }, away: { teamId: a, totalPoints: ap },
      };
      schedule.push(m);
      weeksSchedule[sp].push({ ...m, home: { ...m.home, rosterForCurrentScoringPeriod: { entries: he } }, away: { ...m.away, rosterForCurrentScoringPeriod: { entries: ae } } });
      if (sp <= REG) {
        rec[h].pointsFor += hp; rec[h].pointsAgainst += ap; rec[a].pointsFor += ap; rec[a].pointsAgainst += hp;
        if (hp > ap) { rec[h].wins++; rec[a].losses++; } else if (hp < ap) { rec[a].wins++; rec[h].losses++; } else { rec[h].ties++; rec[a].ties++; }
      }
    }
  }
  const finals = schedule.filter((m) => m.matchupPeriodId === 16);
  const finalOrder = [];
  for (const m of finals) { const w = m.winner === 'HOME' ? m.home.teamId : m.away.teamId; const l = w === m.home.teamId ? m.away.teamId : m.home.teamId; finalOrder.push(w, l); }
  for (const id of seeds) if (!finalOrder.includes(id)) finalOrder.push(id);

  const members = ids.map((id) => ({ id: `{MEMBER-${id}}`, displayName: OWNERS[id - 1] }));
  const base = {
    id: 'demo', seasonId: year, scoringPeriodId: LAST_SP,
    settings: {
      name: 'Demo League (sample data)',
      scheduleSettings: { matchupPeriodCount: REG, playoffTeamCount: 4, playoffSeedingRule: 'TOTAL_POINTS_SCORED', matchupPeriods: Object.fromEntries(Array.from({ length: LAST_SP }, (_, i) => [String(i + 1), [i + 1]])) },
      rosterSettings: { lineupSlotCounts: slotCounts },
    },
    status: { currentMatchupPeriod: LAST_SP, latestScoringPeriod: LAST_SP, finalScoringPeriod: LAST_SP },
    members,
    teams: teams.map((t) => ({
      id: t.id, abbrev: TEAM_NAMES[t.id - 1].split(' ').map((w) => w[0]).join('').slice(0, 4).toUpperCase(), name: TEAM_NAMES[t.id - 1],
      owners: [`{MEMBER-${t.id}}`], record: { overall: rec[t.id] }, playoffSeed: seeds.indexOf(t.id) + 1,
      rankCalculatedFinal: finalOrder.indexOf(t.id) + 1, transactionCounter: txCount[t.id],
      roster: { entries: t.roster.map((id) => ({ playerId: id, playerPoolEntry: { player: { id, fullName: byId[id].fullName, defaultPositionId: byId[id].defaultPositionId, eligibleSlots: byId[id].eligibleSlots } } })) },
    })),
    schedule,
    draftDetail: { drafted: true, picks },
  };
  const weeks = Object.fromEntries(Object.entries(weeksSchedule).map(([sp, s]) => [sp, { schedule: s, transactions: transactions[sp] }]));
  const draftedOrTraded = new Set(picks.map((p) => p.playerId));
  for (const list of Object.values(transactions)) for (const t of list) for (const it of t.items) draftedOrTraded.add(it.playerId);
  const playercards = [...draftedOrTraded].map((id) => {
    const p = byId[id];
    return { id, player: { id, fullName: p.fullName, proTeamId: p.byeWeek, defaultPositionId: p.defaultPositionId, eligibleSlots: p.eligibleSlots,
      stats: Object.keys(p.pts).flatMap((sp) => statsFor(p, Number(sp))) } };
  });
  // NFL teams and their bye weeks (in the demo, one team per bye week)
  const proTeams = [...new Set(players.map((p) => p.byeWeek))].map((w) => ({ id: w, byeWeek: w }));
  // Free agents at season's end (what the waiver wire looks like now)
  const freeAgents = [...available].map((id) => byId[id]).sort((a, b) => b.adp - a.adp).slice(0, 120)
    .map((p) => ({ id: p.id, fullName: p.fullName, proTeamId: p.byeWeek, defaultPositionId: p.defaultPositionId, eligibleSlots: p.eligibleSlots, stats: Object.keys(p.pts).flatMap((sp) => statsFor(p, Number(sp))) }));
  return { base, weeks, players: playercards, proTeams, freeAgents, meta: { leagueId: 'demo', year, fetchedAt: new Date().toISOString(), warnings: [] } };
}

// The same league as it looked partway through: regular-season weeks after `week`
// not played yet. With live: true, week + 1 is in progress (about half the starters
// have played). Used for the playoff picture demo and tests.
function asOfWeek(raw, week, { live = false } = {}) {
  const R = JSON.parse(JSON.stringify(raw));
  const b = R.base;
  const reg = b.settings.scheduleSettings.matchupPeriodCount;
  const liveWk = live ? week + 1 : null;
  const startedPlayers = new Set();
  const liveTotals = {};
  if (liveWk && R.weeks[liveWk]) {
    for (const m of R.weeks[liveWk].schedule) {
      for (const side of [m.home, m.away]) {
        let tot = 0;
        side.rosterForCurrentScoringPeriod.entries.forEach((e, i) => {
          if (i % 2 === 0) { startedPlayers.add(e.playerId); if (![20, 21].includes(e.lineupSlotId)) tot += e.playerPoolEntry.appliedStatTotal; } else e.playerPoolEntry.appliedStatTotal = 0;
        });
        side.totalPoints = Math.round(tot * 100) / 100;
        liveTotals[side.teamId] = side.totalPoints;
      }
      m.winner = 'UNDECIDED';
    }
  }
  const keepStat = (s, pid) => !(s.statSourceId === 0 && s.scoringPeriodId > week) || (s.scoringPeriodId === liveWk && startedPlayers.has(pid));
  for (const w of Object.keys(R.weeks)) if (Number(w) > week && Number(w) !== liveWk) delete R.weeks[w];
  for (const w of Object.values(R.weeks)) for (const m of w.schedule) for (const side of [m.home, m.away]) {
    for (const e of side.rosterForCurrentScoringPeriod?.entries || []) { const p = e.playerPoolEntry.player; if (p.stats) p.stats = p.stats.filter((s) => keepStat(s, p.id)); }
  }
  for (const list of [R.players, R.freeAgents]) for (const e of list || []) { const p = e.player || e; if (p.stats) p.stats = p.stats.filter((s) => keepStat(s, p.id)); }
  b.schedule = b.schedule.filter((m) => m.matchupPeriodId <= reg).map((m) => {
    if (m.matchupPeriodId <= week) return m;
    if (m.matchupPeriodId === liveWk) return { ...m, winner: 'UNDECIDED', home: { ...m.home, totalPoints: liveTotals[m.home.teamId] || 0 }, away: { ...m.away, totalPoints: liveTotals[m.away.teamId] || 0 } };
    return { ...m, winner: 'UNDECIDED', home: { ...m.home, totalPoints: 0 }, away: { ...m.away, totalPoints: 0 } };
  });
  for (const t of b.teams) { t.playoffSeed = null; t.rankCalculatedFinal = null; }
  b.status = { ...b.status, currentMatchupPeriod: liveWk || week + 1, latestScoringPeriod: liveWk || week };
  b.scoringPeriodId = liveWk || week + 1;
  b.settings.name += ` · as of week ${week}${liveWk ? `, week ${liveWk} in progress` : ''}`;
  return R;
}

module.exports = { demoLeague, asOfWeek };
