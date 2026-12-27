// Coach mode: for an account with users/{uid}.coachManaged = true, the week plan is written only by the athlete's
// personal coach (Claude, through the MCP connector in _mcp.js). Yosh's own plan writers — first week, rebuild,
// backup upgrade, week close, Garmin easing — leave that account alone. Everyone else is unaffected.
// This file holds the edits themselves: one session at a time, so a change never regenerates the week.
import webpush from 'web-push';
import { db, weekId, mondayOf, validatePlan, sessionKey, canonicalExercise, FITNESS_TESTS, DAY_NAMES } from './_lib.js';

export const isCoachManaged = (userData) => !!(userData && userData.coachManaged === true);
export async function coachManaged(uid) { return isCoachManaged((await db().doc(`users/${uid}`).get()).data()); }

const bad = (m) => Object.assign(new Error(m), { input: true });
const TYPES = ['strength', 'speed', 'conditioning', 'skills', 'match', 'mobility'];
const TIMES = ['morning', 'afternoon', 'evening'];
const slotOf = (s) => s.slot || 0;
const real = (sessions, day) => sessions.filter((s) => s.day === day && s.type !== 'rest').sort((a, b) => slotOf(a) - slotOf(b));
const restDay = (day, intent = 'Recovery day.') => ({ day, slot: 0, timeOfDay: null, title: 'Rest', type: 'rest', fixed: false, durationMin: 0, targetRpe: null, intent, why: '', warmup: [], exercises: [], cooldown: [] });

// YYYY-MM-DD → the plan document and weekday it belongs to
export function placeOf(date) {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? Date.parse(date + 'T12:00:00Z') : NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) throw bad('date must be a real day as YYYY-MM-DD.');
  const [y, m, d] = date.split('-').map(Number);
  return { wk: weekId(new Date(y, m - 1, d)), day: (new Date(ms).getUTCDay() + 6) % 7 };
}
export function dateOf(wk, day) { const d = mondayOf(wk); d.setUTCDate(d.getUTCDate() + day); return d.toISOString().slice(0, 10); }

// Same shape and limits as an AI-written session, but loads stay exactly as the coach wrote them (no rounding to plates)
export function cleanSession(input, base = null) {
  const merged = { ...(base || {}), ...Object.fromEntries(Object.entries(input || {}).filter(([, v]) => v !== undefined && v !== null)) };
  if (!String(merged.title || '').trim()) throw bad('title is required.');
  if (!TYPES.includes(merged.type)) throw bad(`type must be one of ${TYPES.join(', ')}.`);
  if (merged.timeOfDay && !TIMES.includes(merged.timeOfDay)) throw bad(`timeOfDay must be one of ${TIMES.join(', ')}.`);
  const list = Array.isArray(merged.exercises) ? merged.exercises.filter((x) => String(x?.name || '').trim()) : [];
  const s = validatePlan({ sessions: [{ ...merged, day: 0, slot: 0, exercises: list }] }).sessions.find((x) => x.day === 0);
  s.exercises.forEach((x, i) => { x.load = String(list[i].load ?? '').trim().slice(0, 80); 
    // a fitness test keeps its own name and key, so the app shows a result field and tracks it over time
    const key = testKey(list[i].test || list[i].name); if (key) { x.test = key; x.name = FITNESS_TESTS[key].name; }
  });
  s.title = s.title.trim().slice(0, 80);
  if (!(s.durationMin > 0 && s.durationMin <= 600)) throw bad('durationMin must be between 1 and 600.');
  return s;
}

const testKey = (v) => Object.keys(FITNESS_TESTS).find((k) => k === v || FITNESS_TESTS[k].name.toLowerCase() === String(v || '').trim().toLowerCase()) || null;

export function fillWeek(sessions) {
  const out = sessions.filter((s) => s.type !== 'rest' || !sessions.some((x) => x.day === s.day && x.type !== 'rest'));
  for (let d = 0; d < 7; d++) if (!out.some((s) => s.day === d)) out.push(restDay(d));
  return out.sort((a, b) => a.day - b.day || slotOf(a) - slotOf(b));
}

