// Harborlight v0.2.1 — pure simulation core (no DOM, no Three.js).
//
// A 3D lighthouse beam-routing puzzle. The ONE verb: AIM THE LIGHT.
// Each turn the player performs ONE action — ROTATE a mirror or lens
// 90°, PLACE or TAKE a lens on a mount, open/close a SHUTTER,
// LIGHT/DIM the lamp, or WAIT — then the sim advances one tick:
// the beam travels from the lamp through mirrors, lenses and open
// shutters, each ship on the beam gains one guidance, and every ship
// advances one cell along its approach lane. Guide every ship to its
// berth before its deadline, inside the turn budget, without the
// lamp running dry.
//
// Every input is a discrete tap (click a cell / keyboard cursor +
// confirm), never a hold, so tap-only playtest tooling can genuinely
// play it (Tide/Cycle lessons). The beam path, lit ships, oil gauge
// and ship schedule show where things ARE (state), never where to
// act: no suggested mirror, no beam preview of uncommitted moves,
// no next-step oracle (Orbit lesson).
//
// Coordinates: grid cells (x east, y south, matching map rows).
//
// Deterministic: levels are hand-built from fixed definitions; the
// beam/ships/oil rules and the IDA* solver give identical results
// for identical inputs. No Math.random anywhere in the sim.
//
// Beam model (deterministic, cell-stepped):
//  - The beam leaves the lamp cell in the lamp's facing (N/E/S/W)
//    and steps cell by cell. Rock absorbs it; the board edge ends it.
//  - A '/' mirror turns N→E, E→N, S→W, W→S. A '\' mirror turns
//    N→W, W→N, S→E, E→S. A lens (placeable splitter) lets the beam
//    continue straight AND turn 90° in its orientation ('/' or '\'
//    — the turn branch is the mirror reflection for that
//    orientation). A shut shutter absorbs the beam; an open shutter
//    passes it. Ships never block the beam.
//  - Beam contact with a ship's current cell during a tick adds +1
//    guidance to that ship. A ship that reaches its berth with
//    guidance >= quota is safely berthed; one that arrives short
//    is wrecked ('wrecked').
//
// Depth systems (seeded at M1, LIVE from M4 — Millwright pattern):
//  (a) Oil economy — the lamp burns 1 oil per lit tick; dimming
//      saves oil but shines no beam. Level 1–2 oil can never run
//      out inside the budget (oil = budget + 1 — no bite); Level 3
//      runs oil 5 against a par path that burns 3–4 lit ticks, so
//      an always-lit player runs dry ('oilout').
//  (b) Ship schedule — every ship posts a deadline in turns: a
//      ship whose guidance quota is still unmet when its deadline
//      turn ends fails the run ('late') — even though it has not
//      reached its berth yet. Levels 1–2 run deadlines one past
//      the budget (no bite — the budget always ends the run
//      first); Level 3 staggers them (4/3/6) so the guiding order
//      is itself a decision: the Cormorant must be fully guided by
//      turn 3, the Petrel by turn 6.
// The systems interact (M4): oil scarcity changes which ships can
// be lit when; deadlines change which ship gets the beam first. A
// one-strategy bot (mirror-only / lamp-only / greedy / oil-blind)
// must fail late levels — proven on synthetic boards in the tests.

export const VERSION = '0.2.1';
export const SAVE_KEY = 'harborlight-save-v1';

export const TOOLS = ['rotate', 'place', 'take', 'shutter', 'lamp', 'wait'];
export const SCORE = { clear: 1000, ship: 300, guidance: 25, spareTurn: 50 };

export function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- levels
// Levels are authored as ASCII maps so the harbor reads at a glance:
//   '#' rock (absorbs the beam)   '.' open sea
//   'L' lamp                      '/' mirror, slash orientation
//   '\' mirror, backslash         'a' lens, '/' orientation
//   'b' lens, '\' orientation     'o' empty lens mount
//   'c' shutter (shut)            'C' shutter (open)
// Ships live in def.ships (they sail the sea, they are not map
// chars): { x, y, dx, dy, quota, deadline, name, berth: {x, y} }.
// The lamp's facing lives in def.lamp = { facing: 'N'|'E'|'S'|'W' }.
// parActions is certified by the IDA* solver below (tests/bot.js
// replays it through the public act() hook); budgets sit at
// par + 5 tuned so a random-act bot wins 0/200 on every level
// (the anti-slop gate outranks convenience — Windward Ledger M1
// lesson).

const TERRAIN = {
  '#': 'rock', '.': 'sea', 'L': 'lamp',
  '/': 'mirror', '\\': 'mirror', 'a': 'lens', 'b': 'lens',
  'o': 'mount', 'c': 'shutter', 'C': 'shutter',
};

const DIRS = {
  N: { dx: 0, dy: -1 }, E: { dx: 1, dy: 0 },
  S: { dx: 0, dy: 1 }, W: { dx: -1, dy: 0 },
};
export const DIR_LIST = ['N', 'E', 'S', 'W'];

// Mirror reflection: '/' turns N→E, E→N, S→W, W→S;
// '\' turns N→W, W→N, S→E, E→S.
export function reflect(dir, orient) {
  if (orient === '/') return { N: 'E', E: 'N', S: 'W', W: 'S' }[dir];
  return { N: 'W', W: 'N', S: 'E', E: 'S' }[dir];
}

