// YXL push notifications, sent from Google's servers (skycare-yxl project):
//  • carAlerts  — 11 AM and 4 PM Sioux Lookout time: low fuel (¼ or less), check-engine light (with its codes),
//                 battery, service due within 500 km. Same rules as YKF's car-alerts job; each car/issue is sent
//                 once a day. Unlike YKF's job, a car with only live GPS data (nothing logged by hand yet) is checked too.
//  • damagePush — when someone reports damage on the car check-in page (mxNotifQueue), every phone with
//                 notifications on is told right away.
// The push key's private half is the VAPID_PRIVATE_KEY secret (set with setup-push-key.cjs); the public half is
// in vapid-public.json and in baseConfig.js.
const BOUNCIE_WORKER_URL = 'https://bouncie-proxy.skycare.workers.dev';
const APP_URL = 'https://aristihernandez-svg.github.io/groomers-yxl/';
const ICON = APP_URL + 'cars/groomers-icon-192.png';
const FUEL_PCT = { 'Empty': 0, '1/4': 0.25, '1/2': 0.5, '3/4': 0.75, 'Full': 1 };
const FUEL_ALERT_PCT = 0.25;

// What to alert about, from the cars (key → name), what was logged by hand (crewCarData/all) and live Bouncie data
function buildCarAlerts(carNames, logged, bouncie) {
  const alerts = [];
  for (const [key, name] of Object.entries(carNames)) {
    const d = logged[key] || {}, b = bouncie[key], bOk = b && b.status === 'ok';
    // fuel: live Bouncie % first, else the gauge logged by hand
    const fuelPct = bOk && b.fuelLevel != null ? b.fuelLevel / 100 : (FUEL_PCT[d.fuel] ?? null);
    if (fuelPct != null && fuelPct <= FUEL_ALERT_PCT) {
      const fuelLabel = bOk && b.fuelLevel != null ? `${Math.round(b.fuelLevel)}%` : d.fuel;
      alerts.push({ key, type: 'fuel', message: `⛽ ${name} is at ${fuelLabel} — needs fuel!` });
    }
    if (bOk && b.milOn) {
      const codeList = (b.dtcList || []).map(x => typeof x === 'string' ? x : (x && x.code) || '').filter(Boolean);
      alerts.push({ key, type: 'engine', message: `🚨 ${name} check engine light is ON!${codeList.length ? ` (codes: ${codeList.join(', ')})` : ''}` });
    }
    if (bOk && (b.battery === 'low' || b.battery === 'shutdown')) {
      alerts.push({ key, type: 'battery', message: `🔋 ${name} battery alert — ${b.battery}!` });
    }
    const current = parseFloat(d.currentKm), next = parseFloat(d.nextServiceKm);
    if (!isNaN(current) && !isNaN(next) && next - current <= 500 && next - current >= 0) {
      alerts.push({ key, type: 'service', message: `🔧 ${name} needs service in ${Math.round(next - current)} km!` });
    }
  }
  return alerts;
}

// Send one notification to every subscribed phone; forget phones whose subscription has expired
async function sendToAll(db, webpush, keys, note) {
  const snap = await db.collection('pushSubscriptions').get();
  const subs = snap.docs.map(d => ({ id: d.id, sub: d.data().sub })).filter(d => d.sub);
  if (!subs.length) { console.log('No phones have notifications on — nothing sent:', note.body); return 0; }
  const payload = JSON.stringify({ icon: ICON, badge: ICON, url: APP_URL, ...note });
  const opts = { vapidDetails: { subject: 'mailto:aristihernandez@gmail.com', publicKey: keys.publicKey, privateKey: keys.privateKey } };
  const results = await Promise.allSettled(subs.map(d => webpush.sendNotification(d.sub, payload, opts)));
  const stale = subs.filter((_, i) => results[i].status === 'rejected' && [404, 410].includes(results[i].reason?.statusCode)).map(d => d.id);
  if (stale.length) { const batch = db.batch(); stale.forEach(id => batch.delete(db.collection('pushSubscriptions').doc(id))); await batch.commit(); }
  const ok = results.filter(r => r.status === 'fulfilled').length;
  console.log(`"${note.body}" → ${ok} sent, ${results.length - ok} failed${stale.length ? `, ${stale.length} expired removed` : ''}`);
  return ok;
}

function makeNotifyFunctions() {
  const { onSchedule } = require('firebase-functions/v2/scheduler');
  const { onDocumentCreated } = require('firebase-functions/v2/firestore');
  const { defineSecret } = require('firebase-functions/params');
  const { getFirestore, FieldValue } = require('firebase-admin/firestore');
  const webpush = require('web-push');
  const VAPID_PRIVATE_KEY = defineSecret('VAPID_PRIVATE_KEY');
  const keys = () => ({ publicKey: require('./vapid-public.json').publicKey, privateKey: VAPID_PRIVATE_KEY.value() });

  const carAlerts = onSchedule({ schedule: '0 11,16 * * *', timeZone: 'America/Winnipeg', region: 'us-central1', retryCount: 0, secrets: [VAPID_PRIVATE_KEY] }, async () => {
    const db = getFirestore();
    const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Winnipeg' });   // YYYY-MM-DD, Sioux Lookout
    const added = ((await db.collection('appConfig').doc('customCrewCars').get()).data() || {}).cars || [];
    const carNames = Object.fromEntries(added.filter(c => !c.retired).map(c => [c.key, c.name]));
    const logged = (await db.collection('crewCarData').doc('all').get()).data() || {};
    let bouncie = {};
    try { const r = await fetch(BOUNCIE_WORKER_URL + '/vehicles'); if (r.ok) bouncie = await r.json(); else console.log('Bouncie answered', r.status); }
    catch (e) { console.log('Bouncie unreachable:', e.message); }
    const alerts = buildCarAlerts(carNames, logged, bouncie);
    if (!alerts.length) { console.log('All cars OK — no alerts'); return; }
    for (const a of alerts) {
      const ref = db.collection('carAlertSent').doc(`${dateStr}-${a.key}-${a.type}`);
      if ((await ref.get()).exists) continue;   // already sent today
      await sendToAll(db, webpush, keys(), { title: '✈ Skycare — Car Alert', body: a.message, tag: `car-alert-${a.key}-${a.type}` });
      await ref.set({ sentAt: FieldValue.serverTimestamp(), message: a.message });
    }
  });

  const damagePush = onDocumentCreated({ document: 'mxNotifQueue/{id}', region: 'us-central1', secrets: [VAPID_PRIVATE_KEY] }, async event => {
    const d = event.data && event.data.data();
    if (!d || d.sent) return;
    await sendToAll(getFirestore(), webpush, keys(), { title: d.title || '🚗 Crew car', body: d.body || '', tag: `mx-${event.params.id}` });
    await event.data.ref.update({ sent: true, sentAt: FieldValue.serverTimestamp() });
  });

  return { carAlerts, damagePush };
}
module.exports = { buildCarAlerts, makeNotifyFunctions };
