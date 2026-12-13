// Playoff picture: seeds, playoff odds, clinched / eliminated, and what each team
// needs over the rest of the regular season. Shared by the server (lib/stats.js)
// and the browser (served at /playoffs.js), so "what if" picks give the same answers.
//
// Input (built by lib/stats.js):
//   slots    how many teams make the playoffs
//   rule     tiebreaker for equal records: 'PF' (points for) or 'H2H' (head to head, then points for)
//   teams    [{ id, w, l, t, pf }]                        regular-season results so far
//   games    [{ id, period, home, away, hMean, hSd, aMean, aSd, hNow, aNow, live }]
//            remaining regular-season games; *Mean / *Sd are each side's expected final
//            score and its spread, *Now the points already scored (live week)
//   results  [[homeId, awayId, homeScore]] played games, only needed for 'H2H'
//
// Two methods, used together:
//   1. Every win/loss combination of the remaining games (when there are 16 or fewer):
//      a team is "in on record" when even losing every tiebreak it's in the top `slots`,
//      "out on record" when `slots` teams have a strictly better record, otherwise it
//      comes down to the tiebreaker. Clinched / eliminated and the "you're in if ..."
//      conditions come from this, so they don't depend on any projection.
//   2. A simulation of the remaining games with projected scores, for odds and for
//      how points-for tiebreaks are likely to go.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Playoffs = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const MAX_EXACT_GAMES = 16; // 65,536 combinations
  const MAX_PATH_OWN = 2; // spell out conditions for teams with up to 2 games left
  const MAX_PATH_VARS = 8; // ...and up to 8 other games that matter to them
  const IN = 2, TB = 1, OUT = 0;
  const EPS = 1e-9;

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

  const pctOf = (w, l, t) => (w + l + t ? (w + t / 2) / (w + l + t) : 0);

  // Final order of teams (indexes), best first
  function makeOrder(n, rule) {
    return (w, l, t, pf, hw, hg) => {
      const p = new Float64Array(n);
      for (let i = 0; i < n; i++) p[i] = pctOf(w[i], l[i], t[i]);
      const ids = Array.from({ length: n }, (_, i) => i);
      ids.sort((a, b) => p[b] - p[a] || pf[b] - pf[a]);
      if (rule !== 'H2H' || !hw) return ids;
      // Head to head among the tied group, then points for
      const out = [];
      for (let s = 0; s < n;) {
        let e = s + 1;
        while (e < n && Math.abs(p[ids[e]] - p[ids[s]]) < EPS) e++;
        const grp = ids.slice(s, e);
        if (grp.length > 1) {
          const hp = {};
          for (const i of grp) {
            let won = 0, played = 0;
            for (const j of grp) if (j !== i) { won += hw[i * n + j]; played += hg[i * n + j]; }
            hp[i] = played ? won / played : 0.5;
          }
          grp.sort((a, b) => hp[b] - hp[a] || pf[b] - pf[a]);
        }
        out.push(...grp);
        s = e;
      }
      return out;
    };
  }

  // Smallest set of "these games go this way" conditions (cubes) that covers every
  // outcome whose status is in `target`, using only outcomes whose status is in `allowed`.
  // statusOf: array over 2^k outcomes of the k games that matter.
  function cover(k, statusOf, target, allowed) {
    const N = 1 << k;
    const targets = [];
    for (let m = 0; m < N; m++) if (target.has(statusOf[m])) targets.push(m);
    if (!targets.length) return [];
    const ok = (care, val) => {
      const free = (N - 1) & ~care;
      for (let sub = free; ; sub = (sub - 1) & free) {
        if (!allowed.has(statusOf[val | sub])) return false;
        if (sub === 0) return true;
      }
    };
    const cubes = [];
    for (let care = 0; care < N; care++) {
      for (let val = care; ; val = (val - 1) & care) {
        if (ok(care, val)) cubes.push({ care, val, size: popcount(care) });
        if (val === 0) break;
      }
    }
    // Keep only the widest ones (no other valid cube contains them)
    const primes = cubes.filter((a) => !cubes.some((b) => b !== a && (b.care & a.care) === b.care && b.care !== a.care && (a.val & b.care) === b.val));
    const left = new Set(targets);
    const chosen = [];
    while (left.size) {
      let best = null, bestN = -1;
      for (const c of primes) {
        let cnt = 0;
        for (const m of left) if ((m & c.care) === c.val) cnt++;
        if (cnt > bestN || (cnt === bestN && c.size < best.size)) { best = c; bestN = cnt; }
      }
      if (!best || bestN <= 0) break;
      chosen.push(best);
      for (const m of [...left]) if ((m & best.care) === best.val) left.delete(m);
    }
    return chosen;
  }
  function popcount(x) { let c = 0; while (x) { x &= x - 1; c++; } return c; }

  function analyze(input, opts = {}) {
    const rule = input.rule === 'H2H' ? 'H2H' : 'PF';
    const teams = input.teams || [];
    const n = teams.length;
    const slots = Math.max(0, Math.min(n, input.slots || 0));
    const idx = Object.fromEntries(teams.map((t, i) => [t.id, i]));
    const picks = opts.picks || {};
    const games = (input.games || []).filter((g) => idx[g.home] != null && idx[g.away] != null).map((g) => ({
      ...g, hi: idx[g.home], ai: idx[g.away],
      forced: picks[g.id] == null ? -1 : String(picks[g.id]) === String(g.home) ? 0 : String(picks[g.id]) === String(g.away) ? 1 : -1,
    }));
    const order = makeOrder(n, rule);
    const W0 = new Float64Array(teams.map((t) => t.w)), L0 = new Float64Array(teams.map((t) => t.l));
    const T0 = new Float64Array(teams.map((t) => t.t)), PF0 = new Float64Array(teams.map((t) => t.pf));
    let HW0 = null, HG0 = null;
    if (rule === 'H2H') {
      HW0 = new Float64Array(n * n); HG0 = new Float64Array(n * n);
      for (const [h, a, hs, as] of input.results || []) {
        const i = idx[h], j = idx[a];
        if (i == null || j == null) continue;
        const r = hs > as ? 1 : hs < as ? 0 : 0.5;
        HW0[i * n + j] += r; HW0[j * n + i] += 1 - r; HG0[i * n + j]++; HG0[j * n + i]++;
      }
    }
    const nowOrder = order(W0, L0, T0, PF0, HW0, HG0);
    const seedNow = new Array(n);
    nowOrder.forEach((i, r) => { seedNow[i] = r + 1; });
    const expPF = Float64Array.from(PF0);
    for (const g of games) { expPF[g.hi] += g.hMean; expPF[g.ai] += g.aMean; }

    // ---------- 1. every win/loss combination ----------
    const free = games.map((g, k) => k).filter((k) => games[k].forced < 0);
    const exact = free.length <= MAX_EXACT_GAMES;
    let status = null; // status[i][mask]
    const N = exact ? 1 << free.length : 0;
    if (exact) {
      status = Array.from({ length: n }, () => new Uint8Array(N));
      const w = new Float64Array(n), l = new Float64Array(n), p = new Float64Array(n);
      for (let m = 0; m < N; m++) {
        w.set(W0); l.set(L0);
        for (let k = 0; k < games.length; k++) {
          const g = games[k];
          const fi = free.indexOf(k);
          const homeWins = fi >= 0 ? !((m >> fi) & 1) : g.forced === 0; // bit 0 = home wins
          if (homeWins) { w[g.hi]++; l[g.ai]++; } else { w[g.ai]++; l[g.hi]++; }
        }
        for (let i = 0; i < n; i++) p[i] = pctOf(w[i], l[i], T0[i]);
        for (let i = 0; i < n; i++) {
          let better = 0, tied = 0;
          for (let j = 0; j < n; j++) {
            if (j === i) continue;
            if (p[j] > p[i] + EPS) better++;
            else if (Math.abs(p[j] - p[i]) < EPS) tied++;
          }
          status[i][m] = better + tied + 1 <= slots ? IN : better >= slots ? OUT : TB;
        }
      }
    }

    // ---------- 2. simulation ----------
    const sims = games.length ? opts.sims || 20000 : 1;
    const rand = rng(opts.seed || 20261213);
    let spare = null;
    const gauss = () => {
      if (spare != null) { const s = spare; spare = null; return s; }
      let u = 0, v = 0;
      while (!u) u = rand();
      while (!v) v = rand();
      const r = Math.sqrt(-2 * Math.log(u));
      spare = r * Math.sin(2 * Math.PI * v);
      return r * Math.cos(2 * Math.PI * v);
    };
    const draw = (g, side) => {
      const mean = side ? g.aMean : g.hMean, sd = side ? g.aSd : g.hSd, now = (side ? g.aNow : g.hNow) || 0;
      return Math.max(now, mean + (sd || 0) * gauss());
    };
    const seedCount = Array.from({ length: n }, () => new Float64Array(n));
    const inCount = new Float64Array(n);
    const homeWins = new Float64Array(games.length);
    const gameCond = games.map(() => [new Float64Array(n), new Float64Array(n)]); // [home won][team] -> in
    const gameSide = games.map(() => [0, 0]);
    const ownGames = teams.map((_, i) => games.map((g, k) => k).filter((k) => games[k].hi === i || games[k].ai === i));
    const ownCombo = teams.map(() => ({})); // key -> [in, total]
    const pfWhenTied = teams.map(() => ({})); // rival -> [won tiebreak, tied]
    const w = new Float64Array(n), l = new Float64Array(n), t = new Float64Array(n), pf = new Float64Array(n);
    const hw = HW0 ? new Float64Array(n * n) : null, hg = HG0 ? new Float64Array(n * n) : null;
    const won = new Uint8Array(games.length); // 1 = home won
    for (let s = 0; s < sims; s++) {
      w.set(W0); l.set(L0); t.set(T0); pf.set(PF0);
      if (hw) { hw.set(HW0); hg.set(HG0); }
      for (let k = 0; k < games.length; k++) {
        const g = games[k];
        let hs = draw(g, 0), as = draw(g, 1);
        if (g.forced >= 0) {
          let tries = 0;
          while ((g.forced === 0 ? hs <= as : as <= hs) && tries++ < 200) { hs = draw(g, 0); as = draw(g, 1); }
          if (g.forced === 0 && hs <= as) hs = as + 0.1;
          if (g.forced === 1 && as <= hs) as = hs + 0.1;
        }
        pf[g.hi] += hs; pf[g.ai] += as;
        const hWon = hs > as || (hs === as && rand() < 0.5);
        won[k] = hWon ? 1 : 0;
        if (hWon) { w[g.hi]++; l[g.ai]++; } else { w[g.ai]++; l[g.hi]++; }
        if (hw) { const r = hWon ? 1 : 0; hw[g.hi * n + g.ai] += r; hw[g.ai * n + g.hi] += 1 - r; hg[g.hi * n + g.ai]++; hg[g.ai * n + g.hi]++; }
        homeWins[k] += won[k];
        gameSide[k][won[k] ? 0 : 1]++;
      }
      const ord = order(w, l, t, pf, hw, hg);
      const made = new Uint8Array(n);
      for (let r = 0; r < n; r++) { seedCount[ord[r]][r]++; if (r < slots) { made[ord[r]] = 1; inCount[ord[r]]++; } }
      for (let k = 0; k < games.length; k++) { const gc = gameCond[k][won[k] ? 0 : 1]; for (let i = 0; i < n; i++) gc[i] += made[i]; }
      for (let i = 0; i < n; i++) {
        let key = '';
        for (const k of ownGames[i]) key += (won[k] === 1) === (games[k].hi === i) ? 'W' : 'L';
        const c = ownCombo[i][key] || (ownCombo[i][key] = [0, 0]);
        c[0] += made[i]; c[1]++;
      }
      // How points-for tiebreaks at the playoff line went
      if (slots > 0 && slots < n) {
        const pIn = pctOf(w[ord[slots - 1]], l[ord[slots - 1]], t[ord[slots - 1]]);
        const pOut = pctOf(w[ord[slots]], l[ord[slots]], t[ord[slots]]);
        if (Math.abs(pIn - pOut) < EPS) {
          const grp = ord.filter((i) => Math.abs(pctOf(w[i], l[i], t[i]) - pIn) < EPS);
          for (const i of grp) for (const j of grp) {
            if (i === j) continue;
            const c = pfWhenTied[i][j] || (pfWhenTied[i][j] = [0, 0]);
            c[1]++; if (made[i] && !made[j]) c[0]++;
          }
        }
      }
    }

    // ---------- per team ----------
    const gameOut = games.map((g, k) => ({
      id: g.id, period: g.period, home: g.home, away: g.away, live: !!g.live,
      hNow: g.hNow || 0, aNow: g.aNow || 0, hMean: g.hMean, aMean: g.aMean,
      pHome: g.forced === 0 ? 1 : g.forced === 1 ? 0 : homeWins[k] / sims,
      picked: g.forced === 0 ? g.home : g.forced === 1 ? g.away : null,
    }));
    const lit = (k, homeWon) => ({ game: games[k].id, winner: homeWon ? games[k].home : games[k].away, loser: homeWon ? games[k].away : games[k].home, period: games[k].period });

    const teamsOut = teams.map((tm, i) => {
      const odds = inCount[i] / sims;
      let clinched, eliminated;
      if (!games.length) {
        // Season's done: the tiebreaker has already decided it
        clinched = seedNow[i] <= slots;
        eliminated = !clinched;
      } else if (exact) {
        clinched = status[i].every((s) => s === IN);
        eliminated = status[i].every((s) => s === OUT);
      } else {
        // Sure-fire checks: lose out and still ahead / win out and still behind
        const left = (j) => ownGames[j].filter((k) => games[k].forced < 0).length;
        const won0 = (j) => ownGames[j].filter((k) => (games[k].forced === 0 && games[k].hi === j) || (games[k].forced === 1 && games[k].ai === j)).length;
        const lost0 = (j) => ownGames[j].filter((k) => games[k].forced >= 0).length - won0(j);
        const minP = (j) => pctOf(W0[j] + won0(j), L0[j] + lost0(j) + left(j), T0[j]);
        const maxP = (j) => pctOf(W0[j] + won0(j) + left(j), L0[j] + lost0(j), T0[j]);
        clinched = teams.filter((_, j) => j !== i && maxP(j) >= minP(i) - EPS).length < slots;
        eliminated = teams.filter((_, j) => j !== i && minP(j) > maxP(i) + EPS).length >= slots;
      }
      const seedProbs = Array.from(seedCount[i], (c) => c / sims);
      // Odds by how many of their own remaining games they win
      const byWins = [];
      for (const [key, [inn, tot]] of Object.entries(ownCombo[i])) {
        const wins = [...key].filter((c) => c === 'W').length;
        const b = byWins[wins] || (byWins[wins] = { wins, games: key.length, inn: 0, tot: 0 });
        b.inn += inn; b.tot += tot;
      }
      const byWinsOut = byWins.filter(Boolean).map((b) => ({ wins: b.wins, games: b.games, odds: b.tot ? b.inn / b.tot : null, share: b.tot / sims })).sort((a, b) => b.wins - a.wins);
      // Games between other teams that swing this team's odds the most
      const rootFor = [];
      games.forEach((g, k) => {
        if (g.hi === i || g.ai === i || g.forced >= 0) return;
        const [hn, an] = gameSide[k];
        if (Math.min(hn, an) < Math.max(100, sims * 0.02)) return; // too rare to measure
        const ifHome = gameCond[k][0][i] / hn, ifAway = gameCond[k][1][i] / an;
        const swing = ifHome - ifAway;
        if (Math.abs(swing) >= 0.01) rootFor.push({ ...lit(k, swing > 0), swing: Math.abs(swing), oddsIf: Math.max(ifHome, ifAway), oddsElse: Math.min(ifHome, ifAway) });
      });
      rootFor.sort((a, b) => b.swing - a.swing);
      // Points-for tiebreaks: how often they'd win a tie at the line against each rival
      const tiebreaks = Object.entries(pfWhenTied[i]).filter(([, [, tied]]) => tied / sims >= 0.02).map(([j, [win, tied]]) => ({
        rival: teams[j].id, tiedShare: tied / sims, winShare: win / tied,
        pfGap: Math.round((PF0[i] - PF0[j]) * 100) / 100, projGap: Math.round((expPF[i] - expPF[Number(j)]) * 100) / 100,
      })).sort((a, b) => b.tiedShare - a.tiedShare);

      // What they need: for each way their own games can go
      let paths = null;
      const ownFree = ownGames[i].filter((k) => games[k].forced < 0);
      if (exact && !clinched && !eliminated && ownFree.length <= MAX_PATH_OWN) {
        paths = [];
        const ownBits = ownFree.map((k) => free.indexOf(k));
        const otherBits = free.map((k, b) => b).filter((b) => !ownBits.includes(b));
        for (let c = 0; c < 1 << ownBits.length; c++) {
          // c bit j = 1 means team i wins own game j
          let base = 0;
          const own = ownBits.map((b, j) => {
            const k = free[b];
            const iWins = !!((c >> j) & 1);
            const homeWon = iWins === (games[k].hi === i);
            if (!homeWon) base |= 1 << b;
            return lit(k, homeWon);
          });
          // Which other games change this team's status
          const rel = otherBits.filter((b) => {
            for (let r = 0; r < 1 << otherBits.length; r++) {
              let m = base;
              otherBits.forEach((ob, j) => { if ((r >> j) & 1) m |= 1 << ob; });
              if (status[i][m] !== status[i][m ^ (1 << b)]) return true;
            }
            return false;
          });
          const key = own.map((o) => (o.winner === tm.id ? 'W' : 'L')).join('');
          const combo = ownCombo[i][key];
          const pathOdds = combo && combo[1] ? combo[0] / combo[1] : null;
          const st = new Set();
          for (let r = 0; r < 1 << otherBits.length; r++) {
            let m = base;
            otherBits.forEach((ob, j) => { if ((r >> j) & 1) m |= 1 << ob; });
            st.add(status[i][m]);
          }
          const summary = st.size === 1 ? ({ [IN]: 'in', [OUT]: 'out', [TB]: 'tiebreak' })[[...st][0]] : 'depends';
          const p = { own, odds: pathOdds, status: summary, inIf: null, tiebreakIf: null };
          if (summary === 'depends' && rel.length <= MAX_PATH_VARS) {
            const table = new Uint8Array(1 << rel.length);
            for (let r = 0; r < table.length; r++) {
              let m = base;
              rel.forEach((b, j) => { if ((r >> j) & 1) m |= 1 << b; });
              table[r] = status[i][m];
            }
            const toLits = (cube) => rel.map((b, j) => ((cube.care >> j) & 1 ? lit(free[b], !((cube.val >> j) & 1)) : null)).filter(Boolean);
            p.inIf = cover(rel.length, table, new Set([IN]), new Set([IN])).map(toLits);
            p.tiebreakIf = cover(rel.length, table, new Set([TB]), new Set([TB, IN])).map(toLits);
            // Too long to read: just give the odds
            const cubes = p.inIf.concat(p.tiebreakIf);
            if (cubes.length > 5 || cubes.some((c) => c.length > 4)) { p.inIf = null; p.tiebreakIf = null; p.tooMany = true; }
          } else if (summary === 'depends') p.tooMany = true;
          paths.push(p);
        }
        // Best case first
        paths.sort((a, b) => b.own.filter((o) => o.winner === tm.id).length - a.own.filter((o) => o.winner === tm.id).length);
      }
      const ownLeft = ownFree.length;
      // Win-and-in: wins every remaining game and is in on record whatever else happens
      let controls = null;
      if (exact && !clinched && !eliminated && ownLeft) {
        let allIn = true, anyOut = false;
        for (let m = 0; m < N; m++) {
          const winsAll = ownFree.every((k) => { const b = free.indexOf(k); const homeWon = !((m >> b) & 1); return homeWon === (games[k].hi === i); });
          if (!winsAll) continue;
          if (status[i][m] !== IN) allIn = false;
          if (status[i][m] === OUT) anyOut = true;
        }
        controls = allIn ? 'win-and-in' : anyOut ? 'needs-help' : 'win-and-tiebreak';
      }
      return {
        id: tm.id, w: tm.w, l: tm.l, t: tm.t, pf: Math.round(tm.pf * 100) / 100, projPF: Math.round(expPF[i] * 10) / 10,
        seedNow: seedNow[i], odds, seedProbs, avgSeed: seedProbs.reduce((a, p, r) => a + p * (r + 1), 0),
        clinched, eliminated, status: clinched ? 'clinched' : eliminated ? 'eliminated' : 'alive', controls, gamesLeft: ownGames[i].length,
        byWins: byWinsOut, rootFor: rootFor.slice(0, 4), tiebreaks: tiebreaks.slice(0, 4), paths,
      };
    });
    teamsOut.sort((a, b) => a.seedNow - b.seedNow);
    return {
      slots, rule, exact, sims: games.length ? sims : 0, seasonOver: !(input.games || []).length,
      weeksLeft: [...new Set((input.games || []).map((g) => g.period))].sort((a, b) => a - b),
      games: gameOut, teams: teamsOut,
    };
  }

  return { analyze, cover };
}));