// Slots are part of a log's id, so a logged session never changes slot; the others order themselves by time of day
export function orderDay(list, loggedSlots) {
  if (list.length < 2) { if (list[0] && !loggedSlots.has(slotOf(list[0]))) list[0].slot = 0; return list; }
  const rank = (s) => (s.timeOfDay ? TIMES.indexOf(s.timeOfDay) : slotOf(s) + 0.5);
  if (![0, 1].some((n) => loggedSlots.has(n))) [...list].sort((a, b) => rank(a) - rank(b) || slotOf(a) - slotOf(b)).forEach((s, i) => { s.slot = i; });
  return list;
}

// ---- pure edits on a week's sessions; `logged` is the set of "day-slot" that already have a log ----
const slotsLogged = (logged, day) => new Set([0, 1].filter((n) => logged.has(`${day}-${n}`)));
function locate(sessions, day, slot) {
  const list = real(sessions, day);
  if (!list.length) throw bad(`No session on ${DAY_NAMES[day]}.`);
  if (slot === undefined || slot === null) { if (list.length > 1) throw bad(`${DAY_NAMES[day]} has two sessions (slot 0 "${list[0].title}", slot 1 "${list[1].title}"): pass slot.`); return list[0]; }
  const hit = list.find((s) => slotOf(s) === Number(slot));
  if (!hit) throw bad(`No session in slot ${slot} on ${DAY_NAMES[day]}.`);
  return hit;
}
const guard = (logged, s, verb) => { if (logged.has(`${s.day}-${slotOf(s)}`)) throw bad(`"${s.title}" on ${DAY_NAMES[s.day]} is already logged, so it cannot be ${verb}.`); };

export function putSession(sessions, day, input, { slot, add } = {}, logged = new Set()) {
  const list = real(sessions, day);
  if (add || !list.length) {
    if (list.length >= 2) throw bad(`${DAY_NAMES[day]} already has two sessions.`);
    const s = { ...cleanSession(input), day, slot: list.length && slotOf(list[0]) === 0 ? 1 : 0 };
    orderDay([...list, s], slotsLogged(logged, day));
    return { sessions: fillWeek([...sessions, s]), saved: s };
  }
  const old = locate(sessions, day, slot);
  guard(logged, old, 'changed');
  const { eased, keepOriginal, ...base } = old;
  const s = { ...base, ...cleanSession(input, base), day, slot: slotOf(old) };
  const others = list.filter((x) => x !== old);
  orderDay([...others, s], slotsLogged(logged, day));
  return { sessions: fillWeek([...sessions.filter((x) => x !== old), s]), saved: s };
}
export function takeSession(sessions, day, slot, logged = new Set(), verb = 'removed') {
  const s = locate(sessions, day, slot);
  guard(logged, s, verb);
  const left = sessions.filter((x) => x !== s);
  orderDay(real(left, day), slotsLogged(logged, day));
  return { sessions: fillWeek(left), taken: s };
}
export function placeSession(sessions, day, s, logged = new Set()) {
  const list = real(sessions, day);
  if (list.length >= 2) throw bad(`${DAY_NAMES[day]} already has two sessions.`);
  const put = { ...s, day, slot: list.length && slotOf(list[0]) === 0 ? 1 : 0 };
  orderDay([...list, put], slotsLogged(logged, day));
  return { sessions: fillWeek([...sessions, put]), saved: put };
}

// ---- Firestore side ----
const planRef = (uid, wk) => db().doc(`users/${uid}/plans/${wk}`);
const emptyPlan = (wk) => ({ weekId: wk, phase: 'base', focus: '', rationale: '', nextWeekHint: '', weekNote: null, createdAt: new Date().toISOString(), sessions: [] });
async function loggedIn(tx, uid, wk) {
  const refs = []; for (let d = 0; d < 7; d++) for (const n of [0, 1]) refs.push([`${d}-${n}`, db().doc(`users/${uid}/logs/${sessionKey(wk, d, n)}`)]);
  const snaps = await tx.getAll(...refs.map(([, r]) => r));
  return new Set(refs.filter((_, i) => snaps[i].exists).map(([k]) => k));
}
const stamp = (plan) => ({ ...plan, source: 'coach', ai: null, coachEditedAt: new Date().toISOString() });

