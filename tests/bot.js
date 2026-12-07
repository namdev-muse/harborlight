// Harborlight v0.2.0 — bot harness (anti-slop gates).
// Run: node tests/bot.js
//
// Gates:
//  - Decision bot (exact IDA* solver over optics + shutters +
//    lamp + oil + ships + guidance + turn, replayed through the
//    public act() hook) clears every level within budget, in
//    exactly parActions.
//  - No-input bot loses every level: waiting forever lets the
//    ships sail past unguided (the ship is the clock — it berths
//    or wrecks on a fixed turn, guidance or no guidance).
//  - Greedy myopic bot loses every level: it takes the action
//    that guides the most ships THIS tick, so on L1/L2 it never
//    spends a turn aiming (rotating gains 0 guidance now — it
//    waits while the ships sail past), and on L3 it keeps the lamp
//    lit and runs the oil dry.
//  - Spam bots lose every level: always rotate / always shutter /
//    always lamp the first legal cell in scan order, forever.
//  - Random-act bot (uniform random legal act each turn, 200 seeds
//    per level) wins 0/200 on every level: budgets sit at par+5
//    and the guidance windows are exact, so flailing spends the
//    turns before luck can aim every mirror, open every shutter
//    and guide every ship. (The first one-mirror L1 let random win
//    6/200 on a 3-action space; the shipped L1 is a two-mirror
//    bend with a west-sailing ship and a spare lens on the rack —
//    the same fix Millwright M1 needed.)
//  - M1 depth gates: mirror-only / lamp-only solvers find no clear
//    on any level; the oil-blind eager bot (lamp always lit) runs
//    dry on Level 3.
import {
  LEVELS, createRun, act, solve, legalActions, cloneRun, mulberry32,
  computeBeam, idx,
} from '../physics.js';

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  PASS ' + name);
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

const GUARD = 10000;

function playBot(board, choose) {
  const run = createRun(board);
  let guard = 0;
  while (run.phase === 'playing' && guard++ < GUARD) {
    const move = choose(run);
    if (!move) break;
    if (!act(run, move.tool, move.x, move.y)) break; // bot bug: illegal move
  }
  return run;
}

// Greedy myopic: maximise guidance gained THIS tick; ties broken by
// ships berthed, then by a fixed tool priority — WAIT first. A
// guide-now player never spends a turn on aiming while guiding
// works, and never aims at all when aiming gains nothing now: on
// L1/L2 it waits while the ships sail past (rotating gains 0
// guidance this tick), and on L3 it keeps the lamp lit and runs
// the oil dry. It cannot see setup moves or the oil gauge — a
// one-strategy player.
const GREEDY_PRIORITY = { wait: 0, lamp: 1, rotate: 2, place: 3, take: 4, shutter: 5 };
function greedyBot(run) {
  const legal = legalActions(run.board, run);
  const before = run.ships.reduce((a, s) => a + s.guidance, 0);
  const beforeBerthed = run.ships.filter((s) => s.berthed).length;
  let best = null;
  let bestKey = null;
  for (const a of legal) {
    const c = cloneRun(run);
    if (!act(c, a.tool, a.x, a.y)) continue;
    const guidance = c.ships.reduce((x, s) => x + s.guidance, 0) - before;
    const berthed = c.ships.filter((s) => s.berthed).length - beforeBerthed;
    const key = [guidance, berthed, -GREEDY_PRIORITY[a.tool]];
    let better = !bestKey;
    if (bestKey) {
      for (let i = 0; i < key.length; i++) {
        if (key[i] !== bestKey[i]) { better = key[i] > bestKey[i]; break; }
      }
    }
    if (better) { best = a; bestKey = key; }
  }
  return best;
}

// Spam: first legal action of one tool in scan order, forever
// (falls back to wait so the run always advances).
function spamBot(tool) {
  return (run) => legalActions(run.board, run).find((a) => a.tool === tool) || { tool: 'wait' };
}

// No-input: wait every turn.
function waitBot() {
  return { tool: 'wait' };
}

