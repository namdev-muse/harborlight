// Harborlight v0.2.1 — Three.js presentation layer.
// Pure sim lives in physics.js (no DOM, no Three.js). This file owns
// rendering, input, audio, game feel and the screen stack.
//
// Every input is a discrete tap (click a cell / keyboard cursor +
// confirm), never a hold, so tap-only playtest tooling can genuinely
// play it (Tide/Cycle lessons). The beam path, lit ships, oil gauge
// and ship schedule show where things ARE (state), never where to
// act: NO suggested mirror, no beam preview of uncommitted moves,
// no next-step oracle of any kind — feedback shows where things are
// (the beam running, ships lit, oil falling), never where they
// should go (Orbit lesson).
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  VERSION, SAVE_KEY, LEVELS, levelById,
  createRun, startRun, act as simAct, solve, rankFor, legalActions,
  computeBeam, computeBeamPaths, idx,
  defaultSave, parseSave, serializeSave, recordBest, isLevelUnlocked,
  FEEDBACK, clamp, mulberry32,
} from './physics.js';

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ save
let save;
try {
  save = parseSave(localStorage.getItem(SAVE_KEY) || '');
} catch {
  save = defaultSave();
}
function persistSave() {
  try { localStorage.setItem(SAVE_KEY, serializeSave(save)); } catch { /* private mode */ }
}
const settings = save.settings;

const params = new URLSearchParams(location.search);
const urlLevel = Number(params.get('light') || 0);
const urlUnlock = params.get('unlock') === '1';
if (urlUnlock) {
  save.unlocked = LEVELS.length;
  persistSave();
}

// ------------------------------------------------------------------ state
const state = {
  phase: 'menu', // 'menu' | 'playing' | 'pause' | 'complete' | 'gameover'
  screenStack: ['menu'],
  levelId: 1,
  run: null, // active sim run (real or demo)
  demo: true,
  demoLevel: 1,
  demoNextAt: 0, // real-time scheduling (frame dt is clamped, so
  // game-time timers crawl under swiftshader — Tide lesson)
  demoPath: [],
  demoIndex: 0,
  runTime: 0,
  hitStopUntil: 0,
  trauma: 0,
  flashT: 0,
  lastDenied: null,
  tool: 'lens',
  autopilot: false,
  autoNextAt: 0, // real-time scheduling (see demoNextAt)
  autoIndex: 0,
  autoPath: [],
  cursor: { x: 0, y: 0 },
  toastUntil: 0,
  shipsBerthed: 0, // ships berthed so far (music lifts with it)
  beamPulse: 0, // beam shimmer phase
  seaPhase: 0, // water shimmer phase
};
const fxCounts = {
  rotate: 0, place: 0, take: 0, shutter: 0, lamp: 0, wait: 0,
  guide: 0, denied: 0, wrecked: 0, oilout: 0, late: 0, berth: 0,
  clear: 0, fail: 0, restart: 0,
  shutterOpen: 0, shutterShut: 0, lampOn: 0, lampOff: 0,
};
let denialMarker = null; // amber X flashed at a denied cell
let denialMarkerT = 0;
let cursorBeam = null; // vertical beam so the cursor reads above the breakwater
let prevScore = 0;
const DENIED_TEXT = {
  offboard: 'Off the harbor — that way is open sea.',
  badcell: 'Not a cell.',
  badtool: 'Unknown tool.',
  none: 'This level is decided.',
  nomirror: 'No mirror or lens there to turn.',
  nolens: 'No placed lens there to take — mirrors are fixed to the rockwork.',
  occupied: 'That mount already holds a lens.',
  nomount: 'No mount there — a lens only fits on an empty brass mount.',
  empty: 'No spare lens to place — the rack is empty.',
  noshutter: 'No shutter gate there.',
  nolamp: 'That is not the lamp — light her at the lighthouse.',
  dry: 'The lamp is dry — no oil left to light her with.',
};
const DENIED_TOOL_TEXT = {
  lens: {
    occupied: 'That mount already holds a lens.',
    nomount: 'No mount there — a lens only fits on an empty brass mount.',
    empty: 'No spare lens to place — the rack is empty.',
  },
};
function deniedText(tool, reason) {
  return (DENIED_TOOL_TEXT[tool] && DENIED_TOOL_TEXT[tool][reason])
    || DENIED_TEXT[reason]
    || 'That action is blocked.';
}

// ------------------------------------------------------------------ audio
let audioCtx = null;
let masterGain = null;
let musicOn = settings.music !== false;
let musicTimer = null;
let musicBeat = 0;
let musicPlaying = false;
function ensureAudio() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return true;
  }
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = settings.muted ? 0 : (settings.volume ?? 0.8);
    masterGain.connect(audioCtx.destination);
    return true;
  } catch {
    return false;
  }
}
function tone(freq, dur, type = 'sine', vol = 0.2, slideTo = null, delay = 0) {
  if (!audioCtx || settings.sfx === false) return;
  const t0 = audioCtx.currentTime + delay;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(vol, t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g); g.connect(masterGain);
  osc.start(t0); osc.stop(t0 + dur + 0.05);
}
function noiseBurst(dur, vol, freq, delay = 0) {
  if (!audioCtx || settings.sfx === false) return;
  const t0 = audioCtx.currentTime + delay;
  const len = Math.max(1, Math.floor(audioCtx.sampleRate * dur));
  const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = audioCtx.createBufferSource();
  src.buffer = buf;
  const filter = audioCtx.createBiquadFilter();
  filter.type = 'bandpass'; filter.frequency.value = freq; filter.Q.value = 0.9;
  const g = audioCtx.createGain();
  g.gain.setValueAtTime(vol, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  src.connect(filter); filter.connect(g); g.connect(masterGain);
  src.start(t0);
}
const SFX = {
  rotate() { tone(220, 0.1, 'triangle', 0.14, 180); noiseBurst(0.08, 0.1, 500); tone(330, 0.08, 'square', 0.05, 290, 0.05); },
  place() { tone(180, 0.12, 'triangle', 0.16, 140); noiseBurst(0.1, 0.14, 400); tone(440, 0.1, 'sine', 0.08, null, 0.06); },
  take() { tone(330, 0.1, 'triangle', 0.14, 260); noiseBurst(0.08, 0.1, 600); },
  shutter() { noiseBurst(0.3, 0.16, 300); tone(90, 0.3, 'sawtooth', 0.1, 60); noiseBurst(0.2, 0.1, 900, 0.1); },
  lampOn() { tone(523, 0.3, 'sine', 0.16, 784); tone(784, 0.4, 'sine', 0.12, null, 0.1); noiseBurst(0.2, 0.08, 2400, 0.05); },
  lampOff() { tone(392, 0.2, 'sine', 0.1, 262); },
  wait() { noiseBurst(0.18, 0.07, 1200); tone(262, 0.14, 'sine', 0.05, 220); },
  guide() { tone(659, 0.16, 'sine', 0.12); tone(880, 0.14, 'sine', 0.08, null, 0.06); },
  berth() { tone(659, 0.18, 'sine', 0.12); tone(880, 0.24, 'sine', 0.10, null, 0.09); tone(1318, 0.2, 'sine', 0.05, null, 0.16); },
  denied() { tone(120, 0.14, 'square', 0.16, 85); noiseBurst(0.1, 0.12, 350); },
  'denied-nomirror'() { noiseBurst(0.14, 0.12, 400); tone(98, 0.14, 'square', 0.1, 75); },
  'denied-nolens'() { tone(180, 0.16, 'square', 0.14, 120); noiseBurst(0.12, 0.1, 500); },
  'denied-occupied'() { noiseBurst(0.14, 0.12, 300); tone(110, 0.14, 'square', 0.1, 85); },
  'denied-nomount'() { noiseBurst(0.14, 0.12, 500); tone(130, 0.14, 'square', 0.1, 95); },
  'denied-empty'() { tone(147, 0.16, 'square', 0.12, 110); },
  'denied-noshutter'() { noiseBurst(0.2, 0.08, 1400); },
  'denied-nolamp'() { tone(220, 0.14, 'triangle', 0.1, 185); noiseBurst(0.1, 0.08, 500, 0.05); },
  'denied-dry'() { tone(196, 0.16, 'sawtooth', 0.12, 90); noiseBurst(0.2, 0.1, 450); },
  wrecked() { noiseBurst(0.5, 0.2, 800); tone(98, 0.5, 'sawtooth', 0.12, 55); noiseBurst(0.4, 0.14, 300, 0.15); },
  oilout() { tone(160, 0.4, 'sawtooth', 0.14, 70); noiseBurst(0.3, 0.12, 400); },
  late() { tone(220, 0.5, 'triangle', 0.14, 110); tone(165, 0.6, 'triangle', 0.12, 82, 0.12); },
  clear() { [523, 659, 784, 1046, 1318].forEach((f, i) => tone(f, 0.45, 'sine', 0.16, null, i * 0.09)); tone(392, 0.8, 'triangle', 0.12, null, 0.05); },
  fail() { tone(220, 0.6, 'sawtooth', 0.14, 60); noiseBurst(0.5, 0.1, 400); },
  restart() { noiseBurst(0.2, 0.1, 1400); tone(330, 0.14, 'sine', 0.08, 440); },
  lowturns() { tone(440, 0.08, 'sine', 0.1); tone(440, 0.08, 'sine', 0.08, null, 0.12); },
  ui() { tone(520, 0.07, 'sine', 0.08); },
};
function playSfx(name) {
  if (!ensureAudio()) return;
  try { (SFX[name] || SFX.ui)(); } catch { /* audio is best-effort */ }
}
// Generative dusk music: slow plucks + pads; density and
// brightness lift as ships berth (world-visible progression has an
// audible twin).
const MUSIC_SCALE = [196, 220, 261.6, 293.7, 329.6, 392, 440];
function shipsFrac() {
  if (!state.run || state.demo) return 0;
  const total = state.run.board.ships.length;
  return total ? state.shipsBerthed / total : 0;
}
function musicTick() {
  if (!audioCtx || !musicOn) return;
  const frac = shipsFrac();
  const voices = 1 + Math.min(2, Math.floor(frac * 3));
  const beat = musicBeat++;
  const root = MUSIC_SCALE[(beat >> 2) % 4];
  tone(root / 2, 1.6, 'triangle', 0.05);
  if (voices >= 2 && beat % 2 === 0) tone(root * 1.5, 0.8, 'sine', 0.045);
  if (voices >= 3) tone(MUSIC_SCALE[(beat * 3 + 2) % MUSIC_SCALE.length] * 2, 0.35, 'sine', 0.05);
  if (frac >= 0.99 && beat % 2 === 1) {
    tone(MUSIC_SCALE[(beat + 4) % MUSIC_SCALE.length] * 3, 0.25, 'sine', 0.04);
  }
  // The lamp keeps time: a soft bell on the beat while it burns.
  if (state.run && !state.demo && state.run.lampLit && beat % 4 === 0) {
    tone(880, 0.12, 'sine', 0.04);
  }
}
function startMusic() {
  if (!ensureAudio() || !musicOn) return;
  if (musicPlaying) return;
  musicPlaying = true;
  musicTimer = setInterval(musicTick, 420);
}
function stopMusic() {
  musicPlaying = false;
  if (musicTimer) { clearInterval(musicTimer); musicTimer = null; }
}
function audioInfo() {
  return {
    frac: shipsFrac(), voices: 1 + Math.min(2, Math.floor(shipsFrac() * 3)),
    playing: musicPlaying, musicOn,
  };
}

// ------------------------------------------------------------------ three
let renderer = null;
let composer = null; // selective bloom chain (lamp + lanterns only)
let scene = null;
let camera = null;
let boardGroup = null;
let cellViews = []; // per-cell { group, kind, water, optic, plate, gate, berthLamp, beamQuad }
let beamBars = []; // pooled amber ray bars, one per beam step (M2 beam-ray fix)
let beamBarGeo = null;
let beamBarMat = null;
let currentBoard = null; // board the camera is framed on (resize re-frames it)
let shipViews = []; // per-ship { group, hull, lantern, sail }
let cursorRing = null;
let hoverRing = null;
let lampView = null; // { group, lens, lampLight, head } the lighthouse
let farBeacon = null; // { group, beam } the distant lighthouse, rotating
let sparkPool = null; // pooled amber sparks
let splashPool = null; // pooled indigo-white splashes
let camBase = new THREE.Vector3(0, 10, 12);
let camTarget = new THREE.Vector3(0, 0, 0);
let fpsSamples = [];
let webglOk = false;
let hoverCell = null;
const CELL = 1.6;

function canvasTexture(size, draw) {
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  const g = c.getContext('2d');
  draw(g, size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
function plankTexture(base, fleck, seed) {
  return canvasTexture(256, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let p = 0; p < 4; p++) {
      const y0 = p * 64;
      g.fillStyle = `rgba(0,0,0,${0.08 + rng() * 0.1})`;
      g.fillRect(0, y0, s, 3);
      for (let i = 0; i < 40; i++) {
        g.fillStyle = `rgba(${fleck},${0.05 + rng() * 0.12})`;
        const x = rng() * s, y = y0 + 4 + rng() * 56, w = 12 + rng() * 40;
        g.fillRect(x, y, w, 1.5);
      }
    }
    for (let i = 0; i < 12; i++) {
      g.fillStyle = 'rgba(0,0,0,0.18)';
      g.beginPath(); g.arc(rng() * s, rng() * s, 2 + rng() * 3, 0, Math.PI * 2); g.fill();
    }
  });
}
function slateTexture(base, fleck, seed) {
  return canvasTexture(256, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 900; i++) {
      g.fillStyle = `rgba(${fleck},${0.06 + rng() * 0.14})`;
      const x = rng() * s, y = rng() * s, r = 1 + rng() * 3;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    g.strokeStyle = 'rgba(0,0,0,0.25)'; g.lineWidth = 3;
    for (let r = 0; r < 4; r++) {
      g.beginPath(); g.moveTo(0, r * 64); g.lineTo(s, r * 64); g.stroke();
      const off = (r % 2) * 42;
      for (let c = 0; c < 4; c++) {
        g.beginPath(); g.moveTo(off + c * 64, r * 64); g.lineTo(off + c * 64, (r + 1) * 64); g.stroke();
      }
    }
  });
}
function seaTexture(seed) {
  return canvasTexture(128, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = '#1d2f52'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 60; i++) {
      g.strokeStyle = `rgba(96,138,196,${0.15 + rng() * 0.3})`;
      g.lineWidth = 1 + rng() * 2;
      g.beginPath();
      const x = rng() * s, y = rng() * s;
      g.moveTo(x, y);
      g.bezierCurveTo(x + 20, y - 6, x + 40, y + 6, x + 60, y);
      g.stroke();
    }
  });
}
function cellToWorld(board, x, y) {
  return {
    x: (x - (board.cols - 1) / 2) * CELL,
    z: (y - (board.rows - 1) / 2) * CELL,
  };
}
function worldToCell(board, wx, wz) {
  const x = Math.round(wx / CELL + (board.cols - 1) / 2);
  const y = Math.round(wz / CELL + (board.rows - 1) / 2);
  return { x, y };
}

