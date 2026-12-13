'use strict';
// Turns raw ESPN league data into every stat the site shows.
const { optimalLineup, evaluateTrade, letter, curve, DEPTH_ROLES, RATING_SCALE, LINEUP_SCALE } = require('./trade-eval');
const Playoffs = require('./playoffs');

const SLOT_NAMES = {
  0: 'QB', 1: 'TQB', 2: 'RB', 3: 'RB/WR', 4: 'WR', 5: 'WR/TE', 6: 'TE', 7: 'OP', 8: 'DT', 9: 'DE',
  10: 'LB', 11: 'DL', 12: 'CB', 13: 'S', 14: 'DB', 15: 'DP', 16: 'D/ST', 17: 'K', 18: 'P', 19: 'HC',
  20: 'BE', 21: 'IR', 23: 'FLEX', 24: 'ER',
};
const POS_NAMES = { 1: 'QB', 2: 'RB', 3: 'WR', 4: 'TE', 5: 'K', 7: 'P', 9: 'DT', 10: 'DE', 11: 'LB', 12: 'CB', 13: 'S', 14: 'HC', 16: 'D/ST' };
const POS_ORDER = ['QB', 'RB', 'WR', 'TE', 'D/ST', 'K', 'DT', 'DE', 'LB', 'CB', 'S', 'P', 'HC'];
const BENCH = 20;
const NON_STARTING = new Set([20, 21, 24]);
// How many positions can fill a slot. Fill the narrow slots first, then flex.
const SLOT_WIDTH = { 3: 2, 5: 2, 11: 2, 14: 2, 23: 3, 7: 4, 15: 6 };
const DEFAULT_ELIGIBLE = {
  1: [0, 7, 20, 21], 2: [2, 3, 23, 7, 20, 21], 3: [4, 3, 5, 23, 7, 20, 21], 4: [6, 5, 23, 7, 20, 21],
  5: [17, 20, 21], 16: [16, 20, 21], 7: [18, 20, 21],
};

const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
const sum = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const stdev = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(sum(a.map((x) => (x - m) ** 2)) / (a.length - 1));
};

function actualPoints(player, sp, year) {
  const s = (player?.stats || []).find((x) =>
    x.scoringPeriodId === sp && x.statSourceId === 0 && x.statSplitTypeId === 1 && (!year || !x.seasonId || x.seasonId === year));
  return s ? s.appliedTotal : undefined;
}

