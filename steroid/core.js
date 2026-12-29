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

  /* ---------------- 索引 ---------------- */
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
      const e = byId[p.g];
      if (!e) return;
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

  /* ---------------- 供給状況 ----------------
     products.js は作った日の状態。そこへ、供給状況アプリが公開している「直近の変化」
     （widget-changes.json。約60日分）を重ねて、今の状態にする。
     変化の記録が products.js の日付までさかのぼれないときは、間が抜けるので使わない。 */
  const KEEP_DAYS = 60;   // 通信できないときに、手元の状態を見せてよい日数
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  function dayNo(iso) { const a = iso.split('-').map(Number); return Math.round(Date.UTC(a[0], a[1] - 1, a[2]) / 86400000); }

  function supplyFrom(products, feed, todayISO) {
    const st = {};
    products.items.forEach(function (p) { st[p.y] = { s: p.s, v: p.v }; });
    const base = products.asOf;
    if (feed && feed.v === 1 && ISO.test(feed.date) && ISO.test(feed.from) && Array.isArray(feed.sc) && Array.isArray(feed.vc)) {
      if (feed.date >= base && dayNo(feed.from) <= dayNo(base) + 1) {
        const apply = function (list, key, max) {
          list.filter(function (c) { return Array.isArray(c) && st[c[0]] && ISO.test(c[1]) && c[1] > base && Number.isInteger(c[3]) && c[3] >= 0 && c[3] <= max; })
            .sort(function (a, b) { return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0; })
            .forEach(function (c) { st[c[0]][key] = c[3]; });
        };
        apply(feed.sc, 's', 2);
        apply(feed.vc, 'v', 4);
        return { ok: true, asOf: feed.date, map: st };
      }
      if (feed.date > base) return { ok: false, asOf: base, map: {} };
    }
    const age = dayNo(todayISO) - dayNo(base);
    return age <= KEEP_DAYS ? { ok: true, asOf: base, map: st } : { ok: false, asOf: base, map: {} };
  }

  const api = { norm: norm, terms: terms, formOf: formOf, build: build, search: search, rankWord: rankWord,
    sameNameRanks: sameNameRanks, supplyFrom: supplyFrom, KEEP_DAYS: KEEP_DAYS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SteroidCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