function initThree() {
  const container = $('game-container');
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  container.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x1a2340, 30, 70);
  camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 200);

  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  } catch { /* IBL is a nicety, not a gate */ }

  // Dusk sky dome: deep indigo above, amber ember at the horizon.
  const skyCanvas = document.createElement('canvas');
  skyCanvas.width = 4; skyCanvas.height = 256;
  const sctx = skyCanvas.getContext('2d');
  const skyGrad = sctx.createLinearGradient(0, 0, 0, 256);
  skyGrad.addColorStop(0, '#0e1430');
  skyGrad.addColorStop(0.45, '#2a3560');
  skyGrad.addColorStop(0.62, '#6a4a68');
  skyGrad.addColorStop(0.75, '#c87848');
  skyGrad.addColorStop(1, '#3a2a30');
  sctx.fillStyle = skyGrad; sctx.fillRect(0, 0, 4, 256);
  const skyTex = new THREE.CanvasTexture(skyCanvas);
  const skyDome = new THREE.Mesh(
    new THREE.SphereGeometry(70, 24, 16),
    new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide, fog: false }),
  );
  scene.add(skyDome);

  // Dusk sun disc low on the horizon (blooms).
  const sunDisc = new THREE.Mesh(
    new THREE.CircleGeometry(4.5, 32),
    new THREE.MeshBasicMaterial({ color: 0xffc890, fog: false }),
  );
  sunDisc.position.set(-26, 6, -48);
  sunDisc.lookAt(0, 8, 0);
  scene.add(sunDisc);

  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(
    new THREE.Vector2(window.innerWidth, window.innerHeight), 0.55, 0.4, 0.85,
  );
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  const hemi = new THREE.HemisphereLight(0x8a9ac8, 0x1a2030, 0.55);
  scene.add(hemi);
  const dusk = new THREE.DirectionalLight(0xffb070, 1.4);
  dusk.position.set(-14, 12, 8);
  dusk.castShadow = true;
  dusk.shadow.mapSize.set(2048, 2048);
  dusk.shadow.camera.left = -16; dusk.shadow.camera.right = 16;
  dusk.shadow.camera.top = 16; dusk.shadow.camera.bottom = -16;
  dusk.shadow.camera.far = 60;
  dusk.shadow.bias = -0.0005;
  scene.add(dusk);
  const cool = new THREE.DirectionalLight(0x5a78a8, 0.35);
  cool.position.set(12, 10, -10);
  scene.add(cool);

  // Backdrop: dusk harbor — open sea, slate headland, breakwater,
  // a distant lighthouse sweeping its beam, drifting fog.
  const backdrop = new THREE.Group();
  const rng = mulberry32(42);
  const seaTex = seaTexture(7);
  seaTex.repeat.set(6, 2);
  const sea = new THREE.Mesh(
    new THREE.PlaneGeometry(120, 90),
    new THREE.MeshStandardMaterial({ map: seaTex, color: 0x6a8ac0, roughness: 0.25, metalness: 0.1 }),
  );
  sea.rotation.x = -Math.PI / 2;
  sea.position.set(0, -0.45, -6);
  sea.receiveShadow = true;
  backdrop.add(sea);
  const headMat = new THREE.MeshStandardMaterial({ color: 0x2a3248, roughness: 1 });
  for (let i = 0; i < 9; i++) {
    const h = 4 + rng() * 7;
    const hill = new THREE.Mesh(new THREE.ConeGeometry(5 + rng() * 6, h, 5), headMat);
    const ang = (i / 9) * Math.PI * 2 + rng() * 0.4;
    const dist = 26 + rng() * 14;
    hill.position.set(Math.cos(ang) * dist, h / 2 - 0.5, Math.sin(ang) * dist - 6);
    backdrop.add(hill);
  }
  const farHeadMat = new THREE.MeshStandardMaterial({ color: 0x3a4468, roughness: 1 });
  for (let i = 0; i < 7; i++) {
    const h = 9 + rng() * 9;
    const hill = new THREE.Mesh(new THREE.ConeGeometry(9 + rng() * 8, h, 5), farHeadMat);
    const ang = (i / 7) * Math.PI * 2 + rng() * 0.5 + 0.3;
    const dist = 42 + rng() * 12;
    hill.position.set(Math.cos(ang) * dist, h / 2 - 0.5, Math.sin(ang) * dist - 8);
    backdrop.add(hill);
  }
  // Breakwater: a dark slate arm across the harbor mouth.
  const breakMat = new THREE.MeshStandardMaterial({ color: 0x232a3c, roughness: 1 });
  for (let i = 0; i < 12; i++) {
    const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(0.9 + rng() * 0.7, 0), breakMat);
    rock.position.set(-18 + i * 3.2 + (rng() - 0.5), -0.1 + rng() * 0.3, -18 + (rng() - 0.5) * 1.2);
    rock.rotation.set(rng() * 3, rng() * 3, rng() * 3);
    rock.castShadow = true;
    backdrop.add(rock);
  }
  // The far lighthouse: a slim tower on the headland, its beam
  // sweeping slowly — the harbor's older sister, alive behind the
  // menu and the game alike.
  const farTower = new THREE.Group();
  const farStone = new THREE.MeshStandardMaterial({ color: 0x8a8498, roughness: 0.9 });
  const farBody = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 1.1, 6, 10), farStone);
  farBody.position.y = 3;
  farBody.castShadow = true;
  farTower.add(farBody);
  const farBand = new THREE.Mesh(
    new THREE.CylinderGeometry(0.78, 0.82, 0.7, 10),
    new THREE.MeshStandardMaterial({ color: 0xc87848, roughness: 0.9 }),
  );
  farBand.position.y = 4.2;
  farTower.add(farBand);
  const farLamp = new THREE.Mesh(
    new THREE.SphereGeometry(0.5, 12, 10),
    new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 3 }),
  );
  farLamp.position.y = 6.4;
  farTower.add(farLamp);
  const farBeam = new THREE.Mesh(
    new THREE.ConeGeometry(2.2, 14, 16, 1, true),
    new THREE.MeshBasicMaterial({
      color: 0xffd890, transparent: true, opacity: 0.16,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    }),
  );
  farBeam.rotation.z = Math.PI / 2;
  farBeam.position.set(7, 6.4, 0);
  farTower.add(farBeam);
  farTower.position.set(16, 1.5, -20);
  backdrop.add(farTower);
  farBeacon = { group: farTower, beam: farBeam, lamp: farLamp };
  // Mist: soft sprites drifting over the sea.
  const mistTex = canvasTexture(128, (g, s) => {
    const grad = g.createRadialGradient(64, 64, 4, 64, 64, 62);
    grad.addColorStop(0, 'rgba(200,205,230,0.5)');
    grad.addColorStop(1, 'rgba(200,205,230,0)');
    g.fillStyle = grad; g.fillRect(0, 0, s, s);
  });
  for (let i = 0; i < 10; i++) {
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: mistTex, transparent: true, opacity: 0.35, depthWrite: false }));
    spr.scale.set(10 + rng() * 8, 3 + rng() * 2, 1);
    spr.position.set(-24 + rng() * 48, 0.6 + rng() * 1.2, -14 + rng() * 6);
    backdrop.add(spr);
  }
  scene.add(backdrop);

  // Particle pools (shared textures, hidden until spawned).
  const puffTex = canvasTexture(64, (g, s) => {
    const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
    grad.addColorStop(0, 'rgba(255,255,255,0.9)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad; g.fillRect(0, 0, s, s);
  });
  function makePool(n, color) {
    const pool = [];
    for (let i = 0; i < n; i++) {
      const spr = new THREE.Sprite(new THREE.SpriteMaterial({
        map: puffTex, color, transparent: true, opacity: 0, depthWrite: false,
      }));
      spr.visible = false;
      spr.userData = { life: 0, max: 1, vel: new THREE.Vector3(), grow: 1 };
      scene.add(spr);
      pool.push(spr);
    }
    return pool;
  }
  sparkPool = makePool(80, 0xffc878);
  splashPool = makePool(80, 0x8ab4e0);

  // Cursor ring + hover ring + vertical beam.
  cursorRing = new THREE.Mesh(
    new THREE.RingGeometry(0.72, 0.92, 32),
    new THREE.MeshBasicMaterial({ color: 0xffc878, transparent: true, opacity: 0.95, side: THREE.DoubleSide }),
  );
  cursorRing.rotation.x = -Math.PI / 2;
  cursorRing.position.y = 0.06;
  cursorRing.visible = false;
  scene.add(cursorRing);
  hoverRing = new THREE.Mesh(
    new THREE.RingGeometry(0.72, 0.86, 32),
    new THREE.MeshBasicMaterial({ color: 0x8ab4e0, transparent: true, opacity: 0.7, side: THREE.DoubleSide }),
  );
  hoverRing.rotation.x = -Math.PI / 2;
  hoverRing.position.y = 0.06;
  hoverRing.visible = false;
  scene.add(hoverRing);
  cursorBeam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.06, 1.6, 8, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xffc878, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }),
  );
  cursorBeam.position.y = 0.8;
  cursorBeam.visible = false;
  scene.add(cursorBeam);
  // Denial marker: amber X flashed at a refused cell.
  denialMarker = new THREE.Group();
  const xMat = new THREE.MeshBasicMaterial({ color: 0xe8a33a, transparent: true, opacity: 0.95 });
  for (const rot of [Math.PI / 4, -Math.PI / 4]) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.16, 0.16), xMat);
    bar.rotation.z = rot;
    denialMarker.add(bar);
  }
  denialMarker.position.y = 0.5;
  denialMarker.visible = false;
  scene.add(denialMarker);

  boardGroup = new THREE.Group();
  scene.add(boardGroup);

  // M2 camera fix: a resize after level load used to update the
  // aspect but never re-frame the board, so a resized window could
  // crop the bottom rows off-screen. Re-frame on every resize.
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);
    if (currentBoard) {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => frameCamera(currentBoard), 120);
    }
  });
  webglOk = true;
}