// ---------------------------------------------------------------------------
// Normalize ESPN's shape into something easy to compute on
// ---------------------------------------------------------------------------
function normalize(raw) {
  const b = raw.base;
  const year = b.seasonId || raw.meta?.year;
  const settings = b.settings || {};
  const sched = settings.scheduleSettings || {};
  const slotCounts = settings.rosterSettings?.lineupSlotCounts || {};
  const periodMap = sched.matchupPeriods || {};
  const spToPeriod = {};
  const periodToSps = {};
  for (const [mp, list] of Object.entries(periodMap)) {
    periodToSps[mp] = list;
    for (const sp of list) spToPeriod[sp] = Number(mp);
  }
  const periodOf = (sp) => spToPeriod[sp] ?? sp;
  const spsOf = (p) => periodToSps[p] || [p];

  const regCount = sched.matchupPeriodCount
    || Math.max(0, ...(b.schedule || []).filter((m) => m.playoffTierType === 'NONE').map((m) => m.matchupPeriodId));

  const memberName = {};
  for (const m of b.members || []) {
    memberName[m.id] = m.displayName || [m.firstName, m.lastName].filter(Boolean).join(' ') || 'Unknown';
  }

  const teams = (b.teams || []).map((t) => ({
    id: t.id,
    name: (t.name || [t.location, t.nickname].filter(Boolean).join(' ') || `Team ${t.id}`).trim(),
    abbrev: t.abbrev || `T${t.id}`,
    owner: (t.owners || []).map((o) => memberName[o] || 'Unknown').join(', ') || 'Unknown',
    logo: t.logo || null,
    seed: t.playoffSeed || null,
    finalRank: t.rankCalculatedFinal || null,
    txn: t.transactionCounter || {},
  }));
  const teamById = Object.fromEntries(teams.map((t) => [t.id, t]));

  const matchups = (b.schedule || []).map((m) => ({
    period: m.matchupPeriodId,
    home: m.home?.teamId,
    away: m.away?.teamId,
    homePts: m.home?.totalPoints ?? 0,
    awayPts: m.away?.totalPoints ?? 0,
    playoff: (m.playoffTierType && m.playoffTierType !== 'NONE') || m.matchupPeriodId > regCount,
    done: !!m.winner && m.winner !== 'UNDECIDED',
  }));

  const players = {};
  const weekly = {}; // playerId -> { sp: points }
  const addPlayer = (p) => {
    if (!p || p.id == null) return;
    const cur = players[p.id] || {};
    const posId = p.defaultPositionId ?? cur.posId;
    players[p.id] = {
      id: p.id,
      name: p.fullName || cur.name || `Player ${p.id}`,
      posId,
      pos: POS_NAMES[posId] || cur.pos || '?',
      proTeamId: p.proTeamId ?? cur.proTeamId,
      eligibleSlots: (p.eligibleSlots && p.eligibleSlots.length ? p.eligibleSlots : cur.eligibleSlots) || DEFAULT_ELIGIBLE[posId] || [20],
    };
  };
  const setPts = (pid, sp, pts, override) => {
    if (pts == null || Number.isNaN(pts)) return;
    weekly[pid] = weekly[pid] || {};
    if (override || weekly[pid][sp] == null) weekly[pid][sp] = pts;
  };

  // ESPN projections: statSourceId 1. Weekly split (1) per scoring period, season split (0) for the whole year.
  const proj = {}; // playerId -> { sp: projected points }
  const seasonProj = {}; // playerId -> projected season total
  const collectProj = (p) => {
    for (const s of p?.stats || []) {
      if (s.statSourceId !== 1 || (s.seasonId && s.seasonId !== year)) continue;
      if (s.statSplitTypeId === 1 && s.scoringPeriodId > 0) (proj[p.id] = proj[p.id] || {})[s.scoringPeriodId] = s.appliedTotal;
      else if (s.statSplitTypeId === 0 && s.appliedTotal != null) seasonProj[p.id] = s.appliedTotal;
    }
  };

  // Current rosters (mRoster): who's on each team right now, and who's in an IR slot
  const currentRosters = {};
  for (const t of b.teams || []) {
    const r = (currentRosters[t.id] = { roster: [], ir: [] });
    for (const e of t.roster?.entries || []) {
      addPlayer(e.playerPoolEntry?.player); collectProj(e.playerPoolEntry?.player);
      const pid = e.playerId ?? e.playerPoolEntry?.player?.id;
      if (pid == null) continue;
      r.roster.push(pid);
      if (e.lineupSlotId === 21) r.ir.push(pid);
    }
  }

  // Game logs (any roster or none)
  for (const entry of raw.players || []) {
    const p = entry.player || entry;
    addPlayer(p);
    collectProj(p);
    for (const s of p.stats || []) {
      if (s.statSourceId === 0 && s.statSplitTypeId === 1 && (!s.seasonId || s.seasonId === year) && s.scoringPeriodId > 0) {
        setPts(p.id, s.scoringPeriodId, s.appliedTotal, false);
      }
    }
  }
  const hasGameLogs = (raw.players || []).length > 0;

  // Players on waivers now: known players too (projections, game logs), so ratings
  // can compare against the whole position, not just rostered players
  const freeAgentIds = new Set();
  for (const p of raw.freeAgents || []) {
    if (!p || p.id == null) continue;
    freeAgentIds.add(p.id);
    addPlayer(p);
    collectProj(p);
    for (const s of p.stats || []) {
      if (s.statSourceId === 0 && s.statSplitTypeId === 1 && (!s.seasonId || s.seasonId === year) && s.scoringPeriodId > 0) setPts(p.id, s.scoringPeriodId, s.appliedTotal, false);
    }
  }

  // Weekly lineups (box scores). These are the source of truth for rostered players.
  const lineups = {}; // sp -> teamId -> [{playerId, slot, points}]
  const txById = new Map();
  for (const [spKey, w] of Object.entries(raw.weeks || {})) {
    const sp = Number(spKey);
    const period = periodOf(sp);
    for (const tx of w.transactions || []) txById.set(tx.id ?? `${sp}-${txById.size}`, tx);
    for (const m of w.schedule || []) {
      if (m.matchupPeriodId !== period) continue;
      for (const side of [m.home, m.away]) {
        const entries = side?.rosterForCurrentScoringPeriod?.entries;
        if (!entries) continue;
        const list = entries.map((e) => {
          const pl = e.playerPoolEntry?.player;
          addPlayer(pl);
          collectProj(pl);
          const pid = e.playerId ?? pl?.id;
          let pts = actualPoints(pl, sp, year);
          if (pts == null) pts = e.playerPoolEntry?.appliedStatTotal ?? 0;
          setPts(pid, sp, pts, true);
          return { playerId: pid, slot: e.lineupSlotId, points: pts };
        });
        lineups[sp] = lineups[sp] || {};
        lineups[sp][side.teamId] = list;
      }
    }
  }
  for (const tx of b.transactions || []) txById.set(tx.id, tx);

  // Bye weeks aren't games: drop them from players' weekly scores so they don't
  // count as 0-point games in averages. (Lineup totals keep them: a starter on bye
  // really did score 0 for that team.)
  const byeOfTeam = Object.fromEntries((raw.proTeams || []).filter((t) => t.byeWeek > 0).map((t) => [t.id, t.byeWeek]));
  const byeOf = (pid) => byeOfTeam[players[pid]?.proTeamId] ?? null;
  for (const [pid, wk] of Object.entries(weekly)) {
    const bye = byeOf(pid);
    if (bye != null && wk[bye] != null && wk[bye] === 0) delete wk[bye];
  }

  // Waiver / free-agent adds and drops
  const moves = [];
  const seenMove = new Set();
  for (const tx of txById.values()) {
    if (tx.status !== 'EXECUTED' || String(tx.type || '').startsWith('TRADE')) continue;
    for (const it of tx.items || []) {
      if (!(it.playerId > 0) || (it.type !== 'ADD' && it.type !== 'DROP')) continue;
      const teamId = it.type === 'ADD' ? it.toTeamId : it.fromTeamId;
      const sp = tx.scoringPeriodId || 1;
      const key = `${it.type}:${it.playerId}:${teamId}:${sp}`;
      if (seenMove.has(key) || !teamId) continue;
      seenMove.add(key);
      moves.push({ kind: it.type, teamId, playerId: it.playerId, sp, waiver: tx.type === 'WAIVER', bid: tx.type === 'WAIVER' ? (tx.bidAmount ?? null) : null, txId: tx.id ?? null, date: tx.processDate || tx.proposedDate || 0 });
    }
  }
  moves.sort((a, c) => a.sp - c.sp || a.date - c.date);

  // Waiver claims, won and lost. ESPN marks a claim EXECUTED when it goes through and
  // FAILED_<reason> when it doesn't (another team had priority or a higher bid, roster full, etc.).
  const claims = [];
  for (const tx of txById.values()) {
    if (tx.type !== 'WAIVER') continue;
    const status = String(tx.status || '');
    if (status !== 'EXECUTED' && !status.startsWith('FAILED')) continue; // skip pending / canceled
    const add = (tx.items || []).find((it) => it.type === 'ADD' && it.playerId > 0);
    const teamId = tx.teamId ?? add?.toTeamId;
    if (!teamId || !add) continue;
    claims.push({ teamId, playerId: add.playerId, sp: tx.scoringPeriodId || 1, won: status === 'EXECUTED', reason: status, bid: tx.bidAmount ?? null });
  }

  // Trades. ESPN's trade log is messy: accepts often carry no players or status, and
  // proposals that went through can be marked CANCELED. So the weekly rosters are the
  // source of truth: a player who goes straight from one team to another (no waiver
  // or free-agent add in between) was traded. The log is only used to group players
  // into the right deals and to date them.
  const seen = new Set();
  const trades = [];
  const currentRoster = {};
  for (const t of b.teams || []) currentRoster[t.id] = new Set((t.roster?.entries || []).map((e) => e.playerId));
  const draftOwner = {};
  for (const pk of b.draftDetail?.picks || []) if (pk.playerId > 0) draftOwner[pk.playerId] = pk.teamId;
  const weekSps = Object.keys(lineups).map(Number).sort((a, c) => a - c);
  // Snapshot 0 = draft results, so trades made before week 1 are caught too
  const obsSps = (Object.keys(draftOwner).length ? [0] : []).concat(weekSps);
  const nowSp = (weekSps[weekSps.length - 1] || 0) + 1; // "current roster" snapshot
  const ownerAt = (pid, sp) => {
    if (sp === 0) return draftOwner[pid] ?? null;
    if (sp === nowSp) {
      for (const [t, set] of Object.entries(currentRoster)) if (set.has(pid)) return Number(t);
      return null;
    }
    for (const [t, list] of Object.entries(lineups[sp] || {})) if (list.some((e) => e.playerId === pid)) return Number(t);
    return null;
  };
  const addedBy = (pid, tid, from, to) => moves.some((m) => m.kind === 'ADD' && m.playerId === pid && m.teamId === tid && m.sp > from && m.sp <= to);
  const allPids = new Set();
  for (const sp of weekSps) for (const list of Object.values(lineups[sp])) for (const e of list) allPids.add(e.playerId);
  for (const pid of Object.keys(draftOwner)) allPids.add(Number(pid));
  for (const set of Object.values(currentRoster)) for (const pid of set) allPids.add(pid);
  // Ownership history per player: draft, every weekly roster, the current roster, plus
  // waiver/free-agent adds and drops (placed just before the week they happened).
  const movesByPid = {};
  for (const m of moves) (movesByPid[m.playerId] = movesByPid[m.playerId] || []).push(m);
  for (const m of moves) allPids.add(m.playerId);
  const timeline = (pid) => {
    const obs = [...obsSps, nowSp].map((sp) => ({ sp, o: ownerAt(pid, sp), snap: true }));
    for (const m of movesByPid[pid] || []) obs.push({ sp: m.sp - 0.5, o: m.kind === 'ADD' ? m.teamId : null, kind: m.kind, team: m.teamId });
    return obs.sort((a, c) => a.sp - c.sp || (a.kind === 'DROP' ? -1 : 1));
  };
  const rosterMoves = []; // { playerId, fromTeamId, toTeamId, sp }
  for (const pid of allPids) {
    let prev = null;
    for (const x of timeline(pid)) {
      if (x.kind === 'DROP') { if (!prev || prev.team === x.team) prev = null; continue; }
      if (x.kind === 'ADD') { prev = { team: x.o, sp: x.sp }; continue; }
      const sp = x.sp, o = x.o;
      if (o == null) {
        // Off every roster = free agency. But if his team just had no game that week
        // (playoffs, bye), we simply didn't see him.
        if (sp !== nowSp && sp !== 0 && prev && lineups[sp]?.[prev.team]) prev = null;
        continue;
      }
      if (prev && prev.team !== o && !addedBy(pid, o, prev.sp, sp)) {
        rosterMoves.push({ playerId: pid, fromTeamId: prev.team, toTeamId: o, sp: Math.min(sp, nowSp - 1) || 1, prevSp: prev.sp });
      }
      prev = { team: o, sp };
    }
  }
  const moveKey = (it) => `${it.playerId}:${it.fromTeamId}>${it.toTeamId}`;
  const unused = new Map(rosterMoves.map((m) => [moveKey(m), m]));

  // 1) Deals from the trade log whose every player really moved
  const tradeOrder = (t) => (t === 'TRADE_ACCEPT' ? 0 : t === 'TRADE_UPHOLD' ? 1 : 2);
  const logged = [...txById.values()].filter((tx) => String(tx.type || '').includes('TRADE')).sort((a, c) => tradeOrder(a.type) - tradeOrder(c.type));
  for (const tx of logged) {
    const items = (tx.items || []).filter((it) => it.playerId > 0 && it.fromTeamId > 0 && it.toTeamId > 0 && it.fromTeamId !== it.toTeamId);
    if (!items.length || !items.every((it) => unused.has(moveKey(it)))) continue;
    const sig = items.map(moveKey).sort().join('|');
    if (seen.has(sig)) continue;
    seen.add(sig);
    const sps = items.map((it) => unused.get(moveKey(it)).sp);
    for (const it of items) unused.delete(moveKey(it));
    // Week of the trade: the logged week if it fits the roster change, else the week players switched
    const logSp = tx.scoringPeriodId;
    const sp = logSp && logSp <= Math.min(...sps) ? logSp : Math.min(...sps);
    trades.push({ id: tx.id, sp, date: tx.processDate || tx.acceptedDate || tx.proposedDate || null, items: items.map((it) => ({ playerId: it.playerId, fromTeamId: it.fromTeamId, toTeamId: it.toTeamId, type: 'TRADE' })), source: 'log' });
  }
  // 1b) Logged deals where most players moved and the rest left the old team right after
  //     (e.g. a traded player the new team cut before the next week's lineup)
  const leftRightAfter = (it, sp) => {
    const tl = timeline(it.playerId).filter((x) => x.snap);
    const before = [...tl].reverse().find((x) => x.sp <= sp && x.o != null);
    const after = tl.find((x) => x.sp > sp);
    return before?.o === it.fromTeamId && after && after.o !== it.fromTeamId;
  };
  for (const tx of logged) {
    const items = (tx.items || []).filter((it) => it.playerId > 0 && it.fromTeamId > 0 && it.toTeamId > 0 && it.fromTeamId !== it.toTeamId);
    if (!items.length) continue;
    const sig = items.map(moveKey).sort().join('|');
    if (seen.has(sig)) continue;
    const sp = tx.scoringPeriodId || 1;
    const exact = items.filter((it) => unused.has(moveKey(it)));
    if (!exact.length) continue;
    const reached = (it) => timeline(it.playerId).some((x) => x.snap && x.sp >= sp && x.o === it.toTeamId);
    if (!items.every((it) => unused.has(moveKey(it)) || leftRightAfter(it, sp) || reached(it))) continue;
    seen.add(sig);
    const sps = exact.map((it) => unused.get(moveKey(it)).sp);
    for (const it of exact) unused.delete(moveKey(it));
    trades.push({ id: tx.id, sp: Math.min(sp, ...sps), date: tx.processDate || tx.acceptedDate || tx.proposedDate || null, items: items.map((it) => ({ playerId: it.playerId, fromTeamId: it.fromTeamId, toTeamId: it.toTeamId, type: 'TRADE' })), source: 'log' });
  }
  // 2) Any other team-to-team moves, grouped by week and pair of teams
  const groups = {};
  for (const m of unused.values()) {
    const key = `${m.sp}:${Math.min(m.fromTeamId, m.toTeamId)}-${Math.max(m.fromTeamId, m.toTeamId)}`;
    (groups[key] = groups[key] || []).push(m);
  }
  for (const [key, items] of Object.entries(groups)) {
    const sig = items.map(moveKey).sort().join('|');
    if (seen.has(sig)) continue;
    seen.add(sig);
    trades.push({ id: `roster-${key}`, sp: items[0].sp, date: null, items: items.map((it) => ({ playerId: it.playerId, fromTeamId: it.fromTeamId, toTeamId: it.toTeamId, type: 'TRADE' })), source: 'rosters' });
  }
  // For troubleshooting: logged deals that weren't counted but whose players did reach the new team at some point
  const nameOf = (pid) => players[pid]?.name || `Player ${pid}`;
  const possibleMissed = [];
  const usedSigs = new Set(trades.map((t) => t.items.map(moveKey).sort().join('|')));
  for (const tx of logged) {
    const items = (tx.items || []).filter((it) => it.playerId > 0 && it.fromTeamId > 0 && it.toTeamId > 0 && it.fromTeamId !== it.toTeamId);
    const sig = items.map(moveKey).sort().join('|');
    if (!items.length || usedSigs.has(sig)) continue;
    const sp = tx.scoringPeriodId || 0;
    if (!items.some((it) => timeline(it.playerId).some((x) => x.snap && x.sp >= sp && x.o === it.toTeamId))) continue;
    usedSigs.add(sig);
    possibleMissed.push({ type: tx.type, status: tx.status ?? null, week: sp, players: items.map((it) => ({
      name: nameOf(it.playerId), from: it.fromTeamId, to: it.toTeamId,
      owners: timeline(it.playerId).filter((x) => x.snap).map((x) => `${x.sp === 0 ? 'draft' : x.sp === nowSp ? 'now' : `wk${x.sp}`}:${x.o ?? 'FA'}`).join(' '),
    })) });
  }
  const tradeDebug = { rosterMoves: rosterMoves.length, fromLog: trades.filter((t) => t.source === 'log').length, fromRosters: trades.filter((t) => t.source === 'rosters').length, possibleMissed: possibleMissed.slice(0, 20) };
  // Better source: each TRADE_ACCEPT points at the proposal it accepted, and that
  // proposal lists exactly who went where. When we have it, trust it over rosters.
  // (Veto records are just votes, so a trade only counts if players actually moved.)
  const fromAccepts = [];
  let unresolvedAccepts = 0;
  const seenProposals = new Set();
  const acceptList = [...txById.values()].filter((t) => t.type === 'TRADE_ACCEPT' && t.status !== 'CANCELED')
    .sort((x, y) => ((y.items || []).length > 0) - ((x.items || []).length > 0) || (y.status === 'EXECUTED') - (x.status === 'EXECUTED'));
  for (const acc of acceptList) {
    // ESPN can log two accept records for one trade; count each proposal once
    if (acc.relatedTransactionId) {
      if (seenProposals.has(acc.relatedTransactionId)) continue;
      seenProposals.add(acc.relatedTransactionId);
    }
    const prop = txById.get(acc.relatedTransactionId);
    const tradeItems = (t) => (t?.items || []).filter((it) => it.type === 'TRADE' && it.playerId > 0 && it.fromTeamId > 0 && it.toTeamId > 0 && it.fromTeamId !== it.toTeamId);
    const items = tradeItems(acc).length ? tradeItems(acc) : tradeItems(prop);
    if (!items.length) { unresolvedAccepts++; continue; }
    const sp = acc.scoringPeriodId || prop?.scoringPeriodId || 1;
    const moved = items.some((it) => {
      const tl = timeline(it.playerId).filter((x) => x.snap);
      const reached = tl.some((x) => x.sp >= sp && x.o === it.toTeamId);
      const next = tl.find((x) => x.sp >= sp && x.o != null);
      return reached || (next && next.o !== it.fromTeamId);
    });
    if (!moved) continue; // vetoed or never processed
    fromAccepts.push({ id: acc.id, sp, date: acc.processDate || acc.proposedDate || prop.proposedDate || null,
      items: items.map((it) => ({ playerId: it.playerId, fromTeamId: it.fromTeamId, toTeamId: it.toTeamId, type: 'TRADE' })), source: 'accepted proposal' });
  }
  if (fromAccepts.length) {
    const covered = new Set(fromAccepts.flatMap((t) => t.items.map((it) => it.playerId)));
    const others = unresolvedAccepts ? trades.filter((t) => !t.items.some((it) => covered.has(it.playerId))) : [];
    trades.length = 0;
    trades.push(...fromAccepts, ...others);
    tradeDebug.source = unresolvedAccepts ? 'accepted proposals + roster changes' : 'accepted proposals';
  }
  tradeDebug.fromAccepts = fromAccepts.length;
  tradeDebug.unresolvedAccepts = unresolvedAccepts;

  // Preferred source: ESPN's league activity feed. Each "traded" topic there is one
  // processed trade, exactly as shown under Recent Activity on ESPN. It needs the
  // espn_s2/SWID cookies. When it's available it replaces everything above.
  const activityTopics = (raw.activity || []).filter((t) => (t.messages || []).some((m) => m.messageTypeId === 244 && m.targetId > 0));
  if (activityTopics.length) {
    // Map a date to a week using dated transactions
    const dated = [...txById.values()].map((tx) => ({ d: tx.processDate || tx.proposedDate, sp: tx.scoringPeriodId }))
      .filter((x) => x.d && x.sp).sort((x, y) => x.d - y.d);
    const spAt = (d) => { let sp = 1; for (const x of dated) { if (x.d <= d) sp = x.sp; else break; } return sp; };
    const fromActivity = [];
    for (const topic of activityTopics) {
      const sp = topic.date ? spAt(topic.date) : null;
      const items = [];
      for (const m of topic.messages || []) {
        if (m.messageTypeId !== 244 || !(m.targetId > 0)) continue;
        const pid = m.targetId;
        const known = timeline(pid).filter((x) => x.o != null);
        let from = null, to = null;
        // ESPN's message says exactly who sent and received the player; trust it.
        // Only fall back to guessing from rosters when it's missing.
        if (m.from > 0 && m.to > 0 && m.from !== m.to) { from = m.from; to = m.to; }
        else if (sp != null) {
          from = [...known].reverse().find((x) => x.sp < sp)?.o ?? null;
          to = known.find((x) => x.snap && x.sp >= sp && x.o !== from)?.o ?? null;
        }
        if (from && to && from !== to) items.push({ playerId: pid, fromTeamId: from, toTeamId: to, type: 'TRADE' });
      }
      if (!items.length) continue;
      fromActivity.push({ id: topic.id, sp: sp ?? 1, date: topic.date || null, items, source: 'activity' });
    }
    if (fromActivity.length) {
      trades.length = 0;
      trades.push(...fromActivity);
      tradeDebug.source = 'activity feed';
      tradeDebug.fromActivity = fromActivity.length;
    }
  }
  if (!tradeDebug.source) tradeDebug.source = 'transaction log + roster changes';
  trades.sort((a, b2) => a.sp - b2.sp || (a.date || 0) - (b2.date || 0));

  const picks = (b.draftDetail?.picks || []).filter((p) => p.playerId > 0).map((p) => ({
    overall: p.overallPickNumber, round: p.roundId, pickInRound: p.roundPickNumber,
    playerId: p.playerId, teamId: p.teamId, keeper: !!p.keeper,
  }));

  return {
    year, name: settings.name || `League ${b.id}`, leagueId: b.id, slotCounts, regCount, teams, teamById,
    matchups, players, weekly, lineups, freeAgentIds, trades, tradeDebug, moves, claims, picks, periodOf, spsOf, hasGameLogs, proj, seasonProj, currentRosters,
    status: b.status || {},
    source: raw.meta?.source || 'espn',
    playoffTeamCount: sched.playoffTeamCount || null,
    seedingRule: sched.playoffSeedingRule || null,
    divisionCount: new Set((b.teams || []).map((t) => t.divisionId).filter((d) => d != null)).size,
    finalSp: Math.max(b.status?.finalScoringPeriod || 0, ...Object.values(periodToSps).flat(), 1),
  };
}

