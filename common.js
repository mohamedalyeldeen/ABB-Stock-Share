// Shared logic: loading data, hashing access codes, computing each partner's position.
//
// Model:
//   months[]    monthly installments  { month:"YYYY-MM", date?, contributions:{pid:amount} }
//   extras[]    one-off payments      { date, partner, amount, note }  (e.g. the year-end top-up)
//   purchases[] share purchases       { date, priceStock?, unitCost, shares:{pid:n}, note }
//               unitCost = cost of one share in the contribution currency; cost_i = n * unitCost
// For each partner: paid = installments + extras, cost = sum of share costs,
// balance = paid - cost (> 0 cash waiting to buy shares, < 0 still owed on shares bought).
'use strict';

const SALT = 'abb-partners:';

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const hashCode = code => sha256(SALT + String(code).trim());

// Password service: a Google Apps Script web app (one URL, action in the body, sent as
// text/plain so the browser makes a simple CORS request) or a Cloudflare Worker (/change, /reset).
async function callAuthApi(api, action, payload) {
  api = String(api || '').trim().replace(/\/+$/, '');
  if (!api) throw new Error('خدمة تغيير الباسورد لسه مش متفعلة — كلّم المدير.');
  const isGas = /script\.google(usercontent)?\.com/.test(api);
  let res;
  try {
    res = await fetch(isGas ? api : api + '/' + action, {
      method: 'POST',
      headers: { 'Content-Type': isGas ? 'text/plain;charset=utf-8' : 'application/json' },
      body: JSON.stringify({ action, ...payload }),
    });
  } catch { throw new Error('مفيش اتصال بخدمة الباسورد، حاول تاني.'); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error || !j.ok) throw new Error(j.error || 'حصلت مشكلة (' + res.status + ')');
  return j;
}

async function loadJson(path) {
  const res = await fetch(path + '?t=' + Date.now(), { cache: 'no-store' });
  if (!res.ok) throw new Error('تعذر تحميل ' + path);
  return res.json();
}

const num = (v, d = 2) => (v == null || isNaN(v)) ? '—'
  : Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = v => (v == null || isNaN(v)) ? '—' : (v * 100).toFixed(2) + '%';
const sum = o => Object.values(o || {}).reduce((a, b) => a + (Number(b) || 0), 0);

const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return MONTHS_AR[m - 1] + ' ' + y;
}
function monthsBetween(a, b) { // whole months from YYYY-MM a to b
  const [y1, m1] = a.split('-').map(Number), [y2, m2] = b.split('-').map(Number);
  return (y2 - y1) * 12 + (m2 - m1);
}

function normalize(data) {
  data.months = data.months || [];
  data.extras = data.extras || [];
  data.purchases = data.purchases || [];
  data.months.forEach(m => m.contributions = m.contributions || {});
  data.purchases.forEach(p => p.shares = p.shares || {});
  return data;
}

// Current price in stock currency, and FX rate stock→contribution currency.
function currentQuote(data, price) {
  const s = data.settings;
  const manualPrice = Number(s.manualPrice) || null;
  const stockPrice = manualPrice || (price && price.price) || null;
  let fx = 1;
  if (s.contributionCurrency !== s.stockCurrency) {
    fx = Number(s.manualFx) || (price && price.fx && price.fx.rate) || null;
  }
  return {
    stockPrice, fx,
    local: stockPrice && fx ? stockPrice * fx : null, // one share in contribution currency
    previousClose: price && price.previousClose,
    time: manualPrice ? null : price && price.marketTime,
    manual: !!manualPrice,
  };
}