let plankMat = null;
let slateMat = null;
let brassMat = null;
let brassDarkMat = null;
let timberMat = null;
let seaMat = null;
let seaTex = null;
let hullMat = null;
let sailMat = null;
function buildLevelView(board) {
  if (!boardGroup) return;
  while (boardGroup.children.length) {
    const c = boardGroup.children.pop();
    c.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
  }
  cellViews = [];
  shipViews = [];
  lampView = null;
  if (!plankMat) {
    plankMat = new THREE.MeshStandardMaterial({ map: plankTexture('#5a4632', '40,26,14', 11), roughness: 0.85 });
    slateMat = new THREE.MeshStandardMaterial({ map: slateTexture('#3a4258', '16,18,28', 23), roughness: 0.95 });
    brassMat = new THREE.MeshStandardMaterial({ color: 0xc9a24a, metalness: 0.85, roughness: 0.35 });
    brassDarkMat = new THREE.MeshStandardMaterial({ color: 0x8a6a2a, metalness: 0.7, roughness: 0.5 });
    timberMat = new THREE.MeshStandardMaterial({ color: 0x4a3826, roughness: 0.9 });
    hullMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.85 });
    sailMat = new THREE.MeshStandardMaterial({ color: 0xe8dcc0, roughness: 0.95, side: THREE.DoubleSide });
    seaTex = seaTexture(5);
    seaMat = new THREE.MeshStandardMaterial({
      map: seaTex, color: 0x7a9ac8, roughness: 0.2, metalness: 0.1,
      transparent: true, opacity: 0.92,
    });
  }
  const slab = new THREE.Mesh(
    new THREE.BoxGeometry(board.cols * CELL + 0.5, 0.5, board.rows * CELL + 0.5),
    new THREE.MeshStandardMaterial({ color: 0x2c3350, roughness: 1 }),
  );
  slab.position.y = -0.35;
  slab.receiveShadow = true;
  boardGroup.add(slab);

  const plateGeo = new THREE.BoxGeometry(1.15, 1.0, 0.08);
  const frameGeo = new THREE.BoxGeometry(1.3, 1.15, 0.06);
  const ringGeo = new THREE.TorusGeometry(0.6, 0.07, 10, 28);
  const postGeo = new THREE.BoxGeometry(0.16, 1.3, 0.16);
  const gateGeo = new THREE.BoxGeometry(1.3, 1.0, 0.12);
  const beamGeo = new THREE.PlaneGeometry(CELL - 0.12, CELL - 0.12);

  for (let y = 0; y < board.rows; y++) {
    for (let x = 0; x < board.cols; x++) {
      const i = y * board.cols + x;
      const t = board.terrain[i];
      const w = cellToWorld(board, x, y);
      const view = { group: new THREE.Group(), kind: t, water: null, optic: null, plate: null, gate: null, berthLamp: null, beamQuad: null, lamp: null };
      view.group.position.set(w.x, 0, w.z);
      boardGroup.add(view.group);
      cellViews[i] = view;
      if (t === 'rock') {
        // The camera sits south of the harbor, so the southernmost
        // rock row is the front wall: a full-height block there hides
        // the bottom sea row's ships behind it (M2 live playtest
        // NO-GO — the Petrel was invisible in her final approach).
        // The front row is a low quay instead: the harbor edge still
        // reads, and bottom-row ships stay visible above it.
        const frontRow = y === board.rows - 1;
        const rockH = frontRow ? 0.45 : 1.2;
        const block = new THREE.Mesh(new THREE.BoxGeometry(CELL, rockH, CELL), slateMat);
        block.position.y = rockH / 2;
        block.castShadow = true; block.receiveShadow = true;
        view.group.add(block);
        const cap = new THREE.Mesh(new THREE.BoxGeometry(CELL + 0.06, 0.14, CELL + 0.06),
          new THREE.MeshStandardMaterial({ color: 0x2a3048, roughness: 1 }));
        cap.position.y = rockH + 0.06;
        cap.castShadow = true;
        view.group.add(cap);
      } else if (t === 'sea' || t === 'mount' || t === 'mirror' || t === 'lens' || t === 'shutter') {
        const water = new THREE.Mesh(new THREE.PlaneGeometry(CELL - 0.12, CELL - 0.12), seaMat.clone());
        water.rotation.x = -Math.PI / 2;
        water.position.y = 0.02;
        view.group.add(water);
        view.water = water;
        // The beam quad: an amber sheet laid over the water, shown
        // only while the beam runs through this cell.
        const beamQuad = new THREE.Mesh(beamGeo, new THREE.MeshBasicMaterial({
          color: 0xffc878, transparent: true, opacity: 0,
          blending: THREE.AdditiveBlending, depthWrite: false,
        }));
        beamQuad.rotation.x = -Math.PI / 2;
        beamQuad.position.y = 0.08;
        beamQuad.visible = false;
        view.group.add(beamQuad);
        view.beamQuad = beamQuad;
      }
      if (t === 'lamp') {
        // The lighthouse: tapered stone tower with brass bands, a
        // gallery and a lamp room whose head turns to the facing.
        const tower = new THREE.Group();
        const stone = new THREE.MeshStandardMaterial({ map: slateTexture('#7a7488', '30,28,40', 31), roughness: 0.9 });
        const body = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.72, 2.6, 12), stone);
        body.position.y = 1.3;
        body.castShadow = true;
        tower.add(body);
        for (const by of [0.7, 1.9]) {
          const band = new THREE.Mesh(new THREE.CylinderGeometry(0.58, 0.62, 0.22, 12), brassDarkMat);
          band.position.y = by;
          tower.add(band);
        }
        const gallery = new THREE.Mesh(new THREE.CylinderGeometry(0.72, 0.6, 0.18, 12), brassMat);
        gallery.position.y = 2.68;
        gallery.castShadow = true;
        tower.add(gallery);
        const head = new THREE.Group();
        head.position.y = 2.95;
        const glass = new THREE.Mesh(
          new THREE.CylinderGeometry(0.42, 0.42, 0.5, 12),
          new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 0.25, transparent: true, opacity: 0.9 }),
        );
        head.add(glass);
        const capCone = new THREE.Mesh(new THREE.ConeGeometry(0.55, 0.4, 12), brassDarkMat);
        capCone.position.y = 0.42;
        head.add(capCone);
        const lampLight = new THREE.PointLight(0xffc878, 0, 12, 1.6);
        lampLight.position.y = 0.1;
        head.add(lampLight);
        const facingRot = { N: Math.PI, E: Math.PI / 2, S: 0, W: -Math.PI / 2 }[board.lamp.facing] || 0;
        head.rotation.y = facingRot;
        tower.add(head);
        view.group.add(tower);
        view.lamp = glass;
        // A short amber cone from the lamp room in the facing
        // direction, so the beam's origin reads even before the
        // first bar (M2 beam-ray fix).
        const coneDir = { N: [0, 0, -1], E: [1, 0, 0], S: [0, 0, 1], W: [-1, 0, 0] }[board.lamp.facing] || [1, 0, 0];
        const coneRot = { N: [ -Math.PI / 2, 0, 0 ], E: [0, 0, -Math.PI / 2], S: [Math.PI / 2, 0, 0], W: [0, 0, Math.PI / 2] }[board.lamp.facing] || [0, 0, -Math.PI / 2];
        const cone = new THREE.Mesh(
          new THREE.ConeGeometry(0.3, CELL * 1.4, 12),
          new THREE.MeshBasicMaterial({
            color: 0xffc46b, transparent: true, opacity: 0.55,
            blending: THREE.AdditiveBlending, depthWrite: false,
          }),
        );
        cone.rotation.set(coneRot[0], coneRot[1], coneRot[2]);
        cone.position.set(coneDir[0] * CELL * 0.9, 0.5, coneDir[2] * CELL * 0.9);
        cone.visible = false;
        tower.add(cone);
        lampView = { group: tower, lens: glass, lampLight, head, cone };
      }
      if (t === 'mirror' || t === 'lens' || t === 'mount') {
        const o = board.optics.find((oo) => oo.x === x && oo.y === y);
        if (t === 'mount') {
          const ring = new THREE.Mesh(ringGeo, brassDarkMat);
          ring.rotation.x = -Math.PI / 2;
          ring.position.y = 0.12;
          view.group.add(ring);
          const plate = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 0.06, 24),
            new THREE.MeshStandardMaterial({ color: 0x2a3048, roughness: 1 }));
          plate.position.y = 0.1;
          view.group.add(plate);
          // A spare lens placed here gets its own plate + glass disc,
          // hidden until a lens is actually mounted.
          const lensVisual = new THREE.Group();
          const lpost = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 0.5, 8), brassDarkMat);
          lpost.position.y = 0.25;
          lensVisual.add(lpost);
          const lframe = new THREE.Mesh(frameGeo, brassMat);
          lframe.position.y = 0.75;
          lframe.castShadow = true;
          lensVisual.add(lframe);
          const lplate = new THREE.Mesh(plateGeo, new THREE.MeshStandardMaterial({
            color: 0xd8c890, metalness: 0.9, roughness: 0.15,
            emissive: 0x443a18, emissiveIntensity: 0.6,
          }));
          lplate.position.y = 0.75;
          lplate.position.z = 0.05;
          lplate.rotation.y = Math.PI / 4;
          lensVisual.add(lplate);
          const ldisc = new THREE.Mesh(
            new THREE.CircleGeometry(0.34, 20),
            new THREE.MeshStandardMaterial({
              color: 0xffe8a0, transparent: true, opacity: 0.55,
              emissive: 0xffc878, emissiveIntensity: 0.8, side: THREE.DoubleSide,
            }),
          );
          ldisc.position.y = 0.75;
          ldisc.position.z = 0.1;
          ldisc.rotation.y = Math.PI / 4;
          lensVisual.add(ldisc);
          lensVisual.visible = false;
          view.group.add(lensVisual);
          view.lensVisual = lensVisual;
          view.lensPlate = lplate;
          view.lensDisc = ldisc;
        } else if (o) {
          // Brass frame post + the optic plate. The plate turns
          // around Y so its slash reads from above: '/' leans one
          // way, '\' the other. A lens gets a glass disc as well —
          // it splits the beam, it does not just bounce it.
          const post = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 0.5, 8), brassDarkMat);
          post.position.y = 0.25;
          view.group.add(post);
          const frame = new THREE.Mesh(frameGeo, brassMat);
          frame.position.y = 0.75;
          frame.castShadow = true;
          view.group.add(frame);
          const plate = new THREE.Mesh(plateGeo, new THREE.MeshStandardMaterial({
            color: o.type === 'lens' ? 0xd8c890 : 0xc8d8e8, metalness: 0.9, roughness: 0.15,
            emissive: o.type === 'lens' ? 0x443a18 : 0x101418, emissiveIntensity: 0.6,
          }));
          plate.position.y = 0.75;
          plate.position.z = 0.05;
          plate.rotation.y = o.orient === '/' ? Math.PI / 4 : -Math.PI / 4;
          view.group.add(plate);
          if (o.type === 'lens') {
            const disc = new THREE.Mesh(
              new THREE.CircleGeometry(0.34, 20),
              new THREE.MeshStandardMaterial({
                color: 0xffe8a0, transparent: true, opacity: 0.55,
                emissive: 0xffc878, emissiveIntensity: 0.8, side: THREE.DoubleSide,
              }),
            );
            disc.position.y = 0.75;
            disc.position.z = 0.1;
            disc.rotation.y = o.orient === '/' ? Math.PI / 4 : -Math.PI / 4;
            view.group.add(disc);
            view.lensDisc = disc;
          }
          view.optic = plate;
          view.opticDef = o;
        }
      }
      if (t === 'shutter') {
        const s = board.shutters.find((sl) => sl.x === x && sl.y === y);
        for (const side of [-0.72, 0.72]) {
          const post = new THREE.Mesh(postGeo, slateMat);
          post.position.set(side, 0.65, 0);
          post.castShadow = true;
          view.group.add(post);
        }
        const gate = new THREE.Mesh(gateGeo, new THREE.MeshStandardMaterial({ color: 0x4a5468, roughness: 0.85 }));
        gate.castShadow = true;
        gate.position.y = s && s.open ? 1.05 : 0.5;
        view.group.add(gate);
        view.gate = gate;
        view.shutterDef = s;
      }
      // Berth dressing: pier planks, bollards and a lantern that
      // lights when its ship berths (progression in the world).
      const shipHere = board.ships.find((s) => s.berth.x === x && s.berth.y === y);
      if (shipHere) {
        const pier = new THREE.Mesh(new THREE.BoxGeometry(CELL, 0.18, CELL), plankMat);
        pier.position.y = -0.02;
        pier.receiveShadow = true;
        view.group.add(pier);
        for (const side of [-0.62, 0.62]) {
          const bollard = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 0.4, 8), brassDarkMat);
          bollard.position.set(side, 0.2, -0.55);
          view.group.add(bollard);
        }
        const berthLamp = new THREE.Mesh(
          new THREE.SphereGeometry(0.13, 10, 8),
          new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 0.25 }),
        );
        berthLamp.position.set(0.62, 0.55, 0.55);
        view.group.add(berthLamp);
        const berthPost = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 0.55, 8), timberMat);
        berthPost.position.set(0.62, 0.27, 0.55);
        view.group.add(berthPost);
        view.berthLamp = berthLamp;
      }
    }
  }
  // Ships: small timber hulls with a mast, a cream sail and a
  // lantern that brightens as the ship is guided.
  for (let i = 0; i < board.ships.length; i++) {
    const s = board.ships[i];
    const ship = new THREE.Group();
    const hull = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.3, 0.5), hullMat);
    hull.position.y = 0.18;
    hull.castShadow = true;
    ship.add(hull);
    const bow = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.5, 4), hullMat);
    bow.rotation.z = -Math.PI / 2;
    bow.rotation.y = Math.PI / 4;
    bow.position.set(0.75, 0.18, 0);
    bow.castShadow = true;
    ship.add(bow);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 1.1, 8), timberMat);
    mast.position.y = 0.85;
    ship.add(mast);
    const sail = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.8), sailMat);
    sail.position.set(-0.1, 0.9, 0);
    sail.castShadow = true;
    ship.add(sail);
    const lantern = new THREE.Mesh(
      new THREE.SphereGeometry(0.12, 10, 8),
      new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 0.4 }),
    );
    lantern.position.set(0, 1.5, 0);
    ship.add(lantern);
    const w = cellToWorld(board, s.x, s.y);
    ship.position.set(w.x, 0, w.z);
    // Ships sail west (dx -1) or east/south by their lane; face
    // along it (bow east by default, flip for westward lanes).
    ship.rotation.y = s.dx < 0 ? Math.PI : (s.dy !== 0 ? (s.dy > 0 ? Math.PI / 2 : -Math.PI / 2) : 0);
    boardGroup.add(ship);
    shipViews[i] = { group: ship, hull, lantern, sail, def: s };
  }
  // Beam-ray pool (M2): raised amber bars, one per beam step, so
  // the ray is a visible thing in the world, not an inference from
  // pips. Shared geometry/material; bars are pooled per level and
  // hidden when their step is not lit.
  for (const b of beamBars) scene.remove(b);
  beamBars = [];
  if (!beamBarGeo) {
    beamBarGeo = new THREE.BoxGeometry(CELL * 0.92, 0.09, 0.26);
    beamBarMat = new THREE.MeshBasicMaterial({
      color: 0xffc46b, transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
  }
  for (let i = 0; i < board.cols * board.rows; i++) {
    const bar = new THREE.Mesh(beamBarGeo, beamBarMat);
    bar.visible = false;
    scene.add(bar);
    beamBars.push(bar);
  }
  currentBoard = board;
  frameCamera(board);
}

// Frame the board in the live viewport (M2 camera fix): the fit
// uses the CURRENT window size, so a resize re-frames instead of
// cropping. Elevation 48° keeps the rows readable (40° foreshortened
// the far rows), and the board fits to ~80% of the width / ~70% of
// the projected height so the HUD (top) and toolbar (bottom) overlays
// never cover a row — the M1 playtest lost the bottom rows to them.
function frameCamera(board) {
  if (!camera) return;
  const boardW = board.cols * CELL;
  // Steeper than the M2 48°: at 48° the bottom sea row foreshortens
  // into the foreground band and its ships read poorly (M2 live
  // playtest NO-GO). 54° lifts the rows apart; the 0.62 factor is
  // cos(54°) with a little slack, so the fit stays tight.
  const projH = board.rows * CELL * 0.62 + 1.5; // foreshortened depth + walls
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(25)); // 50° vertical FOV
  const aspect = window.innerWidth / window.innerHeight;
  const dW = (boardW / 0.80) / (2 * tanHalf * aspect);
  const dH = (projH / 0.70) / (2 * tanHalf);
  const dist = Math.max(dW, dH);
  const elev = THREE.MathUtils.degToRad(54);
  camBase.set(0, dist * Math.sin(elev), dist * Math.cos(elev));
  camTarget.set(0, 0, 0);
  camera.position.copy(camBase);
  camera.lookAt(camTarget);
}