// ---------------------------------------------------------------------------
// Shared per-team game log
// ---------------------------------------------------------------------------
function buildGames(L) {
  const reg = L.matchups.filter((m) => !m.playoff && m.done);
  const periods = [...new Set(reg.map((m) => m.period))].sort((a, c) => a - c);
  const games = Object.fromEntries(L.teams.map((t) => [t.id, []]));
  const scores = {}; // period -> teamId -> pts
  const opp = {}; // period -> teamId -> oppId
  for (const m of reg) {
    scores[m.period] = scores[m.period] || {};
    opp[m.period] = opp[m.period] || {};
    scores[m.period][m.home] = m.homePts;
    if (m.away == null) {
      games[m.home]?.push({ period: m.period, pts: m.homePts, oppId: null, oppPts: null, result: null });
      continue;
    }
    scores[m.period][m.away] = m.awayPts;
    opp[m.period][m.home] = m.away;
    opp[m.period][m.away] = m.home;
    const res = (a, c) => (a > c ? 'W' : a < c ? 'L' : 'T');
    games[m.home]?.push({ period: m.period, pts: m.homePts, oppId: m.away, oppPts: m.awayPts, result: res(m.homePts, m.awayPts) });
    games[m.away]?.push({ period: m.period, pts: m.awayPts, oppId: m.home, oppPts: m.homePts, result: res(m.awayPts, m.homePts) });
  }
  for (const g of Object.values(games)) g.sort((a, c) => a.period - c.period);
  return { periods, games, scores, opp };
}

function record(list) {
  const w = list.filter((g) => g.result === 'W').length;
  const l = list.filter((g) => g.result === 'L').length;
  const t = list.filter((g) => g.result === 'T').length;
  return { w, l, t, pct: w + l + t ? (w + t / 2) / (w + l + t) : 0 };
}

function streaks(list) {
  let bestW = 0, bestL = 0, cw = 0, cl = 0;
  for (const g of list) {
    if (g.result === 'W') { cw++; cl = 0; } else if (g.result === 'L') { cl++; cw = 0; } else { cw = 0; cl = 0; }
    bestW = Math.max(bestW, cw); bestL = Math.max(bestL, cl);
  }
  return { longestWin: bestW, longestLoss: bestL };
}

// Starter / bench / optimal points per team per period
function buildLineupTotals(L, periods) {
  const res = {}; // teamId -> period -> {starter, bench, optimal, hasData}
  for (const t of L.teams) res[t.id] = {};
  for (const p of periods) {
    for (const sp of L.spsOf(p)) {
      const lu = L.lineups[sp];
      if (!lu) continue;
      for (const [tid, list] of Object.entries(lu)) {
        if (!res[tid]) continue;
        const row = res[tid][p] || (res[tid][p] = { starter: 0, bench: 0, optimal: 0, bestBench: null });
        const cand = list.map((e) => ({ playerId: e.playerId, points: e.points, eligibleSlots: L.players[e.playerId]?.eligibleSlots || [] }));
        row.optimal += optimalLineup(cand, L.slotCounts).total;
        for (const e of list) {
          if (!NON_STARTING.has(e.slot)) row.starter += e.points;
          else if (e.slot === BENCH) {
            row.bench += e.points;
            if (!row.bestBench || e.points > row.bestBench.points) row.bestBench = { playerId: e.playerId, points: e.points, sp };
          }
        }
      }
    }
  }
  return res;
}

// ---------------------------------------------------------------------------
// Feature: True ranks (all-play) and median record
// ---------------------------------------------------------------------------
function trueRanks(L, G) {
  const n = L.teams.length;
  const rows = L.teams.map((t) => {
    let w = 0, l = 0, tie = 0, exp = 0, mw = 0, ml = 0;
    for (const p of G.periods) {
      const sc = G.scores[p];
      const mine = sc[t.id];
      if (mine == null) continue;
      const others = Object.entries(sc).filter(([id]) => Number(id) !== t.id).map(([, v]) => v);
      const ww = others.filter((v) => mine > v).length;
      const tt = others.filter((v) => mine === v).length;
      w += ww; tie += tt; l += others.length - ww - tt;
      if (others.length) exp += (ww + tt / 2) / others.length;
      const all = Object.values(sc).sort((a, c) => a - c);
      const med = all.length % 2 ? all[(all.length - 1) / 2] : (all[all.length / 2 - 1] + all[all.length / 2]) / 2;
      if (mine > med) mw++; else if (mine < med) ml++;
    }
    const rec = record(G.games[t.id]);
    const pf = sum(G.games[t.id].map((g) => g.pts));
    return {
      teamId: t.id, wins: rec.w, losses: rec.l, ties: rec.t, pf: r2(pf),
      allPlayW: w, allPlayL: l, allPlayT: tie, allPlayPct: w + l + tie ? (w + tie / 2) / (w + l + tie) : 0,
      expectedWins: r2(exp), luck: r2(rec.w + rec.t / 2 - exp), medianW: mw, medianL: ml,
    };
  });
  const byActual = [...rows].sort((a, c) => c.wins + c.ties / 2 - (a.wins + a.ties / 2) || c.pf - a.pf);
  byActual.forEach((r, i) => { r.actualRank = i + 1; });
  const byTrue = [...rows].sort((a, c) => c.allPlayPct - a.allPlayPct || c.pf - a.pf);
  byTrue.forEach((r, i) => { r.trueRank = i + 1; r.rankDiff = r.actualRank - r.trueRank; });
  // Power score: 2/3 all-play strength, 1/3 recent form (last 3 weeks all-play)
  const recent = G.periods.slice(-3);
  for (const r of rows) {
    let ww = 0, tot = 0;
    for (const p of recent) {
      const sc = G.scores[p]; const mine = sc[r.teamId];
      if (mine == null) continue;
      for (const [id, v] of Object.entries(sc)) if (Number(id) !== r.teamId) { tot++; if (mine > v) ww++; else if (mine === v) ww += 0.5; }
    }
    r.recentPct = tot ? ww / tot : 0;
    r.powerScore = r2(100 * ((2 / 3) * r.allPlayPct + (1 / 3) * r.recentPct));
  }
  [...rows].sort((a, c) => c.powerScore - a.powerScore).forEach((r, i) => { r.powerRank = i + 1; });
  void n;
  return byTrue;
}

// ---------------------------------------------------------------------------
// Feature: Manager stats
// ---------------------------------------------------------------------------
function managerStats(L, G, LT, TR) {
  const trBy = Object.fromEntries(TR.map((r) => [r.teamId, r]));
  return L.teams.map((t) => {
    const g = G.games[t.id];
    const pts = g.map((x) => x.pts);
    const rec = record(g);
    const close = g.filter((x) => x.oppPts != null && Math.abs(x.pts - x.oppPts) <= 10);
    const blowouts = g.filter((x) => x.oppPts != null && Math.abs(x.pts - x.oppPts) >= 30);
    let topWeeks = 0, lowWeeks = 0;
    for (const p of G.periods) {
      const sc = Object.entries(G.scores[p]);
      const max = Math.max(...sc.map(([, v]) => v)); const min = Math.min(...sc.map(([, v]) => v));
      if (G.scores[p][t.id] === max) topWeeks++;
      if (G.scores[p][t.id] === min) lowWeeks++;
    }
    const lt = Object.values(LT[t.id]);
    const starter = sum(lt.map((x) => x.starter));
    const optimal = sum(lt.map((x) => x.optimal));
    const hi = g.length ? g.reduce((a, c) => (c.pts > a.pts ? c : a)) : null;
    const lo = g.length ? g.reduce((a, c) => (c.pts < a.pts ? c : a)) : null;
    return {
      teamId: t.id,
      wins: rec.w, losses: rec.l, ties: rec.t, winPct: r2(rec.pct),
      pf: r2(sum(pts)), pa: r2(sum(g.map((x) => x.oppPts || 0))), avg: r2(mean(pts)),
      high: hi ? { pts: r2(hi.pts), period: hi.period } : null,
      low: lo ? { pts: r2(lo.pts), period: lo.period } : null,
      stdev: r2(stdev(pts)),
      closeW: close.filter((x) => x.result === 'W').length, closeL: close.filter((x) => x.result === 'L').length,
      blowoutW: blowouts.filter((x) => x.result === 'W').length, blowoutL: blowouts.filter((x) => x.result === 'L').length,
      ...streaks(g),
      topWeeks, lowWeeks,
      maxPF: lt.length ? r2(optimal) : null,
      efficiency: optimal ? r2((100 * starter) / optimal) : null,
      acquisitions: t.txn.acquisitions ?? null, drops: t.txn.drops ?? null, trades: t.txn.trades ?? null,
      allPlay: `${trBy[t.id].allPlayW}-${trBy[t.id].allPlayL}${trBy[t.id].allPlayT ? `-${trBy[t.id].allPlayT}` : ''}`,
      luck: trBy[t.id].luck,
      finalRank: t.finalRank, seed: t.seed,
      weekly: g.map((x) => ({ period: x.period, pts: r2(x.pts), oppPts: x.oppPts == null ? null : r2(x.oppPts), oppId: x.oppId, result: x.result })),
    };
  });
}

// ---------------------------------------------------------------------------
// Feature: Schedule strength (everyone's record on everyone's schedule)
// ---------------------------------------------------------------------------
function scheduleStrength(L, G) {
  const ids = L.teams.map((t) => t.id);
  const matrix = {}; // performer -> scheduleOwner -> {w,l,t}
  for (const i of ids) {
    matrix[i] = {};
    for (const j of ids) {
      let w = 0, l = 0, t = 0;
      for (const p of G.periods) {
        const mine = G.scores[p][i];
        let o = G.opp[p]?.[j];
        if (mine == null || o == null) continue;
        if (o === i) o = j; // playing j's schedule means facing j instead of yourself
        const theirs = G.scores[p][o];
        if (theirs == null) continue;
        if (mine > theirs) w++; else if (mine < theirs) l++; else t++;
      }
      matrix[i][j] = { w, l, t };
    }
  }
  const seasonAvg = Object.fromEntries(ids.map((id) => [id, mean(G.games[id].map((g) => g.pts))]));
  const rows = L.teams.map((t) => {
    const col = ids.filter((i) => i !== t.id).map((i) => matrix[i][t.id].w + matrix[i][t.id].t / 2);
    const row = ids.map((j) => matrix[t.id][j].w + matrix[t.id][j].t / 2);
    const g = G.games[t.id].filter((x) => x.oppId != null);
    const actual = matrix[t.id][t.id].w + matrix[t.id][t.id].t / 2;
    return {
      teamId: t.id,
      avgWinsOnSchedule: r2(mean(col)), // what an average other team would do with this schedule
      oppPPG: r2(mean(g.map((x) => x.oppPts))),
      oppSeasonAvg: r2(mean(g.map((x) => seasonAvg[x.oppId]))),
      actualWins: actual,
      avgWinsAcrossSchedules: r2(mean(row)),
      scheduleLuck: r2(actual - mean(row)),
      bestSchedule: ids.reduce((a, j) => (row[ids.indexOf(j)] > row[ids.indexOf(a)] ? j : a), ids[0]),
      worstSchedule: ids.reduce((a, j) => (row[ids.indexOf(j)] < row[ids.indexOf(a)] ? j : a), ids[0]),
    };
  });
  rows.sort((a, c) => a.avgWinsOnSchedule - c.avgWinsOnSchedule || c.oppPPG - a.oppPPG);
  rows.forEach((r, i) => { r.hardestRank = i + 1; });
  return { rows, matrix, order: ids, weeks: G.periods.length };
}

