// Shared logic: loading data, hashing access codes, computing each partner's position.
'use strict';

const SALT = 'abb-partners:';

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const hashCode = code => sha256(SALT + String(code).trim());

async function loadJson(path) {
  const res = await fetch(path + '?t=' + Date.now(), { cache: 'no-store' });
  if (!res.ok) throw new Error('تعذر تحميل ' + path);
  return res.json();
}

const num = (v, d = 2) => (v == null || isNaN(v)) ? '—'
  : Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = v => (v == null || isNaN(v)) ? '—' : (v * 100).toFixed(2) + '%';

const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return MONTHS_AR[m - 1] + ' ' + y;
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
    previousClose: price && price.previousClose,
    time: manualPrice ? null : price && price.marketTime,
    manual: !!manualPrice,
  };
}

// Each month's shares are split in proportion to what each partner paid that month.
// A month with no shares yet counts as cash (not invested) at its paid value.
function computePositions(data, quote) {
  const partners = data.partners.map(p => ({
    id: p.id, name: p.name, paid: 0, invested: 0, shares: 0, cash: 0, rows: [],
  }));
  const byId = Object.fromEntries(partners.map(p => [p.id, p]));
  let totalShares = 0, totalPaid = 0, totalCash = 0;

  for (const m of data.months) {
    const contrib = m.contributions || {};
    const monthTotal = Object.values(contrib).reduce((a, b) => a + (Number(b) || 0), 0);
    const bought = Number(m.shares) || 0;
    totalShares += bought;
    totalPaid += monthTotal;
    if (!bought) totalCash += monthTotal;
    for (const [id, amtRaw] of Object.entries(contrib)) {
      const amt = Number(amtRaw) || 0;
      const p = byId[id];
      if (!p || !amt) continue;
      const share = monthTotal ? amt / monthTotal : 0;
      const sh = bought * share;
      p.paid += amt;
      if (bought) { p.invested += amt; p.shares += sh; } else { p.cash += amt; }
      p.rows.push({ month: m.month, date: m.date, amount: amt, share, shares: sh, bought: !!bought, priceCHF: m.price });
    }
  }

  const last = data.months[data.months.length - 1];
  const lastTotal = last ? Object.values(last.contributions || {}).reduce((a, b) => a + (Number(b) || 0), 0) : 0;

  for (const p of partners) {
    p.ownership = totalShares ? p.shares / totalShares : 0;
    p.currentSplit = last && lastTotal ? (Number(last.contributions[p.id]) || 0) / lastTotal : 0;
    p.avgCost = p.shares ? p.invested / p.shares : null; // contribution currency per share
    if (quote.stockPrice && quote.fx) {
      p.value = p.shares * quote.stockPrice * quote.fx + p.cash;
      p.pnl = p.value - p.paid;
      p.pnlPct = p.paid ? p.pnl / p.paid : 0;
    } else { p.value = p.pnl = p.pnlPct = null; }
  }
  const totals = {
    shares: totalShares, paid: totalPaid, cash: totalCash,
    value: quote.stockPrice && quote.fx ? totalShares * quote.stockPrice * quote.fx + totalCash : null,
  };
  if (totals.value != null) { totals.pnl = totals.value - totals.paid; totals.pnlPct = totals.paid ? totals.pnl / totals.paid : 0; }
  return { partners, totals };
}

// Daily series of (cumulative paid, market value) for one partner (or the whole group).
function valueHistory(data, price, partnerId) {
  if (!price || !price.history || !price.history.length || !data.months.length) return [];
  const fxSame = data.settings.contributionCurrency === data.settings.stockCurrency;
  const fxMap = new Map((price.fxHistory || []).map(([d, r]) => [d, r]));
  const events = data.months.map(m => {
    const contrib = m.contributions || {};
    const total = Object.values(contrib).reduce((a, b) => a + (Number(b) || 0), 0);
    const amt = partnerId ? Number(contrib[partnerId]) || 0 : total;
    const share = total ? amt / total : 0;
    return { date: m.date || (m.month + '-01'), paid: amt, shares: (Number(m.shares) || 0) * share, bought: !!Number(m.shares) };
  }).sort((a, b) => a.date.localeCompare(b.date));
  const start = events[0].date;
  const out = [];
  let lastFx = (price.fx && price.fx.rate) || 1;
  for (const [d, close] of price.history) {
    if (d < start) { if (fxMap.has(d)) lastFx = fxMap.get(d); continue; }
    if (fxMap.has(d)) lastFx = fxMap.get(d);
    const fx = fxSame ? 1 : lastFx;
    let paid = 0, shares = 0, cash = 0;
    for (const e of events) {
      if (e.date > d) break;
      paid += e.paid;
      if (e.bought) shares += e.shares; else cash += e.paid;
    }
    out.push({ date: d, paid, value: shares * close * fx + cash });
  }
  return out;
}
