/* The leaderboard shared by the four games: it shows the top ten under the buttons of a game's start and end panel,
   and asks for a name when a result is good enough to get on.

   A game calls   const board = Leaderboard({ game: 'soccer', duel: true });
   then           board.offer({ you, them, won })   when a match ends (a solo game passes just { you }); it resolves to
                                                    whether the result is good enough to get on,
   and            board.reset()                     when a new one starts.

   The scores live in a small Cloudflare Worker (see leaderboard-worker/ in the repository). */
(() => {
  // The Worker's address, e.g. 'https://leaderboard.example.workers.dev'. While it is empty the leaderboard stays
  // hidden on the real site; on a local preview it runs on a stand-in that keeps scores in this browser only.
  const API = 'https://leaderboard.breadli428.workers.dev';
  const LOCAL = !API && /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  const TOP = 10;
  const SEEDS = { 'table-tennis': [11, 3], 'soccer': [5, 3], 'dim-sum': [180, 0], 'air-traffic': [50, 0] };   // Chenhao's own entries, for the stand-in

  const style = document.createElement('style');
  style.textContent = `
    .panel { display: flex; overflow-y: auto; touch-action: pan-y; }
    .panel > .card { margin: auto; width: 100%; padding-top: 30px; }   /* clear of the link in the top corner when the panel is tall */
    .board { max-width: 520px; margin: 30px auto 0; text-align: left; font-size: 14px; line-height: 1.3; letter-spacing: -0.01em; }
    .board[hidden] { display: none; }
    .board h2 { margin: 0 0 8px; font-size: 14px; line-height: 1.3; font-weight: 600; color: #86868b; }
    .board ol { list-style: none; margin: 0; padding: 0; border-top: 1px solid #2c2c2e; }
    .board li { display: grid; grid-template-columns: 1.7em minmax(0, 1fr) auto 4.6em 6.4em; gap: 10px; align-items: baseline; padding: 6px 0; border-bottom: 1px solid #2c2c2e; color: #a1a1a6; font-variant-numeric: tabular-nums; }
    .board li > span:nth-child(1) { color: #6e6e73; }
    .board li > span:nth-child(2) { color: #f5f5f7; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .board li > span:nth-child(3) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 9.5em; }
    .board li > span:nth-child(4) { color: #f5f5f7; font-weight: 600; text-align: right; }
    .board li > span:nth-child(5) { text-align: right; }
    .board li.mine span { color: #2997ff; }
    .board .short { display: none; }
    .board form { margin: 0 0 22px; text-align: center; }
    .board form > p:first-child { margin: 0 0 12px; font-size: 17px; line-height: 1.3; color: #f5f5f7; }
    .board form div { display: flex; gap: 10px; justify-content: center; }
    .board input { flex: 0 1 260px; min-width: 0; min-height: 44px; padding: 10px 18px; font: inherit; font-size: 17px; line-height: 1.2; color: #f5f5f7; background: #1d1d1f; border: 0; border-radius: 980px; box-shadow: inset 0 0 0 1px #424245; outline: none; user-select: text; -webkit-user-select: text; touch-action: auto; }
    .board input:focus { box-shadow: inset 0 0 0 2px #2997ff; }
    .board .say { margin: 10px 0 0; min-height: 1.3em; font-size: 14px; line-height: 1.3; color: #ff453a; text-align: center; }
    .board .aside { margin: 8px 0 0; font-size: 12px; line-height: 1.3; color: #6e6e73; text-align: center; }
    @media (max-width: 520px) {
      .board li { grid-template-columns: 1.5em minmax(0, 1fr) auto 4.2em 5.6em; gap: 8px; }
      .board .long { display: none; } .board .short { display: inline; }
    }`;
  document.head.appendChild(style);

  const regions = typeof Intl !== 'undefined' && Intl.DisplayNames ? new Intl.DisplayNames(['en'], { type: 'region' }) : null;
  const country = (code) => { try { return (regions && code && regions.of(code)) || code || ''; } catch (e) { return code || ''; } };
  const day = (date, year) => {
    const d = new Date(date + 'T00:00:00Z');
    return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : { year: '2-digit' }), timeZone: 'UTC' });
  };
  const span = (text, cls) => { const s = document.createElement('span'); s.textContent = text; if (cls) s.className = cls; return s; };

  window.Leaderboard = function ({ game, duel, mount = document.getElementById('board') }) {
    const off = { offer: async () => false, reset() {} };
    if (!mount || (!API && !LOCAL)) return off;

    // What entries are sorted by (the lower, the better): Chenhao's points in a duel, the score itself in a solo game.
    const order = (e) => (duel ? e.them : -e.you);
    let entries = null, pending = null;

    mount.className = 'board'; mount.hidden = true;
    mount.innerHTML = '<form hidden><p></p><div><input type="text" maxlength="20" placeholder="Your name" aria-label="Your name" autocomplete="nickname" enterkeyhint="done"><button type="submit">Submit</button></div><p class="aside">It will be shown here with your score, your country and today\u2019s date.</p><p class="say" role="alert"></p></form><h2>Leaderboard</h2><ol></ol>'
      + (LOCAL ? '<p class="aside">Preview: these scores are kept in this browser only.</p>' : '');
    const form = mount.querySelector('form'), ask = form.querySelector('p'), input = form.querySelector('input'), say = form.querySelector('.say'), list = mount.querySelector('ol');
    const fields = [form.querySelector('div'), form.querySelector('.aside')];   // what is hidden again when only a message is left to show
    // Typing a name must not reach the game underneath (which listens for digits, arrows and Space).
    for (const type of ['keydown', 'keyup', 'pointerdown']) input.addEventListener(type, (e) => e.stopPropagation());

    /* ---------- Where the scores are kept ---------- */
    // The stand-in for a local preview: the same rules as the Worker, with the scores in this browser's storage.
    const store = {
      key: 'leaderboard:' + game,
      read() {
        let kept = [];
        try { kept = JSON.parse(localStorage.getItem(this.key)) || []; } catch (e) { kept = []; }
        const [you, them] = SEEDS[game];
        return [{ id: 0, name: 'Chenhao', country: 'CH', date: '2026-12-26', you, them }, ...kept].sort((a, b) => order(a) - order(b) || a.id - b.id).slice(0, TOP);
      },
      add(entry) {
        const before = this.read();
        if (!before.some((e) => order(entry) < order(e))) return { entries: before, placed: -1 };
        const id = Date.now(), all = [...before.filter((e) => e.id), { id, name: entry.name.trim().slice(0, 20), country: '', date: new Date().toISOString().slice(0, 10), you: entry.you, them: entry.them }];
        try { localStorage.setItem(this.key, JSON.stringify(all)); } catch (e) { /* private mode: it just will not be kept */ }
        const after = this.read().map((e) => (e.id === id ? { ...e, mine: true } : e));
        return { entries: after, placed: after.findIndex((e) => e.mine) };
      },
    };
    async function call(body) {
      if (LOCAL) return body ? store.add(body) : { entries: store.read() };
      const res = await fetch(body ? API : API + '/?game=' + encodeURIComponent(game), body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ game, ...body }) }
        : { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data && data.error ? data.error : 'The leaderboard could not be reached.');
      return data;
    }

    /* ---------- Showing it ---------- */
    function render() {
      list.textContent = '';
      (entries || []).forEach((e, i) => {
        const li = document.createElement('li');
        if (e.mine) li.className = 'mine';
        li.append(span(i + 1), span(e.name), span(''), span(duel ? e.you + ' : ' + e.them : String(e.you)), span(''));
        li.children[2].append(span(country(e.country) || '\u2013', 'long'), span(e.country || '\u2013', 'short'));
        li.children[4].append(span(day(e.date, true), 'long'), span(day(e.date, false), 'short'));
        list.appendChild(li);
      });
      mount.hidden = !entries;
    }
    async function refresh() {
      try { entries = (await call()).entries; } catch (e) { /* unreachable: keep what was there, or stay hidden */ }
      render();
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (!pending || form.dataset.busy) return;
      if (!name) { say.textContent = 'Please enter a name.'; input.focus(); return; }
      form.dataset.busy = '1'; say.textContent = '';
      try {
        const got = await call({ name, you: pending.you, them: pending.them });
        entries = got.entries; pending = null; form.hidden = true; render();
        if (got.placed < 0) { form.hidden = false; ask.textContent = 'Someone just beat that score, so it did not get on.'; for (const f of fields) f.hidden = true; }
      } catch (err) { say.textContent = err.message || 'The leaderboard could not be reached.'; }
      delete form.dataset.busy;
    });

    refresh();
    return {
      // A match has ended: if the result beats something on the board, ask for a name.
      async offer({ you, them = 0, won = true }) {
        pending = null; form.hidden = true;
        await refresh();
        const mine = { you, them };
        if (!entries || !won || !entries.some((e) => order(mine) < order(e))) return false;
        pending = mine;
        ask.textContent = 'You made the leaderboard.'; say.textContent = ''; input.value = '';
        for (const f of fields) f.hidden = false;
        form.hidden = false;
        input.focus({ preventScroll: true });
        return true;
      },
      reset() { pending = null; form.hidden = true; },
    };
  };
})();
