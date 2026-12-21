'use strict';
/* Runs on GitHub Actions every 5 minutes (free). Finds new alerts and changes made in the app and sends them to your phone:
   through Telegram if TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set, otherwise through ntfy (topic from the app). */
const admin = require('firebase-admin');
const { computeAlerts, logLine, buildMessage } = require('./alerts');
const lower = x => String(x || '').toLowerCase();

async function send(cfg, text, urgent) {
  const tg = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (tg && chat) {
    const res = await fetch('https://api.telegram.org/bot' + tg + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text: 'CCFA Crew Board\n' + text, disable_notification: !urgent }) });
    if (!res.ok) throw new Error('telegram ' + res.status + ' ' + (await res.text()).slice(0, 150));
    return;
  }
  const res = await fetch('https://ntfy.sh/' + encodeURIComponent(cfg.topic), { method: 'POST', headers: { Title: 'CCFA Crew Board', Priority: urgent ? 'high' : 'default', Tags: urgent ? 'rotating_light' : 'bell' }, body: text });
  if (!res.ok) throw new Error('ntfy ' + res.status + ' ' + (await res.text()).slice(0, 120));
}

/* Notifications on the phones (Firebase Cloud Messaging). Tokens are saved by the app in users/{uid}.fcm */
async function pushTo(db, users, uids, title, body, link) {
  const tokens = [], owner = {};
  uids.forEach(u => ((users[u] && users[u].fcm) || []).forEach(t => { if (t && !owner[t]) { owner[t] = u; tokens.push(t); } }));
  if (!tokens.length) return 0;
  const res = await admin.messaging().sendEachForMulticast({ tokens, webpush: { notification: { title, body: body.length > 900 ? body.slice(0, 880) + '\u2026' : body }, fcmOptions: { link: link || '/' } } });
  const dead = {};
  res.responses.forEach((r, i) => { const c = r.error && r.error.code; if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token' || c === 'messaging/invalid-argument') (dead[owner[tokens[i]]] = dead[owner[tokens[i]]] || []).push(tokens[i]); });
  for (const u of Object.keys(dead)) { try { await db.doc('users/' + u).update({ fcm: ((users[u] && users[u].fcm) || []).filter(t => !dead[u].includes(t)) }); } catch (_) {} }
  return res.successCount;
}
const dubai = now => { const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false, weekday: 'short' }).formatToParts(now), g = t => (p.find(x => x.type === t) || {}).value; return { day: g('year') + '-' + g('month') + '-' + g('day'), hour: Number(g('hour')) % 24, wd: g('weekday') }; };
/* Once a day, after the set hour: engineers whose site has no piles today get a reminder */
async function remindEngineers(db, users, machines, settings, st, now) {
  const cfg = settings.push || {}, H = cfg.remindHour == null ? 17 : Number(cfg.remindHour), t = dubai(now);
  if (t.wd === 'Sun' || t.hour < H || st.remindDay === t.day) return null;
  const em = (settings.engEmails || {}).map || {}, sprod = (settings.siteProd || {}).map || {}, byMail = {};
  Object.keys(users).forEach(u => { const e = lower(users[u].email); if (e) byMail[e] = u; });
  const sites = {}; Object.values(machines).forEach(m => { if (m.site) sites[m.site] = (sites[m.site] || 0); (m.daily || []).forEach(e => { if (e && e.d === t.day && m.site) sites[m.site] += Number(e.n) || 0; }); });
  Object.keys(sprod).forEach(sn => { const sp = sprod[sn] || {}; [...(sp.daily || []), ...((sp.gone || []).flatMap(g => g.daily || []))].forEach(e => { if (e && e.d === t.day && sn in sites) sites[sn] += Number(e.n) || 0; }); });
  const reminded = [];
  for (const sn of Object.keys(sites)) { if (sites[sn] > 0) continue; const u = byMail[lower(em[sn])]; if (!u) continue;
    const n = await pushTo(db, users, [u], 'CCFA \u2014 daily report', 'No piles written yet today for ' + sn + '. Please add today\u2019s production in the app.', '/#report');
    if (n) reminded.push(sn + ' (' + (users[u].name || users[u].email) + ')'); }
  return { day: t.day, reminded };
}

function lineFor(l, ownerMail) {
  const who = (l.byEmail && lower(l.byEmail) === lower(ownerMail)) ? 'Owner' : (l.by || 'Someone');
  if (l.kind === 'edit' && l.to === 'Pending' && / added$/.test(l.note || '')) return { t: '\uD83D\uDCDD New ' + String(l.note).replace(/ added$/, '').toLowerCase() + ' \u2014 ' + (l.label || '') + ' (by ' + who + ')', urgent: true };
  return { t: '\u2022 ' + who + ': ' + logLine(l), urgent: false };
}

