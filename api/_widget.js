// Feed for the Android home-screen widget: today and tomorrow, so it still rolls over at midnight without a connection.
// Read-only. The phone holds "<uid>.<widgetToken>" and sends it as a Bearer header; clearing widgetToken switches it off.
import { timingSafeEqual } from 'node:crypto';
import { db, sessionKey } from './_lib.js';
import { placeOf } from './_coach.js';

const WORDS = {
  en: { today: 'Today', rest: 'Rest day', restSub: 'Recover well', done: 'Done', meal: 'Next meal', mealsDone: 'All meals done', none: 'No plan yet', noneSub: 'Tap to open Yosh', min: 'min', part: 'Partly done', skipped: 'Skipped' },
  fr: { today: "Aujourd'hui", rest: 'Jour de repos', restSub: 'Récupère bien', done: 'Fait', meal: 'Prochain repas', mealsDone: 'Tous les repas sont faits', none: 'Pas encore de plan', noneSub: 'Touche pour ouvrir Yosh', min: 'min', part: 'Fait en partie', skipped: 'Sautée' },
  nl: { today: 'Vandaag', rest: 'Rustdag', restSub: 'Herstel goed', done: 'Gedaan', meal: 'Volgende maaltijd', mealsDone: 'Alle maaltijden gedaan', none: 'Nog geen plan', noneSub: 'Tik om Yosh te openen', min: 'min', part: 'Deels gedaan', skipped: 'Overgeslagen' },
  tr: { today: 'Bugün', rest: 'Dinlenme günü', restSub: 'İyi toparlan', done: 'Yapıldı', meal: 'Sıradaki öğün', mealsDone: 'Bütün öğünler tamam', none: 'Henüz plan yok', noneSub: "Yosh'u açmak için dokun", min: 'dk', part: 'Kısmen yapıldı', skipped: 'Atlandı' },
  es: { today: 'Hoy', rest: 'Día de descanso', restSub: 'Recupera bien', done: 'Hecho', meal: 'Próxima comida', mealsDone: 'Todas las comidas hechas', none: 'Aún no hay plan', noneSub: 'Toca para abrir Yosh', min: 'min', part: 'Hecho en parte', skipped: 'Saltada' },
};
const DAYPART = { morning: '09:00', afternoon: '15:00', evening: '18:30' }; // only for the order, never shown

export function readKey(header) {
  const m = String(header || '').match(/^Bearer ([A-Za-z0-9_-]{1,128})\.([a-f0-9]{32,64})$/);
  return m ? { uid: m[1], token: m[2] } : null;
}
export function sameToken(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}
export function dateIn(tz, now = new Date()) {
  const f = (z) => new Intl.DateTimeFormat('en-CA', { timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  try { return f(tz || 'Europe/Brussels'); } catch (_) { return f('Europe/Brussels'); }
}
export const nextDate = (date) => new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);

// One day as the widget draws it
export function dayView(date, { plan, logs = {}, menu, eaten = [] }) {
  const { wk, day } = placeOf(date);
  const all = ((plan && plan.sessions) || []).filter((s) => s.day === day);
  const clock = (s) => (String(s.intent || '').match(/^\s*([01]?\d|2[0-3])[:.]([0-5]\d)(?=\s|·|$)/) || []).slice(1, 3).join(':').padStart(5, '0').replace(/^00000$/, '');
  const sessions = all.filter((s) => s.type !== 'rest')
    .map((s) => ({ s, time: clock(s) })).sort((a, b) => (a.time || DAYPART[a.s.timeOfDay] || '12:00').localeCompare(b.time || DAYPART[b.s.timeOfDay] || '12:00') || (a.s.slot || 0) - (b.s.slot || 0))
    .map(({ s, time }) => ({ title: String(s.title || '').slice(0, 90), time, min: Number(s.durationMin) || 0, status: logs[sessionKey(wk, day, s.slot || 0)]?.status || '', open: `/?session=${wk}-${day}-${s.slot || 0}` }));
  const had = new Set(eaten.map((m) => m.menuId).filter(Boolean));
  const meals = ((menu && menu.meals) || []).map((m) => ({ time: m.time || '', name: String(m.name || '').slice(0, 160), eaten: had.has(m.id) }));
  return { date, state: !plan ? 'none' : sessions.length ? 'training' : 'rest', sessions, meals };
}

export async function widgetFeed(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const key = readKey(req.headers.authorization);
  const user = key && (await db().doc(`users/${key.uid}`).get());
  const u = user && user.exists ? user.data() : null;
  if (!u || !sameToken(u.widgetToken, key.token)) return res.status(403).json({ error: 'Not connected' });
  const today = dateIn(u.profile?.timezone); const dates = [today, nextDate(today)];
  const read = (path) => db().doc(`users/${key.uid}/${path}`).get().then((d) => (d.exists ? d.data() : null));
  const days = await Promise.all(dates.map(async (date) => {
    const { wk, day } = placeOf(date); const ids = [0, 1].map((n) => sessionKey(wk, day, n));
    const [plan, l0, l1, menu, food] = await Promise.all([read('plans/' + wk), read('logs/' + ids[0]), read('logs/' + ids[1]), u.coachManaged === true ? read('coachDays/' + date) : null, read('nutrition/' + date)]);
    return dayView(date, { plan, logs: { [ids[0]]: l0, [ids[1]]: l1 }, menu, eaten: (food && food.meals) || [] });
  }));
  res.status(200).json({ v: 1, words: WORDS[u.profile?.lang] || WORDS.en, days });
}