export function parseLevel(def) {
  const rows = def.map.length;
  const cols = def.map[0].length;
  const terrain = [];
  const optics = [];
  const mounts = [];
  const shutters = [];
  let lamp = null;
  for (let y = 0; y < rows; y++) {
    if (def.map[y].length !== cols) throw new Error(`level ${def.id}: ragged map row ${y}`);
    for (let x = 0; x < cols; x++) {
      const ch = def.map[y][x];
      const t = TERRAIN[ch];
      if (!t) throw new Error(`level ${def.id}: unknown map char '${ch}'`);
      terrain.push(t);
      if (ch === '/') optics.push({ x, y, type: 'mirror', orient: '/' });
      if (ch === '\\') optics.push({ x, y, type: 'mirror', orient: '\\' });
      if (ch === 'a') optics.push({ x, y, type: 'lens', orient: '/' });
      if (ch === 'b') optics.push({ x, y, type: 'lens', orient: '\\' });
      if (ch === 'o') mounts.push({ x, y });
      if (ch === 'c') shutters.push({ x, y, open: false });
      if (ch === 'C') shutters.push({ x, y, open: true });
      if (ch === 'L') lamp = { x, y, facing: (def.lamp && def.lamp.facing) || 'E' };
    }
  }
  if (!lamp) throw new Error(`level ${def.id}: no lamp`);
  if (!DIR_LIST.includes(lamp.facing)) throw new Error(`level ${def.id}: bad lamp facing '${lamp.facing}'`);
  const ships = (def.ships || []).map((s) => {
    if (terrain[s.y * cols + s.x] !== 'sea') {
      throw new Error(`level ${def.id}: ship ${s.name} at (${s.x},${s.y}) is not on open sea`);
    }
    if (terrain[s.berth.y * cols + s.berth.x] !== 'sea') {
      throw new Error(`level ${def.id}: ship ${s.name} berth (${s.berth.x},${s.berth.y}) is not on open sea`);
    }
    if (Math.abs(s.dx) + Math.abs(s.dy) !== 1) {
      throw new Error(`level ${def.id}: ship ${s.name} has a non-unit lane direction`);
    }
    return { ...s, berth: { ...s.berth } };
  });
  if (ships.length === 0) throw new Error(`level ${def.id}: no ships`);
  return {
    ...def,
    cols,
    rows,
    terrain,
    optics,
    mounts,
    shutters,
    lamp,
    ships,
    inventory: def.inventory || 0,
    oilStart: def.oilStart ?? (def.budget + 1),
  };
}

