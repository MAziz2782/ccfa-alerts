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

function lineFor(l, ownerMail) {
  const who = (l.byEmail && lower(l.byEmail) === lower(ownerMail)) ? 'Owner' : (l.by || 'Someone');
  if (l.kind === 'edit' && l.to === 'Pending' && / added$/.test(l.note || '')) return { t: '\uD83D\uDCDD New ' + String(l.note).replace(/ added$/, '').toLowerCase() + ' \u2014 ' + (l.label || '') + ' (by ' + who + ')', urgent: true };
  return { t: '\u2022 ' + who + ': ' + logLine(l), urgent: false };
}

async function run(db, now) {
  const col = async (name, q) => { const s = await (q || db.collection(name)).get(); const o = {}; s.docs.forEach(d => { o[d.id] = d.data(); }); return o; };
  const cs = await db.doc('settings/notify').get(), cfg = cs.exists ? cs.data() : null;
  const ref = db.doc('private/alertState'), ss = await ref.get(), st = ss.exists ? ss.data() : {};
  if (!cfg || cfg.enabled === false || !cfg.server || (!cfg.topic && !(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID))) { await ref.set({ ...st, lastRun: now, lastNote: 'Server alerts are off in the app (Phone alerts > tick "The server sends the alerts")' }); console.log('off'); return; }
  const [machines, teams, sites, settings, requests] = await Promise.all([col('machines'), col('teams'), col('sites'), col('settings'), col('requests', db.collection('requests').where('status', '==', 'Pending'))]);
  const A = computeAlerts({ machines, teams, sites, settings, requests, nowMs: now, tz: 'Asia/Dubai' }).filter(a => !/^req:/.test(a.key));
  const next = {}; for (const a of A) next[a.key] = (st.sent && st.sent[a.key]) || now;
  if (!st.sent || !st.logTs) { await ref.set({ sent: next, logTs: now, lastRun: now, baselineAt: now, lastNote: 'First run: current alerts noted, nothing sent' }); console.log('baseline'); return; }
  const skip = lower(cfg.skipEmail), logs = []; let logTs = st.logTs;
  const ls = await db.collection('log').where('ts', '>', st.logTs).orderBy('ts').limit(40).get();
  ls.docs.forEach(d => { const l = d.data(); if (l.ts > logTs) logTs = l.ts; if (cfg.own || !(l.byEmail && lower(l.byEmail) === skip)) logs.push(l); });
  const fresh = A.filter(a => !st.sent[a.key]);
  if (!fresh.length && !logs.length) { await ref.set({ ...st, sent: next, logTs, lastRun: now, lastNote: 'Nothing new' }); console.log('nothing new'); return; }
  const lines = logs.map(l => lineFor(l, cfg.skipEmail)), parts = [];
  if (fresh.length) parts.push(buildMessage(fresh, []));
  if (lines.length) parts.push(lines.map(x => x.t).join('\n'));
  let text = parts.join('\n\n'); if (text.length > 3000) text = text.slice(0, 2960) + '\n\u2026 open the app for the rest';
  try { await send(cfg, text, fresh.some(a => a.lvl === 'bad') || lines.some(x => x.urgent)); await ref.set({ sent: next, logTs, lastRun: now, lastPush: now, lastNote: 'Sent ' + fresh.length + ' alerts and ' + logs.length + ' changes', lastError: '' }); console.log('sent', fresh.length, logs.length); }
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
