'use strict';
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n, d = 1) => (n == null || Number.isNaN(n) ? '—' : Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
  const signed = (n, d = 1) => (n == null ? '—' : `<span class="${n > 0 ? 'pos' : n < 0 ? 'neg' : ''}">${n > 0 ? '+' : ''}${fmt(n, d)}</span>`);
  const pct = (n) => (n == null ? '—' : `${(n * 100).toFixed(1)}%`);
  const rec = (w, l, t) => `${w}-${l}${t ? `-${t}` : ''}`;
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  };

  let D = null; // current league data
  let teamOf = {};
  let tab = store.get('tab') || 'managers';
  let selectedTeam = null;
  let tradeView = store.get('tradeView') || 'history';

  // ---------- form ----------
  const params = new URLSearchParams(location.search);
  $('#year').value = params.get('year') || store.get('year') || defaultSeason();
  $('#leagueId').value = params.get('leagueId') || store.get('leagueId') || '';
  // On a hosted site with a home league, fill it in when nothing else is set
  fetch('/api/config').then((r) => r.json()).then((c) => {
    if (!$('#leagueId').value && c.homeLeagues?.length) $('#leagueId').value = c.homeLeagues[0];
  }).catch(() => {});
  $('#espnS2').value = store.get('espnS2') || '';
  $('#swid').value = store.get('swid') || '';
  const showConnected = () => { $('#espnBadge').hidden = !($('#espnS2').value && $('#swid').value); };
  showConnected();
  ['#espnS2', '#swid'].forEach((sel) => $(sel).addEventListener('input', showConnected));
  // The Connect ESPN extension fills the fields and fires this
  window.addEventListener('espn-connected', () => { showConnected(); $('.private').open = false; });

  // ---------- Connect my phone ----------
  // This computer gets a one-time code from the server; the phone opens a link with it
  // (in the # part, so it never reaches server logs) and swaps it for the sign-in.
  let phoneTimer = null;
  $('#phoneBtn').addEventListener('click', async () => {
    const panel = $('#phonePanel');
    panel.hidden = false;
    clearInterval(phoneTimer);
    const espnS2 = $('#espnS2').value.trim(), swid = $('#swid').value.trim();
    if (!espnS2 || !swid) { panel.innerHTML = '<p class="warn">Connect ESPN on this computer first (extension or the two fields above).</p>'; return; }
    panel.textContent = 'Making a code…';
    try {
      const res = await fetch('/api/handoff', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ espnS2, swid }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not make a code');
      const link = `${location.origin}/#connect=${data.token}`;
      panel.innerHTML = `<div id="qr" class="qr"></div>
        <div><p>Scan with your phone's camera, or open this link on your phone:</p>
        <p><a href="${esc(link)}" class="link">${esc(link)}</a></p>
        <p class="muted">Works once. Expires in <span id="phoneLeft"></span>.</p></div>`;
      drawQr($('#qr'), link);
      let left = data.expiresInSec;
      const tick = () => {
        if (left <= 0) { clearInterval(phoneTimer); panel.innerHTML = '<p class="muted">That code expired. Click <b>Connect my phone</b> for a new one.</p>'; return; }
        $('#phoneLeft').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
        left--;
      };
      tick(); phoneTimer = setInterval(tick, 1000);
    } catch (err) {
      panel.innerHTML = `<p class="warn">${esc(err.message)}</p>`;
    }
  });
  function drawQr(el, text) {
    // QR code generator by Kazuhiko Arase (MIT), bundled in /vendor
    const draw = () => {
      try { const q = window.qrcode(0, 'M'); q.addData(text); q.make(); el.innerHTML = q.createSvgTag({ cellSize: 5, margin: 2, scalable: true }); } catch { el.remove(); }
    };
    if (window.qrcode) return draw();
    const sc = document.createElement('script');
    sc.src = '/vendor/qrcode.js';
    sc.onload = draw;
    sc.onerror = () => el.remove(); // the link still works without the picture
    document.head.appendChild(sc);
  }
  // On the phone: swap the code in the link for the sign-in
  (async () => {
    const m = location.hash.match(/connect=([\w-]+)/);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    const st = $('#status');
    st.hidden = false; st.className = 'status'; st.textContent = 'Connecting this phone to ESPN…';
    try {
      const res = await fetch('/api/handoff/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: m[1] }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not connect');
      $('#espnS2').value = data.espnS2; $('#swid').value = data.swid;
      store.set('espnS2', data.espnS2); store.set('swid', data.swid);
      showConnected();
      st.textContent = 'This phone is connected to ESPN. Enter your league ID and load it.';
    } catch (err) {
      st.className = 'status error'; st.textContent = err.message;
    }
  })();

  function defaultSeason() {
    const d = new Date();
    return d.getMonth() < 7 ? d.getFullYear() - 1 : d.getFullYear(); // before August, show last season
  }

  // ---------- ESPN or Yahoo ----------
  const sourceOf = () => document.querySelector('input[name="source"]:checked').value;
  const leagueKeyFor = (src) => (src === 'yahoo' ? 'yahooLeagueId' : 'leagueId');
  let yahooState = null;
  function setSource(src, { keepId = false } = {}) {
    const prev = sourceOf();
    if (!keepId && prev !== src) store.set(leagueKeyFor(prev), $('#leagueId').value.trim());
    document.querySelector(`input[name="source"][value="${src}"]`).checked = true;
    store.set('source', src);
    if (!keepId) $('#leagueId').value = store.get(leagueKeyFor(src)) || '';
    $('.private').hidden = src !== 'espn';
    $('#yahooBox').hidden = src !== 'yahoo';
    $('#leagueId').placeholder = src === 'yahoo' ? 'e.g. 123456 or your Yahoo league URL' : 'e.g. 12345678';
    if (src === 'yahoo') refreshYahoo();
  }
  document.querySelectorAll('input[name="source"]').forEach((r) => r.addEventListener('change', () => setSource(r.value)));

  async function refreshYahoo() {
    const box = $('#yahooBox');
    try { yahooState = await (await fetch('/api/yahoo/status')).json(); } catch { yahooState = { configured: false }; }
    if (!yahooState.configured) {
      box.innerHTML = '<p class="warn">Yahoo sign-in isn\'t set up on this site yet. The site owner needs to add a Yahoo developer app\'s keys (see the README).</p>';
      return;
    }
    if (!yahooState.signedIn) {
      box.innerHTML = `<p>Yahoo only shares league data with members who sign in. You'll be asked to let this site <b>read</b> your fantasy leagues. It never sees your Yahoo password.</p>
        <button type="button" id="yahooLogin" class="primary">Sign in with Yahoo</button>
        ${yahooState.oob ? `<div id="yahooCode" hidden><p class="muted">After you allow access, Yahoo shows a code. Paste it here:</p>
          <label>Yahoo code<input id="yahooCodeInput" autocomplete="off"></label> <button type="button" id="yahooCodeBtn" class="ghost">Finish sign-in</button></div>` : ''}`;
      $('#yahooLogin').onclick = () => {
        if (!yahooState.oob) { location.href = '/auth/yahoo/login'; return; }
        window.open('/auth/yahoo/login', '_blank', 'noopener');
        $('#yahooCode').hidden = false;
      };
      if (yahooState.oob) {
        $('#yahooCodeBtn').onclick = async () => {
          const res = await fetch('/api/yahoo/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: $('#yahooCodeInput').value }) });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { showStatus(data.error || 'Yahoo sign-in failed', true); return; }
          refreshYahoo();
        };
      }
      return;
    }
    box.innerHTML = `<p><span class="badge">Signed in to Yahoo</span> <button type="button" id="yahooLogout" class="link-btn">Sign out</button></p>
      <label>Your leagues<select id="yahooLeagues"><option value="">Loading…</option></select></label>`;
    $('#yahooLogout').onclick = async () => { await fetch('/api/yahoo/logout', { method: 'POST' }); refreshYahoo(); };
    loadYahooLeagues();
  }
  async function loadYahooLeagues() {
    const sel = $('#yahooLeagues');
    if (!sel) return;
    try {
      const res = await fetch(`/api/yahoo/leagues?year=${encodeURIComponent($('#year').value)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not list your leagues');
      const L = data.leagues || [];
      sel.innerHTML = L.length
        ? `<option value="">Pick a league…</option>${L.map((l) => `<option value="${esc(l.leagueId)}">${esc(l.name)} (${esc(l.numTeams ?? '?')} teams)</option>`).join('')}`
        : `<option value="">No Yahoo football leagues in ${esc($('#year').value)}</option>`;
      const cur = $('#leagueId').value.trim();
      if (cur && L.some((l) => l.leagueId === cur)) sel.value = cur;
      sel.onchange = () => { if (sel.value) { $('#leagueId').value = sel.value; $('#form').requestSubmit(); } };
    } catch (err) {
      if (/sign in/i.test(err.message)) { refreshYahoo(); return; }
      sel.innerHTML = `<option value="">${esc(err.message)}</option>`;
    }
  }
  $('#year').addEventListener('change', () => { store.set('year', $('#year').value); if (sourceOf() === 'yahoo') loadYahooLeagues(); });
  function showStatus(msg, isError) {
    const st = $('#status');
    st.hidden = false; st.className = isError ? 'status error' : 'status'; st.textContent = msg;
  }
  // Coming back from Yahoo's sign-in page
  {
    const src = params.get('source') === 'yahoo' ? 'yahoo' : params.get('source') === 'espn' ? 'espn' : (store.get('source') || 'espn');
    if (src === 'yahoo') $('#leagueId').value = params.get('leagueId') || store.get('yahooLeagueId') || '';
    setSource(src, { keepId: true });
    if (params.get('yahooError')) showStatus(`Yahoo sign-in didn't work: ${params.get('yahooError')}`, true);
    else if (params.get('yahoo') === 'connected') showStatus('Signed in to Yahoo. Pick a league under Your leagues, or enter a league ID.');
    if (params.has('yahooError') || params.has('yahoo')) {
      params.delete('yahooError'); params.delete('yahoo');
      history.replaceState(null, '', `${location.pathname}${params.toString() ? `?${params}` : ''}`);
    }
  }

  $('#form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const src = sourceOf();
    if (src === 'yahoo') {
      const body = { leagueId: $('#leagueId').value.trim(), year: Number($('#year').value) };
      const m = body.leagueId.match(/\/f1\/(\d+)/); // allow pasting the full league URL
      if (m) { body.leagueId = m[1]; $('#leagueId').value = m[1]; }
      store.set('yahooLeagueId', body.leagueId); store.set('year', String(body.year));
      history.replaceState(null, '', `?source=yahoo&leagueId=${encodeURIComponent(body.leagueId)}&year=${body.year}`);
      await load(() => fetch('/api/yahoo/league', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), 'Fetching every week of your league from Yahoo. This can take 30 to 60 seconds the first time.');
      return;
    }
    const body = { leagueId: $('#leagueId').value.trim(), year: Number($('#year').value), espnS2: $('#espnS2').value.trim(), swid: $('#swid').value.trim() };
    const m = body.leagueId.match(/leagueId=(\d+)/); // allow pasting the full league URL
    if (m) { body.leagueId = m[1]; $('#leagueId').value = m[1]; }
    store.set('leagueId', body.leagueId); store.set('year', String(body.year));
    store.set('espnS2', body.espnS2); store.set('swid', body.swid);
    history.replaceState(null, '', `?leagueId=${encodeURIComponent(body.leagueId)}&year=${body.year}`);
    await load(() => fetch('/api/league', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), 'Fetching every week of your league from ESPN. This can take 10 to 20 seconds the first time.');
  });
  $('#demo').addEventListener('click', () => load(() => fetch('/api/demo'), 'Loading the demo league…'));

  async function load(doFetch, msg) {
    const st = $('#status');
    st.hidden = false; st.className = 'status'; st.textContent = msg;
    document.querySelectorAll('.form button').forEach((b) => { b.disabled = true; });
    try {
      const res = await doFetch();
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      D = data;
      teamOf = Object.fromEntries(D.teams.map((t) => [t.id, t]));
      selectedTeam = D.teams[0]?.id;
      ideasCache = null; Object.assign(deal, { a: null, b: null, aSends: [], bSends: [] });
      poPicks = {}; poResult = null;
      st.hidden = true;
      render();
    } catch (err) {
      st.className = 'status error';
      st.textContent = err.message;
    } finally {
      document.querySelectorAll('.form button').forEach((b) => { b.disabled = false; });
    }
  }

  function ratingsHtml() {
    const R = D.ratingBaselines;
    if (!R || !R.positions.length) return '';
    return `<h3>Player ratings</h3>
      <p class="explain">What the "played out" ratings are measured against, over the whole season so far (each trade uses the same idea over the weeks since that trade). A rating is 0 at the best player on waivers right now and 100 at the #1 at the position; players below waiver level count as 0 in trade totals. Averages skip bye weeks, and both players must have played at least ${R.minGames} games.</p>
      ${table([
        { label: 'Pos', cls: 'l', v: (r) => r.pos },
        { label: '#1 player', cls: 'l', v: (r) => r.top?.name || '', h: (r) => (r.top ? `${esc(r.top.name)} <span class="muted">${fmt(r.top.ppg)}/wk</span>` : '—') },
        { label: 'Best on waivers', cls: 'l', v: (r) => r.waiver?.name || '', h: (r) => (r.waiver ? `${esc(r.waiver.name)} <span class="muted">${fmt(r.waiver.ppg)}/wk</span>` : '—') },
      ], R.positions)}`;
  }

  function offersHtml() {
    const O = D.tradeOffers;
    if (!O || !O.league.offers) return '';
    const Lg = O.league;
    const pctCell = (v, n) => (v == null ? '—' : `${pct(v)} <span class="muted">(${n})</span>`);
    return `<h3>Trade offers</h3>
      <p class="explain">Every trade offer sent, and how it ended. Across the league, ${Lg.offers} offers: ${pct(Lg.acceptedPct)} accepted, ${pct(Lg.cancelledPct)} cancelled by the sender, ${pct(Lg.deniedPct)} denied. <b>Denied</b> includes offers that expired without an answer${Lg.expired ? ` (${Lg.expired} so far)` : ''}. <b>Accepted</b> counts offers the other manager said yes to${Lg.vetoed ? `, including ${Lg.vetoed} the league then vetoed` : ''}. Offers still waiting for an answer aren't counted in the percentages.${O.unknownSender ? ` ESPN didn't say who sent ${O.unknownSender} of them (it hides some details of offers between other teams), so those only count in the league totals and in <b>Turned down</b>.` : ''}</p>
      ${table([
        teamCol(),
        { label: 'Sent', v: (r) => r.offers },
        { label: 'Accepted', v: (r) => r.acceptedPct ?? -1, h: (r) => pctCell(r.acceptedPct, r.accepted) },
        { label: 'Cancelled', v: (r) => r.cancelledPct ?? -1, h: (r) => pctCell(r.cancelledPct, r.cancelled) },
        { label: 'Denied', title: 'Turned down or expired', v: (r) => r.deniedPct ?? -1, h: (r) => pctCell(r.deniedPct, r.denied) },
        { label: 'Expired', title: 'Offers that ran out of time; counted as denied', v: (r) => r.expired },
        { label: 'Pending', v: (r) => r.pending },
        { label: 'Received', title: 'Offers this team received and answered (or let expire)', v: (r) => r.received },
        { label: 'Said yes', v: (r) => r.acceptedByThem },
        { label: 'Turned down', v: (r) => r.deniedByThem },
        { label: 'Let expire', v: (r) => r.letExpire },
      ], O.rows, { sort: 1 })}`;
  }

  // ---------- table helper ----------
  // cols: [{ label, v: row => sortable value, h?: row => html, cls?, title? }]
  function table(cols, rows, opts = {}) {
    const id = `t${Math.random().toString(36).slice(2, 8)}`;
    const state = { col: opts.sort ?? null, dir: opts.dir || 'desc' };
    // On phones each row becomes a card: the team (or first) column is the card's title
    // and every other column is a "label: value" line. A dropdown replaces header sorting.
    const titleIdx = Math.max(0, cols.findIndex((c) => c.cls === 'team'));
    // Keep a leading name column (team, player) in view while the table scrolls sideways.
    const stickyFirst = cols[0]?.cls === 'team' || cols[0]?.cls === 'l';
    const html = () => {
      let r = [...rows];
      if (state.col != null) {
        const c = cols[state.col];
        r.sort((a, b) => {
          const x = c.v(a), y = c.v(b);
          const cmp = typeof x === 'string' ? x.localeCompare(y) : (x ?? -Infinity) - (y ?? -Infinity);
          return state.dir === 'asc' ? cmp : -cmp;
        });
      }
      const sortable = cols.map((c, i) => [c, i]).filter(([c]) => !c.nosort);
      const mSort = sortable.length > 1 ? `<div class="m-sort"><label>Sort by <select data-role="sort">${sortable.map(([c, i]) => `<option value="${i}" ${state.col === i ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select></label>
        <button type="button" class="ghost small" data-role="dir">${state.dir === 'asc' ? 'Low → high' : 'High → low'}</button></div>` : '';
      return `${mSort}<table class="cards${stickyFirst ? ' sticky-col' : ''}"><thead><tr>${cols.map((c, i) => `<th data-i="${i}" class="${c.cls || ''} ${c.nosort ? 'nosort' : ''}" ${state.col === i ? `data-dir="${state.dir}"` : ''} ${c.title ? `title="${esc(c.title)}"` : ''}>${esc(c.label)}</th>`).join('')}</tr></thead>
        <tbody>${r.map((row) => `<tr>${cols.map((c, i) => `<td class="${c.cls || ''}${i === titleIdx ? ' card-title' : ''}" data-label="${esc(c.label)}" ${c.style ? `style="${c.style(row)}"` : ''}>${c.h ? c.h(row) : esc(c.v(row))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    };
    queueMicrotask(() => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-role="dir"]')) { state.dir = state.dir === 'desc' ? 'asc' : 'desc'; if (state.col == null) state.col = cols.findIndex((c) => !c.nosort); el.innerHTML = html(); return; }
        const th = e.target.closest('th');
        if (!th || th.classList.contains('nosort')) return;
        const i = Number(th.dataset.i);
        if (state.col === i) state.dir = state.dir === 'desc' ? 'asc' : 'desc';
        else { state.col = i; state.dir = cols[i].asc ? 'asc' : 'desc'; }
        el.innerHTML = html();
      });
      el.addEventListener('change', (e) => {
        if (!e.target.matches('[data-role="sort"]')) return;
        const i = Number(e.target.value);
        state.col = i; state.dir = cols[i].asc ? 'asc' : 'desc';
        el.innerHTML = html();
      });
    });
    return `<div class="tbl-wrap" id="${id}">${html()}</div>`;
  }
  const teamCol = (key = 'teamId') => ({
    label: 'Team', cls: 'team', asc: true, v: (r) => teamOf[r[key]]?.name || '',
    h: (r) => `${esc(teamOf[r[key]]?.name)}<small>${esc(teamOf[r[key]]?.owner)}</small>`,
  });
  // background tint: rank 1 = green, last = red
  const heat = (rank, n) => {
    if (!rank || n < 2) return '';
    const x = (rank - 1) / (n - 1); // 0 best .. 1 worst
    const a = Math.abs(x - 0.5) * 0.5;
    return `background: rgba(var(${x < 0.5 ? '--heat-good' : '--heat-bad'}), ${a.toFixed(2)})`;
  };
  const GRADE_LABELS = { overall: 'Overall', strength: 'Team strength', lineup: 'Lineup setting', waivers: 'Waivers', draft: 'Draft', trades: 'Trades' };
  const gradeScore = (g) => `<span class="badge grade-${g.grade === 'A+' ? 'Aplus' : esc(g.grade)}">${g.score} ${esc(g.grade)}</span>`;
  const gradeBadge = (g) => `<span class="badge grade-${g === 'A+' ? 'Aplus' : esc(g)}">${esc(g)}</span>`;
  const card = (k, v, d) => `<div class="card"><div class="k">${esc(k)}</div><div class="v">${v}</div>${d ? `<div class="d">${d}</div>` : ''}</div>`;
  const tname = (id) => esc(teamOf[id]?.name || '—');

  // ---------- render ----------
  const TABS = [
    ['managers', 'Manager stats'], ['playoffs', 'Playoffs'], ['true', 'True ranks'], ['schedule', 'Schedule'], ['positions', 'Positional ranks'],
    ['trades', 'Trades'], ['waivers', 'Waivers'], ['draft', 'Drafted team'], ['bench', 'Starters vs bench'], ['team', 'Team analysis'],
  ];

  function render() {
    $('#results').hidden = false;
    const L = D.league;
    $('#leagueHead').innerHTML = `<h2>${esc(L.name)} <span class="muted">· ${esc(L.year)}</span></h2>
      <span class="muted">${L.size} teams · ${L.weeksAnalyzed} of ${L.regularSeasonWeeks} regular-season weeks played · Lineup: ${esc(L.lineupSlots.join(', '))}</span>
      ${L.warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('')}`;
    if (!TABS.some(([k]) => k === tab)) tab = 'managers';
    $('#tabs').innerHTML = TABS.map(([k, label]) => `<button role="tab" data-tab="${k}" aria-selected="${k === tab}">${label}</button>`).join('');
    $('#tabs').onclick = (e) => {
      const b = e.target.closest('button'); if (!b) return;
      tab = b.dataset.tab; store.set('tab', tab); render();
    };
    if (!L.weeksAnalyzed) {
      $('#panel').innerHTML = '<p class="explain">No regular-season games have been completed yet, so there is nothing to analyze. Try last season.</p>';
      return;
    }
    $('#panel').innerHTML = VIEWS[tab]();
    if (tab === 'team') wireTeamSelect();
    if (tab === 'trades') wireTrades();
    if (tab === 'playoffs') wirePlayoffs();
  }

  const VIEWS = {
    playoffs() { return playoffsHtml(); },
    managers() {
      const rows = D.managerStats;
      const by = (f) => [...rows].sort((a, b) => f(b) - f(a))[0];
      const topPF = by((r) => r.pf), hi = by((r) => r.high?.pts ?? 0), eff = by((r) => r.efficiency ?? 0), active = by((r) => r.acquisitions ?? 0);
      const lucky = [...D.trueRanks].sort((a, b) => b.luck - a.luck)[0];
      const G = D.grades;
      const gcell = (k, label, title) => ({ label, title, v: (r) => r[k].score ?? -1, h: (r) => (r[k].score == null ? '<span class="muted">—</span>' : gradeScore(r[k])) });
      const W = D.waivers;
      const topW = W[0];
      const missed = by((r) => r.ptsMissed ?? 0);
      return `<p class="explain">Season numbers for every manager, from regular-season games only.</p>
      <h3>Manager grades</h3>
      <p class="explain">Each category is graded on a curve against your league: 50 is league average, and a manager about one standard deviation better than average scores around 70. The overall grade weights ${Object.entries(G.weights).map(([k, w]) => `${GRADE_LABELS[k].toLowerCase()} ${Math.round(w * 100)}%`).join(', ')}. Managers without trades aren't graded on trades.</p>
      ${table([
        { label: 'Rank', asc: true, v: (r) => r.rank },
        teamCol(),
        gcell('overall', 'Overall'),
        gcell('strength', GRADE_LABELS.strength, 'True record win %: how well the team scored week to week'),
        gcell('lineup', GRADE_LABELS.lineup, 'Lineup %: share of max possible points they actually started'),
        gcell('waivers', GRADE_LABELS.waivers, 'Waiver net: started points from pickups minus points dropped players started for other teams'),
        gcell('draft', GRADE_LABELS.draft, 'Points the drafted roster would have scored with best lineups'),
        gcell('trades', GRADE_LABELS.trades, 'Net started points from trades so far'),
      ], G.rows, { sort: 0, dir: 'asc' })}
      <h3>Season stats</h3>
      <div class="cards">
        ${card('Most points', fmt(topPF.pf), tname(topPF.teamId))}
        ${card('Highest single week', fmt(hi.high?.pts), `${tname(hi.teamId)}, week ${hi.high?.period}`)}
        ${card('Best lineup setter', `${fmt(eff.efficiency)}%`, `${tname(eff.teamId)} of max possible points`)}
        ${card('Luckiest', `${signed(lucky.luck)} wins`, tname(lucky.teamId))}
        ${active.acquisitions != null ? card('Most active', `${active.acquisitions} adds`, tname(active.teamId)) : ''}
        ${card('Most points missed', fmt(missed.ptsMissed), `${tname(missed.teamId)} left on the bench`)}
        ${card('Best waiver work', signed(topW.net), `${tname(topW.teamId)}${topW.bestAdd ? `, led by ${esc(topW.bestAdd.name)}` : ''}`)}
      </div>
      ${table([
        teamCol(),
        { label: 'Record', v: (r) => r.wins + r.ties / 2, h: (r) => rec(r.wins, r.losses, r.ties) },
        { label: 'PF', v: (r) => r.pf, h: (r) => fmt(r.pf) },
        { label: 'PA', v: (r) => r.pa, h: (r) => fmt(r.pa) },
        { label: 'Avg', v: (r) => r.avg, h: (r) => fmt(r.avg) },
        { label: 'High', v: (r) => r.high?.pts, h: (r) => fmt(r.high?.pts) },
        { label: 'Low', v: (r) => r.low?.pts, h: (r) => fmt(r.low?.pts) },
        { label: 'Std dev', title: 'Lower = more consistent', asc: true, v: (r) => r.stdev, h: (r) => fmt(r.stdev) },
        { label: 'Max PF', title: 'Points with the best possible lineup every week', v: (r) => r.maxPF, h: (r) => fmt(r.maxPF) },
        { label: 'Lineup %', v: (r) => r.efficiency, h: (r) => (r.efficiency == null ? '—' : `${fmt(r.efficiency)}%`) },
        { label: 'Pts missed', title: 'Max PF minus the points they actually started', v: (r) => r.ptsMissed, h: (r) => fmt(r.ptsMissed) },
        { label: 'Waiver net', title: 'Started points from pickups minus points dropped players started elsewhere', v: (r) => r.waiverNet, h: (r) => signed(r.waiverNet) },
        { label: 'Close (≤10)', v: (r) => r.closeW - r.closeL, h: (r) => rec(r.closeW, r.closeL) },
        { label: 'Blowouts (30+)', v: (r) => r.blowoutW - r.blowoutL, h: (r) => rec(r.blowoutW, r.blowoutL) },
        { label: 'Win streak', v: (r) => r.longestWin },
        { label: 'Loss streak', v: (r) => r.longestLoss },
        { label: 'Top score wks', v: (r) => r.topWeeks },
        { label: 'Low score wks', v: (r) => r.lowWeeks },
        { label: 'Adds', v: (r) => r.acquisitions ?? -1, h: (r) => r.acquisitions ?? '—' },
        { label: 'Trades', v: (r) => r.trades ?? -1, h: (r) => r.trades ?? '—' },
        { label: 'Finish', asc: true, v: (r) => r.finalRank || 99, h: (r) => r.finalRank || '—' },
      ], rows, { sort: 1 })}
      <p class="explain">Pickups, drops and waiver claims are on the <b>Waivers</b> tab.</p>`;
    },

    waivers() {
      const W = D.waivers;
      const adds = W.flatMap((w) => w.addList.map((a) => ({ ...a, teamId: w.teamId })));
      const drops = W.flatMap((w) => w.dropList.map((d) => ({ ...d, teamId: w.teamId })));
      const player = (r) => `${esc(r.name)} <span class="muted">${esc(r.pos)}</span>`;
      const avgCell = (avg, games) => (avg == null ? '—' : `${fmt(avg)} <span class="muted">(${games})</span>`);
      return `<h3>By team</h3>
      <p class="explain"><b>Pickup pts</b> are points scored in your starting lineup by players you added, while you had them. <b>Drops started elsewhere</b> are points your dropped players later scored in other teams' starting lineups. <b>Waiver net</b> is the difference. <b>Dropped pts after</b> is everything your dropped players scored afterward, rostered or not. <b>Claims</b> are waiver claims only (instant free-agent pickups don't count); a lost claim either went to a team with higher priority or a bigger bid, or failed for another reason like a full roster.</p>
      ${table([
        teamCol(),
        { label: 'Claims', title: 'Waiver claims submitted (won + lost)', v: (r) => r.claims },
        { label: 'Won', v: (r) => r.claimsWon },
        { label: 'Lost', v: (r) => r.claimsLost },
        { label: 'Success %', v: (r) => r.claimPct ?? -1, h: (r) => (r.claimPct == null ? '—' : pct(r.claimPct)) },
        { label: 'Lost to rival', title: 'Claims that failed because another team got the player', v: (r) => r.lostToRival },
        { label: 'Most lost to', cls: 'l', v: (r) => r.mostLostTo?.[1] ?? -1, h: (r) => (r.mostLostTo ? `${tname(r.mostLostTo[0])} (${r.mostLostTo[1]})` : '—') },
        { label: 'Adds', title: 'All adds, including free agents', v: (r) => r.adds },
        { label: 'Drops', v: (r) => r.drops },
        { label: 'Pickup pts', v: (r) => r.pickupPts, h: (r) => fmt(r.pickupPts) },
        { label: 'Drops started elsewhere', v: (r) => r.droppedStartedElsewhere, h: (r) => fmt(r.droppedStartedElsewhere) },
        { label: 'Waiver net', v: (r) => r.net, h: (r) => signed(r.net) },
        { label: 'Dropped pts after', v: (r) => r.droppedPtsAfter, h: (r) => fmt(r.droppedPtsAfter) },
        { label: 'Best pickup', cls: 'l', v: (r) => r.bestAdd?.startedPts ?? -1, h: (r) => (r.bestAdd ? `${esc(r.bestAdd.name)} <span class="muted">${esc(r.bestAdd.pos)}</span> ${fmt(r.bestAdd.startedPts)}` : '—') },
        { label: 'Most regretted drop', cls: 'l', v: (r) => r.worstDrop?.ptsAfter ?? -1, h: (r) => (r.worstDrop ? `${esc(r.worstDrop.name)} <span class="muted">${esc(r.worstDrop.pos)}</span> ${fmt(r.worstDrop.ptsAfter)} after` : '—') },
        ...(W.some((r) => r.faabSpent != null) ? [{ label: 'FAAB spent', v: (r) => r.faabSpent ?? -1, h: (r) => (r.faabSpent == null ? '—' : `$${r.faabSpent}`) }] : []),
      ], W, { sort: 4 })}
      ${(() => {
        const lostRows = W.flatMap((w) => w.lostClaims.map((c) => ({ ...c, teamId: w.teamId })));
        if (!lostRows.length) return '';
        const hasBids = lostRows.some((c) => c.bid != null);
        return `<details class="more"><summary>Show every failed waiver claim (${lostRows.length})</summary>${table([
          { label: 'Week', asc: true, v: (r) => r.week },
          teamCol(),
          { label: 'Player', cls: 'l', v: (r) => r.name, h: (r) => `${esc(r.name)} <span class="muted">${esc(r.pos)}</span>` },
          { label: 'Why it failed', cls: 'l', v: (r) => r.reason },
          { label: 'Went to', cls: 'l', v: (r) => teamOf[r.wonBy]?.name || '', h: (r) => (r.wonBy != null ? tname(r.wonBy) : '—') },
          ...(hasBids ? [{ label: 'Your bid', v: (r) => r.bid ?? -1, h: (r) => (r.bid == null ? '—' : `$${r.bid}`) }, { label: 'Winning bid', v: (r) => r.winningBid ?? -1, h: (r) => (r.winningBid == null ? '—' : `$${r.winningBid}`) }] : []),
        ], lostRows, { sort: 0, dir: 'asc' })}</details>`;
      })()}
      <h3>Every pickup</h3>
      <p class="explain">What each added player did while on the team that picked him up. <b>Avg/wk</b> counts games he played while on that team, byes skipped (games in brackets). <b>Started pts</b> only counts weeks he was in the starting lineup.</p>
      ${adds.length ? table([
        { label: 'Week', asc: true, v: (r) => r.week },
        teamCol(),
        { label: 'Player', cls: 'l', v: (r) => r.name, h: player },
        { label: 'How', cls: 'l', v: (r) => r.how, h: (r) => `${esc(r.how)}${r.bid != null ? ` <span class="muted">$${r.bid}</span>` : ''}` },
        { label: 'Dropped', cls: 'l', v: (r) => r.swappedFor?.name || '', h: (r) => (r.swappedFor ? player(r.swappedFor) : '—') },
        { label: 'Wks on team', v: (r) => r.weeksOnTeam },
        { label: 'Starts', v: (r) => r.starts },
        { label: 'Started pts', v: (r) => r.startedPts, h: (r) => fmt(r.startedPts) },
        { label: 'Avg/wk', v: (r) => r.avg ?? -1, h: (r) => avgCell(r.avg, r.games) },
        { label: 'Total pts', v: (r) => r.totalPts, h: (r) => fmt(r.totalPts) },
        { label: 'Status', cls: 'l', v: (r) => r.droppedWeek ?? 99, h: (r) => (r.droppedWeek != null ? `Dropped wk ${r.droppedWeek}` : 'Still on team') },
      ], adds, { sort: 7 }) : '<p class="muted">No pickups yet.</p>'}
      <h3>Every drop</h3>
      <p class="explain">How each dropped player did before and after. <b>Avg before</b> is his average this season up to the drop; <b>Avg after</b> is from the week after the drop on (byes skipped, games in brackets). <b>Started elsewhere</b> is what he scored in other teams' starting lineups after the drop.</p>
      ${drops.length ? table([
        { label: 'Week', asc: true, v: (r) => r.week },
        teamCol(),
        { label: 'Player', cls: 'l', v: (r) => r.name, h: player },
        { label: 'Added', cls: 'l', v: (r) => r.swappedFor?.name || '', h: (r) => (r.swappedFor ? player(r.swappedFor) : '—') },
        { label: 'Avg before', v: (r) => r.avgBefore ?? -1, h: (r) => avgCell(r.avgBefore, r.gamesBefore) },
        { label: 'Avg after', v: (r) => r.avgAfter ?? -1, h: (r) => avgCell(r.avgAfter, r.gamesAfter) },
        { label: 'Pts after', v: (r) => r.ptsAfter, h: (r) => fmt(r.ptsAfter) },
        { label: 'Started elsewhere', v: (r) => r.startedElsewhere, h: (r) => fmt(r.startedElsewhere) },
        { label: 'Picked up by', cls: 'l', v: (r) => teamOf[r.pickedUpBy]?.name || '', h: (r) => (r.pickedUpBy != null ? `${tname(r.pickedUpBy)} <span class="muted">wk ${r.pickedUpWeek}</span>` : r.readdedWeek != null ? `Re-added wk ${r.readdedWeek}` : 'Nobody') },
      ], drops, { sort: 6 }) : '<p class="muted">No drops yet.</p>'}`;
    },

    true() {
      const n = D.trueRanks.length;
      return `<p class="explain"><b>True rank</b> is based on each team's <b>true record</b>: every week, your score is compared with every other team's score, so a week where you outscored 7 of 9 teams counts as 7-2. It measures how good a team was without the luck of who they happened to face. <b>Luck</b> is actual wins minus the wins their scores deserved. <b>Power</b> blends true-record strength with the last three weeks of form.</p>
      ${table([
        { label: 'True', asc: true, v: (r) => r.trueRank, style: (r) => heat(r.trueRank, n) },
        teamCol(),
        { label: 'Record', v: (r) => r.wins + r.ties / 2, h: (r) => rec(r.wins, r.losses, r.ties) },
        { label: 'Actual rank', asc: true, v: (r) => r.actualRank },
        { label: 'Diff', title: 'Positive = their record is worse than they deserve', v: (r) => r.rankDiff, h: (r) => signed(r.rankDiff, 0) },
        { label: 'True record', v: (r) => r.allPlayPct, h: (r) => rec(r.allPlayW, r.allPlayL, r.allPlayT) },
        { label: 'True win %', v: (r) => r.allPlayPct, h: (r) => pct(r.allPlayPct) },
        { label: 'Expected W', v: (r) => r.expectedWins, h: (r) => fmt(r.expectedWins) },
        { label: 'Luck', v: (r) => r.luck, h: (r) => signed(r.luck) },
        { label: 'vs median', title: 'Record if every week you played the league median score', v: (r) => r.medianW - r.medianL, h: (r) => rec(r.medianW, r.medianL) },
        { label: 'Power', asc: true, title: 'Power rank', v: (r) => r.powerRank },
        { label: 'PF', v: (r) => r.pf, h: (r) => fmt(r.pf) },
      ], D.trueRanks, { sort: 0, dir: 'asc' })}`;
    },

    schedule() {
      const S = D.schedule;
      const n = S.order.length;
      const hard = S.rows[0], easy = S.rows[S.rows.length - 1];
      const luckiest = [...S.rows].sort((a, b) => b.scheduleLuck - a.scheduleLuck)[0];
      const matrix = `<table class="sticky-col"><thead><tr><th class="l nosort">Team ↓ / Schedule →</th>${S.order.map((j) => `<th class="nosort" title="${tname(j)}">${esc(teamOf[j].abbrev)}</th>`).join('')}</tr></thead><tbody>
        ${S.order.map((i) => {
          const wins = S.order.map((j) => S.matrix[i][j].w + S.matrix[i][j].t / 2);
          const max = Math.max(...wins), min = Math.min(...wins);
          return `<tr><td class="team">${tname(i)}</td>${S.order.map((j, k) => {
            const c = S.matrix[i][j]; const x = max === min ? 0.5 : (max - wins[k]) / (max - min);
            const own = i === j ? 'font-weight:700; box-shadow: inset 0 0 0 2px var(--accent);' : '';
            return `<td style="${heat(1 + x * (n - 1), n)};${own}">${rec(c.w, c.l, c.t)}</td>`;
          }).join('')}</tr>`;
        }).join('')}</tbody></table>`;
      return `<p class="explain">Schedule difficulty is measured by giving every other team your schedule. A low number means even good teams would have struggled against it.</p>
      <div class="cards">
        ${card('Hardest schedule', tname(hard.teamId), `Other teams average ${fmt(hard.avgWinsOnSchedule)} wins on it`)}
        ${card('Easiest schedule', tname(easy.teamId), `Other teams average ${fmt(easy.avgWinsOnSchedule)} wins on it`)}
        ${card('Biggest schedule boost', tname(luckiest.teamId), `${signed(luckiest.scheduleLuck)} wins vs their average across all schedules`)}
      </div>
      ${table([
        { label: 'Hardest', asc: true, v: (r) => r.hardestRank, style: (r) => heat(n + 1 - r.hardestRank, n) },
        teamCol(),
        { label: 'Avg wins on it', title: 'Average wins other teams would get with this schedule', asc: true, v: (r) => r.avgWinsOnSchedule, h: (r) => fmt(r.avgWinsOnSchedule, 2) },
        { label: 'Opp PPG faced', v: (r) => r.oppPPG, h: (r) => fmt(r.oppPPG) },
        { label: 'Opp season avg', title: "Opponents' season scoring average", v: (r) => r.oppSeasonAvg, h: (r) => fmt(r.oppSeasonAvg) },
        { label: 'Actual W', v: (r) => r.actualWins, h: (r) => fmt(r.actualWins, 1) },
        { label: 'Avg W any schedule', v: (r) => r.avgWinsAcrossSchedules, h: (r) => fmt(r.avgWinsAcrossSchedules, 2) },
        { label: 'Schedule luck', v: (r) => r.scheduleLuck, h: (r) => signed(r.scheduleLuck, 2) },
        { label: 'Best schedule', cls: 'l', v: (r) => teamOf[r.bestSchedule]?.name, h: (r) => tname(r.bestSchedule) },
        { label: 'Worst schedule', cls: 'l', v: (r) => teamOf[r.worstSchedule]?.name, h: (r) => tname(r.worstSchedule) },
      ], S.rows, { sort: 0, dir: 'asc' })}
      <h3>Every team on every schedule</h3>
      <p class="explain">Each row is a team; each column is whose schedule they play. The outlined cell is their real record. Greener cells are that team's best schedules.</p>
      <div class="tbl-wrap">${matrix}</div>`;
    },

    positions() {
      const P = D.positional; const n = P.rows.length;
      const cols = [teamCol()];
      for (const pos of P.positions) {
        cols.push({ label: pos, title: `${pos} points from starters (rank)`, v: (r) => r.byPos[pos]?.pts, style: (r) => heat(r.byPos[pos]?.rank, n),
          h: (r) => `${fmt(r.byPos[pos]?.pts)} <span class="muted">#${r.byPos[pos]?.rank}</span>` });
      }
      cols.push({ label: 'Avg rank', asc: true, v: (r) => r.avgRank, h: (r) => fmt(r.avgRank) });
      cols.push({ label: 'Total', v: (r) => r.total, h: (r) => fmt(r.total) });
      const ppg = [teamCol()].concat(P.positions.map((pos) => ({ label: pos, v: (r) => r.byPos[pos]?.ppg, h: (r) => signed(r2(r.byPos[pos]?.ppg - P.leagueAvg[pos])) })));
      return `<p class="explain">Points each team got from the players they actually started, grouped by the player's position (a RB in your FLEX counts as RB). Green is a top group, red is a weak one.</p>
      ${table(cols, P.rows, { sort: cols.length - 1 })}
      <h3>Per week vs league average</h3>
      <p class="explain">League average per week: ${P.positions.map((p) => `${esc(p)} ${fmt(P.leagueAvg[p])}`).join(' · ')}</p>
      ${table(ppg, P.rows)}`;
    },

    trades() {
      const views = [['history', 'Past trades'], ['build', 'Build a trade'], ['ideas', 'Trade ideas']];
      if (!D.tradeMarket) tradeView = 'history';
      const nav = D.tradeMarket ? `<div class="seg" role="tablist">${views.map(([k, label]) => `<button type="button" data-tv="${k}" aria-selected="${k === tradeView}">${label}</button>`).join('')}</div>` : '';
      const body = tradeView === 'build' ? builderHtml() : tradeView === 'ideas' ? ideasShellHtml() : pastTradesHtml();
      return `${nav}<div id="tradeBody">${body}</div>`;
    },

    draft() {
      const X = D.drafted;
      if (!X) return '<p class="explain">This league has no draft results (auto-draft data or offline drafts may not be recorded).</p>';
      const pickCols = [
        { label: 'Pick', asc: true, v: (r) => r.overall, h: (r) => `${r.round}.${String(r.pickInRound).padStart(2, '0')}` },
        { label: 'Player', cls: 'l', v: (r) => r.name, h: (r) => `${esc(r.name)} <span class="muted">${esc(r.pos)}</span>` },
        { label: 'Team', cls: 'l', v: (r) => teamOf[r.teamId]?.name, h: (r) => tname(r.teamId) },
        { label: 'Drafted as', asc: true, v: (r) => r.posDraftRank, h: (r) => `${esc(r.pos)}${r.posDraftRank}` },
        { label: 'Finished', asc: true, v: (r) => r.posFinish, h: (r) => `${esc(r.pos)}${r.posFinish}` },
        { label: 'Season pts', v: (r) => r.seasonPts, h: (r) => fmt(r.seasonPts) },
        { label: 'Value', v: (r) => r.value, h: (r) => signed(r.value, 0) },
      ];
      return `<p class="explain">What if nobody made a single waiver move or trade? Each team keeps only the players it drafted, starts the best possible lineup from them every week, and plays its real schedule against opponents who also only have their drafted players. Compare <b>Drafted PF</b> to <b>Actual max PF</b> (best lineups from the real rosters) to see how much in-season moves helped.</p>
      ${X.partial ? '<p class="warn">Player game logs were not available, so weeks when a drafted player was off every roster count as 0.</p>' : ''}
      ${table([
        { label: 'Draft rank', asc: true, v: (r) => r.draftRank },
        teamCol(),
        { label: 'Drafted record', v: (r) => r.wins + r.ties / 2, h: (r) => rec(r.wins, r.losses, r.ties) },
        { label: 'Actual record', v: (r) => r.actualWins + r.actualTies / 2, h: (r) => rec(r.actualWins, r.actualLosses, r.actualTies) },
        { label: 'Win diff', title: 'Actual wins minus drafted-team wins', v: (r) => r.winDiff, h: (r) => signed(r.winDiff, 0) },
        { label: 'Drafted PF', v: (r) => r.pf, h: (r) => fmt(r.pf) },
        { label: 'Drafted PPG', v: (r) => r.ppg, h: (r) => fmt(r.ppg) },
        { label: 'Actual max PF', v: (r) => r.actualMaxPF, h: (r) => fmt(r.actualMaxPF) },
        { label: 'Gained in season', title: 'Actual max PF minus drafted PF', v: (r) => r.inSeasonGain, h: (r) => signed(r.inSeasonGain) },
        { label: 'Actual PF', v: (r) => r.actualPF, h: (r) => fmt(r.actualPF) },
        { label: 'vs real opp scores', title: 'Drafted team (best lineup) vs the score each opponent actually put up', v: (r) => r.vsActualW, h: (r) => rec(r.vsActualW, r.vsActualL) },
      ], X.rows, { sort: 0, dir: 'asc' })}
      <div class="grid2">
        <div><h3>Biggest steals (round 3+)</h3>${table(pickCols, X.steals, { sort: 6 })}</div>
        <div><h3>Biggest busts (rounds 1–6)</h3>${table(pickCols, X.busts, { sort: 6, dir: 'asc' })}</div>
      </div>
      <h3>Full draft board</h3>
      <p class="explain"><b>Value</b> compares where a player was drafted among his position with where he finished in regular-season points (RB12 drafted, RB4 finish = +8).</p>
      ${table(pickCols, X.picks, { sort: 0, dir: 'asc' })}`;
    },

    bench() {
      const rows = D.starterBench;
      const worst = [...rows].sort((a, b) => b.leftOnBench - a.leftOnBench)[0];
      const bigBench = [...rows].filter((r) => r.bestBenchGame).sort((a, b) => b.bestBenchGame.points - a.bestBenchGame.points)[0];
      const costly = [...rows].sort((a, b) => b.costlyLosses - a.costlyLosses)[0];
      return `<p class="explain">How well each manager set their lineup. <b>Max</b> is the best lineup they could have started from their roster each week; <b>Left on bench</b> is the gap. A <b>lineup loss</b> is a game they lost that their best lineup would have won.</p>
      <div class="cards">
        ${card('Most points left on bench', fmt(worst.leftOnBench), tname(worst.teamId))}
        ${bigBench ? card('Biggest bench game', `${fmt(bigBench.bestBenchGame.points)} pts`, `${esc(bigBench.bestBenchGame.name)} on ${tname(bigBench.teamId)}'s bench, week ${bigBench.bestBenchGame.sp}`) : ''}
        ${card('Most lineup losses', String(costly.costlyLosses), tname(costly.teamId))}
      </div>
      ${table([
        teamCol(),
        { label: 'Lineup %', v: (r) => r.efficiency, h: (r) => (r.efficiency == null ? '—' : `${fmt(r.efficiency)}%`) },
        { label: 'Starter pts', v: (r) => r.starterPts, h: (r) => fmt(r.starterPts) },
        { label: 'Starter PPG', v: (r) => r.starterPPG, h: (r) => fmt(r.starterPPG) },
        { label: 'Bench pts', v: (r) => r.benchPts, h: (r) => fmt(r.benchPts) },
        { label: 'Bench PPG', v: (r) => r.benchPPG, h: (r) => fmt(r.benchPPG) },
        { label: 'Max', v: (r) => r.optimalPts, h: (r) => fmt(r.optimalPts) },
        { label: 'Left on bench', v: (r) => r.leftOnBench, h: (r) => fmt(r.leftOnBench) },
        { label: 'Lineup losses', v: (r) => r.costlyLosses },
        { label: 'Worst week', v: (r) => r.worstWeek?.left, h: (r) => (r.worstWeek ? `Wk ${r.worstWeek.period}: ${fmt(r.worstWeek.left)}` : '—') },
        { label: 'Best bench game', cls: 'l', v: (r) => r.bestBenchGame?.points, h: (r) => (r.bestBenchGame ? `${esc(r.bestBenchGame.name)} ${fmt(r.bestBenchGame.points)} (wk ${r.bestBenchGame.sp})` : '—') },
      ], rows, { sort: 1 })}`;
    },

    team() {
      const opts = D.teams.map((t) => `<option value="${t.id}" ${t.id === selectedTeam ? 'selected' : ''}>${esc(t.name)} (${esc(t.owner)})</option>`).join('');
      return `<div class="select-row"><label for="teamSel"><b>Team</b></label><select id="teamSel">${opts}</select></div><div id="teamBody">${teamBody(selectedTeam)}</div>`;
    },
  };

  function wireTeamSelect() {
    $('#teamSel').addEventListener('change', (e) => { selectedTeam = Number(e.target.value); $('#teamBody').innerHTML = teamBody(selectedTeam); });
  }

  function teamBody(id) {
    const A = D.teamAnalysis.find((x) => x.teamId === id);
    const ms = D.managerStats.find((x) => x.teamId === id);
    const tr = D.trueRanks.find((x) => x.teamId === id);
    const pos = D.positional.rows.find((x) => x.teamId === id);
    const n = D.teams.length;
    const pick = (p) => (p ? `${esc(p.name)} <span class="muted">${esc(p.pos)}</span>` : '—');
    const split = Object.entries(A.sourceSplit);
    const splitTotal = split.reduce((s, [, v]) => s + v, 0) || 1;
    return `<div class="cards">
        ${card('Record', rec(ms.wins, ms.losses, ms.ties), `${fmt(ms.pf)} PF · ${fmt(ms.avg)} per week`)}
        ${card('True rank', `#${tr.trueRank} of ${n}`, `Actual #${tr.actualRank} · Power #${tr.powerRank}`)}
        ${card('Luck', `${signed(tr.luck)} wins`, `True record ${rec(tr.allPlayW, tr.allPlayL, tr.allPlayT)}`)}
        ${card('MVP', pick(A.mvp), A.mvp ? `${fmt(A.mvp.startedPts)} started pts · via ${esc(A.mvp.source)}` : '')}
        ${card('Best draft pick', pick(A.bestPick), A.bestPick ? `Round ${A.bestPick.round} · ${esc(A.bestPick.pos)}${A.bestPick.posFinish} finish` : '')}
        ${card('Worst early pick', pick(A.worstPick), A.worstPick ? `Round ${A.worstPick.round} · drafted ${esc(A.worstPick.pos)}${A.worstPick.posDraftRank}, finished ${esc(A.worstPick.pos)}${A.worstPick.posFinish}` : '')}
        ${card('Best pickup', pick(A.bestPickup), A.bestPickup ? `${fmt(A.bestPickup.startedPts)} started pts` : 'No waiver adds started')}
        ${card('Consistency', `#${A.consistencyRank} of ${n}`, `Std dev ${fmt(ms.stdev)} (1 = steadiest)`)}
        ${(() => { const g = D.grades.rows.find((x) => x.teamId === id); return card('Manager grade', gradeScore(g.overall), ['strength', 'lineup', 'waivers', 'draft', 'trades'].filter((k) => g[k].score != null).map((k) => `${GRADE_LABELS[k]} ${esc(g[k].grade)}`).join(' · ')); })()}
        ${(() => { const w = D.waivers.find((x) => x.teamId === id); return card('Waiver net', signed(w.net), `${w.claims ? `Claims ${w.claimsWon} won, ${w.claimsLost} lost (${pct(w.claimPct)}). ` : ''}${fmt(w.pickupPts)} from ${w.adds} pickups, ${fmt(w.droppedStartedElsewhere)} lost to drops${w.worstDrop && w.worstDrop.ptsAfter > 0 ? `. Worst drop: ${esc(w.worstDrop.name)}` : ''}`); })()}
        ${card('Points missed', fmt(ms.ptsMissed), 'Left on the bench vs best lineups')}
      </div>
      <h3>Summary</h3><ul class="notes">${A.notes.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      <div class="grid2">
        <div><h3>Weekly scores</h3>${lineChart(A.weekly)}</div>
        <div><h3>Position ranks</h3>${table([
          { label: 'Position', cls: 'l', v: (r) => r[0] },
          { label: 'Rank', asc: true, v: (r) => r[1].rank, style: (r) => heat(r[1].rank, n), h: (r) => `#${r[1].rank}` },
          { label: 'Pts', v: (r) => r[1].pts, h: (r) => fmt(r[1].pts) },
          { label: 'PPG vs avg', v: (r) => r[1].ppg - D.positional.leagueAvg[r[0]], h: (r) => signed(r2(r[1].ppg - D.positional.leagueAvg[r[0]])) },
        ], Object.entries(pos.byPos), {})}</div>
      </div>
      <h3>Where the starting points came from</h3>
      <p class="explain">${split.map(([k, v]) => `${esc(k)}: ${fmt(v)} (${Math.round((100 * v) / splitTotal)}%)`).join(' · ')}</p>
      ${table([
        { label: 'Player', cls: 'l', v: (r) => r.name, h: (r) => `${esc(r.name)} <span class="muted">${esc(r.pos)}</span>` },
        { label: 'Started pts', v: (r) => r.startedPts, h: (r) => fmt(r.startedPts) },
        { label: 'Starts', v: (r) => r.starts },
        { label: 'Per start', v: (r) => r.startedPts / r.starts, h: (r) => fmt(r.startedPts / r.starts) },
        { label: 'Acquired via', cls: 'l', v: (r) => r.source },
      ], A.topContributors, { sort: 1 })}
      <h3>Game log</h3>
      ${table([
        { label: 'Week', asc: true, v: (r) => r.period },
        { label: 'Opponent', cls: 'l', v: (r) => teamOf[r.oppId]?.name || 'Bye', h: (r) => (r.oppId ? tname(r.oppId) : 'Bye') },
        { label: 'Result', v: (r) => r.result || '', h: (r) => `<span class="${r.result === 'W' ? 'pos' : r.result === 'L' ? 'neg' : ''}">${r.result || '—'}</span>` },
        { label: 'Score', v: (r) => r.pts, h: (r) => `${fmt(r.pts)} – ${fmt(r.oppPts)}` },
        { label: 'Margin', v: (r) => (r.oppPts == null ? null : r.pts - r.oppPts), h: (r) => (r.oppPts == null ? '—' : signed(r2(r.pts - r.oppPts))) },
        { label: 'League median', v: (r) => medianOf(r.period), h: (r) => fmt(medianOf(r.period)) },
      ], A.weekly, { sort: 0, dir: 'asc' })}`;
  }
  const scoreBadge = (score, g) => (score == null ? '<span class="badge grade-C">—</span>' : `<span class="badge grade-${g === 'A+' ? 'Aplus' : esc(g)}">${score} ${esc(g)}</span>`);
  function pastTradesHtml() {
    const T = D.trades;
    if (!T.trades.length) return `<p class="explain">No trades were made in this league this season.</p>${offersHtml()}`;
    const playerRow = (p, mode) => mode === 'day'
      ? `<li><span>${esc(p.name)} <span class="muted">${esc(p.pos)}</span></span><span><span class="muted" title="Counts ${Math.round((p.valueFactor ?? 1) * 100)}% of projected points">${esc(p.projRole || (p.projStarter ? 'Starter' : 'Bench'))}</span> · ${fmt(p.projPPG)}/wk · <span title="Projected rating: 0 = replacement level, 100 = top projected at the position">${p.projRating ?? '—'} <span class="muted">rating</span></span></span></li>`
      : `<li><span>${esc(p.name)} <span class="muted">${esc(p.pos)}</span></span><span>${fmt(p.startedPts)} started · ${p.actualPPG == null ? '—' : fmt(p.actualPPG)}/wk <span class="${p.actualPPG != null && p.actualPPG >= p.projPPG ? 'pos' : 'neg'}">(proj ${fmt(p.projPPG)})</span>${sinceTag(p)}</span></li>`;
    const sinceTag = (p) => (p.ratingSince ? ` · <span title="Since the trade: ${fmt(p.ratingSince.ppg)}/wk over ${p.ratingSince.games} games. vs #1 ${p.ratingSince.vsTop}${p.ratingSince.vsWaiver == null ? '' : `, vs waivers ${p.ratingSince.vsWaiver}`}${p.startShare != null ? `. Started ${Math.round(p.startShare * 100)}% of weeks here` : ''}">${p.ratingSince.vsWaiver ?? p.ratingSince.vsTop} <span class="muted">rating</span></span>` : '');
    const sideHtml = (s, tr) => {
      const d = s.tradeDay, f = s.soFar;
      const needPos = d.posChanges.filter((p) => d.needs.includes(p.pos) || p.beforeRank !== p.afterRank);
      return `<div class="trade-side">
        <h4>${tname(s.teamId)}</h4>
        <div class="phase">
          <div class="phase-head"><span>At the trade (week ${tr.week})</span>${scoreBadge(d.score, d.grade)}</div>
          <div class="mini">Gets</div><ul>${s.received.map((p) => playerRow(p, 'day')).join('') || '<li class="muted">Nothing</li>'}</ul>
          <div class="mini">Gives</div><ul>${s.sent.map((p) => playerRow(p, 'day')).join('') || '<li class="muted">Nothing</li>'}</ul>
          <dl class="facts">
            <dt>Team needs</dt><dd>${d.needs.length ? d.needs.map((x) => (d.filled.includes(x) ? `<span class="pos">${esc(x)} ✓</span>` : esc(x))).join(', ') : 'None'}</dd>
            ${needPos.length ? `<dt>Position rank</dt><dd>${needPos.map((p) => `${esc(p.pos)} #${p.beforeRank} → <span class="${p.afterRank < p.beforeRank ? 'pos' : p.afterRank > p.beforeRank ? 'neg' : ''}">#${p.afterRank}</span>`).join(' · ')}</dd>` : ''}
            <dt>Projected lineup</dt><dd>${fmt(d.lineupBefore)} → ${fmt(d.lineupAfter)}/wk (${signed(d.lineupGain)})</dd>
            <dt>Projected rating</dt><dd>${d.ratingIn} in vs ${d.ratingOut} out (${signed(d.ratingNet, 0)})</dd>
          </dl>
        </div>
        <div class="phase">
          <div class="phase-head"><span>${f.weeksPlayed ? `How it's played out (through week ${f.throughWeek})` : 'How it\'s played out'}</span>${scoreBadge(f.score, f.grade)}</div>
          ${f.weeksPlayed ? `<div class="mini">Incoming players</div><ul>${s.received.map((p) => playerRow(p, 'real')).join('') || '<li class="muted">Nothing</li>'}</ul>
          <div class="mini">Outgoing players</div><ul>${s.sent.map((p) => playerRow(p, 'real')).join('') || '<li class="muted">Nothing</li>'}</ul>
          <dl class="facts">
            <dt>Rating since trade</dt><dd>${f.ratingIn} in vs ${f.ratingOut} out (${signed(f.ratingNet, 0)})</dd>
            <dt>Started points</dt><dd>${fmt(f.receivedStarted)} in vs ${fmt(f.sentStarted)} out (${signed(f.net)})</dd>
            <dt>All points</dt><dd>${fmt(f.receivedTotal)} in vs ${fmt(f.sentTotal)} out</dd>
          </dl>` : '<p class="muted">No games played since the trade yet.</p>'}
        </div>
      </div>`;
    };
    const tradeHtml = T.trades.map((tr) => `<div class="trade">
      <div class="trade-head"><span><b>Week ${tr.week}</b>${tr.date ? ` · ${new Date(tr.date).toLocaleDateString()}` : ''}</span>
        <span>Projected winner: <b>${tr.projectedWinner ? tname(tr.projectedWinner) : 'Even'}</b> · Winning so far: <b>${tr.winnerSoFar ? tname(tr.winnerSoFar) : 'Even'}</b>${tr.verdict ? ` · <span class="${tr.verdict === 'Upset' ? 'neg' : 'pos'}">${tr.verdict}</span>` : ''}</span></div>
      <div class="trade-sides">${tr.sides.map((s) => sideHtml(s, tr)).join('')}</div></div>`).join('');
    const src = D.league.tradeDebug?.source;
    const srcNote = src === 'activity feed' ? `<p class="muted">Trades come straight from ESPN's Recent Activity feed (${D.league.tradeDebug.fromActivity} trades).</p>` : '';
    return `${srcNote}${src && src !== 'activity feed' && src !== 'accepted proposals' ? '<p class="warn">Some trades were pieced together from weekly roster changes because ESPN didn\'t send their details, so players can be missing or mixed up. Use <b>Connect ESPN</b> at the top so the site can read the exact trades.</p>' : ''}
    <p class="explain">Every trade gets two scores out of 100, where 50 is an even trade.</p>
    <ul class="explain notes">
      <li><b>At the trade</b> only uses what was known that week: projected points, squad needs and how much each player matters at his position.
        Half the score is <b>projected rating</b>. Each player's projected points per week (${projText()}) are placed between replacement level (0, about what's on waivers) and the top projected player at his position (100). That rating is weighted by his role: a starter counts 100%; a bench player counts by where he ranks among that team's backups at his position (top backup 35%, 2nd 15%, deeper 5%). Incoming players are judged on their new roster, outgoing ones on the roster they left.
        The other half is <b>squad needs</b>: how much the trade changes the team's best projected starting lineup, in points per week. <b>Team needs</b> are starting positions where the team ranked in the bottom third of the league before the trade.</li>
      <li><b>How it's played out</b> uses only what happened from the trade week through the latest week. Half the score is <b>rating since the trade</b>: each player's average per game since the trade (byes skipped), placed between the best player on waivers now (0) and the #1 at his position over the same weeks (100). Incoming players count by how often this team started them; outgoing players by the role they had here before the trade. The other half is <b>started points</b>: points the incoming players scored in this team's starting lineup minus what the outgoing players scored in their new team's lineup, per week.</li>
    </ul>
    <h3>Trade rankings by manager</h3>
    ${table([
      { label: 'Rank', asc: true, v: (r) => r.rank },
      teamCol(),
      { label: 'Trades', v: (r) => r.trades },
      { label: 'At trade (avg)', v: (r) => r.projScore ?? -1, h: (r) => (r.trades ? scoreBadge(r.projScore, r.projGrade) : '—') },
      { label: 'So far (avg)', v: (r) => r.score ?? -1, h: (r) => (r.trades ? scoreBadge(r.score, r.grade) : '—') },
      { label: 'Won-Lost', v: (r) => r.won - r.lost, h: (r) => rec(r.won, r.lost) },
      { label: 'Net started pts', v: (r) => r.net, h: (r) => signed(r.net) },
    ], T.managers, { sort: 0, dir: 'asc' })}
    ${ratingsHtml()}
    ${offersHtml()}
    <h3>Every trade, newest first</h3>${tradeHtml}`;
  }

  // ---------- Trade builder and trade ideas ----------
  // Uses lib/trade-eval.js (served as /trade-eval.js), the same code the server uses.
  const TE = () => window.TradeEval;
  const myKey = () => `myTeam:${D.league.id}:${D.league.year}`;
  const getMyTeam = () => {
    const v = Number(store.get(myKey()));
    return teamOf[v] ? v : D.teams[0]?.id;
  };
  const setMyTeam = (id) => { store.set(myKey(), String(id)); };
  const deal = { a: null, b: null, aSends: [], bSends: [] };
  let ideasCache = null; // { teamId, result }
  const teamOpts = (sel, skip) => D.teams.filter((t) => t.id !== skip).map((t) => `<option value="${t.id}" ${t.id === sel ? 'selected' : ''}>${esc(t.name)} (${esc(t.owner)})</option>`).join('');
  const ratingSpan = (r) => `<span title="Projected rating: 0 = replacement level, 100 = top projected at the position">${r ?? '—'} <span class="muted">rating</span></span>`;

  // Yahoo's API has no player projections, so Yahoo leagues use recent scoring instead
  function projText() {
    return D?.league?.source === 'yahoo' ? "his average over his last 4 games, since Yahoo doesn't share projections" : "70% ESPN's projection for that week, 30% his season projection";
  }
  function marketNote() {
    const M = D.tradeMarket;
    return M.seasonOver
      ? `<p class="warn">This season is over, so these values use the final week's projections. They show how teams would have valued the deal, not what it's worth now.</p>`
      : `<p class="explain">Values use current rosters and projections for week ${M.sp}, with ${M.weeksLeft} week${M.weeksLeft === 1 ? '' : 's'} left in the season.</p>`;
  }
  const howValued = () => `<details class="more"><summary>How a trade is valued</summary><ul class="explain notes">
    <li>Each team gets its own score out of 100, where 50 means the trade doesn't change that team. This is the same <b>At the trade</b> score used for past trades, so a team that needs a position values a player more than a team that's deep there.</li>
    <li>Half the score is <b>projected rating</b>: each player's projected points per week (${projText()}) placed between replacement level (0) and the top projected player at his position (100). Below replacement counts as 0. That rating is weighted by the player's role on the team: a starter counts 100%; a bench player counts by where he ranks among that team's backups at his position (top backup 35%, 2nd 15%, deeper 5%). Incoming players are judged on their new roster, outgoing ones on the roster they leave.</li>
    <li>The other half is <b>squad needs</b>: how much the trade changes the team's best projected starting lineup, in points per week.</li>
    <li>If a team takes in more players than it sends and goes over the roster limit, it drops its lowest-projected bench players. Those count as players going out.</li>
    <li><b>Win-win</b> means both teams score over 52. <b>Fair</b> means the scores are within 10 points of each other.</li></ul></details>`;

  function builderHtml() {
    if (!TE()) return '<p class="explain">Loading the trade builder…</p>';
    const M = D.tradeMarket;
    if (deal.a == null || !teamOf[deal.a]) deal.a = getMyTeam();
    if (deal.b == null || deal.b === deal.a || !teamOf[deal.b]) deal.b = D.teams.find((t) => t.id !== deal.a)?.id;
    const rosterList = (tid, side) => {
      const T = M.teams.find((t) => t.id === tid);
      const chosen = side === 'a' ? deal.aSends : deal.bSends;
      const ids = [...T.roster].sort((x, y) => POS_RANK(M.players[x].pos) - POS_RANK(M.players[y].pos) || M.players[y].proj - M.players[x].proj);
      return `<ul class="pick-list">${ids.map((pid) => {
        const p = M.players[pid];
        const ir = (T.ir || []).includes(pid);
        return `<li><label><input type="checkbox" data-side="${side}" value="${pid}" ${chosen.includes(pid) ? 'checked' : ''}>
          <span class="pn">${esc(p.name)} <span class="muted">${esc(p.pos)}${ir ? ' · IR' : ''}</span></span>
          <span class="pv">${fmt(p.proj)}/wk · ${ratingSpan(p.rating)}</span></label></li>`;
      }).join('')}</ul>`;
    };
    return `${marketNote()}
      <p class="explain">Pick players from each team to see what the trade is worth to both sides.</p>
      <div class="builder">
        <div class="pick-col">
          <label class="pick-head">Your team <select id="tbA">${teamOpts(deal.a)}</select></label>
          <div class="mini">Sends</div>${rosterList(deal.a, 'a')}
        </div>
        <div class="pick-col">
          <label class="pick-head">Trade with <select id="tbB">${teamOpts(deal.b, deal.a)}</select></label>
          <div class="mini">Sends</div>${rosterList(deal.b, 'b')}
        </div>
      </div>
      <div id="tbResult">${dealResultHtml()}</div>
      ${howValued()}`;
  }
  const POS_RANK = (pos) => { const i = ['QB', 'RB', 'WR', 'TE', 'D/ST', 'K'].indexOf(pos); return i < 0 ? 99 : i; };

  function dealResultHtml() {
    if (!deal.aSends.length && !deal.bSends.length) return '<p class="muted">Check at least one player to see the trade.</p>';
    const ev = TE().evaluateTrade(D.tradeMarket, { teamA: deal.a, teamB: deal.b, aSends: deal.aSends, bSends: deal.bSends });
    return tradeEvalHtml(ev);
  }

  function verdictText(ev) {
    const [A, B] = ev.sides;
    if (ev.verdict === 'Win-win') return `<span class="pos">Win-win</span>: both teams come out ahead.`;
    if (ev.verdict === 'Fair') return `<b>Fair</b>: both teams value it about the same (${A.score} vs ${B.score}).`;
    return `<span class="neg">Lopsided</span>: favors <b>${tname(ev.favors)}</b> (${A.score} vs ${B.score}).`;
  }

  function tradeEvalHtml(ev) {
    const pRow = (p) => `<li><span>${esc(p.name)} <span class="muted">${esc(p.pos)}</span></span><span><span class="muted" title="Counts ${Math.round(p.valueFactor * 100)}% of his rating">${esc(p.role)}</span> · ${fmt(p.projPPG)}/wk · ${ratingSpan(p.projRating)} · <span title="Value to this team: rating × role">${p.value} <span class="muted">value</span></span></span></li>`;
    const side = (s) => {
      const moved = s.posChanges.filter((p) => s.needs.includes(p.pos) || p.beforeRank !== p.afterRank);
      return `<div class="trade-side">
        <h4>${tname(s.teamId)} ${scoreBadge(s.score, s.grade)}</h4>
        <div class="mini">Gets</div><ul>${s.received.map(pRow).join('') || '<li class="muted">Nothing</li>'}</ul>
        <div class="mini">Gives</div><ul>${s.sent.map(pRow).join('') || '<li class="muted">Nothing</li>'}</ul>
        ${s.dropped.length ? `<div class="mini">Would have to drop</div><ul>${s.dropped.map(pRow).join('')}</ul>` : ''}
        <dl class="facts">
          <dt>Value</dt><dd>${s.valueIn} in vs ${s.valueOut} out (${signed(s.valueNet, 0)})</dd>
          <dt>Projected lineup</dt><dd>${fmt(s.lineupBefore)} → ${fmt(s.lineupAfter)}/wk (${signed(s.lineupGain)})${D.tradeMarket.weeksLeft > 1 ? ` · ${signed(s.lineupGainROS)} rest of season` : ''}</dd>
          <dt>Team needs</dt><dd>${s.needs.length ? s.needs.map((x) => (s.filled.includes(x) ? `<span class="pos">${esc(x)} ✓</span>` : esc(x))).join(', ') : 'None'}</dd>
          ${moved.length ? `<dt>Position rank</dt><dd>${moved.map((p) => `${esc(p.pos)} #${p.beforeRank} → <span class="${p.afterRank < p.beforeRank ? 'pos' : p.afterRank > p.beforeRank ? 'neg' : ''}">#${p.afterRank}</span>`).join(' · ')}</dd>` : ''}
          ${s.hurt.length ? `<dt>Opens a hole</dt><dd class="neg">${s.hurt.map(esc).join(', ')}</dd>` : ''}
        </dl>
      </div>`;
    };
    return `<div class="trade"><div class="trade-head"><span>${verdictText(ev)}</span></div>
      <div class="trade-sides">${ev.sides.map(side).join('')}</div></div>`;
  }

  function ideasShellHtml() {
    if (!TE()) return '<p class="explain">Loading trade ideas…</p>';
    const me = getMyTeam();
    return `${marketNote()}
      <div class="select-row"><label for="tiTeam"><b>Your team</b></label><select id="tiTeam">${teamOpts(me)}</select></div>
      <p class="explain">Deals of up to two players a side with every other team, valued for both teams the same way as the trade builder. Kickers and defenses are left out.</p>
      <div id="tiBody">${ideasCache?.teamId === me ? ideasListHtml(ideasCache.result) : '<p class="muted">Looking for trades…</p>'}</div>
      ${howValued()}`;
  }

  function ideasListHtml(R) {
    const M = D.tradeMarket;
    const names = (ids) => ids.map((pid) => `${esc(M.players[pid].name)} <span class="muted">${esc(M.players[pid].pos)}</span>`).join(', ');
    const row = (ev, i, list) => {
      const [A, B] = ev.sides;
      return `<li class="idea">
        <div class="idea-head"><b>${tname(ev.teamB)}</b><span>You ${scoreBadge(A.score, A.grade)} · Them ${scoreBadge(B.score, B.grade)}</span></div>
        <div><span class="muted">You give</span> ${names(ev.aSends)}</div>
        <div><span class="muted">You get</span> ${names(ev.bSends)}</div>
        <div class="muted small">Your lineup ${signed(A.lineupGain)}/wk · theirs ${signed(B.lineupGain)}/wk${A.dropped.length ? ` · you'd drop ${names(A.dropped.map((p) => p.playerId))}` : ''}${B.dropped.length ? ` · they'd drop ${names(B.dropped.map((p) => p.playerId))}` : ''}</div>
        <button type="button" class="ghost small" data-open="${list}:${i}">Open in trade builder</button>
      </li>`;
    };
    const section = (title, help, list, key) => `<h3>${title}</h3><p class="explain">${help}</p>${list.length ? `<ul class="ideas">${list.map((ev, i) => row(ev, i, key)).join('')}</ul>` : '<p class="muted">None found.</p>'}`;
    return section('Good for both teams', 'Both teams come out ahead, so these are the easiest to get accepted. Best first by the lower of the two scores.', R.winWin, 'winWin')
      + section('Best for you', 'The trades that help you most where the other team still sees it as about even (45 or better).', R.forYou, 'forYou');
  }


  // ---------- Playoff picture ----------
  // Uses lib/playoffs.js (served as /playoffs.js) to redo the math in the browser
  // when someone picks winners of the remaining games.
  let poPicks = {}; // game id -> winning team id
  let poResult = null; // analysis with the picks applied
  const poData = () => (Object.keys(poPicks).length && poResult ? poResult : D.playoffs);
  const ord = (k) => `${k}${['th', 'st', 'nd', 'rd'][(k % 100 > 10 && k % 100 < 14) || k % 10 > 3 ? 0 : k % 10]}`;
  const oddsTxt = (p) => (p >= 0.9995 ? '100%' : p > 0.995 ? '>99%' : p <= 0 ? '0%' : p < 0.005 ? '<1%' : `${Math.round(p * 100)}%`);

  function playoffsHtml() {
    const P = poData();
    if (!P) return '<p class="explain">No playoff data for this league.</p>';
    const I = D.playoffs.input;
    const me = getMyTeam();
    const multiWeek = P.weeksLeft.length > 1;
    const wk = (l) => (multiWeek ? ` (week ${l.period})` : '');
    const beat = (l) => `${tname(l.winner)} beats ${tname(l.loser)}${wk(l)}`;
    const cube = (c) => (c.length ? c.map(beat).join(' and ') : 'no matter what else happens');
    const tbName = I.rule === 'H2H' ? 'the tiebreaker (head to head, then points for)' : 'points for';
    const nPicked = Object.keys(poPicks).length;
    const demoBtn = D.league.id === 'demo' && P.seasonOver
      ? '<p><button type="button" class="ghost small" id="poDemoLive">See the demo league mid-season (last week in progress)</button></p>' : '';

    if (P.seasonOver) {
      return `<p class="explain">The regular season is over. ${P.slots} teams made the playoffs; ties in record went to ${esc(I.ruleLabel)}.</p>
        ${I.notes.map((x) => `<p class="warn">${esc(x)}</p>`).join('')}${demoBtn}
        ${poStandings(P, me, false)}`;
    }

    const T = Object.fromEntries(P.teams.map((t) => [t.id, t]));
    const mine = T[me];
    const head = `<p class="explain">The top <b>${P.slots}</b> make the playoffs. Equal records are broken by <b>${esc(I.ruleLabel)}</b>${I.rule === 'PF' ? ' (from your league settings)' : ''}.
      ${P.weeksLeft.length} regular-season week${P.weeksLeft.length === 1 ? '' : 's'} left (${P.weeksLeft.map((w) => `week ${w}`).join(', ')}).
      "Clinched" and "eliminated" check every win/loss combination of the remaining games${P.exact ? '' : ' (too many to list one by one here, so these use a safe shortcut)'}.
      Odds come from playing the rest of the season ${P.sims.toLocaleString()} times, with each team's score based on its projected lineup (60%) and its last six weeks (40%), so they also cover how points-for tiebreaks are likely to go.</p>
      ${I.notes.map((x) => `<p class="warn">${esc(x)}</p>`).join('')}`;

    // ---- your team ----
    const needs = (t) => {
      if (t.clinched) return `<p><span class="badge po-in">Clinched</span> ${tname(t.id)} is in, whatever happens.</p>`;
      if (t.eliminated) return `<p><span class="badge po-out">Eliminated</span> ${tname(t.id)} can't make the playoffs.</p>`;
      const lines = [];
      if (t.paths) {
        for (const p of t.paths) {
          const own = p.own.length ? p.own.map((l) => (l.winner === t.id ? `beat ${tname(l.loser)}` : `lose to ${tname(l.winner)}`) + wk(l)).join(' and ') : (nPicked ? 'with your picks' : '');
          let what;
          if (p.status === 'in') what = '<b class="pos">in</b>, no matter what else happens.';
          else if (p.status === 'out') what = '<b class="neg">out</b>.';
          else if (p.status === 'tiebreak') what = `tied on record at the playoff line, so it comes down to <b>${tbName}</b>.`;
          else if (p.tooMany) what = 'it depends on several other games.';
          else {
            const parts = [];
            const otherwise = p.tiebreakIf.length === 1 && !p.tiebreakIf[0].length;
            if (p.inIf.length) parts.push(`<b class="pos">in</b> if ${p.inIf.map(cube).join(', <i>or</i> ')}`);
            if (p.tiebreakIf.length) parts.push(otherwise ? `otherwise it comes down to <b>${tbName}</b>` : `down to <b>${tbName}</b> if ${p.tiebreakIf.map(cube).join(', <i>or</i> ')}`);
            if (!otherwise) parts.push('otherwise <b class="neg">out</b>');
            what = `${parts.join('; ')}.`;
          }
          lines.push(`<li>${own ? `If they <b>${own}</b>: ` : ''}${what} <span class="muted">(${oddsTxt(p.odds ?? 0)} in the simulations)</span></li>`);
        }
      } else if (t.byWins.length) {
        lines.push(`<li>By wins in their last ${t.byWins[0].games} games: ${t.byWins.map((b) => `win ${b.wins}: <b>${oddsTxt(b.odds ?? 0)}</b>`).join(' · ')}</li>`);
      }
      if (t.tiebreaks.length && I.rule === 'PF') {
        lines.push(`<li>Points-for tiebreaks they could end up in: ${t.tiebreaks.map((x) => `vs ${tname(x.rival)}: ${signed(x.pfGap)} now, ${signed(x.projGap)} projected, wins that tie ${oddsTxt(x.winShare)} of the time`).join('; ')}.</li>`);
      }
      if (t.rootFor.length) lines.push(`<li>Root for: ${t.rootFor.map((r) => `${tname(r.winner)} over ${tname(r.loser)}${wk(r)} <span class="muted">(${oddsTxt(r.oddsElse)} → ${oddsTxt(r.oddsIf)})</span>`).join(', ')}.</li>`);
      const ctl = { 'win-and-in': '<span class="badge po-in">Win and in</span>', 'win-and-tiebreak': '<span class="badge po-tb">Win and it\'s down to points</span>', 'needs-help': '<span class="badge po-out">Needs help</span>' }[t.controls] || '';
      return `<p>${ctl} ${tname(t.id)} is ${rec(t.w, t.l, t.t)} with ${fmt(t.pf)} points for, ${ord(t.seedNow)} right now. Playoff odds: <b>${oddsTxt(t.odds)}</b>.</p><ul class="po-needs">${lines.join('')}</ul>`;
    };
    const myBox = `<h3>What your team needs</h3>
      <label class="small">Your team <select id="poTeam">${D.teams.map((t) => `<option value="${t.id}" ${t.id === me ? 'selected' : ''}>${esc(t.name)} (${esc(t.owner)})</option>`).join('')}</select></label>
      <div class="trade">${mine ? needs(mine) : ''}</div>`;

    // ---- remaining games, with what-if picks ----
    const byWeek = {};
    for (const g of P.games) (byWeek[g.period] = byWeek[g.period] || []).push(g);
    const pickBtn = (g, tid, label) => `<button type="button" class="small ${poPicks[g.id] === tid ? 'primary' : 'ghost'}" data-pick="${esc(g.id)}" data-team="${tid ?? ''}">${label}</button>`;
    const gamesHtml = `<h3>Remaining games</h3>
      <p class="explain">Pick winners to see how the picture changes. Everything on this page updates. ${nPicked ? '<button type="button" class="ghost small" id="poClear">Clear picks</button>' : ''}</p>
      ${Object.entries(byWeek).map(([w, list]) => `<h4>Week ${w}${list.some((g) => g.live) ? ' <span class="muted">(in progress)</span>' : ''}</h4>
        <div class="po-games">${list.map((g) => `<div class="po-game">
          <div class="po-side"><b>${tname(g.home)}</b><small>${g.live ? `${fmt(g.hNow)} now · ` : ''}proj ${fmt(g.hMean)}</small></div>
          <div class="po-pick">${pickBtn(g, g.home, `${oddsTxt(g.pHome)}`)}${pickBtn(g, null, 'Either')}${pickBtn(g, g.away, `${oddsTxt(1 - g.pHome)}`)}</div>
          <div class="po-side r"><b>${tname(g.away)}</b><small>${g.live ? `${fmt(g.aNow)} now · ` : ''}proj ${fmt(g.aMean)}</small></div>
        </div>`).join('')}</div>`).join('')}`;

    // ---- everyone still alive ----
    const alive = P.teams.filter((t) => !t.clinched && !t.eliminated && t.id !== me);
    const others = alive.length ? `<h3>Everyone else still alive</h3>${alive.map((t) => `<div class="trade">${needs(t)}</div>`).join('')}` : '';
    return `${head}${nPicked ? `<p class="warn">Showing your ${nPicked} pick${nPicked === 1 ? '' : 's'}.</p>` : ''}
      ${poStandings(P, me, true)}${myBox}${gamesHtml}${others}`;
  }

  function poStandings(P, me, live) {
    const n = P.teams.length;
    const status = (t) => (t.clinched ? '<span class="badge po-in">Clinched</span>' : t.eliminated ? '<span class="badge po-out">Out</span>'
      : t.controls === 'win-and-in' ? '<span class="badge po-in">Win and in</span>' : t.controls === 'win-and-tiebreak' ? '<span class="badge po-tb">Win → points</span>' : '<span class="badge po-tb">Needs help</span>');
    const rows = P.teams.map((t, r) => `<tr class="${r === P.slots - 1 ? 'po-line' : ''}${t.id === me ? ' po-me' : ''}">
      <td>${t.seedNow}</td><td class="team">${tname(t.id)}<small>${esc(teamOf[t.id]?.owner)}</small></td>
      <td>${rec(t.w, t.l, t.t)}</td><td>${fmt(t.pf)}</td>${live ? `<td>${fmt(t.projPF)}</td>` : ''}
      ${live ? `<td><div class="po-bar"><i style="width:${(t.odds * 100).toFixed(1)}%"></i><span>${oddsTxt(t.odds)}</span></div></td>` : ''}
      <td>${status(t)}</td>
      ${live ? t.seedProbs.map((p, k) => `<td class="po-seed${k < P.slots ? ' in' : ''}" style="${p > 0.005 ? `background: rgba(var(${k < P.slots ? '--heat-good' : '--heat-bad'}), ${(0.08 + p * 0.5).toFixed(2)})` : ''}">${p > 0.005 ? oddsTxt(p) : ''}</td>`).join('') : ''}
    </tr>`).join('');
    return `<div class="tbl-wrap"><table class="po-table"><thead><tr><th class="nosort">Seed</th><th class="team nosort">Team</th><th class="nosort">Record</th><th class="nosort">PF</th>
      ${live ? '<th class="nosort" title="Points for now plus expected points in the remaining games">Proj PF</th><th class="nosort">Playoff odds</th>' : ''}<th class="nosort">Status</th>
      ${live ? Array.from({ length: n }, (_, k) => `<th class="nosort" title="Chance of finishing ${ord(k + 1)}">${ord(k + 1)}</th>`).join('') : ''}</tr></thead><tbody>${rows}</tbody></table></div>
      <p class="explain">Seeds are as of now, with ties broken the way your league does it. The line under seed ${P.slots} is the playoff cut.${live ? ' The right-hand columns are each team\'s chance of finishing in each spot.' : ''}</p>`;
  }

  function loadPlayoffs(cb) {
    if (window.Playoffs) return cb();
    if (document.getElementById('playoffsJs')) return;
    const sc = document.createElement('script');
    sc.id = 'playoffsJs';
    sc.src = '/playoffs.js';
    sc.onload = cb;
    document.head.appendChild(sc);
  }

  function wirePlayoffs() {
    const panel = $('#panel');
    $('#poDemoLive')?.addEventListener('click', () => load(() => fetch('/api/demo?asOf=13&live=1'), 'Loading the demo league mid-season…'));
    $('#poTeam')?.addEventListener('change', (e) => { setMyTeam(Number(e.target.value)); render(); });
    const recompute = () => {
      if (!Object.keys(poPicks).length) { poResult = null; render(); return; }
      loadPlayoffs(() => {
        poResult = window.Playoffs.analyze(D.playoffs.input, { picks: poPicks });
        const y = window.scrollY;
        render();
        window.scrollTo(0, y);
      });
    };
    $('#poClear')?.addEventListener('click', () => { poPicks = {}; recompute(); });
    panel.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.pick, team = b.dataset.team;
      if (!team) delete poPicks[id]; else poPicks[id] = Number(team);
      recompute();
    }));
  }

  function loadTradeEval(cb) {
    if (window.TradeEval) return cb();
    if (document.getElementById('tradeEvalJs')) return;
    const sc = document.createElement('script');
    sc.id = 'tradeEvalJs';
    sc.src = '/trade-eval.js';
    sc.onload = cb;
    sc.onerror = () => { const el = $('#tradeBody'); if (el) el.innerHTML = '<p class="warn">Could not load the trade builder. Try reloading the page.</p>'; };
    document.head.appendChild(sc);
  }

  function wireTrades() {
    const panel = $('#panel');
    panel.querySelectorAll('[data-tv]').forEach((b) => b.addEventListener('click', () => { tradeView = b.dataset.tv; store.set('tradeView', tradeView); render(); }));
    if (tradeView === 'history') return;
    if (!TE()) { loadTradeEval(() => { if (tab === 'trades') render(); }); return; }
    if (tradeView === 'build') {
      const refreshResult = () => { $('#tbResult').innerHTML = dealResultHtml(); };
      $('#tbA').addEventListener('change', (e) => { deal.a = Number(e.target.value); setMyTeam(deal.a); deal.aSends = []; deal.bSends = []; if (deal.b === deal.a) deal.b = null; render(); });
      $('#tbB').addEventListener('change', (e) => { deal.b = Number(e.target.value); deal.bSends = []; render(); });
      panel.querySelectorAll('.pick-list input').forEach((cb) => cb.addEventListener('change', () => {
        const list = cb.dataset.side === 'a' ? deal.aSends : deal.bSends;
        const pid = Number(cb.value);
        const i = list.indexOf(pid);
        if (cb.checked && i < 0) list.push(pid);
        if (!cb.checked && i >= 0) list.splice(i, 1);
        refreshResult();
      }));
    }
    if (tradeView === 'ideas') {
      const me = getMyTeam();
      $('#tiTeam').addEventListener('change', (e) => { setMyTeam(Number(e.target.value)); render(); });
      const show = () => {
        const body = $('#tiBody'); if (!body) return;
        body.innerHTML = ideasListHtml(ideasCache.result);
        body.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => {
          const [list, i] = b.dataset.open.split(':');
          const ev = ideasCache.result[list][Number(i)];
          Object.assign(deal, { a: ev.teamA, b: ev.teamB, aSends: [...ev.aSends], bSends: [...ev.bSends] });
          tradeView = 'build'; store.set('tradeView', tradeView); render();
          $('#tbResult')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }));
      };
      if (ideasCache?.teamId === me) show();
      // Let the "Looking…" message paint before the search runs
      else setTimeout(() => { ideasCache = { teamId: me, result: TE().suggestTrades(D.tradeMarket, me) }; show(); }, 30);
    }
  }

  const r2 = (x) => Math.round(x * 100) / 100;
  const medianOf = (p) => D.weeklyMedians.find((m) => m.period === p)?.median;

  function lineChart(weekly) {
    const W = 560, H = 220, pad = { l: 36, r: 10, t: 10, b: 24 };
    const med = D.weeklyMedians;
    const all = weekly.map((w) => w.pts).concat(med.map((m) => m.high), med.map((m) => m.low));
    const max = Math.ceil(Math.max(...all) / 20) * 20, min = Math.floor(Math.min(...all) / 20) * 20;
    const xs = (i) => pad.l + (i * (W - pad.l - pad.r)) / Math.max(1, med.length - 1);
    const ys = (v) => pad.t + ((max - v) * (H - pad.t - pad.b)) / (max - min || 1);
    const idx = (p) => med.findIndex((m) => m.period === p);
    const path = (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    const ticks = []; for (let v = min; v <= max; v += 20) ticks.push(v);
    const band = `${path(med.map((m, i) => [xs(i), ys(m.high)]))}${med.slice().reverse().map((m, i) => `L${xs(med.length - 1 - i).toFixed(1)},${ys(m.low).toFixed(1)}`).join('')}Z`;
    return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Weekly scores compared with league median">
      ${ticks.map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${ys(v)}" y2="${ys(v)}" stroke="var(--border)"/><text x="${pad.l - 6}" y="${ys(v) + 4}" font-size="11" text-anchor="end" fill="var(--muted)">${v}</text>`).join('')}
      ${med.map((m, i) => `<text x="${xs(i)}" y="${H - 6}" font-size="11" text-anchor="middle" fill="var(--muted)">${m.period}</text>`).join('')}
      <path d="${band}" fill="var(--surface-2)"/>
      <path d="${path(med.map((m, i) => [xs(i), ys(m.median)]))}" fill="none" stroke="var(--line-2)" stroke-width="2" stroke-dasharray="5 4"/>
      <path d="${path(weekly.map((w) => [xs(idx(w.period)), ys(w.pts)]))}" fill="none" stroke="var(--accent)" stroke-width="2.5"/>
      ${weekly.map((w) => `<circle cx="${xs(idx(w.period))}" cy="${ys(w.pts)}" r="4" fill="${w.result === 'W' ? 'var(--good)' : w.result === 'L' ? 'var(--bad)' : 'var(--muted)'}"><title>Week ${w.period}: ${fmt(w.pts)} (${w.result || 'bye'})</title></circle>`).join('')}
    </svg><div class="legend"><span><i style="background:var(--accent)"></i>This team (dots: green win, red loss)</span><span><i style="background:var(--line-2)"></i>League median</span><span><i style="background:var(--surface-2);height:10px"></i>League high–low</span></div></div>`;
  }

  if (params.get('leagueId')) $('#form').requestSubmit();
  else if (params.get('demo') != null) $('#demo').click();
})();