export const LEVELS = [
  parseLevel({
    id: 1,
    name: 'First Light',
    hint: 'The lamp drinks oil every lit tick — aim first, then light. Both mirrors stand wrong: turn each to face the lane, light the lamp, and keep the Kestrel in the beam until she reaches the pier.',
    map: [
      '###########',
      '#.........#',
      '#L../...o.#',
      '#.........#',
      '#.........#',
      '#.../.....#',
      '###########',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 9, y: 5, dx: -1, dy: 0, quota: 4, deadline: 12, name: 'Kestrel', berth: { x: 3, y: 5 } },
    ],
    inventory: 1,
    oilStart: 12,
    budget: 11, parActions: 6,
    parPath: [
      { tool: 'rotate', x: 4, y: 2 }, { tool: 'rotate', x: 4, y: 5 },
      { tool: 'lamp', x: 1, y: 2 },
      { tool: 'wait' }, { tool: 'wait' }, { tool: 'wait' },
    ],
  }),
  parseLevel({
    id: 2,
    name: 'Two Channels',
    hint: 'Two channels, two shutters, two ships — and one mirror that can aim at only one channel at a time. Each shutter must stand open or its channel stays dark; the Kestrel is due at the pier first.',
    map: [
      '###########',
      '#.........#',
      '#.../c....#',
      '#L../.....#',
      '#...\\...c.#',
      '#.........#',
      '###########',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 6, y: 2, dx: 1, dy: 0, quota: 2, deadline: 12, name: 'Kestrel', berth: { x: 9, y: 2 } },
      { x: 3, y: 4, dx: 1, dy: 0, quota: 2, deadline: 12, name: 'Meridian', berth: { x: 9, y: 4 } },
    ],
    oilStart: 12,
    budget: 11, parActions: 6,
    parPath: [
      { tool: 'lamp', x: 1, y: 3 }, { tool: 'shutter', x: 5, y: 2 },
      { tool: 'wait' }, { tool: 'rotate', x: 4, y: 3 },
      { tool: 'shutter', x: 8, y: 4 }, { tool: 'wait' },
    ],
  }),
  parseLevel({
    id: 3,
    name: 'Three Ships',
    hint: 'Three ships, one lens, and oil enough for five lit ticks — no more. The lens splits the beam: straight down the Albatross lane, and a branch up the Cormorant column or down to the Petrel. The Cormorant must be fully guided by turn 3, the Petrel by turn 6. Light only while a ship stands in the beam, and dim the lamp once the last ship is guided.',
    map: [
      '############',
      '#..........#',
      '#..........#',
      '#..........#',
      '#L...o.....#',
      '#..........#',
      '#....\\.....#',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 7, y: 4, dx: 1, dy: 0, quota: 2, deadline: 4, name: 'Albatross', berth: { x: 10, y: 4 } },
      { x: 5, y: 1, dx: 0, dy: 1, quota: 2, deadline: 3, name: 'Cormorant', berth: { x: 5, y: 5 } },
      { x: 2, y: 6, dx: 1, dy: 0, quota: 1, deadline: 6, name: 'Petrel', berth: { x: 10, y: 6 } },
    ],
    inventory: 1,
    oilStart: 5,
    budget: 13, parActions: 8,
    parPath: [
      { tool: 'place', x: 5, y: 4 }, { tool: 'lamp', x: 1, y: 4 },
      { tool: 'wait' }, { tool: 'rotate', x: 5, y: 4 },
      { tool: 'lamp', x: 1, y: 4 }, { tool: 'wait' },
      { tool: 'wait' }, { tool: 'wait' },
    ],
  }),
  // H4–H12 (M2 harbor craft): parPath is the IDA* solver's own path,
  // replayed to a win at exactly par. Par is pinned to the longest
  // lane (a ship berths the moment it arrives guided), so the curve
  // is in systems, not par — see milestones.md.
  parseLevel({
    id: 4,
    name: 'Borrowed Light',
    hint: 'The brass lens on the north pier (C2) is spare — take it with LENS, set it on the empty mount in the lamp column (E4), and light the lamp only when the Dory is in the beam: the oil will last a single lit tick.',
    map: [
      '##########',
      '#.b..../.#',
      '#\\..../o.#',
      '#...o....#',
      '#L../.c.c#',
      '##########',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 5, y: 3, dx: 1, dy: 0, quota: 1, deadline: 3, name: 'Dory', berth: { x: 8, y: 3 } },
    ],
    inventory: 0,
    oilStart: 1,
    budget: 8, parActions: 3,
    parPath: [
      { tool: 'take', x: 2, y: 1 }, { tool: 'place', x: 4, y: 3 },
      { tool: 'lamp', x: 1, y: 4 },
    ],
  }),
  parseLevel({
    id: 5,
    name: 'Shutter Maze',
    hint: 'The beam must pass two shutters to reach the lower pier, and the upper mirror stands wrong. Open the shutters on the lamp row and the pier column, turn the mirror, and light the lamp only on the last tick — the oil is a single draught.',
    map: [
      '############',
      '#....../...#',
      '#L.c./../c.#',
      '#..........#',
      '#.\\..c.o.\\.#',
      '#.c..\\.....#',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 6, y: 5, dx: 1, dy: 0, quota: 1, deadline: 4, name: 'Cormorant', berth: { x: 10, y: 5 } },
    ],
    inventory: 0,
    oilStart: 1,
    budget: 9, parActions: 4,
    parPath: [
      { tool: 'shutter', x: 3, y: 2 }, { tool: 'shutter', x: 5, y: 4 },
      { tool: 'rotate', x: 5, y: 2 }, { tool: 'lamp', x: 1, y: 2 },
    ],
  }),
  parseLevel({
    id: 6,
    name: 'Two Lanes, One Lens',
    hint: 'One lens splits the beam: straight down the Kestrel lane, and a branch up the Heron column. Set the lens on the mount where the lamp row meets the pier column, turn the upper mirror, and light the lamp on the third tick — the oil lasts three lit ticks, no more.',
    map: [
      '############',
      '#L./..../..#',
      '#.c........#',
      '#..........#',
      '#..\\.o..c..#',
      '#..........#',
      '#.\\.....o/.#',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 6, y: 4, dx: 1, dy: 0, quota: 2, deadline: 4, name: 'Kestrel', berth: { x: 10, y: 4 } },
      { x: 5, y: 6, dx: 0, dy: -1, quota: 2, deadline: 4, name: 'Heron', berth: { x: 5, y: 1 } },
    ],
    inventory: 1,
    oilStart: 3,
    budget: 10, parActions: 5,
    parPath: [
      { tool: 'place', x: 5, y: 4 }, { tool: 'rotate', x: 3, y: 1 },
      { tool: 'lamp', x: 1, y: 1 }, { tool: 'shutter', x: 8, y: 4 },
      { tool: 'shutter', x: 2, y: 2 },
    ],
  }),
  parseLevel({
    id: 7,
    name: 'Oil and Order',
    hint: 'The mirror starts throwing south to the Petrel lane — turn it north for the Albatross first, then throw it south. One mirror, never both lanes at once; the oil lasts four lit ticks, so the lamp must go dark for exactly one tick between the two ships.',
    map: [
      '############',
      '#..../.....#',
      '#.\\.....oc.#',
      '#L...\\../..#',
      '#..c.......#',
      '#....\\.....#',
      '#..........#',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 7, y: 1, dx: 1, dy: 0, quota: 2, deadline: 3, name: 'Albatross', berth: { x: 10, y: 1 } },
      { x: 4, y: 5, dx: 1, dy: 0, quota: 2, deadline: 6, name: 'Petrel', berth: { x: 10, y: 5 } },
    ],
    inventory: 0,
    oilStart: 4,
    budget: 11, parActions: 6,
    parPath: [
      { tool: 'rotate', x: 5, y: 3 }, { tool: 'lamp', x: 1, y: 3 },
      { tool: 'shutter', x: 9, y: 2 }, { tool: 'rotate', x: 5, y: 3 },
      { tool: 'lamp', x: 1, y: 3 }, { tool: 'lamp', x: 1, y: 3 },
    ],
  }),
  parseLevel({
    id: 8,
    name: 'Three Bells',
    hint: 'Three ships, three deadlines — the Albatross must be fully guided by turn 3, the Kestrel by turn 4, the Heron by turn 5. One mirror throws the beam north or south; guide the north ship first, then throw the mirror south and let the split lens carry the other two home. The oil lasts four lit ticks.',
    map: [
      '############',
      '#./........#',
      '#...\\...o..#',
      '#L\\...../c.#',
      '#..........#',
      '#.\\..a.....#',
      '#........./#',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 3, y: 1, dx: 1, dy: 0, quota: 2, deadline: 3, name: 'Albatross', berth: { x: 10, y: 1 } },
      { x: 6, y: 5, dx: 1, dy: 0, quota: 1, deadline: 4, name: 'Kestrel', berth: { x: 10, y: 5 } },
      { x: 5, y: 6, dx: 0, dy: -1, quota: 2, deadline: 5, name: 'Heron', berth: { x: 5, y: 1 } },
    ],
    inventory: 0,
    oilStart: 4,
    budget: 12, parActions: 7,
    parPath: [
      { tool: 'rotate', x: 2, y: 3 }, { tool: 'lamp', x: 1, y: 3 },
      { tool: 'rotate', x: 2, y: 3 }, { tool: 'rotate', x: 4, y: 2 },
      { tool: 'lamp', x: 1, y: 3 }, { tool: 'rotate', x: 8, y: 3 },
      { tool: 'shutter', x: 9, y: 3 },
    ],
  }),
  parseLevel({
    id: 9,
    name: 'The Long Carry',
    hint: 'The north light needs a lens it does not have — borrow the brass lens on the east pier (J3), set it on the mount above the lamp, and open the shutter on the lamp row first. The Albatross must be fully guided by turn 5, the Meridian by turn 8, and the oil lasts four lit ticks: the lamp must go dark for one tick while the mirror is thrown south.',
    map: [
      '############',
      '..o...../...',
      '...../...b..',
      'Lc/.........',
      '........o...',
      '..\\......c..',
      '............',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 3, y: 1, dx: 1, dy: 0, quota: 2, deadline: 5, name: 'Albatross', berth: { x: 11, y: 1 } },
      { x: 3, y: 5, dx: 1, dy: 0, quota: 2, deadline: 8, name: 'Meridian', berth: { x: 11, y: 5 } },
    ],
    inventory: 0,
    oilStart: 4,
    budget: 13, parActions: 8,
    parPath: [
      { tool: 'shutter', x: 1, y: 3 }, { tool: 'take', x: 9, y: 2 },
      { tool: 'place', x: 2, y: 1 }, { tool: 'lamp', x: 0, y: 3 },
      { tool: 'shutter', x: 9, y: 5 }, { tool: 'rotate', x: 2, y: 3 },
      { tool: 'lamp', x: 0, y: 3 }, { tool: 'lamp', x: 0, y: 3 },
    ],
  }),
  parseLevel({
    id: 10,
    name: 'The Second Gate',
    hint: 'Two shutters guard two channels — and the north light needs a lens it does not have: borrow the brass lens on the east pier (J3) and set it on the mount above the lamp. The Albatross must be fully guided by turn 5 and the Meridian by turn 9; the oil lasts five lit ticks, so the lamp must go dark for one tick while the south gate is opened and the mirror is thrown.',
    map: [
      '############',
      '..o...../...',
      '...../...b..',
      'Lc/.........',
      '........o...',
      '..\\..c...c..',
      '............',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 1, y: 1, dx: 1, dy: 0, quota: 2, deadline: 5, name: 'Albatross', berth: { x: 10, y: 1 } },
      { x: 3, y: 5, dx: 1, dy: 0, quota: 2, deadline: 9, name: 'Meridian', berth: { x: 11, y: 5 } },
    ],
    inventory: 0,
    oilStart: 5,
    budget: 14, parActions: 9,
    parPath: [
      { tool: 'shutter', x: 1, y: 3 }, { tool: 'take', x: 9, y: 2 },
      { tool: 'place', x: 2, y: 1 }, { tool: 'lamp', x: 0, y: 3 },
      { tool: 'shutter', x: 5, y: 5 }, { tool: 'rotate', x: 8, y: 1 },
      { tool: 'rotate', x: 2, y: 3 }, { tool: 'lamp', x: 0, y: 3 },
      { tool: 'rotate', x: 8, y: 1 },
    ],
  }),
  parseLevel({
    id: 11,
    name: 'The Split Lantern',
    hint: 'Borrow the brass lens on the east pier (J3) and set it on the mount above the lamp; the east lens on the north row splits the beam south to the third ship. The Albatross must be fully guided by turn 5, the Petrel needs only one lit tick before it reaches its berth on turn 4, the Meridian by turn 10, and the oil lasts five lit ticks, so the lamp must go dark while the south gate is opened and the mirror is thrown.',
    map: [
      '############',
      '..o...b.....',
      '...../...b..',
      'Lc/.........',
      '........o...',
      '..\\..c...c..',
      '......../...',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 1, y: 1, dx: 1, dy: 0, quota: 2, deadline: 5, name: 'Albatross', berth: { x: 11, y: 1 } },
      { x: 1, y: 5, dx: 1, dy: 0, quota: 2, deadline: 10, name: 'Meridian', berth: { x: 11, y: 5 } },
      { x: 6, y: 2, dx: 0, dy: 1, quota: 1, deadline: 4, name: 'Petrel', berth: { x: 6, y: 6 } },
    ],
    inventory: 0,
    oilStart: 5,
    budget: 15, parActions: 10,
    parPath: [
      { tool: 'shutter', x: 1, y: 3 }, { tool: 'lamp', x: 0, y: 3 },
      { tool: 'take', x: 9, y: 2 }, { tool: 'place', x: 2, y: 1 },
      { tool: 'rotate', x: 2, y: 3 }, { tool: 'lamp', x: 0, y: 3 },
      { tool: 'rotate', x: 6, y: 1 }, { tool: 'shutter', x: 5, y: 5 },
      { tool: 'shutter', x: 9, y: 5 }, { tool: 'lamp', x: 0, y: 3 },
    ],
  }),
  parseLevel({
    id: 12,
    name: 'The Longest Night',
    hint: 'Every lesson at once: borrow the brass lens on the east pier (J3), open both gates, split the beam south, and mind the oil. The Albatross sails the whole north row and must be fully guided by turn 5, the Petrel needs one lit tick before its berth on turn 4, the Meridian by turn 11 — and the oil lasts five lit ticks, so the lamp must go dark while the south gate is opened and the mirror is thrown.',
    map: [
      '############',
      '..o...b.....',
      '...../...b..',
      'Lc/.........',
      '........o...',
      '..\\..c...c..',
      '......../...',
      '############',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 0, y: 1, dx: 1, dy: 0, quota: 2, deadline: 5, name: 'Albatross', berth: { x: 11, y: 1 } },
      { x: 1, y: 5, dx: 1, dy: 0, quota: 2, deadline: 11, name: 'Meridian', berth: { x: 11, y: 5 } },
      { x: 6, y: 2, dx: 0, dy: 1, quota: 1, deadline: 4, name: 'Petrel', berth: { x: 6, y: 6 } },
    ],
    inventory: 0,
    oilStart: 5,
    budget: 16, parActions: 11,
    parPath: [
      { tool: 'shutter', x: 1, y: 3 }, { tool: 'take', x: 9, y: 2 },
      { tool: 'lamp', x: 0, y: 3 }, { tool: 'place', x: 2, y: 1 },
      { tool: 'rotate', x: 2, y: 3 }, { tool: 'rotate', x: 2, y: 3 },
      { tool: 'lamp', x: 0, y: 3 }, { tool: 'rotate', x: 6, y: 1 },
      { tool: 'rotate', x: 6, y: 1 }, { tool: 'shutter', x: 1, y: 3 },
      { tool: 'shutter', x: 1, y: 3 },
    ],
  }),

];