function computePositions(data, quote) {
  normalize(data);
  const s = data.settings;
  const lastMonth = data.months.length ? data.months[data.months.length - 1] : null;
  const partners = data.partners.map(p => ({ id: p.id, name: p.name, paid: 0, cost: 0, shares: 0, ledger: [] }));
  const byId = Object.fromEntries(partners.map(p => [p.id, p]));

  for (const m of data.months) for (const [id, v] of Object.entries(m.contributions)) {
    const p = byId[id], amt = Number(v) || 0;
    if (!p || !amt) continue;
    p.paid += amt;
    p.ledger.push({ date: m.date || m.month + '-01', kind: 'قسط ' + monthLabel(m.month), paid: amt });
  }
  for (const e of data.extras) {
    const p = byId[e.partner], amt = Number(e.amount) || 0;
    if (!p || !amt) continue;
    p.paid += amt;
    p.ledger.push({ date: e.date, kind: e.note || 'دفعة إضافية', paid: amt });
  }
  for (const b of data.purchases) for (const [id, n] of Object.entries(b.shares)) {
    const p = byId[id], sh = Number(n) || 0;
    if (!p || !sh) continue;
    const cost = sh * (Number(b.unitCost) || 0);
    p.shares += sh; p.cost += cost;
    p.ledger.push({ date: b.date, kind: 'شراء ' + sh + ' سهم' + (b.note ? ' — ' + b.note : ''), cost, shares: sh, unitCost: Number(b.unitCost), priceStock: b.priceStock });
  }

  const totalShares = partners.reduce((a, p) => a + p.shares, 0);
  const cycleEnd = s.cycleEnd || null;
  const remainingMonths = cycleEnd && lastMonth ? Math.max(0, monthsBetween(lastMonth.month, cycleEnd)) : 0;

  for (const p of partners) {
    p.ledger.sort((a, b) => a.date.localeCompare(b.date) || (a.cost ? 1 : -1));
    p.balance = p.paid - p.cost;
    p.ownership = totalShares ? p.shares / totalShares : 0;
    p.avgCost = p.shares ? p.cost / p.shares : null;
    p.monthly = lastMonth ? Number(lastMonth.contributions[p.id]) || 0 : 0;
    p.value = quote.local != null ? p.shares * quote.local : null;
    p.pnl = p.value != null ? p.value - p.cost : null;
    p.pnlPct = p.cost && p.pnl != null ? p.pnl / p.cost : null;
    // Year-end estimate: what the money collected by the end of the cycle buys, rounded UP.
    p.projected = p.balance + p.monthly * remainingMonths;
    if (quote.local && p.projected > 0) {
      p.estShares = Math.ceil(p.projected / quote.local - 1e-9);
      p.estTopUp = p.estShares * quote.local - p.projected;
    } else { p.estShares = 0; p.estTopUp = 0; }
  }
  const totals = {
    shares: totalShares,
    paid: partners.reduce((a, p) => a + p.paid, 0),
    cost: partners.reduce((a, p) => a + p.cost, 0),
    balance: partners.reduce((a, p) => a + p.balance, 0),
    value: quote.local != null ? totalShares * quote.local : null,
  };
  totals.pnl = totals.value != null ? totals.value - totals.cost : null;
  totals.pnlPct = totals.cost && totals.pnl != null ? totals.pnl / totals.cost : null;
  return { partners, totals, cycleEnd, remainingMonths };
}

// Daily series of (cost of shares held, market value of shares held) for one partner or the group.
function valueHistory(data, price, partnerId) {
  normalize(data);
  if (!price || !price.history || !price.history.length || !data.purchases.length) return [];
  const fxSame = data.settings.contributionCurrency === data.settings.stockCurrency;
  const fxMap = new Map((price.fxHistory || []).map(([d, r]) => [d, r]));
  const buys = data.purchases.map(b => {
    const n = partnerId ? Number(b.shares[partnerId]) || 0 : sum(b.shares);
    return { date: b.date, shares: n, cost: n * (Number(b.unitCost) || 0) };
  }).filter(b => b.shares).sort((a, b) => a.date.localeCompare(b.date));
  if (!buys.length) return [];
  const out = [];
  let lastFx = (price.fx && price.fx.rate) || 1;
  for (const [d, close] of price.history) {
    if (fxMap.has(d)) lastFx = fxMap.get(d);
    if (d < buys[0].date) continue;
    let shares = 0, cost = 0;
    for (const b of buys) { if (b.date > d) break; shares += b.shares; cost += b.cost; }
    out.push({ date: d, cost, value: shares * close * (fxSame ? 1 : lastFx) });
  }
  return out;
}
