/* =========================================================================
   ステロイド外用薬ランク  app.js（画面）
   画面への文字の書き込みはすべて textContent / DOM API で行う（innerHTMLは使わない）。
   検索した言葉は保存も送信もしない。
   ========================================================================= */
(function () {
  'use strict';
  const C = window.SteroidCore, R = window.SteroidRanks, P = window.SteroidProducts;
  const FEED = '/medicationsupplystatus/steroid-products.json';   // 供給状況アプリが毎日作る製品一覧（同じサイト内）
  const AUTO_OPEN = 4;   // 検索結果の成分がこの数以下なら、製品まで開いて見せる

  const $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  let data = P;   // 今使っている製品一覧。最初は手元の控え、読み込めたら供給状況アプリの一覧に替える
  let groups = [];
  const rankOf = {};
  R.RANKS.forEach(function (r) { rankOf[r.no] = r; });
  // 表に名前はあるが、今の厚労省の一覧に製品がない商品名
  let goneBrands = {};
  let fresh = true;   // 供給状況を見せてよい新しさか
  function setData(d) {
    data = d;
    groups = C.build(R, d);
    fresh = C.supplyFresh(d.asOf, todayISO());
    goneBrands = {};
    groups.forEach(function (e) {
      e.g.brands.forEach(function (b) {
        const k = C.norm(b);
        if (!e.items.some(function (i) { return C.norm(i.p.n).indexOf(k) >= 0; })) goneBrands[e.g.id + '/' + b] = true;
      });
    });
  }

  const state = { q: '', rank: null, form: '', okOnly: false };
  const toggled = {};   // 手で開け閉めした成分（検索や絞り込みを変えたら忘れる）

  function todayISO() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function jpDate(iso) { const a = iso.split('-').map(Number); return a[0] + '年' + a[1] + '月' + a[2] + '日'; }
  function statusOf(p) { return fresh ? p.s : null; }

  /* ---------------- 絞り込みの部品 ---------------- */
  function buildRankSeg() {
    const box = $('rankSeg');
    const defs = [{ no: null, label: 'すべて' }].concat(R.RANKS.filter(function (r) { return r.no; }).map(function (r) { return { no: r.no, label: r.roman, name: r.name }; }));
    defs.forEach(function (d) {
      const b = el('button', d.no ? 'rk r' + d.no : 'rk all', d.label);
      b.type = 'button';
      b.dataset.rank = d.no === null ? '' : String(d.no);
      if (d.name) b.setAttribute('aria-label', d.label + '群 ' + d.name);
      b.addEventListener('click', function () { state.rank = state.rank === d.no ? null : d.no; changed(); });
      box.appendChild(b);
    });
  }
  function buildFormSeg() {
    [['', 'すべて'], ['oint', '軟膏'], ['cream', 'クリーム'], ['other', 'ローション他']].forEach(function (d) {
      const b = el('button', '', d[1]);
      b.type = 'button';
      b.dataset.form = d[0];
      b.addEventListener('click', function () { state.form = d[0]; changed(); });
      $('formSeg').appendChild(b);
    });
  }
  function refreshControls() {
    $('rankSeg').querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.rank === (state.rank === null ? '' : String(state.rank)))); });
    $('formSeg').querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.form === state.form)); });
    $('qClear').hidden = !state.q;
    $('okOnly').disabled = !fresh;
    if (!fresh) { state.okOnly = false; $('okOnly').checked = false; }
  }

  /* ---------------- 一覧 ---------------- */
  const SRC_TAG = { same: ['same', '成分は表8'], ref: ['ref', '参考サイト'], none: ['none', '記載なし'], new: ['none', '未確認'] };

  const FORM_ORDER = ['軟膏', 'クリーム', 'ローション', '外用液', 'ゾル', 'ゲル', 'シャンプー', 'フォーム', 'テープ'];

  function supplySummary(items) {
    let lim = 0, stop = 0, exp = 0;
    items.forEach(function (i) { const s = statusOf(i.p); if (s === 1) lim++; else if (s === 2) stop++; if (i.p.e) exp++; });
    if (!lim && !stop && !exp) return null;
    const t = [];
    if (lim) t.push('限定' + lim);
    if (stop) t.push('停止' + stop);
    if (exp) t.push('経過措置' + exp);
    return el('span', 'sup-sum' + (lim + stop === items.length ? ' bad' : ''), t.join('・'));
  }

  function productRow(i, hit) {
    const li = el('li', 'pd' + (hit ? ' hit' : ''));
    const main = el('div', 'pd-main');
    main.appendChild(el('div', 'pd-name', i.p.n));
    const sub = [i.p.m];
    if (i.p.t && i.p.t !== 'その他') sub.push(i.p.t);
    main.appendChild(el('div', 'pd-sub', sub.join('・')));
    if (i.p.e) main.appendChild(el('div', 'pd-exp', i.p.e < todayISO() ? '経過措置は' + jpDate(i.p.e) + 'で終了' : '経過措置 ' + jpDate(i.p.e) + 'まで'));
    li.appendChild(main);
    if (fresh) {
      const s = i.p.s, v = i.p.v;
      const box = el('div', 'pd-sup');
      box.appendChild(el('span', 'sup s' + s, ['通常出荷', '限定出荷', '供給停止'][s]));
      if (v === 4) box.appendChild(el('span', 'sup del', '薬価削除予定'));
      else if (s === 0 && v === 2) box.appendChild(el('span', 'sup vol', '出荷量減少'));
      li.appendChild(box);
    }
    return li;
  }

  function groupCard(r, open) {
    const g = r.g;
    const d = el('details', 'gr');
    d.dataset.id = g.id;
    d.open = open;
    const s = el('summary');
    const top = el('div', 'gr-top');
    const names = el('div', 'gr-brands');
    g.brands.forEach(function (b, n) {
      if (n) names.appendChild(el('span', 'sep', '・'));
      names.appendChild(el('span', goneBrands[g.id + '/' + b] ? 'gone' : '', b));
    });
    top.appendChild(names);
    if (SRC_TAG[g.src]) top.appendChild(el('span', 'tag ' + SRC_TAG[g.src][0], SRC_TAG[g.src][1]));
    s.appendChild(top);
    const ing = el('div', 'gr-ing');
    ing.appendChild(el('b', '', g.conc));
    ing.appendChild(document.createTextNode(' ' + g.name));
    if (g.plus) ing.appendChild(el('span', 'plus', '＋' + g.plus));
    s.appendChild(ing);
    const meta = el('div', 'gr-meta');
    if (g.use) meta.appendChild(el('span', 'use', g.use));
    const forms = [];
    r.items.forEach(function (i) { if (i.form && forms.indexOf(i.form) < 0) forms.push(i.form); });
    forms.sort(function (a, b) { return FORM_ORDER.indexOf(a) - FORM_ORDER.indexOf(b); });
    meta.appendChild(el('span', '', forms.join('・')));
    meta.appendChild(el('span', 'cnt', r.items.length + '製品'));
    const sum = supplySummary(r.items);
    if (sum) meta.appendChild(sum);
    s.appendChild(meta);
    d.appendChild(s);

    let filled = false;
    const fill = function () {
      if (filled) return;
      filled = true;
      const body = el('div', 'gr-body');
      const gone = g.brands.filter(function (b) { return goneBrands[g.id + '/' + b] && String(g.note || '').indexOf(b) < 0; });
      if (gone.length) body.appendChild(el('p', 'gr-note', gone.join('・') + 'は、今の厚生労働省の一覧に製品がありません。'));
      if (g.former) body.appendChild(el('p', 'gr-note', '以前の商品名：' + g.former.join('・')));
      if (g.note) body.appendChild(el('p', 'gr-note', g.note));
      const ul = el('ul', 'pds');
      const hits = r.items.filter(function (i) { return r.hit[i.p.y]; });
      const rest = r.items.filter(function (i) { return !r.hit[i.p.y]; });
      const mark = hits.length > 0 && rest.length > 0;
      hits.concat(rest).forEach(function (i) { ul.appendChild(productRow(i, mark && r.hit[i.p.y])); });
      body.appendChild(ul);
      d.appendChild(body);
    };
    if (open) fill();
    d.addEventListener('toggle', function () { if (d.open) fill(); toggled[g.id] = d.open; });
    return d;
  }

  function render() {
    refreshControls();
    const res = C.search(groups, R, { q: state.q, rank: state.rank, form: state.form, okOnly: state.okOnly, status: statusOf });
    const nItems = res.reduce(function (a, r) { return a + r.items.length; }, 0);

    const st = $('status');
    st.replaceChildren();
    st.appendChild(el('span', 'n', res.length + '件・' + nItems + '製品'));
    st.appendChild(el('span', 'asof', fresh ? '供給状況 ' + jpDate(data.asOf) + '時点' : '供給状況は、下の「医薬品供給状況」で確認してください'));

    const same = C.sameNameRanks(state.q, res);
    const sb = $('same');
    sb.replaceChildren();
    sb.hidden = !same.length;
    if (same.length) {
      sb.appendChild(el('div', 'same-t', '名前が似ていても、ランクが違います'));
      same.forEach(function (x) {
        const row = el('div', 'same-r');
        row.appendChild(el('span', 'rk-b r' + x.rank, rankOf[x.rank].roman));
        row.appendChild(el('span', '', x.brands.join('・') + (x.rank ? '' : '（ランクの記載なし）')));
        sb.appendChild(row);
      });
    }

    const list = $('list');
    list.replaceChildren();
    if (!res.length) {
      const box = el('div', 'card empty');
      box.appendChild(el('p', 'empty-t', '見つかりませんでした'));
      const narrowed = state.rank !== null || state.form || state.okOnly;
      box.appendChild(el('p', '', narrowed ? '絞り込みを外すと見つかるかもしれません。' : '名前の一部だけで探してみてください。吸入・点鼻・口腔用・坐剤・点眼液・痔の薬と、市販薬は入れていません。'));
      if (narrowed) {
        const b = el('button', 'today', '絞り込みを外す');
        b.type = 'button';
        b.addEventListener('click', function () { state.rank = null; state.form = ''; state.okOnly = false; $('okOnly').checked = false; changed(); });
        box.appendChild(b);
      }
      list.appendChild(box);
      return;
    }
    const autoOpen = !!C.terms(state.q).length && C.rankWord(state.q, R) === null && res.length <= AUTO_OPEN;
    R.RANKS.forEach(function (r) {
      const rs = res.filter(function (x) { return x.g.rank === r.no; });
      if (!rs.length) return;
      const sec = el('section', 'rank');
      const h = el('h2', 'rank-h r' + r.no);
      h.appendChild(el('span', 'rk-b r' + r.no, r.roman));
      h.appendChild(el('span', 'rank-n', r.name));
      h.appendChild(el('span', 'rank-c', rs.length + '件'));
      sec.appendChild(h);
      rs.forEach(function (x) { sec.appendChild(groupCard(x, x.g.id in toggled ? toggled[x.g.id] : autoOpen)); });
      list.appendChild(sec);
    });
  }
  function changed() {
    Object.keys(toggled).forEach(function (k) { delete toggled[k]; });
    render();
  }

  /* ---------------- 操作 ---------------- */
  const q = $('q');
  function onQ() { if (state.q === q.value) return; state.q = q.value; changed(); }
  q.addEventListener('input', onQ);
  q.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); onQ(); q.blur(); } });
  $('qClear').addEventListener('click', function () { q.value = ''; onQ(); q.focus(); });
  $('okOnly').addEventListener('change', function () { state.okOnly = this.checked; changed(); });

  setData(P);
  buildRankSeg();
  buildFormSeg();
  render();

  /* ---------------- 最新の製品一覧を読む（読めなければ、前に読んだもの（sw.js が保存）か手元の控えのまま） ---------------- */
  if (location.protocol.indexOf('http') === 0) {
    fetch(FEED, { cache: 'no-cache', credentials: 'omit', referrerPolicy: 'no-referrer' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (feed) {
        const d = C.readFeed(feed, P);
        if (!d || (d.asOf === P.asOf && JSON.stringify(d.items) === JSON.stringify(P.items))) return;   // 同じなら画面を作り直さない
        setData(d);
        render();
      })
      .catch(function () { /* オフラインなど */ });
  }

  /* ---------------- Service Worker（オフライン起動） ---------------- */
  if ('serviceWorker' in navigator && window.isSecureContext && location.protocol.indexOf('http') === 0) {
    window.addEventListener('load', function () {
      let url = 'sw.js';
      try {
        // Trusted Types：登録できるスクリプトURLを sw.js だけに限定
        if (window.trustedTypes && window.trustedTypes.createPolicy) {
          const policy = window.trustedTypes.createPolicy('steroid-sw', {
            createScriptURL: function (u) { if (u === 'sw.js') return u; throw new TypeError('blocked: ' + u); }
          });
          url = policy.createScriptURL('sw.js');
        }
      } catch (e) { /* ポリシー作成に失敗しても文字列で登録を試みる */ }
      navigator.serviceWorker.register(url, { scope: './' }).catch(function () { /* 失敗してもアプリは動く */ });
    });
  }
})();