// ---------------------------------------------------------------------------
// Feature: Positional ranks (points from starters, by player position)
// ---------------------------------------------------------------------------
function positionalRanks(L, G) {
  const tally = {}; // teamId -> pos -> {pts, starts}
  for (const t of L.teams) tally[t.id] = {};
  const positions = new Set();
  for (const p of G.periods) {
    for (const sp of L.spsOf(p)) {
      for (const [tid, list] of Object.entries(L.lineups[sp] || {})) {
        if (!tally[tid]) continue;
        for (const e of list) {
          if (NON_STARTING.has(e.slot)) continue;
          const pos = L.players[e.playerId]?.pos || SLOT_NAMES[e.slot] || '?';
          positions.add(pos);
          const c = tally[tid][pos] || (tally[tid][pos] = { pts: 0, starts: 0 });
          c.pts += e.points; c.starts++;
        }
      }
    }
  }
  const posList = POS_ORDER.filter((p) => positions.has(p)).concat([...positions].filter((p) => !POS_ORDER.includes(p)));
  const weeks = G.periods.length || 1;
  const rows = L.teams.map((t) => ({ teamId: t.id, byPos: {}, total: 0 }));
  for (const pos of posList) {
    const vals = rows.map((r) => ({ r, pts: tally[r.teamId][pos]?.pts || 0 }));
    vals.sort((a, c) => c.pts - a.pts);
    vals.forEach((v, i) => {
      v.r.byPos[pos] = { pts: r2(v.pts), ppg: r2(v.pts / weeks), rank: i + 1, starts: tally[v.r.teamId][pos]?.starts || 0 };
    });
  }
  for (const r of rows) {
    r.total = r2(sum(Object.values(r.byPos).map((x) => x.pts)));
    r.avgRank = r2(mean(Object.values(r.byPos).map((x) => x.rank)));
  }
  const leagueAvg = Object.fromEntries(posList.map((pos) => [pos, r2(mean(rows.map((r) => r.byPos[pos].ppg)))]));
  return { positions: posList, rows, leagueAvg };
}

// ---------------------------------------------------------------------------
// Projections and projected ratings, as they looked in a given week
// ---------------------------------------------------------------------------
function projectionTools(L) {
  const n = L.teams.length;
  const posOf = (pid) => L.players[pid]?.pos || '?';
  // ---- projections as they looked the week of the trade ----
  // ESPN's weekly projection for the trade week (the next week if that's a bye),
  // blended 70/30 with the season projection to smooth one-week noise.
  const projPPG = (pid, sp) => {
    const p = L.proj[pid] || {};
    let wk = p[sp] > 0 ? p[sp] : p[sp + 1] > 0 ? p[sp + 1] : null;
    const season = L.seasonProj[pid] > 0 ? L.seasonProj[pid] / 17 : null;
    const label = L.source === 'yahoo' ? 'Recent scoring (last 4 games)' : 'ESPN projection';
    if (wk != null && season != null) return { ppg: 0.7 * wk + 0.3 * season, src: label };
    if (wk != null) return { ppg: wk, src: label };
    if (season != null) return { ppg: season, src: 'ESPN season projection' };
    const recent = [];
    for (let s = sp - 1; s >= 1 && recent.length < 4; s--) if (L.weekly[pid]?.[s] != null) recent.push(L.weekly[pid][s]);
    if (recent.length) return { ppg: mean(recent), src: 'Recent scoring' };
    return { ppg: 0, src: 'No data' };
  };
  // ---- relative positional importance, from projections the week of the trade ----
  // Projected rating: 0 = replacement level (about what's on waivers), 100 = the
  // top projected player at the position. Replacement level is the projection of
  // the first player past the league's starting spots at that position.
  const DEDICATED = { QB: 0, RB: 2, WR: 4, TE: 6, 'D/ST': 16, K: 17 };
  const flexShare = { RB: 0.45, WR: 0.45, TE: 0.1 };
  const projBaseCache = {};
  const projBase = (sp) => {
    if (projBaseCache[sp]) return projBaseCache[sp];
    const byPos = {};
    for (const pid of Object.keys(L.players)) {
      if (!L.proj[pid] && !(L.seasonProj[pid] > 0)) continue;
      const pos = posOf(pid);
      (byPos[pos] = byPos[pos] || []).push(projPPG(Number(pid), sp).ppg);
    }
    const out = {};
    for (const [pos, list] of Object.entries(byPos)) {
      list.sort((a, b) => b - a);
      const starters = (L.slotCounts[DEDICATED[pos]] || 0) + (flexShare[pos] || 0) * (L.slotCounts[23] || 0) + (pos === 'QB' ? 0.5 * (L.slotCounts[7] || 0) : 0);
      const k = Math.min(list.length - 1, Math.round(n * starters));
      out[pos] = { top: list[0], repl: list[Math.max(0, k)] };
    }
    return (projBaseCache[sp] = out);
  };
  const projRating = (pid, sp) => {
    const b = projBase(sp)[posOf(pid)];
    if (!b || !(b.top > b.repl)) return null;
    return Math.round(((projPPG(pid, sp).ppg - b.repl) / (b.top - b.repl)) * 100);
  };

  return { projPPG, projBase, projRating };
}

// ---------------------------------------------------------------------------
// Feature: Trade ranks
// ---------------------------------------------------------------------------
function tradeRanks(L, PR) {
  const allSps = Object.keys(L.lineups).map(Number).sort((a, b) => a - b);
  const n = L.teams.length;
  const name = (pid) => L.players[pid]?.name || `Player ${pid}`;
  const posOf = (pid) => L.players[pid]?.pos || '?';
  const startingPositions = new Set();
  for (const [s, c] of Object.entries(L.slotCounts)) {
    if (!c || NON_STARTING.has(Number(s))) continue;
    for (const [posId, slots] of Object.entries(DEFAULT_ELIGIBLE)) if (slots.includes(Number(s)) && SLOT_WIDTH[s] == null) startingPositions.add(POS_NAMES[posId]);
  }

  const { projPPG, projRating } = projectionTools(L);
  const rosterAt = (tid, sp) => (L.lineups[sp]?.[tid] || []).map((e) => e.playerId);
  const projLineup = (ids, sp) => {
    const cand = ids.map((pid) => ({ playerId: pid, points: projPPG(pid, sp).ppg, eligibleSlots: L.players[pid]?.eligibleSlots || [] }));
    const { total, lineup } = optimalLineup(cand, L.slotCounts);
    const byPos = {};
    for (const x of lineup) byPos[posOf(x.playerId)] = (byPos[posOf(x.playerId)] || 0) + x.points;
    return { total, byPos, starters: new Set(lineup.map((x) => x.playerId)) };
  };
  const rankIn = (value, others) => 1 + others.filter((v) => v > value + 1e-9).length;

  // ---- what actually happened ----
  const startedFor = (pid, tid, fromSp) => {
    let pts = 0, starts = 0;
    for (const sp of allSps) {
      if (sp < fromSp) continue;
      const e = (L.lineups[sp]?.[tid] || []).find((x) => x.playerId === pid);
      if (e && !NON_STARTING.has(e.slot)) { pts += e.points; starts++; }
    }
    return { pts, starts };
  };
  const firstOnRoster = (pid, tid, fromSp) => allSps.find((sp) => sp >= fromSp && rosterAt(tid, sp).includes(pid));
  const pointsSince = (pid, fromSp) => {
    const v = Object.entries(L.weekly[pid] || {}).filter(([sp]) => Number(sp) >= fromSp && allSps.includes(Number(sp))).map(([, x]) => x);
    return { pts: sum(v), games: v.length };
  };

  const trades = L.trades.map((tr) => {
    const sp = tr.sp;
    const weeksLeft = Math.max(1, L.finalSp - sp + 1);
    const weeksPlayed = allSps.filter((s) => s >= sp).length;
    const throughWeek = allSps.length ? allSps[allSps.length - 1] : null;
    const teamIds = [...new Set(tr.items.flatMap((it) => [it.fromTeamId, it.toTeamId]))];
    const recv = Object.fromEntries(teamIds.map((t) => [t, tr.items.filter((it) => it.toTeamId === t).map((it) => it.playerId)]));
    const sent = Object.fromEntries(teamIds.map((t) => [t, tr.items.filter((it) => it.fromTeamId === t).map((it) => it.playerId)]));

    // Rosters just before and just after the trade
    const pre = {}, post = {};
    for (const t of L.teams) {
      let r = rosterAt(t.id, sp - 1);
      if (!r.length) r = rosterAt(t.id, sp);
      if (teamIds.includes(t.id)) {
        r = r.filter((pid) => !recv[t.id].includes(pid));
        for (const pid of sent[t.id]) if (!r.includes(pid)) r.push(pid);
        post[t.id] = r.filter((pid) => !sent[t.id].includes(pid)).concat(recv[t.id]);
      }
      pre[t.id] = r;
    }
    const before = Object.fromEntries(L.teams.map((t) => [t.id, projLineup(pre[t.id], sp)]));
    const after = Object.fromEntries(teamIds.map((t) => [t, projLineup(post[t], sp)]));
    const leaguePos = (snap, pos, excl) => L.teams.filter((t) => t.id !== excl).map((t) => (snap(t.id).byPos[pos] || 0));
    const snapBefore = (id) => before[id];
    const snapAfter = (id) => after[id] || before[id];

    const sides = teamIds.map((tid) => {
      // How much a player is worth to a roster: starters count fully; bench players
      // count by where they sit among that team's backups at their position, since
      // backups only score when a starter is on bye or hurt.
      const roleOn = (pid, roster, lineup) => {
        if (lineup.starters.has(pid)) return { role: 'Starter', factor: 1 };
        const pos = posOf(pid);
        const backups = roster.filter((x) => !lineup.starters.has(x) && posOf(x) === pos)
          .sort((a, b) => projPPG(b, sp).ppg - projPPG(a, sp).ppg);
        const i = backups.indexOf(pid);
        return DEPTH_ROLES[Math.min(i < 0 ? 2 : i, 2)];
      };
      const player = (pid, toTeam, roleFor) => {
        const pr = projPPG(pid, sp);
        const start = firstOnRoster(pid, toTeam, sp) ?? sp + 1;
        const since = pointsSince(pid, start);
        const st = startedFor(pid, toTeam, sp);
        const role = roleFor(pid);
        return {
          playerId: pid, name: name(pid), pos: posOf(pid),
          projPPG: r2(pr.ppg), projROS: r2(pr.ppg * weeksLeft), projSource: pr.src, projRating: projRating(pid, sp),
          projStarter: role.role === 'Starter', projRole: role.role, valueFactor: role.factor,
          projValue: r2(pr.ppg * weeksLeft * role.factor),
          startedPts: r2(st.pts), starts: st.starts, totalPts: r2(since.pts),
          actualPPG: since.games ? r2(since.pts / since.games) : null,
        };
      };
      // Incoming players: their role on this team after the trade.
      // Outgoing players: the role they had on this team before it.
      const received = recv[tid].map((pid) => player(pid, tid, (x) => roleOn(x, post[tid], after[tid])));
      const sentList = sent[tid].map((pid) => {
        const to = tr.items.find((it) => it.playerId === pid).toTeamId;
        return player(pid, to, (x) => roleOn(x, pre[tid], before[tid]));
      });

      // Team needs: starting positions where this team ranked in the bottom third before the trade
      const positions = [...new Set([...Object.keys(before[tid].byPos), ...Object.keys(after[tid].byPos), ...startingPositions])];
      const posChanges = positions.map((pos) => {
        const b = before[tid].byPos[pos] || 0, a = after[tid].byPos[pos] || 0;
        return {
          pos, beforePts: r2(b), afterPts: r2(a),
          beforeRank: rankIn(b, leaguePos(snapBefore, pos, tid)),
          afterRank: rankIn(a, leaguePos(snapAfter, pos, tid)),
        };
      }).filter((p) => p.beforePts || p.afterPts);
      posChanges.sort((x, y) => POS_ORDER.indexOf(x.pos) - POS_ORDER.indexOf(y.pos));
      const needCut = n - Math.ceil(n / 3);
      const needs = posChanges.filter((p) => p.beforeRank > needCut).map((p) => p.pos);
      const filled = posChanges.filter((p) => needs.includes(p.pos) && p.afterRank < p.beforeRank).map((p) => p.pos);
      const hurt = posChanges.filter((p) => p.afterRank > p.beforeRank && p.afterRank > needCut).map((p) => p.pos);

      // ---- At the trade: projected positional value + squad needs ----
      // Player value: each player's projected rating (below replacement counts as 0),
      // weighted by his role: starter 100%, top backup 35%, 2nd backup 15%, deeper 5%.
      const ratedValue = (p) => Math.max(0, p.projRating ?? 0) * p.valueFactor;
      const valueIn = sum(received.map(ratedValue)), valueOut = sum(sentList.map(ratedValue));
      const valueNet = valueIn - valueOut;
      // Squad needs: change in the projected starting lineup, points per week
      const lineupGain = after[tid].total - before[tid].total;
      const lineupGainROS = lineupGain * weeksLeft;
      const dayScore = Math.round(0.5 * curve(valueNet, RATING_SCALE) + 0.5 * curve(lineupGain, LINEUP_SCALE));

      // ---- Played out (trade week through the latest week) ----
      // Started points: what the players did in each team's starting lineup.
      const rStarted = sum(received.map((p) => p.startedPts));
      const sStarted = sum(sentList.map((p) => p.startedPts));
      const net = rStarted - sStarted;
      // Ratings since the trade: avg per game since the trade (byes skipped), vs the best
      // free agent (0) and the #1 at the position (100) over the same weeks.
      // Incoming players count by how often this team started them; outgoing players by
      // the role they had here before the trade.
      for (const p of [...received, ...sentList]) p.ratingSince = PR.rate(p.playerId, sp);
      const sinceVal = (p) => Math.max(0, p.ratingSince?.vsWaiver ?? p.ratingSince?.vsTop ?? 0);
      for (const p of received) {
        const weeksHere = allSps.filter((w) => w >= sp && rosterAt(tid, w).includes(p.playerId)).length;
        p.startShare = weeksHere ? r2(p.starts / weeksHere) : 0;
      }
      const ratingIn = sum(received.map((p) => sinceVal(p) * p.startShare));
      const ratingOut = sum(sentList.map((p) => sinceVal(p) * p.valueFactor));
      const ratingNet = ratingIn - ratingOut;
      const soFarScore = weeksPlayed ? Math.round(0.5 * curve(ratingNet, RATING_SCALE) + 0.5 * curve(net / weeksPlayed, LINEUP_SCALE)) : null;

      return {
        teamId: tid, received, sent: sentList,
        tradeDay: {
          weeksLeft, ratingIn: Math.round(valueIn), ratingOut: Math.round(valueOut), ratingNet: Math.round(valueNet),
          lineupBefore: r2(before[tid].total), lineupAfter: r2(after[tid].total), lineupGain: r2(lineupGain), lineupGainROS: r2(lineupGainROS),
          needs, filled, hurt, posChanges, net: Math.round(valueNet), score: dayScore, grade: letter(dayScore),
        },
        soFar: {
          weeksPlayed, throughWeek,
          receivedStarted: r2(rStarted), sentStarted: r2(sStarted), net: r2(net),
          ratingIn: Math.round(ratingIn), ratingOut: Math.round(ratingOut), ratingNet: Math.round(ratingNet),
          receivedTotal: r2(sum(received.map((p) => p.totalPts))), sentTotal: r2(sum(sentList.map((p) => p.totalPts))),
          score: soFarScore, grade: letter(soFarScore),
        },
      };
    });

    const best = (f) => [...sides].sort((a, b) => f(b) - f(a));
    const proj = best((s) => s.tradeDay.score);
    const real = best((s) => s.soFar.score ?? 0);
    const projectedWinner = proj[0].tradeDay.score > (proj[1]?.tradeDay.score ?? 0) ? proj[0].teamId : null;
    const winnerSoFar = sides.some((s) => s.soFar.weeksPlayed) && real[0].soFar.score > (real[1]?.soFar.score ?? 0) ? real[0].teamId : null;
    for (const s of sides) s.summary = summarize(s, L, projectedWinner, winnerSoFar);
    return {
      id: tr.id, week: sp, date: tr.date, sides, weeksLeft, weeksPlayed,
      projectedWinner, winnerSoFar,
      margin: r2(Math.abs(real[0].soFar.net)), // started points
      verdict: !winnerSoFar || !projectedWinner ? null : winnerSoFar === projectedWinner ? 'As projected' : 'Upset',
    };
  });

  const managers = L.teams.map((t) => {
    const mine = trades.flatMap((tr) => tr.sides.filter((s) => s.teamId === t.id));
    const played = mine.filter((s) => s.soFar.score != null);
    const avgDay = mine.length ? Math.round(mean(mine.map((s) => s.tradeDay.score))) : null;
    const avgSoFar = played.length ? Math.round(mean(played.map((s) => s.soFar.score))) : null;
    return {
      teamId: t.id, trades: mine.length,
      won: mine.filter((s) => s.soFar.score > 50).length, lost: mine.filter((s) => s.soFar.score != null && s.soFar.score < 50).length,
      net: r2(sum(mine.map((s) => s.soFar.net))),
      best: mine.length ? Math.max(...mine.map((s) => s.soFar.net)) : null,
      projScore: avgDay, projGrade: letter(avgDay), score: avgSoFar, grade: mine.length ? letter(avgSoFar) : '—',
      projNet: r2(sum(mine.map((s) => s.tradeDay.net))),
    };
  });
  managers.sort((a, c) => (c.trades ? 1 : 0) - (a.trades ? 1 : 0) || c.net - a.net || (c.score ?? 0) - (a.score ?? 0));
  managers.forEach((m, i) => { m.rank = i + 1; });
  return { trades: [...trades].sort((a, c) => c.week - a.week || (c.date || 0) - (a.date || 0)), managers };
}