export function levelById(id) {
  return LEVELS.find((l) => l.id === id) || null;
}

// ---------------------------------------------------------------- grid helpers
export function inBounds(board, x, y) {
  return x >= 0 && y >= 0 && x < board.cols && y < board.rows;
}
export function idx(board, x, y) { return y * board.cols + x; }
export function cellXY(board, i) { return { x: i % board.cols, y: Math.floor(i / board.cols) }; }

function opticAt(optics, x, y) {
  return optics.find((o) => o.x === x && o.y === y) || null;
}
function shutterAt(board, shutterOpen, x, y) {
  const i = board.shutters.findIndex((s) => s.x === x && s.y === y);
  return i < 0 ? null : { def: board.shutters[i], open: shutterOpen[i], index: i };
}

// ---------------------------------------------------------------- beam
// The beam's lit cells (indices into board.terrain) for a run's
// current optics/shutter/lamp state. A ray worklist: mirrors turn
// the ray, lenses fork it (straight + turned branch), shut shutters
// and rock absorb it. A (cell, direction) visited set keeps mirror
// loops finite. The lamp cell itself is the source, not a lit cell.
//
// computeBeamPaths returns the same walk as (cell, direction) steps
// so the renderer can draw a visible ray per step (M2 beam-ray fix:
// the M1 playtest could only infer the beam from pips, never see
// it). computeBeam is derived from it so the sim and the picture
// can never disagree.
export function computeBeamPaths(board, optics, shutterOpen, lampLit) {
  const steps = [];
  if (!lampLit) return steps;
  const seen = new Set();
  const stack = [{ x: board.lamp.x, y: board.lamp.y, dir: board.lamp.facing }];
  while (stack.length) {
    const ray = stack.pop();
    let cx = ray.x;
    let cy = ray.y;
    let dir = ray.dir;
    for (;;) {
      cx += DIRS[dir].dx;
      cy += DIRS[dir].dy;
      if (!inBounds(board, cx, cy)) break;
      const key = `${cx},${cy},${dir}`;
      if (seen.has(key)) break;
      seen.add(key);
      const t = board.terrain[idx(board, cx, cy)];
      if (t === 'rock') break;
      steps.push({ x: cx, y: cy, dir });
      const o = opticAt(optics, cx, cy);
      if (o) {
        const turned = reflect(dir, o.orient);
        if (o.type === 'lens') {
          stack.push({ x: cx, y: cy, dir: turned });
          continue; // the straight branch keeps going
        }
        dir = turned;
        continue;
      }
      if (t === 'shutter') {
        const s = shutterAt(board, shutterOpen, cx, cy);
        if (s && !s.open) break;
      }
    }
  }
  return steps;
}

