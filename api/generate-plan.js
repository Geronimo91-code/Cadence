// POST /api/generate-plan — builds a weekly plan from the user's profile (first plan, or a rebuild)
import { requireUser, guestAllowed, db, callModel, weekId, validatePlan, checkLimit, templatePlan, lastLoads, applyProgression, liftHistory, applyTests, applyWhy, trainingHistoryBlock, logProblem, recentBlock, coachCheck, planSystem, planUser, keepPastDays, logAiCall } from './_lib.js';
import { isCoachManaged } from './_coach.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const user = await requireUser(req, res);
  if (!user) return;

  const snap = await db().doc(`users/${user.uid}`).get();
  const profile = snap.data()?.profile;
  if (!profile) return res.status(400).json({ error: 'Complete your profile first' });
  if (!process.env.OPENROUTER_API_KEY && !process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Plan generation is not configured yet' });

  const body = req.body || {};
  // Coach mode: this athlete's personal coach writes the plan, so nothing here may overwrite it
  if (isCoachManaged(snap.data())) return body.upgrade ? res.status(200).json({ upgraded: false, reason: 'coach managed' }) : res.status(409).json({ error: 'Your coach writes this plan. Ask your coach for a change.' });
  // Quiet retry of a backup week: never saves a template, never counts against rebuilds
  if (body.upgrade) {
    if (!(await checkLimit(user.uid, 'upgrade', 30, 60))) return res.status(200).json({ upgraded: false, reason: 'limit' });
    return res.status(200).json(await upgradeBackupWeek(user.uid, { deadlineMs: 170000 }));
  }
  if (!(await guestAllowed(user, 'plan', 4, 400))) return res.status(429).json({ error: 'Save your account to keep building plans today.' });
  if (!(await checkLimit(user.uid, 'plan', 12, 30))) return res.status(429).json({ error: 'You have rebuilt the plan a lot today. Try again tomorrow.' });
  const started = Date.now();
  // one-off overrides for this rebuild; the stored profile is untouched unless the client saved it
  const id = weekId();
  // The athlete's note for this week (injury, travel...) is kept on the plan, so rebuilding the week never silently drops it.
  // An explicit empty string clears it; no note field at all keeps the one already on this week's plan.
  if (typeof body.note === 'string') { if (body.note.trim()) profile.weekNote = body.note.trim().slice(0, 400); }
  else {
    const current = await db().doc(`users/${user.uid}/plans/${id}`).get();
    if (current.exists && current.data().weekNote) profile.weekNote = current.data().weekNote;
  }
  if (Array.isArray(body.days) && body.days.length) {
    profile.days = [...new Set(body.days.map(Number).filter((d) => d >= 0 && d <= 6))].sort((a, b) => a - b);
  }
  if (body.dayPrefs && typeof body.dayPrefs === 'object') {
    const clean = {};
    for (const [day, slots] of Object.entries(body.dayPrefs)) {
      const d = Number(day);
      if (!profile.days.includes(d) || !Array.isArray(slots)) continue;
      const ok = slots.slice(0, 2).map((x) => ({
        time: ['morning', 'afternoon', 'evening'].includes(x?.time) ? x.time : '',
        focus: ['strength', 'speed', 'conditioning', 'skills', 'mobility', 'match'].includes(x?.focus) ? x.focus : '',
      })).filter((x) => x.time || x.focus);
      if (ok.length) clean[d] = ok;
    }
    profile.dayPrefs = clean;
  }

  const priorPlans = await db().collection(`users/${user.uid}/plans`).get();
  profile.weekNumber = priorPlans.size + 1;

  // only the rest of the week is written; days already over keep what was there
  const fromDay = todayIdx(profile.timezone);
  const existing = priorPlans.docs.find((d) => d.id === id)?.data();
  const system = planSystem(profile, { fromDay });
  const [history, recent] = await Promise.all([trainingHistoryBlock(user.uid), recentBlock(user.uid)]);
  const userMsg = planUser(profile, id, { history, recent });
  const meta = {};

  try {
    const plan = keepPastDays(validatePlan(await callModel({ system, user: userMsg, maxTokens: 9000, retries: 1, timeoutMs: 90000, think: true, deadline: started + 170000, meta })), fromDay, existing?.sessions);
    plan.weekId = id;
    plan.ai = { model: meta.model || null, ms: meta.ms || null, tokensOut: meta.tokensOut ?? null };
    logAiCall(user.uid, 'generate-plan', meta, { fromDay });
    plan.createdAt = new Date().toISOString();
    plan.source = 'profile';
    coachCheck(plan, profile);
    plan.weekNote = profile.weekNote || null;
    applyProgression(plan, await liftHistory(user.uid));
    applyTests(plan, profile, { fromDay: todayIdx() });
    applyWhy(plan, profile);
    await db().doc(`users/${user.uid}/plans/${id}`).set(plan);
    return res.status(200).json(plan);
  } catch (e) {
    console.error(e);
    await logProblem(user.uid, 'generate-plan', e, { fallback: 'template' });
    // Rather than leave the athlete with nothing, fall back to a template week built from their settings
    try {
      profile.lastLoads = await lastLoads(user.uid);
      const plan = templatePlan(profile, id);
      plan.weekNote = profile.weekNote || null;
      applyProgression(plan, await liftHistory(user.uid));
      applyTests(plan, profile, { fromDay: todayIdx() });
      applyWhy(plan, profile);
      await db().doc(`users/${user.uid}/plans/${id}`).set(plan);
      return res.status(200).json({ ...plan, fallback: true, detail: String(e && e.message || e).slice(0, 600) });
    } catch (inner) {
      console.error('template fallback failed', inner);
      const busy = /429|quota|rate|no free|unavailable|did not return JSON|missing sessions|timed out|Out of time/i.test(String(e && e.message || e));
      return res.status(busy ? 503 : 500).json({ error: busy ? 'The model is busy right now. Try again in a minute.' : 'Could not generate a plan right now', detail: String(e && e.message || e).slice(0, 300) });
    }
  }
}