// Sync visuals from the run state (called after every act and once
// per frame for continuous motion).
function syncLevelView(run, dt) {
  if (!run || !boardGroup) return;
  const board = run.board;
  const beam = computeBeam(board, run.optics, run.shutterOpen, run.lampLit);
  // M2 beam ray: one raised amber bar per beam step, oriented along
  // the step's travel direction, plus the water glow underneath.
  const beamPaths = computeBeamPaths(board, run.optics, run.shutterOpen, run.lampLit);
  state.beamPulse += (dt || 0.016) * 2.2;
  const pulse = 0.68 + Math.sin(state.beamPulse) * 0.18;
  for (let i = 0; i < beamBars.length; i++) {
    const bar = beamBars[i];
    const step = beamPaths[i];
    if (!step) { bar.visible = false; continue; }
    const w = cellToWorld(board, step.x, step.y);
    bar.position.set(w.x, 0.45, w.z);
    bar.rotation.y = (step.dir === 'N' || step.dir === 'S') ? Math.PI / 2 : 0;
    bar.material.opacity = 0.55 + Math.sin(state.beamPulse) * 0.15;
    bar.visible = true;
  }
  for (let i = 0; i < cellViews.length; i++) {
    const v = cellViews[i];
    if (!v) continue;
    if (v.beamQuad) {
      const lit = beam.has(i);
      v.beamQuad.visible = lit;
      if (lit) v.beamQuad.material.opacity = pulse;
    }
    if (v.lensVisual) {
      const x = i % board.cols, y = Math.floor(i / board.cols);
      const o = run.optics.find((oo) => oo.x === x && oo.y === y && oo.type === 'lens');
      v.lensVisual.visible = !!o;
      if (o) {
        const target = o.orient === '/' ? Math.PI / 4 : -Math.PI / 4;
        const d = target - v.lensPlate.rotation.y;
        v.lensPlate.rotation.y += d * Math.min(1, (dt || 0.016) * 10);
        v.lensDisc.rotation.y = v.lensPlate.rotation.y;
      }
    }
    if (v.optic && v.opticDef) {
      const o = run.optics.find((oo) => oo.x === v.opticDef.x && oo.y === v.opticDef.y);
      if (o) {
        const target = o.orient === '/' ? Math.PI / 4 : -Math.PI / 4;
        const d = target - v.optic.rotation.y;
        v.optic.rotation.y += d * Math.min(1, (dt || 0.016) * 10);
        if (v.lensDisc) v.lensDisc.rotation.y = v.optic.rotation.y;
      } else {
        // The optic was taken: hide the plate (a lens was carried off).
        v.optic.visible = false;
        if (v.lensDisc) v.lensDisc.visible = false;
      }
      if (o && !v.optic.visible) {
        v.optic.visible = true;
        if (v.lensDisc) v.lensDisc.visible = true;
      }
    }
    if (v.gate && v.shutterDef) {
      const si = board.shutters.findIndex((s) => s.x === v.shutterDef.x && s.y === v.shutterDef.y);
      const open = si >= 0 && run.shutterOpen[si];
      const targetY = open ? 1.05 : 0.5;
      v.gate.position.y += (targetY - v.gate.position.y) * Math.min(1, (dt || 0.016) * 8);
    }
    if (v.berthLamp) {
      const si = board.ships.findIndex((s) => s.berth.x === (i % board.cols) && s.berth.y === Math.floor(i / board.cols));
      const berthed = si >= 0 && run.ships[si].berthed;
      v.berthLamp.material.emissiveIntensity = berthed ? 3 : 0.25;
    }
  }
  if (lampView) {
    const lit = run.lampLit;
    const flicker = lit ? 2.6 + Math.sin(state.beamPulse * 1.7) * 0.35 : 0.25;
    lampView.lens.material.emissiveIntensity = flicker;
    lampView.lampLight.intensity = lit ? 26 : 0;
    if (lampView.cone) lampView.cone.visible = lit;
  }
  // Ships glide to their cells (they advance one cell per tick).
  for (let i = 0; i < shipViews.length; i++) {
    const sv = shipViews[i];
    const s = run.ships[i];
    const w = cellToWorld(board, s.x, s.y);
    const k = Math.min(1, (dt || 0.016) * 6);
    sv.group.position.x += (w.x - sv.group.position.x) * k;
    sv.group.position.z += (w.z - sv.group.position.z) * k;
    // Bob on the swell; the lantern brightens with guidance.
    sv.group.position.y = Math.sin(state.beamPulse * 0.9 + i * 1.7) * 0.05;
    sv.group.rotation.z = Math.sin(state.beamPulse * 0.7 + i) * 0.03;
    const frac = s.quota ? s.guidance / s.quota : 0;
    sv.lantern.material.emissiveIntensity = s.berthed ? 3 : 0.4 + frac * 2.2;
    sv.sail.material.color.setHex(s.berthed ? 0xd8c890 : 0xe8dcc0);
  }
  if (seaTex) {
    state.seaPhase += (dt || 0.016) * 0.05;
    seaTex.offset.y = state.seaPhase;
    seaTex.offset.x = state.seaPhase * 0.6;
  }
}