export function computeBeam(board, optics, shutterOpen, lampLit) {
  return new Set(computeBeamPaths(board, optics, shutterOpen, lampLit)
    .map((s) => idx(board, s.x, s.y)));
}

// ---------------------------------------------------------------- runs
export function createRun(board) {
  const run = {
    board,
    optics: board.optics.map((o) => ({ ...o })),
    shutterOpen: board.shutters.map((s) => s.open),
    lampLit: false,
    oil: board.oilStart,
    ships: board.ships.map((s) => ({ ...s, berth: { ...s.berth }, guidance: 0, berthed: false })),
    inventory: board.inventory,
    turn: 0,
    phase: 'playing', // 'playing' | 'won' | 'lost'
    failReason: null, // 'wrecked' | 'oilout' | 'late' | 'budget'
    deniedReason: null,
    lastEvent: null,
    score: 0,
    scoreParts: null,
  };
  return run;
}

export function startRun(levelId) {
  const board = levelById(levelId);
  if (!board) return null;
  return createRun(board);
}

export function shipsRemaining(run) {
  return run.ships.filter((s) => !s.berthed).length;
}

export function finishScore(run) {
  const berthed = run.ships.filter((s) => s.berthed).length;
  const guidanceTotal = run.ships.reduce((a, s) => a + s.guidance, 0);
  if (run.phase === 'won') {
    const spare = Math.max(0, run.board.budget - run.turn) * SCORE.spareTurn;
    run.scoreParts = {
      clear: SCORE.clear,
      ships: berthed * SCORE.ship,
      guidance: guidanceTotal * SCORE.guidance,
      spare,
    };
    run.score = SCORE.clear + berthed * SCORE.ship + guidanceTotal * SCORE.guidance + spare;
  } else {
    run.scoreParts = { ships: berthed * SCORE.ship, guidance: guidanceTotal * SCORE.guidance };
    run.score = berthed * SCORE.ship + guidanceTotal * SCORE.guidance;
  }
  return run.score;
}

// Clear ranks by turns vs solver par: S ≤ par+1, A ≤ par+4, B otherwise.
export function rankFor(run) {
  if (run.phase !== 'won') return null;
  if (run.turn <= run.board.parActions + 1) return 'S';
  if (run.turn <= run.board.parActions + 4) return 'A';
  return 'B';
}

// ---------------------------------------------------------------- tick
// One deterministic tick after the player's action. Mutates the run;
// returns the tick report (guided ships, berthed ships, wreck).
function tick(run) {
  const beam = computeBeam(run.board, run.optics, run.shutterOpen, run.lampLit);
  const guided = [];
  for (let i = 0; i < run.ships.length; i++) {
    const s = run.ships[i];
    if (s.berthed) continue;
    if (beam.has(idx(run.board, s.x, s.y))) {
      s.guidance += 1;
      guided.push({ ship: i, guidance: s.guidance });
    }
  }
  // Every ship at sea advances one cell along its lane.
  const berthed = [];
  let wrecked = null;
  for (let i = 0; i < run.ships.length; i++) {
    const s = run.ships[i];
    if (s.berthed) continue;
    const nx = s.x + s.dx;
    const ny = s.y + s.dy;
    const atBerth = nx === s.berth.x && ny === s.berth.y;
    // A lane ends at rock or the board edge — ships sail straight
    // through mirrors, lenses, mounts, shutters and the lamp cell
    // (the beam path crosses their lanes), so only rock ends a lane.
    const laneEnd = !inBounds(run.board, nx, ny)
      || run.board.terrain[idx(run.board, nx, ny)] === 'rock';
    if (atBerth || laneEnd) {
      s.x = nx; s.y = ny;
      if (s.guidance >= s.quota) {
        s.berthed = true;
        berthed.push(i);
      } else {
        wrecked = i;
      }
    } else {
      s.x = nx; s.y = ny;
    }
  }
  // The lamp drinks oil on every lit tick.
  if (run.lampLit) run.oil -= 1;
  return { guided, berthed, wrecked, beam };
}

// ---------------------------------------------------------------- actions
// Denial reasons (named, free, never silent):
//  'offboard' 'badcell' 'none' 'badtool'
//  rotate: 'nomirror' (no mirror or lens there to turn)
//  place: 'empty' (no spare lens) 'occupied' (the mount already
//  holds a lens) 'nomount' (no mount there at all — a lens only
//  fits on an empty mount). The old code returned 'occupied' for
//  every non-mount cell, so the denial read "That mount already
//  holds a lens" on open sea and on mirrors (M2 live playtest
//  NO-GO finding, 2026-12-08): the reason must name the actual
//  problem.
//  take: 'nolens' (no placed lens there to take)
//  shutter: 'noshutter' (no shutter gate there)
//  lamp: 'nolamp' (that cell is not the lamp) 'dry' (no oil to light)
export function rotateDenial(board, run, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  if (!opticAt(run.optics, x, y)) return 'nomirror';
  return null;
}