function summarize(s, L, projectedWinner, winnerSoFar) {
  const tn = L.teamById[s.teamId]?.name || 'This team';
  const d = s.tradeDay, f = s.soFar;
  const out = [];
  if (d.needs.length) {
    const ch = d.posChanges.filter((p) => d.needs.includes(p.pos)).map((p) => `${p.pos} #${p.beforeRank} → #${p.afterRank}`);
    out.push(`Needs going in: ${d.needs.join(', ')} (${ch.join(', ')}).${d.filled.length ? ` The trade helped at ${d.filled.join(', ')}.` : ' The trade did not fix them.'}`);
  } else out.push('No glaring weak spots in the lineup going in.');
  const gain = d.lineupGain;
  out.push(`Projected starting lineup: ${d.lineupBefore.toFixed(1)} → ${d.lineupAfter.toFixed(1)} points a week (${gain >= 0 ? '+' : ''}${gain.toFixed(1)}).`);
  if (d.hurt.length) out.push(`It opens a hole at ${d.hurt.join(', ')}.`);
  out.push(`${projectedWinner === s.teamId ? 'Projected to win the trade' : projectedWinner ? 'Projected to lose the trade' : 'Projected as an even trade'} (${d.score}/100).`);
  if (f.weeksPlayed) {
    out.push(`So far (${f.weeksPlayed} week${f.weeksPlayed > 1 ? 's' : ''}): incoming players started for ${f.receivedStarted.toFixed(1)} points vs ${f.sentStarted.toFixed(1)} for the outgoing ones, ${winnerSoFar === s.teamId ? 'winning' : winnerSoFar ? 'losing' : 'even'} at ${f.score}/100.`);
  } else out.push('No games played since the trade yet.');
  void tn;
  return out;
}

// Score out of 100: 50 is even. A gap of ~6 points per week is a clear win (~80).
const TRADE_SCALE = 6;
function scoreFromNet(net, weeks) {
  if (!weeks) return null;
  return Math.round(50 + 50 * Math.tanh(net / (TRADE_SCALE * weeks)));
}
// ---------------------------------------------------------------------------
// Feature: How your drafted team would have done
// ---------------------------------------------------------------------------
function draftedTeam(L, G, LT) {
  if (!L.picks.length) return null;
  const byTeam = {};
  for (const p of L.picks) (byTeam[p.teamId] = byTeam[p.teamId] || []).push(p.playerId);
  let known = 0, possible = 0;

  const draftScores = {}; // period -> teamId -> pts
  for (const p of G.periods) {
    draftScores[p] = {};
    for (const t of L.teams) {
      let tot = 0;
      for (const sp of L.spsOf(p)) {
        const cand = (byTeam[t.id] || []).map((pid) => {
          possible++;
          const pts = L.weekly[pid]?.[sp];
          if (pts != null) known++;
          return { playerId: pid, points: pts ?? 0, eligibleSlots: L.players[pid]?.eligibleSlots || [] };
        });
        tot += optimalLineup(cand, L.slotCounts).total;
      }
      draftScores[p][t.id] = tot;
    }
  }

  const rows = L.teams.map((t) => {
    let w = 0, l = 0, tie = 0, vw = 0, vl = 0, apW = 0, apT = 0, apN = 0;
    for (const g of G.games[t.id]) {
      const mine = draftScores[g.period][t.id];
      if (g.oppId != null) {
        // Same real schedule, but the opponent also only has their drafted roster
        const theirs = draftScores[g.period][g.oppId];
        if (mine > theirs) w++; else if (mine < theirs) l++; else tie++;
        if (mine > g.oppPts) vw++; else if (mine < g.oppPts) vl++;
      }
      // Drafted team vs every other drafted team (a fair, apples-to-apples ranking)
      for (const o of L.teams) {
        if (o.id === t.id) continue;
        apN++;
        if (mine > draftScores[g.period][o.id]) apW++; else if (mine === draftScores[g.period][o.id]) apT++;
      }
    }
    const actual = record(G.games[t.id]);
    const draftPF = sum(G.periods.map((p) => draftScores[p][t.id]));
    const maxPF = sum(Object.values(LT[t.id]).map((x) => x.optimal));
    return {
      teamId: t.id, wins: w, losses: l, ties: tie, pf: r2(draftPF), ppg: r2(draftPF / (G.periods.length || 1)),
      actualWins: actual.w, actualLosses: actual.l, actualTies: actual.t,
      actualPF: r2(sum(G.games[t.id].map((g) => g.pts))), actualMaxPF: r2(maxPF),
      vsActualW: vw, vsActualL: vl, inSeasonGain: r2(maxPF - draftPF),
      winDiff: actual.w - w, draftAllPlayPct: apN ? r2((apW + apT / 2) / apN) : 0,
      weekly: G.periods.map((p) => r2(draftScores[p][t.id])),
    };
  });
  [...rows].sort((a, c) => c.pf - a.pf).forEach((r, i) => { r.draftRank = i + 1; });
  rows.sort((a, c) => a.draftRank - c.draftRank);

  // Pick value: where a player went among his position vs where he finished
  const regSps = G.periods.flatMap((p) => L.spsOf(p));
  const seasonPts = (pid) => sum(regSps.map((sp) => L.weekly[pid]?.[sp] || 0));
  const posCount = {};
  const picks = [...L.picks].sort((a, c) => a.overall - c.overall).map((p) => {
    const pos = L.players[p.playerId]?.pos || '?';
    posCount[pos] = (posCount[pos] || 0) + 1;
    return { ...p, name: L.players[p.playerId]?.name || `Player ${p.playerId}`, pos, posDraftRank: posCount[pos], seasonPts: r2(seasonPts(p.playerId)) };
  });
  const byPos = {};
  for (const p of picks) (byPos[p.pos] = byPos[p.pos] || []).push(p);
  for (const list of Object.values(byPos)) {
    [...list].sort((a, c) => c.seasonPts - a.seasonPts).forEach((p, i) => { p.posFinish = i + 1; });
  }
  for (const p of picks) p.value = p.posDraftRank - p.posFinish; // positive = outperformed draft slot

  const draftGrades = L.teams.map((t) => {
    const mine = picks.filter((p) => p.teamId === t.id);
    return { teamId: t.id, totalValue: sum(mine.map((p) => p.value)), totalPts: r2(sum(mine.map((p) => p.seasonPts))) };
  }).sort((a, c) => c.totalPts - a.totalPts);

  const steals = [...picks].filter((p) => p.round >= 3).sort((a, c) => c.value - a.value || c.seasonPts - a.seasonPts).slice(0, 10);
  const busts = [...picks].filter((p) => p.round <= 6).sort((a, c) => a.value - c.value || a.seasonPts - c.seasonPts).slice(0, 10);

  return {
    rows, picks, steals, busts, draftGrades,
    coverage: possible ? r2(known / possible) : 0,
    partial: !L.hasGameLogs,
  };
}

