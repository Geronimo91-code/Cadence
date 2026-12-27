import { test, expect } from '@playwright/test';
import fs from 'fs';
import { consentBefore, consentAfter } from './_consent.js';

const URL = process.env.CADENCE_URL;
const EMAIL = process.env.CADENCE_TEST_EMAIL;
const PASS = process.env.CADENCE_TEST_PASSWORD;

async function signIn(page) {
  await page.goto(URL + '?signin');
  await expect(page.locator('#auth')).toBeVisible({ timeout: 20000 });
  await page.fill('#authEmail', EMAIL);
  await page.fill('#authPass', PASS);
  await consentBefore(page); await page.click('#btnEmail'); await consentAfter(page);
  await expect(page.locator('#app:not(.hidden), #onboarding:not(.hidden)').first()).toBeVisible({ timeout: 30000 });
  if (await page.locator('#onboarding').isVisible()) throw new Error('Test account has no profile — complete onboarding once with it');
}

test('landing page for new visitors', async ({ page }) => {
  await page.goto(URL);
  await expect(page.locator('#landing')).toBeVisible({ timeout: 20000 });
  await page.click('.ld-langs button[data-lang="fr"]');
  await expect(page.locator('#btnLdStart')).toHaveText('Commencer');
  await page.click('.ld-langs button[data-lang="en"]');
  await page.click('#btnLdStart');
  await expect(page.locator('#auth')).toBeVisible();
  await expect(page.locator('#btnEmail')).toHaveText('Create account');
  await page.click('#btnAuthBack');
  await expect(page.locator('#landing')).toBeVisible();
  await page.click('#btnLdSignIn');
  await expect(page.locator('#btnEmail')).toHaveText('Sign in');
});

test('site and API routes', async ({ request }) => {
  expect((await request.get(URL)).ok()).toBeTruthy();
  expect((await request.get(URL + '/sw.js')).ok()).toBeTruthy();
  expect((await request.get(URL + '/i18n.js')).ok()).toBeTruthy();
  expect((await request.get(URL + '/manifest.json')).ok()).toBeTruthy();
  expect((await request.get(URL + '/api/generate-plan')).status()).toBe(405);
  expect((await request.post(URL + '/api/weekly-review')).status()).toBe(401);
  expect((await request.post(URL + '/api/estimate-meal')).status()).toBe(401);
  expect((await request.get(URL + '/api/daily-notify')).status()).toBe(401);
  expect((await request.get(URL + '/api/calendar')).status()).toBe(400);
  expect((await request.post(URL + '/api/club-session')).status()).toBe(401);
  expect((await request.post(URL + '/api/test-notify')).status()).toBe(401);
  expect((await request.post(URL + '/api/reset-data')).status()).toBe(401);
  expect((await request.post(URL + '/api/report')).status()).toBe(401);
  expect((await request.get(URL + '/api/cron-status')).status()).toBe(401);
  expect((await request.get(URL + '/privacy.html')).ok()).toBeTruthy();
  const media = await request.get(URL + '/exercise-media.json'); expect(media.ok()).toBeTruthy();
  for (const f of ['/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/badge-96.png']) { // iPhone ignores SVG icons, so the home-screen icon must be a real PNG
    const r = await request.get(URL + f); expect(r.ok(), f).toBeTruthy(); expect(r.headers()['content-type'], f).toContain('image/png');
  }
  const photo = await request.get(URL + '/exercises/Goblet_Squat/0.webp'); expect(photo.ok()).toBeTruthy();
  expect(photo.headers()['content-type']).toContain('image/webp');
  expect((await request.get(URL + '/terms.html')).ok()).toBeTruthy();
});

test('sign in and tabs', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // diagnostics go to tabs-diag.json, which the today test folds into today-result.json (published to test-results)
  const diag = { at: new Date().toISOString(), step: 'sign in', errors, console: [] };
  page.on('console', (m) => { if (m.type() === 'error') diag.console.push(m.text().slice(0, 300)); });
  const save = () => { try { const prev = fs.existsSync('tabs-diag.json') ? JSON.parse(fs.readFileSync('tabs-diag.json', 'utf8')) : []; fs.writeFileSync('tabs-diag.json', JSON.stringify([...prev, diag].slice(-4), null, 2)); } catch (_) { /* diagnostics only */ } };
  try {
    await signIn(page);
    for (const [view, title] of [['plan', 'This week'], ['log', 'Log'], ['nutrition', 'Nutrition'], ['club', 'Club'], ['profile', 'Profile'], ['today', 'Today']]) {
      diag.step = view;
      if (view === 'nutrition' && !(await page.isVisible('.tab[data-view="nutrition"]'))) continue; // nutrition is off for this profile
      await page.click(`.tab[data-view="${view}"]`);
      await expect(page.locator('#topTitle')).toHaveText(title);
      await expect(page.locator('#view')).not.toContainText('Something went wrong');
    }
    diag.step = 'done';
  } catch (e) { diag.failure = String(e.message || e).slice(0, 600); save(); throw e; }
  save();
  expect(errors, 'uncaught page errors: ' + errors.join(' | ')).toHaveLength(0);
});

