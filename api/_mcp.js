// Personal MCP server: lets Claude (claude.ai custom connector, chats and scheduled tasks) read the owner's
// Yosh data — Garmin wellness, training logs, the week plan, weight and nutrition — log weigh-ins and sessions, and,
// in coach mode, edit the plan session by session (_coach.js).
// Reached through the rewrite /mcp/<MCP_SECRET> → /api/report?mcp=1&key=<secret> (Hobby plan: 12-function cap,
// so this rides inside report.js instead of being its own function).
// Stateless Streamable HTTP: every POST carries one JSON-RPC message (or a batch) and gets a JSON answer.
// Only the owner's data is ever served: the uid comes from MCP_UID, or else from the one account that has the
// personal Garmin link (garminAuth/{uid} — admin-only, so that is the owner).
import crypto from 'node:crypto';
import { db, weekId, weekIdOffset, sessionKey, DAY_NAMES } from './_lib.js';
import { coachManaged, placeOf, dateOf, setSession, moveSession, removeSession, setWeek, logSession, setDay, readDay, logMeal, readTests, logTest, notify, setCoach } from './_coach.js';
import { garminSync, garminActivity, garminHeartRate } from './_garmin.js';

const TZ = 'Europe/Brussels';
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

let ownerUid = process.env.MCP_UID || null;
async function owner() {
  if (!ownerUid) {
    const q = await db().collection('garminAuth').limit(2).get();
    if (q.size !== 1) throw new Error('Set MCP_UID in Vercel: could not tell whose data to serve.');
    ownerUid = q.docs[0].id;
  }
  return ownerUid;
}

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: TZ });
const daysAgo = (n) => { const d = new Date(today() + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
const clampInt = (v, lo, hi, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== null && o[k] !== '').map((k) => [k, o[k]]));

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const localStamp = (ms) => new Date(ms).toLocaleString('sv-SE', { timeZone: TZ }).slice(0, 16); // YYYY-MM-DD HH:MM

// All-day heart rate cut to a local time window: latest reading, average / low / high, and averages per block
export function heartRateReport(points, fromStamp, toStamp, blockMin = 30, now = Date.now()) {
  const pts = points.map(([ms, bpm]) => ({ ms, bpm, at: localStamp(ms) })).filter((p) => p.at >= fromStamp && p.at <= toStamp);
  if (!pts.length) return { from: fromStamp, to: toStamp, readings: 0, note: 'No heart rate from the watch in this window: not worn, or not synced to Garmin Connect yet.' };
  const avg = (a) => Math.round(a.reduce((t, p) => t + p.bpm, 0) / a.length);
  const low = pts.reduce((a, p) => (p.bpm < a.bpm ? p : a)), high = pts.reduce((a, p) => (p.bpm > a.bpm ? p : a));
  const last = pts[pts.length - 1];
  const byBlock = new Map();
  for (const p of pts) { const k = Math.floor(p.ms / (blockMin * 60000)); if (!byBlock.has(k)) byBlock.set(k, []); byBlock.get(k).push(p); }
  return {
    from: fromStamp, to: toStamp, readings: pts.length,
    latest: { bpm: last.bpm, at: last.at, minutesAgo: Math.max(0, Math.round((now - last.ms) / 60000)) },
    avgHr: avg(pts), lowest: { bpm: low.bpm, at: low.at }, highest: { bpm: high.bpm, at: high.at },
    blocks: [...byBlock].map(([k, a]) => ({ start: localStamp(k * blockMin * 60000), avgHr: avg(a), minHr: Math.min(...a.map((p) => p.bpm)), maxHr: Math.max(...a.map((p) => p.bpm)) })),
  };
}

// One activity, shaped for coaching: summary, zones, laps, segments (split at recording pauses) and 5-min blocks.
export function activityReport(d, withSeries = false) {
  const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
  const s = d.series || { t: [], hr: [] };
  const t = s.t || [], hr = s.hr || [];
  const z4 = (d.zones || []).find((z) => z.zone === 4)?.from ?? null;
  const gaps = []; for (let i = 1; i < t.length; i++) gaps.push(t[i] - t[i - 1]);
  const med = gaps.length ? [...gaps].sort((x, y) => x - y)[Math.floor(gaps.length / 2)] : 0;
  const gapMax = Math.max(120, med * 4);
  const t0 = d.start ? new Date(String(d.start).replace(' ', 'T') + 'Z') : null;
  const clock = (sec) => (t0 && !isNaN(t0) ? new Date(t0.getTime() + sec * 1000).toISOString().slice(11, 16) : null);
  const stats = (from, to) => {
    let sum = 0, w = 0, max = null, hi = 0;
    for (let i = from; i <= to; i++) {
      const v = hr[i]; if (v == null) continue;
      const dt = i < to ? Math.min(t[i + 1] - t[i], gapMax) : Math.min(med || 0, gapMax);
      sum += v * dt; w += dt; max = max == null ? v : Math.max(max, v);
      if (z4 != null && v >= z4) hi += dt;
    }
    return { avgHr: w ? Math.round(sum / w) : null, maxHr: max, z4PlusMin: z4 != null ? r1(hi / 60) : undefined };
  };
  const segments = [];
  let a = 0;
  for (let i = 1; i <= t.length; i++) {
    if (i === t.length || t[i] - t[i - 1] > gapMax) {
      if (i - 1 > a) segments.push({ n: segments.length + 1, start: clock(t[a]), min: r1((t[i - 1] - t[a]) / 60), ...stats(a, i - 1), pauseAfterMin: i < t.length ? r1((t[i] - t[i - 1]) / 60) : undefined });
      a = i;
    }
  }
  const blocks = [];
  if (t.length) {
    const byBlock = new Map();
    t.forEach((sec, i) => { const b = Math.floor((sec - t[0]) / 300); if (!byBlock.has(b)) byBlock.set(b, [i, i]); byBlock.get(b)[1] = i; });
    for (const [b, [from, to]] of byBlock) if (to > from) blocks.push({ start: clock(t[0] + b * 300) ?? `+${b * 5}min`, ...stats(from, to) });
  }
  const zones = (d.zones || []).map((z) => ({ zone: z.zone, fromBpm: z.from, min: r1((z.secs || 0) / 60) }));
  const out = {
    found: true, id: d.id, name: d.name, typeKey: d.typeKey, start: d.start,
    durationMin: r1((d.durationS || 0) / 60), movingMin: d.movingS ? r1(d.movingS / 60) : null,
    avgHr: d.avgHr, maxHr: d.maxHr, minHr: d.minHr, recoveryHr: d.recoveryHr,
    aerobicTE: d.aerobicTE, anaerobicTE: d.anaerobicTE, teLabel: d.teLabel, load: d.load, intensityMin: d.intensityMin,
    calories: d.calories, sweatMl: d.sweatMl, bodyBatteryDelta: d.bodyBatteryDelta, steps: d.steps,
    distanceKm: d.distanceM ? r1(d.distanceM / 1000) : null, gps: d.gps || null,
    zones, laps: (d.laps || []).map((l, i) => ({ n: i + 1, min: r1((l.s || 0) / 60), avgHr: l.hr, maxHr: l.maxHr })),
    segments, blocks,
  };
  if (withSeries) {
    const k = Math.max(1, Math.ceil(t.length / 150));
    out.hrSeries = t.filter((_, i) => i % k === 0).map((sec, j) => [clock(sec) ?? sec, hr[j * k]]);
  }
  return out;
}

// ---------------- tools ----------------
const TOOLS = [
  {
    name: 'garmin_daily',
    description: "Melih's Garmin watch data per day, newest first: sleep hours and score, overnight HRV and HRV status, resting HR, Body Battery high, average stress, Garmin training readiness (score, level, note, factors), recovery time left (minutes) and steps. `sleep` holds the night's detail: bedtime / wakeTime (local HH:MM), deep / light / REM / awake minutes, awakeCount and each awakening (local time + minutes), restless moments, avg and lowest sleep HR, breathing rate, SpO2, sleep stress, Body Battery gained overnight, nap minutes, sleep need, and Garmin's rating of each score part with its feedback. Days synced before 2026-12-20 have no `sleep` until re-synced. Synced into Yosh every morning around 07:00 Brussels time. Use for 'how did I sleep', recovery, whether to train hard today.",
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 60, description: 'How many most recent days (default 7).' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'training_log',
    description: "Sessions Melih logged in Yosh (and activities pulled from Garmin), newest first: date, title, type, status (done/skipped), duration, session RPE, how he felt before, Garmin avg HR / training effect, and exercises with sets when logged.",
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 90, description: 'Look back this many days (default 14).' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'week_plan',
    description: "Melih's Yosh training plan for a week: each session's day, title, type, duration, purpose and exercises (sets, reps, load). Fixed sessions are team practices or matches. `logged` is the status once he did or skipped it.",
    inputSchema: { type: 'object', properties: { week: { type: 'string', enum: ['this', 'next', 'last'], description: "Which week (default 'this')." }, date: { type: 'string', description: 'Any day (YYYY-MM-DD) of the week you want, instead of `week`.' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'weight_history',
    description: 'Body-weight entries Melih logged in Yosh (kg, timestamp), oldest first, plus the change over the window.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 7, maximum: 365, description: 'Look back this many days (default 60).' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'nutrition',
    description: 'Meals Melih logged in Yosh per day, newest first, with daily totals (kcal, protein, carbs, fat).',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 30, description: 'How many most recent logged days (default 7).' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'profile',
    description: "Melih's Yosh profile: goals, sports, availability, competition date, body stats and settings the plan is built from.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'log_weight',
    description: 'Save a weigh-in to Yosh (shows in its Log tab and weight chart). Only call when Melih states his weight.',
    inputSchema: { type: 'object', properties: { kg: { type: 'number', minimum: 35, maximum: 200, description: 'Body weight in kg.' } }, required: ['kg'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'garmin_activity',
    description: "Full detail of one Garmin activity: summary (duration vs moving time, HR avg/max/min, training effect, load, intensity minutes, recovery HR, Body Battery change, sweat estimate), time in each HR zone, laps, the activity cut into segments at recording pauses (e.g. one segment per game when he paused between games) and into 5-minute blocks, each with avg/max HR and minutes in zone 4+. Pass the activity id from training_log, or a date (newest activity that day); with neither, the newest activity. Indoor activities: ignore distance/speed (no GPS), HR is valid.",
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', description: 'Garmin activity id (training_log → garmin.id).' },
      date: { type: 'string', description: 'YYYY-MM-DD (Brussels): newest activity of that day.' },
      series: { type: 'boolean', description: 'Also return the heart-rate trace (about 150 points). Default false.' },
    } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'garmin_heart_rate',
    description: "Melih's all-day heart rate from the watch, read live from Garmin (one reading about every 2 minutes): the latest reading with its time and age, average / lowest / highest, and 30-minute blocks. Works without a sleep record. Use for 'what is my heart rate now', or for a window such as last night: from 23:00 to 08:00 with date = the morning (a from later than to starts the evening before). The latest reading is only as fresh as the watch's last sync with the phone, so state its time.",
    inputSchema: { type: 'object', properties: {
      date: { type: 'string', description: 'YYYY-MM-DD (Brussels), default today.' },
      from: { type: 'string', description: 'Window start, local HH:MM (default 00:00).' },
      to: { type: 'string', description: 'Window end, local HH:MM (default 23:59).' },
    } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'sync_garmin',
    description: "Pull the latest data from Garmin into Yosh now (default the last 2 days). Use when garmin_daily shows today's night is missing, or with `days` (up to 30) to re-fetch older days, e.g. to fill in the `sleep` detail for nights synced before it existed.",
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 30, description: 'How many most recent days to re-fetch (default 2).' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

// ---------------- coach tools: edit the plan one session at a time (see _coach.js) ----------------
const EXERCISES = { type: 'array', maxItems: 20, items: { type: 'object', properties: {
  name: { type: 'string', description: "English exercise name, e.g. 'Back squat', 'Romanian deadlift', 'Face pull'." }, sets: { type: 'integer', minimum: 1, maximum: 20 }, reps: { type: 'string', description: "e.g. '8', '6 / side', '30 s'." },
  load: { type: 'string', description: "e.g. '50 kg', 'RPE 7', 'bodyweight'. Kept exactly as written." }, restSec: { type: 'integer', minimum: 0, maximum: 900 }, cues: { type: 'string' },
}, required: ['name', 'sets', 'reps'] } };
const SESSION = {
  date: { type: 'string', description: 'YYYY-MM-DD (Brussels).' },
  title: { type: 'string', description: "Short name, e.g. 'Gym A · Lower strength'." },
  type: { type: 'string', enum: ['strength', 'speed', 'conditioning', 'skills', 'match', 'mobility'], description: 'skills = team practice, match = game or tournament.' },
  timeOfDay: { type: 'string', enum: ['morning', 'afternoon', 'evening'] },
  durationMin: { type: 'integer', minimum: 1, maximum: 600 },
  targetRpe: { type: 'integer', minimum: 1, maximum: 10 },
  fixed: { type: 'boolean', description: 'true for a team practice or match whose time is not ours to move.' },
  intent: { type: 'string', description: 'One sentence: what this session is for, plus the start time if there is one.' },
  why: { type: 'string', description: 'One short sentence to Melih about why it suits him now.' },
  warmup: { type: 'array', items: { type: 'string' } }, exercises: EXERCISES, cooldown: { type: 'array', items: { type: 'string' } },
};
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
TOOLS.push(
  {
    name: 'coach_mode',
    description: "Whether Melih's plan is coach-managed. On: only these tools (and Melih himself in the app) change his plan, and Yosh never generates, rebuilds, eases or closes his week. Off: Yosh plans his weeks itself again. Call without arguments to read it (also says whether reminders are on on his phone). `name`, `goals` and `targetKg` fill the header of his coach screen. Affects only his account.",
    inputSchema: { type: 'object', properties: { on: { type: 'boolean' }, name: { type: 'string' }, targetKg: { type: 'number' }, goals: { type: 'array', maxItems: 3, items: { type: 'object', properties: { name: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD.' } }, required: ['name', 'date'] } } } }, annotations: WRITE,
  },
  {
    name: 'set_session',
    description: "Change or add ONE session in Melih's Yosh plan; every other session stays as it is. If the day has a session, the fields you pass replace those fields and the rest is kept (passing `exercises` replaces the whole list, so send all of them). If the day is a rest day, the session is created (title, type and durationMin needed). A day with two sessions needs `slot`; `add: true` puts a second session on the day. Logged sessions cannot be changed.",
    inputSchema: { type: 'object', properties: { ...SESSION, slot: { type: 'integer', enum: [0, 1] }, add: { type: 'boolean' } }, required: ['date'] }, annotations: WRITE,
  },
  {
    name: 'move_session',
    description: 'Move one planned session to another day, also into another week. Nothing else changes; the old day becomes a rest day if it is empty.',
    inputSchema: { type: 'object', properties: { from: { type: 'string', description: 'YYYY-MM-DD.' }, to: { type: 'string', description: 'YYYY-MM-DD.' }, slot: { type: 'integer', enum: [0, 1], description: 'Only when the from day has two sessions.' }, timeOfDay: { type: 'string', enum: ['morning', 'afternoon', 'evening'] } }, required: ['from', 'to'] },
    annotations: { ...WRITE, idempotentHint: false },
  },
  {
    name: 'remove_session',
    description: 'Cancel one planned session: it leaves the plan and does not count as missed. For a session he was meant to do and skipped, use log_session with status skipped instead.',
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD.' }, slot: { type: 'integer', enum: [0, 1] } }, required: ['date'] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: 'set_week',
    description: "Write a whole new week, or only its focus / rationale / phase. With `sessions`, everything not yet logged in that week is replaced by them (days left out are rest days), so for a small change use set_session or move_session instead.",
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'Any day in the week, YYYY-MM-DD.' }, phase: { type: 'string', enum: ['base', 'build', 'peak', 'taper', 'maintain'] }, focus: { type: 'string', description: 'One sentence on what this week is for.' }, rationale: { type: 'string', description: '2–3 sentences to Melih on the logic of the week.' }, sessions: { type: 'array', maxItems: 14, items: { type: 'object', properties: SESSION, required: ['date', 'title', 'type', 'durationMin'] } } }, required: ['date'] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: 'log_session',
    description: "Log what Melih says he did (or skipped). It fills in the planned session of that day, keeping any Garmin data already on it; with nothing planned, or `extra: true`, it is saved as an extra session (title needed). Only log what he states.",
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD, today or earlier.' }, slot: { type: 'integer', enum: [0, 1] }, status: { type: 'string', enum: ['done', 'partial', 'skipped'], description: 'Default done.' }, durationMin: { type: 'integer', minimum: 1, maximum: 600 }, sessionRpe: { type: 'integer', minimum: 1, maximum: 10 }, note: { type: 'string' }, extra: { type: 'boolean' }, title: { type: 'string' }, type: SESSION.type,
      exercises: { type: 'array', maxItems: 20, items: { type: 'object', properties: { name: { type: 'string', description: 'English exercise name, as in the plan.' }, sets: { type: 'integer', minimum: 1, maximum: 20 }, reps: { type: 'integer' }, kg: { type: 'number' }, rpe: { type: 'number' } }, required: ['name'] } } }, required: ['date'] },
    annotations: { ...WRITE, idempotentHint: false },
  },
  {
    name: 'day_plan',
    description: "One day's coach menu (meals with times, kcal and protein), calorie and macro targets and coach note, next to what Melih did: meals eaten, tasks ticked, his check-in (energy 1–5, pain 0–10) and the messages he wrote to his coach in the app. `newMessages` are the ones nobody has answered yet: act on those only, then pass the newest one's `at` as `answered` in notify.",
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD (Brussels), default today.' } } }, annotations: { readOnlyHint: true },
  },
  {
    name: 'set_day',
    description: "Write one day's menu, targets or note; it shows on Yosh's Today and Nutrition screens, where he ticks meals off as eaten. Fields you leave out stay. `meals` replaces the day's whole menu, so send all of them.",
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD.' }, kcal: { type: 'integer', description: 'Target for the day.' }, protein: { type: 'integer', description: 'Target, g.' }, carbs: { type: 'integer', description: 'Target, g (worked out from kcal if left out).' }, fat: { type: 'integer', description: 'Target, g (default 65).' },
      meals: { type: 'array', maxItems: 8, items: { type: 'object', properties: { time: { type: 'string', description: 'HH:MM.' }, name: { type: 'string', description: 'What to eat, with amounts.' }, kcal: { type: 'integer' }, protein: { type: 'integer' }, carbs: { type: 'integer' }, fat: { type: 'integer' } }, required: ['name', 'kcal', 'protein'] } },
      tasks: { type: 'array', maxItems: 12, description: "The rest of his day, shown on the same timeline with a tick box: walk, water, deliveries, calls, screens off, bedtime. Training and meals appear by themselves, so do not repeat them. Replaces the day's list.", items: { type: 'object', properties: { time: { type: 'string', description: 'HH:MM, or leave out for any time.' }, icon: { type: 'string', description: 'One emoji.' }, text: { type: 'string', description: 'Up to about 8 words.' } }, required: ['text'] } },
      note: { type: 'string', description: 'The one thing that matters today, one or two short sentences. It is the headline of his screen.' } }, required: ['date'] }, annotations: WRITE,
  },
  {
    name: 'log_meal',
    description: "Add one thing Melih says he ate to that day's food log in Yosh. Estimate kcal and macros from his description. If it is a meal from the menu, pass its id as menuId so it shows as ticked.",
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD, today or earlier.' }, name: { type: 'string' }, kcal: { type: 'integer' }, protein: { type: 'integer' }, carbs: { type: 'integer' }, fat: { type: 'integer' }, menuId: { type: 'string' } }, required: ['date', 'name', 'kcal', 'protein'] },
    annotations: { ...WRITE, idempotentHint: false },
  },
);
TOOLS.push(
  { name: 'fitness_tests', description: "All of Melih's fitness test results in Yosh (10 m and 30 m sprint, standing broad jump, 5-10-5, Yo-Yo IR1), oldest first, with units and which direction is better. To schedule a test, add its exact `name` as an exercise in a session: the app then shows a result field.", inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'log_test', description: 'Save one fitness test result Melih states. Logging the same test and day again replaces it.', inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD.' }, key: { type: 'string', enum: ['sprint10', 'sprint30', 'broad', 'agility', 'yoyo'] }, value: { type: 'number', description: 'Seconds for sprints and 5-10-5, cm for broad jump, metres for Yo-Yo.' } }, required: ['date', 'key', 'value'] }, annotations: WRITE },
);
TOOLS.push({
  name: 'notify', description: 'Send Melih a push notification from the Yosh app now; tapping it opens Yosh. Keep it short: the details live on his Yosh screen. If `sent` is false, use another way to reach him and pass on the reason.',
  inputSchema: { type: 'object', properties: { title: { type: 'string', description: 'Up to about 40 characters, with one emoji.' }, body: { type: 'string', description: 'One or two short lines, up to about 120 characters.' }, view: { type: 'string', enum: ['today', 'plan', 'nutrition', 'log'], description: 'Screen to open (default today).' }, answered: { type: 'string', description: 'When this push follows on messages he wrote in Yosh: the `at` of the newest message you acted on. It marks them as answered.' } }, required: ['title', 'body'] },
  annotations: { ...WRITE, idempotentHint: false },
});

const RUN = {
  async garmin_daily(uid, a) {
    const n = clampInt(a.days, 1, 60, 7);
    const q = await db().collection(`users/${uid}/garmin`).orderBy('date', 'desc').limit(n).get();
    const days = q.docs.map((d) => { const { syncedAt, ...rest } = d.data(); return rest; });
    return { today: today(), days, note: days.length && days[0].date !== today() ? `Newest day on file is ${days[0].date}; today's night may not be synced yet.` : undefined };
  },
  async training_log(uid, a) {
    const n = clampInt(a.days, 1, 90, 14);
    const since = new Date(daysAgo(n) + 'T00:00:00Z').toISOString();
    const q = await db().collection(`users/${uid}/logs`).orderBy('loggedAt', 'desc').limit(200).get();
    const sessions = q.docs.map((d) => d.data()).filter((l) => (l.loggedAt || '') >= since).map((l) => {
      const g = l.garmin || {};
      const out = pick(l, ['title', 'type', 'status', 'durationMin', 'sessionRpe', 'readiness', 'notes', 'note', 'source', 'weekId']);
      out.date = String(l.loggedAt || '').slice(0, 10);
      if (Number.isInteger(l.day)) out.day = DAY_NAMES[l.day];
      const gs = pick(g, ['id', 'typeKey','avgHr', 'maxHr', 'durationS', 'distanceM', 'calories', 'aerobicTE', 'anaerobicTE', 'load']);
      if (Object.keys(gs).length) out.garmin = gs;
      if (Array.isArray(l.exercises) && l.exercises.length) {
        out.exercises = l.exercises.slice(0, 20).map((e) => pick(e, ['name', 'sets', 'reps', 'load', 'done', 'kg', 'setsDone', 'rpe']));
      } else if (Array.isArray(l.sets) && l.sets.length) out.sets = l.sets.slice(0, 40);
      return out;
    });
    return { since: since.slice(0, 10), count: sessions.length, sessions };
  },
  async week_plan(uid, a) {
    const base = weekId(new Date(today() + 'T12:00:00'));
    const id = a.date ? placeOf(a.date).wk : a.week === 'next' ? weekIdOffset(base, 1) : a.week === 'last' ? weekIdOffset(base, -1) : base;
    const snap = await db().doc(`users/${uid}/plans/${id}`).get();
    if (!snap.exists) return { weekId: id, coachManaged: await coachManaged(uid), sessions: [], note: 'No plan written for this week yet.' };
    const logs = new Map((await db().collection(`users/${uid}/logs`).where('weekId', '==', id).get()).docs.map((d) => [d.id, d.data().status]));
    const p = snap.data();
    const sessions = (p.sessions || []).map((s) => {
      const out = pick(s, ['title', 'type', 'durationMin', 'targetRpe', 'intent', 'fixed', 'timeOfDay', 'slot', 'warmup', 'cooldown']);
      out.day = DAY_NAMES[s.day] || s.day; out.date = dateOf(id, s.day);
      if (s.type !== 'rest' && logs.has(sessionKey(id, s.day, s.slot || 0))) out.logged = logs.get(sessionKey(id, s.day, s.slot || 0));
      if (s.eased) out.eased = s.eased.reason || true;
      if (Array.isArray(s.exercises)) out.exercises = s.exercises.slice(0, 20).map((e) => pick(e, ['name', 'sets', 'reps', 'load', 'restSec', 'cues']));
      return out;
    });
    return { weekId: id, coachManaged: await coachManaged(uid), focus: p.focus || p.theme || p.summary || undefined, sessions };
  },
  async weight_history(uid, a) {
    const n = clampInt(a.days, 7, 365, 60);
    const since = new Date(daysAgo(n) + 'T00:00:00Z').toISOString();
    const q = await db().collection(`users/${uid}/weights`).where('at', '>=', since).orderBy('at').limit(400).get();
    const entries = q.docs.map((d) => ({ kg: d.data().kg, at: d.data().at }));
    const change = entries.length >= 2 ? Math.round((entries[entries.length - 1].kg - entries[0].kg) * 10) / 10 : null;
    return { since: since.slice(0, 10), entries, changeKg: change };
  },
  async nutrition(uid, a) {
    const n = clampInt(a.days, 1, 30, 7);
    const q = await db().collection(`users/${uid}/nutrition`).orderBy('date', 'desc').limit(n).get();
    const days = q.docs.map((d) => {
      const x = d.data(); const meals = Array.isArray(x.meals) ? x.meals : [];
      const sum = (k) => Math.round(meals.reduce((t, m) => t + (Number(m[k]) || 0), 0));
      return { date: x.date || d.id, totals: { kcal: sum('kcal'), protein: sum('protein'), carbs: sum('carbs'), fat: sum('fat') }, meals: meals.slice(0, 15).map((m) => pick(m, ['name', 'kcal', 'protein', 'carbs', 'fat', 'at', 'time'])) };
    });
    return { days };
  },
  async profile(uid) {
    const u = (await db().doc(`users/${uid}`).get()).data() || {};
    const p = { ...(u.profile || {}) };
    for (const k of ['email', 'photoURL', 'fcmToken', 'push', 'subscription', 'pushSubscription']) delete p[k];
    return { profile: p };
  },
  async log_weight(uid, a) {
    const kg = Math.round(Number(a.kg) * 10) / 10;
    if (!Number.isFinite(kg) || kg < 35 || kg > 200) throw Object.assign(new Error('kg must be a number between 35 and 200'), { input: true });
    const at = new Date().toISOString();
    await db().collection(`users/${uid}/weights`).add({ kg, at, source: 'claude' });
    return { saved: true, kg, at };
  },
  async garmin_activity(uid, a) {
    let id = a.id ? String(a.id).trim() : '';
    if (a.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(a.date))) throw Object.assign(new Error('date must be YYYY-MM-DD'), { input: true });
    if (!id) {
      const q = await db().collection(`users/${uid}/logs`).orderBy('loggedAt', 'desc').limit(200).get();
      const hit = q.docs.map((d) => d.data()).find((l) => l.garmin?.id && (!a.date || String(l.garmin.start || l.loggedAt || '').slice(0, 10) === a.date));
      if (!hit) return { found: false, note: a.date ? `No Garmin activity on ${a.date}. Try sync_garmin first.` : 'No Garmin activity on file.' };
      id = String(hit.garmin.id);
    }
    if (!/^\d{5,15}$/.test(id)) throw Object.assign(new Error('Unknown activity id.'), { input: true });
    return activityReport(await garminActivity(uid, id), !!a.series);
  },
  async garmin_heart_rate(uid, a = {}) {
    const bad = (m) => { throw Object.assign(new Error(m), { input: true }); };
    const date = a.date || today(), from = a.from || '00:00', to = a.to || '23:59';
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || isNaN(Date.parse(date))) bad('date must be YYYY-MM-DD.');
    for (const t of [from, to]) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) bad('from and to must be HH:MM.');
    const prev = new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10);
    const overnight = from > to;
    const { restingHr, points } = await garminHeartRate(uid, overnight ? [prev, date] : [date]);
    return { restingHr, ...heartRateReport(points, `${overnight ? prev : date} ${from}`, `${date} ${to}`) };
  },
  async sync_garmin(uid, a = {}) {
    const n = clampInt(a.days, 1, 30, 2);
    const r = await garminSync(uid, { force: true, days: n, maxDays: 30 });
    if (r.connected === false) return { ok: false, error: 'Garmin is not connected in Yosh.' };
    return { ok: !r.error, activities: r.activities ?? null, days: r.days ?? null, error: r.error || undefined };
  },
  coach_mode: (uid, a) => setCoach(uid, a),
  set_session: (uid, a) => setSession(uid, a),
  move_session: (uid, a) => moveSession(uid, a),
  remove_session: (uid, a) => removeSession(uid, a),
  set_week: (uid, a) => setWeek(uid, a),
  log_session: (uid, a) => logSession(uid, a, today()),
  day_plan: (uid, a) => readDay(uid, a.date || today()),
  set_day: (uid, a) => setDay(uid, a),
  log_meal: (uid, a) => logMeal(uid, a, today()),
  fitness_tests: (uid) => readTests(uid),
  notify: (uid, a) => notify(uid, a),
  log_test: (uid, a) => logTest(uid, a, today()),
};

// ---------------- JSON-RPC ----------------
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function answer(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(msg && msg.id, -32600, 'Invalid request');
  const { id, method, params = {} } = msg;
  const isNote = id === undefined || id === null;
  if (method.startsWith('notifications/')) return null;
  if (method === 'initialize') {
    const v = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0];
    return ok(id, { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'yosh', title: 'Yosh', version: '2.0.0' }, instructions: "Melih's personal training data from Yosh: Garmin sleep/HRV/readiness, logged sessions, the week plan, weight and meals. In coach mode the plan here is his only training plan: change single sessions with set_session / move_session / remove_session, log what he did with log_session, and write each day's menu with set_day. All times are Europe/Brussels." });
  }
  if (method === 'ping') return ok(id, {});
  if (method === 'tools/list') return ok(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const fn = RUN[params.name];
    if (!fn) return fail(id, -32602, `Unknown tool: ${params.name}`);
    try {
      const data = await fn(await owner(), params.arguments || {});
      return ok(id, { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
    } catch (e) {
      console.error('mcp tool failed', params.name, e.message);
      return ok(id, { isError: true, content: [{ type: 'text', text: (e.input ? '' : 'Yosh could not answer: ') + String(e.message || e).slice(0, 300) }] });
    }
  }
  return isNote ? null : fail(id, -32601, `Method not found: ${method}`);
}

// The owner's URL key, stored only as a SHA-256 hash (the repo is public; the key itself is 192 random bits).
// MCP_SECRET in Vercel, if set, replaces it.
const KEY_SHA256 = 'c1f3e81c934d098a1ffe2a08f0ba1c1e78648e6f338cb71e4b6cff34abdce151';
const sha256 = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex');

export default async function mcpHandler(req, res) {
  const secret = process.env.MCP_SECRET;
  const okKey = secret && secret.length >= 24 ? safeEqual(req.query.key, secret) : safeEqual(sha256(req.query.key), KEY_SHA256);
  if (!okKey) return res.status(404).json({ error: 'Not found' });
  if (req.method === 'GET' || req.method === 'DELETE') { res.setHeader('Allow', 'POST'); return res.status(405).end(); }
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { return res.status(400).json(fail(null, -32700, 'Parse error')); } }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map(answer))).filter(Boolean);
  if (!replies.length) return res.status(202).end();
  res.setHeader('Content-Type', 'application/json');
  return res.status(200).send(JSON.stringify(batch ? replies : replies[0]));
}
