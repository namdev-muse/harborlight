// Harborlight v0.2.1 — headless browser render check.
// Serves the game dir over local HTTP, loads it in a headless browser,
// and asserts the M1 build by hook and by eye:
//   - the menu renders over a LIVE demo (the demo harbor replays
//     the solver route behind the panels), with the version readable,
//     no engine text, one clear primary Play action, 12 levels
//   - Play starts level 1 with the HUD (turns gauge, oil gauge,
//     lamp state, ship pips, LENS/TURN/SHUTTER/LAMP/WAIT tools,
//     locked ? chips); a real keyboard cursor + Enter act, a real
//     cell click, and hook acts all spend turns
//   - named denied cues: rotating a sea cell / lighting a non-lamp
//     cell / taking from an empty mount names its reason (Tide
//     lesson), never silence; locked oil/schedule chips name their
//     locks on click
//   - the autopilot (solver route, real acts) clears level 1 at
//     exactly par in the real browser; the complete screen shows
//     score + parts + rank S; the best score is saved; level 2
//     unlocks
//   - restart (R) resets; pause focuses Resume; Enter resumes
//   - wreck fail: wasting turns wrecks the Kestrel with a summary
//   - late fail: lighting the lamp and waiting on level 3 misses
//     the Cormorant's deadline (large tier, no double fail)
//   - the M1 feedback audit: every event kind (rotate/place/take/
//     shutterOpen/shutterShut/lampOn/lampOff/wait/guide/berth/
//     denied/wrecked/oilout/late/clear/fail/restart) fires its
//     bundle (sound + particles + shake + flash + pop where the
//     tier calls for it); music lifts as ships berth (voices 1->2->3)
//   - HUD overflow + capped guidance at 1280x720 (eye-inspection
//     finds): the three-ship readout wraps inside the viewport,
//     and guidance never prints past its quota (Cormorant 2/2)
//   - accessibility toggles (shake/flash/music/text/contrast) apply
//     and persist; portrait layout fits with the HUD visible
//   - zero console errors and zero page errors
//
// Run: node tests/render-check.js (Chromium headless shell by default;
// PW_BROWSER=firefox for Firefox).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS_DIR = path.join(os.tmpdir(), 'harborlight-render-check');
// The headless browser cannot reach the CDN through this VM's proxy,
// so fetch the pinned Three.js module via curl (which honours the
// proxy env) and fulfil the import-map URL locally — the tidebound-
// foundry pattern. The shipped game still loads from jsdelivr.
const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';
const THREE_CACHE = path.join(os.tmpdir(), 'harborlight-three-0.160.0.module.js');
const THREE_CACHE_FALLBACKS = [
  path.join(os.tmpdir(), 'millwright-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'emberline-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'knight-vigil-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'cinder-reef-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'tidebound-foundry-three-0.160.0.module.js'),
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
  // The game imports postprocessing/environment addons via the
  // import map's three/addons/ prefix. Route those from jsdelivr the
  // same way — curl each file on demand into a /tmp cache keyed by
  // its path under examples/jsm/ (addons import each other
  // relatively, so on-demand fetching covers the whole graph).
  const addonCacheDir = path.join(os.tmpdir(), 'harborlight-three-addons');
  fs.mkdirSync(addonCacheDir, { recursive: true });
  // Pre-fetch the addon graph before the page loads so the route
  // handler never waits on curl mid-module-load (boot-timeout flake).
  const ADDONS = [
    'postprocessing/EffectComposer.js', 'postprocessing/RenderPass.js',
    'postprocessing/UnrealBloomPass.js', 'postprocessing/OutputPass.js',
    'postprocessing/ShaderPass.js', 'postprocessing/MaskPass.js',
    'postprocessing/Pass.js', 'shaders/CopyShader.js',
    'shaders/LuminosityHighPassShader.js', 'shaders/OutputShader.js',
    'environments/RoomEnvironment.js',
  ];
  for (const rel of ADDONS) {
    const cacheFile = path.join(addonCacheDir, rel.replaceAll('/', '__'));
    try {
      if (fs.statSync(cacheFile).size >= 100) continue;
    } catch { /* fetch below */ }
    await new Promise((resolve, reject) => {
      execFile('curl', ['-s', '-o', cacheFile, `https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/${rel}`], (err) => (err ? reject(err) : resolve()));
    });
  }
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
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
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
  const candidates = [
    '../node_modules/playwright-core',
    '../../emberline/node_modules/playwright-core',
  ];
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
async function shot(page, name) {
  // CDP capture first: composited page incl. DOM, no font/network
  // wait (page.screenshot stalls under swiftshader at DSF 2, and
  // canvas toDataURL is black without preserveDrawingBuffer).
  try {
    const cdp = await page.context().newCDPSession(page);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS_DIR, name), Buffer.from(data, 'base64'));
    return;
  } catch (err) {
    console.log(`  (CDP screenshot ${name} failed — falling back to page.screenshot)`);
  }
  await page.screenshot({ timeout: 60000, path: path.join(SHOTS_DIR, name) });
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
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 2,
    timezoneId: 'Asia/Bangkok',
  });
  const page = await context.newPage();
  await routeThree(page, cachedThree);
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (msg.text().includes('InvalidStateError: Navigated away from page')) return;
    errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => window.__harbor, null, { timeout: 60000 });
  // __harbor is assigned before boot() wires the buttons — wait
  // for boot to finish (demo running) before clicking anything.
  await page.waitForFunction(() => window.__harbor.state.demo === true, null, { timeout: 60000 });
  await page.waitForTimeout(2000);
  const menuText = await page.evaluate(() => document.body.innerText);
  check('menu shows the game title', /HARBORLIGHT/i.test(menuText));
  check('menu has one clear primary Play action', await page.evaluate(() => {
    const primaries = [...document.querySelectorAll('#menu button.primary')];
    return primaries.length === 1 && primaries[0].id === 'btn-play';
  }));
  check('menu shows the game version (live version verifiable by eye)', /Harborlight v0\.2\.1/.test(menuText), menuText.slice(0, 200));
  check('no engine text on the player-facing menu', !/three\.js|webgl/i.test(menuText.replace(/needs WebGL/i, '')));
  check('menu lists 12 levels (M2)', await page.evaluate(() => window.__harbor.levels().length === 12));
  check('hook reports version 0.2.1', await page.evaluate(() => window.__harbor.version === '0.2.1'));
  check('hook certifies 12 levels, pars 6,6,8 then 3..11 strictly increasing, budgets par+5', await page.evaluate(() => {
    const bs = window.__harbor.levels();
    if (bs.length !== 12) return false;
    if (bs[0].par !== 6 || bs[1].par !== 6 || bs[2].par !== 8) return false;
    for (let i = 3; i < bs.length; i++) if (bs[i].par !== i) return false; // H4=3 … H12=11
    return bs.every((b) => b.budget === b.par + 5);
  }));
  let solsOk = true;
  let solsDetail = '';
  for (let n = 1; n <= 12; n++) {
    const s = await page.evaluate((id) => window.__harbor.solution(id), n);
    const want = (await page.evaluate(() => window.__harbor.levels())).find((b) => b.id === n).par;
    if (!s || s.actions !== want || s.path.length !== s.actions) {
      solsOk = false; solsDetail = `L${n}: ${JSON.stringify(s && s.actions)} want ${want}`; break;
    }
  }
  check('hook solver routes match par on all 12 levels', solsOk, solsDetail);
  const demo1 = await page.evaluate(() => ({ info: window.__harbor.info(), demo: window.__harbor.state.demo, demoLevel: window.__harbor.state.demoLevel }));
  check('live demo runs behind the menu (demo on, level 1)', demo1.demo === true && demo1.demoLevel === 1, JSON.stringify(demo1));
  await page.waitForFunction((s) => {
    const i = window.__harbor.info();
    return i.turn !== s.turn || window.__harbor.state.demoLevel !== s.demoLevel;
  }, { turn: demo1.info.turn, demoLevel: demo1.demoLevel }, { timeout: 90000 }).catch(() => {});
  const demo2 = await page.evaluate(() => ({ info: window.__harbor.info(), demoLevel: window.__harbor.state.demoLevel }));
  check('live demo plays behind the menu (turns advance / level cycles)',
    demo2.info.turn !== demo1.info.turn || demo2.demoLevel !== demo1.demoLevel,
    JSON.stringify({ demo1, demo2 }));
  check('the harbor world animates in the demo (beam pulse moves)', await page.evaluate(() => {
    const f = window.__harbor.feel();
    return Math.abs(f.beamPulse) > 0.01 && f.seaPhase >= 0;
  }), JSON.stringify(await page.evaluate(() => window.__harbor.feel())));
  await shot(page, 'menu-1280x720.png');

  await page.click('#btn-levels', { timeout: 120000 });
  await page.waitForFunction(() => !document.getElementById('levels').classList.contains('hidden'), null, { timeout: 5000 });
  await page.waitForTimeout(800);
  check('level select shows 12 level cards', await page.evaluate(() => document.querySelectorAll('#level-grid .level-card').length === 12));
  check('level 1 unlocked, 2-12 locked on a fresh save', await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#level-grid .level-card')];
    return cards.length === 12 && !cards[0].disabled && cards.slice(1).every((c) => c.disabled);
  }));
  await shot(page, 'levels-1280x720.png');
  await page.click('#btn-levels-back', { timeout: 120000 });
  await page.waitForFunction(() => window.__harbor.state.phase === 'menu', null, { timeout: 5000 });

  await page.click('#btn-play', { timeout: 120000 });
  await page.waitForFunction(() => window.__harbor.state.phase === 'playing', null, { timeout: 5000 });
  check('Play starts level 1', await page.evaluate(() => window.__harbor.state.levelId === 1));
  check('HUD is visible while playing', await page.evaluate(() => !document.getElementById('hud').classList.contains('hidden')));
  check('HUD clock shows run time (Time M:SS)', await page.evaluate(() =>
    /^Time \d+:\d{2}$/.test(document.getElementById('hud-time').textContent)));
  check('HUD shows turns gauge + oil + ships (current state, no oracle)', await page.evaluate(() => {
    const hud = document.getElementById('hud').textContent;
    return /TURNS 11/.test(hud) && /OIL/.test(hud) && /SHIPS/.test(hud) && !/suggest|recommend/i.test(hud);
  }), await page.evaluate(() => document.getElementById('hud').textContent.slice(0, 200)));
  check('hint names the mirrors and the lamp (state, no oracle)', await page.evaluate(() =>
    /mirror/i.test(document.getElementById('hud-hint').textContent) && /lamp/i.test(document.getElementById('hud-hint').textContent)),
    await page.evaluate(() => document.getElementById('hud-hint').textContent));
  check('ship board shows 4 guidance pips for the Kestrel', await page.evaluate(() =>
    document.querySelectorAll('#hud-ships-pips .guide-pip').length === 4));
  check('LENS tool selected by default; locked chips show ? OIL / ? SCHEDULE', await page.evaluate(() =>
    document.getElementById('tool-lens').classList.contains('selected')
    && document.getElementById('chip-oil').textContent.trim() === '? OIL'
    && document.getElementById('chip-schedule').textContent.trim() === '? SCHEDULE'
    && document.getElementById('chip-oil').classList.contains('locked')
    && document.getElementById('chip-schedule').classList.contains('locked')));
  const audio = await page.evaluate(() => window.__harbor.audio());
  check('music loop runs after Play (audio live, scheduler on)', audio.musicOn && audio.playing, JSON.stringify(audio));
  check('level 1 starts with full budget, lamp dim, oil 12/12', await page.evaluate(() => {
    const i = window.__harbor.info();
    return i.phase === 'playing' && i.turn === 0 && i.turnsLeft === 11 && i.lampLit === false && i.oil === 12;
  }));
  await shot(page, 'gameplay-1280x720.png');

  // Real keyboard act: cursor starts at the lamp (1,2); drive it to
  // the first mirror (4,2) — parPath[0] — with the TURN tool (key 2).
  await page.keyboard.press('2');
  check('2 selects the rotate tool', await page.evaluate(() => window.__harbor.info().tool === 'rotate'
    && document.getElementById('tool-rotate').classList.contains('selected')));
  const cursor0 = await page.evaluate(() => window.__harbor.info().cursor);
  for (let i = 0; i < Math.abs(4 - cursor0.x); i++) await page.keyboard.press(4 > cursor0.x ? 'ArrowRight' : 'ArrowLeft');
  for (let i = 0; i < Math.abs(2 - cursor0.y); i++) await page.keyboard.press(2 > cursor0.y ? 'ArrowDown' : 'ArrowUp');
  check('arrow keys move the selection cursor to (4,2)', await page.evaluate(() => {
    const c = window.__harbor.info().cursor;
    return c.x === 4 && c.y === 2;
  }), JSON.stringify(await page.evaluate(() => window.__harbor.info().cursor)));
  // M2 cursor fix: the readout names the same cell the ring sits
  // on (state.cursor) — it used to name a stale hover cell after
  // keyboard moves.
  check('cursor readout agrees with the ring cell after keyboard move (Cursor E3 · Mirror)', await page.evaluate(() =>
    /^Cursor E3 · Mirror/.test(document.getElementById('hud-cursor').textContent)),
    await page.evaluate(() => document.getElementById('hud-cursor').textContent));
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__harbor.info().turn === 1, null, { timeout: 5000 });
  const afterKey = await page.evaluate(() => ({ info: window.__harbor.info(), feel: window.__harbor.feel() }));
  check('real keyboard act rotates the mirror (turn spent)', afterKey.info.turn === 1
    && afterKey.info.optics.find((o) => o.x === 4 && o.y === 2).orient === '\\'
    && afterKey.feel.fxCounts.rotate >= 1, JSON.stringify(afterKey.info));
  check('HUD turns gauge follows the act', await page.evaluate(() =>
    /TURNS 10/.test(document.getElementById('hud-turns').textContent)));
  check('screen-space cell projects inside the viewport', await page.evaluate(() => {
    const p = window.__harbor.cellScreen(4, 2);
    return p.x > 0 && p.x < window.innerWidth && p.y > 0 && p.y < window.innerHeight;
  }));

  // Tool keys: 1 selects lens, 3 selects shutter, 4 selects lamp,
  // Tab cycles, Space waits.
  await page.keyboard.press('1');
  check('1 selects the lens tool', await page.evaluate(() => window.__harbor.info().tool === 'lens'));
  await page.keyboard.press('3');
  check('3 selects the shutter tool', await page.evaluate(() => window.__harbor.info().tool === 'shutter'));
  await page.keyboard.press('4');
  check('4 selects the lamp tool', await page.evaluate(() => window.__harbor.info().tool === 'lamp'));
  await page.keyboard.press('Tab');
  check('Tab cycles the tool (lamp -> wait)', await page.evaluate(() => window.__harbor.info().tool === 'wait'));
  await page.keyboard.press('Tab');
  check('Tab cycles the tool again (wait -> lens)', await page.evaluate(() => window.__harbor.info().tool === 'lens'));
  await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await page.keyboard.press(' ');
  await page.waitForFunction(() => window.__harbor.info().turn === 2, null, { timeout: 5000 });
  check('Space waits a turn', await page.evaluate(() => window.__harbor.info().turn === 2));

  // Real cell click: click the first mirror (4,2) with the rotate tool.
  await page.evaluate(() => window.__harbor.startLevel(1));
  await page.evaluate(() => window.__harbor.setTool('rotate'));
  await page.waitForFunction(() => window.__harbor.feel().trauma === 0, null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(600);
  const clickPoint = await page.evaluate(() => window.__harbor.cellScreen(4, 2));
  await page.mouse.click(clickPoint.x, clickPoint.y);
  await page.waitForFunction(() => window.__harbor.info().turn === 1, null, { timeout: 15000 });
  const afterClick = await page.evaluate(() => ({ info: window.__harbor.info(), feel: window.__harbor.feel() }));
  check('real cell click rotates the mirror (turn spent)', afterClick.info.turn === 1
    && afterClick.info.optics.find((o) => o.x === 4 && o.y === 2).orient === '\\', JSON.stringify(afterClick.info));

  // Denied acts name their reasons (never silence), free of charge.
  const denied = await page.evaluate(() => {
    window.__harbor.act('rotate', 2, 2); // open sea — no mirror there
    const toast = document.getElementById('hud-toast');
    return { turn: window.__harbor.info().turn, toast: toast.textContent, hidden: toast.classList.contains('hidden'), deniedFx: window.__harbor.feel().fxCounts.denied, lastDenied: window.__harbor.feel().lastDenied, trauma: window.__harbor.feel().trauma };
  });
  check('rotating a mirrorless cell is denied with a named reason (never silence)',
    denied.turn === 1 && denied.deniedFx >= 1 && denied.lastDenied === 'nomirror' && !denied.hidden && /No mirror/i.test(denied.toast), JSON.stringify(denied));
  check('denied bundle includes shake', denied.trauma > 0.02, JSON.stringify(denied));
  check('denial flashes the amber X marker at the refused cell', await page.evaluate(() =>
    window.__harbor.feel().denialMarkerVisible === true));
  const toastCleared = await page.waitForFunction(() =>
    document.getElementById('hud-toast').classList.contains('hidden'), null, { timeout: 25000 })
    .then(() => true).catch(() => false);
  check('denial toast is short-lived (clears promptly, no linger)', toastCleared);
  // M2 denial fix: a successful act clears the denial toast at
  // once instead of letting it sit for its full timer.
  const toastAfterGoodAct = await page.evaluate(() => {
    window.__harbor.startLevel(1); // fresh run, turn 0 (keeps the turn===1 checks below true)
    window.__harbor.act('rotate', 2, 2); // denied — toast shows
    const shown = !document.getElementById('hud-toast').classList.contains('hidden');
    window.__harbor.act('rotate', 4, 2); // successful act, turn 1
    return { shown, hidden: document.getElementById('hud-toast').classList.contains('hidden') };
  });
  check('successful act clears the denial toast at once (no linger)', toastAfterGoodAct.shown && toastAfterGoodAct.hidden, JSON.stringify(toastAfterGoodAct));
  check('cursor readout names the cell state (no oracle)', await page.evaluate(() =>
    /Cursor [A-K]\d+ · (Breakwater rock|Open sea|Lighthouse|Mirror|Lens|Empty lens mount|Shutter gate|Pier)/.test(document.getElementById('hud-cursor').textContent)),
    await page.evaluate(() => document.getElementById('hud-cursor').textContent));
  const deniedLamp = await page.evaluate(() => {
    window.__harbor.act('lamp', 2, 2); // open sea — not the lamp
    return { turn: window.__harbor.info().turn, toast: document.getElementById('hud-toast').textContent, lastDenied: window.__harbor.feel().lastDenied };
  });
  check('lighting a non-lamp cell is denied with a named reason',
    deniedLamp.turn === 1 && deniedLamp.lastDenied === 'nolamp' && /not the lamp/i.test(deniedLamp.toast), JSON.stringify(deniedLamp));
  const deniedLens = await page.evaluate(() => {
    // Raw 'take' (not the contextual LENS tool, which would PLACE
    // on an empty mount): taking finds no lens there.
    window.__harbor.act('take', 8, 2);
    return { turn: window.__harbor.info().turn, toast: document.getElementById('hud-toast').textContent, lastDenied: window.__harbor.feel().lastDenied };
  });
  check('taking from an empty mount is denied with a named reason',
    deniedLens.turn === 1 && deniedLens.lastDenied === 'nolens' && /No placed lens/i.test(deniedLens.toast), JSON.stringify(deniedLens));

  // Locked chips name their locks. DOM clicks (not pointer clicks):
  // the toast text is what is under test, and the pointer-click
  // stability wait is flaky under swiftshader load; pointer
  // mechanics are already covered by the cell-click test above.
  await page.evaluate(() => document.getElementById('chip-oil').click());
  check('locked oil chip names its lock', await page.evaluate(() =>
    /Oil economy.*M4/i.test(document.getElementById('hud-toast').textContent)),
    await page.evaluate(() => document.getElementById('hud-toast').textContent));
  await page.evaluate(() => document.getElementById('chip-schedule').click());
  check('locked schedule chip names its lock', await page.evaluate(() =>
    /Ship schedule.*M4/i.test(document.getElementById('hud-toast').textContent)),
    await page.evaluate(() => document.getElementById('hud-toast').textContent));

  // --- M1 feel & juice: every event fires its feedback bundle -------
  // Replay level 1's par path through the public acts and sample
  // the fx counters + live particles after each act: rotate, lampOn,
  // wait, guide (4 ticks), berth, and the music lifting as the ship
  // berths. (Clear/fail/restart bundles are asserted at their own
  // sites below.)
  const L1_PATH = [
    { tool: 'rotate', x: 4, y: 2 }, { tool: 'rotate', x: 4, y: 5 },
    { tool: 'lamp', x: 1, y: 2 }, { tool: 'wait' }, { tool: 'wait' }, { tool: 'wait' },
  ];
  const l1base = await page.evaluate(() => window.__harbor.feel().fxCounts);
  await page.evaluate(() => window.__harbor.startLevel(1));
  check('oil gauge starts 12/12 in the header', await page.evaluate(() =>
    document.getElementById('hud-oil-count').textContent === '12/12'));
  const l1snaps = [];
  for (const mv of L1_PATH) {
    // Act + snapshot in ONE evaluate: trauma decays in real time and
    // particles live <1s, so a second round-trip could read them dead.
    l1snaps.push(await page.evaluate((m) => {
      window.__harbor.act(m.tool, m.x, m.y);
      const f = window.__harbor.feel();
      return { counts: f.fxCounts, spark: f.sparkAlive, splash: f.splashAlive, trauma: f.trauma, audio: window.__harbor.audio() };
    }, mv));
  }
  const l1end = await page.evaluate(() => window.__harbor.info());
  const d = (k) => (l1snaps[5].counts[k] || 0) - (l1base[k] || 0);
  check('L1 par path wins at par 6 through the public acts', l1end.run.phase === 'won' && l1end.turn === 6, JSON.stringify(l1end));
  check('action bundles fire (rotate x2 / lampOn / wait x3 counters)',
    d('rotate') === 2 && d('lampOn') === 1 && d('wait') === 3,
    JSON.stringify(l1snaps[5].counts));
  check('guide bundle fires on guided ticks (4)', d('guide') === 4, JSON.stringify(l1snaps[5].counts));
  check('berth bundle fires once when the Kestrel berths', d('berth') === 1, JSON.stringify(l1snaps[5].counts));
  check('particles spawn live (sparks on guide/berth)',
    l1snaps.some((s) => s.spark >= 1),
    JSON.stringify(l1snaps.map((s) => s.spark)));
  check('shake lands (trauma > 0 after acts)', l1snaps.some((s) => s.trauma > 0.02), JSON.stringify(l1snaps.map((s) => s.trauma)));
  check('music lifts with ships berthed (voices 1 -> 3)',
    l1snaps[5].audio.voices === 3 && l1snaps[5].audio.frac === 1,
    JSON.stringify(l1snaps.map((s) => s.audio)));
  check('lamp state reads LIT while burning', await page.evaluate(() => {
    const i = window.__harbor.info();
    return i.lampLit === true && document.getElementById('hud-lamp-state').textContent === 'LIT';
  }));
  // M2 beam-ray fix: with the lamp lit and the mirrors aimed, the
  // ray is a visible thing — raised amber bars on the lit cells.
  check('beam ray is visible: amber bars on lit cells while burning', await page.evaluate(() => {
    const f = window.__harbor.feel();
    return f.beamBarsVisible > 0 && f.beamCellsLit > 0 && f.beamBarsVisible >= f.beamCellsLit;
  }), JSON.stringify(await page.evaluate(() => ({ b: window.__harbor.feel().beamBarsVisible, c: window.__harbor.feel().beamCellsLit }))));

  // Place / take / shutter bundles on level 3 (the only level with
  // a shutter pair in play is L2; L3 has the spare lens).
  const b2 = await page.evaluate(() => window.__harbor.feel().fxCounts);
  await page.evaluate(() => window.__harbor.startLevel(3));
  await page.evaluate(() => {
    window.__harbor.act('place', 5, 4);
    window.__harbor.act('take', 5, 4);
    window.__harbor.act('place', 5, 4);
  });
  const afterTake = await page.evaluate(() => window.__harbor.feel().fxCounts);
  // Null-safe deltas: feel() spreads fxCounts, and a kind that never
  // fired has no key at all — a bare subtraction would be NaN.
  const d2 = (k) => (afterTake[k] || 0) - (b2[k] || 0);
  check('place / take bundles fire', d2('place') === 2 && d2('take') === 1, JSON.stringify(afterTake));
  // HUD overflow + capped guidance at 1280x720 (M1 eye-inspection
  // finds): the three-ship readout is the longest; guidance must
  // never print past its quota (Cormorant 3/2), and the readout
  // must wrap inside the viewport instead of running to the edge.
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
  const b3 = await page.evaluate(() => window.__harbor.feel().fxCounts);
  await page.evaluate(() => window.__harbor.startLevel(2));
  await page.evaluate(() => {
    window.__harbor.act('shutter', 5, 2); // open the Kestrel channel
    window.__harbor.act('shutter', 5, 2); // shut it again
  });
  const afterShut = await page.evaluate(() => window.__harbor.feel().fxCounts);
  const d3 = (k) => (afterShut[k] || 0) - (b3[k] || 0);
  check('shutterOpen / shutterShut bundles fire', d3('shutterOpen') === 1 && d3('shutterShut') === 1, JSON.stringify(afterShut));
  check('lampOff bundle fires on dimming', await page.evaluate(() => {
    const b = window.__harbor.feel().fxCounts;
    window.__harbor.startLevel(1);
    window.__harbor.act('lamp', 1, 2); // lampOn
    window.__harbor.act('lamp', 1, 2); // lampOff
    const a = window.__harbor.feel().fxCounts;
    return (a.lampOn - b.lampOn) === 1 && (a.lampOff - b.lampOff) === 1;
  }));

  // Wreck: waste turns on level 1 — the Kestrel sails past her
  // berth unguided and runs aground on turn 6.
  const wb = await page.evaluate(() => window.__harbor.feel().fxCounts);
  await page.evaluate(() => { window.__harbor.startLevel(1); for (let i = 0; i < 6; i++) window.__harbor.act('wait'); });
  const wrecked = await page.evaluate(() => ({
    info: window.__harbor.info(), feel: window.__harbor.feel(),
    toast: document.getElementById('hud-toast').textContent,
    title: document.getElementById('gameover-title').textContent,
  }));
  check('wrecked fail fires the wrecked bundle (and the fail bundle)',
    wrecked.info.run.phase === 'lost' && wrecked.info.failReason === 'wrecked'
    && wrecked.feel.fxCounts.wrecked - wb.wrecked === 1 && wrecked.feel.fxCounts.fail - wb.fail === 1
    && /ran aground/i.test(wrecked.toast) && /A Ship Was Wrecked/.test(wrecked.title), JSON.stringify(wrecked));
  await shot(page, 'gameover-1280x720.png');

  // Late: light the lamp on level 3 and wait — the Cormorant
  // misses her turn-3 guidance deadline.
  const lb = await page.evaluate(() => window.__harbor.feel().fxCounts);
  await page.evaluate(() => { window.__harbor.startLevel(3); window.__harbor.act('lamp', 1, 4); window.__harbor.act('wait'); window.__harbor.act('wait'); });
  const late = await page.evaluate(() => ({
    info: window.__harbor.info(), feel: window.__harbor.feel(),
    toast: document.getElementById('hud-toast').textContent,
    title: document.getElementById('gameover-title').textContent,
  }));
  check('missed deadline fires the late bundle (and no double fail)',
    late.info.run.phase === 'lost' && late.info.failReason === 'late'
    && late.feel.fxCounts.late - lb.late === 1 && late.feel.fxCounts.fail - lb.fail === 0
    && /missed her guidance deadline/i.test(late.toast) && /A Ship Missed Her Window/.test(late.title), JSON.stringify(late));

  // Autopilot clears level 1 at exactly par; save + unlock land.
  const clearBase = await page.evaluate(() => window.__harbor.feel().fxCounts.clear);
  await page.evaluate(() => { window.__harbor.autopilot(1); });
  await page.waitForFunction(() => window.__harbor.state.phase === 'complete', null, { timeout: 240000 });
  const done = await page.evaluate(() => ({
    info: window.__harbor.info(),
    title: document.getElementById('complete-title').textContent,
    score: document.getElementById('complete-score').textContent,
    parts: document.getElementById('complete-parts').textContent,
    detail: document.getElementById('complete-detail').textContent,
    rank: document.getElementById('complete-rank').textContent,
    best: window.__harbor.save.best[1],
    unlocked: window.__harbor.save.unlocked,
    stored: JSON.parse(localStorage.getItem('harborlight-save-v1') || '{}'),
  }));
  check('autopilot clears level 1 at exactly par 6', done.info.run.phase === 'won' && done.info.turn === 6, JSON.stringify(done.info));
  check('complete screen shows score 1650 + parts + RANK S',
    /Score 1650/.test(done.score) && /Clear 1000/.test(done.parts) && /RANK S/.test(done.rank) && /First Light — Harbor Lit/.test(done.title),
    JSON.stringify(done));
  check('best score saved + level 2 unlocked',
    done.best && done.best.score === 1650 && done.unlocked === 2 && done.stored.best && done.stored.best[1].score === 1650,
    JSON.stringify({ best: done.best, unlocked: done.unlocked }));
  check('clear bundle fires on the win (large tier)', await page.evaluate((b) => window.__harbor.feel().fxCounts.clear - b === 1, clearBase));
  await shot(page, 'complete-1280x720.png');

  // Restart (R) + pause/resume. DOM click (not a pointer click): the
  // complete panel's entrance animation never settles under the
  // SwiftShader software renderer, so Playwright's stability wait on a
  // pointer click times out even though the button is visible/enabled
  // and its handler is trivial — same SwiftShader flakiness the chip
  // clicks above already work around. Pointer mechanics are covered by
  // the real cell-click test above.
  await page.evaluate(() => document.getElementById('btn-replay').click());
  await page.waitForFunction(() => window.__harbor.state.phase === 'playing', null, { timeout: 5000 });
  await page.evaluate(() => window.__harbor.act('wait'));
  const restartBase = await page.evaluate(() => window.__harbor.feel().fxCounts.restart);
  await page.keyboard.press('r');
  check('R restarts the level (turn 0)', await page.evaluate(() => window.__harbor.info().turn === 0));
  check('restart bundle fires on R', await page.evaluate((b) => window.__harbor.feel().fxCounts.restart - b === 1, restartBase));
  await page.keyboard.press('p');
  await page.waitForFunction(() => window.__harbor.state.phase === 'pause', null, { timeout: 5000 });
  let pauseFocused = true;
  try {
    // 10s, not 3s: waitForFunction polls on rAF, and under
    // swiftshader a frame can take >3s, so a 3s timeout can expire
    // before a single poll (the focus itself is synchronous in
    // showScreen — this check flaked once in the concurrent run).
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'btn-resume', null, { timeout: 10000 });
  } catch { pauseFocused = false; }
  check('pause focuses Resume', pauseFocused);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__harbor.state.phase === 'playing', null, { timeout: 5000 });
  check('Enter resumes from pause', true);

  // Deep links. One fresh page per navigation, all in the same
  // context (localStorage, hence the save, survives): after ~30
  // minutes of swiftshader rendering, a page running the game's
  // rAF + bloom loop starves the next page's module execution —
  // and domcontentloaded waits for module scripts — so a second
  // goto on the same busy page can time out at 180s. Closing the
  // old page first (teardown outside any timeout) and navigating
  // with waitUntil 'commit' (boot is then waited on explicitly via
  // __harbor) keeps each navigation off a cold renderer.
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
  await page.close();
  const page2 = await freshPage();
  await page2.goto(`http://127.0.0.1:${port}/?light=2`, { waitUntil: 'commit', timeout: 180000 });
  await page2.waitForFunction(() => window.__harbor, null, { timeout: 180000 });
  await page2.waitForFunction(() => window.__harbor.state.phase === 'playing' && window.__harbor.state.levelId === 2, null, { timeout: 60000 });
  check('?light=2 jumps straight into level 2', true);
  await page2.close();
  const page3 = await freshPage();
  await page3.goto(`http://127.0.0.1:${port}/?unlock=1`, { waitUntil: 'commit', timeout: 180000 });
  await page3.waitForFunction(() => window.__harbor, null, { timeout: 180000 });
  // DOM click, not a pointer click: same SwiftShader stability flakiness
  // as #btn-replay above (panel entrance animation never settles).
  await page3.evaluate(() => document.getElementById('btn-levels').click());
  // 30s, not 5s: waitForFunction polls on rAF, and under swiftshader a
  // frame can take >3s, so a 5s timeout can expire before a single poll
  // (flaked 2026-12-08 in the v0.2.1 run after ?light=2 passed — the
  // levels panel itself opens fine; same class of flake as the pause
  // focus wait above, which already uses 10s).
  await page3.waitForFunction(() => !document.getElementById('levels').classList.contains('hidden'), null, { timeout: 30000 });
  check('?unlock=1 unlocks all level cards', await page3.evaluate(() => {
    const cards = [...document.querySelectorAll('#level-grid .level-card')];
    return cards.length === 12 && cards.every((c) => !c.disabled);
  }));
  await page3.evaluate(() => document.getElementById('btn-levels-back').click());

  // Accessibility toggles apply + persist across reload.
  await page3.evaluate(() => {
    window.__harbor.setShake(0.25);
    window.__harbor.setFlash(false);
    window.__harbor.setMusic(false);
    window.__harbor.setTextSize('large');
    window.__harbor.setContrast(true);
  });
  check('a11y toggles apply (shake/flash/music/text/contrast)', await page3.evaluate(() => {
    const f = window.__harbor.feel();
    return Math.abs(f.shakeSetting - 0.25) < 0.01 && f.flashEnabled === false
      && window.__harbor.audio().musicOn === false
      && document.body.classList.contains('text-large') && document.body.classList.contains('high-contrast');
  }));
  await page3.reload({ waitUntil: 'commit', timeout: 180000 });
  await page3.waitForFunction(() => window.__harbor, null, { timeout: 180000 });
  check('a11y toggles persist across reload (save v1)', await page3.evaluate(() => {
    const s = window.__harbor.save.settings;
    return s.shake === 25 && s.flash === false && s.music === false && s.textSize === 'large' && s.contrast === true;
  }), await page3.evaluate(() => JSON.stringify(window.__harbor.save.settings)));
  await page3.evaluate(() => {
    window.__harbor.setShake(1); window.__harbor.setFlash(true); window.__harbor.setMusic(true);
    window.__harbor.setTextSize('normal'); window.__harbor.setContrast(false);
  });

  // Portrait: HUD fits, no horizontal overflow.
  await page3.setViewportSize({ width: 1080, height: 2340 });
  await page3.evaluate(() => window.__harbor.startLevel(3));
  await page3.waitForTimeout(1200);
  check('portrait layout fits (no horizontal overflow, HUD visible)', await page3.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth + 1
    && !document.getElementById('hud').classList.contains('hidden')
    && window.__harbor.info().layout.portrait === true));
  check('level 3 shows 5 guidance pips (quotas 2+2+1)', await page3.evaluate(() =>
    document.querySelectorAll('#hud-ships-pips .guide-pip').length === 5));
  await shot(page3, 'portrait-1080x2340.png');

  check('zero console errors and zero page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(`\nrender-check: ${passed} passed, ${failed} failed (screenshots in ${SHOTS_DIR})`);
process.exit(failed ? 1 : 0);
