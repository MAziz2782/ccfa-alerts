'use strict';
/* Same alert rules as the app (computeAlerts), written for the server. Pure functions: no Firebase here. */
const STANDBY = 'STANDBY';
const dayNo = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? Math.round(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 864e5) : null;
const fmtD = d => { const n = dayNo(d); return n == null ? '' : new Date(n * 864e5).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
function fmtDur(ms) { const mi = Math.max(0, Math.round(ms / 6e4)); if (mi < 60) return mi + ' min'; const hh = mi / 60; if (hh < 48) return (Math.round(hh * 10) / 10) + ' h'; return Math.floor(hh / 24) + ' d ' + Math.round(hh % 24) + ' h'; }
const dword = n => n === 0 ? 'today' : n === 1 ? 'tomorrow' : 'in ' + n + ' d';
const todayIn = (ms, tz) => new Date(ms).toLocaleDateString('en-CA', { timeZone: tz || 'Asia/Dubai' });

function computeAlerts({ machines, teams, sites, settings, requests, nowMs, tz }) {
  const A = [], today = todayIn(nowMs, tz), T = dayNo(today);
  const cfg = { vacDays: 3, balPct: 5, maintDays: 7, ...((settings.alerts) || {}) };
  const add = (key, lvl, text) => A.push({ key, lvl, text });
  /* vacations */
  const people = {};
  for (const t of Object.values(teams)) for (const p of (t.members || [])) if (p && p.emp != null) people[p.emp] = p;
  for (const p of Object.values(people)) {
    const v = p.vac || {}, L = dayNo(v.left), D = dayNo(v.due), B = dayNo(v.back), N = dayNo(v.next);
    if (L != null && B == null && D != null) {
      if (D < T) add('vac:' + p.emp + ':ended:' + v.due, 'bad', p.name + ' — vacation ended ' + (T - D) + ' d ago, not back yet');
      else if (L <= T && D - T <= cfg.vacDays) add('vac:' + p.emp + ':ends:' + v.due, 'warn', p.name + ' — vacation ends ' + dword(D - T) + ' (' + fmtD(v.due) + ')');
    }
    if (L != null && B == null && L > T && L - T <= cfg.vacDays) add('vac:' + p.emp + ':starts:' + v.left, 'warn', p.name + ' — vacation starts ' + dword(L - T) + ' (' + fmtD(v.left) + ')');
    if (N != null && N >= T && N - T <= cfg.vacDays && !(L != null && B == null)) add('vac:' + p.emp + ':next:' + v.next, 'warn', p.name + ' — next vacation ' + dword(N - T) + ' (' + fmtD(v.next) + ')');
  }
  /* breakdowns */
  for (const [id, m] of Object.entries(machines)) { const d = m.down || [], od = d[d.length - 1]; if (od && od.b == null) add('down:' + id + ':' + od.a, 'bad', id + ' — broken down for ' + fmtDur(nowMs - od.a) + (od.why ? ' (' + od.why + ')' : '')); }
  /* maintenance */
  for (const [id, m] of Object.entries(machines)) {
    const nx = (m.maint || {}).next, k = dayNo(nx); if (k == null) continue; const n = k - T;
    if (n < 0) add('maint:' + id + ':' + nx + ':over', 'bad', id + ' — maintenance overdue by ' + (-n) + ' d (was due ' + fmtD(nx) + ')');
    else if (n <= cfg.maintDays) add('maint:' + id + ':' + nx + ':soon', 'warn', id + ' — maintenance due ' + dword(n) + ' (' + fmtD(nx) + ')');
  }
  /* sites running out of piles */
  const totals = (settings.siteTotals || {}).map || {}, sprod = (settings.siteProd || {}).map || {};
  const names = new Set(Object.values(machines).map(m => m.site || 'No site')); for (const d of Object.values(sites)) if (d && d.name) names.add(d.name);
  const prodSite = s => !!s && s !== 'No site' && s !== STANDBY && !/workshop/i.test(s);
  const at = s => Object.keys(machines).filter(id => (machines[id].site || 'No site') === s);
  for (const sn of names) {
    const tot = totals[sn] == null ? null : Number(totals[sn]); if (!(tot > 0) || sn === STANDBY) continue;
    const multi = prodSite(sn) && at(sn).length > 1;
    const done = multi ? (Number((sprod[sn] || {}).done) || 0) : at(sn).reduce((a, id) => a + (Number(machines[id].done) || 0), 0);
    const bal = Math.max(0, tot - done), left = bal / tot * 100;
    if (bal <= 0) add('bal:' + sn + ':' + tot + ':full', 'bad', sn + ' — reached 100% (' + tot + ' piles)');
    else if (left <= cfg.balPct) add('bal:' + sn + ':' + tot + ':low', 'bad', sn + ' — only ' + (Math.round(left * 10) / 10) + '% left (' + bal + ' of ' + tot + ' piles)');
  }
  /* requests waiting for the admin */
  for (const [id, r] of Object.entries(requests)) {
    if (r.status !== 'Pending') continue;
    const who = r.kind === 'leave' ? ((people[r.emp] || {}).name || (r.emp ? 'Emp ' + r.emp : 'someone')) : (r.title || 'material');
    const days = Math.floor((nowMs - (r.ts || nowMs)) / 864e5), label = r.kind === 'leave' ? 'leave request' : 'material request';
    add('req:' + id, days >= 3 ? 'bad' : 'warn', 'New ' + label + ' waiting for your decision: ' + who + (r.by ? ' (from ' + r.by + ')' : ''));
    if (days >= 3) add('req3:' + id, 'bad', label + ' (' + who + ') is waiting ' + days + ' days');
  }
  return A;
}

function logLine(l) {
  const lb = l.label || '';
  if (l.kind === 'move') return 'Machine ' + lb + ' moved from ' + (l.from || '—') + ' to ' + (l.to || '—');
  if (l.kind === 'pmove') return lb + ' moved from ' + (l.from || '—') + ' to ' + (l.to || '—');
  if (l.kind === 'edit') return lb + ' — ' + (l.note || '') + (l.from || l.to ? ': ' + (l.from || '') + ' → ' + (l.to || '') : '');
  if (l.kind === 'add') return lb + ' added' + (l.to && l.to !== '—' ? ' to ' + l.to : '');
  return lb + ' removed' + (l.from && l.from !== '—' ? ' (was in ' + l.from + ')' : '');
}

function buildMessage(newAlerts, logs, max) {
  const out = [];
  if (newAlerts.length) { out.push('NEW ALERTS'); for (const a of newAlerts) out.push((a.lvl === 'bad' ? '\uD83D\uDD34 ' : '\uD83D\uDFE0 ') + a.text); }
  if (logs.length) { if (out.length) out.push(''); out.push('CHANGES BY OTHERS'); for (const l of logs) out.push('\u2022 ' + (l.by || 'Someone') + ': ' + logLine(l)); }
  let t = out.join('\n'); const lim = max || 1500;
  if (t.length > lim) { const lines = out.slice(); while (lines.join('\n').length > lim - 40 && lines.length > 2) lines.pop(); t = lines.join('\n') + '\n\u2026 open the app for the rest'; }
  return t;
}
module.exports = { computeAlerts, logLine, buildMessage, dayNo, fmtD, fmtDur };