// ---------------------------------------------------------------------------
// Feature: Starters vs bench
// ---------------------------------------------------------------------------
function starterBench(L, G, LT) {
  return L.teams.map((t) => {
    const per = LT[t.id];
    const periods = Object.keys(per).map(Number).filter((p) => G.periods.includes(p));
    const starter = sum(periods.map((p) => per[p].starter));
    const bench = sum(periods.map((p) => per[p].bench));
    const optimal = sum(periods.map((p) => per[p].optimal));
    let costlyLosses = 0;
    let worst = null;
    let bestBench = null;
    for (const p of periods) {
      const g = G.games[t.id].find((x) => x.period === p);
      const left = per[p].optimal - per[p].starter;
      if (!worst || left > worst.left) worst = { period: p, left: r2(left) };
      if (g && g.result === 'L' && per[p].optimal > g.oppPts) costlyLosses++;
      const bb = per[p].bestBench;
      if (bb && (!bestBench || bb.points > bestBench.points)) bestBench = { ...bb, points: r2(bb.points), name: L.players[bb.playerId]?.name || '?' };
    }
    return {
      teamId: t.id, starterPts: r2(starter), benchPts: r2(bench),
      starterPPG: r2(starter / (periods.length || 1)), benchPPG: r2(bench / (periods.length || 1)),
      optimalPts: r2(optimal), leftOnBench: r2(optimal - starter),
      efficiency: optimal ? r2((100 * starter) / optimal) : null,
      costlyLosses, worstWeek: worst, bestBenchGame: bestBench,
    };
  }).sort((a, c) => (c.efficiency ?? 0) - (a.efficiency ?? 0));
}

// ---------------------------------------------------------------------------
// Feature: Waiver pickups vs drops
// ---------------------------------------------------------------------------
function waiverStats(L) {
  const allSps = Object.keys(L.lineups).map(Number).sort((a, b) => a - b);
  const startedBetween = (pid, tid, from, to, notTeam) => {
    let pts = 0, starts = 0;
    for (const sp of allSps) {
      if (sp < from || sp >= to) continue;
      for (const [t, list] of Object.entries(L.lineups[sp] || {})) {
        if (tid != null && Number(t) !== tid) continue;
        if (notTeam != null && Number(t) === notTeam) continue;
        const e = list.find((x) => x.playerId === pid);
        if (e && !NON_STARTING.has(e.slot)) { pts += e.points; starts++; }
      }
    }
    return { pts, starts };
  };
  const totalBetween = (pid, from, to) => sum(allSps.filter((sp) => sp >= from && sp < to).map((sp) => L.weekly[pid]?.[sp] || 0));
  const nextMove = (m, kind) => L.moves.find((x) => x.kind === kind && x.playerId === m.playerId && x.teamId === m.teamId && (x.sp > m.sp || (x.sp === m.sp && x.date > m.date)));

  return L.teams.map((t) => {
    const mine = L.moves.filter((m) => m.teamId === t.id);
    const lastSp = allSps.length ? allSps[allSps.length - 1] : 0;
    const gamesBetween = (pid, from, to) => allSps.filter((sp) => sp >= from && sp < to && L.weekly[pid]?.[sp] != null).map((sp) => L.weekly[pid][sp]);
    const nm = (pid) => L.players[pid]?.name || `Player ${pid}`;
    const ps = (pid) => L.players[pid]?.pos || '?';
    const adds = mine.filter((m) => m.kind === 'ADD').map((m) => {
      const dropMove = nextMove(m, 'DROP');
      const until = dropMove?.sp ?? Infinity;
      const s = startedBetween(m.playerId, t.id, m.sp, until);
      const g = gamesBetween(m.playerId, m.sp, until === Infinity ? lastSp + 1 : until);
      const weeksOnTeam = allSps.filter((sp) => sp >= m.sp && sp < until && (L.lineups[sp]?.[t.id] || []).some((e) => e.playerId === m.playerId)).length;
      const swap = m.txId != null ? mine.find((x) => x.kind === 'DROP' && x.txId === m.txId) : null;
      return { playerId: m.playerId, name: nm(m.playerId), pos: ps(m.playerId), week: m.sp, how: m.waiver ? 'Waiver claim' : 'Free agent', bid: m.bid,
        startedPts: r2(s.pts), starts: s.starts, weeksOnTeam, games: g.length, totalPts: r2(sum(g)), avg: g.length ? r2(sum(g) / g.length) : null,
        droppedWeek: dropMove?.sp ?? null, swappedFor: swap ? { playerId: swap.playerId, name: nm(swap.playerId), pos: ps(swap.playerId) } : null };
    });
    const drops = mine.filter((m) => m.kind === 'DROP').map((m) => {
      const readd = nextMove(m, 'ADD');
      const until = readd?.sp ?? Infinity; // re-added by the same team ends the window
      const elsewhere = startedBetween(m.playerId, null, m.sp + 1, until, t.id);
      const before = gamesBetween(m.playerId, 1, m.sp);
      const after = gamesBetween(m.playerId, m.sp + 1, until === Infinity ? lastSp + 1 : until);
      const pickedUp = L.moves.find((x) => x.kind === 'ADD' && x.playerId === m.playerId && x.teamId !== t.id && (x.sp > m.sp || (x.sp === m.sp && x.date > m.date)) && x.sp < until);
      const swap = m.txId != null ? mine.find((x) => x.kind === 'ADD' && x.txId === m.txId) : null;
      return { playerId: m.playerId, name: nm(m.playerId), pos: ps(m.playerId), week: m.sp,
        gamesBefore: before.length, avgBefore: before.length ? r2(sum(before) / before.length) : null,
        ptsAfter: r2(sum(after)), gamesAfter: after.length, avgAfter: after.length ? r2(sum(after) / after.length) : null,
        startedElsewhere: r2(elsewhere.pts), pickedUpBy: pickedUp?.teamId ?? null, pickedUpWeek: pickedUp?.sp ?? null, readdedWeek: readd?.sp ?? null,
        swappedFor: swap ? { playerId: swap.playerId, name: nm(swap.playerId), pos: ps(swap.playerId) } : null };
    });
    const pickupPts = sum(adds.map((a) => a.startedPts));
    const myClaims = L.claims.filter((c) => c.teamId === t.id);
    const won = myClaims.filter((c) => c.won);
    const lost = myClaims.filter((c) => !c.won);
    const lostTo = {};
    const lostList = lost.map((c) => {
      const winner = L.claims.find((x) => x.won && x.playerId === c.playerId && x.sp === c.sp && x.teamId !== c.teamId);
      if (winner) lostTo[winner.teamId] = (lostTo[winner.teamId] || 0) + 1;
      return {
        playerId: c.playerId, name: L.players[c.playerId]?.name || `Player ${c.playerId}`, pos: L.players[c.playerId]?.pos || '?', week: c.sp,
        reason: winner ? 'Lost to another claim' : claimReason(c.reason), wonBy: winner?.teamId ?? null, bid: c.bid, winningBid: winner?.bid ?? null,
      };
    });
    const bids = won.map((c) => c.bid).filter((b) => b != null);
    const lostPts = sum(drops.map((d) => d.startedElsewhere));
    return {
      teamId: t.id, adds: adds.length, drops: drops.length,
      pickupPts: r2(pickupPts), droppedPtsAfter: r2(sum(drops.map((d) => d.ptsAfter))), droppedStartedElsewhere: r2(lostPts),
      net: r2(pickupPts - lostPts),
      claims: myClaims.length, claimsWon: won.length, claimsLost: lost.length,
      claimPct: myClaims.length ? r2(won.length / myClaims.length) : null,
      lostToRival: lostList.filter((x) => x.wonBy != null).length,
      faabSpent: bids.length ? sum(bids) : null,
      mostLostTo: Object.entries(lostTo).sort((a, c) => c[1] - a[1])[0]?.map(Number) || null,
      lostClaims: lostList,
      bestAdd: [...adds].sort((a, c) => c.startedPts - a.startedPts).find((a) => a.startedPts > 0) || null,
      worstDrop: [...drops].sort((a, c) => c.ptsAfter - a.ptsAfter)[0] || null,
      addList: adds.sort((a, c) => c.startedPts - a.startedPts), dropList: drops.sort((a, c) => c.ptsAfter - a.ptsAfter),
    };
  }).sort((a, c) => c.net - a.net);
}

function claimReason(status) {
  const map = {
    FAILED_INVALIDPLAYERSOURCE: 'Player no longer available',
    FAILED_PLAYERALREADYDROPPED: 'Drop player already gone',
    FAILED_ROSTERLIMIT: 'Roster full',
    FAILED_POSITIONLIMIT: 'Position limit',
    FAILED_AUCTIONBUDGETEXCEEDED: 'Not enough FAAB',
    FAILED_TRADE_PENDING: 'Player in a pending trade',
  };
  return map[status] || 'Failed';
}

// ---------------------------------------------------------------------------
// Feature: Manager grades
// Each category is graded on a curve against the rest of the league:
// 50 = league average, about +20 per standard deviation.
// ---------------------------------------------------------------------------
const GRADE_WEIGHTS = { strength: 0.3, lineup: 0.2, waivers: 0.2, draft: 0.2, trades: 0.1 };
function managerGrades(L, out) {
  const ids = L.teams.map((t) => t.id);
  const curve = (valueOf, skip) => {
    const vals = ids.filter((id) => !skip?.(id)).map(valueOf);
    const m = mean(vals), sd = stdev(vals) || 1;
    return (id) => (skip?.(id) ? null : Math.max(0, Math.min(100, Math.round(50 + 20 * ((valueOf(id) - m) / sd)))));
  };
  const find = (list, id) => list.find((r) => r.teamId === id);
  const tradeMgr = (id) => find(out.trades.managers, id);
  const cat = {
    strength: curve((id) => find(out.trueRanks, id).allPlayPct),
    lineup: curve((id) => find(out.starterBench, id).efficiency ?? 0),
    waivers: curve((id) => find(out.waivers, id).net),
    draft: out.drafted ? curve((id) => find(out.drafted.rows, id).pf) : () => null,
    trades: curve((id) => tradeMgr(id).net, (id) => !tradeMgr(id).trades),
  };
  const rows = ids.map((id) => {
    const scores = Object.fromEntries(Object.keys(cat).map((k) => [k, cat[k](id)]));
    let tot = 0, w = 0;
    for (const [k, v] of Object.entries(scores)) if (v != null) { tot += v * GRADE_WEIGHTS[k]; w += GRADE_WEIGHTS[k]; }
    const overall = w ? Math.round(tot / w) : null;
    const grades = Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, { score: v, grade: letter(v) }]));
    return { teamId: id, ...grades, overall: { score: overall, grade: letter(overall) } };
  });
  rows.sort((a, c) => c.overall.score - a.overall.score);
  rows.forEach((r, i) => { r.rank = i + 1; });
  return { rows, weights: GRADE_WEIGHTS };
}

