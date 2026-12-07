// Harborlight v0.2.0 — portrait-only shots (1080x2340).
// The full size sweep (tests/screenshots.js) kept dying to external
// browser kills after the 1280x720 + 2560x1080 shots; this short
// script captures just the portrait pair on a fresh page.
//
// Run: node tests/portrait-shots.js
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS_DIR = path.join(os.tmpdir(), 'harborlight-size-sweep');
const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';
const THREE_CACHE = path.join(os.tmpdir(), 'harborlight-three-0.160.0.module.js');
const THREE_CACHE_FALLBACKS = [path.join(os.tmpdir(), 'millwright-three-0.160.0.module.js')];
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
    await route.fulfill({ path: cacheFile, contentType: 'text/javascript' });
  });
}
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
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
  throw new Error('playwright-core not found');
}
async function snap(page, file) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return;
  } catch (err) {
    console.log(`  (CDP capture failed for ${path.basename(file)} — falling back to page.screenshot)`);
  }
  await page.screenshot({ timeout: 300000, path: file });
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
const { chromium } = loadPlaywright();
const errors = [];
let browser;
try {
  const cachedThree = await fetchThreeModule();
  const executablePath = findHeadlessShell();
  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
  });
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1080, height: 2340 },
    deviceScaleFactor: 0.5,
    timezoneId: 'Asia/Bangkok',
  });
  const page = await context.newPage();
  await routeThree(page, cachedThree);
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  page.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => window.__harbor, null, { timeout: 60000 });
  await page.waitForTimeout(2500);
  await snap(page, path.join(SHOTS_DIR, 'menu-1080x2340.png'));
  console.log('  menu-1080x2340.png');
  await page.evaluate(() => {
    window.__harbor.startLevel(1);
    window.__harbor.act('rotate', 4, 2);
    window.__harbor.act('rotate', 4, 5);
    window.__harbor.act('lamp', 1, 2);
  });
  await page.waitForTimeout(1500);
  await snap(page, path.join(SHOTS_DIR, 'gameplay-1080x2340.png'));
  console.log('  gameplay-1080x2340.png');
  if (errors.length) {
    console.error(`portrait-shots: FAIL — ${errors.length} console/page errors: ${errors.slice(0, 5).join(' | ')}`);
    process.exitCode = 1;
  } else {
    console.log('portrait-shots: PASS — INSPECT BY EYE (no clipped/overlapping elements)');
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}