export function sessionView(wk, s) {
  const { day, slot, timeOfDay, title, type, durationMin, targetRpe, intent, exercises, warmup, cooldown } = s;
  return { date: dateOf(wk, day), day: DAY_NAMES[day], slot: slot || 0, timeOfDay, title, type, durationMin, targetRpe, intent, warmup, exercises, cooldown };
}
async function needCoachMode(uid) {
  if (!(await coachManaged(uid))) throw bad('Coach mode is off, so Yosh writes this plan itself. Turn it on with coach_mode first.');
}

// Runs one edit on one or two weeks inside a transaction, so two chats editing at once cannot overwrite each other
async function edit(uid, weeks, fn) {
  await needCoachMode(uid);
  const ids = [...new Set(weeks)];
  return db().runTransaction(async (tx) => {
    const snaps = await tx.getAll(...ids.map((w) => planRef(uid, w)));
    const state = {};
    for (let i = 0; i < ids.length; i++) state[ids[i]] = { plan: snaps[i].exists ? snaps[i].data() : emptyPlan(ids[i]), logged: await loggedIn(tx, uid, ids[i]) };
    const out = fn(state);
    for (const w of ids) tx.set(planRef(uid, w), stamp(state[w].plan));
    return out;
  });
}

export async function setSession(uid, a) {
  const { wk, day } = placeOf(a.date);
  return edit(uid, [wk], (st) => {
    const w = st[wk];
    const r = putSession(w.plan.sessions || [], day, a, { slot: a.slot, add: !!a.add }, w.logged);
    w.plan.sessions = r.sessions;
    return { saved: true, session: sessionView(wk, r.saved) };
  });
}
export async function moveSession(uid, a) {
  const from = placeOf(a.from), to = placeOf(a.to);
  if (a.from === a.to) throw bad('from and to are the same day.');
  return edit(uid, [from.wk, to.wk], (st) => {
    const t = takeSession(st[from.wk].plan.sessions || [], from.day, a.slot, st[from.wk].logged, 'moved');
    st[from.wk].plan.sessions = t.sessions;
    const { eased, keepOriginal, ...moving } = t.taken;
    const p = placeSession(st[to.wk].plan.sessions || [], to.day, a.timeOfDay ? { ...moving, timeOfDay: TIMES.includes(a.timeOfDay) ? a.timeOfDay : moving.timeOfDay } : moving, st[to.wk].logged);
    st[to.wk].plan.sessions = p.sessions;
    return { moved: true, from: a.from, session: sessionView(to.wk, p.saved) };
  });
}
export async function removeSession(uid, a) {
  const { wk, day } = placeOf(a.date);
  return edit(uid, [wk], (st) => {
    const r = takeSession(st[wk].plan.sessions || [], day, a.slot, st[wk].logged);
    st[wk].plan.sessions = r.sessions;
    return { removed: true, date: a.date, title: r.taken.title };
  });
}
export async function setWeek(uid, a) {
  const { wk } = placeOf(a.date);
  const list = Array.isArray(a.sessions) ? a.sessions : null;
  if (list && list.length > 14) throw bad('At most two sessions a day.');
  return edit(uid, [wk], (st) => {
    const w = st[wk];
    if (list) {
      // whatever is already logged stays; the rest of the week is replaced
      let sessions = fillWeek((w.plan.sessions || []).filter((s) => s.type !== 'rest' && w.logged.has(`${s.day}-${slotOf(s)}`)));
      for (const s of list) {
        const at = placeOf(s.date);
        if (at.wk !== wk) throw bad(`${s.date} is not in week ${wk}.`);
        sessions = putSession(sessions, at.day, s, { add: true }, w.logged).sessions;
      }
      w.plan.sessions = sessions;
    } else if (!(w.plan.sessions || []).length) w.plan.sessions = fillWeek([]);
    if (['base', 'build', 'peak', 'taper', 'maintain'].includes(a.phase)) w.plan.phase = a.phase;
    if (typeof a.focus === 'string') w.plan.focus = a.focus.slice(0, 300);
    if (typeof a.rationale === 'string') w.plan.rationale = a.rationale.slice(0, 800);
    return { saved: true, weekId: wk, focus: w.plan.focus, sessions: w.plan.sessions.filter((s) => s.type !== 'rest').map((s) => sessionView(wk, s)) };
  });
}

