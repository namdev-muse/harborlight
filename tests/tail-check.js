// Harborlight v0.2.0 — tail check (deep links / a11y / portrait).
// The full render-check.js covers the menu, HUD, input, denials,
// feedback bundles, wreck/late fails and autopilot (66 checks
// proven). Its tail — deep links, accessibility persistence and
// portrait — kept dying to external browser kills after ~20-40
// minutes under swiftshader, so this short script proves the tail
// alone on fresh pages (one navigation per page, commit waits).
//
// Run: node tests/tail-check.js (Chromium headless shell by default;
// PW_BROWSER=firefox for Firefox).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';
const THREE_CACHE = path.join(os.tmpdir(), 'harborlight-three-0.160.0.module.js');
const THREE_CACHE_FALLBACKS = [
  path.join(os.tmpdir(), 'millwright-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'emberline-three-0.160.0.module.js'),
];
async function fetchThreeModule() {
  for (const candidate of [THREE_CACHE, ...THREE_CACHE_FALLBACKS]) {
    try {
      const st = fs.statSync(candidate);
      if (st.size > 100000) return candidate;
    } catch { /* not cached yet */ }
  }
  await new Promise((resolve, reject) => {
    execFile('curl', ['-s', '-o', THREE_CACHE, THREE_URL], (err) => (err ? reject(err) : resolve()));
  });
  const st = fs.statSync(THREE_CACHE);
  if (st.size < 100000) throw new Error('downloaded Three.js module is unexpectedly small');
  return THREE_CACHE;
}
async function routeThree(page, cached) {
  await page.route(THREE_URL, (route) => route.fulfill({ path: cached, contentType: 'text/javascript' }));
  const addonCacheDir = path.join(os.tmpdir(), 'harborlight-three-addons');
  fs.mkdirSync(addonCacheDir, { recursive: true });
  await page.route('https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/**', async (route) => {
    const url = route.request().url();
    const rel = url.split('/examples/jsm/')[1];
    const cacheFile = path.join(addonCacheDir, rel.replaceAll('/', '__'));
    try {
      const st = fs.statSync(cacheFile);
      if (st.size < 100) throw new Error('stale cache');
    } catch {
      await new Promise((resolve, reject) => {
        execFile('curl', ['-s', '-o', cacheFile, url], (err) => (err ? reject(err) : resolve()));
      });
    }
    await route.fulfill({ path: cacheFile, contentType: 'text/javascript' });
  });
}

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.json': 'application/json',
};
function findHeadlessShell() {
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    for (const entry of fs.readdirSync(base)) {
      const candidate = path.join(base, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* cache dir missing */ }
  return null;
}
function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = ['../node_modules/playwright-core', '../../emberline/node_modules/playwright-core'];
  for (const c of candidates) {
    try { return require(fileURLToPath(new URL(c, import.meta.url))); } catch { /* try next */ }
  }
  throw new Error('playwright-core not found (looked in harborlight and emberline node_modules)');
}

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  const file = path.join(GAME_DIR, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(GAME_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const { chromium, firefox } = loadPlaywright();
const PW_BROWSER = process.env.PW_BROWSER || 'chromium';
const errors = [];
let browser;
try {
  const cachedThree = await fetchThreeModule();
  if (PW_BROWSER === 'firefox') {
    browser = await firefox.launch({ args: ['--no-sandbox'] });
  } else {
    const executablePath = findHeadlessShell();
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
    });
  }
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 2,
    timezoneId: 'Asia/Bangkok',
  });
  async function freshPage() {
    const p = await context.newPage();
    await routeThree(p, cachedThree);
    p.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      if (msg.text().includes('InvalidStateError: Navigated away from page')) return;
      errors.push(`console: ${msg.text()}`);
    });
    p.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
    return p;
  }

  // Unlock first (fresh context: only level 1 is unlocked, and a
  // deep link into a locked level correctly falls back to the demo).
  // ?unlock=1 persists save.unlocked for the whole context.
  let page = await freshPage();
  await page.goto(`http://127.0.0.1:${port}/?unlock=1`, { waitUntil: 'commit', timeout: 180000 });
  await page.waitForFunction(() => window.__harbor, null, { timeout: 180000 });
  // __harbor is assigned before boot() wires the buttons — wait
  // for boot to finish (demo running, or a level playing) before
  // clicking anything, or the click lands on an unwired button.
  await page.waitForFunction(() => window.__harbor.state.demo === true || window.__harbor.state.phase === 'playing', null, { timeout: 60000 });
  check('?unlock=1 boots and unlocks the save', await page.evaluate(() => window.__harbor.save.unlocked === 12));
  await page.close();

  // ?light=2 jumps straight into level 2.
  page = await freshPage();
  await page.goto(`http://127.0.0.1:${port}/?light=2`, { waitUntil: 'commit', timeout: 180000 });
  await page.waitForFunction(() => window.__harbor, null, { timeout: 180000 });
  // __harbor is assigned before boot() wires the buttons — wait
  // for boot to finish (demo running, or a level playing) before
  // clicking anything, or the click lands on an unwired button.
  await page.waitForFunction(() => window.__harbor.state.demo === true || window.__harbor.state.phase === 'playing', null, { timeout: 60000 });
  await page.waitForFunction(() => window.__harbor.state.phase === 'playing' && window.__harbor.state.levelId === 2, null, { timeout: 60000 });
  check('?light=2 jumps straight into level 2', true);
  await page.close();

  // ?unlock=1 unlocks all level cards.
  page = await freshPage();
  await page.goto(`http://127.0.0.1:${port}/?unlock=1`, { waitUntil: 'commit', timeout: 180000 });
  await page.waitForFunction(() => window.__harbor, null, { timeout: 180000 });
  // __harbor is assigned before boot() wires the buttons — wait
  // for boot to finish (demo running, or a level playing) before
  // clicking anything, or the click lands on an unwired button.
  await page.waitForFunction(() => window.__harbor.state.demo === true || window.__harbor.state.phase === 'playing', null, { timeout: 60000 });
  await page.evaluate(() => document.getElementById('btn-levels').click());
  await page.waitForFunction(() => !document.getElementById('levels').classList.contains('hidden'), null, { timeout: 10000 });
  check('?unlock=1 unlocks all level cards', await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#level-grid .level-card')];
    return cards.length === 12 && cards.every((c) => !c.disabled);
  }));
  await page.evaluate(() => document.getElementById('btn-levels-back').click());

  // Accessibility toggles apply + persist across reload.
  await page.evaluate(() => {
    window.__harbor.setShake(0.25);
    window.__harbor.setFlash(false);
    window.__harbor.setMusic(false);
    window.__harbor.setTextSize('large');
    window.__harbor.setContrast(true);
  });
  check('a11y toggles apply (shake/flash/music/text/contrast)', await page.evaluate(() => {
    const f = window.__harbor.feel();
    return Math.abs(f.shakeSetting - 0.25) < 0.01 && f.flashEnabled === false
      && window.__harbor.audio().musicOn === false
      && document.body.classList.contains('text-large') && document.body.classList.contains('high-contrast');
  }));
  await page.reload({ waitUntil: 'commit', timeout: 180000 });
  await page.waitForFunction(() => window.__harbor, null, { timeout: 180000 });
  // __harbor is assigned before boot() wires the buttons — wait
  // for boot to finish (demo running, or a level playing) before
  // clicking anything, or the click lands on an unwired button.
  await page.waitForFunction(() => window.__harbor.state.demo === true || window.__harbor.state.phase === 'playing', null, { timeout: 60000 });
  check('a11y toggles persist across reload (save v1)', await page.evaluate(() => {
    const s = window.__harbor.save.settings;
    return s.shake === 25 && s.flash === false && s.music === false && s.textSize === 'large' && s.contrast === true;
  }), await page.evaluate(() => JSON.stringify(window.__harbor.save.settings)));
  await page.evaluate(() => {
    window.__harbor.setShake(1); window.__harbor.setFlash(true); window.__harbor.setMusic(true);
    window.__harbor.setTextSize('normal'); window.__harbor.setContrast(false);
  });

  // Portrait: HUD fits, no horizontal overflow.
  await page.setViewportSize({ width: 1080, height: 2340 });
  await page.evaluate(() => window.__harbor.startLevel(3));
  await page.waitForTimeout(1200);
  check('portrait layout fits (no horizontal overflow, HUD visible)', await page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth + 1
    && !document.getElementById('hud').classList.contains('hidden')
    && window.__harbor.info().layout.portrait === true));
  check('level 3 shows 5 guidance pips (quotas 2+2+1)', await page.evaluate(() =>
    document.querySelectorAll('#hud-ships-pips .guide-pip').length === 5));

  // HUD overflow + capped guidance at 1280x720 (M1 eye-inspection
  // finds): the three-ship readout is the longest; guidance must
  // never print past its quota (Cormorant 3/2), and the readout
  // must wrap inside the viewport instead of running to the edge.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => {
    window.__harbor.startLevel(3);
    window.__harbor.act('place', 5, 4);
    window.__harbor.act('lamp', 1, 4);
    window.__harbor.act('wait');
    window.__harbor.act('rotate', 5, 4);
  });
  await page.waitForTimeout(800);
  check('guidance display caps at quota (Cormorant 2/2, never 3/2)', await page.evaluate(() =>
    /Cormorant 2\/2 · due 3 · berthed/.test(document.getElementById('hud-ships-pips').textContent)),
    await page.evaluate(() => document.getElementById('hud-ships-pips').textContent));
  check('HUD never overflows at 1280x720 (three-ship readout wraps)', await page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth
    && document.getElementById('hud-ships-pips').getBoundingClientRect().right <= window.innerWidth));

  check('zero console errors and zero page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(`\ntail-check: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