// ---------------------------------------------------------------------------
// Feature: Team analysis (pulls everything together per team)
// ---------------------------------------------------------------------------
function teamAnalysis(L, G, out) {
  const n = L.teams.length;
  const tradedIn = {};
  for (const tr of L.trades) for (const it of tr.items) (tradedIn[it.toTeamId] = tradedIn[it.toTeamId] || new Set()).add(it.playerId);
  const draftedBy = {};
  for (const p of L.picks) (draftedBy[p.teamId] = draftedBy[p.teamId] || new Set()).add(p.playerId);

  const regSps = G.periods.flatMap((p) => L.spsOf(p));
  return L.teams.map((t) => {
    const started = {};
    for (const sp of regSps) {
      for (const e of L.lineups[sp]?.[t.id] || []) {
        if (NON_STARTING.has(e.slot)) continue;
        const s = started[e.playerId] || (started[e.playerId] = { pts: 0, starts: 0 });
        s.pts += e.points; s.starts++;
      }
    }
    const contrib = Object.entries(started).map(([pid, s]) => ({
      playerId: Number(pid), name: L.players[pid]?.name || '?', pos: L.players[pid]?.pos || '?',
      startedPts: r2(s.pts), starts: s.starts,
      source: draftedBy[t.id]?.has(Number(pid)) ? 'Draft' : tradedIn[t.id]?.has(Number(pid)) ? 'Trade' : 'Waivers/FA',
    })).sort((a, c) => c.startedPts - a.startedPts);

    const pos = out.positional.rows.find((r) => r.teamId === t.id);
    const posEntries = Object.entries(pos?.byPos || {}).filter(([, v]) => v.starts > 0);
    const strengths = posEntries.filter(([, v]) => v.rank <= Math.ceil(n / 3)).sort((a, c) => a[1].rank - c[1].rank).map(([k, v]) => ({ pos: k, rank: v.rank }));
    const weaknesses = posEntries.filter(([, v]) => v.rank > n - Math.ceil(n / 3)).sort((a, c) => c[1].rank - a[1].rank).map(([k, v]) => ({ pos: k, rank: v.rank }));

    const ms = out.managerStats.find((r) => r.teamId === t.id);
    const tr = out.trueRanks.find((r) => r.teamId === t.id);
    const sch = out.schedule.rows.find((r) => r.teamId === t.id);
    const sb = out.starterBench.find((r) => r.teamId === t.id);
    const dr = out.drafted?.rows.find((r) => r.teamId === t.id);
    const myPicks = (out.drafted?.picks || []).filter((p) => p.teamId === t.id);
    const bestPick = [...myPicks].sort((a, c) => c.value - a.value || c.seasonPts - a.seasonPts)[0] || null;
    const worstPick = [...myPicks].filter((p) => p.round <= 6).sort((a, c) => a.value - c.value)[0] || null;
    const trades = out.trades.managers.find((m) => m.teamId === t.id);
    const stdevRank = [...out.managerStats].sort((a, c) => a.stdev - c.stdev).findIndex((r) => r.teamId === t.id) + 1;

    const sourceSplit = {};
    for (const c of contrib) sourceSplit[c.source] = r2((sourceSplit[c.source] || 0) + c.startedPts);

    const notes = [];
    if (tr) {
      if (tr.luck >= 1.5) notes.push(`Lucky: about ${tr.luck.toFixed(1)} more wins than their scores earned.`);
      else if (tr.luck <= -1.5) notes.push(`Unlucky: about ${Math.abs(tr.luck).toFixed(1)} fewer wins than their scores earned.`);
      else notes.push('Their record is a fair reflection of how they scored.');
      notes.push(`True rank #${tr.trueRank} against an actual standing of #${tr.actualRank}.`);
    }
    if (sch) {
      const r = sch.hardestRank;
      notes.push(r === 1 ? 'Had the hardest schedule in the league.' : r === n ? 'Had the easiest schedule in the league.'
        : r <= n / 2 ? `Had the #${r} hardest schedule of ${n}.` : `Had the #${n - r + 1} easiest schedule of ${n}.`);
    }
    if (sb?.efficiency != null) notes.push(`Set ${sb.efficiency}% of their best possible lineup points, leaving ${sb.leftOnBench} on the bench${sb.costlyLosses ? ` and losing ${sb.costlyLosses} game${sb.costlyLosses > 1 ? 's' : ''} they could have won` : ''}.`);
    if (strengths.length) notes.push(`Strongest at ${strengths.map((s) => `${s.pos} (#${s.rank})`).join(', ')}.`);
    if (weaknesses.length) notes.push(`Weakest at ${weaknesses.map((s) => `${s.pos} (#${s.rank})`).join(', ')}.`);
    if (dr) notes.push(`Their drafted roster alone would have gone ${dr.wins}-${dr.losses}${dr.ties ? `-${dr.ties}` : ''} (actual ${dr.actualWins}-${dr.actualLosses}).`);
    if (trades?.trades) notes.push(`Trades: ${trades.won} won, ${trades.lost} lost, net ${trades.net > 0 ? '+' : ''}${trades.net} started points.`);

    return {
      teamId: t.id, notes, strengths, weaknesses, mvp: contrib[0] || null, topContributors: contrib.slice(0, 8),
      bestPickup: contrib.find((c) => c.source === 'Waivers/FA') || null,
      bestPick, worstPick, sourceSplit, consistencyRank: stdevRank, powerRank: tr?.powerRank,
      weekly: ms?.weekly || [],
    };
  });
}

function weeklyMedians(G) {
  return G.periods.map((p) => {
    const v = Object.values(G.scores[p]).sort((a, c) => a - c);
    const med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
    return { period: p, median: r2(med), high: r2(v[v.length - 1]), low: r2(v[0]) };
  });
}

// ---------------------------------------------------------------------------
// Trade offers: every trade proposal sent, and how it ended.
// ESPN logs several records per offer, all pointing back at the original proposal:
//   accepted  -> TRADE_ACCEPT by the receiving team (+ an EXECUTED accept when processed)
//   denied    -> TRADE_DECLINE by the receiving team (+ a CANCELED copy of the proposal)
//   cancelled -> CANCELED copy of the proposal, made by the sender
//   expired   -> also a CANCELED copy, made when the offer timed out; counted as denied.
//   vetoed    -> accepted, then voted down by the league (veto votes, never processed);
//                still counts as accepted, since the other manager said yes.
// Expiry is detected from the offer's expiration date, or, without it, from the offer
// ending a whole number of days after it was sent (ESPN offers expire after 1, 2... days).
// ESPN does not show every member every record, so some offers between other teams
// have no known sender; they count in the league totals only.
function tradeOffers(raw, L) {
  const tx = new Map();
  for (const w of Object.values(raw.weeks || {})) for (const t of w.transactions || []) if (t.id) tx.set(t.id, t);
  for (const t of raw.base?.transactions || []) if (t.id) tx.set(t.id, t);
  const recs = [...tx.values()].filter((t) => ['TRADE_PROPOSAL', 'TRADE_ACCEPT', 'TRADE_DECLINE', 'TRADE_VETO', 'TRADE_UPHOLD'].includes(t.type));
  const isOriginal = (t) => t.type === 'TRADE_PROPOSAL' && t.status !== 'CANCELED';
  const groups = new Map();
  for (const t of recs) {
    const key = isOriginal(t) ? t.id : (t.relatedTransactionId || t.id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const teamsOf = (t) => [...new Set((t?.items || []).flatMap((it) => [it.fromTeamId, it.toTeamId]).filter((x) => x > 0))];
  const when = (t) => t?.proposedDate || t?.processDate || null;
  // A decline and the CANCELED copy it creates can show up without the original that
  // ties them together; they're made at the same moment, so pair them by time.
  const lone = (g, type, status) => g.length === 1 && g[0].type === type && (status === undefined || g[0].status === status);
  const declines = [...groups.entries()].filter(([, g]) => lone(g, 'TRADE_DECLINE'));
  const cancels = [...groups.entries()].filter(([, g]) => lone(g, 'TRADE_PROPOSAL', 'CANCELED'));
  for (const [dk, dg] of declines) {
    const d = dg[0];
    const match = cancels.find(([ck, cg]) => groups.has(ck) && Math.abs((when(cg[0]) || 0) - (when(d) || 1e15)) < 5000 && cg[0].teamId !== d.teamId && (!teamsOf(cg[0]).length || teamsOf(cg[0]).includes(d.teamId)));
    if (match) { groups.get(match[0]).push(d); groups.delete(dk); }
  }

  const DAY = 864e5;
  const offers = [];
  for (const g of groups.values()) {
    const orig = g.find(isOriginal);
    const cancel = g.find((t) => t.type === 'TRADE_PROPOSAL' && t.status === 'CANCELED');
    const accepts = g.filter((t) => t.type === 'TRADE_ACCEPT' && t.status !== 'CANCELED');
    const decline = g.find((t) => t.type === 'TRADE_DECLINE');
    if (!orig && !cancel && !accepts.length && !decline) continue; // only veto votes
    const withItems = [orig, cancel, ...accepts].find((t) => teamsOf(t).length >= 2);
    const teams = withItems ? teamsOf(withItems) : [];
    const sentAt = when(orig);
    let from = orig?.teamId ?? cancel?.teamId ?? accepts.find((a) => a.status === 'EXECUTED')?.teamId ?? null;
    if (from == null && accepts.length) {
      const acc = accepts[0];
      const others = teamsOf(acc).filter((x) => x !== acc.teamId);
      if (others.length === 1) from = others[0];
    }
    if (from == null && accepts.length) {
      // Accepted with no proposal on record: the sender is the other team in the trade that went through
      const acc = accepts[0];
      const tr = L.trades.filter((t) => t.items.some((it) => it.fromTeamId === acc.teamId || it.toTeamId === acc.teamId))
        .filter((t) => !t.date || !when(acc) || t.date >= when(acc) - 36e5)
        .sort((a, b) => (a.date || 0) - (b.date || 0))[0];
      const other = tr && [...new Set(tr.items.flatMap((it) => [it.fromTeamId, it.toTeamId]))].find((x) => x > 0 && x !== acc.teamId);
      if (other) { from = other; if (!teams.length) teams.push(acc.teamId, other); }
    }
    let to = teams.filter((x) => x !== from);
    if (decline && decline.teamId > 0 && decline.teamId !== from) to = [decline.teamId];
    if (!to.length) { const acc = accepts.find((a) => a.status !== 'EXECUTED'); if (acc && acc.teamId !== from) to = [acc.teamId]; }

    let outcome, expired = false, vetoed = false;
    if (accepts.length) {
      outcome = 'accepted';
      // League vetoes: veto votes and the trade never processed (no EXECUTED accept)
      vetoed = g.some((t) => t.type === 'TRADE_VETO') && !accepts.some((a) => a.status === 'EXECUTED');
    }
    else if (decline) outcome = 'denied';
    else if (cancel) {
      const endAt = when(cancel);
      const exp = orig?.expirationDate || cancel.expirationDate;
      if (exp && endAt) expired = endAt >= exp - 6e4;
      else if (sentAt && endAt) { const days = (endAt - sentAt) / DAY; expired = days >= 0.99 && Math.abs(days - Math.round(days)) * 24 <= 0.1; }
      outcome = expired ? 'denied' : 'cancelled';
    } else outcome = 'pending';
    offers.push({ id: orig?.id || cancel?.id || decline?.id || accepts[0]?.id, from, to, outcome, expired, vetoed, week: (orig || cancel || decline || accepts[0]).scoringPeriodId || null, date: sentAt || when(cancel) || when(decline) || when(accepts[0]) });
  }

  const tally = (list) => {
    const done = list.filter((o) => o.outcome !== 'pending');
    const c = (k) => done.filter((o) => o.outcome === k).length;
    const pctOf = (k) => (done.length ? c(k) / done.length : null);
    return { offers: list.length, decided: done.length, pending: list.length - done.length,
      accepted: c('accepted'), cancelled: c('cancelled'), denied: c('denied'), expired: done.filter((o) => o.expired).length, vetoed: done.filter((o) => o.vetoed).length,
      acceptedPct: pctOf('accepted'), cancelledPct: pctOf('cancelled'), deniedPct: pctOf('denied') };
  };
  const rows = L.teams.map((t) => {
    const sent = tally(offers.filter((o) => o.from === t.id));
    const got = offers.filter((o) => o.to.includes(t.id) && o.outcome !== 'cancelled' && o.outcome !== 'pending');
    return { teamId: t.id, ...sent,
      received: got.length, acceptedByThem: got.filter((o) => o.outcome === 'accepted').length,
      deniedByThem: got.filter((o) => o.outcome === 'denied' && !o.expired).length,
      letExpire: got.filter((o) => o.expired).length };
  });
  rows.sort((a, b) => b.offers - a.offers || (b.acceptedPct ?? -1) - (a.acceptedPct ?? -1));
  return { rows, league: tally(offers), unknownSender: offers.filter((o) => o.from == null).length };
}

// ---------------------------------------------------------------------------
// Player ratings, relative to the position:
//   vs #1:      avg per game ÷ the #1 player at the position × 100
//   vs waivers: (avg − best free agent's avg) ÷ (#1's avg − best free agent's avg) × 100
//               0 = no better than the best player on waivers right now
// Averages skip bye weeks. To keep one big game from setting the bar, the #1 and
// the best free agent must have played at least half the weeks.
function playerRatings(raw, L) {
  const last = Math.max(1, ...Object.keys(L.lineups).map(Number));
  const cache = {};
  // #1 and best-on-waivers at each position, using games from week `fromSp` on
  const baseFrom = (fromSp = 1) => {
    if (cache[fromSp]) return cache[fromSp];
    const avg = {};
    for (const [pid, wk] of Object.entries(L.weekly)) {
      const v = Object.entries(wk).filter(([sp, x]) => x != null && Number(sp) >= fromSp && Number(sp) <= last).map(([, x]) => x);
      if (v.length) avg[pid] = { ppg: sum(v) / v.length, games: v.length };
    }
    const maxGames = Math.max(0, ...Object.values(avg).map((a) => a.games));
    const minGames = Math.max(1, Math.ceil(maxGames / 2));
    const top = {}, waiver = {};
    for (const [pid, a] of Object.entries(avg)) {
      const pos = L.players[pid]?.pos;
      if (!pos || pos === '?' || a.games < minGames) continue;
      const x = { ...a, playerId: Number(pid), name: L.players[pid].name };
      if (!top[pos] || a.ppg > top[pos].ppg) top[pos] = x;
      if (L.freeAgentIds.has(Number(pid)) && (!waiver[pos] || a.ppg > waiver[pos].ppg)) waiver[pos] = x;
    }
    return (cache[fromSp] = { avg, top, waiver, minGames });
  };
  // vsWaiver: 0 = no better than the best free agent, 100 = as good as the #1
  const rate = (pid, fromSp = 1) => {
    const B = baseFrom(fromSp);
    const a = B.avg[pid], pos = L.players[pid]?.pos, t = B.top[pos], w = B.waiver[pos];
    if (!a || !t) return null;
    const vsTop = Math.round((a.ppg / t.ppg) * 100);
    const vsWaiver = w && t.ppg > w.ppg ? Math.round(((a.ppg - w.ppg) / (t.ppg - w.ppg)) * 100) : null;
    return { ppg: r2(a.ppg), games: a.games, vsTop, vsWaiver };
  };
  const B = baseFrom(1);
  const r = (x) => x && ({ ...x, ppg: r2(x.ppg) });
  return {
    rate, minGames: B.minGames,
    baselines: Object.keys(B.top).sort((a, b) => POS_ORDER.indexOf(a) - POS_ORDER.indexOf(b)).map((pos) => ({ pos, top: r(B.top[pos]), waiver: r(B.waiver[pos]) || null })),
  };
}

// ---------------------------------------------------------------------------
// Feature: Trade builder / trade ideas. Current rosters with each player's projection
// and projected rating this week; lib/trade-eval.js values trades from this.
// ---------------------------------------------------------------------------
function tradeMarket(L, PR) {
  const { projPPG, projRating } = projectionTools(L);
  const lineupSps = Object.keys(L.lineups).map(Number);
  const lastSp = lineupSps.length ? Math.max(...lineupSps) : 1;
  const sp = Math.min(L.finalSp, L.status.latestScoringPeriod || L.status.currentMatchupPeriod || lastSp + 1);
  const seasonOver = lastSp >= L.finalSp;
  const weeksLeft = Math.max(1, L.finalSp - sp + 1);
  const teams = L.teams.map((t) => {
    const cur = L.currentRosters?.[t.id];
    if (cur && cur.roster.length) return { id: t.id, roster: cur.roster, ir: cur.ir };
    return { id: t.id, roster: (L.lineups[lastSp]?.[t.id] || []).map((e) => e.playerId), ir: (L.lineups[lastSp]?.[t.id] || []).filter((e) => e.slot === 21).map((e) => e.playerId) };
  });
  const players = {};
  for (const t of teams) for (const pid of t.roster) {
    const p = L.players[pid] || {};
    const pr = projPPG(pid, sp);
    const rs = PR.rate(pid, 1);
    players[pid] = {
      id: pid, name: p.name || `Player ${pid}`, pos: p.pos || '?', elig: p.eligibleSlots || [],
      proj: r2(pr.ppg), projSource: pr.src, rating: projRating(pid, sp),
      season: rs ? { ppg: rs.ppg, games: rs.games, rating: rs.vsWaiver ?? rs.vsTop } : null,
    };
  }
  const startingPositions = new Set();
  for (const [s, c] of Object.entries(L.slotCounts)) {
    if (!c || NON_STARTING.has(Number(s))) continue;
    for (const [posId, slots] of Object.entries(DEFAULT_ELIGIBLE)) if (slots.includes(Number(s)) && SLOT_WIDTH[s] == null) startingPositions.add(POS_NAMES[posId]);
  }
  // Roster limit: every lineup and bench spot (IR spots don't count)
  const rosterLimit = Object.entries(L.slotCounts).filter(([s]) => Number(s) !== 21 && Number(s) !== 24).reduce((a, [, c]) => a + (c || 0), 0) || null;
  return { sp, weeksLeft, seasonOver, slotCounts: L.slotCounts, rosterLimit, startingPositions: [...startingPositions], teams, players };
}

// ---------------------------------------------------------------------------
// Feature: Playoff picture (seeds, odds, clinched / eliminated, what each team needs)
// The math is in lib/playoffs.js (shared with the browser for "what if" picks);
// this builds its input: records, remaining games and each side's expected score.
// ---------------------------------------------------------------------------
const SEEDING_RULES = {
  TOTAL_POINTS_SCORED: { rule: 'PF', label: 'points for' },
  H2H_RECORD: { rule: 'H2H', label: 'head-to-head record, then points for' },
};
function playoffInput(raw, L, G) {
  const n = L.teams.length;
  const slots = L.playoffTeamCount || Math.min(n, 4);
  const known = SEEDING_RULES[L.seedingRule];
  const notes = [];
  if (!L.playoffTeamCount) notes.push(`Couldn't read how many teams make the playoffs, so this assumes ${slots}.`);
  if (L.seedingRule && !known) notes.push(`Your league breaks ties by "${L.seedingRule}". This page uses points for instead.`);
  if (!L.seedingRule) notes.push('Couldn\'t read your league\'s tiebreaker, so ties in record go to points for.');
  if (L.divisionCount > 1) notes.push('Your league has divisions. Seeds here ignore division winners, so check your league\'s rules if division winners get automatic spots.');

  const teams = L.teams.map((t) => {
    const g = G.games[t.id];
    const rec = record(g);
    return { id: t.id, w: rec.w, l: rec.l, t: rec.t, pf: sum(g.map((x) => x.pts)) };
  });
  // Played games, for head-to-head tiebreaks
  const results = known?.rule === 'H2H' ? L.matchups.filter((m) => !m.playoff && m.done && m.away != null).map((m) => [m.home, m.away, m.homePts, m.awayPts]) : [];

  // Each team's weekly spread: its own, shrunk halfway to the league's
  const vars = L.teams.map((t) => { const s = stdev(G.games[t.id].map((x) => x.pts)); return s * s; }).filter((v) => v > 0);
  const leagueVar = vars.length ? mean(vars) : 25 * 25;
  const sdOf = (tid) => { const s = stdev(G.games[tid].map((x) => x.pts)); return Math.sqrt(((s > 0 ? s * s : leagueVar) + leagueVar) / 2); };
  const recentAvg = (tid) => { const g = G.games[tid].slice(-6); return g.length ? mean(g.map((x) => x.pts)) : null; };

  // Projected best lineup from the current roster for a scoring period
  const byeOfTeam = Object.fromEntries((raw.proTeams || []).filter((t) => t.byeWeek > 0).map((t) => [t.id, t.byeWeek]));
  const playerProj = (pid, sp) => {
    const wk = L.proj[pid]?.[sp];
    if (wk != null) return wk;
    if (byeOfTeam[L.players[pid]?.proTeamId] === sp) return 0;
    const recent = [];
    for (let s = sp - 1; s >= 1 && recent.length < 4; s--) if (L.weekly[pid]?.[s] != null) recent.push(L.weekly[pid][s]);
    const season = L.seasonProj[pid] > 0 ? L.seasonProj[pid] / 17 : null;
    if (season != null && recent.length) return 0.5 * season + 0.5 * mean(recent);
    if (season != null) return season;
    return recent.length ? mean(recent) : 0;
  };
  const lineupProj = (tid, sp) => {
    const r = L.currentRosters[tid];
    if (!r || !r.roster.length) return null;
    const ir = new Set(r.ir);
    const cand = r.roster.filter((pid) => !ir.has(pid)).map((pid) => ({ playerId: pid, points: playerProj(pid, sp), eligibleSlots: L.players[pid]?.eligibleSlots || [] }));
    const tot = optimalLineup(cand, L.slotCounts).total;
    return tot > 0 ? tot : null;
  };
  // Expected score for a team in a period: 60% projected lineup, 40% its last six weeks
  const expected = (tid, period) => {
    const proj = sum(L.spsOf(period).map((sp) => lineupProj(tid, sp) || 0)) || null;
    const recent = recentAvg(tid);
    if (proj != null && recent != null) return 0.6 * proj + 0.4 * recent;
    return proj ?? recent ?? 100;
  };
  // Live week: points already in plus projections for starters who haven't played
  const liveSide = (tid, period) => {
    const sps = L.spsOf(period);
    if (sps.length !== 1) return null;
    const sp = sps[0];
    for (const m of raw.weeks?.[sp]?.schedule || []) {
      for (const side of [m.home, m.away]) {
        if (side?.teamId !== tid) continue;
        const entries = side.rosterForCurrentScoringPeriod?.entries;
        if (!entries) return null;
        let done = 0, todo = 0;
        for (const e of entries) {
          if (NON_STARTING.has(e.lineupSlotId)) continue;
          const pl = e.playerPoolEntry?.player;
          const stats = pl?.stats || [];
          const act = stats.find((s) => s.statSourceId === 0 && s.scoringPeriodId === sp && (!s.seasonId || s.seasonId === L.year));
          if (act) { done += act.appliedTotal || 0; continue; }
          const pr = stats.find((s) => s.statSourceId === 1 && s.scoringPeriodId === sp && (!s.seasonId || s.seasonId === L.year));
          todo += pr ? pr.appliedTotal || 0 : playerProj(e.playerId ?? pl?.id, sp);
        }
        return { now: done, final: done + todo, share: done + todo > 0 ? todo / (done + todo) : 0 };
      }
    }
    return null;
  };
  const current = L.status.currentMatchupPeriod;
  const games = L.matchups.filter((m) => !m.playoff && !m.done && m.away != null && L.teamById[m.home] && L.teamById[m.away]).map((m) => {
    const live = m.period === current && (m.homePts > 0 || m.awayPts > 0);
    const side = (tid, now) => {
      const sd = sdOf(tid);
      if (!live) return { mean: expected(tid, m.period), sd, now: 0 };
      const ls = liveSide(tid, m.period);
      if (ls) return { mean: Math.max(now, ls.final), sd: sd * Math.sqrt(ls.share), now };
      return { mean: Math.max(now, expected(tid, m.period)), sd, now };
    };
    const h = side(m.home, m.homePts), a = side(m.away, m.awayPts);
    return { id: `${m.period}-${m.home}-${m.away}`, period: m.period, home: m.home, away: m.away, live,
      hMean: r2(h.mean), hSd: r2(h.sd), hNow: r2(h.now), aMean: r2(a.mean), aSd: r2(a.sd), aNow: r2(a.now) };
  });
  return { slots, rule: known ? known.rule : 'PF', ruleLabel: known ? known.label : 'points for', teams, games, results, notes };
}

function playoffPicture(raw, L, G) {
  const input = playoffInput(raw, L, G);
  return { input, ...Playoffs.analyze(input) };
}

function computeAll(raw) {
  const L = normalize(raw);
  const G = buildGames(L);
  const LT = buildLineupTotals(L, G.periods);
  const out = {};
  out.trueRanks = trueRanks(L, G);
  out.managerStats = managerStats(L, G, LT, out.trueRanks);
  out.schedule = scheduleStrength(L, G);
  out.positional = positionalRanks(L, G);
  const PR = playerRatings(raw, L);
  out.trades = tradeRanks(L, PR);
  out.tradeMarket = tradeMarket(L, PR);
  out.ratingBaselines = { minGames: PR.minGames, positions: PR.baselines };
  out.drafted = draftedTeam(L, G, LT);
  out.starterBench = starterBench(L, G, LT);
  out.waivers = waiverStats(L);
  out.tradeOffers = tradeOffers(raw, L);
  out.grades = managerGrades(L, out);
  for (const m of out.managerStats) {
    const sb = out.starterBench.find((r) => r.teamId === m.teamId);
    const wv = out.waivers.find((r) => r.teamId === m.teamId);
    m.ptsMissed = sb ? sb.leftOnBench : null;
    m.waiverNet = wv.net; m.pickupPts = wv.pickupPts; m.droppedStartedElsewhere = wv.droppedStartedElsewhere;
    m.grade = out.grades.rows.find((r) => r.teamId === m.teamId).overall;
  }
  out.teamAnalysis = teamAnalysis(L, G, out);
  out.playoffs = playoffPicture(raw, L, G);
  out.weeklyMedians = weeklyMedians(G);
  out.league = {
    id: L.leagueId, name: L.name, year: L.year, size: L.teams.length, tradeDebug: L.tradeDebug, source: L.source,
    regularSeasonWeeks: L.regCount, weeksAnalyzed: G.periods.length,
    lineupSlots: Object.entries(L.slotCounts).filter(([s, c]) => c && !NON_STARTING.has(Number(s))).map(([s, c]) => `${c > 1 ? `${c}×` : ''}${SLOT_NAMES[s] || s}`),
    warnings: raw.meta?.warnings || [],
    diag: raw.meta?.source === 'yahoo' ? raw.meta.diag : undefined,
    fetchedAt: raw.meta?.fetchedAt,
  };
  out.teams = L.teams.map(({ id, name, abbrev, owner, logo, seed, finalRank }) => ({ id, name, abbrev, owner, logo, seed, finalRank }));
  return out;
}

module.exports = { computeAll, tradeOffers, optimalLineup, evaluateTrade, normalize, DEFAULT_ELIGIBLE, POS_NAMES };