// A finished (or skipped) session, in the same shape the app's own log screen saves
export function logRecord(a, { wk, day, planned, existing, now = new Date().toISOString() }) {
  const status = a.status || 'done';
  if (!['done', 'partial', 'skipped'].includes(status)) throw bad('status must be done, partial or skipped.');
  if (!planned && !String(a.title || '').trim()) throw bad('Nothing is planned that day: pass a title to log it as an extra session.');
  if (!planned && a.type && !TYPES.includes(a.type)) throw bad(`type must be one of ${TYPES.join(', ')}.`);
  const rpe = a.sessionRpe == null ? null : Number(a.sessionRpe);
  if (rpe !== null && !(rpe >= 1 && rpe <= 10)) throw bad('sessionRpe must be 1 to 10.');
  const old = existing || {};
  let exercises = old.exercises || null;
  if (Array.isArray(a.exercises) && a.exercises.length) {
    exercises = a.exercises.slice(0, 20).map((x) => {
      const name = canonicalExercise(x.name);
      if (!name) throw bad('Every exercise needs a name.');
      const plan = (planned?.exercises || []).find((p) => p.name.toLowerCase() === name.toLowerCase());
      const n = Math.min(20, Math.max(1, Math.round(Number(x.sets) || plan?.sets || 1)));
      const reps = Number.isFinite(Number(x.reps)) && x.reps != null ? Number(x.reps) : null;
      const kg = Number.isFinite(Number(x.kg)) && x.kg != null ? Number(x.kg) : null;
      return { name, prescribed: plan ? `${plan.sets}×${plan.reps}${plan.load ? ' · ' + plan.load : ''}` : '', rpe: Number(x.rpe) || null, swapped: !plan, ...(plan ? {} : { added: true }), sets: Array.from({ length: n }, () => ({ reps, load: kg, done: true })) };
    });
  }
  const skipped = status === 'skipped';
  const total = skipped ? 0 : (exercises || []).reduce((t, x) => t + x.sets.length, 0);
  const done = skipped ? 0 : (exercises || []).reduce((t, x) => t + x.sets.filter((s) => s.done).length, 0);
  return {
    ...old, weekId: wk, day, slot: planned ? slotOf(planned) : old.slot, title: planned?.title || String(a.title).trim().slice(0, 60), type: planned?.type || a.type || 'conditioning',
    status, durationMin: skipped ? 0 : Number(a.durationMin) || old.durationMin || planned?.durationMin || 0,
    sessionRpe: skipped ? null : rpe ?? old.sessionRpe ?? null, readiness: old.readiness || null,
    note: typeof a.note === 'string' ? a.note.trim().slice(0, 500) : old.note || '',
    exercises: skipped ? null : exercises, setsDone: done, setsTotal: total, loggedBy: 'coach', updatedAt: now,
  };
}
export async function logSession(uid, a, todayDate) {
  const { wk, day } = placeOf(a.date);
  if (a.date > todayDate) throw bad('That day has not happened yet.');
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(planRef(uid, wk));
    const sessions = snap.exists ? snap.data().sessions || [] : [];
    const planned = !a.extra && real(sessions, day).length ? locate(sessions, day, a.slot) : null;
    const id = planned ? sessionKey(wk, day, slotOf(planned)) : `${wk}-${day}-x${Date.now().toString(36)}`;
    const ref = db().doc(`users/${uid}/logs/${id}`);
    const cur = planned ? await tx.get(ref) : null;
    const rec = logRecord(a, { wk, day, planned, existing: cur?.exists ? cur.data() : null });
    // dated on the day it happened (evening), not on the day it was told
    rec.loggedAt = (cur?.exists && cur.data().loggedAt) || (a.date === todayDate ? new Date().toISOString() : `${a.date}T18:00:00.000Z`);
    if (!planned) Object.assign(rec, { slot: id.split('-').pop(), extra: true });
    tx.set(ref, rec);
    return { saved: true, date: a.date, planned: !!planned, title: rec.title, status: rec.status, durationMin: rec.durationMin, sessionRpe: rec.sessionRpe, exercises: rec.exercises?.map((x) => ({ name: x.name, sets: x.sets.length, reps: x.sets[0]?.reps, kg: x.sets[0]?.load })) };
  });
}

