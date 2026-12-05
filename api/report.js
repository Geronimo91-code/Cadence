// Tester feedback, client-side errors, and the admin inbox that reads both.
// POST { type: 'feedback', text, ... }   → saved to feedback/{id}
// POST { type: 'error', message, ... }   → saved to problems/{id}
// POST { action: 'whoami' }              → { admin }
// POST { action: 'sync' }                → publish firestore.rules if changed, register club codes (idempotent)
// POST { action: 'inbox' }               → latest feedback + problems (admins only)
// POST { action: 'stats' }               → usage overview and per-user table (admins only)
import { requireUser, db, checkLimit, getAdmin, weekId } from './_lib.js';
import { syncRules } from './_sync.js';
import mcpHandler from './_mcp.js';
import { garminConnect, garminSync, garminDisconnect, garminStatus, garminPairStart, garminPairFinish, garminPushPlan, garminSetPush, garminActivity } from './_garmin.js';

const ADMINS = (process.env.ADMIN_EMAILS || 'melihgeron@gmail.com').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const clip = (v, n) => (v == null ? '' : String(v).slice(0, n));

export default async function handler(req, res) {
  // Personal MCP server for Claude, reached via the /mcp/<secret> rewrite (see _mcp.js)
  if (req.query && req.query.mcp) return mcpHandler(req, res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  // Garmin login notebook: no Yosh sign-in there, the single-use pairing code ties it to the account
  if ((req.body || {}).action === 'garmin-pair') {
    try { const r = await garminPairFinish(req.body.code, req.body.tokens); return res.status(r.error ? 502 : 200).json({ ok: !r.error, activities: r.activities || 0, days: r.days || 0, error: r.error || null }); } catch (e) { return res.status(e.code === 'input' ? 400 : 502).json({ ok: false, error: String(e.message || e).slice(0, 200) }); }
  }
  const user = await requireUser(req, res);
  if (!user) return;
  const body = req.body || {};
  const isAdmin = !!user.email && ADMINS.includes(user.email.toLowerCase());

  if (body.action === 'whoami') { await syncRules().catch(() => {}); return res.status(200).json({ admin: isAdmin }); }
  if (body.action === 'sync') return res.status(200).json(await syncRules());
  // Personal Garmin link (unofficial API): admins only, so nobody else's account depends on it
  if (String(body.action || '').startsWith('garmin-')) {
    if (!isAdmin) return res.status(403).json({ error: 'Not available' });
    try {
      if (body.action === 'garmin-connect') return res.status(200).json(await garminConnect(user.uid, body.tokens));
      if (body.action === 'garmin-sync') return res.status(200).json(await garminSync(user.uid, { force: !!body.force }));
      if (body.action === 'garmin-push') return res.status(200).json(await garminPushPlan(user.uid, { force: !!body.force }));
      if (body.action === 'garmin-set-push') return res.status(200).json(await garminSetPush(user.uid, body.on));
      if (body.action === 'garmin-activity') return res.status(200).json(await garminActivity(user.uid, body.id));
      if (body.action === 'garmin-pair-start') return res.status(200).json(await garminPairStart(user.uid));
      if (body.action === 'garmin-status') return res.status(200).json(await garminStatus(user.uid));
      if (body.action === 'garmin-disconnect') return res.status(200).json(await garminDisconnect(user.uid));
    } catch (e) { return res.status(e.code === 'input' ? 400 : 502).json({ error: String(e.message || e).slice(0, 200), code: e.code || null }); }
    return res.status(400).json({ error: 'Unknown action' });
  }

  if (body.action === 'inbox') {
    if (!isAdmin) return res.status(403).json({ error: 'Not allowed' });
    const [fb, pr] = await Promise.all([
      db().collection('feedback').orderBy('createdAt', 'desc').limit(60).get(),
      db().collection('problems').orderBy('createdAt', 'desc').limit(60).get(),
    ]);
    return res.status(200).json({
      feedback: fb.docs.map((d) => ({ id: d.id, ...d.data() })),
      problems: pr.docs.map((d) => ({ id: d.id, ...d.data() })),
    });
  }

  // Feature use: counts per feature per day, and which people used it (for "people" numbers). No content, just names of features.
  if (body.action === 'track') {
    const ev = body.events && typeof body.events === 'object' ? body.events : {};
    const clean = Object.entries(ev).filter(([k, v]) => /^[a-z0-9_:-]{2,40}$/.test(k) && Number(v) > 0).slice(0, 30).map(([k, v]) => [k, Math.min(50, Math.round(Number(v)))]);
    if (!clean.length) return res.status(200).json({ ok: true });
    const day = new Date().toISOString().slice(0, 10);
    const FV = getAdmin().firestore.FieldValue;
    const counts = {}, seen = {};
    for (const [k, v] of clean) { counts[k] = FV.increment(v); seen[k] = true; }
    await Promise.all([
      db().doc(`featureUse/${day}`).set({ counts }, { merge: true }),
      db().doc(`featureUse/${day}/users/${user.uid}`).set({ seen }, { merge: true }),
    ]);
    return res.status(200).json({ ok: true });
  }
  if (body.action === 'usage') {
    if (!isAdmin) return res.status(403).json({ error: 'Not allowed' });
    const out = {};
    for (let i = 0; i < 30; i++) {
      const day = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
      const [d, us] = await Promise.all([db().doc(`featureUse/${day}`).get(), db().collection(`featureUse/${day}/users`).get()]);
      if (!d.exists) continue;
      for (const [k, v] of Object.entries(d.data().counts || {})) {
        const o = out[k] = out[k] || { uses7: 0, uses30: 0, p7: new Set(), p30: new Set() };
        o.uses30 += v; if (i < 7) o.uses7 += v;
      }
      for (const u of us.docs) for (const k of Object.keys(u.data().seen || {})) { const o = out[k]; if (!o) continue; o.p30.add(u.id); if (i < 7) o.p7.add(u.id); }
    }
    return res.status(200).json({ features: Object.entries(out).map(([k, o]) => ({ name: k, uses7: o.uses7, uses30: o.uses30, people7: o.p7.size, people30: o.p30.size })).sort((a, b) => b.people30 - a.people30 || b.uses30 - a.uses30) });
  }
  if (body.action === 'stats') {
    if (!isAdmin) return res.status(403).json({ error: 'Not allowed' });
    return res.status(200).json(await buildStats());
  }

  const isFeedback = body.type === 'feedback';
  if (isFeedback && !clip(body.text, 4000).trim()) return res.status(400).json({ error: 'Write a few words first.' });
  const allowed = await checkLimit(user.uid, isFeedback ? 'feedback' : 'clientError', isFeedback ? 20 : 30, isFeedback ? 60 : 150);
  if (!allowed) return res.status(429).json({ error: 'Too many reports today. Try again tomorrow.' });

  const common = {
    uid: user.uid, email: user.email || null, view: clip(body.view, 40), lang: clip(body.lang, 5),
    ua: clip(req.headers['user-agent'], 300), appVersion: clip(body.appVersion, 40), createdAt: new Date().toISOString(),
  };
  if (isFeedback) {
    await db().collection('feedback').add({ ...common, text: clip(body.text, 4000) });
  } else {
    await db().collection('problems').add({ ...common, source: 'app', message: clip(body.message, 500), stack: clip(body.stack, 1500), path: clip(body.path, 120) });
  }
  return res.status(200).json({ ok: true });
}

// ---------------- Admin overview ----------------
async function inBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}
const count = async (q) => { try { return (await q.count().get()).data().count; } catch (_) { return 0; } };

