/* 水剤MIX調製計算  app.js（index.html から分離。Content-Security-Policy で外部・インラインのスクリプトを禁止するため）
   先頭：Service Worker 登録（本体でエラーが起きても登録されるよう先に置く）／続いて本体 */
// Service Worker登録（オフライン起動とPWA化のため）
// file:// で開いた場合は登録できないので、その場合は静かに無視する。
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js').then(function (reg) {

      // 新しいバージョンが見つかったら、有効化された時点で自動リロードする。
      // これをしないと、更新をアップロードしても古い画面が表示され続けることがある。
      reg.addEventListener('updatefound', function () {
        var newWorker = reg.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', function () {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            // 既存のSWがいる状態で新版がインストールされた＝更新あり
            window.location.reload();
          }
        });
      });

      // 起動のたびに更新をチェックする
      reg.update().catch(function () {});

    }).catch(function () {
      /* 登録できなくてもアプリ自体は通常どおり動作する */
    });

    // 制御SWが切り替わったときも一度だけリロード（多重リロード防止付き）
    var reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (reloaded) return;
      reloaded = true;
      window.location.reload();
    });
  });
}

(function(){
  const STORAGE_KEY = 'mixCalcSettings_v2';
  const DEFAULT_SUGGESTIONS = ['アスベリン','ムコダイン','ムコソルバン','カロナール','ホクナリン','メジコン','ペリアクチン','アレジオン','ザイザル','クラリチン'];

  // ---------- 薬剤鑑査マスタ ----------
  // 薬剤名（候補リストの表記と一致させる）ごとに用量ルールを定義。
  // type: 'weight' … mg/kg/day等の体重換算ルール（製剤濃度と基準量から適正体重を逆算し、実体重と比較）
  // type: 'age'    … 年齢区分ごとに1回量・1日回数が決まっているルール
  // これは出荷時デフォルト。実際に参照するのはdrugAuditRules（下でlocalStorageの内容とマージ）。
  const DEFAULT_DRUG_AUDIT_RULES = {
    'ムコダイン': {
      type: 'weight',
      genericName: 'カルボシステイン',
      concentration: 50,      // mg/ml（製剤濃度）
      dosePerKgPerDay: 30,    // mg/kg/day（基準用量）
      toleranceKg: 5          // 適正体重との許容ズレ幅（±kg）
    },
    'ザイザル': {
      type: 'age',
      genericName: 'レボセチリジン',
      bands: [
        { minAge: 0.5, maxAge: 1,  label: '6ヵ月以上1歳未満', perDoseMl: 2.5, timesPerDay: 1 },
        { minAge: 1,   maxAge: 7,  label: '1歳以上7歳未満',   perDoseMl: 2.5, timesPerDay: 2 },
        { minAge: 7,   maxAge: 15, label: '7歳以上15歳未満',  perDoseMl: 5,   timesPerDay: 2 }
      ]
    }
  };

  // mlPerKgPerDayはgetterではなく関数として計算する（localStorageのJSON化でgetterは失われるため）
  function mlPerKgPerDayOf(rule){
    return rule.dosePerKgPerDay / rule.concentration;
  }

  // 体重換算の許容：処方の体重あたり量が添付文書の範囲を ±TOL_PCT% を超えて外れたら注意。
  // 剤形変更換算の用量チェック（下限×0.9〜上限×1.1）と同じ基準。
  // 0.1mL・0.1g 単位の計量で注意が出ないよう、体重換算の幅には最低 ±0.5kg を持たせる。
  const TOL_PCT_DEFAULT = 10;
  const TOL_MIN_KG = 0.5;
  function doseRangeOf(rule){
    if(rule.doseMin > 0) return { min: rule.doseMin, max: (rule.doseMax > 0 ? rule.doseMax : rule.doseMin) };
    return { min: rule.dosePerKgPerDay, max: rule.dosePerKgPerDay };   // 旧形式（単一値）
  }
  function weightWindow(amountMl, conc, dMin, dMax, pct, dHard){
    const mg = amountMl * conc, p = pct / 100;
    const lo = mg / dMax, hi = mg / dMin;                       // 範囲どおりなら何kg相当か
    const top = (dHard > dMax) ? dHard : dMax;                  // 最高量（例：重症時）があればそこまで許容
    return {
      lo, hi,
      allowLo: Math.min(mg / (top * (1 + p)), lo - TOL_MIN_KG),
      allowHi: Math.max(mg / (dMin * (1 - p)), hi + TOL_MIN_KG)
    };
  }
  // 上限（成人量など）と製剤の対象年齢（共通マスタの maxDay・maxDose・maxNote、forms[].ageMin・ageMax）
  function capInfoOf(d){
    const maxDay = (d.maxDay > 0) ? d.maxDay : null, maxDose = (d.maxDose > 0) ? d.maxDose : null;
    if(!maxDay && !maxDose) return null;
    return { maxDay, maxDose, note: (typeof d.maxNote === 'string') ? d.maxNote.slice(0, 120) : '' };
  }
  function formAgeOf(f){
    const a0 = (typeof f.ageMin === 'number' && f.ageMin >= 0) ? f.ageMin : null;
    const a1 = (typeof f.ageMax === 'number' && f.ageMax > 0 && (a0 === null || f.ageMax > a0)) ? f.ageMax : null;
    return (a0 === null && a1 === null) ? null : { min: a0, max: a1 };
  }
  function ageText(y){ return y < 1 ? `${Math.round(y * 12)}ヵ月` : `${formatNum(y)}歳`; }
  function formAgeText(fa){
    if(!fa) return '';
    if(fa.min !== null && fa.min >= 15) return '成人用（添付文書に小児の用法なし）';
    if(fa.max === null) return `${ageText(fa.min)}以上`;
    return (fa.min ? `${ageText(fa.min)}以上` : '') + `${ageText(fa.max)}未満`;
  }
  function capText(cap, k, u){
    const a = [];
    if(cap.maxDose) a.push(`1回${formatNum(cap.maxDose * k)}${u}`);
    if(cap.maxDay) a.push(`1日${formatNum(cap.maxDay * k)}${u}`);
    return a.join('・') + (cap.note ? `［${cap.note}］` : '');
  }
  function kgRangeText(lo, hi){
    return Math.abs(hi - lo) < 0.05 ? `${formatNum(lo)}kg` : `${formatNum(lo)}〜${formatNum(hi)}kg`;
  }
  function doseRangeText(dMin, dMax, k, u){
    return dMin === dMax ? `${formatNum(dMin * k)}${u}` : `${formatNum(dMin * k)}〜${formatNum(dMax * k)}${u}`;
  }

  const RULES_STORAGE_KEY = 'mixCalcDrugRules_v1';

  function loadCustomRules(){
    try{
      const raw = localStorage.getItem(RULES_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    }catch(e){ return null; }
  }
  function persistRules(){
    try{
      localStorage.setItem(RULES_STORAGE_KEY, JSON.stringify(drugAuditRules));
    }catch(e){ /* ignore */ }
  }

  // 実際に参照する鑑査ルール本体。保存済みがあればそれを使い、なければデフォルトから複製。
  let drugAuditRules = loadCustomRules() || JSON.parse(JSON.stringify(DEFAULT_DRUG_AUDIT_RULES));

  function loadSaved(){
    try{
      const raw = localStorage.getItem(STORAGE_KEY);
      if(!raw) return {};
      return JSON.parse(raw) || {};
    }catch(e){ return {}; }
  }
  function persist(){
    try{
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        round: state.round,
        suggestions: NAME_SUGGESTIONS
      }));
    }catch(e){ /* ignore */ }
  }

  const saved = loadSaved();

  const state = {
    div: 3,
    days: 7,
    prn: false,                 // 頓用モード（分1固定・日数を「回数」として扱う。計算式は同じ）
    round: (typeof saved.round === 'number') ? saved.round : 0.5,
    drugs: [
      {name:'', perDay: null},
      {name:'', perDay: null}
    ]
  };

  // 患者情報（年齢・体重）。Rpタブを切り替えても共有される、患者単位の値。
  const patient = {
    age: null,       // 歳（内部は常にこの単位で保持）
    weight: null,    // kg
    ageUnit: 'year'  // 表示単位: 'year' | 'month'（入力欄の見た目だけを切り替える）
  };

  function freshRpState(){
    return {
      div: 3,
      days: 7,
      prn: state.prn,           // 頓用モードは次のRpにも引き継ぐ
      round: state.round, // 丸め幅は施設の運用に近いので前のRpの設定を引き継ぐ
      drugs: [
        {name:'', perDay: null},
        {name:'', perDay: null}
      ]
    };
  }

  function cloneRpState(s){
    return {
      div: s.div,
      days: s.days,
      prn: !!s.prn,
      round: s.round,
      drugs: s.drugs.map(d=>({name:d.name, perDay:d.perDay}))
    };
  }

  function rpHasContent(s){
    return s.drugs.some(d => d.perDay != null && !isNaN(d.perDay) && d.perDay > 0);
  }

  // Rp（処方）リスト。各要素は独立した調製内容のスナップショット。
  let rpList = [ cloneRpState(state) ];
  let activeRpIndex = 0;

  /* ===================================================================
     入力中の内容（全Rp・年齢・体重）を端末に保存し、閉じても再読込しても復元する。
     「クリア」を押したときだけ消える。
     =================================================================== */
  const SESSION_KEY = 'mixCalcSession_v1';
  let sessionReady = false;   // 復元が終わるまでは保存しない（初期値で上書きしないため）

  function saveSession(){
    if(!sessionReady) return;
    try{
      rpList[activeRpIndex] = cloneRpState(state);
      localStorage.setItem(SESSION_KEY, JSON.stringify({
        v: 1,
        savedAt: new Date().toISOString(),
        rpList: rpList,
        activeRpIndex: activeRpIndex,
        patient: {age: patient.age, weight: patient.weight, ageUnit: patient.ageUnit}
      }));
    }catch(e){ /* 保存できなくても計算は続けられる */ }
  }

  function validRp(r){
    if(!r || !Array.isArray(r.drugs)) return null;
    const n = (v, d)=> (typeof v === 'number' && isFinite(v) && v > 0) ? v : d;
    const drugs = r.drugs.map(d=>({
      name: (d && typeof d.name === 'string') ? d.name : '',
      perDay: (d && typeof d.perDay === 'number' && isFinite(d.perDay)) ? d.perDay : null
    }));
    while(drugs.length < 2) drugs.push({name:'', perDay:null});
    return {div: n(r.div, 3), days: n(r.days, 7), prn: !!r.prn, round: n(r.round, state.round), drugs: drugs};
  }

  (function restoreSession(){
    let o = null;
    try{ o = JSON.parse(localStorage.getItem(SESSION_KEY)); }catch(e){}
    if(o && Array.isArray(o.rpList) && o.rpList.length){
      const list = o.rpList.map(validRp).filter(Boolean);
      if(list.length){
        rpList = list;
        activeRpIndex = Math.min(Math.max(0, o.activeRpIndex|0), list.length - 1);
        const a = cloneRpState(rpList[activeRpIndex]);
        state.div = a.div; state.days = a.days; state.prn = !!a.prn; state.round = a.round; state.drugs = a.drugs;
      }
      if(o.patient){
        const num = v => (typeof v === 'number' && isFinite(v)) ? v : null;
        patient.age = num(o.patient.age);
        patient.weight = num(o.patient.weight);
        patient.ageUnit = (o.patient.ageUnit === 'month') ? 'month' : 'year';
      }
    }
  })();

  // 閉じる・別アプリに切り替える直前にも念のため保存
  window.addEventListener('pagehide', saveSession);
  document.addEventListener('visibilitychange', ()=>{
    if(document.visibilityState === 'hidden') saveSession();
  });

  let NAME_SUGGESTIONS = (Array.isArray(saved.suggestions) && saved.suggestions.length > 0)
    ? saved.suggestions.slice()
    : DEFAULT_SUGGESTIONS.slice();

  /* ===================================================================
     共通薬剤マスタ（剤形変更換算アプリと共有）
     localStorage はオリジン単位で共有されるため、同じドメインに置いた
     /dfconv/ と /mix/ は同じキーのデータを参照できる。
     マスタの編集は剤形変更換算アプリ側で行い、こちらは読むだけ。
     =================================================================== */
  const SHARED_MASTER_KEY = 'calcTool.drugMaster.v1';
  let sharedMaster = null;

  function loadSharedMaster(){
    try{
      const raw = localStorage.getItem(SHARED_MASTER_KEY);
      if(raw){
        const o = JSON.parse(raw);
        if(o && Array.isArray(o.drugs) && o.drugs.length) return o;
      }
    }catch(e){}
    return null;
  }

  // 共通マスタ → このアプリの鑑査ルール・候補薬剤名に変換（水剤の剤形のみ対象）
  function applySharedMaster(m){
    if(!m || !Array.isArray(m.drugs) || !m.drugs.length) return false;
    sharedMaster = m;
    const rules = {}, names = [];
    const adopted = Array.isArray(m.adopted) ? m.adopted : [];
    m.drugs.forEach(d=>{
      (d.forms||[]).forEach(f=>{
        if(f.t !== 'liquid') return;             // 水剤のみ
        // 採用品が設定されていれば、候補はその製剤だけに絞る（鑑査ルールは全製剤ぶん作る）
        if(names.indexOf(f.n) < 0 && (!adopted.length || adopted.indexOf(f.n) >= 0)) names.push(f.n);
        const ageNot = Array.isArray(d.ageNotFor) ? d.ageNotFor : [];
        // 体重あたり量を当てはめない製剤（例：ヘマンジオルは乳児血管腫の別の用量）
        const wNot = Array.isArray(d.weightNotFor) && d.weightNotFor.indexOf(f.n) >= 0;
        const fa = formAgeOf(f), cap = capInfoOf(d);
        // ○歳未満は体重あたり、それ以上は年齢区分（例：プロカテロール 6歳未満 1回1.25μg/kg）
        let weightBelow = null;
        if(d.weightAgeMax > 0 && d.dmin > 0 && !wNot){
          const ug = (d.uf > 0 && d.uf < 1);
          const k = ug ? 1 / d.uf : 1, u = ug ? 'μg' : 'mg';
          const dmax = (d.dmax > 0) ? d.dmax : d.dmin;
          weightBelow = {
            ageMax: d.weightAgeMax,
            basis: d.dbasis === 'dose' ? 'dose' : 'day',
            mlPerKgMin: d.dmin / f.s, mlPerKgMax: dmax / f.s,
            doseMin: d.dmin, doseMax: dmax, conc: f.s,
            tolPct: (d.tolerancePct > 0) ? d.tolerancePct : TOL_PCT_DEFAULT,
            cap, unitK: k, unit: u,
            doseText: (d.dmin === dmax ? formatNum(d.dmin * k) : formatNum(d.dmin * k) + '〜' + formatNum(dmax * k)) + u + '/kg' +
                      (d.dbasis === 'dose' ? '/回' : '/日') + '（' +
                      (d.dmin === dmax ? formatNum(d.dmin / f.s) : formatNum(d.dmin / f.s) + '〜' + formatNum(dmax / f.s)) + 'ml/kg' +
                      (d.dbasis === 'dose' ? '/回' : '/日') + '）'
          };
        }
        if(Array.isArray(d.ageBands) && d.ageBands.length && ageNot.indexOf(f.n) < 0){
          rules[f.n] = {
            weightBelow: weightBelow,
            type: 'age',
            genericName: d.name,
            formAge: fa,
            bands: d.ageBands.filter(b=>b && isFinite(b.a0)).map(b=>{
              const base = {
                minAge: b.a0,
                maxAge: (b.a1 === null || b.a1 === undefined) ? 999 : b.a1,
                label: b.label || ''
              };
              if(b.dayMin > 0 && b.dayMax >= b.dayMin){
                // 1日量の幅（アスベリン型）：1日の成分量の下限〜上限、分割回数は任意
                base.range = true;
                base.minPerDayMl = Math.round((b.dayMin / f.s) * 100) / 100;
                base.maxPerDayMl = Math.round((b.dayMax / f.s) * 100) / 100;
                base.timesPerDay = (b.times > 0) ? b.times : null;
              } else {
                base.perDoseMl = Math.round((b.mg / f.s) * 100) / 100;
                base.timesPerDay = b.times;
              }
              return base;
            })
          };
        } else if(d.dmin !== undefined && !wNot){
          rules[f.n] = {
            type: 'weight',
            // 'dose' = mg/kg/回 基準（カロナール等の頓用薬）。1回量で鑑査する
            basis: (d.dbasis === 'dose') ? 'dose' : 'day',
            maxDose: (cap && cap.maxDose) ? cap.maxDose : null,
            genericName: d.name,
            formAge: fa,
            maxDay: (cap && cap.maxDay) ? cap.maxDay : null,
            maxNote: cap ? cap.note : '',
            dlimit: (d.dlimit > 0) ? d.dlimit : null,
            concentration: f.s,
            doseMin: d.dmin,
            doseMax: (d.dmax !== undefined) ? d.dmax : d.dmin,
            dosePerKgPerDay: (d.dmin + ((d.dmax !== undefined) ? d.dmax : d.dmin)) / 2,   // 表示用（旧形式との互換）
            unitK: (d.uf > 0 && d.uf < 1) ? 1 / d.uf : 1,
            unit: (d.uf > 0 && d.uf < 1) ? 'μg' : 'mg',
            tolPct: (d.tolerancePct > 0) ? d.tolerancePct : TOL_PCT_DEFAULT
          };
        }
        // mg/kg/回 基準（頓用薬）は basis:'dose' として1回量で鑑査する
      });
    });
    drugAuditRules = rules;
    NAME_SUGGESTIONS = names;
    return true;
  }

  applySharedMaster(loadSharedMaster());

  /* ===== 候補チップ：よく使う順＋入力での絞り込み ===== */
  const RECENT_KEY = 'mixCalcRecentNames_v1';
  let recentNames = [];
  try{ const r = JSON.parse(localStorage.getItem(RECENT_KEY)); if(Array.isArray(r)) recentNames = r; }catch(e){}

  function noteRecent(n){
    if(!n) return;
    recentNames = [n].concat(recentNames.filter(x=>x!==n)).slice(0,12);
    try{ localStorage.setItem(RECENT_KEY, JSON.stringify(recentNames)); }catch(e){}
  }
  function normName(s){
    return (s||'').toLowerCase()
      .replace(/[\u30a1-\u30f6]/g, c=>String.fromCharCode(c.charCodeAt(0)-0x60))
      .replace(/[\s・ー－―‐]/g, '');
  }
  const CHIP_LIMIT = 8;

  function chipsFor(drug, showAll){
    const base = NAME_SUGGESTIONS;
    const q = normName(drug.name);
    let list, filtered = false;
    if(q && base.indexOf(drug.name) < 0){
      list = base.filter(n=>normName(n).indexOf(q) >= 0);
      filtered = true;
    }else if(showAll){
      list = base.slice();
    }else{
      list = recentNames.filter(n=>base.indexOf(n) >= 0).slice(0, CHIP_LIMIT);
      if(!list.length) list = base.slice(0, CHIP_LIMIT);
      if(drug.name && base.indexOf(drug.name) >= 0 && list.indexOf(drug.name) < 0) list.unshift(drug.name);
    }
    return {list: list.slice(0, 80), filtered: filtered,
            more: !showAll && !filtered && list.length < base.length};
  }

  function renderChips(card, drug){
    const host = card.querySelector('.name-chips');
    if(!host) return;
    const showAll = host.dataset.all === '1';
    const r = chipsFor(drug, showAll);
    let h = r.list.map(n=>
      `<span class="name-chip${drug.name===n?' active':''}" data-name="${escapeHtml(n)}">${escapeHtml(n)}</span>`
    ).join('');
    if(!r.list.length) h = '<span class="name-chips-empty">候補に該当なし（そのまま手入力できます）</span>';
    if(r.more)  h += `<span class="name-chip more" data-more="1">すべて ${NAME_SUGGESTIONS.length}件</span>`;
    if(showAll) h += '<span class="name-chip more" data-more="0">閉じる</span>';
    host.innerHTML = h;

    const nameInput = card.querySelector('.drug-name-input');
    const nameWrap  = card.querySelector('.name-field-wrap');
    host.querySelectorAll('.name-chip[data-name]').forEach(chip=>{
      chip.addEventListener('click', ()=>{
        const name = chip.dataset.name;
        drug.name = (drug.name === name) ? '' : name;
        if(drug.name) noteRecent(drug.name);
        nameInput.value = drug.name;
        nameWrap.classList.toggle('has-value', !!drug.name);
        host.dataset.all = '';
        renderChips(card, drug);
        syncActiveRpSnapshot();
        updateDrugCardDisplays();
      });
    });
    host.querySelectorAll('.name-chip[data-more]').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        host.dataset.all = btn.dataset.more === '1' ? '1' : '';
        renderChips(card, drug);
      });
    });
  }

  // ---------- 画面の自動スクロール ----------
  // 結果や候補は画面の下にあることが多いので、確定したらそこまで運ぶ
  function smoothScrollTo(el, offset){
    if(!el || typeof el.getBoundingClientRect !== 'function') return;
    if(typeof window.scrollTo !== 'function') return;
    const r = el.getBoundingClientRect();
    const y = r.top + (window.pageYOffset || window.scrollY || 0) - (offset || 12);
    try{ window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' }); }
    catch(e){ window.scrollTo(0, Math.max(0, y)); }
  }
  function scrollToResult(){
    const el = document.getElementById('resultArea');
    if(!el || !el.innerHTML.trim()) return;   // 結果がまだ無いときは動かさない
    smoothScrollTo(el, 12);
  }
  function scrollToVoice(){
    smoothScrollTo(document.getElementById('voiceCard'), 12);
  }

  // ---------- 頓用モード ----------
  // 頓用（1回量×回数）は「分1 × 回数」と計算式が完全に一致するため、
  // 計算には手を入れず、分1固定＋表示の単位だけを「回」に切り替える。
  function dayUnit(){ return state.prn ? '回' : '日'; }
  function voiceModeText(c, prn){ return (prn && c.div === 1) ? '頓用' : '分' + c.div; }
  function voiceDayUnit(c, prn){ return (prn && c.div === 1) ? '回' : '日'; }

  function syncPrnUI(){
    const btn = document.getElementById('prnChip');
    if(btn) btn.classList.toggle('active', !!state.prn);
    const title = document.getElementById('dayGroupTitle');
    if(title) title.textContent = state.prn ? '回数' : '日数';
    const dc = document.getElementById('dayChips');
    if(dc){
      dc.querySelectorAll('.chip').forEach(c=>{
        const v = c.dataset.val;
        if(v) c.textContent = v + dayUnit();
      });
    }
  }

  // ---------- チップ共通ハンドラ ----------
  function setupChipGroup(containerId, customInputId, onSelect, initVal){
    const container = document.getElementById(containerId);
    const customInput = document.getElementById(customInputId);
    const chips = Array.from(container.querySelectorAll('.chip'));

    customInput.addEventListener('focus', ()=>{
      requestAnimationFrame(()=>customInput.select());
    });

    function selectValue(val, fromCustom){
      chips.forEach(c=>{
        const cv = parseFloat(c.dataset.val);
        c.classList.toggle('active', !fromCustom && cv === val);
      });
      if(fromCustom){
        chips.forEach(c=>c.classList.remove('active'));
      } else {
        customInput.value = '';
      }
      onSelect(val);
    }

    chips.forEach(chip=>{
      chip.addEventListener('click', ()=>{
        const val = parseFloat(chip.dataset.val);
        selectValue(val, false);
      });
    });

    customInput.addEventListener('input', ()=>{
      const val = parseFloat(customInput.value);
      if(!isNaN(val) && val > 0){
        selectValue(val, true);
      }
    });

    return {selectValue};
  }

  const divGroup = setupChipGroup('divChips','divCustom', (v)=>{ state.div = v; state.prn = false; syncPrnUI(); render(); });
  const dayGroup = setupChipGroup('dayChips','dayCustom', (v)=>{ state.days = v; render(); });
  const roundGroup = setupChipGroup('roundChips','roundCustom', (v)=>{ state.round = v; persist(); render(); });

  // 「頓用」：分1に固定し、日数欄を回数として扱う（タップ数は分1を押すのと同じ）
  const prnChip = document.getElementById('prnChip');
  if(prnChip){
    prnChip.addEventListener('click', ()=>{
      state.prn = !state.prn;
      if(state.prn){
        state.div = 1;
        syncChipUI('divChips','divCustom', 1);
      }
      syncPrnUI();
      syncActiveRpSnapshot();
      render();
    });
  }

  // チップ群のUIを値に合わせて更新（プリセット外の値ならカスタム欄に表示）
  function syncChipUI(containerId, customInputId, val){
    const container = document.getElementById(containerId);
    const customInput = document.getElementById(customInputId);
    const chips = Array.from(container.querySelectorAll('.chip'));
    const matched = chips.find(c => parseFloat(c.dataset.val) === val);
    if(matched){
      chips.forEach(c=>c.classList.toggle('active', c===matched));
      customInput.value = '';
    } else {
      chips.forEach(c=>c.classList.remove('active'));
      customInput.value = val;
    }
  }

  // 保存されていた丸め幅・分割・日数を反映
  syncChipUI('roundChips','roundCustom', state.round);
  syncPrnUI();
  syncChipUI('divChips','divCustom', state.div);
  syncChipUI('dayChips','dayCustom', state.days);

  // ---------- 患者情報（年齢・体重） ----------
  const patientAgeInput = document.getElementById('patientAge');
  const patientWeightInput = document.getElementById('patientWeight');
  const ageUnitToggle = document.getElementById('ageUnitToggle');

  attachSelectOnFocus(patientAgeInput);
  attachSelectOnFocus(patientWeightInput);

  // 復元した年齢・体重を入力欄に表示
  function syncPatientUI(){
    ageUnitToggle.querySelectorAll('.age-unit-btn').forEach(b=>{
      b.classList.toggle('active', b.dataset.unit === patient.ageUnit);
    });
    patientAgeInput.value = (patient.age != null)
      ? formatNum(patient.ageUnit === 'month' ? patient.age * 12 : patient.age) : '';
    patientWeightInput.value = (patient.weight != null) ? formatNum(patient.weight) : '';
  }
  syncPatientUI();

  // 年齢入力欄は表示単位（歳／ヶ月）に応じて値を解釈する。内部(patient.age)は常に「歳」で保持。
  patientAgeInput.addEventListener('input', (e)=>{
    const v = parseFloat(e.target.value);
    if(isNaN(v)){
      patient.age = null;
    } else {
      patient.age = (patient.ageUnit === 'month') ? (v / 12) : v;
    }
    saveSession();
    updateDrugCardDisplays(); // 薬剤カード内のタイムライン（該当区分マーカー）にも反映
    renderResult();
  });
  patientWeightInput.addEventListener('input', (e)=>{
    const v = parseFloat(e.target.value);
    patient.weight = isNaN(v) ? null : v;
    saveSession();
    updateDrugCardDisplays(); // 体重換算表示にも反映
    renderResult();
  });

  // 歳／ヶ月の表示切り替え。数値の意味は変えず、入力欄に出す表示だけを変換する。
  ageUnitToggle.querySelectorAll('.age-unit-btn').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const unit = btn.dataset.unit;
      if(unit === patient.ageUnit) return;
      patient.ageUnit = unit;
      ageUnitToggle.querySelectorAll('.age-unit-btn').forEach(b=>{
        b.classList.toggle('active', b.dataset.unit === unit);
      });
      // 入力欄の表示値を新しい単位に合わせて更新
      if(patient.age != null && !isNaN(patient.age)){
        const displayVal = (unit === 'month') ? (patient.age * 12) : patient.age;
        patientAgeInput.value = formatNum(displayVal);
      }
      saveSession();
      updateDrugCardDisplays();
      renderResult();
    });
  });

  // タップで即・数値上書きできるよう全選択
  function attachSelectOnFocus(input){
    input.addEventListener('focus', ()=>{
      // わずかに遅延させてOS側のフォーカス処理と競合しないようにする
      requestAnimationFrame(()=>input.select());
    });
  }

  // 現在のstateを、開いているRpのスナップショットへ反映し、Rpタブの表示（完了ドット等）を更新
  function syncActiveRpSnapshot(){
    rpList[activeRpIndex] = cloneRpState(state);
    if(typeof renderRpTabs === 'function'){ renderRpTabs(); }
    saveSession();
  }

  // ---------- 薬剤カード描画 ----------
  const drugListEl = document.getElementById('drugList');
  const addDrugBtn = document.getElementById('addDrugBtn');

  // 薬剤カード内に表示する「用量根拠」の短い行を生成（体重・年齢が入力されている場合のみ）
  // 詳しい鑑査OK/NG判定は結果パネル側のauditDrugで行うため、ここは参考情報の表示のみ。
  function buildDoseRefLines(name, perDayMl){
    const rule = drugAuditRules[name];
    if(!rule) return null;

    // 判定ロジックは結果パネル側のauditDrugと共通化（二重実装を避ける）
    const auditResult = auditDrug(name, perDayMl);
    const isWarn = auditResult ? !auditResult.ok : false;

    if(rule.type === 'weight'){
      const byDose = rule.basis === 'dose';
      const per = byDose ? '回' : 'day';
      const r = doseRangeOf(rule), k = rule.unitK || 1, u = rule.unit || 'mg';
      const refLine = `添文：${doseRangeText(r.min, r.max, k, u)}/kg/${per}（製剤${formatNum(rule.concentration * k)}${u}/ml＝${doseRangeText(r.min / rule.concentration, r.max / rule.concentration, 1, '')}ml/kg/${per}）` +
        (byDose
          ? (rule.maxDose > 0 ? `・上限1回${formatNum(rule.maxDose * k)}${u}` : '') + (rule.maxDay > 0 ? `・上限1日${formatNum(rule.maxDay * k)}${u}` : '')
          : (rule.maxDay > 0 ? `・上限1日${formatNum(rule.maxDay * k)}${u}（${formatNum(rule.maxDay / rule.concentration)}ml）` : ''));
      if(perDayMl == null || isNaN(perDayMl) || perDayMl <= 0){
        return { refLine, calcLine: null, isWarn: false };
      }
      const amount = byDose ? (state.div > 0 ? perDayMl / state.div : null) : perDayMl;
      if(amount == null || !(amount > 0)) return { refLine, calcLine: null, isWarn: false };
      const w = weightWindow(amount, rule.concentration, r.min, r.max, rule.tolPct || TOL_PCT_DEFAULT);
      return { refLine, calcLine: `体重換算 ${kgRangeText(w.lo, w.hi)}相当${byDose ? `（1回${formatNum(amount)}ml）` : ''}`, isWarn };
    }

    if(rule.type === 'age'){
      if(patient.age == null || isNaN(patient.age)){
        return {
          refLine: '添文：年齢により1回量・回数が異なります（下記タイムライン参照）',
          calcLine: null,
          isWarn: false,
          timeline: { bands: rule.bands, currentAge: null }
        };
      }
      if(rule.weightBelow && patient.age < rule.weightBelow.ageMax){
        const wb = rule.weightBelow;
        const c = weightBelowCalc(wb, perDayMl);
        const per = wb.basis === 'dose' ? '1回' : '1日';
        return {
          refLine: `添文：${formatNum(wb.ageMax)}歳未満は体重あたり ${wb.doseText}`,
          calcLine: c ? `体重換算 ${formatNum(c.lo)}${Math.abs(c.hi - c.lo) < 0.05 ? '' : '〜' + formatNum(c.hi)}kg相当（${per}${formatNum(c.amount)}ml）` : null,
          isWarn,
          timeline: { bands: rule.bands, currentAge: patient.age }
        };
      }
      const band = rule.bands.find(b => patient.age >= b.minAge && patient.age < b.maxAge);
      const calcLine = band
        ? `該当区分：${band.label}（${bandDoseText(band)}）`
        : `年齢${formatNum(patient.age)}歳は適応区分外`;
      return {
        refLine: '添文：年齢により1回量・回数が異なります（下記タイムライン参照）',
        calcLine,
        isWarn,
        timeline: { bands: rule.bands, currentAge: patient.age }
      };
    }

    return null;
  }

  // 区分の規定用量の文言（1回量型 / 1日量の幅型）
  function bandDoseText(b){
    if(b.range){
      return `1日${formatNum(b.minPerDayMl)}〜${formatNum(b.maxPerDayMl)}ml` + (b.timesPerDay ? `（分${b.timesPerDay}）` : '');
    }
    return `1回${formatNum(b.perDoseMl)}mlを1日${b.timesPerDay}回`;
  }

  // 年齢区分ベースの薬剤について、期間ごとの用量をタイムラインとして描画するHTMLを生成。
  // 添付文書の年齢区分ラベル（label）はそのまま正確な文言で表示する（略記・言い換えはしない）。
  // 横並びだと正式文言が収まりきらず画面幅からはみ出すため、区分ごとに1行の縦積みで表示する。
  function buildTimelineHtml(timeline){
    if(!timeline || !timeline.bands || timeline.bands.length === 0) return '';
    const bands = timeline.bands;

    const bandsHtml = bands.map(b=>{
      const isCurrent = timeline.currentAge != null && timeline.currentAge >= b.minAge && timeline.currentAge < b.maxAge;
      const doseHtml = b.range
        ? `${bandDoseText(b)}`
        : `1回${formatNum(b.perDoseMl)}mlを1日${b.timesPerDay}回<span class="tb-perday">（${formatNum(b.perDoseMl * b.timesPerDay)}ml/day）</span>`;
      return `<div class="timeline-band${isCurrent ? ' current' : ''}">
        <span class="tb-age">${escapeHtml(b.label)}</span>
        <span class="tb-dose">${doseHtml}</span>
      </div>`;
    }).join('');

    return `<div class="dose-timeline">
      <div class="timeline-track">${bandsHtml}</div>
    </div>`;
  }

  function renderDrugCards(){
    // フォーカス位置を保存（再描画でフォーカスが飛ばないように）
    const activeEl = document.activeElement;
    let restoreInfo = null;
    if(activeEl && activeEl.classList && activeEl.classList.contains('perday-input')){
      const allInputs = Array.from(drugListEl.querySelectorAll('.perday-input'));
      const idxOfActive = allInputs.indexOf(activeEl);
      if(idxOfActive !== -1){
        restoreInfo = {
          type:'perday',
          idx: idxOfActive,
          selStart: activeEl.selectionStart,
          selEnd: activeEl.selectionEnd
        };
      }
    }

    drugListEl.innerHTML = '';
    state.drugs.forEach((drug, idx)=>{
      const card = document.createElement('div');
      const isEmpty = drug.perDay == null || isNaN(drug.perDay) || drug.perDay === 0;
      card.className = 'drug-card' + (isEmpty ? ' is-empty' : '');
      card.dataset.idx = idx;

      card.innerHTML = `
        <div class="drug-head">
          <span class="drug-index">${idx+1}</span>
          <div class="name-field-wrap${drug.name ? ' has-value' : ''}">
            <input class="drug-name-input" type="text" placeholder="薬剤名を入力（任意）" value="${escapeHtml(drug.name)}">
            <button class="clear-name-btn" type="button" title="薬剤名をクリア">✕</button>
          </div>
          <span class="empty-tag" style="${isEmpty ? '' : 'display:none;'}">未入力（対象外）</span>
        </div>
        ${state.drugs.length > 1 ? '<button class="remove-btn" type="button" title="このカードを削除">✕</button>' : ''}
        <div class="name-chips"></div>
        <div class="dose-row">
          <div class="dose-field">
            <label>${state.prn ? '1回量' : '1日量'}</label>
            <input type="number" inputmode="decimal" class="perday-input" min="0" step="0.1" value="${drug.perDay != null ? drug.perDay : ''}" placeholder="0">
            <span class="unit-suffix">ml</span>
          </div>
          <span class="arrow">→ ×${state.days}${dayUnit()} →</span>
          <span class="total-badge"></span>
        </div>
        <div class="dose-ref-slot"></div>
      `;

      // イベント: 薬剤名
      const nameInput = card.querySelector('.drug-name-input');
      const nameWrap = card.querySelector('.name-field-wrap');
      nameInput.addEventListener('input', (e)=>{
        drug.name = e.target.value;
        nameWrap.classList.toggle('has-value', !!drug.name);
        renderChips(card, drug);                 // 入力で候補を絞り込む
        syncActiveRpSnapshot();
        updateDrugCardDisplays(); // 薬剤名変更で用量根拠(添文)が変わるため
      });

      // イベント: 薬剤名クリア（カードはそのまま残し、名前欄だけ空にする）
      const clearNameBtn = card.querySelector('.clear-name-btn');
      clearNameBtn.addEventListener('click', ()=>{
        drug.name = '';
        nameInput.value = '';
        nameWrap.classList.remove('has-value');
        renderChips(card, drug);
        syncActiveRpSnapshot();
        updateDrugCardDisplays();
        nameInput.focus();
      });

      renderChips(card, drug);   // 候補チップ（よく使う順・入力で絞り込み）

      // イベント: 1日量
      // DOM要素（inputそのもの）は再生成せず、合計表示などのテキストだけをその場で更新する。
      // モバイルの数値キーボードで小数点以下を入力中にinnerHTMLで作り直すと、
      // 入力途中の値（例: "2.5"の".5"部分）が反映されないことがあるため。
      const perdayInput = card.querySelector('.perday-input');
      attachSelectOnFocus(perdayInput);
      perdayInput.addEventListener('input', (e)=>{
        const v = parseFloat(e.target.value);
        drug.perDay = isNaN(v) ? null : v;
        updateDrugCardDisplays();
        renderResult();
        syncActiveRpSnapshot();
      });

      // イベント: 削除
      const removeBtn = card.querySelector('.remove-btn');
      if(removeBtn){
        removeBtn.addEventListener('click', ()=>{
          state.drugs.splice(idx,1);
          renderDrugCards();
          renderResult();
          syncActiveRpSnapshot();
        });
      }

      drugListEl.appendChild(card);
    });

    updateDrugCardDisplays();

    // フォーカスを復元
    if(restoreInfo && restoreInfo.type === 'perday'){
      const allInputs = Array.from(drugListEl.querySelectorAll('.perday-input'));
      const target = allInputs[restoreInfo.idx];
      if(target){
        target.focus();
        try{ target.setSelectionRange(restoreInfo.selStart, restoreInfo.selEnd); }catch(e){/* number入力型は非対応の場合あり */}
      }
    }
  }

  // 各薬剤カードの「1日量×日数分」「未入力タグ」「用量根拠（添文）」表示だけを更新する。
  // input要素そのものは触らないため、入力中の値やカーソル位置、IME状態を壊さない。
  // ここは各薬剤単独の量を表示する（累積量は結果パネル側の調製手順でのみ表示する）。
  function updateDrugCardDisplays(){
    const cards = Array.from(drugListEl.querySelectorAll('.drug-card'));
    cards.forEach((card, idx)=>{
      const drug = state.drugs[idx];
      if(!drug) return;
      const isEmpty = drug.perDay == null || isNaN(drug.perDay) || drug.perDay === 0;
      card.classList.toggle('is-empty', isEmpty);

      const emptyTag = card.querySelector('.empty-tag');
      if(emptyTag) emptyTag.style.display = isEmpty ? '' : 'none';

      const nameWrap = card.querySelector('.name-field-wrap');
      if(nameWrap) nameWrap.classList.toggle('has-value', !!drug.name);

      const totalForDrug = (!isEmpty) ? (drug.perDay * state.days) : null;
      const totalLabel = isEmpty ? '—' : formatNum(totalForDrug);

      const badge = card.querySelector('.total-badge');
      if(badge) badge.textContent = `${totalLabel} ml`;

      const doseRef = buildDoseRefLines(drug.name, drug.perDay);
      const slot = card.querySelector('.dose-ref-slot');
      if(slot){
        if(doseRef){
          const timelineHtml = doseRef.timeline ? buildTimelineHtml(doseRef.timeline) : '';
          const calcLineHtml = doseRef.calcLine
            ? `<span class="calc-line${doseRef.isWarn ? ' warn' : ''}">${doseRef.isWarn ? '⚠ ' : ''}${escapeHtml(doseRef.calcLine)}</span>`
            : '';
          slot.innerHTML = `
            <div class="dose-ref">
              <span class="ref-line">${escapeHtml(doseRef.refLine)}</span>
              ${calcLineHtml}
              ${timelineHtml}
            </div>`;
        } else {
          slot.innerHTML = '';
        }
      }
    });
  }

  addDrugBtn.addEventListener('click', ()=>{
    state.drugs.push({name:'', perDay:null});
    renderDrugCards();
    renderResult();
    syncActiveRpSnapshot();
    // 新しく追加したカードの1日量入力にフォーカス
    const cards = drugListEl.querySelectorAll('.perday-input');
    const last = cards[cards.length-1];
    if(last) last.focus();
  });

  // ---------- 候補薬剤リストの編集 ----------
  const manageToggle = document.getElementById('manageToggle');
  const managePanel = document.getElementById('managePanel');
  const manageList = document.getElementById('manageList');
  const manageAddInput = document.getElementById('manageAddInput');
  const manageAddBtn = document.getElementById('manageAddBtn');

  manageToggle.addEventListener('click', ()=>{
    const willOpen = !managePanel.classList.contains('open');
    managePanel.classList.toggle('open', willOpen);
    manageToggle.textContent = willOpen ? '候補リストを閉じる' : '候補リストを編集';
    if(willOpen){
      renderManageList();
      manageAddInput.focus();
    }
  });

  function renderManageList(){
    if(NAME_SUGGESTIONS.length === 0){
      manageList.innerHTML = '<div class="manage-empty-note">候補はまだありません。下から追加してください。</div>';
      return;
    }
    manageList.innerHTML = NAME_SUGGESTIONS.map((name, i)=>`
      <div class="manage-item">
        <span>${escapeHtml(name)}</span>
        <button type="button" data-idx="${i}" title="候補から削除">✕</button>
      </div>
    `).join('');
    manageList.querySelectorAll('button').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        const i = parseInt(btn.dataset.idx, 10);
        const name = NAME_SUGGESTIONS[i];
        const hasRule = !!drugAuditRules[name];

        if(hasRule){
          const removeRuleToo = confirm(`「${name}」には用量鑑査ルールが登録されています。鑑査ルールも一緒に削除しますか？\n\n「OK」＝候補と鑑査ルールを両方削除\n「キャンセル」＝削除を取りやめる`);
          if(!removeRuleToo) return; // 鑑査ルールが紐づく場合、候補削除だけを行う操作は認めない（整合性維持のため）
          delete drugAuditRules[name];
          persistRules();
          renderRuleList();
        }

        NAME_SUGGESTIONS.splice(i,1);
        persist();
        renderManageList();
        renderDrugCards();
        renderResult();
      });
    });
  }

  function addSuggestion(){
    const val = manageAddInput.value.trim();
    if(!val) return;
    if(NAME_SUGGESTIONS.includes(val)){
      manageAddInput.value = '';
      manageAddInput.focus();
      return;
    }
    NAME_SUGGESTIONS.push(val);
    persist();
    manageAddInput.value = '';
    renderManageList();
    renderDrugCards();
    renderResult();
    manageAddInput.focus();
  }

  manageAddBtn.addEventListener('click', addSuggestion);
  manageAddInput.addEventListener('keydown', (e)=>{
    if(e.key === 'Enter'){
      e.preventDefault();
      addSuggestion();
    }
  });

  function escapeHtml(str){
    return (str||'').replace(/[&<>"']/g, m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
  }

  function formatNum(n){
    // 小数第2位までで、末尾の不要な0を除去
    const rounded = Math.round(n * 100) / 100;
    return rounded.toString();
  }

  // ---------- 用量鑑査ルールの管理UI ----------
  const ruleManageToggle = document.getElementById('ruleManageToggle');
  const ruleManagePanel = document.getElementById('ruleManagePanel');
  const ruleListEl = document.getElementById('ruleList');
  const ruleAddNewBtn = document.getElementById('ruleAddNewBtn');
  const ruleFormSlot = document.getElementById('ruleFormSlot');

  let ruleFormEditingName = null; // 編集中の薬剤名（nullなら新規追加モード）
  let ruleFormDraft = null;       // フォームの一時データ

  ruleManageToggle.addEventListener('click', ()=>{
    const willOpen = !ruleManagePanel.classList.contains('open');
    ruleManagePanel.classList.toggle('open', willOpen);
    ruleManageToggle.textContent = willOpen ? '閉じる' : '編集';
    if(willOpen){
      renderRuleList();
    } else {
      closeRuleForm();
    }
  });

  function renderRuleList(){
    const names = Object.keys(drugAuditRules);
    if(names.length === 0){
      ruleListEl.innerHTML = '<div class="manage-empty-note">登録済みの鑑査ルールはありません。下のボタンから追加できます。</div>';
      return;
    }
    ruleListEl.innerHTML = names.map(name=>{
      const rule = drugAuditRules[name];
      const typeLabel = rule.type === 'weight' ? (rule.basis === 'dose' ? '体重換算(1回量)' : '体重換算') : '年齢区分';
      let summary = '';
      if(rule.type === 'weight'){
        const d = doseRangeOf(rule);
        const pr = (rule.basis === 'dose') ? '回' : 'day';
        summary = `${doseRangeText(d.min, d.max, rule.unitK || 1, rule.unit || 'mg')}/kg/${pr}（製剤${rule.concentration}mg/ml）／範囲外${rule.tolPct || TOL_PCT_DEFAULT}%で注意`;
        if(rule.maxDose > 0) summary += `／上限1回${formatNum(rule.maxDose * (rule.unitK || 1))}${escapeHtml(rule.unit || 'mg')}`;
        if(rule.maxDay > 0) summary += `／上限1日${formatNum(rule.maxDay * (rule.unitK || 1))}${escapeHtml(rule.unit || 'mg')}`;
      } else if(rule.type === 'age'){
        summary = rule.bands.map(b=>`${escapeHtml(b.label)}：${bandDoseText(b)}`).join('<br>');
      }
      if(rule.formAge) summary += `<br>製剤の対象年齢：${escapeHtml(formAgeText(rule.formAge))}`;
      return `<div class="rule-card" data-name="${escapeHtml(name)}">
        <div class="rule-card-head">
          <span class="rule-card-name">${escapeHtml(name)}${rule.genericName ? `（${escapeHtml(rule.genericName)}）` : ''}</span>
          <span class="rule-card-type">${typeLabel}</span>
        </div>
        <div class="rule-card-summary">${summary}</div>
        <div class="rule-card-actions" style="margin-top:8px;">
          <button type="button" class="rule-edit-btn">編集</button>
          <button type="button" class="rule-delete-btn">削除</button>
        </div>
      </div>`;
    }).join('');

    ruleListEl.querySelectorAll('.rule-card').forEach(card=>{
      const name = card.dataset.name;
      card.querySelector('.rule-edit-btn').addEventListener('click', ()=>{
        openRuleForm(name);
      });
      card.querySelector('.rule-delete-btn').addEventListener('click', ()=>{
        if(!confirm(`「${name}」の鑑査ルールを削除しますか？（調製計算そのものには影響しません）`)) return;
        delete drugAuditRules[name];
        persistRules();
        renderRuleList();
        updateDrugCardDisplays();
        renderResult();
      });
    });
  }

  ruleAddNewBtn.addEventListener('click', ()=>{
    openRuleForm(null);
  });

  function closeRuleForm(){
    ruleFormEditingName = null;
    ruleFormDraft = null;
    ruleFormSlot.innerHTML = '';
  }

  function openRuleForm(name){
    ruleFormEditingName = name;
    if(name){
      // 編集：既存ルールをディープコピーして下書きにする
      ruleFormDraft = JSON.parse(JSON.stringify(drugAuditRules[name]));
      ruleFormDraft._name = name;
    } else {
      // 新規：年齢区分タイプを初期値にする
      ruleFormDraft = {
        _name: '',
        type: 'age',
        genericName: '',
        bands: [
          { minAge: 0, maxAge: 1, label: '', perDoseMl: null, timesPerDay: null }
        ]
      };
    }
    renderRuleForm();
    if(typeof ruleFormSlot.scrollIntoView === 'function'){
      ruleFormSlot.scrollIntoView({block:'nearest'});
    }
  }

  function renderRuleForm(){
    const d = ruleFormDraft;
    const isWeight = d.type === 'weight';
    const isAge = d.type === 'age';

    let bandsHtml = '';
    if(isAge){
      bandsHtml = d.bands.map((b, i)=>`
        <div class="rule-band-item" data-idx="${i}">
          <div class="rule-band-item-head">
            <span>区分${i+1}</span>
            ${d.bands.length > 1 ? '<button type="button" class="rule-band-remove-btn" title="この区分を削除">✕</button>' : ''}
          </div>
          <div class="rule-form-row">
            <label>区分の文言（添付文書の正確な表現で）</label>
            <input type="text" class="rb-label" value="${escapeHtml(b.label)}" placeholder="例：1歳以上7歳未満">
          </div>
          <div class="rule-form-2col">
            <div class="rule-form-row">
              <label>下限年齢（歳）</label>
              <input type="number" inputmode="decimal" class="rb-min" step="0.01" value="${b.minAge != null ? b.minAge : ''}" placeholder="例：1">
            </div>
            <div class="rule-form-row">
              <label>上限年齢（歳・未満）</label>
              <input type="number" inputmode="decimal" class="rb-max" step="0.01" value="${b.maxAge != null ? b.maxAge : ''}" placeholder="例：7">
            </div>
          </div>
          <div class="rule-form-2col">
            <div class="rule-form-row">
              <label>1回量（ml）</label>
              <input type="number" inputmode="decimal" class="rb-dose" step="0.1" value="${b.perDoseMl != null ? b.perDoseMl : ''}" placeholder="例：2.5">
            </div>
            <div class="rule-form-row">
              <label>1日回数</label>
              <input type="number" inputmode="numeric" class="rb-times" step="1" value="${b.timesPerDay != null ? b.timesPerDay : ''}" placeholder="例：2">
            </div>
          </div>
        </div>
      `).join('');
    }

    ruleFormSlot.innerHTML = `
      <div class="rule-form">
        <div class="rule-form-title">${ruleFormEditingName ? `「${escapeHtml(ruleFormEditingName)}」を編集` : '新しい薬剤の鑑査ルールを追加'}</div>
        <div id="ruleFormError"></div>
        <div class="rule-form-row">
          <label>薬剤名（候補リストの表記と一致させてください）</label>
          <input type="text" id="rfName" value="${escapeHtml(d._name)}" placeholder="例：ムコダイン">
        </div>
        <div class="rule-form-row">
          <label>一般名（任意）</label>
          <input type="text" id="rfGenericName" value="${escapeHtml(d.genericName || '')}" placeholder="例：カルボシステイン">
        </div>
        <div class="rule-form-row">
          <label>鑑査タイプ</label>
          <div class="rule-type-toggle">
            <button type="button" class="rule-type-btn${isWeight ? ' active' : ''}" data-type="weight">体重換算（mg/kg/day）</button>
            <button type="button" class="rule-type-btn${isAge ? ' active' : ''}" data-type="age">年齢区分</button>
          </div>
        </div>
        <div id="rfTypeFields"></div>
        <div class="rule-form-actions">
          <button type="button" class="rule-form-save-btn" id="rfSaveBtn">保存</button>
          <button type="button" class="rule-form-cancel-btn" id="rfCancelBtn">キャンセル</button>
        </div>
      </div>
    `;

    const typeFieldsEl = document.getElementById('rfTypeFields');
    if(isWeight){
      typeFieldsEl.innerHTML = `
        <div class="rule-form-2col">
          <div class="rule-form-row">
            <label>製剤濃度（mg/ml）</label>
            <input type="number" inputmode="decimal" id="rfConcentration" step="0.1" value="${d.concentration != null ? d.concentration : ''}" placeholder="例：50">
          </div>
          <div class="rule-form-row">
            <label>基準用量（mg/kg/day）</label>
            <input type="number" inputmode="decimal" id="rfDosePerKg" step="0.1" value="${d.dosePerKgPerDay != null ? d.dosePerKgPerDay : ''}" placeholder="例：30">
          </div>
        </div>
        <div class="rule-form-row">
          <label>許容差（体重換算との差、±kg）</label>
          <input type="number" inputmode="decimal" id="rfTolerance" step="0.5" value="${d.toleranceKg != null ? d.toleranceKg : 5}" placeholder="例：5">
        </div>
      `;
    } else if(isAge){
      typeFieldsEl.innerHTML = `${bandsHtml}<button type="button" class="rule-band-add-btn" id="rfAddBandBtn">＋ 区分を追加</button>`;

      typeFieldsEl.querySelectorAll('.rule-band-item').forEach(item=>{
        const idx = parseInt(item.dataset.idx, 10);
        item.querySelector('.rb-label').addEventListener('input', e=>{ d.bands[idx].label = e.target.value; });
        item.querySelector('.rb-min').addEventListener('input', e=>{ d.bands[idx].minAge = parseFloat(e.target.value); });
        item.querySelector('.rb-max').addEventListener('input', e=>{ d.bands[idx].maxAge = parseFloat(e.target.value); });
        item.querySelector('.rb-dose').addEventListener('input', e=>{ d.bands[idx].perDoseMl = parseFloat(e.target.value); });
        item.querySelector('.rb-times').addEventListener('input', e=>{ d.bands[idx].timesPerDay = parseInt(e.target.value, 10); });
        const removeBtn = item.querySelector('.rule-band-remove-btn');
        if(removeBtn){
          removeBtn.addEventListener('click', ()=>{
            d.bands.splice(idx, 1);
            renderRuleForm();
          });
        }
      });

      const addBandBtn = document.getElementById('rfAddBandBtn');
      if(addBandBtn){
        addBandBtn.addEventListener('click', ()=>{
          const lastBand = d.bands[d.bands.length-1];
          d.bands.push({
            minAge: lastBand ? lastBand.maxAge : 0,
            maxAge: null,
            label: '',
            perDoseMl: null,
            timesPerDay: null
          });
          renderRuleForm();
        });
      }
    }

    // 共通フィールドのイベント
    document.getElementById('rfName').addEventListener('input', e=>{ d._name = e.target.value; });
    document.getElementById('rfGenericName').addEventListener('input', e=>{ d.genericName = e.target.value; });

    if(isWeight){
      document.getElementById('rfConcentration').addEventListener('input', e=>{ d.concentration = parseFloat(e.target.value); });
      document.getElementById('rfDosePerKg').addEventListener('input', e=>{ d.dosePerKgPerDay = parseFloat(e.target.value); });
      document.getElementById('rfTolerance').addEventListener('input', e=>{ d.toleranceKg = parseFloat(e.target.value); });
    }

    ruleFormSlot.querySelectorAll('.rule-type-btn').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        const newType = btn.dataset.type;
        if(newType === d.type) return;
        d.type = newType;
        if(newType === 'weight'){
          d.concentration = d.concentration || null;
          d.dosePerKgPerDay = d.dosePerKgPerDay || null;
          d.toleranceKg = d.toleranceKg || 5;
          delete d.bands;
        } else {
          d.bands = d.bands && d.bands.length ? d.bands : [{ minAge: 0, maxAge: 1, label: '', perDoseMl: null, timesPerDay: null }];
          delete d.concentration;
          delete d.dosePerKgPerDay;
          delete d.toleranceKg;
        }
        renderRuleForm();
      });
    });

    document.getElementById('rfSaveBtn').addEventListener('click', saveRuleForm);
    document.getElementById('rfCancelBtn').addEventListener('click', closeRuleForm);
  }

  function showRuleFormError(msg){
    document.getElementById('ruleFormError').innerHTML = `<div class="rule-form-error">${escapeHtml(msg)}</div>`;
  }

  // 鑑査ルールの薬剤名と候補薬剤リストを同期する。
  // oldName（リネーム前の名前。新規追加ならnull）とnewName（保存後の名前）を受け取る。
  function syncSuggestionWithRuleName(oldName, newName){
    let changed = false;
    if(oldName && oldName !== newName){
      // リネーム：候補リスト内の旧名を新名に置き換える（候補になければ何もしない）
      const idx = NAME_SUGGESTIONS.indexOf(oldName);
      if(idx !== -1){
        if(NAME_SUGGESTIONS.includes(newName)){
          // 新名が既に候補にある場合は重複するので旧名だけ削除
          NAME_SUGGESTIONS.splice(idx, 1);
        } else {
          NAME_SUGGESTIONS[idx] = newName;
        }
        changed = true;
      } else if(!NAME_SUGGESTIONS.includes(newName)){
        // 旧名が候補になかった場合は新名を追加
        NAME_SUGGESTIONS.push(newName);
        changed = true;
      }
    } else if(!oldName){
      // 新規追加：候補になければ自動で追加
      if(!NAME_SUGGESTIONS.includes(newName)){
        NAME_SUGGESTIONS.push(newName);
        changed = true;
      }
    }
    if(changed){
      persist();
      renderManageList();
      renderDrugCards(); // 薬剤カード内の候補チップ一覧（name-chip）を再構築して反映
    }
  }

  function saveRuleForm(){
    const d = ruleFormDraft;
    const name = (d._name || '').trim();

    if(!name){
      showRuleFormError('薬剤名を入力してください。');
      return;
    }
    if(name !== ruleFormEditingName && drugAuditRules[name]){
      showRuleFormError(`「${name}」は既に登録されています。別の名前にするか、既存ルールを編集してください。`);
      return;
    }

    if(d.type === 'weight'){
      if(!(d.concentration > 0) || !(d.dosePerKgPerDay > 0)){
        showRuleFormError('製剤濃度と基準用量は0より大きい数値で入力してください。');
        return;
      }
      const newRule = {
        type: 'weight',
        genericName: d.genericName || '',
        concentration: d.concentration,
        dosePerKgPerDay: d.dosePerKgPerDay,
        toleranceKg: (d.toleranceKg > 0) ? d.toleranceKg : 5
      };
      if(ruleFormEditingName && ruleFormEditingName !== name){
        delete drugAuditRules[ruleFormEditingName];
      }
      drugAuditRules[name] = newRule;
    } else {
      if(!d.bands || d.bands.length === 0){
        showRuleFormError('年齢区分を少なくとも1つ追加してください。');
        return;
      }
      for(let i=0; i<d.bands.length; i++){
        const b = d.bands[i];
        if(!b.label || !b.label.trim()){
          showRuleFormError(`区分${i+1}：文言を入力してください。`);
          return;
        }
        if(!(b.minAge >= 0) || !(b.maxAge > b.minAge)){
          showRuleFormError(`区分${i+1}：年齢範囲が不正です（上限は下限より大きくしてください）。`);
          return;
        }
        if(!(b.perDoseMl > 0) || !(b.timesPerDay > 0)){
          showRuleFormError(`区分${i+1}：1回量・1日回数は0より大きい数値で入力してください。`);
          return;
        }
      }
      const newRule = {
        type: 'age',
        genericName: d.genericName || '',
        bands: d.bands.map(b=>({
          minAge: b.minAge, maxAge: b.maxAge, label: b.label.trim(),
          perDoseMl: b.perDoseMl, timesPerDay: b.timesPerDay
        }))
      };
      if(ruleFormEditingName && ruleFormEditingName !== name){
        delete drugAuditRules[ruleFormEditingName];
      }
      drugAuditRules[name] = newRule;
    }

    // 候補薬剤リストとの整合性を取る：
    // - リネームなら旧名を新名に置き換え
    // - 新規（旧名なし）で候補にまだなければ追加
    syncSuggestionWithRuleName(ruleFormEditingName, name);

    persistRules();
    closeRuleForm();
    renderRuleList();
    updateDrugCardDisplays();
    renderResult();
  }

  // ---------- 用量鑑査 ----------
  // drugTotals（{name, perDay, total}の配列）と患者情報（年齢・体重）から、
  // マスタに登録された薬剤について鑑査結果を返す。マスタ未登録の薬剤はスキップ（対象外）。
  function auditDrug(name, perDayMl){
    const rule = drugAuditRules[name];
    if(!rule) return null;
    return withFormAge(rule, name, auditDrugDose(rule, name, perDayMl));
  }
  // 製剤の対象年齢（例：ストラテラ内用液は6歳以上、ムコソルバン内用液0.75%は成人用）
  function withFormAge(rule, name, res){
    const fa = rule.formAge;
    if(!fa || patient.age == null || isNaN(patient.age)) return res;
    const out = (fa.min !== null && patient.age < fa.min - 1e-9) || (fa.max !== null && patient.age >= fa.max - 1e-9);
    if(!out) return res;
    const msg = `この製剤の対象年齢（${formAgeText(fa)}）に当てはまりません（${formatNum(patient.age)}歳）。製剤の選択をご確認ください。`;
    const line = `製剤の対象年齢：${formAgeText(fa)}`;
    if(!res) return { name, ok: false, lines: [line], warnText: msg };
    return { name, ok: false, lines: [line].concat(res.lines), warnText: msg + (res.warnText ? ' ' + res.warnText : '') };
  }
  function auditDrugDose(rule, name, perDayMl){
    if(rule.type === 'weight'){
      if(patient.weight == null || isNaN(patient.weight)) return null; // 体重未入力なら鑑査しない
      const byDose = rule.basis === 'dose';        // mg/kg/回 基準（頓用薬など）
      // 基準が1回量なら、処方の1回量（1日量÷分割数）で見る
      const amount = byDose ? (state.div > 0 ? perDayMl / state.div : null) : perDayMl;
      if(amount == null || !(amount > 0)) return null;
      const per = byDose ? '回' : 'day';
      const r = doseRangeOf(rule), k = rule.unitK || 1, u = rule.unit || 'mg';
      const pct = rule.tolPct || TOL_PCT_DEFAULT, W = patient.weight;
      // 処方量を基準用量の範囲で割ると「何kg相当の量か」が出る
      const w = weightWindow(amount, rule.concentration, r.min, r.max, pct, rule.dlimit);
      const mg = amount * rule.concentration;
      const perKg = mg / W;
      const cap = byDose ? (rule.maxDose > 0 ? rule.maxDose : null) : (rule.maxDay > 0 ? rule.maxDay : null);
      // 上限（成人量など）：体重あたりで計算すると上限を超える大きい子は、上限までの量でよい
      let low = W > w.allowHi;
      if(low && cap && W * r.min > cap) low = mg < cap * (1 - pct / 100);
      const overCap = !!cap && mg > cap * (1 + 1e-9);   // 上限は許容差なし
      const highKg = W < w.allowLo;
      // 1回量基準の薬でも、定時処方なら1日量の上限を確認できる（頓用は1日の回数が決まらないため見ない）
      const dayCap = (byDose && !state.prn && rule.maxDay > 0) ? rule.maxDay : null;
      const dayMg  = perDayMl * rule.concentration;
      const overDayCap = !!dayCap && dayMg > dayCap * (1 + 1e-9);
      const lines = [
        `添付文書基準：${doseRangeText(r.min, r.max, k, u)}/kg/${per}（製剤${formatNum(rule.concentration * k)}${u}/ml）` +
          (rule.dlimit > r.max ? `・最高${formatNum(rule.dlimit * k)}${u}/kg/${per}` : ''),
        `処方量：${formatNum(amount)}ml/${per} → 体重換算 ${kgRangeText(w.lo, w.hi)}相当（許容 ${formatNum(w.allowLo)}〜${formatNum(w.allowHi)}kg）` +
          (byDose ? `（1日量${formatNum(perDayMl)}ml ÷ 分${state.div}）` : ''),
        `実体重：${formatNum(W)}kg → 体重あたり ${formatNum(perKg * k)}${u}/kg/${per}`
      ];
      if(cap){
        lines.push(`上限：1${byDose ? '回' : '日'}${formatNum(cap * k)}${u}${rule.maxNote ? `［${rule.maxNote}］` : ''} → 処方は1${byDose ? '回' : '日'}${formatNum(mg * k)}${u}`);
        if(!overCap && W * r.max > cap) lines.push('体重あたりで計算すると上限を超える体重です。上限までの量なら適正です');
      }
      if(dayCap) lines.push(`1日量の上限：${formatNum(dayCap * k)}${u} → 処方は1日${formatNum(dayMg * k)}${u}（分${state.div}）`);
      if(byDose && state.prn) lines.push('頓用のため、1日の服用回数が決まらず1日量の上限は確認していません');
      lines.push(`判定：範囲から${pct}%超、または上限超えで注意（根拠は「用量鑑査ルール」の判定基準と根拠）`);
      const warns = [];
      if(highKg || low) warns.push(`体重あたりの量が添付文書の範囲から${pct}%を超えて${highKg ? '多く' : '少なく'}なっています。`);
      if(overCap) warns.push(`1${byDose ? '回' : '日'}量が上限（1${byDose ? '回' : '日'}${formatNum(cap * k)}${u}）を超えています（上限の${formatNum(Math.round(mg / cap * 1000) / 10)}%）。体重あたりでは範囲内でも、大きい子では成人量などの上限を超えることがあります。`);
      if(overDayCap) warns.push(`1日量が上限（1日${formatNum(dayCap * k)}${u}）を超えています。`);
      return {
        name,
        ok: !(low || highKg || overCap || overDayCap),
        lines,
        warnText: warns.length ? warns.join('') + '処方量をご確認ください。' : null
      };
    }

    if(rule.type === 'age'){
      if(patient.age == null || isNaN(patient.age)) return null; // 年齢未入力なら鑑査しない
      if(rule.weightBelow && patient.age < rule.weightBelow.ageMax){
        return auditWeightBelow(name, rule.weightBelow, perDayMl);
      }
      const band = rule.bands.find(b => patient.age >= b.minAge && patient.age < b.maxAge);
      if(!band){
        return {
          name,
          ok: false,
          lines: [`年齢：${formatNum(patient.age)}歳（適応年齢区分外）`],
          warnText: '登録されている年齢区分（' + rule.bands.map(b=>b.label).join('／') + '）に該当しません。適応をご確認ください。'
        };
      }
      if(band.range){
        // 1日量の幅（アスベリン型）：1日量が範囲内か、分割回数が規定どおりかを見る
        const EPS = 0.005;   // 表示の丸め（0.01ml）分の誤差は許容
        const inRange = perDayMl >= band.minPerDayMl - EPS && perDayMl <= band.maxPerDayMl + EPS;
        const timesOk = !band.timesPerDay || state.div === band.timesPerDay;
        let warn = null;
        if(!inRange) warn = perDayMl < band.minPerDayMl ? '1日量が規定の下限を下回っています。処方内容をご確認ください。'
                                                         : '1日量が規定の上限を超えています。処方内容をご確認ください。';
        else if(!timesOk) warn = `規定の分割回数（分${band.timesPerDay}）と異なります。処方内容をご確認ください。`;
        return {
          name,
          ok: !warn,
          lines: [
            `年齢区分：${band.label}`,
            `規定用量：${bandDoseText(band)}`,
            `処方内容：1日${formatNum(perDayMl)}ml（分${state.div}）`
          ],
          warnText: warn
        };
      }
      // 実際の1回量を推定：分割数で1日量を割る
      const actualPerDose = state.div > 0 ? perDayMl / state.div : null;
      const doseMatches = actualPerDose != null && Math.abs(actualPerDose - band.perDoseMl) < 1e-6;
      const timesMatches = state.div === band.timesPerDay;
      const isWarn = !doseMatches || !timesMatches;
      return {
        name,
        ok: !isWarn,
        lines: [
          `年齢区分：${band.label}`,
          `規定用量：1回${formatNum(band.perDoseMl)}mlを1日${band.timesPerDay}回`,
          `処方内容：1回${actualPerDose!=null?formatNum(actualPerDose):'—'}mlを1日${state.div}回（分${state.div}）`
        ],
        warnText: isWarn ? '規定の1回量・回数と一致していません。処方内容をご確認ください。' : null
      };
    }

    return null;
  }

  // ○歳未満は体重あたりで決まる薬（年齢区分はそれ以上の年齢だけ）の鑑査
  function weightBelowCalc(wb, perDayMl){
    if(!(perDayMl > 0)) return null;
    const amount = wb.basis === 'dose' ? (state.div > 0 ? perDayMl / state.div : null) : perDayMl;
    if(amount == null) return null;
    const lo = amount / wb.mlPerKgMax, hi = amount / wb.mlPerKgMin;
    return { amount, lo, hi };
  }
  function auditWeightBelow(name, wb, perDayMl){
    const head = `${formatNum(wb.ageMax)}歳未満の基準：${wb.doseText}`;
    const c = weightBelowCalc(wb, perDayMl);
    if(patient.weight == null || isNaN(patient.weight) || !c){
      return { name, ok: true, lines: [head, '体重を入力すると体重換算で確認します'], warnText: null };
    }
    const per = wb.basis === 'dose' ? '1回' : '1日';
    const range = Math.abs(c.hi - c.lo) < 0.05 ? `${formatNum(c.lo)}kg` : `${formatNum(c.lo)}〜${formatNum(c.hi)}kg`;
    const w = weightWindow(c.amount, wb.conc, wb.doseMin, wb.doseMax, wb.tolPct);
    const low = patient.weight > w.allowHi, high = patient.weight < w.allowLo;
    const capMg = wb.cap ? (wb.basis === 'dose' ? wb.cap.maxDose : wb.cap.maxDay) : null;
    const mg = c.amount * wb.conc, k = wb.unitK || 1, u = wb.unit || 'mg';
    const overCap = !!capMg && mg > capMg * (1 + 1e-9);
    const lines = [
      head,
      `処方量：${per}${formatNum(c.amount)}ml → 体重換算 ${range}相当（許容 ${formatNum(w.allowLo)}〜${formatNum(w.allowHi)}kg）`,
      `実体重：${formatNum(patient.weight)}kg`
    ];
    if(capMg) lines.push(`上限：${capText(wb.cap, k, u)}`);
    const warns = [];
    if(low || high) warns.push(`体重あたりの量が添付文書の基準から${wb.tolPct}%を超えて${high ? '多く' : '少なく'}なっています。`);
    if(overCap) warns.push(`${per}量が上限（${per}${formatNum(capMg * k)}${u}）を超えています。`);
    return {
      name,
      ok: !(low || high || overCap),
      lines,
      warnText: warns.length ? warns.join('') + '処方量をご確認ください。' : null
    };
  }

  // ---------- 計算 & 結果描画 ----------
  const resultArea = document.getElementById('resultArea');

  // ---------- 投薬瓶への分割 ----------
  // 水剤瓶の規格（ml）。総量がこれを超える場合は複数本に分ける。
  const BOTTLE_SIZES = [30, 60, 100, 150, 200];
  const MAX_BOTTLE_ML = 200;

  // 日数をn本に分ける。各本の日数差が最小になる整数配分を返す（例：15日→[8,7]、14日→[5,5,4]）
  function splitDaysEvenly(days, n){
    const base = Math.floor(days / n);
    const rem = days % n;
    const arr = [];
    for(let i = 0; i < n; i++){
      arr.push(base + (i < rem ? 1 : 0));
    }
    return arr;
  }

  // 各本が瓶の最大容量に収まる「最少本数」を決める。
  // 1回量は変えずに日数で分けるので、各本の総量＝1回量×分割数×その本の日数。
  function decideBottleSplit(perDoseMl, div, days){
    for(let n = 1; n <= days; n++){
      const dayParts = splitDaysEvenly(days, n);
      if(dayParts.some(d => d <= 0)) continue; // 日数より多くは分けられない
      const volumes = dayParts.map(d => Math.round(perDoseMl * div * d * 1000) / 1000);
      if(volumes.every(v => v <= MAX_BOTTLE_ML + 1e-9)){
        return { count: n, dayParts, volumes };
      }
    }
    // 1日分ですら瓶に収まらない場合（極端な処方）は分割不能として返す
    return null;
  }

  // その量が入る最小の瓶を選ぶ
  function pickBottleSize(volume){
    return BOTTLE_SIZES.find(b => volume <= b + 1e-9) || null;
  }

  function renderResult(){
    const validDrugs = state.drugs.filter(d => d.perDay != null && !isNaN(d.perDay) && d.perDay > 0);

    if(validDrugs.length === 0){
      resultArea.innerHTML = `<div class="error-panel">薬剤の1日量を入力してください。（空欄の薬剤は自動的に計算対象から除外されます）</div>`;
      return;
    }
    if(state.div <= 0 || state.days <= 0){
      resultArea.innerHTML = `<div class="error-panel">分割数・日数は1以上を入力してください。</div>`;
      return;
    }

    const drugTotals = state.drugs.map(d=>{
      const perDay = (d.perDay != null && !isNaN(d.perDay)) ? d.perDay : 0;
      return {
        name: d.name || '（無名）',
        perDay: perDay,
        total: perDay * state.days
      };
    }).filter(d => d.total > 0);

    const sumDrugs = drugTotals.reduce((s,d)=>s+d.total, 0);
    const totalDoses = state.div * state.days; // 総服用回数
    const perDayTotal = drugTotals.reduce((s,d)=>s+d.perDay, 0); // 1日量合計

    // 1回あたりの理論値（丸め前）
    const rawPerDose = perDayTotal / state.div;

    // round刻みで切り上げ
    const roundUnit = state.round;
    const roundedPerDose = Math.ceil((rawPerDose - 1e-9) / roundUnit) * roundUnit;
    const roundedPerDoseFixed = Math.round(roundedPerDose * 1000) / 1000;

    // 最終総量 = 1回量 × 総服用回数
    const finalTotal = Math.round(roundedPerDoseFixed * totalDoses * 1000) / 1000;

    // 賦形に必要な水の量
    const waterVolume = Math.round((finalTotal - sumDrugs) * 1000) / 1000;
    const needsWater = waterVolume > 1e-9; // 浮動小数点誤差を考慮し、実質0は「不要」扱い

    // 投薬瓶への分割（総量が瓶の最大容量を超える場合は複数本に分ける）
    const bottleSplit = decideBottleSplit(roundedPerDoseFixed, state.div, state.days);
    const bottleCount = bottleSplit ? bottleSplit.count : 1;

    let html = '';

    html += `<div class="result-panel">
      <div class="result-title"><span>調製手順</span><span>${drugTotals.length}剤MIX / ${state.prn ? '頓用' : '分'+state.div} / ${state.days}${dayUnit()}分</span></div>`;

    if(bottleCount > 1 && bottleSplit){
      // ===== 複数本に分けて調製する場合 =====
      html += `<div class="bottle-notice">総量${formatNum(finalTotal)}mlのため <b>${bottleCount}本</b>に分けて調製します（1本あたり最大${MAX_BOTTLE_ML}ml）</div>`;

      bottleSplit.dayParts.forEach((partDays, bi)=>{
        const partTotal = bottleSplit.volumes[bi];
        const partDrugs = drugTotals.map(d=>({
          name: d.name,
          perDay: d.perDay,
          total: Math.round(d.perDay * partDays * 1000) / 1000
        }));
        const partSumDrugs = partDrugs.reduce((s,d)=>s+d.total, 0);
        const partWater = Math.round((partTotal - partSumDrugs) * 1000) / 1000;
        const partNeedsWater = partWater > 1e-9;
        const bottle = pickBottleSize(partTotal);

        html += `<div class="bottle-block">
          <div class="bottle-head">
            <span class="bottle-no">${bi+1}本目</span>
            <span class="bottle-days">${partDays}${dayUnit()}分</span>
            <span class="bottle-size">${bottle ? bottle + 'ml瓶' : '規格外'}</span>
          </div>`;

        let cum = 0;
        partDrugs.forEach((d,i)=>{
          cum += d.total;
          const subLabel = (i === 0) ? '' : `（薬剤量 ${formatNum(d.total)}ml）`;
          html += `<div class="result-line">
            <span class="label">${i+1}. ${escapeHtml(d.name)}（${formatNum(d.perDay)}ml/${dayUnit()}）を入れる</span>
            <span class="value">${formatNum(cum)} ml${subLabel ? `<span class="value-sub">${subLabel}</span>` : ''}</span>
          </div>`;
        });

        html += `<div class="result-line">
          <span class="label">水で賦形して総量</span>
          <span class="value${partNeedsWater ? '' : ' value-plain'}">${formatNum(partTotal)} ml</span>
        </div>`;

        html += `<div class="result-line">
          <span class="label">└ 加える水の量</span>
          <span class="value${partWater < 0 ? '' : (partNeedsWater ? '' : ' value-plain')}">${partWater < 0 ? '⚠ 負値' : (partNeedsWater ? `${formatNum(partWater)} ml` : '不要（0ml）')}</span>
        </div>`;

        html += `</div>`;
      });

      html += `<div class="result-line bottle-grand-total">
        <span class="label">全${bottleCount}本の合計</span>
        <span class="value">${formatNum(finalTotal)} ml</span>
      </div>`;

    } else {
      // ===== 1本で調製する場合（従来どおり） =====
      let cumulativeInResult = 0;
      drugTotals.forEach((d,i)=>{
        cumulativeInResult += d.total;
        const subLabel = (i === 0) ? '' : `（薬剤量 ${formatNum(d.total)}ml）`;
        html += `<div class="result-line">
          <span class="label">${i+1}. ${escapeHtml(d.name)}（${formatNum(d.perDay)}ml/${dayUnit()}）を入れる</span>
          <span class="value">${formatNum(cumulativeInResult)} ml${subLabel ? `<span class="value-sub">${subLabel}</span>` : ''}</span>
        </div>`;
      });

      html += `<div class="result-line">
        <span class="label">水で賦形して総量</span>
        <span class="value${needsWater ? '' : ' value-plain'}">${formatNum(finalTotal)} ml</span>
      </div>`;

      html += `<div class="result-line">
        <span class="label">└ 加える水の量</span>
        <span class="value${waterVolume < 0 ? '' : (needsWater ? '' : ' value-plain')}">${waterVolume < 0 ? '⚠ 負値' : (needsWater ? `${formatNum(waterVolume)} ml` : '不要（0ml）')}</span>
      </div>`;

      const singleBottle = pickBottleSize(finalTotal);
      if(singleBottle){
        html += `<div class="result-line">
          <span class="label">投薬瓶</span>
          <span class="value value-plain">${singleBottle} ml瓶</span>
        </div>`;
      }
    }

    html += `<div class="result-hero">
      <span class="h-label">1回服用量</span>
      <span class="h-value">${formatNum(roundedPerDoseFixed)}<span> ml</span></span>
    </div>`;
    html += `<div class="result-sub">総服用回数 ${totalDoses}回${state.prn ? '（頓用）' : `（分${state.div} × ${state.days}日）`}</div>`;

    html += `<div class="calc-note">
${state.prn ? `1回量合計 <b>${formatNum(perDayTotal)}ml</b>` : `1日量合計 <b>${formatNum(perDayTotal)}ml</b> ÷ 分${state.div} = <b>${formatNum(rawPerDose)}ml</b>`}
→ ${roundUnit}ml刻みで切上げ → <b>${formatNum(roundedPerDoseFixed)}ml</b>
${formatNum(roundedPerDoseFixed)}ml × ${totalDoses}回 = <b>${formatNum(finalTotal)}ml</b>（総量）
</div>`;

    // ---------- 鑑査パネル ----------
    // 年齢・体重が両方未入力なら、鑑査セクション自体を表示しない（調製優先の運用に合わせる）
    const hasPatientInfo = (patient.age != null && !isNaN(patient.age)) || (patient.weight != null && !isNaN(patient.weight));
    if(hasPatientInfo){
      const auditResults = drugTotals
        .map(d => auditDrug(d.name, d.perDay))
        .filter(r => r !== null);

      html += `<div class="audit-panel">
        <div class="audit-title">用量鑑査（年齢${patient.age!=null?formatNum(patient.age)+'歳':'—'}／体重${patient.weight!=null?formatNum(patient.weight)+'kg':'—'}）</div>`;

      if(auditResults.length === 0){
        html += `<div class="audit-empty">登録済みの用量ルールに該当する薬剤がありません（対象：${Object.keys(drugAuditRules).join('、')}）。</div>`;
      } else {
        auditResults.forEach(r=>{
          html += `<div class="audit-item ${r.ok ? 'ok' : 'warn'}">
            <span class="audit-drug-name">${r.ok ? '✓' : '⚠'} ${escapeHtml(r.name)}</span>
            <span class="audit-detail">${r.lines.map(escapeHtml).join('<br>')}</span>
            ${r.warnText ? `<div style="margin-top:5px;font-weight:700;">${escapeHtml(r.warnText)}</div>` : ''}
          </div>`;
        });
      }
      html += `</div>`;
    }

    html += `</div>`;

    if(waterVolume < 0){
      html += `<div class="error-panel" style="margin-top:10px;">薬剤の総量（${formatNum(sumDrugs)}ml）が最終総量（${formatNum(finalTotal)}ml）を超えています。刻み幅や薬剤量を確認してください。</div>`;
    }

    resultArea.innerHTML = html;
  }

  // ---------- 定型処方プリセット ----------
  const PRESET_KEY = 'mixCalcPresets_v1';

  function loadPresets(){
    try{
      const raw = localStorage.getItem(PRESET_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    }catch(e){ return []; }
  }
  function savePresets(list){
    try{
      localStorage.setItem(PRESET_KEY, JSON.stringify(list));
    }catch(e){ /* ignore */ }
  }

  let presets = loadPresets();

  const presetChipsEl = document.getElementById('presetChips');
  const presetEmptyNote = document.getElementById('presetEmptyNote');
  const presetNameInput = document.getElementById('presetNameInput');
  const savePresetBtn = document.getElementById('savePresetBtn');
  const presetToast = document.getElementById('presetToast');
  const presetToastTop = document.getElementById('presetToastTop');

  function showToast(el, text, duration){
    if(!el) return;
    el.textContent = text;
    el.classList.add('show');
    setTimeout(()=>el.classList.remove('show'), duration || 1800);
  }

  // ---------- 定型処方の編集（長押しメニュー） ----------
  const presetSheetBg    = document.getElementById('presetSheetBg');
  const presetSheetTitle = document.getElementById('presetSheetTitle');
  const presetSheetSub   = document.getElementById('presetSheetSub');
  let presetSheetIdx = -1;

  function presetSummary(p){
    const mode = p.prn ? '頓用' : '分' + p.div;
    const unit = p.prn ? '回' : '日';
    const list = p.drugs.filter(d=>d.perDay > 0)
      .map(d=>`${d.name || '（無名）'} ${formatNum(d.perDay)}ml`).join('／');
    return `${mode}・${p.days}${unit}分　${list || '薬剤なし'}`;
  }

  function currentRpSummary(){
    const mode = state.prn ? '頓用' : '分' + state.div;
    const unit = state.prn ? '回' : '日';
    const list = state.drugs.filter(d=>d.perDay > 0)
      .map(d=>`${d.name || '（無名）'} ${formatNum(d.perDay)}ml`).join('／');
    return `${mode}・${state.days}${unit}分　${list || '薬剤なし'}`;
  }

  function openPresetSheet(idx){
    if(!presets[idx]) return;
    presetSheetIdx = idx;
    presetSheetTitle.textContent = presets[idx].name;
    presetSheetSub.textContent = presetSummary(presets[idx]);
    const note = document.getElementById('presetOverwriteNote');
    if(note) note.textContent = '今：' + currentRpSummary();
    presetSheetBg.classList.add('show');
  }
  function closePresetSheet(){
    presetSheetBg.classList.remove('show');
    presetSheetIdx = -1;
  }

  if(presetSheetBg){
    presetSheetBg.addEventListener('click', (e)=>{ if(e.target === presetSheetBg) closePresetSheet(); });
    document.getElementById('presetSheetCancel').addEventListener('click', closePresetSheet);

    document.getElementById('presetRenameBtn').addEventListener('click', ()=>{
      const idx = presetSheetIdx;
      if(!presets[idx]) return;
      const name = (prompt('新しい処方名', presets[idx].name) || '').trim();
      if(!name) return;
      const dup = presets.findIndex(p=>p.name === name);
      if(dup >= 0 && dup !== idx){ alert('同じ名前の定型処方があります'); return; }
      presets[idx].name = name;
      savePresets(presets);
      renderPresetChips();
      closePresetSheet();
      showToast(presetToastTop, `「${name}」に変更しました`);
    });

    document.getElementById('presetOverwriteBtn').addEventListener('click', ()=>{
      const idx = presetSheetIdx;
      if(!presets[idx]) return;
      if(!state.drugs.some(d=>d.perDay > 0)){
        alert('薬剤の1日量を入力してから上書きしてください');
        return;
      }
      const name = presets[idx].name;
      if(!confirm(`「${name}」を今の画面の内容で上書きしますか？\n\n${currentRpSummary()}`)) return;
      presets[idx] = {
        name,
        div: state.div,
        prn: state.prn,
        days: state.days,
        round: state.round,
        drugs: state.drugs.filter(d=>d.perDay > 0).map(d=>({name:d.name, perDay:d.perDay}))
      };
      savePresets(presets);
      renderPresetChips();
      closePresetSheet();
      showToast(presetToastTop, `「${name}」を上書きしました`);
    });

    document.getElementById('presetDeleteBtn').addEventListener('click', ()=>{
      const idx = presetSheetIdx;
      if(!presets[idx]) return;
      const name = presets[idx].name;
      if(!confirm(`「${name}」を削除しますか？`)) return;
      presets.splice(idx, 1);
      savePresets(presets);
      renderPresetChips();
      closePresetSheet();
      showToast(presetToastTop, `「${name}」を削除しました`);
    });
  }

  function renderPresetChips(){
    presetEmptyNote.style.display = presets.length === 0 ? 'block' : 'none';
    presetChipsEl.innerHTML = presets.map((p, i)=>{
      const drugCount = p.drugs.filter(d=>d.perDay>0).length;
      const mode = p.prn ? '頓用' : '分' + p.div;
      const unit = p.prn ? '回' : '日';
      return `<span class="preset-chip" data-idx="${i}">${escapeHtml(p.name)}<span class="preset-meta">${mode}・${p.days}${unit}・${drugCount}剤</span></span>`;
    }).join('');

    // タップ = 適用、長押し = 削除
    presetChipsEl.querySelectorAll('.preset-chip').forEach(chip=>{
      let pressTimer = null;
      let longPressed = false;

      const startPress = ()=>{
        longPressed = false;
        pressTimer = setTimeout(()=>{
          longPressed = true;
          openPresetSheet(parseInt(chip.dataset.idx, 10));
        }, 600);
      };
      const cancelPress = ()=>{
        if(pressTimer){ clearTimeout(pressTimer); pressTimer = null; }
      };

      chip.addEventListener('touchstart', startPress, {passive:true});
      chip.addEventListener('touchend', cancelPress);
      chip.addEventListener('touchmove', cancelPress);
      chip.addEventListener('mousedown', startPress);
      chip.addEventListener('mouseup', cancelPress);
      chip.addEventListener('mouseleave', cancelPress);

      chip.addEventListener('click', ()=>{
        if(longPressed) return; // 長押し削除の直後のクリックは無視
        const idx = parseInt(chip.dataset.idx, 10);
        applyPreset(presets[idx]);
      });
    });
  }

  function applyPreset(preset){
    state.div = preset.div;
    state.days = preset.days;
    state.prn = !!preset.prn;
    state.round = preset.round;
    state.drugs = preset.drugs.map(d=>({name:d.name, perDay:d.perDay}));
    // 最低2枠は維持（空欄でも追加ボタンを押す手間を省く）
    while(state.drugs.length < 2){ state.drugs.push({name:'', perDay:null}); }

    syncPrnUI();
    syncChipUI('divChips','divCustom', state.div);
    syncChipUI('dayChips','dayCustom', state.days);
    syncChipUI('roundChips','roundCustom', state.round);
    persist();
    render();

    showToast(presetToastTop, `「${preset.name}」を適用しました`);
    scrollToResult();
  }

  function saveCurrentAsPreset(){
    const name = presetNameInput.value.trim();
    if(!name){
      presetNameInput.focus();
      return;
    }
    const validDrugs = state.drugs.filter(d => d.perDay != null && !isNaN(d.perDay) && d.perDay > 0);
    if(validDrugs.length === 0){
      showToast(presetToast, '薬剤の1日量を入力してから保存してください', 2200);
      return;
    }
    const newPreset = {
      name,
      div: state.div,
      prn: state.prn,
      days: state.days,
      round: state.round,
      drugs: validDrugs.map(d=>({name:d.name, perDay:d.perDay}))
    };
    // 同名があれば上書き
    const existingIdx = presets.findIndex(p=>p.name === name);
    if(existingIdx !== -1){
      presets[existingIdx] = newPreset;
    } else {
      presets.push(newPreset);
    }
    savePresets(presets);
    presetNameInput.value = '';
    renderPresetChips();

    showToast(presetToast, `「${name}」を保存しました`);
  }

  savePresetBtn.addEventListener('click', saveCurrentAsPreset);
  presetNameInput.addEventListener('keydown', (e)=>{
    if(e.key === 'Enter'){
      e.preventDefault();
      saveCurrentAsPreset();
    }
  });

  renderPresetChips();

  function render(){
    // 現在のstateを、開いているRpのスナップショットへ同期
    rpList[activeRpIndex] = cloneRpState(state);
    renderRpTabs();
    renderDrugCards();
    renderResult();
    saveSession();
  }

  // ---------- Rp（処方）タブ ----------
  const rpTabsEl = document.getElementById('rpTabs');
  const rpAddBtn = document.getElementById('rpAddBtn');
  const rpClearBtn = document.getElementById('rpClearBtn');

  function renderRpTabs(){
    rpTabsEl.innerHTML = rpList.map((rp, i)=>{
      const hasContent = rpHasContent(rp);
      const isActive = i === activeRpIndex;
      const closeBtn = rpList.length > 1
        ? `<button class="rp-tab-close" data-idx="${i}" title="このRpを削除">✕</button>`
        : '';
      return `<span class="rp-tab${isActive?' active':''}${hasContent?' has-content':''}" data-idx="${i}">
        <span class="rp-done-dot"></span>Rp${i+1}${closeBtn}
      </span>`;
    }).join('');

    rpTabsEl.querySelectorAll('.rp-tab').forEach(tab=>{
      tab.addEventListener('click', (e)=>{
        // ✕ボタンのクリックはタブ切り替えと分離
        if(e.target.classList.contains('rp-tab-close')) return;
        const idx = parseInt(tab.dataset.idx, 10);
        switchToRp(idx);
      });
    });
    rpTabsEl.querySelectorAll('.rp-tab-close').forEach(btn=>{
      btn.addEventListener('click', (e)=>{
        e.stopPropagation();
        const idx = parseInt(btn.dataset.idx, 10);
        removeRp(idx);
      });
    });
  }

  function switchToRp(idx){
    if(idx === activeRpIndex) return;
    // 今のRpの内容を保存してから切り替え
    rpList[activeRpIndex] = cloneRpState(state);

    const target = cloneRpState(rpList[idx]);
    state.div = target.div;
    state.days = target.days;
    state.prn = !!target.prn;
    state.round = target.round;
    state.drugs = target.drugs;
    activeRpIndex = idx;

    syncPrnUI();
    syncChipUI('divChips','divCustom', state.div);
    syncChipUI('dayChips','dayCustom', state.days);
    syncChipUI('roundChips','roundCustom', state.round);
    render();

    const firstInput = drugListEl.querySelector('.perday-input');
    if(firstInput) firstInput.focus();
  }

  function removeRp(idx){
    if(rpList.length <= 1) return;
    const label = `Rp${idx+1}`;
    if(!confirm(`${label}の入力内容を削除しますか？`)) return;

    rpList.splice(idx, 1);
    if(activeRpIndex === idx){
      // 削除したRpが開いていた場合、隣（なければ最後）に移動
      const newIdx = Math.min(idx, rpList.length - 1);
      activeRpIndex = 0; // switchToRpの「今開いてるRpを保存」処理を避けるため一旦0扱いしてから正しい値へ
      const target = cloneRpState(rpList[newIdx]);
      state.div = target.div;
      state.days = target.days;
      state.prn = !!target.prn;
      state.round = target.round;
      state.drugs = target.drugs;
      activeRpIndex = newIdx;
      syncPrnUI();
      syncChipUI('divChips','divCustom', state.div);
      syncChipUI('dayChips','dayCustom', state.days);
      syncChipUI('roundChips','roundCustom', state.round);
    } else if(activeRpIndex > idx){
      activeRpIndex -= 1;
    }
    render();
  }

  rpAddBtn.addEventListener('click', ()=>{
    // 今のRpを保存してから、新しい空のRpを追加して切り替え
    rpList[activeRpIndex] = cloneRpState(state);
    const newRp = freshRpState();
    rpList.push(newRp);
    activeRpIndex = rpList.length - 1;

    state.div = newRp.div;
    state.days = newRp.days;
    state.prn = !!newRp.prn;
    state.round = newRp.round;
    state.drugs = newRp.drugs;

    syncPrnUI();
    syncChipUI('divChips','divCustom', state.div);
    syncChipUI('dayChips','dayCustom', state.days);
    syncChipUI('roundChips','roundCustom', state.round);
    render();

    const firstInput = drugListEl.querySelector('.perday-input');
    if(firstInput) firstInput.focus();
  });

  rpClearBtn.addEventListener('click', ()=>{
    rpList[activeRpIndex] = cloneRpState(state);
    const anyContent = rpList.some(rpHasContent) || rpList.some(r=>r.drugs.some(d=>d.name))
                    || patient.age != null || patient.weight != null || rpList.length > 1;
    const msg = (rpList.length > 1)
      ? `すべてのRp（Rp1〜Rp${rpList.length}）と年齢・体重をクリアしますか？`
      : '入力内容と年齢・体重をクリアしますか？';
    if(anyContent && !confirm(msg)) return;

    const cleared = freshRpState();
    state.div = cleared.div;
    state.days = cleared.days;
    state.prn = !!cleared.prn;
    state.round = cleared.round;
    state.drugs = cleared.drugs;
    rpList = [ cloneRpState(state) ];
    activeRpIndex = 0;
    patient.age = null;
    patient.weight = null;
    syncPatientUI();

    syncPrnUI();
    syncChipUI('divChips','divCustom', state.div);
    syncChipUI('dayChips','dayCustom', state.days);
    syncChipUI('roundChips','roundCustom', state.round);
    render();

    const firstInput = drugListEl.querySelector('.perday-input');
    if(firstInput) firstInput.focus();
  });

  sessionReady = true;   // ここから保存を有効化（復元済みの内容で初回描画）
  render();

  // 初回ロード時、1つ目の薬剤の1日量入力に自動フォーカス（入力を即座に始められるように）
  const firstInput = drugListEl.querySelector('.perday-input');
  if(firstInput) firstInput.focus();

  /* ---------- 共通薬剤マスタ（読み取り専用ビュー） ---------- */
  const masterToggle = document.getElementById('masterToggle');
  const masterPanel  = document.getElementById('masterPanel');
  const masterInfo   = document.getElementById('masterInfo');
  const masterListEl = document.getElementById('masterList');
  const masterReload = document.getElementById('masterReload');

  function ruleSummary(r){
    if(!r) return '鑑査ルールなし';
    const fa = r.formAge ? `・対象 ${formAgeText(r.formAge)}` : '';
    if(r.type === 'weight'){
      const d = doseRangeOf(r), k = r.unitK || 1, u = r.unit || 'mg';
      const pr = (r.basis === 'dose') ? '回' : '日';
      return `${doseRangeText(d.min, d.max, k, u)}/kg/${pr}（${doseRangeText(d.min / r.concentration, d.max / r.concentration, 1, '')}ml/kg/${pr}）・範囲外${r.tolPct || TOL_PCT_DEFAULT}%で注意` +
        (r.maxDay > 0 ? `・上限1日${formatNum(r.maxDay * k)}${u}` : '') + fa;
    }
    return `年齢区分 ${r.bands.length}件` + fa;
  }

  function renderMasterView(){
    if(!masterListEl) return;
    if(!sharedMaster){
      masterInfo.textContent = '共通マスタがまだ読み込まれていません。「最新を読み込む」を押すか、剤形変更換算アプリを一度開いてください。';
      masterListEl.innerHTML = '';
      return;
    }
    const n = NAME_SUGGESTIONS.length;
    const withRule = NAME_SUGGESTIONS.filter(x=>drugAuditRules[x]).length;
    masterInfo.textContent =
      `成分 ${sharedMaster.drugs.length}件 ／ 水剤 ${n}製剤（うち鑑査ルールあり ${withRule}製剤）` +
      (sharedMaster.updatedAt ? `　最終更新 ${String(sharedMaster.updatedAt).slice(0,10)}` : '');
    masterListEl.innerHTML = NAME_SUGGESTIONS.map(name=>{
      const r = drugAuditRules[name];
      return `<div class="master-row">
        <div class="mn">${escapeHtml(name)}<span>${escapeHtml(r ? r.genericName : '')}</span></div>
        <div class="mv">${escapeHtml(ruleSummary(r))}</div>
      </div>`;
    }).join('');
  }

  function reloadSharedMaster(showToast){
    const m = loadSharedMaster();
    if(m){
      applySharedMaster(m);
      renderMasterView();
      render();
      if(showToast) alert('共通マスタを読み込みました。');
      return true;
    }
    return false;
  }

  if(masterToggle){
    masterToggle.addEventListener('click', ()=>{
      const willOpen = !masterPanel.classList.contains('open');
      masterPanel.classList.toggle('open', willOpen);
      masterToggle.textContent = willOpen ? '閉じる' : '内容を見る';
      if(willOpen) renderMasterView();
    });
  }
  if(masterReload){
    masterReload.addEventListener('click', ()=>{
      // 端末のマスタを読み直し、配布マスタに新しい版があれば取り込む
      reloadSharedMaster(false);
      fetchSharedMasterFile(true);
    });
  }

  // 入口ページと同じ場所に置いた drug-master.json を取り込む。
  // 端末にマスタが無ければそのまま、あれば rev が新しいときだけ、端末の編集を残して取り込む
  /* 配布マスタ（../drug-master.json）の自動更新 ― 剤形変更換算・水剤MIX・処方監査ドリル共通
     ファイルの rev が端末のマスタ（baseRev）より新しければ取り込む。
     ・端末で編集した成分（editedIds）と削除した成分（deletedIds）は端末の内容を残す
     ・端末で追加した成分（ファイルにない id）も残す
     ・採用品は端末の設定を優先。薬効グループは端末で編集していなければファイルに合わせる */
  // マスタの項目の版。古い版のアプリが新しい項目（上限・対象年齢など）を落として取り込んだ端末でも、同じ rev のまま取り込み直せるようにする
  var MASTER_SCHEMA = 5;
  function mergeDistributedMaster(local, file){
    var rev = Number(file && file.rev) || 0;
    var fdrugs = (file && Array.isArray(file.drugs)) ? file.drugs.filter(function(d){ return d && typeof d === 'object' && d.id != null && Array.isArray(d.forms); }) : [];
    var fgroups = (file && Array.isArray(file.groups)) ? file.groups : [];
    var now = new Date().toISOString();
    if(!local || !Array.isArray(local.drugs) || !local.drugs.length){
      return { version:1, updatedAt:now, drugs:fdrugs, groups:fgroups,
               adopted: (file && Array.isArray(file.adopted)) ? file.adopted : [],
               baseRev:rev, editedIds:[], deletedIds:[], groupsEdited:false, schema:MASTER_SCHEMA };
    }
    var edited = Array.isArray(local.editedIds) ? local.editedIds.map(String) : [];
    var deleted = Array.isArray(local.deletedIds) ? local.deletedIds.map(String) : [];
    var byId = {}, inFile = {};
    local.drugs.forEach(function(d){ if(d && d.id != null) byId[String(d.id)] = d; });
    // 端末で編集した成分にも、配布マスタで新しく増えた項目（含量の問題用の販売規格 lineup・avoid）は同じ名前の剤形から補う
    var withNewFields = function(ld, fd){
      if(!ld || !Array.isArray(ld.forms) || !Array.isArray(fd.forms)) return ld;
      var c = {}; Object.keys(ld).forEach(function(k){ c[k] = ld[k]; });
      c.forms = ld.forms.map(function(lf){
        var ff = fd.forms.filter(function(x){ return x && lf && x.n === lf.n; })[0];
        if(!ff || !lf || typeof lf !== 'object') return lf;
        var o = {}; Object.keys(lf).forEach(function(k){ o[k] = lf[k]; });
        ['lineup', 'avoid'].forEach(function(k){ if(o[k] === undefined && Array.isArray(ff[k])) o[k] = ff[k].slice(); });
        return o;
      });
      return c;
    };
    var drugs = [];
    fdrugs.forEach(function(fd){
      var id = String(fd.id); inFile[id] = 1;
      if(deleted.indexOf(id) >= 0) return;
      drugs.push((edited.indexOf(id) >= 0 && byId[id]) ? withNewFields(byId[id], fd) : fd);
    });
    // 端末だけにある成分のうち、配布マスタに同じ名前の成分があるものは配布の方に一本化する（同じ薬が2つ並ばないように）
    var nm = function(x){ return String(x || '').normalize('NFKC').replace(/\s+/g, ''); };
    var byName = {}; drugs.forEach(function(d){ byName[nm(d.name)] = String(d.id); });
    var alias = (local.aliases && typeof local.aliases === 'object') ? local.aliases : {};
    local.drugs.forEach(function(ld){
      if(!ld || ld.id == null || inFile[String(ld.id)]) return;
      var same = byName[nm(ld.name)];
      if(same){ alias[String(ld.id)] = same; return; }
      byName[nm(ld.name)] = String(ld.id); drugs.push(ld);
    });
    var fix = function(ids){ var o = []; (Array.isArray(ids) ? ids : []).forEach(function(i){ var k = alias[String(i)] || String(i); if(o.indexOf(k) < 0) o.push(k); }); return o; };
    var lg = Array.isArray(local.groups) ? local.groups : [];
    var base = local.groupsEdited ? lg : fgroups, extra = local.groupsEdited ? fgroups : lg;
    var groups = [];
    // 同じ名前のグループは1つにまとめる（端末のグループ同士は成分を合わせ、配布の同名グループは足さない）
    base.concat(extra).forEach(function(g, i){
      if(!g || typeof g !== 'object') return;
      var hit = null; groups.forEach(function(x){ if(!hit && (x.id === g.id || nm(x.name) === nm(g.name))) hit = x; });
      if(hit){ if(i < base.length) hit.ids = fix(hit.ids.concat(Array.isArray(g.ids) ? g.ids : [])); return; }
      var c = {}; Object.keys(g).forEach(function(k){ c[k] = g[k]; }); c.ids = fix(g.ids); groups.push(c);
    });
    var adopted = (Array.isArray(local.adopted) && local.adopted.length) ? local.adopted
                : ((file && Array.isArray(file.adopted)) ? file.adopted : []);
    var out = {};
    Object.keys(local).forEach(function(k){ out[k] = local[k]; });
    out.version = 1; out.updatedAt = now; out.drugs = drugs; out.groups = groups; out.adopted = adopted;
    out.baseRev = rev; out.editedIds = edited; out.deletedIds = deleted; out.schema = MASTER_SCHEMA; out.aliases = alias;
    return out;
  }
  function fetchSharedMasterFile(manual){
    if(typeof fetch !== 'function') return;
    fetch('../drug-master.json?t=' + Date.now(), {cache:'no-store'})
      .then(r=>{ if(!r.ok) throw new Error('no file'); return r.json(); })
      .then(j=>{
        if(!j || !Array.isArray(j.drugs) || !j.drugs.length) throw new Error('bad');
        const local = loadSharedMaster();
        const rev = Number(j.rev) || 0;
        const base = local ? (Number(local.baseRev) || 0) : 0;
        const stale = rev > base || (rev > 0 && rev === base && (Number(local && local.schema) || 0) < MASTER_SCHEMA);
        if(local && !stale){
          if(manual) alert('共通マスタは最新です。');
          return;
        }
        const obj = mergeDistributedMaster(local, j);
        try{ localStorage.setItem(SHARED_MASTER_KEY, JSON.stringify(obj)); }catch(e){}
        applySharedMaster(obj);
        renderMasterView();
        render();
        if(manual) alert('共通マスタを最新版に更新しました。');
      })
      .catch(()=>{ if(manual) alert('drug-master.json が見つかりませんでした。'); });
  }

  // 起動時：配布マスタを確認（初回は取り込み、以後は新しい版があれば更新）
  if(location.protocol.indexOf('http') === 0){
    fetchSharedMasterFile(false);
  }
  renderMasterView();

  // ---------- 設定のバックアップ・復元 ----------
  const BACKUP_FORMAT = 'mixCalcBackup';
  const BACKUP_VERSION = 1;

  const backupToggle = document.getElementById('backupToggle');
  const backupPanel = document.getElementById('backupPanel');
  const exportBtn = document.getElementById('exportBtn');
  const importBtn = document.getElementById('importBtn');
  const importFileInput = document.getElementById('importFileInput');
  const backupToast = document.getElementById('backupToast');
  const defaultsRow = document.getElementById('defaultsRow');

  backupToggle.addEventListener('click', ()=>{
    const willOpen = !backupPanel.classList.contains('open');
    backupPanel.classList.toggle('open', willOpen);
    backupToggle.textContent = willOpen ? '閉じる' : '開く';
  });

  function showBackupToast(msg, isError){
    backupToast.textContent = msg;
    backupToast.classList.toggle('error', !!isError);
    backupToast.classList.add('show');
    setTimeout(()=>backupToast.classList.remove('show'), 3000);
  }

  // 現在の全設定を1つのオブジェクトにまとめる
  function collectSettings(){
    return {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      round: state.round,
      suggestions: NAME_SUGGESTIONS,
      drugAuditRules: drugAuditRules,
      presets: presets
    };
  }

  // 設定オブジェクトをアプリに反映する。
  // mode: 'replace'（全置き換え） | 'merge'（既存を残しつつ追加）
  function applySettings(data, mode){
    if(!data || typeof data !== 'object') return false;

    if(mode === 'replace'){
      if(typeof data.round === 'number' && data.round > 0){
        state.round = data.round;
      }
      if(Array.isArray(data.suggestions)){
        NAME_SUGGESTIONS = data.suggestions.slice();
      }
      if(data.drugAuditRules && typeof data.drugAuditRules === 'object'){
        drugAuditRules = JSON.parse(JSON.stringify(data.drugAuditRules));
      }
      if(Array.isArray(data.presets)){
        presets = JSON.parse(JSON.stringify(data.presets));
      }
    } else {
      // マージ：既存にないものだけ追加する（今使っている設定を壊さない）
      if(Array.isArray(data.suggestions)){
        data.suggestions.forEach(n=>{
          if(!NAME_SUGGESTIONS.includes(n)) NAME_SUGGESTIONS.push(n);
        });
      }
      if(data.drugAuditRules && typeof data.drugAuditRules === 'object'){
        Object.keys(data.drugAuditRules).forEach(name=>{
          if(!drugAuditRules[name]){
            drugAuditRules[name] = JSON.parse(JSON.stringify(data.drugAuditRules[name]));
          }
        });
      }
      if(Array.isArray(data.presets)){
        data.presets.forEach(p=>{
          if(!presets.some(existing => existing.name === p.name)){
            presets.push(JSON.parse(JSON.stringify(p)));
          }
        });
      }
    }

    // 保存して画面に反映
    persist();
    persistRules();
    savePresets(presets);
    syncChipUI('roundChips','roundCustom', state.round);
    renderManageList();
    renderRuleList();
    renderPresetChips();
    render();
    return true;
  }

  // 書き出し
  exportBtn.addEventListener('click', ()=>{
    try{
      const data = collectSettings();
      const json = JSON.stringify(data, null, 2);
      const blob = new Blob([json], {type:'application/json'});
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0,10).replace(/-/g,'');
      a.href = url;
      a.download = `水剤MIX調製計算_設定_${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(()=>URL.revokeObjectURL(url), 1000);
      showBackupToast('設定を書き出しました。');
    }catch(e){
      showBackupToast('書き出しに失敗しました。', true);
    }
  });

  // 復元
  importBtn.addEventListener('click', ()=>{
    importFileInput.click();
  });

  importFileInput.addEventListener('change', (e)=>{
    const file = e.target.files && e.target.files[0];
    if(!file) return;
    const reader = new FileReader();
    reader.onload = ()=>{
      let data = null;
      try{
        data = JSON.parse(reader.result);
      }catch(err){
        showBackupToast('ファイルを読み込めませんでした（JSON形式ではありません）。', true);
        importFileInput.value = '';
        return;
      }
      if(!data || data.format !== BACKUP_FORMAT){
        showBackupToast('このアプリのバックアップファイルではないようです。', true);
        importFileInput.value = '';
        return;
      }
      const replace = confirm(
        '復元方法を選んでください。\n\n' +
        '「OK」＝すべて置き換える（今の設定は破棄されます）\n' +
        '「キャンセル」＝追加のみ（今の設定は残し、ファイル側にしかないものを足します）'
      );
      applySettings(data, replace ? 'replace' : 'merge');
      showBackupToast(replace ? '設定を復元しました（置き換え）。' : '設定を追加しました（マージ）。');
      importFileInput.value = '';
    };
    reader.readAsText(file);
  });

  // ---------- リポジトリ同梱の初期設定（defaults.json）----------
  // アプリと同じ場所に defaults.json があれば読み込む。
  // ・localStorageが空（初回利用）の場合のみ自動で初期値として採用する
  // ・既に使い込んでいる端末の設定は勝手に上書きしない
  // ・ファイルが無い場合は何もしない（ローカルファイル単体での利用でも壊れない）
  let fetchedDefaults = null;

  function isFirstRun(){
    return !localStorage.getItem(STORAGE_KEY)
        && !localStorage.getItem(RULES_STORAGE_KEY)
        && !localStorage.getItem(PRESET_KEY);
  }

  function renderDefaultsRow(){
    if(!fetchedDefaults){
      defaultsRow.innerHTML = '';
      return;
    }
    const count = {
      presets: Array.isArray(fetchedDefaults.presets) ? fetchedDefaults.presets.length : 0,
      rules: fetchedDefaults.drugAuditRules ? Object.keys(fetchedDefaults.drugAuditRules).length : 0,
      names: Array.isArray(fetchedDefaults.suggestions) ? fetchedDefaults.suggestions.length : 0
    };
    defaultsRow.innerHTML = `
      <div class="defaults-info">
        共有の初期設定（defaults.json）が見つかりました。<br>
        定型処方${count.presets}件／鑑査ルール${count.rules}件／候補薬剤${count.names}件
      </div>
      <button class="backup-btn" id="applyDefaultsBtn" type="button" style="margin-top:8px;">共有の初期設定を取り込む</button>
    `;
    const btn = document.getElementById('applyDefaultsBtn');
    if(btn){
      btn.addEventListener('click', ()=>{
        const replace = confirm(
          '共有の初期設定を取り込みます。\n\n' +
          '「OK」＝すべて置き換える（この端末の設定は破棄されます）\n' +
          '「キャンセル」＝追加のみ（この端末の設定は残します）'
        );
        applySettings(fetchedDefaults, replace ? 'replace' : 'merge');
        showBackupToast(replace ? '共有の初期設定を取り込みました（置き換え）。' : '共有の初期設定を追加しました（マージ）。');
      });
    }
  }

  (function loadDefaultsJson(){
    // file:// で開いた場合はfetchが失敗することがあるが、その場合は静かに無視する
    fetch('defaults.json', {cache:'no-store'})
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if(!data || data.format !== BACKUP_FORMAT) return;
        fetchedDefaults = data;
        if(isFirstRun()){
          // 初回利用時のみ自動適用（既存設定がある端末では何もしない）
          applySettings(data, 'replace');
        }
        renderDefaultsRow();
      })
      .catch(()=>{ /* defaults.jsonが無い運用でも正常動作させる */ });
  })();

  // ===================== 音声入力（補助機能） =====================
  // 読み方のルール：[1日量の数字]を剤数ぶん → [分割数1桁] → [日数は必ず2桁]
  //   例) 7.2 / 4.8 / 分2 / 7日分 → 「ナナニ ヨンハチ ニ ゼロナナ」→ 7248207
  // 安全設計：
  //   ・認識結果は必ず画面に出し、利用者がタップして確定するまで入力欄には反映しない
  //   ・桁数や数値範囲が合わなければ解釈せず「もう一度」と促す（誤った値を黙って入れない）
  //   ・手入力・タップ入力はこれまでどおり使え、音声はあくまで補助

  const VOICE_DOSE_MIN  = 0.1;   // 1日量の下限(ml/日)。0.1〜0.2ml/日の処方もあり得るため
  const VOICE_DOSE_MAX  = 20.0;  // 1日量の上限(ml/日)。大きくするほど曖昧な候補が増える
  const VOICE_DIV_OK    = [1,2,3,4];
  const VOICE_MAX_DRUGS = 4;
  // 現実にあり得る処方日数だけを受け付ける。これにより桁落ちや誤認識を弾ける
  const VOICE_DAYS_OK = (() => {
    const s = new Set();
    for(let d = 1; d <= 31; d++) s.add(d);
    [35,42,49,56,60,63,70,84,90].forEach(d => s.add(d));
    return s;
  })();

  const voiceCard   = document.getElementById('voiceCard');
  const voiceMicBtn = document.getElementById('voiceMicBtn');
  const voiceStatus = document.getElementById('voiceStatus');
  const voiceResult = document.getElementById('voiceResult');

  // 読み上げ文字列を数字列に正規化する。
  // 音声認識はカタカナ・ひらがな・漢数字・「分」「に」などで返ってくることがあるため、
  // 既知の読みをすべて数字に寄せてから数字だけを取り出す。
  const VOICE_READINGS = [
    // 長い読みから順に置換する（「ナナ」を「ニ」より先に処理する必要があるため）
    ['ゼロ','0'],['ぜろ','0'],['マル','0'],['まる','0'],['レイ','0'],['れい','0'],
    ['キュウ','9'],['きゅう','9'],['キュー','9'],['きゅー','9'],
    ['イチ','1'],['いち','1'],
    ['サン','3'],['さん','3'],
    ['ヨン','4'],['よん','4'],
    ['ロク','6'],['ろく','6'],
    ['ナナ','7'],['なな','7'],['シチ','7'],['しち','7'],
    ['ハチ','8'],['はち','8'],
    ['ニ','2'],['に','2'],
    ['ゴ','5'],['ご','5'],
    ['シ','4'],['し','4'],
    ['ク','9'],['く','9'],
  ];
  const VOICE_KANJI = {'〇':'0','零':'0','一':'1','二':'2','三':'3','四':'4',
                       '五':'5','六':'6','七':'7','八':'8','九':'9'};

  // 読みを数字に置き換えるところまで。数字以外の文字は残す（区切り判定に使う）
  function voicePreNormalize(text){
    let s = String(text || '');
    s = s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    s = s.replace(/[〇零一二三四五六七八九]/g, c => VOICE_KANJI[c]);
    for(const [k,v] of VOICE_READINGS){ s = s.split(k).join(v); }
    return s;
  }

  function voiceNormalize(text){
    return voicePreNormalize(text).replace(/[^0-9]/g, '');
  }

  // 数字列を [1日量群, 分割数, 日数] に分解する。あり得る解釈をすべて返す。
  function voiceParse(digits){
    const n = digits.length;
    if(n < 5) return [];                       // 最低でも 1日量2桁+分1桁+日数2桁
    const div  = parseInt(digits[n-3], 10);
    const days = parseInt(digits.slice(n-2), 10);
    if(VOICE_DIV_OK.indexOf(div) === -1) return [];
    if(!VOICE_DAYS_OK.has(days)) return [];
    const block = digits.slice(0, n-3);
    const out = [];
    (function rec(i, drugs){
      if(i === block.length){
        if(drugs.length) out.push({ drugs: drugs.slice(), div: div, days: days });
        return;
      }
      if(drugs.length >= VOICE_MAX_DRUGS) return;
      for(const L of [2,3]){
        if(i + L > block.length) continue;
        // 2桁の先頭0は「0.6ml」などの1ml未満（＝ゼロロク）なので許可する。
        // 3桁の先頭0（060＝6.0）は2桁表記と同じ意味で候補が無駄に増えるだけなので弾く。
        if(L === 3 && block[i] === '0') continue;
        const v = parseInt(block.slice(i, i+L), 10) / 10;
        if(v >= VOICE_DOSE_MIN && v <= VOICE_DOSE_MAX) rec(i+L, drugs.concat(v));
      }
    })(0, []);
    return out;
  }

  // もっともらしい順に並べるためのスコア（実務での出やすさを反映）
  const VOICE_DAYS_W = {7:1.0,5:.85,14:.8,10:.7,3:.6,4:.55,28:.3,30:.3,21:.25,2:.2,1:.15};
  const VOICE_DIV_W  = {3:1.0,2:.95,1:.5,4:.35};
  function voiceScore(c){
    let s = (VOICE_DAYS_W[c.days] || .05) * (VOICE_DIV_W[c.div] || .05);
    s *= (c.drugs.length === 2) ? 1.0 : (c.drugs.length === 3 ? .7 : .3);
    for(const v of c.drugs) s *= (v >= 1.0 && v <= 12.0) ? 1.0 : (v <= 15 ? .35 : .1);
    return s;
  }

  // 1つの処方を state に流し込む（画面の再描画はしない）
  function voiceSetState(c, prn){
    state.div  = c.div;
    state.days = c.days;
    state.prn  = !!prn && c.div === 1;       // 頓用は分1のときだけ
    const next = c.drugs.map((v, i) => ({
      name: (state.drugs[i] && state.drugs[i].name) ? state.drugs[i].name : '',
      perDay: v
    }));
    while(next.length < 2) next.push({ name:'', perDay:null });
    state.drugs = next;
  }

  // 確定時：入力欄に反映する
  //   処方が1つ … いま開いているRpに入れる（薬剤名は消さずに残す）
  //   処方が複数 … Rp1〜RpN として作り直す
  function voiceApply(list, append, prn){
    let msg;
    if(append){
      // 「次」から読み始めた場合：今のRpはそのまま残し、続きのRpとして足す
      rpList[activeRpIndex] = cloneRpState(state);
      const firstNew = rpList.length;
      for(const c of list){
        const fresh = freshRpState();
        state.div = fresh.div; state.days = fresh.days;
        state.round = fresh.round; state.drugs = fresh.drugs;
        voiceSetState(c, prn);
        rpList.push(cloneRpState(state));
      }
      activeRpIndex = firstNew;            // 追加した最初のRpを開いて確認しやすくする
      const f = cloneRpState(rpList[activeRpIndex]);
      state.div = f.div; state.days = f.days; state.round = f.round; state.drugs = f.drugs;
      msg = (list.length > 1)
        ? `Rp${firstNew + 1}〜Rp${rpList.length}を追加しました。内容をご確認ください。`
        : `Rp${firstNew + 1}を追加しました。内容をご確認ください。`;

    } else if(list.length === 1){
      voiceSetState(list[0], prn);
      rpList[activeRpIndex] = cloneRpState(state);
      msg = '入力しました。内容をご確認ください。';

    } else {
      const built = [];
      for(const c of list){
        const fresh = freshRpState();
        state.div = fresh.div; state.days = fresh.days;
        state.round = fresh.round; state.drugs = fresh.drugs;
        voiceSetState(c, prn);
        built.push(cloneRpState(state));
      }
      rpList = built;
      activeRpIndex = 0;
      const f = cloneRpState(rpList[0]);
      state.div = f.div; state.days = f.days; state.round = f.round; state.drugs = f.drugs;
      msg = `Rp1〜Rp${list.length}に入力しました。内容をご確認ください。`;
    }

    syncPrnUI();
    syncChipUI('divChips','divCustom', state.div);
    syncChipUI('dayChips','dayCustom', state.days);
    syncChipUI('roundChips','roundCustom', state.round);
    render();

    voiceResult.innerHTML = '';
    voiceSetStatus(msg, false);
    scrollToResult();
  }

  // 「クリア」と言われたとき：タップで確定するまで消さない
  function voiceRenderClear(){
    voiceResult.innerHTML =
      '<div class="voice-cands">' +
      '<button type="button" class="voice-cand voice-cand-warn" id="voiceClearYes">すべてクリアする' +
      '<span class="vc-sub">Rpの入力内容・年齢・体重を消去します</span></button>' +
      '</div>' +
      '<button type="button" class="voice-retry" id="voiceRetryBtn">やめる</button>';
    document.getElementById('voiceClearYes').addEventListener('click', voiceDoClear);
    document.getElementById('voiceRetryBtn').addEventListener('click', () => {
      voiceResult.innerHTML = '';
      voiceSetStatus('タップして処方を読み上げ', false);
    });
    voiceSetStatus('クリアしますか？　ボタンをタップすると消去します。', false);
    scrollToVoice();
  }

  function voiceDoClear(){
    const cleared = freshRpState();
    state.div = cleared.div; state.days = cleared.days;
    state.round = cleared.round; state.drugs = cleared.drugs;
    rpList = [ cloneRpState(state) ];
    activeRpIndex = 0;
    patient.age = null;
    patient.weight = null;
    syncPatientUI();
    syncPrnUI();
    syncChipUI('divChips','divCustom', state.div);
    syncChipUI('dayChips','dayCustom', state.days);
    syncChipUI('roundChips','roundCustom', state.round);
    render();
    voiceResult.innerHTML = '';
    voiceSetStatus('クリアしました。', false);
  }

  function voiceSetStatus(msg, isError){
    voiceStatus.textContent = msg;
    voiceStatus.classList.toggle('error', !!isError);
  }

  // ---- 「つぎ」の区切り判定 ----
  // 読み上げは数字だけなので、数字でも記号でもない語が出てきたら
  // それは「つぎ」（またはその誤認識）とみなす。
  // 「次」は「月」「突き」などに誤認識されることが実機で確認されているため。
  const VOICE_SEP = '\u0001';
  const VOICE_CHG = '\u0002';
  // 「ヘンコウ」とその誤認識。数字が3桁以下なら、語が何に化けても変更として扱う
  const VOICE_CHANGE_WORDS = [
    'ヘンコウして','へんこうして','変更して',
    'ヘンコウ','へんこう','変更','ヘンコー','へんこー','返校','偏向','変向','変光','平衡','変更して'
  ].sort((x, y) => y.length - x.length);
  const VOICE_NEXT_WORDS = [
    'それから','つづいて','続いて','そして',
    'つぎ','ツギ','次ぎ','次','つづき','続き',
    '月','つき','ツキ','突き','付き','着き','継ぎ','尽き','過ぎ','すぎ','スギ'
  ].sort((a, b) => b.length - a.length);   // 長い語から置き換える
  // 数字の飾り（単位・記号）。これだけなら区切りとはみなさず、前後の数字をつなげる
  const VOICE_GLUE_WORDS = ['ミリリットル','ミリ','日分','ブン','ぶん','です','ます',
                            'ml','mL','ML','cc','分','日','本','回'];
  const VOICE_GLUE_CHARS = /[\s　、。,.\-－ー―‐/／・:：;；()（）「」]/g;

  // 読み上げを「数字のかたまり」と「区切り」に分解する
  function voiceTokenize(text){
    let s = String(text || '');
    for(const w of VOICE_CHANGE_WORDS) s = s.split(w).join(VOICE_CHG);
    for(const w of VOICE_NEXT_WORDS)  s = s.split(w).join(VOICE_SEP);
    for(const w of VOICE_GLUE_WORDS)  s = s.split(w).join('');
    // 長音を消す前に読みを数字へ（「キュー」＝9 を壊さないため）
    s = voicePreNormalize(s).replace(VOICE_GLUE_CHARS, '');

    const parts = [];
    let cur = '', lead = false, tail = false, sawDigit = false, onlySep = s.length > 0, chg = false;
    for(const ch of s){
      if(ch >= '0' && ch <= '9'){
        cur += ch; sawDigit = true; tail = false; onlySep = false;
      } else {
        if(ch === VOICE_CHG && !sawDigit) chg = true;
        if(ch !== VOICE_SEP) onlySep = false;
        if(cur){ parts.push(cur); cur = ''; }
        else if(!sawDigit) lead = true;
        tail = true;
      }
    }
    if(cur) parts.push(cur);
    return {
      parts,
      chg: chg && parts.length > 0,
      lead: lead && parts.length > 0,
      tail: (tail && parts.length > 0) || onlySep   // 「つぎ」だけで終わった発話も待機にする
    };
  }

  // 「つぎ」で区切って、複数の処方（Rp）をまとめて読み上げられるようにする
  function voiceSplitRx(text){
    return voiceTokenize(text).parts;
  }

  // 「クリア」などの指示かどうか（数字が主体の発話は処方入力とみなして除外する）
  function voiceIsClearCommand(text){
    const t = String(text || '').replace(/[\s　]/g, '');
    if(!t) return false;
    if(voiceNormalize(t).length >= 4) return false;
    return /クリア|くりあ|消去|しょうきょ|消して|けして|リセット|りせっと|全部消|ぜんぶけ/.test(t);
  }

  // 各Rpの候補を組み合わせて、処方全体としての解釈候補を作る
  function voiceComboScore(combo){
    let s = 1;
    for(const c of combo) s *= voiceScore(c);
    return s;
  }
  function voiceCombine(lists){
    let combos = [[]];
    for(const cands of lists){
      const next = [];
      for(const combo of combos){
        for(const c of cands.slice(0, 3)) next.push(combo.concat([c]));
      }
      combos = next.slice(0, 60);     // 組み合わせが増えすぎないよう上限を設ける
    }
    combos.sort((a, b) => voiceComboScore(b) - voiceComboScore(a));
    return combos;
  }

  // 分1の定期服用は実際にはほとんどないため（レボセチリジンの6ヵ月以上1歳未満など）、
  // 分1と読めたときは「頓用」の候補も並べて選べるようにする。数値は同じで表示だけが変わる。
  function voiceExpandPrn(combos){
    const out = [];
    for(const combo of combos){
      const hasDiv1 = combo.some(c => c.div === 1);
      if(!hasDiv1){ out.push({ combo, prn: false }); continue; }
      out.push({ combo, prn: true });    // 頓用のほうが出やすいので先に置く
      out.push({ combo, prn: false });
    }
    return out;
  }

  function voiceRenderCandidates(heard, digits, combos, append){
    const top  = voiceExpandPrn(combos.slice(0, 3)).slice(0, 4);
    const prnSplit = combos.length === 1 && top.length > 1;
    const base = append ? rpList.length : 0;   // 追加のときは今のRp数の続きから番号を振る
    let html = `<div class="voice-heard">聞き取り：${escapeHtml(heard)}　→　数字 ${escapeHtml(digits)}</div>`;
    html += '<div class="voice-cands">';
    top.forEach((v, i) => {
      const combo = v.combo, prn = v.prn;
      let inner;
      if(combo.length === 1 && !append){
        const c = combo[0];
        inner = escapeHtml(c.drugs.map(x => formatNum(x) + 'ml').join(' ／ ')) +
                `<span class="vc-sub">${voiceModeText(c, prn)} ／ ${c.days}${voiceDayUnit(c, prn)}分</span>`;
      } else {
        inner = combo.map((c, j) =>
          `Rp${base + j + 1}　` + escapeHtml(c.drugs.map(x => formatNum(x) + 'ml').join(' ／ ')) +
          `<span class="vc-sub">　${voiceModeText(c, prn)} ／ ${c.days}${voiceDayUnit(c, prn)}分</span>`
        ).join('');
      }
      // 頓用と分1の2択だけのときは「候補1/2」ではなく中身で見分けられるのでラベルを出さない
      const tag = (top.length > 1 && !prnSplit) ? `候補${i+1}` : '';
      html += `<button type="button" class="voice-cand" data-i="${i}">${tag}${inner}</button>`;
    });
    html += '</div>';
    html += '<button type="button" class="voice-retry" id="voiceRetryBtn">もう一度 読み上げる</button>';
    voiceResult.innerHTML = html;

    voiceResult.querySelectorAll('.voice-cand').forEach(btn => {
      btn.addEventListener('click', () => {
        const v = top[parseInt(btn.dataset.i, 10)];
        voiceApply(v.combo, append, v.prn);
      });
    });
    const retry = document.getElementById('voiceRetryBtn');
    if(retry) retry.addEventListener('click', () => voiceStart());

    voiceSetStatus(
      prnSplit       ? '分1は頓用の可能性もあります。どちらか選んでください。'
      : top.length > 1 ? '解釈が複数あります。正しいものを選んでください。'
      : append       ? `今のRpは残したまま Rp${base + 1} として追加します。`
      :                '内容を確認してタップすると入力されます。', false);
    scrollToVoice();
  }

  // 「次」で終わったか（続きを待つべきか）を判定する
  function voiceEndsWithNext(text){
    return voiceTokenize(text).tail;
  }
  // 「次」で始まったか（今のRpを残して追加すべきか）を判定する
  function voiceStartsWithNext(text){
    return voiceTokenize(text).lead;
  }

  let voiceSegments    = [];     // 「次」で区切られた処方の断片を順にためる
  let voiceResume      = false;  // 認識が切れた後、自動で聞き直すか
  let voiceResumeCount = 0;      // 連続で聞き直した回数（暴走防止）
  let voiceAppendMode  = false;  // 今のRpを残したまま、続きのRpとして足すか

  function voiceHandleText(alternatives){
    // 「クリア」の指示は、まだ何もためていないときだけ受け付ける
    if(!voiceSegments.length){
      for(const heard of alternatives){
        if(voiceIsClearCommand(heard)){ voiceRenderClear(); return; }
      }
      // 「ヘンコウ」：処方の読み上げは5桁以上なので、頭に語が付いた3桁以下は変更とみなす
      for(const alt of alternatives){
        const t = voiceTokenize(alt);
        const dg = t.parts.join('');
        if(dg.length >= 1 && dg.length <= 3 && (t.chg || t.lead)){
          const ch = voiceParseChange(dg);
          if(ch){ voiceResetBuffer(); voiceRenderChange(alt, dg, ch); return; }
        }
      }
      // 「次」から読み始めたら、今のRpは残して続きのRpとして足す
      // （今のRpが空のときは、そのまま今のRpに入れる）
      voiceAppendMode = voiceStartsWithNext(alternatives[0] || '') && rpHasContent(state);
    }

    const heard = alternatives[0] || '';

    // 「次」で終わっていたら、ここまでを覚えて続きの読み上げを待つ
    if(voiceEndsWithNext(heard) && voiceResumeCount < 8){
      voiceSegments = voiceSegments.concat(voiceSplitRx(heard));
      voiceResume = true;
      voiceResumeCount++;
      return;                    // 実際の聞き直しは onend で行う
    }

    // 単独の読み上げなら、第2候補以降の聞き取り結果も試す
    if(!voiceSegments.length){
      const append = voiceAppendMode;
      for(const alt of alternatives){
        const parts = voiceSplitRx(alt);
        if(!parts.length) continue;
        const r = voiceParseWithFallback(parts);
        if(r){
          voiceResetBuffer();
          voiceRenderCandidates(alt, r.parts.join(' ／ '), voiceCombine(r.lists), append);
          return;
        }
      }
      voiceFail(alternatives[0] || '');
      return;
    }

    // 「次」で分けて読み上げた場合は、ためた断片と合わせて確定する
    voiceSegments = voiceSegments.concat(voiceSplitRx(heard));
    voiceFinalize();
  }

  // ---- 「ヘンコウ」：用法・日数だけを変える ----
  // 桁数で何を変えるか決める（分割数は1桁、日数は2桁という既存ルールのおかげで曖昧さがない）
  //   1桁 → 分割数だけ ／ 2桁 → 日数だけ ／ 3桁 → 分割数＋日数
  function voiceParseChange(digits){
    let div = null, days = null;
    if(digits.length === 1)      { div = parseInt(digits, 10); }
    else if(digits.length === 2) { days = parseInt(digits, 10); }
    else if(digits.length === 3) { div = parseInt(digits[0], 10); days = parseInt(digits.slice(1), 10); }
    else return null;
    if(div !== null  && VOICE_DIV_OK.indexOf(div) === -1) return null;
    if(days !== null && !VOICE_DAYS_OK.has(days)) return null;
    if(div === null && days === null) return null;
    return { div, days };
  }

  function voiceApplyChange(ch, prn){
    const before = { div: state.div, days: state.days, prn: state.prn };
    if(ch.div !== null)  state.div  = ch.div;
    if(ch.days !== null) state.days = ch.days;
    state.prn = !!prn && state.div === 1;
    rpList[activeRpIndex] = cloneRpState(state);
    syncPrnUI();
    syncChipUI('divChips','divCustom', state.div);
    syncChipUI('dayChips','dayCustom', state.days);
    render();
    const modeOf = (d, p) => (p && d === 1) ? '頓用' : '分' + d;
    const unitOf = (d, p) => (p && d === 1) ? '回' : '日';
    const parts = [];
    if(modeOf(before.div, before.prn) !== modeOf(state.div, state.prn))
      parts.push(`${modeOf(before.div, before.prn)} → ${modeOf(state.div, state.prn)}`);
    if(before.days !== state.days || unitOf(before.div, before.prn) !== unitOf(state.div, state.prn))
      parts.push(`${before.days}${unitOf(before.div, before.prn)}分 → ${state.days}${unitOf(state.div, state.prn)}分`);
    voiceResult.innerHTML = '';
    voiceSetStatus(parts.length ? `${parts.join('、')} に変更しました。` : '変更しました。', false);
    scrollToResult();
  }

  function voiceRenderChange(heard, digits, ch){
    const newDiv  = (ch.div  !== null) ? ch.div  : state.div;
    const newDays = (ch.days !== null) ? ch.days : state.days;
    // 分1は頓用の可能性もあるので、処方の読み上げと同じく2択で出す
    const variants = (newDiv === 1) ? [true, false] : [false];
    let html = `<div class="voice-heard">聞き取り：${escapeHtml(heard)}　→　変更 ${escapeHtml(digits)}</div>`;
    html += '<div class="voice-cands">';
    variants.forEach((prn, i)=>{
      const mode = (prn && newDiv === 1) ? '頓用' : '分' + newDiv;
      const unit = (prn && newDiv === 1) ? '回' : '日';
      html += `<button type="button" class="voice-cand" data-i="${i}">` +
              `${mode} ／ ${newDays}${unit}分` +
              `<span class="vc-sub">薬剤はそのまま、用法と日数だけ変えます</span></button>`;
    });
    html += '</div>';
    html += `<button type="button" class="voice-retry" id="voiceRetry">もう一度 読み上げる</button>`;
    voiceResult.innerHTML = html;
    voiceResult.querySelectorAll('.voice-cand').forEach(btn=>{
      btn.addEventListener('click', ()=> voiceApplyChange(ch, variants[parseInt(btn.dataset.i, 10)]));
    });
    const retry = document.getElementById('voiceRetry');
    if(retry) retry.addEventListener('click', ()=> voiceStart());
    voiceSetStatus(variants.length > 1
      ? '分1は頓用の可能性もあります。どちらか選んでください。'
      : '用法・日数の変更です。タップで反映します。', false);
    scrollToVoice();
  }

  // 区切って解釈 → だめなら区切り無しでもう一度試す。
  // 「月」などを誤って区切りと判定してしまった場合の保険。
  function voiceParseWithFallback(parts){
    let lists = voiceParseSegments(parts);
    if(lists) return { parts, lists };
    if(parts.length > 1){
      const merged = [parts.join('')];
      lists = voiceParseSegments(merged);
      if(lists) return { parts: merged, lists };
    }
    return null;
  }

  // 各断片を解析する。1つでも解釈できなければ null を返す（部分的には入力しない）
  function voiceParseSegments(parts){
    const lists = [];
    for(const p of parts){
      const cands = voiceParse(voiceNormalize(p));
      if(!cands.length) return null;
      cands.sort((a, b) => voiceScore(b) - voiceScore(a));
      lists.push(cands);
    }
    return lists;
  }

  function voiceResetBuffer(){
    voiceSegments = [];
    voiceResume = false;
    voiceResumeCount = 0;
    voiceAppendMode = false;
  }

  // ためた断片をまとめて候補にする
  function voiceFinalize(){
    const segs   = voiceSegments.slice();
    const append = voiceAppendMode;
    voiceResetBuffer();
    if(!segs.length){ voiceFail(''); return; }
    const r = voiceParseWithFallback(segs);
    if(!r){ voiceFail(segs.join(' 次 ')); return; }
    voiceRenderCandidates(segs.join(' 次 '), r.parts.join(' ／ '),
      voiceCombine(r.lists), append);
  }

  // 解釈できなかったとき → 入力欄には一切触れない
  function voiceFail(heard){
    voiceResetBuffer();
    const digits = voiceNormalize(heard);
    voiceResult.innerHTML =
      `<div class="voice-heard">聞き取り：${escapeHtml(heard || '（無音）')}` +
      `${digits ? '　→　数字 ' + escapeHtml(digits) + `（${digits.length}桁）` : ''}</div>` +
      '<button type="button" class="voice-retry" id="voiceRetryBtn">もう一度 読み上げる</button>';
    const retry = document.getElementById('voiceRetryBtn');
    if(retry) retry.addEventListener('click', () => voiceStart());
    voiceSetStatus('うまく聞き取れませんでした。入力欄は変更していません。', true);
    scrollToVoice();
  }

  // ---- 音声認識本体 ----
  const VoiceSR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let voiceRecog = null;
  let voiceListening = false;

  function voiceStop(){
    if(voiceRecog){ try{ voiceRecog.stop(); }catch(e){} }
  }

  // resume=true のときは「次」で中断した続きを聞き直す（ためた断片を保持する）
  function voiceStart(resume){
    if(!VoiceSR) return;
    if(voiceListening){ voiceStop(); return; }
    scrollToVoice();                       // どこから押しても音声カードまで運ぶ

    if(!resume){
      voiceResetBuffer();
      voiceResult.innerHTML = '';
    }
    let recog;
    try{ recog = new VoiceSR(); }catch(e){
      voiceSetStatus('この端末では音声入力を利用できません。', true); return;
    }
    voiceRecog = recog;
    recog.lang = 'ja-JP';
    recog.continuous = false;      // 1回の発話で区切る（2回分が連結するのを防ぐ）
    recog.interimResults = false;
    recog.maxAlternatives = 5;     // 第2候補以降も解釈を試すため多めに受け取る

    recog.onstart = () => {
      voiceListening = true;
      voiceMicClass('waiting', false);
      voiceMicClass('listening', true);
      voiceSetStatus(voiceSegments.length
        ? `聞き取り中…　Rp${voiceSegments.length + 1} をどうぞ`
        : '聞き取り中…　処方を読み上げてください', false);
    };
    recog.onresult = (e) => {
      const alts = [];
      const res = e.results[0];
      for(let i = 0; i < res.length; i++) alts.push(res[i].transcript);
      voiceHandleText(alts);
    };
    recog.onerror = (e) => {
      // 「次」まで言って止まった場合は、ためた分で確定する
      if(e.error === 'no-speech' && voiceSegments.length){
        voiceResume = false;
        voiceFinalize();
        return;
      }
      const msg = {
        'not-allowed'       : 'マイクの使用が許可されていません。ブラウザの設定をご確認ください。',
        'service-not-allowed': 'マイクの使用が許可されていません。ブラウザの設定をご確認ください。',
        'no-speech'         : '音声が聞き取れませんでした。',
        'audio-capture'     : 'マイクが見つかりませんでした。',
        'network'           : '通信エラーが発生しました。',
        'aborted'           : ''
      }[e.error] || '音声入力でエラーが発生しました。';
      if(msg){ voiceResetBuffer(); voiceSetStatus(msg, true); }
    };
    recog.onend = () => {
      voiceListening = false;
      voiceMicClass('listening', false);

      // 「次」で終わっていたら、続きを聞くために自動で再開する
      if(voiceResume){
        voiceResume = false;
        voiceMicClass('waiting', true);
        voiceSetStatus(`Rp${voiceSegments.length}まで聞き取りました。続けて次の処方をどうぞ`, false);
        voiceResult.innerHTML =
          '<button type="button" class="voice-retry" id="voiceDoneBtn">ここまでで入力する</button>';
        const done = document.getElementById('voiceDoneBtn');
        if(done) done.addEventListener('click', () => {
          voiceResume = false;
          voiceStop();
          voiceFinalize();
        });
        setTimeout(() => voiceStart(true), 150);
        return;
      }
      voiceMicClass('waiting', false);
      if(voiceStatus.textContent.indexOf('聞き取り中') === 0){
        voiceSetStatus('タップして処方を読み上げ', false);
      }
    };

    try{ recog.start(); }
    catch(e){ voiceSetStatus('音声入力を開始できませんでした。', true); }
  }

  // ---------- 追従マイク（画面のどこからでも音声入力） ----------
  const voiceFab = document.getElementById('voiceFab');

  // カード内のマイクが画面に見えているときは追従マイクを出さない
  function updateVoiceFab(){
    if(!voiceFab) return;
    if(!VoiceSR || !voiceCard || voiceCard.style.display === 'none'){
      voiceFab.classList.remove('show');
      return;
    }
    let visible = false;
    if(voiceMicBtn && typeof voiceMicBtn.getBoundingClientRect === 'function'){
      const r = voiceMicBtn.getBoundingClientRect();
      const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
      visible = (r.height > 0 || r.width > 0) && r.bottom > 0 && r.top < vh;
    }
    voiceFab.classList.toggle('show', !visible);
  }

  // マイクの状態（聞いています／続きを待っています）を追従マイクにも映す
  function voiceMicClass(name, on){
    if(voiceMicBtn) voiceMicBtn.classList.toggle(name, !!on);
    if(voiceFab)    voiceFab.classList.toggle(name, !!on);
  }

  if(VoiceSR && voiceCard){
    voiceCard.style.display = '';          // 対応端末でのみ表示する
    voiceMicBtn.addEventListener('click', () => voiceStart());
    if(voiceFab){
      voiceFab.addEventListener('click', () => voiceStart());
      window.addEventListener('scroll', updateVoiceFab, { passive: true });
      window.addEventListener('resize', updateVoiceFab);
    }
    updateVoiceFab();
  }
  // 非対応ブラウザではカードごと隠れ、手入力だけで従来どおり使える
})();