// ---- one day beyond training: the coach's menu, calorie targets and a short note (users/{uid}/coachDays/{date}) ----
const num = (v, lo, hi) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? null : Math.min(hi, Math.max(lo, Math.round(Number(v)))));
export function cleanMeal(m, i) {
  const name = String(m?.name || '').trim().slice(0, 160);
  if (!name) throw bad('Every meal needs a name.');
  if (m.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(m.time)) throw bad('Meal times are HH:MM.');
  return { id: 'm' + i, time: m.time || null, name, kcal: num(m.kcal, 0, 4000) || 0, protein: num(m.protein, 0, 300) || 0, carbs: num(m.carbs, 0, 600) || 0, fat: num(m.fat, 0, 300) || 0 };
}
export function dayDoc(a, old = {}) {
  const out = { ...old, date: a.date };
  if (Array.isArray(a.meals)) out.meals = a.meals.slice(0, 8).map(cleanMeal).sort((x, y) => String(x.time || '99').localeCompare(String(y.time || '99'))).map((m, i) => ({ ...m, id: 'm' + i }));
  if (Array.isArray(a.tasks)) out.tasks = a.tasks.slice(0, 12).map((x) => {
    const text = String(x?.text || '').trim().slice(0, 140);
    if (!text) throw bad('Every task needs a text.');
    if (x.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(x.time)) throw bad('Task times are HH:MM.');
    // the id comes from the words, so a task he already ticked stays ticked when the coach rewrites the list
    return { id: 't' + [...text].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7).toString(36), time: x.time || null, icon: String(x.icon || '').slice(0, 8), text };
  });
  if (typeof a.note === 'string') out.note = a.note.trim().slice(0, 600);
  const t = { kcal: num(a.kcal, 1200, 6000), protein: num(a.protein, 40, 350), carbs: num(a.carbs, 20, 900), fat: num(a.fat, 20, 250) };
  if (t.kcal || t.protein || t.carbs || t.fat) {
    const m = { ...(old.targets || {}), ...Object.fromEntries(Object.entries(t).filter(([, v]) => v)) };
    if (!m.kcal || !m.protein) throw bad('Give kcal and protein together for a day that has no targets yet.');
    if (!t.fat && (t.kcal || !m.fat)) m.fat = 65;
    if (!t.carbs && (t.kcal || t.protein || t.fat || !m.carbs)) m.carbs = Math.max(0, Math.round((m.kcal - m.protein * 4 - m.fat * 9) / 4));
    out.targets = m;
  }
  out.updatedAt = new Date().toISOString();
  return out;
}
const dayRef = (uid, date) => db().doc(`users/${uid}/coachDays/${date}`);
export async function setDay(uid, a) {
  placeOf(a.date); await needCoachMode(uid);
  return db().runTransaction(async (tx) => {
    const cur = await tx.get(dayRef(uid, a.date));
    const next = dayDoc(a, cur.exists ? cur.data() : {});
    tx.set(dayRef(uid, a.date), next);
    return { saved: true, ...next };
  });
}
export async function readDay(uid, date) {
  placeOf(date);
  const [d, n, f] = await Promise.all([dayRef(uid, date).get(), db().doc(`users/${uid}/nutrition/${date}`).get(), db().doc(`users/${uid}/coachInbox/${date}`).get()]);
  const inbox = f.exists ? f.data() : {}; const doneIds = Object.keys(inbox.done || {}).filter((k) => inbox.done[k]);
  const eaten = (n.exists && n.data().meals) || [];
  const sum = (k) => Math.round(eaten.reduce((t, m) => t + (Number(m[k]) || 0), 0));
  return { date, menu: d.exists ? d.data() : null, tasksDone: ((d.exists && d.data().tasks) || []).filter((t) => doneIds.includes(t.id)).map((t) => t.text), checkIn: inbox.checkIn || null, messages: inbox.messages || [], newMessages: (inbox.messages || []).filter((m) => !inbox.answeredAt || m.at > inbox.answeredAt), eaten: eaten.map((m) => ({ name: m.name, kcal: m.kcal, protein: m.protein, fromMenu: m.menuId || undefined })), eatenTotals: { kcal: sum('kcal'), protein: sum('protein'), carbs: sum('carbs'), fat: sum('fat') } };
}
export async function logMeal(uid, a, todayDate) {
  placeOf(a.date);
  if (a.date > todayDate) throw bad('That day has not happened yet.');
  const { id, time, ...meal } = cleanMeal(a, 0);
  if (!(meal.kcal > 0)) throw bad('kcal is required: estimate it from what he describes.');
  const ref = db().doc(`users/${uid}/nutrition/${a.date}`);
  return db().runTransaction(async (tx) => {
    const cur = await tx.get(ref);
    const meals = [...((cur.exists && cur.data().meals) || []), { id: Date.now().toString(36), ...meal, ...(a.menuId ? { menuId: String(a.menuId).slice(0, 8) } : {}), at: new Date().toISOString(), loggedBy: 'coach' }];
    tx.set(ref, { date: a.date, meals, updatedAt: new Date().toISOString() }, { merge: true });
    return { saved: true, date: a.date, meal, dayTotals: { kcal: meals.reduce((t, m) => t + (m.kcal || 0), 0), protein: meals.reduce((t, m) => t + (m.protein || 0), 0) } };
  });
}