// ------------------------------------------------------------------ particles / pops
function spawnBurst(pool, x, y, n, spread = 0.8, up = 1.2, life = 0.8, size = 0.5) {
  if (!pool) return 0;
  let spawned = 0;
  const w = state.run ? cellToWorld(state.run.board, x, y) : { x: 0, z: 0 };
  for (const spr of pool) {
    if (spawned >= n) break;
    if (spr.userData.life > 0) continue;
    spr.visible = true;
    spr.position.set(w.x + (Math.random() - 0.5) * 0.4, 0.4, w.z + (Math.random() - 0.5) * 0.4);
    spr.userData.vel.set((Math.random() - 0.5) * spread, Math.random() * up + 0.4, (Math.random() - 0.5) * spread);
    spr.userData.life = life * (0.7 + Math.random() * 0.6);
    spr.userData.max = spr.userData.life;
    spr.userData.grow = size * (0.8 + Math.random() * 0.5);
    spr.scale.setScalar(spr.userData.grow * 0.4);
    spr.material.opacity = 0.95;
    spawned++;
  }
  return spawned;
}
function updateParticles(pool, dt) {
  if (!pool) return 0;
  let alive = 0;
  for (const spr of pool) {
    if (spr.userData.life <= 0) continue;
    spr.userData.life -= dt;
    if (spr.userData.life <= 0) { spr.visible = false; spr.material.opacity = 0; continue; }
    alive++;
    spr.position.addScaledVector(spr.userData.vel, dt);
    spr.userData.vel.y -= dt * 1.4;
    spr.userData.vel.multiplyScalar(1 - dt * 1.2);
    const frac = spr.userData.life / spr.userData.max;
    spr.material.opacity = 0.95 * frac;
    spr.scale.setScalar(spr.userData.grow * (1.4 - frac * 0.6));
  }
  return alive;
}
function sparkAlive() { return (sparkPool || []).filter((s) => s.userData.life > 0).length; }
function splashAlive() { return (splashPool || []).filter((s) => s.userData.life > 0).length; }
function showPop(text, x, y, cls = 'pop-info') {
  const pops = $('pops');
  const el = document.createElement('div');
  el.className = `pop ${cls}`;
  el.textContent = text;
  const w = state.run ? cellToWorld(state.run.board, x, y) : { x: 0, z: 0 };
  // Project the cell to screen space for the pop.
  const v = new THREE.Vector3(w.x, 1.2, w.z).project(camera);
  el.style.left = `${(v.x * 0.5 + 0.5) * window.innerWidth}px`;
  el.style.top = `${(-v.y * 0.5 + 0.5) * window.innerHeight}px`;
  pops.appendChild(el);
  setTimeout(() => el.remove(), 950);
}
let toastTimer = null;
function hideToast() {
  $('hud-toast').classList.add('hidden');
  state.toastUntil = 0;
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
}
function showToast(text, ms = 2600) {
  const t = $('hud-toast');
  t.textContent = text;
  t.classList.remove('hidden');
  state.toastUntil = performance.now() + ms;
  // Belt and braces (M3, sticky-toast fix): the rAF loop also hides
  // the toast at expiry, but expiry must not depend on the loop —
  // a throttled or occluded tab stops rAF and the toast would sit
  // forever. A wall-clock timer owns the deadline; the loop is the
  // backup. A new toast replaces the old timer, never stacks one.
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
  $('sr-status').textContent = text;
}
function applyFeel(fb) {
  if (!fb) return;
  state.trauma = Math.min(1, state.trauma + fb.trauma);
  if (fb.hitStop) state.hitStopUntil = performance.now() + fb.hitStop * 1000;
  if (fb.flash && settings.flash !== false) {
    state.flashT = fb.flash;
    const el = $('hit-flash');
    el.style.opacity = String(fb.flash);
    setTimeout(() => { el.style.opacity = '0'; }, 120);
  }
}
function fireFx(name, opts = {}) {
  const fb = FEEDBACK[name] || FEEDBACK.wait;
  applyFeel(fb);
  fxCounts[name] = (fxCounts[name] || 0) + 1;
  const run = state.run;
  if (run && opts.cell) {
    if (name === 'guide' || name === 'berth' || name === 'clear' || name === 'lampOn') {
      spawnBurst(sparkPool, opts.cell.x, opts.cell.y, fb.particles, 0.7, 1.4, 0.9, 0.55);
    } else if (name === 'wrecked' || name === 'shutterOpen') {
      spawnBurst(splashPool, opts.cell.x, opts.cell.y, fb.particles, 1.1, 1.6, 0.9, 0.7);
    } else if (name === 'denied') {
      spawnBurst(sparkPool, opts.cell.x, opts.cell.y, fb.particles, 0.4, 0.8, 0.5, 0.4);
    } else {
      spawnBurst(sparkPool, opts.cell.x, opts.cell.y, fb.particles, 0.7, 1.2, 0.7, 0.5);
    }
  }
  if (opts.pop && run) {
    const c = opts.cell || { x: Math.floor(run.board.cols / 2), y: Math.floor(run.board.rows / 2) };
    showPop(opts.pop, c.x, c.y, opts.popCls || 'pop-info');
  }
  if (fb.sfx) playSfx(fb.sfx);
}

// ------------------------------------------------------------------ HUD
function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
function updateHud() {
  const run = state.run;
  if (!run) return;
  const board = run.board;
  $('hud-level').textContent = `Level ${board.id} — ${board.name}`;
  $('hud-time').textContent = `Time ${fmtTime(state.runTime)}`;
  $('hud-score').textContent = `Score ${run.score}`;
  $('hud-actions').textContent = `Turns ${run.turn} · par ${board.parActions}`;
  const left = board.budget - run.turn;
  const turnsEl = $('hud-turns');
  turnsEl.textContent = `TURNS ${left}`;
  turnsEl.classList.toggle('low', left <= 3 && run.phase === 'playing');
  $('hud-turns-fill').style.width = `${Math.max(0, (left / board.budget) * 100)}%`;
  $('hud-turns-fill').classList.toggle('low', left <= 3);
  $('hud-oil-count').textContent = `${run.oil}/${board.oilStart}`;
  $('hud-oil-fill').style.width = `${Math.max(0, (run.oil / board.oilStart) * 100)}%`;
  $('hud-oil-fill').classList.toggle('low', run.oil <= 2);
  $('hud-lamp-state').textContent = run.lampLit ? 'LIT' : 'DIM';
  $('hud-lamp-state').classList.toggle('lit', run.lampLit);
  // Ship board: guidance pips per ship, deadline beside each.
  const pips = $('hud-ships-pips');
  pips.innerHTML = '';
  board.ships.forEach((s, i) => {
    const wrap = document.createElement('span');
    wrap.className = 'ship-entry';
    wrap.title = `${s.name}: ${Math.min(run.ships[i].guidance, s.quota)}/${s.quota} guidance, due turn ${s.deadline}${run.ships[i].berthed ? ', berthed' : ''}`;
    for (let g = 0; g < s.quota; g++) {
      const pip = document.createElement('span');
      pip.className = `guide-pip${g < run.ships[i].guidance ? ' full' : ''}${run.ships[i].berthed ? ' berthed' : ''}`;
      wrap.appendChild(pip);
    }
    const dl = document.createElement('span');
    dl.className = 'ship-dl';
    dl.textContent = ` ${s.name} ${Math.min(run.ships[i].guidance, s.quota)}/${s.quota} · due ${s.deadline}${run.ships[i].berthed ? ' · berthed' : ''}`;
    wrap.appendChild(dl);
    pips.appendChild(wrap);
    if (i < board.ships.length - 1) {
      const sep = document.createElement('span');
      sep.className = 'ship-sep';
      sep.textContent = '·';
      pips.appendChild(sep);
    }
  });
  $('hud-hint').textContent = board.hint;
  document.body.classList.toggle('low-turns', left <= 3 && run.phase === 'playing' && !state.demo);
  // Tool buttons: selected state + contextual LENS label.
  const toolBtns = {
    lens: $('tool-lens'), rotate: $('tool-rotate'), shutter: $('tool-shutter'),
    lamp: $('tool-lamp'), wait: $('tool-wait'),
  };
  for (const [t, btn] of Object.entries(toolBtns)) {
    btn.classList.toggle('selected', state.tool === t);
    btn.setAttribute('aria-pressed', String(state.tool === t));
  }
  const lensLabel = run.inventory > 0 ? `◐ LENS (${run.inventory})` : '◐ LENS';
  $('tool-lens').textContent = lensLabel;
  $('hud-cursor').textContent = cursorReadoutText();
}
function cellStateText(run, x, y) {
  const board = run.board;
  if (x < 0 || y < 0 || x >= board.cols || y >= board.rows) return 'Off the harbor';
  const t = board.terrain[y * board.cols + x];
  let name = {
    rock: 'Breakwater rock', sea: 'Open sea', lamp: 'Lighthouse',
    mirror: 'Mirror', lens: 'Lens', mount: 'Empty lens mount', shutter: 'Shutter gate',
  }[t] || t;
  const o = run.optics.find((oo) => oo.x === x && oo.y === y);
  if (o) {
    // A lens is takeable wherever it stands — the readout must say
    // so, or the borrow mechanic is undiscoverable (M2 live playtest
    // NO-GO: the H4/H12 lens was never found because no readout or
    // visual marked any lens as takeable).
    return o.type === 'lens'
      ? `Lens — splits the beam, turning ${o.orient === '/' ? 'north' : 'south'} · use LENS here to take it`
      : `Mirror — turning ${o.orient === '/' ? 'north' : 'south'} of the beam`;
  }
  if (t === 'mount') return 'Empty lens mount — a spare lens fits here';
  const s = board.shutters.findIndex((sl) => sl.x === x && sl.y === y);
  if (s >= 0) {
    return `${name} — ${run.shutterOpen[s] ? 'open' : 'shut'}`;
  }
  if (t === 'lamp') {
    return `${name} — ${run.lampLit ? 'burning' : 'dim'}, oil ${run.oil}/${board.oilStart}, facing ${board.lamp.facing}`;
  }
  const si = run.ships.findIndex((sh) => sh.x === x && sh.y === y && !sh.berthed);
  if (si >= 0) {
    const sh = run.ships[si];
    return `${sh.name} — ${Math.min(sh.guidance, sh.quota)}/${sh.quota} guidance, due turn ${sh.deadline}, sailing ${sh.dx < 0 ? 'west' : sh.dx > 0 ? 'east' : sh.dy > 0 ? 'south' : 'north'}`;
  }
  const bi = board.ships.findIndex((sh) => sh.berth.x === x && sh.berth.y === y);
  if (bi >= 0) {
    const sh = board.ships[bi];
    return `Pier — ${sh.name} berths here${run.ships[bi].berthed ? ' (berthed)' : ''}`;
  }
  if (t === 'sea') {
    const beam = computeBeam(board, run.optics, run.shutterOpen, run.lampLit);
    return `${name} — ${beam.has(y * board.cols + x) ? 'lit by the beam' : 'dark water'}`;
  }
  return name;
}
function cursorReadoutText() {
  const run = state.run;
  if (!run || state.demo) return '';
  // M2 fix: the readout names state.cursor — the same cell the ring
  // and the vertical beam sit on. It used to name hoverCell, which
  // goes stale the moment the keyboard moves the cursor (or the
  // pointer leaves the board), so the readout and the graphic
  // disagreed.
  const cell = state.cursor;
  const col = String.fromCharCode(65 + cell.x);
  const toolName = { lens: 'LENS', rotate: 'TURN', shutter: 'SHUTTER', lamp: 'LAMP', wait: 'WAIT' }[state.tool];
  return `Cursor ${col}${cell.y + 1} · ${cellStateText(run, cell.x, cell.y)} · ${toolName} ready`;
}
function feelInfo() {
  return {
    fxCounts: { ...fxCounts },
    sparkAlive: sparkAlive(),
    splashAlive: splashAlive(),
    trauma: state.trauma,
    flashT: state.flashT,
    shakeSetting: (settings.shake ?? 100) / 100,
    flashEnabled: settings.flash !== false,
    lampLit: state.run ? state.run.lampLit : false,
    beamPulse: state.beamPulse,
    seaPhase: state.seaPhase,
    cursor: { ...state.cursor },
    cursorReadout: cursorReadoutText(),
    tool: state.tool,
    lastDenied: state.lastDenied,
    denialMarkerVisible: !!(denialMarker && denialMarker.visible),
    beamBarsVisible: beamBars.filter((b) => b.visible).length,
    beamCellsLit: state.run ? computeBeam(state.run.board, state.run.optics, state.run.shutterOpen, state.run.lampLit).size : 0,
    shipsBerthed: state.shipsBerthed,
    toastVisible: !$('hud-toast').classList.contains('hidden'),
    lowTurns: !!(state.run && !state.demo && (state.run.board.budget - state.run.turn) <= 3 && state.run.phase === 'playing'),
  };
}

