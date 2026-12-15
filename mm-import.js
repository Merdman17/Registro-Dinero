// Convierte la copia de seguridad de la app anterior (base SQLite "Respaldar_datos") al formato de Cuentas.
(function (root) {
  'use strict';
  const pad = n => String(n).padStart(2, '0');
  const isoLocal = ms => { const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const EMOJI = /^\s*((?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:[️‍\p{Emoji_Modifier}]|\p{Extended_Pictographic})*)\s*/u;
  const EMOJI_END = /\s*((?:\p{Extended_Pictographic})(?:[️‍\p{Emoji_Modifier}]|\p{Extended_Pictographic})*)\s*$/u;
  const GUESS = [[/fijo/i, '📌'], [/bizum|reembolso/i, '🔁'], [/inter[eé]s/i, '🏦'], [/inmobil/i, '🏠'], [/gasolin/i, '⛽'], [/restaur/i, '🍷'], [/bolsa/i, '📈'], [/otro/i, '➕']];
  function splitName(raw, type) {
    let name = String(raw || '').trim(), emoji = '';
    let m = name.match(EMOJI);
    if (m) { emoji = m[1]; name = name.slice(m[0].length).trim(); }
    else if ((m = name.match(EMOJI_END))) { emoji = m[1]; name = name.slice(0, name.length - m[0].length).trim(); }
    if (!emoji) emoji = (GUESS.find(([re]) => re.test(name)) || [null, type === 'ingreso' ? '💶' : '🏷️'])[1];
    return { name: name || 'Sin nombre', emoji };
  }

  function fromMoneyManager(SQL, bytes) {
    const db = new SQL.Database(bytes);
    const rows = sql => { try { const r = db.exec(sql); if (!r.length) return []; const { columns, values } = r[0]; return values.map(v => Object.fromEntries(columns.map((c, i) => [c, v[i]]))); } catch (e) { return []; } };
    const has = t => rows("select name from sqlite_master where type='table' and name='" + t + "'").length > 0;
    if (!has('INOUTCOME') || !has('ZCATEGORY')) { db.close(); throw new Error('Este archivo no parece una copia de la app anterior.'); }

    // Categorías: las de primer nivel; las subcategorías se juntan con su categoría madre
    const all = rows('select uid, NAME, TYPE, pUid, ORDERSEQ, C_IS_DEL from ZCATEGORY order by TYPE, ORDERSEQ');
    const parentOf = {};
    for (const c of all) parentOf[String(c.uid)] = c.pUid && c.pUid !== '0' ? String(c.pUid) : null;
    const top = uid => { let u = String(uid); for (let i = 0; i < 5 && parentOf[u]; i++) u = parentOf[u]; return u; };
    const cats = [];
    for (const c of all) {
      if (parentOf[String(c.uid)] || c.C_IS_DEL === 1) continue;
      const type = Number(c.TYPE) === 0 ? 'ingreso' : 'gasto';
      cats.push({ id: 'c' + String(c.uid).replace(/[^a-z0-9]/gi, '').slice(0, 12), src: String(c.uid), type, ...splitName(c.NAME, type) });
    }
    const idOf = {}; for (const c of cats) idOf[c.src] = c.id;

    // Presupuestos por categoría y límite total
    const budgets = rows('select b.targetUid, b.IS_TOTAL, a.AMOUNT from BUDGET b join BUDGET_AMOUNT a on a.budgetUid = b.uid where b.IS_DEL = 0 and a.IS_DEL = 0 and a.BUDGET_PERIOD = 0 and b.DO_TYPE = 1');
    let limit = 0;
    for (const b of budgets) {
      if (Number(b.IS_TOTAL) === 1) limit = Number(b.AMOUNT) || 0;
      else { const c = cats.find(c => c.src === top(b.targetUid)); if (c && b.AMOUNT > 0) c.budget = Math.round(b.AMOUNT * 100) / 100; }
    }

    // Movimientos: ingresos y gastos (los traspasos entre cuentas no cuentan)
    const tx = [];
    const ensureOther = type => { let c = cats.find(c => c.type === type && /^otros?$/i.test(c.name)); if (!c) { c = { id: 'cotro' + type, type, name: 'Otros', emoji: '➕' }; cats.push(c); idOf['__otro' + type] = c.id; } return c.id; };
    for (const t of rows("select uid, WDATE, ZDATE, DO_TYPE, AMOUNT_ACCOUNT, ZMONEY, ZCONTENT, ctgUid from INOUTCOME where IS_DEL = 0 and DO_TYPE in ('0','1') order by WDATE, ZDATE")) {
      const type = String(t.DO_TYPE) === '0' ? 'ingreso' : 'gasto';
      const amount = Math.round(Math.abs(Number(t.AMOUNT_ACCOUNT ?? t.ZMONEY) || 0) * 100) / 100;
      if (!amount || !/^\d{4}-\d{2}-\d{2}$/.test(t.WDATE || '')) continue;
      let cat = idOf[top(t.ctgUid)];
      if (!cat || cats.find(c => c.id === cat).type !== type) cat = ensureOther(type);
      tx.push({ id: 'm' + String(t.uid || tx.length).replace(/[^a-z0-9]/gi, '').slice(-10) + tx.length.toString(36), date: t.WDATE, type, amount, cat, note: String(t.ZCONTENT || '').trim() });
    }

    // Fijos que se repiten
    const rec = [];
    for (const r of rows('select uid, DO_TYPE, REPEAT_TYPE, NEXT_DATE, END_DATE, AMOUNT_SUB, ctgUid, MEMO, PAYEE from REPEATTRANSACTION where IS_DEL = 0')) {
      const type = Number(r.DO_TYPE) === 0 ? 'ingreso' : (Number(r.DO_TYPE) === 1 ? 'gasto' : null);
      if (!type || !r.NEXT_DATE) continue;
      const next = isoLocal(Number(r.NEXT_DATE)), d = new Date(Number(r.NEXT_DATE));
      const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      let cat = idOf[top(r.ctgUid)]; if (!cat) cat = ensureOther(type);
      rec.push({ id: 'r' + rec.length + Date.now().toString(36), type, amount: Math.round(Math.abs(Number(r.AMOUNT_SUB) || 0) * 100) / 100, cat, note: String(r.PAYEE || r.MEMO || '').trim(),
        day: d.getDate() === last ? 31 : d.getDate(), next, end: r.END_DATE > 0 && r.END_DATE < 4e12 ? isoLocal(Number(r.END_DATE)) : null });
    }
    db.close();

    // Sin límite total: la media de gasto de los últimos 12 meses cerrados, redondeada a 50
    if (!limit) {
      const now = new Date(), cur = now.getFullYear() + '-' + pad(now.getMonth() + 1), by = {};
      for (const t of tx) if (t.type === 'gasto' && t.date.slice(0, 7) < cur) by[t.date.slice(0, 7)] = (by[t.date.slice(0, 7)] || 0) + t.amount;
      const last12 = Object.keys(by).sort().slice(-12);
      limit = last12.length ? Math.round(last12.reduce((s, k) => s + by[k], 0) / last12.length / 50) * 50 : 1000;
    }
    for (const c of cats) delete c.src;
    return { v: 1, settings: { limit }, cats, tx, rec, created: Date.now() };
  }
  root.fromMoneyManager = fromMoneyManager;
})(typeof window !== 'undefined' ? window : globalThis);
