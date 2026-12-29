/* =========================================================================
   ステロイド外用薬ランク  core.js（検索と供給状況の判定。画面には触らない）
   ========================================================================= */
(function (root) {
  'use strict';

  /* ---------------- 文字の揃え方 ----------------
     全角・半角、ひらがな・カタカナ、小さい文字、長音・ハイフン・記号の違いを無視する。
     例：「りんでろんv」「リンデロン－Ｖ」「リンデロンV」はすべて同じ */
  const SMALL = { 'ァ': 'ア', 'ィ': 'イ', 'ゥ': 'ウ', 'ェ': 'エ', 'ォ': 'オ', 'ッ': 'ツ', 'ャ': 'ヤ', 'ュ': 'ユ', 'ョ': 'ヨ', 'ヮ': 'ワ' };
  function norm(s) {
    return String(s === undefined || s === null ? '' : s).normalize('NFKC').toLowerCase()
      .replace(/[ぁ-ゖ]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) + 0x60); })
      .replace(/[ァィゥェォッャュョヮ]/g, function (c) { return SMALL[c]; })
      .replace(/[\s\-‐‑‒–—―−ーｰ~〜・･.,、。「」『』()（）\[\]®%/]/g, '');
  }
  /* 空白で区切った言葉をすべて含むものを探す */
  function terms(q) {
    return String(q || '').normalize('NFKC').split(/[\s\u3000]+/).map(norm).filter(Boolean);
  }

  /* ---------------- 剤形 ---------------- */
  function formOf(name) {
    if (/軟膏|エキザルベ/.test(name)) return '軟膏';
    if (/クリーム/.test(name)) return 'クリーム';
    if (/シャンプー/.test(name)) return 'シャンプー';
    if (/ローション/.test(name)) return 'ローション';
    if (/外用液/.test(name)) return '外用液';
    if (/ゾル/.test(name)) return 'ゾル';
    if (/ゲル/.test(name)) return 'ゲル';
    if (/フォーム/.test(name)) return 'フォーム';
    if (/プラスター|テープ/.test(name)) return 'テープ';
    return '';
  }
  function formKey(form) { return form === '軟膏' ? 'oint' : form === 'クリーム' ? 'cream' : 'other'; }

  /* ---------------- 索引（ランク表の成分ごとに製品をまとめる） ---------------- */
  function build(ranks, products) {
    const byId = {};
    const groups = ranks.GROUPS.map(function (g) {
      const e = { g: g, items: [] };
      e.brandKeys = g.brands.concat(g.former || []).map(norm);
      e.text = [g.name, g.plus || '', g.use || ''].concat(g.brands, g.former || [], g.alt || []).map(norm).join('|');
      byId[g.id] = e;
      return e;
    });
    products.items.forEach(function (p) {
      let e = byId[p.g];
      if (!e) {   // ランク表にない製品（新しい成分・濃度）。推測でランクを付けず「未確認」として出す
        const key = 'new-' + p.y.slice(0, 7) + '-' + (p.c || '');
        e = byId[key];
        if (!e) {
          const g = { id: key, rank: 0, src: 'new', conc: String(p.c || '').replace(/1(g|mL)$/, ''), name: p.i || '成分名は未確認', brands: [p.n],
            note: '新しく厚生労働省の一覧に加わった製品です。ランクはまだ確認していません。' };
          e = byId[key] = { g: g, items: [], brandKeys: [norm(p.n)], text: [g.name, p.n].map(norm).join('|') };
          groups.push(e);
        }
      }
      const form = formOf(p.n);
      e.items.push({ p: p, form: form, fk: formKey(form), text: [p.n, p.m, p.t, p.y].map(norm).join('|') });
    });
    return groups;
  }

  /* ランク名そのものを入れたときは、そのランクだけを出す（「ストロング」でベリーストロングを出さない） */
  function rankWord(q, ranks) {
    const k = norm(q);
    for (let i = 0; i < ranks.RANKS.length; i++) {
      const r = ranks.RANKS[i];
      if (r.no === 0) continue;
      if ([r.name, r.en, r.roman + '群', r.no + '群'].some(function (w) { return norm(w) === k; })) return r.no;
    }
    return null;
  }

  /* 検索。opt = { q, rank（null＝すべて）, form（''＝すべて）, okOnly, status（製品→供給の判定） }
     戻り値は成分ごとの { g, all, items（条件に合う製品）, hit（名前などが直接一致した製品のYJコード） } */
  function search(groups, ranks, opt) {
    const rw = rankWord(opt.q, ranks);
    const ts = rw === null ? terms(opt.q) : [];
    const out = [];
    groups.forEach(function (e) {
      if (opt.rank !== null && opt.rank !== undefined && e.g.rank !== opt.rank) return;
      if (rw !== null && e.g.rank !== rw) return;
      let items = e.items;
      if (opt.form) items = items.filter(function (i) { return i.fk === opt.form; });
      if (opt.okOnly) items = items.filter(function (i) { return opt.status && opt.status(i.p) === 0; });
      const narrowed = !!(opt.form || opt.okOnly);
      if (narrowed && !items.length) return;

      const hit = {};
      if (ts.length) {
        const groupHit = ts.every(function (t) { return e.text.indexOf(t) >= 0; });
        let any = groupHit;
        items.forEach(function (i) {
          // 「ラクール 軟膏」「吉草酸 トーワ」のように、成分側と製品側にまたがる言葉も拾う
          const ok = ts.every(function (t) { return i.text.indexOf(t) >= 0 || e.text.indexOf(t) >= 0; });
          if (!ok) return;
          any = true;
          if (ts.some(function (t) { return i.text.indexOf(t) >= 0; })) hit[i.p.y] = true;
        });
        if (!any) return;
      }
      out.push({ g: e.g, all: e.items, items: items, hit: hit });
    });
    return out;
  }

  /* 同じ名前で始まる商品名が、ちがうランクにまたがるか（リンデロン・デルモゾールなど）。
     またがるときだけ、ランクごとの商品名を返す（ランクの記載がないものは、またがる数に入れない） */
  function sameNameRanks(q, results) {
    const ts = terms(q);
    if (ts.length !== 1 || ts[0].length < 3) return [];
    const t = ts[0];
    const by = {};
    results.forEach(function (r) {
      r.g.brands.concat((r.g.former || []).map(function (f) { return f + '（以前の商品名）'; })).forEach(function (b) {
        if (norm(b).indexOf(t) !== 0) return;
        (by[r.g.rank] = by[r.g.rank] || []);
        if (by[r.g.rank].indexOf(b) < 0) by[r.g.rank].push(b);
      });
    });
    const keys = Object.keys(by).map(Number).sort(function (a, b) { return (a || 9) - (b || 9); });
    return keys.filter(Boolean).length > 1 ? keys.map(function (k) { return { rank: k, brands: by[k] }; }) : [];
  }

  /* ---------------- 製品一覧と供給状況 ----------------
     供給状況アプリが毎日作って公開する一覧（steroid-products.json）を読む。
     形がおかしいとき・手元の控え（products.js）より古いときは使わず、null を返す */
  const KEEP_DAYS = 30;   // 基準日からこの日数を過ぎた供給状況は見せない（更新が止まったときに、古い状態を今の状態と思わせない）
  const MIN_ITEMS = 100;
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  function dayNo(iso) { const a = iso.split('-').map(Number); return Math.round(Date.UTC(a[0], a[1] - 1, a[2]) / 86400000); }
  function isStr(x, max) { return typeof x === 'string' && x.length <= max; }
  function code(x, max) { return Number.isInteger(x) && x >= 0 && x <= max; }

  function readFeed(feed, bundled) {
    if (!feed || feed.v !== 1 || !ISO.test(feed.asOf) || !Array.isArray(feed.items) || feed.asOf < bundled.asOf) return null;
    const seen = {};
    const items = feed.items.filter(function (p) {
      const ok = p && /^[0-9A-Z]{12}$/.test(p.y) && !seen[p.y] && isStr(p.n, 100) && p.n && isStr(p.m, 60) && isStr(p.t, 10) &&
        isStr(p.g, 20) && code(p.s, 2) && code(p.v, 4) && (p.e === undefined || ISO.test(p.e)) &&
        (p.i === undefined || isStr(p.i, 150)) && (p.c === undefined || isStr(p.c, 60));
      if (ok) seen[p.y] = true;
      return ok;
    });
    if (items.length < MIN_ITEMS || items.length !== feed.items.length) return null;
    return { asOf: feed.asOf, items: items };
  }
  function supplyFresh(asOf, todayISO) { return dayNo(todayISO) - dayNo(asOf) <= KEEP_DAYS; }

  const api = { norm: norm, terms: terms, formOf: formOf, build: build, search: search, rankWord: rankWord,
    sameNameRanks: sameNameRanks, readFeed: readFeed, supplyFresh: supplyFresh, KEEP_DAYS: KEEP_DAYS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SteroidCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