// ------------------------------------------------------------------ screens
const SCREENS = ['menu', 'levels', 'howto', 'settings', 'pause', 'complete', 'gameover'];
function showScreen(name) {
  for (const s of SCREENS) $(s).classList.toggle('hidden', s !== name);
  const inGame = name === null;
  $('hud').classList.toggle('hidden', !inGame && name !== 'pause');
  // A toast is gameplay feedback — it never survives a screen
  // change (M3 sticky-toast fix: the toast lives outside #hud, so
  // hiding the HUD alone left it painted over menus).
  hideToast();
}
function pushScreen(name) {
  state.screenStack.push(name);
  showScreen(name);
  const focusId = {
    menu: 'btn-play', levels: 'btn-levels-back', howto: 'btn-howto-close',
    settings: 'btn-settings-close', pause: 'btn-resume',
    complete: 'btn-next', gameover: 'btn-retry',
  }[name];
  if (focusId) setTimeout(() => { const el = $(focusId); if (el) el.focus(); }, 30);
}
function popScreen() {
  state.screenStack.pop();
  const top = state.screenStack[state.screenStack.length - 1];
  if (top) showScreen(top);
  else showScreen(null);
}
function resetScreens(name) {
  state.screenStack = name ? [name] : [];
  showScreen(name);
}

function renderLevelCards() {
  const grid = $('level-grid');
  grid.innerHTML = '';
  for (const board of LEVELS) {
    const unlocked = isLevelUnlocked(save, board.id) || urlUnlock;
    const best = save.best[board.id];
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'level-card';
    card.disabled = !unlocked;
    const sysTxt = board.id === 3 ? 'oil · schedule' : board.id === 2 ? 'shutter channels' : 'first light';
    card.innerHTML = unlocked
      ? `${best ? '<span class="card-flag">⚑</span> ' : ''}Level ${board.id} — ${board.name} · ${board.cols}×${board.rows} · ${board.ships.length} ship${board.ships.length === 1 ? '' : 's'} · par ${board.parActions} · ${sysTxt}${best ? ` · Best ${best.score} <span class="card-rank">RANK ${best.rank || ''}</span>` : ''}`
      : `Level ${board.id} — Locked`;
    card.addEventListener('click', () => { playSfx('ui'); startLevelById(board.id); });
    grid.appendChild(card);
  }
  $('levels-hint').textContent = 'Berth every ship to unlock the next level. Ranks: S within 1 turn of par · A within 4 · B any clear.';
}

function updateMenuLines() {
  const cleared = Object.keys(save.best).length;
  $('menu-best').textContent = cleared > 0
    ? `${cleared} of ${LEVELS.length} levels lit — best scores saved per level.`
    : `${LEVELS.length} levels to light. Aim, guide, berth.`;
}

function nextUnclearedId() {
  for (const board of LEVELS) {
    if (!save.best[board.id]) return board.id;
  }
  return LEVELS.length;
}

// ------------------------------------------------------------------ game flow
function startDemo() {
  state.demo = true;
  state.demoLevel = 1;
  startDemoLevel(1);
}
function startDemoLevel(id) {
  const run = startRun(id);
  if (!run) return;
  state.run = run;
  state.demoLevel = id;
  state.demoPath = run.board.parPath || [];
  state.demoIndex = 0;
  state.demoNextAt = performance.now() + 700;
  state.shipsBerthed = 0;
  buildLevelView(run.board);
}
function startLevelById(id) {
  const run = startRun(id);
  if (!run) return false;
  state.demo = false;
  state.levelId = id;
  state.run = run;
  state.phase = 'playing';
  state.runTime = 0;
  state.autopilot = false;
  state.autoIndex = 0;
  state.shipsBerthed = 0;
  prevScore = run.score;
  state.cursor = { x: run.board.lamp.x, y: run.board.lamp.y };
  buildLevelView(run.board);
  resetScreens(null);
  updateHud();
  ensureAudio();
  startMusic();
  // Name only: the hint already sits in the HUD at the top, and a
  // full-hint toast is tall enough to cover the board's bottom rows
  // for its whole 4.2s (M2 live playtest NO-GO — bottom-row ships
  // unreadable at level start).
  showToast(`${run.board.name}`, 2000);
  return true;
}
function restartLevel() {
  if (state.demo || !state.run) return;
  const id = state.levelId;
  startLevelById(id);
  fireFx('restart');
  showToast('Level reset — fresh crew, full budget.', 1400);
}
function quitToMenu() {
  document.body.classList.remove('low-turns');
  state.phase = 'menu';
  state.autopilot = false;
  resetScreens('menu');
  renderLevelCards();
  updateMenuLines();
  startDemo();
}
function pauseGame() {
  if (state.phase !== 'playing') return;
  state.phase = 'pause';
  stopMusic(); // the harbor holds its breath
  pushScreen('pause');
}
function resumeGame() {
  if (state.phase !== 'pause') return;
  state.phase = 'playing';
  state.screenStack = [];
  showScreen(null);
  startMusic();
}

function onRunEnd() {
  document.body.classList.remove('low-turns');
  const run = state.run;
  if (run.phase === 'won') {
    fireFx('clear', { pop: `+${run.score}`, cell: { x: Math.floor(run.board.cols / 2), y: Math.floor(run.board.rows / 2) } });
    const rank = rankFor(run);
    recordBest(save, run.board.id, { score: run.score, turns: run.turn, rank, won: true });
    persistSave();
    state.phase = 'complete';
    hideToast();
    $('complete-title').textContent = `${run.board.name} — Harbor Lit`;
    $('complete-score').textContent = `Score ${run.score}`;
    const p = run.scoreParts;
    $('complete-parts').textContent = `Clear ${p.clear} + Ships ${p.ships} + Guidance ${p.guidance} + Turns spare ${p.spare} = ${run.score}`;
    $('complete-detail').textContent = `Berthed in ${run.turn} turns (par ${run.board.parActions}) with ${run.board.budget - run.turn} turns to spare. ${run.board.ships.length} ship${run.board.ships.length === 1 ? '' : 's'} safe at the pier.`;
    $('complete-rank').textContent = `RANK ${rank}`;
    $('btn-next').disabled = run.board.id >= LEVELS.length;
    pushScreen('complete');
  } else if (run.phase === 'lost') {
    // The 'late' bundle already fired in doAct (large tier) — it IS
    // the fail feedback for a missed deadline; firing 'fail' on top
    // would double a large tier. Wreck/oilout/budget losses escalate
    // from their warning bundle into 'fail' here.
    if (run.failReason !== 'late') fireFx('fail');
    stopMusic(); // the music dies with the harbor
    state.phase = 'gameover';
    hideToast();
    if (run.failReason === 'wrecked') {
      $('gameover-title').textContent = 'A Ship Was Wrecked';
      $('gameover-detail').textContent = 'A ship sailed past its berth unguided and ran aground. Guide her with the beam before she reaches the pier.';
    } else if (run.failReason === 'oilout') {
      $('gameover-title').textContent = 'The Lamp Ran Dry';
      $('gameover-detail').textContent = 'The oil ran out with ships still at sea. Dim the lamp while no ship stands in the beam — every lit tick burns oil.';
    } else if (run.failReason === 'late') {
      $('gameover-title').textContent = 'A Ship Missed Her Window';
      $('gameover-detail').textContent = 'A ship missed her guidance deadline. Guide the due ship first — the ship board is the clock.';
    } else {
      $('gameover-title').textContent = 'The Turn Budget Ran Out';
      $('gameover-detail').textContent = `The turn budget ran out with ships still at sea. Set the optics up first, then light — chasing the beam loses.`;
    }
    pushScreen('gameover');
  }
}