async function run(db, now) {
  const col = async (name, q) => { const s = await (q || db.collection(name)).get(); const o = {}; s.docs.forEach(d => { o[d.id] = d.data(); }); return o; };
  const cs = await db.doc('settings/notify').get(), cfg = cs.exists ? cs.data() : null;
  const ref = db.doc('private/alertState'), ss = await ref.get(), st = ss.exists ? ss.data() : {};
  const users = await col('users'), bosses = Object.keys(users).filter(u => users[u].role === 'admin' && (users[u].fcm || []).length);
  /* engineer reminders work even when the other alerts are off */
  try { const [machines0, settings0] = await Promise.all([col('machines'), col('settings')]); const r = await remindEngineers(db, users, machines0, settings0, st, now);
    if (r) { st.remindDay = r.day; st.lastRemind = r.reminded.join(', ') || 'everyone reported'; await ref.set({ ...st, remindDay: r.day, lastRemind: r.reminded.join(', ') || 'everyone reported' }, { merge: true });
      if (r.reminded.length && bosses.length) await pushTo(db, users, bosses, 'CCFA \u2014 reminders sent', 'No piles yet today: ' + r.reminded.join(', '), '/#report'); } }
  catch (e) { console.error('reminders: ' + (e.message || e)); }
  const keep = { remindDay: st.remindDay || '', lastRemind: st.lastRemind || '' };
  if (!cfg || cfg.enabled === false || !cfg.server || (!cfg.topic && !bosses.length && !(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID))) { await ref.set({ ...st, lastRun: now, lastNote: 'Server alerts are off in the app (Phone alerts > tick "The server sends the alerts")' }); console.log('off'); return; }
  const [machines, teams, sites, settings, requests] = await Promise.all([col('machines'), col('teams'), col('sites'), col('settings'), col('requests', db.collection('requests').where('status', '==', 'Pending'))]);
  const A = computeAlerts({ machines, teams, sites, settings, requests, nowMs: now, tz: 'Asia/Dubai' }).filter(a => !/^req:/.test(a.key));
  const next = {}; for (const a of A) next[a.key] = (st.sent && st.sent[a.key]) || now;
  if (!st.sent || !st.logTs) { await ref.set({ ...keep, sent: next, logTs: now, lastRun: now, baselineAt: now, lastNote: 'First run: current alerts noted, nothing sent' }); console.log('baseline'); return; }
  const skip = lower(cfg.skipEmail), logs = []; let logTs = st.logTs;
  const ls = await db.collection('log').where('ts', '>', st.logTs).orderBy('ts').limit(40).get();
  ls.docs.forEach(d => { const l = d.data(); if (l.ts > logTs) logTs = l.ts; if (cfg.own || !(l.byEmail && lower(l.byEmail) === skip)) logs.push(l); });
  const fresh = A.filter(a => !st.sent[a.key]);
  if (!fresh.length && !logs.length) { await ref.set({ ...st, sent: next, logTs, lastRun: now, lastNote: 'Nothing new' }); console.log('nothing new'); return; }
  const lines = logs.map(l => lineFor(l, cfg.skipEmail)), parts = [];
  if (fresh.length) parts.push(buildMessage(fresh, []));
  if (lines.length) parts.push(lines.map(x => x.t).join('\n'));
  let text = parts.join('\n\n'); if (text.length > 3000) text = text.slice(0, 2960) + '\n\u2026 open the app for the rest';
  const urgent = fresh.some(a => a.lvl === 'bad') || lines.some(x => x.urgent);
  let pushed = 0; try { if (bosses.length) pushed = await pushTo(db, users, bosses, urgent ? 'CCFA \u2014 needs attention' : 'CCFA Crew Board', text, '/#alerts'); } catch (e) { console.error('push: ' + (e.message || e)); }
  const other = !!(cfg.topic || (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID));
  try { if (other) await send(cfg, text, urgent); else if (!pushed) throw new Error('no phone has notifications turned on'); await ref.set({ ...keep, sent: next, logTs, lastRun: now, lastPush: now, lastNote: 'Sent ' + fresh.length + ' alerts and ' + logs.length + ' changes', lastError: '' }); console.log('sent', fresh.length, logs.length); }
  catch (e) { console.error(String(e.message || e)); await ref.set({ ...st, lastRun: now, lastError: String(e.message || e) }); process.exitCode = 1; }
}
module.exports = { run };
if (require.main === module) {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) { console.error('The secret FIREBASE_SERVICE_ACCOUNT is missing (repository Settings > Secrets and variables > Actions).'); process.exit(1); }
  let sa; try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); } catch (e) { console.error('FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the whole content of the key file.'); process.exit(1); }
  admin.initializeApp({ credential: admin.credential.cert(sa) });
  const db = admin.firestore(); db.settings({ ignoreUndefinedProperties: true });
  run(db, Date.now()).then(() => process.exit(process.exitCode || 0), e => { console.error(e); process.exit(1); });
}