export function placeDenial(board, run, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  if (!board.mounts.some((m) => m.x === x && m.y === y)) return 'nomount';
  if (opticAt(run.optics, x, y)) return 'occupied';
  if (run.inventory <= 0) return 'empty';
  return null;
}

export function takeDenial(board, run, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  const o = opticAt(run.optics, x, y);
  if (!o || o.type !== 'lens') return 'nolens';
  return null;
}

export function shutterDenial(board, run, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  if (!shutterAt(board, run.shutterOpen, x, y)) return 'noshutter';
  return null;
}

export function lampDenial(board, run, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  if (board.lamp.x !== x || board.lamp.y !== y) return 'nolamp';
  if (!run.lampLit && run.oil <= 0) return 'dry';
  return null;
}

// Apply one action's direct effect (no tick). Assumes legality was
// checked. Returns the event kind.
function applyAction(run, tool, x, y) {
  if (tool === 'rotate') {
    const o = opticAt(run.optics, x, y);
    o.orient = o.orient === '/' ? '\\' : '/';
    return 'rotate';
  }
  if (tool === 'place') {
    run.optics.push({ x, y, type: 'lens', orient: '/' });
    run.inventory -= 1;
    return 'place';
  }
  if (tool === 'take') {
    const i = run.optics.findIndex((o) => o.x === x && o.y === y && o.type === 'lens');
    run.optics.splice(i, 1);
    run.inventory += 1;
    return 'take';
  }
  if (tool === 'shutter') {
    const i = run.board.shutters.findIndex((s) => s.x === x && s.y === y);
    run.shutterOpen[i] = !run.shutterOpen[i];
    return run.shutterOpen[i] ? 'shutterOpen' : 'shutterShut';
  }
  if (tool === 'lamp') {
    run.lampLit = !run.lampLit;
    return run.lampLit ? 'lampOn' : 'lampOff';
  }
  return 'wait';
}

// One player action, then the sim advances one tick.
//  - A successful action consumes the turn; denied actions cost 0,
//    change nothing, and NAME the reason (run.deniedReason).
//  - After the tick: a wrecked ship loses first (the harbor is
//    ruined even on a berthing tick); then all ships berthed wins;
//    then the lamp running dry with ships at sea loses ('oilout');
//    then a missed deadline loses ('late'); then the spent budget
//    loses ('budget').
// Returns true when the action happened.
export function act(run, tool, x, y) {
  run.deniedReason = null;
  run.lastEvent = null;
  if (run.phase !== 'playing') { run.deniedReason = 'none'; return false; }
  if (!TOOLS.includes(tool)) { run.deniedReason = 'badtool'; return false; }
  if (tool !== 'wait') {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      run.deniedReason = 'badcell'; return false;
    }
  }
  const board = run.board;
  let denial = null;
  if (tool === 'rotate') denial = rotateDenial(board, run, x, y);
  else if (tool === 'place') denial = placeDenial(board, run, x, y);
  else if (tool === 'take') denial = takeDenial(board, run, x, y);
  else if (tool === 'shutter') denial = shutterDenial(board, run, x, y);
  else if (tool === 'lamp') denial = lampDenial(board, run, x, y);
  if (denial) { run.deniedReason = denial; return false; }

  const kind = applyAction(run, tool, x, y);
  run.turn += 1;

  const res = tick(run);
  run.lastEvent = {
    kind, tool, x: tool === 'wait' ? null : x, y: tool === 'wait' ? null : y,
    lit: run.lampLit, oil: run.oil,
    guided: res.guided,
    berthed: res.berthed,
    wrecked: res.wrecked,
  };

  if (res.wrecked !== null) {
    run.phase = 'lost';
    run.failReason = 'wrecked';
    finishScore(run);
  } else if (run.ships.every((s) => s.berthed)) {
    run.phase = 'won';
    finishScore(run);
  } else if (run.oil <= 0) {
    run.phase = 'lost';
    run.failReason = 'oilout';
    finishScore(run);
  } else if (run.ships.some((s) => !s.berthed && s.guidance < s.quota && run.turn >= s.deadline)) {
    // A deadline is about GUIDANCE, not arrival: the quota must be
    // met by the deadline turn, even though the ship has not
    // reached its berth yet. (A berth-arrival deadline could never
    // bite — a ship's arrival turn is fixed by its lane — so the
    // schedule is written on guidance. A ship fully guided but
    // still at sea past its deadline is safe: it will berth.)
    run.phase = 'lost';
    run.failReason = 'late';
    finishScore(run);
  } else if (run.turn >= board.budget) {
    run.phase = 'lost';
    run.failReason = 'budget';
    finishScore(run);
  } else {
    finishScore(run);
  }
  return true;
}

// Deep-copy a run (bots and the UI demo replay use it to try
// candidate actions without touching the live run).
export function cloneRun(run) {
  const c = createRun(run.board);
  c.optics = run.optics.map((o) => ({ ...o }));
  c.shutterOpen = [...run.shutterOpen];
  c.lampLit = run.lampLit;
  c.oil = run.oil;
  c.ships = run.ships.map((s) => ({ ...s, berth: { ...s.berth } }));
  c.inventory = run.inventory;
  c.turn = run.turn;
  c.phase = run.phase;
  c.failReason = run.failReason;
  c.deniedReason = run.deniedReason;
  c.lastEvent = run.lastEvent
    ? { ...run.lastEvent, guided: [...(run.lastEvent.guided || [])], berthed: [...(run.lastEvent.berthed || [])] }
    : null;
  c.score = run.score;
  c.scoreParts = run.scoreParts ? { ...run.scoreParts } : null;
  return c;
}

// Every action the player could legally take right now (state, not
// advice — used by bots and the solver's action filter).
export function legalActions(board, run) {
  const out = [];
  for (let y = 0; y < board.rows; y++) {
    for (let x = 0; x < board.cols; x++) {
      if (!rotateDenial(board, run, x, y)) out.push({ tool: 'rotate', x, y });
      if (!placeDenial(board, run, x, y)) out.push({ tool: 'place', x, y });
      if (!takeDenial(board, run, x, y)) out.push({ tool: 'take', x, y });
      if (!shutterDenial(board, run, x, y)) out.push({ tool: 'shutter', x, y });
      if (!lampDenial(board, run, x, y)) out.push({ tool: 'lamp', x, y });
    }
  }
  out.push({ tool: 'wait' });
  return out;
}