test('today fits one screen', async ({ page }) => {
  await signIn(page);
  await page.click('.tab[data-view="today"]');
  await expect(page.locator('#view')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(1500);
  const m = await page.evaluate(() => {
    const doc = document.documentElement;
    return {
      scroll: doc.scrollHeight,
      view: window.innerHeight,
      cols: document.querySelectorAll('.board .col').length,
      state: document.querySelector('.board') ? 'week in progress'
        : /Next week/i.test(document.querySelector('#view').textContent) ? 'next week ready'
        : /No plan yet/i.test(document.querySelector('#view').textContent) ? 'no plan'
        : /is over/i.test(document.querySelector('#view').textContent) ? 'week over' : 'unknown',
      blocks: [...document.querySelectorAll('#view > *')].map((e) => `${e.className || e.tagName}:${Math.round(e.getBoundingClientRect().height)}`),
    };
  });
  try { m.tabsDiag = JSON.parse(fs.readFileSync('tabs-diag.json', 'utf8')); } catch (_) { /* none */ }
  m.rulesStatus = await page.evaluate(async () => { try { const t = await firebase.auth().currentUser.getIdToken(); const r = await fetch('/api/report', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: JSON.stringify({ action: 'sync' }) }); return r.ok ? await r.json() : 'HTTP ' + r.status; } catch (e) { return String(e).slice(0, 160); } });
  fs.writeFileSync('today-result.json', JSON.stringify(m, null, 2));
  expect(m.state, 'Today should be in a known state').not.toBe('unknown');
  if (m.state === 'week in progress') expect(m.cols, 'week board should show 7 days').toBe(7);
  expect(m.scroll, `page is ${m.scroll}px for a ${m.view}px screen (${m.state}) — ${m.blocks.join(', ')}`).toBeLessThanOrEqual(m.view + 40);
});

test('dark theme applies', async ({ page }) => {
  await signIn(page);
  await page.click('.tab[data-view="profile"]');
  await page.selectOption('#selTheme', 'dark');
  await page.waitForTimeout(400);
  const c = await page.evaluate(() => {
    const st = getComputedStyle(document.body);
    return { bg: st.backgroundColor, ink: st.color, attr: document.documentElement.dataset.theme,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--green').trim() };
  });
  expect(c.attr).toBe('dark');
  expect(c.bg, 'dark background').toMatch(/rgb\(14, 16, 18\)/);
  expect(c.accent.toLowerCase(), 'orange accent').toBe('#f0862a');
  await page.selectOption('#selTheme', 'light');
  await page.waitForTimeout(300);
  const back = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(back).toMatch(/rgb\(246, 247, 244\)/);
});

test('exercise how-to opens, and Back closes only the top sheet', async ({ page }) => {
  await signIn(page);
  await page.click('.tab[data-view="plan"]');
  const openable = page.locator('button.slot:has(.chev)').first();
  if (!(await openable.count())) return;                       // test account has no plan
  await openable.click();
  const how = page.locator('.sheet [data-how]').first();
  if (!(await how.count())) return;                            // session without exercises
  await how.click();
  const yt = page.locator('#howtoYT');
  await expect(yt).toBeVisible();
  expect(await yt.getAttribute('href')).toContain('youtube.com/results?search_query=');
  await expect(page.locator('.sheet')).toHaveCount(2);
  await page.locator('.sheet').last().locator('#btnCloseSheet').click();
  await page.waitForTimeout(500);
  await expect(page.locator('.sheet'), 'the session sheet must stay open under the how-to').toHaveCount(1);
});

test('plan and session view', async ({ page }) => {
  await signIn(page);
  await page.click('.tab[data-view="plan"]');
  await expect(page.locator('#view')).toBeVisible();
  const rows = page.locator('.slot');
  if (!(await rows.count())) {
    // No plan on the test account: the empty state must still offer a way forward
    await expect(page.locator('#view')).toContainText(/No plan yet|Build your first week/);
    return;
  }
  const openable = page.locator('button.slot:has(.chev)').first();
  if (!(await openable.count())) return; // rest-only week
  await openable.click();
  const sheet = page.locator('.sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('#logEx')).toBeVisible();
  await expect(sheet.locator('#sessRpe button')).toHaveCount(10);
  await expect(sheet.locator('#btnSaveLog')).toBeVisible();
  await sheet.locator('#btnCloseSheet').click();
  await expect(page.locator('.sheet')).toHaveCount(0);
});

test('nutrition and club render', async ({ page }) => {
  await signIn(page);
  if (await page.isVisible('.tab[data-view="nutrition"]')) { await page.click('.tab[data-view="nutrition"]'); await expect(page.locator('#view')).toBeVisible(); }
  await page.click('.tab[data-view="log"]');
  await expect(page.locator('#view')).toContainText(/Weight|Progress|Sessions/);
  await page.click('.tab[data-view="club"]');
  await expect(page.locator('#view')).toContainText(/Club|Join|Leaderboard|Members/);
  await page.click('.tab[data-view="profile"]');
  await expect(page.locator('#selLang')).toBeVisible();
  await page.selectOption('#selLang', 'fr');
  await expect(page.locator('.tab[data-view="today"]')).toContainText("Aujourd'hui");
  await page.selectOption('#selLang', 'en');
});