function doAct(tool, x, y) {
  if (!state.run || state.demo) return false;
  if (state.phase !== 'playing') return false;
  const run = state.run;
  // LENS is contextual: on a mount it places, on a lens it takes.
  let effTool = tool;
  if (tool === 'lens') {
    const o = run.optics.find((oo) => oo.x === x && oo.y === y && oo.type === 'lens');
    effTool = o ? 'take' : 'place';
  }
  const beforeGuidance = run.ships.map((s) => s.guidance);
  const beforeBerthed = run.ships.map((s) => s.berthed);
  const ok = simAct(run, effTool, x, y);
  if (!ok) {
    state.lastDenied = run.deniedReason;
    const cellOk = typeof x === 'number' && typeof y === 'number' && x >= 0 && y >= 0 && x < run.board.cols && y < run.board.rows;
    if (cellOk && denialMarker) {
      const w = cellToWorld(run.board, x, y);
      denialMarker.position.set(w.x, 0.5, w.z);
      denialMarker.visible = true;
      denialMarkerT = 0.6;
    }
    fireFx('denied', { cell: cellOk ? { x, y } : null });
    playSfx(`denied-${run.deniedReason}`);
    showToast(deniedText(tool, run.deniedReason), 2200);
    updateHud();
    return false;
  }
  state.lastDenied = null;
  // A successful act clears the denial toast at once (M2 fix: the
  // old toast used to sit for its full 2.2s after later good acts).
  hideToast();
  const ev = run.lastEvent || {};
  // Ships berthed count (music lifts with it).
  state.shipsBerthed = run.ships.filter((s) => s.berthed).length;
  // Feedback by what happened this tick. kind is the applied
  // action ('rotate'/'place'/'take'/'shutterOpen'/'shutterShut'/
  // 'lampOn'/'lampOff'/'wait') — FEEDBACK has one per kind.
  fireFx(ev.kind || effTool, { cell: ev.kind === 'wait' ? null : { x, y } });
  if (ev.guided && ev.guided.length) {
    for (const g of ev.guided) {
      const s = run.board.ships[g.ship];
      fireFx('guide', { cell: { x: s.x, y: s.y } });
      showPop('+1 guidance', s.x, s.y, 'pop-good');
    }
  }
  if (run.oil <= 2 && run.lampLit && run.phase === 'playing') {
    showToast('Oil low — dim the lamp while the beam stands empty.', 2200);
  }
  if (run.phase === 'lost' && run.failReason === 'wrecked') {
    const wi = ev.wrecked;
    const s = wi !== null && wi !== undefined ? run.board.ships[wi] : null;
    fireFx('wrecked', { cell: s ? { x: s.x, y: s.y } : { x: run.board.lamp.x, y: run.board.lamp.y }, pop: 'WRECKED!', popCls: 'pop-bad' });
    showToast('A ship sailed past her berth unguided and ran aground.', 2600);
  }
  if (run.phase === 'lost' && run.failReason === 'oilout') {
    fireFx('oilout', { cell: { x: run.board.lamp.x, y: run.board.lamp.y }, pop: 'LAMP DRY!', popCls: 'pop-bad' });
    showToast('The lamp ran dry — the oil is spent.', 2600);
  }
  if (run.phase === 'lost' && run.failReason === 'late') {
    // The 'late' bundle fires here (large tier); onRunEnd skips
    // 'fail' for late, so the moment is felt once, not twice.
    fireFx('late', { cell: { x: run.board.lamp.x, y: run.board.lamp.y }, pop: 'TOO LATE!', popCls: 'pop-bad' });
    showToast('A ship missed her guidance deadline. Guide the due ship first.', 2600);
  }
  // A ship whose quota completed on this tick gets its own bundle:
  // the guidance burst already fired per tick, but the berthing is
  // a distinct moment (music lifts, pier lanterns light, hulls
  // settle at the pier).
  run.board.ships.forEach((s, i) => {
    if (!beforeBerthed[i] && run.ships[i].berthed) {
      fireFx('berth', { cell: { x: s.berth.x, y: s.berth.y }, pop: `${s.name} BERTHED!`, popCls: 'pop-good' });
    }
  });
  if (run.score > prevScore) {
    const gained = run.score - prevScore;
    if (gained > 0 && ev.guided && ev.guided.length) {
      showPop(`+${gained}`, run.board.ships[ev.guided[0].ship].x, run.board.ships[ev.guided[0].ship].y, 'pop-good');
    }
  }
  prevScore = run.score;
  if (run.board.budget - run.turn === 3 && run.phase === 'playing') playSfx('lowturns');
  updateHud();
  syncLevelView(run, 0.016);
  if (run.phase !== 'playing') onRunEnd();
  return true;
}