// ---- fitness tests (users/{uid}/tests), the same records the app's own result fields write ----
export async function readTests(uid) {
  const q = await db().collection(`users/${uid}/tests`).orderBy('at').limit(300).get();
  const by = {};
  for (const d of q.docs) { const t = d.data(); (by[t.key] = by[t.key] || []).push({ value: t.value, date: String(t.at).slice(0, 10) }); }
  return { tests: Object.entries(FITNESS_TESTS).map(([key, t]) => ({ key, name: t.name, unit: t.unit, better: t.better, results: by[key] || [] })) };
}
export async function logTest(uid, a, todayDate) {
  const { wk } = placeOf(a.date);
  if (a.date > todayDate) throw bad('That day has not happened yet.');
  const t = FITNESS_TESTS[a.key];
  if (!t) throw bad(`key must be one of ${Object.keys(FITNESS_TESTS).join(', ')}.`);
  const value = Number(a.value);
  if (!(value > 0 && value < 5000)) throw bad(`value must be a number in ${t.unit}.`);
  await db().doc(`users/${uid}/tests/coach-${a.date}-${a.key}`).set({ key: a.key, value, unit: t.unit, at: `${a.date}T12:00:00.000Z`, weekId: wk, manual: true });
  return { saved: true, date: a.date, test: t.name, value, unit: t.unit };
}