// ---------------------------------------------------------------- solver
// Exact minimum-turn solver: iterative-deepening DFS (IDA*) over
// (optics + orientations, shutter states, lamp lit, oil, ship
// positions + guidance + berthed flags, turn) with every successful
// act() costing 1 (denied acts are no-ops and never solver moves).
// Certifies each level's par under the FULL rules (beam, ships,
// oil, deadlines modeled exactly as act() applies them). IDA* with
// a transposition table (hash -> max remaining depth already
// explored) keeps memory bounded; the first solution found at the
// shallowest depth limit is optimal. Deepening starts at an
// admissible lower bound instead of 1 — exact, since the bound
// never overestimates.
//
// Lower bound (admissible): the most guidance any one ship still
// owes — a ship gains at most 1 guidance per tick, and the winning
// turn cannot come before the last of those ticks. Setup the solver
// cannot see (rotations, placements, shutter moves, lamp toggles)
// can only raise the true cost.
//
// Move pruning keeps the search complete for the par claim:
//  - rotate: every placed optic (the boards are small).
//  - place: every empty mount while a lens stands in inventory.
//  - take: a placed lens, only while a mount stands empty (a
//    reposition could matter) and inventory is short.
//  - shutter: every shutter.
//  - lamp: the lamp cell (light or dim).
//  - wait: always (ships must be met on their lanes).
//
// Options (bot gates):
//  { onlyMirror: true } — rotate/wait only (no lamp, no shutter, no lens)
//  { onlyLamp: true }   — lamp/wait only
//  { ignoreOil: true }  — solve as if oil were unbounded
//  { ignoreDeadlines: true } — solve as if deadlines were the budget
//  { maxStates: n }     — node cap (returns null past it)
//
// Returns { actions, path } where path is a list of {tool, x, y},
// or null if unsolvable within the budget.

function hashState(board, optics, shutterOpen, lampLit, oil, ships, inventory, turn) {
  const opticBits = optics.map((o) => `${o.x},${o.y}${o.type === 'lens' ? 'L' : 'M'}${o.orient}`).sort().join(';');
  return [
    opticBits,
    shutterOpen.map((o) => (o ? '1' : '0')).join(''),
    lampLit ? '1' : '0',
    oil,
    ships.map((s) => `${s.x},${s.y},${s.guidance},${s.berthed ? '1' : '0'}`).join(';'),
    inventory, turn,
  ].join('|');
}

function lowerBound(board, run) {
  let most = 0;
  for (const s of run.ships) {
    if (!s.berthed) most = Math.max(most, s.quota - s.guidance);
  }
  return most;
}

function solverMoves(board, run, opts) {
  const moves = [];
  const seenMove = new Set();
  const push = (tool, x, y, prio) => {
    const k = tool + ':' + (x ?? '') + ',' + (y ?? '');
    if (!seenMove.has(k)) { seenMove.add(k); moves.push({ tool, x, y, prio }); }
  };
  const lampOnly = !!opts.onlyLamp;
  const mirrorOnly = !!opts.onlyMirror;
  if (!lampOnly) {
    // Rotates: every placed optic can re-aim the beam.
    for (const o of run.optics) {
      if (!rotateDenial(board, run, o.x, o.y)) {
        const nearShip = run.ships.some((s) => !s.berthed
          && Math.abs(s.x - o.x) + Math.abs(s.y - o.y) <= 2);
        push('rotate', o.x, o.y, nearShip ? 1 : 4);
      }
    }
    // Places: every empty mount.
    if (run.inventory > 0) {
      for (const m of board.mounts) {
        if (!opticAt(run.optics, m.x, m.y)) push('place', m.x, m.y, 1);
      }
    }
    // Takes: only while a mount stands empty (a reposition could
    // matter).
    const emptyMount = board.mounts.some((m) => !opticAt(run.optics, m.x, m.y));
    if (emptyMount) {
      for (const o of run.optics) {
        if (o.type === 'lens' && !takeDenial(board, run, o.x, o.y)) push('take', o.x, o.y, 6);
      }
    }
    // Shutters: every gate.
    if (!mirrorOnly) {
      for (const s of board.shutters) {
        if (!shutterDenial(board, run, s.x, s.y)) {
          push('shutter', s.x, s.y, s.open ? 3 : 1);
        }
      }
    }
  }
  if (!mirrorOnly) {
    // Lamp: light or dim (denied only when dry and dark).
    if (!lampDenial(board, run, board.lamp.x, board.lamp.y)) {
      push('lamp', board.lamp.x, board.lamp.y, 1);
    }
  }
  push('wait', undefined, undefined, 2);
  moves.sort((a, b) => a.prio - b.prio);
  return moves.map(({ tool, x, y }) => ({ tool, x, y }));
}

