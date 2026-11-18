// Trade builder and trade ideas. Shared by the server (lib/stats.js, tests) and the
// browser (served at /trade-eval.js), so a trade is valued the same way everywhere.
//
// A trade is valued for each team the way "At the trade" grades past trades:
//   50% projected rating: each player's projected rating (0 = replacement level,
//       100 = top projected at the position, floored at 0) × his role on the team
//       (starter 100%, top backup 35%, 2nd backup 15%, deeper 5%);
//       incoming players by their role after the trade, outgoing by their role before
//   50% squad needs: change in the team's best projected starting lineup, points per week
// each turned into 0-100 with 50 + 50·tanh(x / scale). 50 is an even trade.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TradeEval = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const NON_STARTING = new Set([20, 21, 24]);
  const IR = 21;
  // How many positions can fill a slot. Fill the narrow slots first, then flex.
  const SLOT_WIDTH = { 3: 2, 5: 2, 11: 2, 14: 2, 23: 3, 7: 4, 15: 6 };
  const POS_ORDER = ['QB', 'RB', 'WR', 'TE', 'D/ST', 'K', 'DT', 'DE', 'LB', 'CB', 'S', 'P', 'HC'];
  // Share of a bench player's value counted, by depth at his position
  const DEPTH_ROLES = [{ role: 'Top backup', factor: 0.35 }, { role: '2nd backup', factor: 0.15 }, { role: 'Deep bench', factor: 0.05 }];
  const STARTER = { role: 'Starter', factor: 1 };
  // A rating edge of 60 (about one solid starter) or 6 more points a week each come out around 88
  const RATING_SCALE = 60;
  const LINEUP_SCALE = 6;
  const curve = (x, scale) => 50 + 50 * Math.tanh(x / scale);
  const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
  const sum = (a) => a.reduce((s, x) => s + x, 0);

  function letter(score) {
    if (score == null) return '—';
    if (score >= 90) return 'A+';
    if (score >= 78) return 'A';
    if (score >= 62) return 'B';
    if (score >= 38) return 'C';
    if (score >= 22) return 'D';
    return 'F';
  }

  /** Best possible lineup from a set of players. players: [{playerId, points, eligibleSlots}] */
  function optimalLineup(players, slotCounts) {
    const slots = [];
    for (const [s, c] of Object.entries(slotCounts || {})) {
      const id = Number(s);
      if (NON_STARTING.has(id) || !c) continue;
      for (let i = 0; i < c; i++) slots.push(id);
    }
    slots.sort((a, b) => (SLOT_WIDTH[a] || 1) - (SLOT_WIDTH[b] || 1));
    const sorted = [...players].sort((a, b) => b.points - a.points);
    const used = new Set();
    const lineup = [];
    let total = 0;
    for (const slot of slots) {
      const p = sorted.find((x) => !used.has(x.playerId) && (x.eligibleSlots || []).includes(slot));
      if (p) {
        used.add(p.playerId);
        lineup.push({ slot, playerId: p.playerId, points: p.points });
        total += p.points;
      }
    }
    return { total, lineup, used };
  }

  // ---------------------------------------------------------------------------
  // Market: everything needed to value trades between current rosters.
  // M = { sp, weeksLeft, slotCounts, rosterLimit, n, startingPositions,
  //       teams: [{ id, roster: [pid], ir: [pid] }],
  //       players: { pid: { id, name, pos, elig, proj, rating, season } } }
  // ---------------------------------------------------------------------------
  function prepare(M) {
    if (M._prep) return M._prep;
    const P = M.players;
    const proj = (pid) => P[pid]?.proj || 0;
    const posOf = (pid) => P[pid]?.pos || '?';
    const lineupOf = (ids) => {
      const { total, lineup } = optimalLineup(ids.map((pid) => ({ playerId: pid, points: proj(pid), eligibleSlots: P[pid]?.elig || [] })), M.slotCounts);
      const byPos = {};
      for (const x of lineup) byPos[posOf(x.playerId)] = (byPos[posOf(x.playerId)] || 0) + x.points;
      return { total, byPos, starters: new Set(lineup.map((x) => x.playerId)) };
    };
    // How much a player is worth to a roster: starters count fully; bench players by
    // where they sit among that team's backups at their position.
    const roleOn = (pid, roster, lu) => {
      if (lu.starters.has(pid)) return STARTER;
      const pos = posOf(pid);
      const backups = roster.filter((x) => !lu.starters.has(x) && posOf(x) === pos).sort((a, b) => proj(b) - proj(a));
      const i = backups.indexOf(pid);
      return DEPTH_ROLES[Math.min(i < 0 ? 2 : i, 2)];
    };
    const value = (pid, role) => Math.max(0, P[pid]?.rating ?? 0) * role.factor;
    const base = {};
    for (const t of M.teams) {
      const lu = lineupOf(t.roster);
      const roles = Object.fromEntries(t.roster.map((pid) => [pid, roleOn(pid, t.roster, lu)]));
      base[t.id] = { roster: t.roster, ir: new Set(t.ir || []), lu, roles };
    }
    M._prep = { proj, posOf, lineupOf, roleOn, value, base };
    return M._prep;
  }

  const rankIn = (v, others) => 1 + others.filter((x) => x > v + 1e-9).length;

  /**
   * Value a trade for both teams.
   * trade = { teamA, teamB, aSends: [pid], bSends: [pid] }
   * opts.detail = false skips the per-position breakdown (faster, used for trade ideas)
   */
  function evaluateTrade(M, trade, opts = {}) {
    const X = prepare(M);
    const detail = opts.detail !== false;
    const { teamA, teamB } = trade;
    const send = { [teamA]: trade.aSends || [], [teamB]: trade.bSends || [] };
    const other = { [teamA]: teamB, [teamB]: teamA };
    const post = {}, after = {}, drops = {};
    for (const tid of [teamA, teamB]) {
      const b = X.base[tid];
      const out = new Set(send[tid]);
      let roster = b.roster.filter((pid) => !out.has(pid)).concat(send[other[tid]]);
      // Over the roster limit: drop the lowest-projected bench players not in the trade
      const dropped = [];
      const active = () => roster.filter((pid) => !b.ir.has(pid)).length;
      if (M.rosterLimit && active() > M.rosterLimit) {
        const lu = X.lineupOf(roster);
        const cands = roster.filter((pid) => !lu.starters.has(pid) && !b.ir.has(pid) && !send[other[tid]].includes(pid))
          .sort((x, y) => X.proj(x) - X.proj(y));
        while (active() > M.rosterLimit && cands.length) {
          const d = cands.shift();
          dropped.push(d);
          roster = roster.filter((pid) => pid !== d);
        }
      }
      post[tid] = roster; drops[tid] = dropped; after[tid] = X.lineupOf(roster);
    }
    const leaguePos = (pos, excl, useAfter) => M.teams.filter((t) => t.id !== excl)
      .map((t) => ((useAfter && after[t.id]) ? after[t.id] : X.base[t.id].lu).byPos[pos] || 0);

    const sides = [teamA, teamB].map((tid) => {
      const b = X.base[tid];
      const player = (pid, role) => {
        const p = M.players[pid] || {};
        return {
          playerId: pid, name: p.name || `Player ${pid}`, pos: p.pos || '?', projPPG: r2(p.proj || 0), projRating: p.rating ?? null,
          season: p.season || null, role: role.role, valueFactor: role.factor, value: Math.round(X.value(pid, role)),
        };
      };
      const received = send[other[tid]].map((pid) => player(pid, X.roleOn(pid, post[tid], after[tid])));
      const sent = send[tid].map((pid) => player(pid, b.roles[pid] || DEPTH_ROLES[2]));
      const dropped = drops[tid].map((pid) => player(pid, b.roles[pid] || DEPTH_ROLES[2]));
      const valueIn = sum(received.map((p) => p.value));
      const valueOut = sum(sent.map((p) => p.value)) + sum(dropped.map((p) => p.value));
      const valueNet = valueIn - valueOut;
      const lineupGain = after[tid].total - b.lu.total;
      const score = Math.round(0.5 * curve(valueNet, RATING_SCALE) + 0.5 * curve(lineupGain, LINEUP_SCALE));
      const side = {
        teamId: tid, received, sent, dropped,
        valueIn, valueOut, valueNet,
        lineupBefore: r2(b.lu.total), lineupAfter: r2(after[tid].total), lineupGain: r2(lineupGain),
        lineupGainROS: r2(lineupGain * (M.weeksLeft || 1)),
        score, grade: letter(score),
      };
      if (detail) {
        const n = M.teams.length;
        const positions = [...new Set([...Object.keys(b.lu.byPos), ...Object.keys(after[tid].byPos), ...(M.startingPositions || [])])];
        const posChanges = positions.map((pos) => {
          const bp = b.lu.byPos[pos] || 0, ap = after[tid].byPos[pos] || 0;
          return {
            pos, beforePts: r2(bp), afterPts: r2(ap),
            beforeRank: rankIn(bp, leaguePos(pos, tid, false)),
            afterRank: rankIn(ap, leaguePos(pos, tid, true)),
          };
        }).filter((p) => p.beforePts || p.afterPts);
        posChanges.sort((x, y) => POS_ORDER.indexOf(x.pos) - POS_ORDER.indexOf(y.pos));
        const needCut = n - Math.ceil(n / 3);
        side.posChanges = posChanges;
        side.needs = posChanges.filter((p) => p.beforeRank > needCut).map((p) => p.pos);
        side.filled = posChanges.filter((p) => side.needs.includes(p.pos) && p.afterRank < p.beforeRank).map((p) => p.pos);
        side.hurt = posChanges.filter((p) => p.afterRank > p.beforeRank && p.afterRank > needCut).map((p) => p.pos);
      }
      return side;
    });
    const [A, B] = sides;
    const gap = A.score - B.score;
    return {
      teamA, teamB, sides,
      // Fair = both within 10 points of each other; win-win = both teams come out ahead
      verdict: A.score > 52 && B.score > 52 ? 'Win-win' : Math.abs(gap) <= 10 ? 'Fair' : 'Lopsided',
      favors: Math.abs(gap) <= 10 ? null : gap > 0 ? teamA : teamB,
    };
  }

  const combos = (list, k) => {
    if (k === 1) return list.map((x) => [x]);
    const out = [];
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) out.push([list[i], list[j]]);
    return out;
  };

  /**
   * Trade ideas for one team: 1-for-1, 2-for-1, 1-for-2 and 2-for-2 deals with every
   * other team, valued for both sides.
   * Returns { winWin: [...], forYou: [...] }:
   *   winWin: both teams come out ahead, ranked by the worse of the two scores
   *   forYou: best for this team among deals the other team still rates as about even (45+)
   */
  function suggestTrades(M, teamId, opts = {}) {
    const X = prepare(M);
    const maxEach = opts.candidates || 9; // players per team considered
    const limit = opts.limit || 10;
    // Players worth trading: rated above replacement, most valuable to their own team first.
    // Kickers and defenses are left out of ideas.
    const pool = (tid) => X.base[tid].roster
      .filter((pid) => !X.base[tid].ir.has(pid) && (M.players[pid]?.rating ?? 0) > 0 && !['K', 'D/ST', 'P'].includes(M.players[pid]?.pos))
      .sort((a, b) => (M.players[b].rating || 0) - (M.players[a].rating || 0)).slice(0, maxEach);
    const mine = pool(teamId);
    const all = [];
    for (const t of M.teams) {
      if (t.id === teamId) continue;
      const theirs = pool(t.id);
      const scored = new Map();
      const key = (g, r) => `${[...g].sort().join(',')}|${[...r].sort().join(',')}`;
      for (const [gk, rk] of [[1, 1], [2, 1], [1, 2], [2, 2]]) {
        for (const give of combos(mine, gk)) {
          for (const get of combos(theirs, rk)) {
            const ev = evaluateTrade(M, { teamA: teamId, teamB: t.id, aSends: give, bSends: get }, { detail: false });
            const me = ev.sides[0].score, them = ev.sides[1].score;
            const row = { teamA: teamId, teamB: t.id, aSends: give, bSends: get, me, them, low: Math.min(me, them), size: give.length + get.length };
            // Keep a bigger deal only if every player in it earns his place
            if (row.size > 2) {
              let redundant = false;
              for (let i = 0; i < give.length && !redundant; i++) if (give.length > 1) {
                const sub = scored.get(key(give.filter((_, j) => j !== i), get));
                if (sub && sub.low >= row.low - 1 && sub.me >= row.me - 1) redundant = true;
              }
              for (let i = 0; i < get.length && !redundant; i++) if (get.length > 1) {
                const sub = scored.get(key(give, get.filter((_, j) => j !== i)));
                if (sub && sub.low >= row.low - 1 && sub.me >= row.me - 1) redundant = true;
              }
              scored.set(key(give, get), row);
              if (redundant) continue;
            } else scored.set(key(give, get), row);
            all.push(row);
          }
        }
      }
    }
    const pick = (rows, rank) => {
      rows.sort(rank);
      const out = [], perTeam = {}, perPlayer = {};
      for (const r of rows) {
        if ((perTeam[r.teamB] || 0) >= 3) continue;
        // Skip near-copies: same team and the same players going one way
        const same = (x, y) => x.length === y.length && x.every((p) => y.includes(p));
        if (out.some((o) => o.teamB === r.teamB && (same(o.aSends, r.aSends) || same(o.bSends, r.bSends)))) continue;
        if (r.aSends.some((p) => (perPlayer[p] || 0) >= 2) || r.bSends.some((p) => (perPlayer[p] || 0) >= 2)) continue;
        out.push(r);
        perTeam[r.teamB] = (perTeam[r.teamB] || 0) + 1;
        for (const p of [...r.aSends, ...r.bSends]) perPlayer[p] = (perPlayer[p] || 0) + 1;
        if (out.length >= limit) break;
      }
      return out.map((r) => ({ ...evaluateTrade(M, r), aSends: r.aSends, bSends: r.bSends }));
    };
    const winWin = pick(all.filter((r) => r.me > 52 && r.them > 52), (a, b) => b.low - a.low || b.me - a.me || a.size - b.size);
    const forYou = pick(all.filter((r) => r.me > 55 && r.them >= 45), (a, b) => b.me - a.me || b.them - a.them || a.size - b.size);
    return { winWin, forYou, considered: all.length };
  }

  return { optimalLineup, evaluateTrade, suggestTrades, letter, curve, DEPTH_ROLES, RATING_SCALE, LINEUP_SCALE };
}));