// Oil-blind eager bot: keep the lamp lit (light it if dim), place
// a lens when one stands in inventory, rotate a lens when some
// unguided ship is out of the beam now but would be in it after
// the turn — and never dim the lamp. On Level 3 it lights on turn
// 1 and never dims, so the oil (5) runs out on turn 5 while the
// Petrel is still at sea.
function eagerBotFactory() {
  return (run) => {
    const legal = legalActions(run.board, run);
    if (!run.lampLit) {
      const a = legal.find((x) => x.tool === 'lamp');
      if (a) return a;
    }
    const place = legal.find((a) => a.tool === 'place');
    if (place) return place;
    for (const o of run.optics) {
      if (o.type !== 'lens') continue;
      const c = cloneRun(run);
      if (!act(c, 'rotate', o.x, o.y)) continue;
      const beam = computeBeam(c.board, c.optics, c.shutterOpen, c.lampLit);
      const nowBeam = computeBeam(run.board, run.optics, run.shutterOpen, run.lampLit);
      const helps = run.ships.some((s) => !s.berthed && s.guidance < s.quota
        && !nowBeam.has(idx(run.board, s.x, s.y)) && beam.has(idx(run.board, s.x, s.y)));
      if (helps) return { tool: 'rotate', x: o.x, y: o.y };
    }
    return { tool: 'wait' };
  };
}

// Random: uniform random legal act (seeded).
function randomBot(seed) {
  const rng = mulberry32(seed);
  return (run) => {
    const legal = legalActions(run.board, run);
    if (!legal.length) return null;
    return legal[Math.floor(rng() * legal.length)];
  };
}

for (const board of LEVELS) {
  // Decision bot: solver path through public act().
  const t0 = Date.now();
  const sol = solve(board);
  const run = createRun(board);
  let ok = !!sol;
  if (sol) for (const m of sol.path) { if (!act(run, m.tool, m.x, m.y)) ok = false; }
  check(`L${board.id} decision bot clears at exactly par ${board.parActions}`,
    ok && sol.actions === board.parActions && run.phase === 'won' && run.turn === board.parActions,
    `phase=${run.phase} turn=${run.turn} (${Date.now() - t0}ms)`);

  const g = playBot(board, greedyBot);
  check(`L${board.id} greedy myopic bot loses`, g.phase === 'lost', `${g.phase}/${g.failReason}`);

  const sr = playBot(board, spamBot('rotate'));
  check(`L${board.id} spam-rotate bot loses`, sr.phase === 'lost', `${sr.phase}/${sr.failReason}`);

  const ss = playBot(board, spamBot('shutter'));
  check(`L${board.id} spam-shutter bot loses`, ss.phase === 'lost', `${ss.phase}/${ss.failReason}`);

  const sl = playBot(board, spamBot('lamp'));
  check(`L${board.id} spam-lamp bot loses`, sl.phase === 'lost', `${sl.phase}/${sl.failReason}`);

  const w = playBot(board, waitBot);
  check(`L${board.id} no-input (wait) bot loses`, w.phase === 'lost', `${w.phase}/${w.failReason}`);

  let wins = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = playBot(board, randomBot(seed * 7919 + board.id));
    if (r.phase === 'won') wins++;
  }
  check(`L${board.id} random-act bot wins 0/200`, wins === 0, `${wins}/200 won`);
}

// --- M1 depth gates: one-strategy play must fail -------------------------------
for (const board of LEVELS) {
  const mirrorOnly = solve(board, { onlyMirror: true, maxStates: 1500000 });
  check(`L${board.id} mirror-only solver cannot clear it`, mirrorOnly === null,
    mirrorOnly ? `clears at ${mirrorOnly.actions}` : '');
  const lampOnly = solve(board, { onlyLamp: true, maxStates: 1500000 });
  check(`L${board.id} lamp-only solver cannot clear it`, lampOnly === null,
    lampOnly ? `clears at ${lampOnly.actions}` : '');
}
{
  const l3 = LEVELS.find((b) => b.id === 3);
  const e = playBot(l3, eagerBotFactory());
  check('L3 oil-blind eager bot loses (oilout)',
    e.phase === 'lost' && e.failReason === 'oilout', `${e.phase}/${e.failReason} turn=${e.turn} oil=${e.oil}`);
  // The oil system itself is proven in smoke.js (Oil Lab + the
  // oil-blind L3 line); the relaxed ignoreOil solver is not a
  // screen — its optimum coincides with the real par path, because
  // the ship lanes, not the oil, bind the relaxed problem.
}

console.log(failed ? `\nbot: ${failed} FAILED` : '\nbot: all gates passed');
process.exit(failed ? 1 : 0);