// The current week is a backup (template) week: ask the AI again. On success, the AI's sessions replace the backup
// from today on; days already past, and any session already logged, stay as they were. On failure nothing changes.
export async function upgradeBackupWeek(uid, { deadlineMs = 50000 } = {}) {
  const started = Date.now();
  const id = weekId();
  const ref = db().doc(`users/${uid}/plans/${id}`);
  const cur = await ref.get();
  if (!cur.exists || cur.data().source !== 'template') return { upgraded: false, reason: 'not a backup week' };
  const userData = (await db().doc(`users/${uid}`).get()).data();
  if (isCoachManaged(userData)) return { upgraded: false, reason: 'coach managed' };
  const profile = userData?.profile;
  if (!profile) return { upgraded: false, reason: 'no profile' };
  if (cur.data().weekNote) profile.weekNote = cur.data().weekNote;
  profile.weekNumber = (await db().collection(`users/${uid}/plans`).get()).size;
  const fromDay = todayIdx(profile.timezone);
  const system = planSystem(profile, { fromDay });
  const [history, recent] = await Promise.all([trainingHistoryBlock(uid), recentBlock(uid)]);
  const meta = {};
  let fresh;
  try {
    fresh = validatePlan(await callModel({ system, user: planUser(profile, id, { history, recent }), maxTokens: 9000, retries: 1, timeoutMs: 90000, think: true, deadline: started + deadlineMs, meta }));
  } catch (e) { return { upgraded: false, reason: String(e.message || e).slice(0, 300) }; }
  logAiCall(uid, 'upgrade', meta, { fromDay });
  coachCheck(fresh, profile);
  const today = (new Date(new Date().toLocaleString('en-US', { timeZone: profile.timezone || 'Europe/Brussels' })).getDay() + 6) % 7;
  const logs = await db().collection(`users/${uid}/logs`).where('weekId', '==', id).get();
  const loggedDays = new Set(logs.docs.map((d) => d.data()).filter((l) => !l.extra).map((l) => l.day));
  const keep = (d) => d < today || loggedDays.has(d);
  const old = cur.data();
  const sessions = [...(old.sessions || []).filter((s) => keep(s.day)), ...(fresh.sessions || []).filter((s) => !keep(s.day))].sort((a, b) => a.day - b.day || (a.slot || 0) - (b.slot || 0));
  const plan = { ...fresh, sessions, weekId: id, createdAt: old.createdAt || new Date().toISOString(), upgradedAt: new Date().toISOString(), source: 'profile', weekNote: old.weekNote || null };
  applyProgression(plan, await liftHistory(uid));
  applyTests(plan, profile, { fromDay: today });
  applyWhy(plan, profile);
  await ref.set(plan);
  return { upgraded: true, fromDay: today, plan };
}

function todayIdx(tz = 'Europe/Brussels') { return (new Date(new Date().toLocaleString('en-US', { timeZone: tz })).getDay() + 6) % 7; }