// ------------------------------------------------------------------ input
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
function pickCell(clientX, clientY) {
  if (!state.run || !renderer) return null;
  pointerNDC.set((clientX / window.innerWidth) * 2 - 1, -(clientY / window.innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointerNDC, camera);
  const hit = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(groundPlane, hit)) return null;
  const cell = worldToCell(state.run.board, hit.x, hit.z);
  if (cell.x < 0 || cell.y < 0 || cell.x >= state.run.board.cols || cell.y >= state.run.board.rows) return null;
  return cell;
}
function setTool(t) {
  state.tool = t;
  updateHud();
  playSfx('ui');
}
const TOOL_ORDER = ['lens', 'rotate', 'shutter', 'lamp', 'wait'];
function cycleTool() {
  const i = TOOL_ORDER.indexOf(state.tool);
  setTool(TOOL_ORDER[(i + 1) % TOOL_ORDER.length]);
}
function onPointerMove(e) {
  if (!state.run || state.demo || state.phase !== 'playing') { hoverCell = null; return; }
  hoverCell = pickCell(e.clientX, e.clientY);
  if (hoverCell) state.cursor = { ...hoverCell };
  updateHud();
}
function onPointerDown(e) {
  if (!state.run || state.demo || state.phase !== 'playing') return;
  const cell = pickCell(e.clientX, e.clientY);
  if (!cell) return;
  state.cursor = { ...cell };
  doAct(state.tool, cell.x, cell.y);
}
function onKey(e) {
  const run = state.run;
  const inGame = state.screenStack.length === 0 && state.phase === 'playing' && !state.demo;
  if (e.key === 'Escape') {
    if (state.screenStack.length > 1) { popScreen(); return; }
    if (state.phase === 'playing') { pauseGame(); return; }
    return;
  }
  if (e.key === 'm' || e.key === 'M') { toggleMute(); return; }
  if (!inGame) {
    if ((e.key === 'Enter' || e.key === ' ') && state.phase === 'pause') { resumeGame(); }
    return;
  }
  const k = e.key.toLowerCase();
  if (e.key === 'ArrowUp' || k === 'w') { state.cursor.y = Math.max(0, state.cursor.y - 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowDown' || k === 's') { state.cursor.y = Math.min(run.board.rows - 1, state.cursor.y + 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowLeft' || k === 'a') { state.cursor.x = Math.max(0, state.cursor.x - 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowRight' || k === 'd') { state.cursor.x = Math.min(run.board.cols - 1, state.cursor.x + 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'Enter') { doAct(state.tool, state.cursor.x, state.cursor.y); return; }
  if (e.key === ' ') { doAct('wait'); e.preventDefault(); return; }
  if (k === '1') setTool('lens');
  else if (k === '2') setTool('rotate');
  else if (k === '3') setTool('shutter');
  else if (k === '4') setTool('lamp');
  else if (e.key === 'Tab') { cycleTool(); e.preventDefault(); }
  else if (k === 'r') restartLevel();
  else if (k === 'p') pauseGame();
}

// ------------------------------------------------------------------ hook (tests + deep links)
function layoutInfo() {
  return {
    version: VERSION,
    phase: state.phase,
    levelId: state.levelId,
    demo: state.demo,
    demoLevel: state.demoLevel,
    screenStack: [...state.screenStack],
    tool: state.tool,
    cursor: { ...state.cursor },
    hudVisible: !$('hud').classList.contains('hidden'),
    viewport: { w: window.innerWidth, h: window.innerHeight },
    aspect: window.innerWidth / window.innerHeight,
    portrait: window.innerWidth / window.innerHeight < 1,
    webglOk,
  };
}
window.__harbor = {
  version: VERSION,
  levels() { return LEVELS.map((b) => ({ id: b.id, name: b.name, par: b.parActions, budget: b.budget })); },
  info() {
    const run = state.run;
    const base = {
      ...layoutInfo(),
      layout: layoutInfo(),
      run: run ? {
        turn: run.turn, phase: run.phase, failReason: run.failReason,
        score: run.score, guidance: run.ships.map((s) => s.guidance),
        oil: run.oil, lampLit: run.lampLit,
        berthed: run.ships.map((s) => s.berthed),
        inventory: run.inventory,
        shutterOpen: [...run.shutterOpen],
        optics: run.optics.map((o) => ({ ...o })),
        deniedReason: run.deniedReason,
      } : null,
    };
    if (run) {
      // Flattened run fields for tests.
      Object.assign(base, {
        turn: run.turn, turnsLeft: run.board.budget - run.turn,
        failReason: run.failReason, score: run.score,
        guidance: run.ships.map((s) => s.guidance),
        oil: run.oil, lampLit: run.lampLit,
        berthed: run.ships.map((s) => s.berthed),
        inventory: run.inventory, shutterOpen: [...run.shutterOpen],
        optics: run.optics.map((o) => ({ ...o })),
        deniedReason: run.deniedReason,
        par: run.board.parActions, budget: run.board.budget,
      });
    }
    return base;
  },
  state: {
    get phase() { return state.phase; },
    get demo() { return state.demo; },
    get levelId() { return state.levelId; },
    get demoLevel() { return state.demoLevel; },
    get screenStack() { return [...state.screenStack]; },
    get tool() { return state.tool; },
  },
  act(tool, x, y) { return doAct(tool, x, y); },
  setTool(t) { setTool(t); },
  startLevel(id) { return startLevelById(id); },
  solution(id) {
    const board = levelById(id);
    if (!board) return null;
    const sol = solve(board);
    return sol ? { actions: sol.actions, path: sol.path } : null;
  },
  autopilot(id) {
    const board = levelById(id);
    if (!board) return false;
    startLevelById(id);
    const sol = solve(board);
    if (!sol) return false;
    state.autopilot = true;
    state.autoPath = sol.path;
    state.autoIndex = 0;
    state.autoNextAt = performance.now() + 350;
    return true;
  },
  save: {
    get data() { return JSON.parse(JSON.stringify(save)); },
    get settings() { return JSON.parse(JSON.stringify(save.settings)); },
    get unlocked() { return save.unlocked; },
    get best() { return JSON.parse(JSON.stringify(save.best)); },
  },
  feel() { return feelInfo(); },
  audio() { return audioInfo(); },
  cellScreen(x, y) {
    if (!state.run) return null;
    const w = cellToWorld(state.run.board, x, y);
    const v = new THREE.Vector3(w.x, 0.5, w.z).project(camera);
    return { x: (v.x * 0.5 + 0.5) * window.innerWidth, y: (-v.y * 0.5 + 0.5) * window.innerHeight };
  },
  setShake(v) { settings.shake = Math.round(v * 100); persistSave(); },
  setFlash(v) { settings.flash = v; persistSave(); },
  setMusic(v) { settings.music = v; musicOn = v; if (v) startMusic(); else stopMusic(); persistSave(); },
  setTextSize(v) {
    settings.textSize = v; persistSave();
    document.body.classList.toggle('text-large', v === 'large');
    document.body.classList.toggle('text-xlarge', v === 'xlarge');
  },
  setContrast(v) { settings.contrast = v; persistSave(); document.body.classList.toggle('high-contrast', !!v); },
  layout: layoutInfo,
};

// ------------------------------------------------------------------ animate
let lastT = performance.now();
let fpsTimer = 0;
function animate(now) {
  requestAnimationFrame(animate);
  const rawDt = Math.min(0.1, (now - lastT) / 1000 || 0.016);
  lastT = now;
  // Hit-stop: freeze the world briefly on big moments.
  const dt = now < state.hitStopUntil ? 0 : rawDt;
  if (state.run && state.phase === 'playing' && !state.demo) state.runTime += rawDt;
  // Demo: replay the solver route behind the menu, cycling levels.
  // Scheduled on real time: frame dt is clamped, so a game-time
  // timer would crawl under swiftshader (one act per ~5s at DSF 2).
  if (state.demo && state.run) {
    if (now >= state.demoNextAt) {
      state.demoNextAt = now + 700;
      if (state.demoIndex < state.demoPath.length && state.run.phase === 'playing') {
        const mv = state.demoPath[state.demoIndex++];
        simAct(state.run, mv.tool, mv.x, mv.y);
        state.shipsBerthed = state.run.ships.filter((s) => s.berthed).length;
        if (state.run.lastEvent && state.run.lastEvent.guided.length) {
          for (const g of state.run.lastEvent.guided) {
            const s = state.run.board.ships[g.ship];
            spawnBurst(sparkPool, s.x, s.y, 8, 0.7, 1.2, 0.8, 0.5);
          }
        }
        syncLevelView(state.run, 0.016);
      } else {
        const next = (state.demoLevel % LEVELS.length) + 1;
        startDemoLevel(next);
      }
    }
  }
  // Autopilot: solver route via real acts, on real time (see demo).
  if (state.autopilot && state.phase === 'playing' && !state.demo && state.run) {
    if (now >= state.autoNextAt && state.autoIndex < state.autoPath.length) {
      state.autoNextAt = now + 350;
      const mv = state.autoPath[state.autoIndex++];
      doAct(mv.tool, mv.x, mv.y);
      if (state.run.phase !== 'playing') state.autopilot = false;
    }
  }
  // Trauma shake decays; camera follows with a shake offset.
  state.trauma = Math.max(0, state.trauma - dt * 1.6);
  const shake = state.trauma * state.trauma * ((settings.shake ?? 100) / 100);
  const aspect = window.innerWidth / window.innerHeight;
  const menuOffset = state.demo && aspect >= 1 ? -Math.max(state.run.board.cols, state.run.board.rows) * CELL * 0.34 : 0;
  camera.position.set(
    camBase.x + (Math.random() - 0.5) * shake * 0.5,
    camBase.y + (Math.random() - 0.5) * shake * 0.4,
    camBase.z + (Math.random() - 0.5) * shake * 0.5,
  );
  camera.lookAt(camTarget.x + menuOffset, camTarget.y, camTarget.z);
  // The far lighthouse sweeps its beam across the harbor.
  if (farBeacon) {
    farBeacon.beam.rotation.y = (now / 1000) * 0.35;
    farBeacon.lamp.material.emissiveIntensity = 2.5 + Math.sin(now / 700) * 0.8;
  }
  // Denial marker fades.
  if (denialMarker && denialMarker.visible) {
    denialMarkerT -= dt;
    denialMarker.scale.setScalar(1 + (0.6 - Math.max(0, denialMarkerT)) * 0.4);
    if (denialMarkerT <= 0) denialMarker.visible = false;
  }
  // Cursor ring + beam follow the cursor.
  if (cursorRing && state.run && !state.demo && state.phase === 'playing') {
    const w = cellToWorld(state.run.board, state.cursor.x, state.cursor.y);
    cursorRing.position.set(w.x, 0.06, w.z);
    cursorRing.visible = true;
    cursorBeam.position.set(w.x, 0.8, w.z);
    cursorBeam.visible = true;
  } else if (cursorRing) {
    cursorRing.visible = false;
    cursorBeam.visible = false;
  }
  if (hoverRing && hoverCell && state.run && !state.demo && state.phase === 'playing') {
    const w = cellToWorld(state.run.board, hoverCell.x, hoverCell.y);
    hoverRing.position.set(w.x, 0.06, w.z);
    hoverRing.visible = true;
  } else if (hoverRing) {
    hoverRing.visible = false;
  }
  if (state.run) syncLevelView(state.run, dt);
  updateParticles(sparkPool, dt);
  updateParticles(splashPool, dt);
  // Toast expiry (backup to the wall-clock timer in showToast).
  if (state.toastUntil && now > state.toastUntil) {
    hideToast();
  }
  // FPS readout.
  fpsSamples.push(1 / Math.max(rawDt, 0.001));
  if (fpsSamples.length > 60) fpsSamples.shift();
  fpsTimer += rawDt;
  if (fpsTimer > 1) {
    fpsTimer = 0;
    const avg = Math.round(fpsSamples.reduce((a, b) => a + b, 0) / fpsSamples.length);
    const perf = $('perf-readout');
    if (perf) perf.textContent = `Performance: ${avg} fps`;
  }
  if (composer) composer.render();
  else if (renderer) renderer.render(scene, camera);
}

// ------------------------------------------------------------------ settings / wiring
function toggleMute() {
  settings.muted = !settings.muted;
  persistSave();
  if (masterGain) masterGain.gain.value = settings.muted ? 0 : (settings.volume ?? 0.8);
  syncMuteButtons();
}
function syncMuteButtons() {
  const label = settings.muted ? 'Sound: Off' : 'Sound: On';
  for (const id of ['btn-mute-hud', 'btn-mute-menu', 'btn-mute-pause']) {
    const el = $(id);
    if (el) el.textContent = label;
  }
}
function applySettingsToDom() {
  document.body.classList.toggle('text-large', settings.textSize === 'large');
  document.body.classList.toggle('text-xlarge', settings.textSize === 'xlarge');
  document.body.classList.toggle('high-contrast', !!settings.contrast);
  document.body.classList.toggle('reduce-flashing', !!settings.reduceFlashing);
  $('volume-range').value = Math.round((settings.volume ?? 0.8) * 100);
  $('volume-value').textContent = `${Math.round((settings.volume ?? 0.8) * 100)}%`;
  $('shake-range').value = settings.shake ?? 100;
  $('shake-value').textContent = `${settings.shake ?? 100}%`;
  $('music-toggle').checked = settings.music !== false;
  $('sfx-toggle').checked = settings.sfx !== false;
  $('reduce-flashing').checked = !!settings.reduceFlashing;
  $('text-size-select').value = settings.textSize || 'normal';
  $('high-contrast-toggle').checked = !!settings.contrast;
  syncMuteButtons();
}
function wireButtons() {
  $('btn-play').addEventListener('click', () => { playSfx('ui'); startLevelById(nextUnclearedId()); });
  $('btn-levels').addEventListener('click', () => { playSfx('ui'); renderLevelCards(); pushScreen('levels'); });
  $('btn-levels-back').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-howto').addEventListener('click', () => { playSfx('ui'); pushScreen('howto'); });
  $('btn-howto-close').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-settings').addEventListener('click', () => { playSfx('ui'); pushScreen('settings'); });
  $('btn-settings-close').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-next').addEventListener('click', () => { playSfx('ui'); startLevelById(Math.min(state.levelId + 1, LEVELS.length)); });
  $('btn-replay').addEventListener('click', () => { playSfx('ui'); startLevelById(state.levelId); });
  $('btn-menu-complete').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-retry').addEventListener('click', () => { playSfx('ui'); startLevelById(state.levelId); });
  $('btn-menu-gameover').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-resume').addEventListener('click', () => { playSfx('ui'); resumeGame(); });
  $('btn-restart').addEventListener('click', () => { playSfx('ui'); restartLevel(); });
  $('btn-quit').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-pause').addEventListener('click', () => { playSfx('ui'); pauseGame(); });
  for (const id of ['btn-mute-hud', 'btn-mute-menu', 'btn-mute-pause']) {
    $(id).addEventListener('click', () => { ensureAudio(); toggleMute(); });
  }
  $('tool-lens').addEventListener('click', () => setTool('lens'));
  $('tool-rotate').addEventListener('click', () => setTool('rotate'));
  $('tool-shutter').addEventListener('click', () => setTool('shutter'));
  $('tool-lamp').addEventListener('click', () => setTool('lamp'));
  $('tool-wait').addEventListener('click', () => { doAct('wait'); });
  $('chip-oil').addEventListener('click', () => {
    showToast('Oil economy — the lamp drinks oil on every lit tick; dim her to save it. The full economy deepens in later levels (M4).', 3200);
    playSfx('ui');
  });
  $('chip-schedule').addEventListener('click', () => {
    showToast('Ship schedule — every ship sails on a deadline; guide her before it passes. The full schedule pressure deepens in later levels (M4).', 3200);
    playSfx('ui');
  });
  $('volume-range').addEventListener('input', (e) => {
    settings.volume = Number(e.target.value) / 100;
    $('volume-value').textContent = `${e.target.value}%`;
    if (masterGain) masterGain.gain.value = settings.muted ? 0 : settings.volume;
    persistSave();
  });
  $('shake-range').addEventListener('input', (e) => {
    settings.shake = Number(e.target.value);
    $('shake-value').textContent = `${e.target.value}%`;
    persistSave();
  });
  $('music-toggle').addEventListener('change', (e) => {
    settings.music = e.target.checked;
    musicOn = e.target.checked;
    if (musicOn) startMusic(); else stopMusic();
    persistSave();
  });
  $('sfx-toggle').addEventListener('change', (e) => { settings.sfx = e.target.checked; persistSave(); });
  $('reduce-flashing').addEventListener('change', (e) => {
    settings.reduceFlashing = e.target.checked;
    document.body.classList.toggle('reduce-flashing', e.target.checked);
    persistSave();
  });
  $('text-size-select').addEventListener('change', (e) => {
    settings.textSize = e.target.value;
    document.body.classList.toggle('text-large', e.target.value === 'large');
    document.body.classList.toggle('text-xlarge', e.target.value === 'xlarge');
    persistSave();
  });
  $('high-contrast-toggle').addEventListener('change', (e) => {
    settings.contrast = e.target.checked;
    document.body.classList.toggle('high-contrast', e.target.checked);
    persistSave();
  });
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('keydown', onKey);
}

// ------------------------------------------------------------------ boot
function boot() {
  try {
    initThree();
  } catch (err) {
    console.error('WebGL init failed', err);
    $('webgl-error').classList.remove('hidden');
  }
  wireButtons();
  applySettingsToDom();
  renderLevelCards();
  updateMenuLines();
  if (urlLevel >= 1 && urlLevel <= LEVELS.length) {
    // Deep link: jump straight into a level (unlocked check still
    // applies unless ?unlock=1).
    if (isLevelUnlocked(save, urlLevel) || urlUnlock) {
      startLevelById(urlLevel);
    } else {
      startDemo();
    }
  } else {
    startDemo();
  }
  requestAnimationFrame(animate);
}
boot();