// ---- a push from the coach, sent through Yosh itself: tapping it opens the app ----
export async function notify(uid, a) {
  const title = String(a.title || '').trim().slice(0, 80), body = String(a.body || '').trim().slice(0, 220);
  if (!title) throw bad('title is required.');
  await needCoachMode(uid);
  const at = new Date().toISOString();
  // which of his messages this push answers, so the next check does not act on them again
  if (a.answered && !Number.isNaN(Date.parse(a.answered))) {
    const read = new Date(a.answered).toISOString(), day = new Date(a.answered).toLocaleDateString('sv-SE', { timeZone: 'Europe/Brussels' });
    await db().doc(`users/${uid}/coachInbox/${day}`).set({ answeredAt: read }, { merge: true });
  }
  await db().collection(`users/${uid}/coachMessages`).add({ title, body, at });
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_SUBJECT) return { sent: false, reason: 'Push is not configured on the Yosh server.' };
  const ref = db().doc(`users/${uid}/push/main`); const sub = await ref.get();
  if (!sub.exists) return { sent: false, reason: 'Reminders are off in Yosh: he has to turn them on in Yosh → Profile on his phone.' };
  const view = ['today', 'plan', 'nutrition', 'log'].includes(a.view) ? a.view : 'today';
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  try { await webpush.sendNotification(sub.data().subscription, JSON.stringify({ title, body, url: '/?view=' + view }), { urgency: 'high', TTL: 3 * 3600 }); } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) { await ref.delete(); return { sent: false, reason: 'His phone subscription expired: he has to turn reminders off and on in Yosh → Profile.' }; }
    return { sent: false, reason: 'Push failed: ' + String(e.message || e).slice(0, 120) };
  }
  return { sent: true, at };
}
export async function setCoach(uid, a) {
  const patch = {};
  if (typeof a.on === 'boolean') patch.coachManaged = a.on;
  if (a.name) patch.coachName = String(a.name).trim().slice(0, 30);
  if (Number(a.targetKg) >= 40 && Number(a.targetKg) <= 200) patch.coachTargetKg = Math.round(Number(a.targetKg) * 10) / 10;
  if (Array.isArray(a.goals)) patch.coachGoals = a.goals.slice(0, 3).map((g) => { placeOf(g.date); return { name: String(g.name || '').trim().slice(0, 30), date: g.date }; });
  if (Object.keys(patch).length) await db().doc(`users/${uid}`).set(patch, { merge: true });
  const u = (await db().doc(`users/${uid}`).get()).data() || {};
  return { coachManaged: isCoachManaged(u), name: u.coachName || null, targetKg: u.coachTargetKg || null, goals: u.coachGoals || [], remindersOnPhone: (await db().doc(`users/${uid}/push/main`).get()).exists };
}

// ---- "read it now": Yosh starts his own Claude scheduled task through its API trigger ----
// URL and token are his own, saved per user; the token can only start that one task.
const FIRE_URL = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[\w-]+\/fire$/;
const fireRef = (uid) => db().doc(`users/${uid}/push/coachFire`);
export async function connectCoach(uid, a) {
  await needCoachMode(uid);
  const url = String(a.url || '').trim(), token = String(a.token || '').trim();
  if (!FIRE_URL.test(url)) throw bad('That is not a Fire URL. Copy it from the task in Claude.');
  if (!/^sk-ant-oat[\w-]{20,300}$/.test(token)) throw bad('That is not a task token. It starts with sk-ant-oat.');
  await fireRef(uid).set({ url, token, savedAt: new Date().toISOString() });
  return { connected: true };
}
export async function callCoach(uid) {
  await needCoachMode(uid);
  const f = await fireRef(uid).get();
  if (!f.exists) return { connected: false };
  const { url, token, lastAt } = f.data();
  if (!token || !FIRE_URL.test(url)) return { connected: false };
  if (lastAt && Date.now() - Date.parse(lastAt) < 2 * 60e3) throw bad('Your coach is already reading. Give it two minutes.');
  await fireRef(uid).set({ lastAt: new Date().toISOString() }, { merge: true });
  const undo = () => fireRef(uid).set({ lastAt: null }, { merge: true });
  let r;
  try {
    r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'content-type': 'application/json' }, body: JSON.stringify({ text: 'YOSH_READ_NOW: he pressed "Read it now" in Yosh.' }), signal: AbortSignal.timeout(15000) });
  } catch (_) { throw bad('Could not reach your coach. Try again in a minute.'); }
  if (r.ok) return { connected: true, started: true };
  await undo();
  if (r.status === 401 || r.status === 404) { await fireRef(uid).set({ url: null, token: null }); return { connected: false }; }
  throw bad(r.status === 429 ? 'Too many requests this hour. Your coach reads it at the next check-in.' : 'Could not start your coach. Try again in a minute.');
}