async function buildStats() {
  const now = Date.now();
  const iso = (daysAgo) => new Date(now - daysAgo * 864e5).toISOString();
  const d7 = iso(7), d30 = iso(30), today = new Date().toISOString().slice(0, 10), thisWeek = weekId(new Date());

  const authUsers = [];
  let pageToken;
  do { const r = await getAdmin().auth().listUsers(1000, pageToken); authUsers.push(...r.users); pageToken = r.pageToken; } while (pageToken);

  const users = await inBatches(authUsers.slice(0, 400), 10, async (u) => {
    const base = db().doc(`users/${u.uid}`);
    const [doc, usage, push, logs7, logs30, logsAll, lastLog, plans, reviews, meals7] = await Promise.all([
      base.get(), db().doc(`usage/${u.uid}`).get(), base.collection('push').doc('main').get().catch(() => null),
      count(base.collection('logs').where('loggedAt', '>=', d7)), count(base.collection('logs').where('loggedAt', '>=', d30)), count(base.collection('logs')),
      base.collection('logs').orderBy('loggedAt', 'desc').limit(1).get().catch(() => null),
      count(base.collection('plans')), count(base.collection('reviews')), count(base.collection('nutrition').where('updatedAt', '>=', d7)),
    ]);
    const d = doc.exists ? doc.data() : {};
    const p = d.profile || null;
    const us = usage.exists ? usage.data() : {};
    const sameDay = us.day === today, sameWeek = us.week === thisWeek;
    const ai = (k) => ({ day: sameDay ? (us[k] || 0) : 0, week: sameWeek ? (us[k + 'Week'] || 0) : 0 });
    const plan = ai('plan'), review = ai('review'), estimate = ai('estimate');
    return {
      uid: u.uid, email: u.email || null, name: p?.name || u.displayName || null,
      provider: (u.providerData[0] && u.providerData[0].providerId) || 'password',
      createdAt: new Date(u.metadata.creationTime).toISOString(),
      lastSignIn: u.metadata.lastSignInTime ? new Date(u.metadata.lastSignInTime).toISOString() : null,
      onboarded: !!p, lang: p?.lang || null, sport: p?.sports?.[0] || null, level: p?.level || null,
      nutrition: !!p?.nutrition, clubs: (d.clubIds || []).length, push: !!(push && push.exists),
      logs7, logs30, logsAll, lastLog: lastLog && !lastLog.empty ? lastLog.docs[0].data().loggedAt : null,
      plans, reviews, meals7,
      aiToday: plan.day + review.day + estimate.day, aiWeek: plan.week + review.week + estimate.week,
      aiBreakdownWeek: { plan: plan.week, review: review.week, meal: estimate.week },
      referredBy: d.referredBy || null, consent: !!d.consent,
    };
  });

  const [recentProblems, feedbackAll, feedback7, clubs] = await Promise.all([
    db().collection('problems').where('createdAt', '>=', d7).limit(1000).get(),
    count(db().collection('feedback')), count(db().collection('feedback').where('createdAt', '>=', d7)),
    count(db().collection('clubs')),
  ]);

  const tally = (key) => users.reduce((m, u) => { if (u[key]) m[u[key]] = (m[u[key]] || 0) + 1; return m; }, {});
  const signups = {};
  for (let i = 13; i >= 0; i--) signups[iso(i).slice(0, 10)] = 0;
  users.forEach((u) => { const k = u.createdAt.slice(0, 10); if (k in signups) signups[k]++; });
  const sum = (k) => users.reduce((s, u) => s + (u[k] || 0), 0);

  users.sort((a, b) => String(b.lastLog || b.lastSignIn || '').localeCompare(String(a.lastLog || a.lastSignIn || '')));
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      accounts: authUsers.length, onboarded: users.filter((u) => u.onboarded).length,
      active7: users.filter((u) => u.logs7 > 0).length, active30: users.filter((u) => u.logs30 > 0).length,
      signedIn7: users.filter((u) => u.lastSignIn && u.lastSignIn >= d7).length,
      sessions7: sum('logs7'), sessions30: sum('logs30'), sessionsAll: sum('logsAll'),
      plans: sum('plans'), reviews: sum('reviews'), mealDays7: sum('meals7'),
      aiToday: sum('aiToday'), aiWeek: sum('aiWeek'),
      invited: users.filter((u) => u.referredBy).length,
      problems7: recentProblems.size, fallbacks7: recentProblems.docs.filter((x) => x.data().fallback).length, feedbackAll, feedback7, clubs,
    },
    languages: tally('lang'), sports: tally('sport'), signups, users,
    // who brought in whom: name of the inviter → number of people who joined through their link
    aiCalls: await recentAiCalls(),
    inviters: users.filter((u) => u.referredBy).reduce((m, u) => { const by = users.find((x) => x.uid === u.referredBy); const k = by?.name || by?.email || 'someone'; m[k] = (m[k] || 0) + 1; return m; }, {}),
  };
}

// the last 40 AI calls: which model answered, how long it took, tokens in and out
async function recentAiCalls() {
  try {
    const q = await db().collection('aiCalls').orderBy('at', 'desc').limit(40).get();
    return q.docs.map((d) => { const x = d.data(); return { at: x.at, route: x.route, model: x.model || null, ms: x.ms || null, tokensIn: x.tokensIn ?? null, tokensOut: x.tokensOut ?? null, cachedIn: x.cachedIn ?? null, reasoning: !!x.reasoning, fromDay: x.fromDay ?? null, failures: (x.failures || []).length }; });
  } catch (_) { return []; }
}