function solveFromState(board, start, maxTurns, opts = {}) {
  const maxNodes = opts.maxStates ?? 4000000;
  let sim = board;
  if (opts.ignoreDeadlines) {
    sim = { ...board, ships: board.ships.map((s) => ({ ...s, deadline: board.budget })) };
  }
  if (opts.ignoreOil) {
    sim = { ...sim, oilStart: 999 };
  }

  if (sim.ships.every((s, i) => start.ships[i].berthed)) {
    return { actions: 0, path: [] };
  }
  const tt = new Map();
  let nodes = 0;
  let capped = false;

  function cloneSim(s) {
    return {
      board: sim,
      optics: s.optics.map((o) => ({ ...o })),
      shutterOpen: [...s.shutterOpen],
      lampLit: s.lampLit,
      oil: s.oil,
      ships: s.ships.map((sh) => ({ ...sh, berth: { ...sh.berth } })),
      inventory: s.inventory,
      turn: s.turn,
      phase: 'playing',
      failReason: null,
      deniedReason: null,
      lastEvent: null,
      score: 0,
      scoreParts: null,
    };
  }

  // Child ordering: most guidance gained first, then most ships
  // berthed, then oil kept high, then lamp lit.
  function childScore(r) {
    const guidance = r.ships.reduce((a, s) => a + s.guidance, 0);
    const berthed = r.ships.filter((s) => s.berthed).length;
    return -(guidance * 10 + berthed * 20 + r.oil + (r.lampLit ? 1 : 0));
  }

  function dfs(s, g, limit, path) {
    if (g >= limit || capped) return false;
    // Admissible prune: even at one guidance per tick the owed
    // guidance cannot land in the turns left.
    const lb = lowerBound(sim, s);
    if (g + lb > limit) return false;
    const moves = solverMoves(sim, s, opts);
    const children = [];
    for (const mv of moves) {
      const child = cloneSim(s);
      const ok = act(child, mv.tool, mv.x, mv.y);
      if (!ok) continue;
      nodes += 1;
      if (nodes > maxNodes) { capped = true; return false; }
      if (child.phase === 'lost') continue;
      children.push({ mv, child, score: childScore(child) });
    }
    children.sort((a, b) => a.score - b.score);
    for (const c of children) {
      const remaining = limit - (g + 1);
      const key = hashState(sim, c.child.optics, c.child.shutterOpen, c.child.lampLit,
        c.child.oil, c.child.ships, c.child.inventory, c.child.turn);
      const explored = tt.get(key);
      if (explored !== undefined && explored >= remaining) continue;
      path.push(c.mv);
      if (c.child.phase === 'won') return true;
      if (dfs(c.child, g + 1, limit, path)) return true;
      path.pop();
      tt.set(key, remaining);
    }
    return false;
  }

  const lb0 = lowerBound(sim, start);
  for (let limit = Math.max(1, lb0); limit <= maxTurns; limit++) {
    const path = [];
    if (dfs(start, 0, limit, path)) {
      return { actions: path.length, path: [...path] };
    }
    if (capped) return null;
  }
  return null;
}

export function solve(board, opts = {}) {
  const start = createRun(board);
  return solveFromState(board, start, board.budget, opts);
}

export function solveFrom(run, opts = {}) {
  if (run.phase !== 'playing') return null;
  const start = {
    optics: run.optics.map((o) => ({ ...o })),
    shutterOpen: [...run.shutterOpen],
    lampLit: run.lampLit,
    oil: run.oil,
    ships: run.ships.map((s) => ({ ...s, berth: { ...s.berth } })),
    inventory: run.inventory,
    turn: run.turn,
    wheelPowered: false,
    supply: 0,
    demand: 0,
  };
  return solveFromState(run.board, start, run.board.budget - run.turn, opts);
}

// ---------------------------------------------------------------- save
export function defaultSave() {
  return {
    version: 1,
    unlocked: 1,
    best: {},
    settings: {
      volume: 0.8,
      shake: 100,
      music: true,
      sfx: true,
      muted: false,
      flash: true,
      textSize: 'normal',
      contrast: false,
    },
  };
}

export function serializeSave(save) {
  return JSON.stringify(save);
}

export function parseSave(text) {
  const base = defaultSave();
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return base;
    if (typeof data.unlocked === 'number') base.unlocked = clamp(Math.floor(data.unlocked), 1, LEVELS.length);
    if (data.best && typeof data.best === 'object') {
      for (const [k, v] of Object.entries(data.best)) {
        if (v && typeof v.score === 'number') {
          base.best[k] = {
            score: v.score,
            turns: typeof v.turns === 'number' ? v.turns : 0,
            rank: ['S', 'A', 'B'].includes(v.rank) ? v.rank : null,
          };
        }
      }
    }
    if (data.settings && typeof data.settings === 'object') {
      Object.assign(base.settings, data.settings);
    }
    return base;
  } catch {
    return base;
  }
}

export function recordBest(save, levelId, result) {
  const prev = save.best[levelId];
  if (!prev || result.score > prev.score) {
    save.best[levelId] = { score: result.score, turns: result.turns || 0, rank: result.rank || null };
  }
  if (result.won) {
    save.unlocked = Math.max(save.unlocked, Math.min(LEVELS.length, levelId + 1));
  }
  return save;
}

export function isLevelUnlocked(save, levelId) {
  return levelId <= (save.unlocked || 1);
}

// ---------------------------------------------------------------- feedback tiers
export const FEEDBACK_TIERS = {
  small: { trauma: [0.10, 0.20], hitStop: 0 },
  medium: { trauma: [0.30, 0.50], hitStop: 0.05 },
  large: { trauma: [0.70, 1.00], hitStop: 0.12 },
};
export const FEEDBACK = {
  rotate: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'rotate', particles: 8, flash: 0 },
  place: { tier: 'small', trauma: 0.14, hitStop: 0, sfx: 'place', particles: 10, flash: 0 },
  take: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'take', particles: 8, flash: 0 },
  shutterOpen: { tier: 'medium', trauma: 0.30, hitStop: 0.05, sfx: 'shutter', particles: 20, flash: 0.05 },
  shutterShut: { tier: 'small', trauma: 0.16, hitStop: 0, sfx: 'shutter', particles: 8, flash: 0 },
  lampOn: { tier: 'medium', trauma: 0.30, hitStop: 0.05, sfx: 'lampOn', particles: 20, flash: 0.1 },
  lampOff: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'lampOff', particles: 6, flash: 0 },
  wait: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'wait', particles: 4, flash: 0 },
  guide: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'guide', particles: 12, flash: 0 },
  berth: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'berth', particles: 14, flash: 0.05 },
  denied: { tier: 'small', trauma: 0.16, hitStop: 0, sfx: 'denied', particles: 6, flash: 0 },
  wrecked: { tier: 'medium', trauma: 0.40, hitStop: 0.05, sfx: 'wrecked', particles: 24, flash: 0.12 },
  oilout: { tier: 'medium', trauma: 0.36, hitStop: 0.05, sfx: 'oilout', particles: 18, flash: 0.10 },
  late: { tier: 'large', trauma: 0.8, hitStop: 0.12, sfx: 'late', particles: 40, flash: 0.2 },
  clear: { tier: 'large', trauma: 0.70, hitStop: 0.12, sfx: 'clear', particles: 50, flash: 0.2 },
  fail: { tier: 'large', trauma: 0.8, hitStop: 0.12, sfx: 'fail', particles: 40, flash: 0.25 },
  restart: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'restart', particles: 6, flash: 0 },
};
