// Harborlight v0.1.0 — smoke tests for the pure sim (physics.js).
// Run: node tests/smoke.js
import {
  VERSION, SAVE_KEY, TOOLS, SCORE,
  parseLevel, LEVELS, levelById, idx, computeBeam, reflect,
  createRun, startRun, act, solve, rankFor, cloneRun,
  rotateDenial, placeDenial, takeDenial, shutterDenial, lampDenial, legalActions,
  defaultSave, serializeSave, parseSave, recordBest, isLevelUnlocked,
  FEEDBACK, FEEDBACK_TIERS,
} from '../physics.js';

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

console.log('smoke: Harborlight ' + VERSION);
check('version is 0.2.1 (M2 repair: lens discoverability + denial text + front quay)', VERSION === '0.2.1', VERSION);
check('save key is harborlight-save-v1', SAVE_KEY === 'harborlight-save-v1', SAVE_KEY);
check('tools are rotate+place+take+shutter+lamp+wait', TOOLS.join(',') === 'rotate,place,take,shutter,lamp,wait', TOOLS.join(','));
check('score parts are clear 1000 / ship 300 / guidance 25 / spare 50',
  SCORE.clear === 1000 && SCORE.ship === 300 && SCORE.guidance === 25 && SCORE.spareTurn === 50);

// --- level data sanity --------------------------------------------------------
check('12 levels defined (M2)', LEVELS.length === 12);
check('solver pars 6,6,8 then 3..11 strictly increasing across the H4–H12 arc',
  LEVELS[0].parActions === 6 && LEVELS[1].parActions === 6 && LEVELS[2].parActions === 8
  && LEVELS.slice(3).every((b, i) => b.parActions === 3 + i)
  && LEVELS.slice(3).every((b, i) => i === 0 || b.parActions > LEVELS[i + 2].parActions),
  LEVELS.map((b) => b.parActions).join(','));
check('budgets are par+5 on every level',
  LEVELS.every((b) => b.budget === b.parActions + 5),
  LEVELS.map((b) => b.budget).join(','));
check('level sizes fit 12x8 or smaller',
  LEVELS.every((b) => b.cols <= 12 && b.rows <= 8),
  LEVELS.map((b) => `${b.cols}x${b.rows}`).join(','));
check('ship counts 1..4 per level',
  LEVELS.every((b) => b.ships.length >= 1 && b.ships.length <= 4),
  LEVELS.map((b) => b.ships.length).join(','));
check('every ship owes at least 1 guidance',
  LEVELS.every((b) => b.ships.every((s) => s.quota >= 1)));
check('deadlines: L1/L2 one past budget (no bite); L3 4/3/6 (Cormorant by 3, Petrel by 6)',
  LEVELS[0].ships[0].deadline === 12
  && LEVELS[1].ships.every((s) => s.deadline === 12)
  && LEVELS[2].ships.map((s) => s.deadline).join(',') === '4,3,6',
  LEVELS.map((b) => b.ships.map((s) => s.deadline).join(',')).join(' | '));
check('deadlines never exceed budget+1 (a deadline past the budget cannot bite)',
  LEVELS.every((b) => b.ships.every((s) => s.deadline <= b.budget + 1)));
check('oil never exceeds budget+1 (oil above the budget cannot bind)',
  LEVELS.every((b) => b.oilStart <= b.budget + 1),
  LEVELS.map((b) => b.oilStart).join(','));
check('oil: L1/L2 12 (never binds inside budget 11); L3 5 (binds)',
  LEVELS[0].oilStart === 12 && LEVELS[1].oilStart === 12 && LEVELS[2].oilStart === 5,
  LEVELS.slice(0, 3).map((b) => b.oilStart).join(','));
check('at least one later harbor runs tight oil (oilStart < budget) and one runs a tight deadline',
  LEVELS.slice(3).some((b) => b.oilStart < b.budget)
  && LEVELS.slice(3).some((b) => b.ships.some((s) => s.deadline < b.budget)),
  LEVELS.slice(3).map((b) => `oil ${b.oilStart}/${b.budget} dl ${b.ships.map((s) => s.deadline).join('+')}`).join(' | '));
check('a spare lens stands in inventory somewhere (lens carry exists)',
  LEVELS.some((b) => b.inventory >= 1),
  LEVELS.map((b) => b.inventory).join(','));
check('every level starts unwon (no free win)',
  LEVELS.every((b) => { const r = createRun(b); return r.phase === 'playing' && r.ships.every((s) => s.guidance === 0 && !s.berthed); }));
check('parPath length matches parActions on every level',
  LEVELS.every((b) => b.parPath.length === b.parActions));

// --- beam unit checks ---------------------------------------------------------
check('reflect: / turns N->E, E->N, S->W, W->S; \\ turns N->W, W->N, S->E, E->S',
  reflect('N', '/') === 'E' && reflect('E', '/') === 'N' && reflect('S', '/') === 'W' && reflect('W', '/') === 'S'
  && reflect('N', '\\') === 'W' && reflect('W', '\\') === 'N' && reflect('S', '\\') === 'E' && reflect('E', '\\') === 'S');
{
  // L1 beam, mirrors wrong: the beam leaves the lamp east, turns
  // north at the first mirror, never reaches the lane.
  const run = createRun(LEVELS[0]);
  run.lampLit = true;
  const beam = computeBeam(run.board, run.optics, run.shutterOpen, run.lampLit);
  check('L1: beam with both mirrors wrong turns north, never reaches row 5',
    beam.size === 4 && beam.has(idx(run.board, 2, 2)) && beam.has(idx(run.board, 4, 2))
    && beam.has(idx(run.board, 4, 1)) && !beam.has(idx(run.board, 4, 5)),
    [...beam].map((i) => `${i % run.board.cols},${Math.floor(i / run.board.cols)}`).join(' '));
  check('L1: no beam while the lamp is dim', computeBeam(run.board, run.optics, run.shutterOpen, false).size === 0);
}
{
  // L1 beam, mirrors right: east along row 2, south down column 4,
  // east along row 5 to the pier.
  const run = createRun(LEVELS[0]);
  act(run, 'rotate', 4, 2);
  act(run, 'rotate', 4, 5);
  act(run, 'lamp', 1, 2);
  const beam = computeBeam(run.board, run.optics, run.shutterOpen, run.lampLit);
  check('L1: beam with both mirrors right runs the full lane to the east end',
    beam.has(idx(run.board, 4, 2)) && beam.has(idx(run.board, 4, 5))
    && beam.has(idx(run.board, 9, 5)) && beam.has(idx(run.board, 5, 5))
    && !beam.has(idx(run.board, 3, 5)),
    `beam cells=${beam.size}`);
}
{
  // L2: a shut shutter absorbs the beam; open, it passes.
  const run = createRun(LEVELS[1]);
  act(run, 'lamp', 1, 3);
  let beam = computeBeam(run.board, run.optics, run.shutterOpen, run.lampLit);
  check('L2: shut shutter stops the beam before the Kestrel lane',
    beam.has(idx(run.board, 5, 2)) && !beam.has(idx(run.board, 6, 2)),
    `beam cells=${beam.size}`);
  act(run, 'shutter', 5, 2);
  beam = computeBeam(run.board, run.optics, run.shutterOpen, run.lampLit);
  check('L2: open shutter lets the beam run the lane to the pier',
    beam.has(idx(run.board, 9, 2)));
}

// --- par certification (exact solver) + parPath replay ------------------------
for (const board of LEVELS) {
  const t0 = Date.now();
  const sol = solve(board);
  check(`L${board.id} solver certifies par ${board.parActions}`,
    !!sol && sol.actions === board.parActions,
    sol ? `got ${sol.actions}` : 'NULL');
  console.log(`    (L${board.id} solve took ${Date.now() - t0}ms)`);
  const run = createRun(board);
  let ok = true;
  for (const m of board.parPath) { if (!act(run, m.tool, m.x, m.y)) ok = false; }
  check(`L${board.id} parPath replays to a win at par`, ok && run.phase === 'won' && run.turn === board.parActions,
    `phase=${run.phase} turn=${run.turn}`);
  check(`L${board.id} par replay ranks S`, rankFor(run) === 'S', rankFor(run));
}
check('scores at par follow clear + ships + guidance + spare on every level', (() => {
  return LEVELS.every((b) => {
    const run = createRun(b);
    for (const m of b.parPath) act(run, m.tool, m.x, m.y);
    const p = run.scoreParts;
    return p && p.clear === SCORE.clear && p.ships === b.ships.length * SCORE.ship
      && p.clear + p.ships + p.guidance + p.spare === run.score;
  });
})(), LEVELS.map((b) => {
  const run = createRun(b);
  for (const m of b.parPath) act(run, m.tool, m.x, m.y);
  return run.score;
}).join(','));
check('score parts sum to total at par (L3)', (() => {
  const run = createRun(LEVELS[2]);
  for (const m of LEVELS[2].parPath) act(run, m.tool, m.x, m.y);
  const p = run.scoreParts;
  return p && p.clear + p.ships + p.guidance + p.spare === run.score
    && p.clear === SCORE.clear && p.ships === 3 * SCORE.ship;
})());

// --- core sim rules -------------------------------------------------------------
const L1 = LEVELS[0];
{
  const run = createRun(L1);
  check('lamp starts dim, oil full (12)', run.lampLit === false && run.oil === 12);
  check('ship starts at the east end of her lane (9,5), sailing west',
    run.ships[0].x === 9 && run.ships[0].y === 5 && run.ships[0].dx === -1);
  act(run, 'rotate', 4, 2);
  act(run, 'rotate', 4, 5);
  check('rotating both mirrors aims the beam down the lane (no guidance while dim)',
    run.ships[0].guidance === 0 && run.turn === 2);
  act(run, 'lamp', 1, 2);
  check('lighting the lamp guides the ship in the beam (+1) and burns 1 oil',
    run.ships[0].guidance === 1 && run.oil === 11, `guidance=${run.ships[0].guidance} oil=${run.oil}`);
  check('a guided ship still advances one cell per tick',
    run.ships[0].x === 6, `x=${run.ships[0].x}`);
}
{
  // The wrong-orientation trap is closed: a '/' second mirror
  // sends the beam west along the lane, but the ship sails in from
  // the east — the west beam lights only empty water.
  const run = createRun(L1);
  act(run, 'lamp', 1, 2);
  act(run, 'rotate', 4, 2); // first mirror right, second still '/'
  check('half-aimed beam (second mirror /) guides nothing — the ship sails in from the east',
    run.ships[0].guidance === 0, `guidance=${run.ships[0].guidance}`);
}
{
  // Oil: dimming the lamp saves oil (no beam, no burn).
  const run = createRun(L1);
  act(run, 'rotate', 4, 2);
  act(run, 'rotate', 4, 5);
  act(run, 'lamp', 1, 2); // lit, oil 11
  act(run, 'lamp', 1, 2); // dimmed again
  check('dimming stops the oil burn (oil holds at 11)',
    run.oil === 11 && run.lampLit === false, `oil=${run.oil}`);
  act(run, 'wait');
  check('a dim tick burns no oil', run.oil === 11, `oil=${run.oil}`);
}
{
  // Wreck: no-input run — the ship sails past unguided.
  const run = createRun(L1);
  for (let i = 0; i < 6; i++) act(run, 'wait');
  check('no-input run wrecks the ship at the pier by turn 6 (wrecked)',
    run.phase === 'lost' && run.failReason === 'wrecked' && run.turn === 6,
    `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // L2: the switch mirror aims at one channel at a time.
  const board = LEVELS[1];
  const run = createRun(board);
  act(run, 'lamp', 1, 3);
  act(run, 'shutter', 5, 2);
  check('L2: north channel guides the Kestrel (+1)',
    run.ships[0].guidance === 1 && run.ships[1].guidance === 0,
    `guidance=${run.ships.map((s) => s.guidance)}`);
  act(run, 'rotate', 4, 3); // switch the mirror south
  check('L2: rotating the switch mirror moves the beam to the south channel (Meridian guided on the mirror cell)',
    run.ships[1].guidance === 1 && run.ships[0].guidance === 1,
    `guidance=${run.ships.map((s) => s.guidance)}`);
}
{
  // L3: the lens splits the beam — straight branch + turned branch
  // guide two ships on one lit tick.
  const board = LEVELS[2];
  const run = createRun(board);
  act(run, 'place', 5, 4);
  act(run, 'lamp', 1, 4);
  check('L3: one lit tick with the lens guides the Albatross AND the Cormorant',
    run.ships[0].guidance === 1 && run.ships[1].guidance === 1 && run.ships[2].guidance === 0,
    `guidance=${run.ships.map((s) => s.guidance)}`);
  check('L3: the lens splits without blocking the straight branch',
    computeBeam(run.board, run.optics, run.shutterOpen, run.lampLit).has(idx(run.board, 10, 4)));
  act(run, 'wait'); // the Albatross berths, the Cormorant completes her quota
  check('L3: a wait tick finishes the north branch (Cormorant quota met)',
    run.ships[1].guidance === 2 && run.ships[0].berthed === true,
    `guidance=${run.ships.map((s) => s.guidance)}`);
  act(run, 'rotate', 5, 4); // lens to '\': branch turns south
  check('L3: rotating the lens swings the branch south to the Petrel (Cormorant berths on the lens cell)',
    run.ships[2].guidance === 1 && run.ships[1].berthed === true,
    `guidance=${run.ships.map((s) => s.guidance)}`);
}
{
  // Place/take: L1's spare lens mounts and unmounts.
  const run = createRun(L1);
  check('L1 starts with 1 spare lens', run.inventory === 1);
  check('placing on the empty mount works (lens, orientation /)',
    act(run, 'place', 8, 2) === true && run.inventory === 0
    && run.optics.some((o) => o.x === 8 && o.y === 2 && o.type === 'lens' && o.orient === '/'));
  check('placing on the occupied mount is denied (occupied)',
    act(run, 'place', 8, 2) === false && run.deniedReason === 'occupied', run.deniedReason);
  check('placing on a sea cell is denied (nomount — no mount there)',
    act(run, 'place', 2, 2) === false && run.deniedReason === 'nomount', run.deniedReason);
  check('taking the placed lens back works',
    act(run, 'take', 8, 2) === true && run.inventory === 1);
  check('taking a mirror is denied (nolens — mirrors are fixed to the rockwork)',
    act(run, 'take', 4, 2) === false && run.deniedReason === 'nolens', run.deniedReason);
  check('taking a sea cell is denied (nolens)',
    act(run, 'take', 2, 2) === false && run.deniedReason === 'nolens', run.deniedReason);
}
{
  // 'empty': an empty mount with no spare lens in inventory.
  const board = parseLevel({
    id: 90, name: 'Empty Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '########',
      '#L..o..#',
      '#......#',
      '#......#',
      '########',
    ],
    lamp: { facing: 'E' },
    ships: [{ x: 6, y: 2, dx: -1, dy: 0, quota: 1, deadline: 20, name: 'Tender', berth: { x: 1, y: 2 } }],
  });
  const run = createRun(board);
  check('placing on an empty mount with no spare lens is denied (empty)',
    act(run, 'place', 4, 1) === false && run.deniedReason === 'empty', run.deniedReason);
}
{
  // Oilout: a small-oil lab — always lit, the lamp dies mid-run.
  const board = parseLevel({
    id: 91, name: 'Oil Lab', hint: '', budget: 20, parActions: 0, oilStart: 2,
    map: [
      '########',
      '#L.....#',
      '#......#',
      '#......#',
      '########',
    ],
    lamp: { facing: 'E' },
    ships: [{ x: 6, y: 2, dx: -1, dy: 0, quota: 1, deadline: 20, name: 'Tender', berth: { x: 1, y: 2 } }],
  });
  const run = createRun(board);
  act(run, 'lamp', 1, 1); // lit, oil 1
  check('oil burns 1 per lit tick', run.oil === 1, `oil=${run.oil}`);
  act(run, 'wait'); // lit, oil 0
  check('oil hitting 0 with a ship at sea loses the run (oilout)',
    run.phase === 'lost' && run.failReason === 'oilout', `${run.phase}/${run.failReason}`);
}
{
  // 'dry': lighting a lamp with no oil is denied.
  const board = parseLevel({
    id: 92, name: 'Dry Lab', hint: '', budget: 20, parActions: 0, oilStart: 0,
    map: [
      '########',
      '#L.....#',
      '#......#',
      '#......#',
      '########',
    ],
    lamp: { facing: 'E' },
    ships: [{ x: 6, y: 2, dx: -1, dy: 0, quota: 1, deadline: 20, name: 'Tender', berth: { x: 1, y: 2 } }],
  });
  const run = createRun(board);
  check('lighting a dry lamp is denied (dry)',
    act(run, 'lamp', 1, 1) === false && run.deniedReason === 'dry', run.deniedReason);
}
{
  // Deadline: a guidance quota unmet at its deadline turn fails ('late').
  const board = parseLevel({
    id: 93, name: 'Late Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '########',
      '#L.....#',
      '#......#',
      '#......#',
      '########',
    ],
    lamp: { facing: 'E' },
    ships: [{ x: 6, y: 2, dx: -1, dy: 0, quota: 2, deadline: 2, name: 'Tender', berth: { x: 1, y: 2 } }],
  });
  const run = createRun(board);
  act(run, 'wait'); // ship at (5,2), guidance 0 (lamp dim)
  act(run, 'wait'); // turn 2 = deadline, guidance 0 < 2
  check('unmet guidance quota at the deadline turn loses the run (late)',
    run.phase === 'lost' && run.failReason === 'late', `${run.phase}/${run.failReason} turn=${run.turn}`);
}

// --- denials (named, free, state untouched) -------------------------------------
{
  const run = createRun(L1);
  const before = JSON.stringify([run.optics, run.shutterOpen, run.lampLit, run.oil, run.ships.map((s) => [s.x, s.y, s.guidance])]);
  const cases = [
    ['rotate', -1, 0, 'offboard'], ['rotate', 99, 0, 'offboard'],
    ['rotate', NaN, 0, 'badcell'], ['rotate', 'x', 0, 'badcell'],
    ['spin', 4, 2, 'badtool'],
    ['rotate', 1, 1, 'nomirror'], ['take', 1, 1, 'nolens'],
    ['place', 1, 1, 'nomount'], // sea cell, not a mount
    ['place', 4, 2, 'nomount'], // mirror cell, not a mount
    ['shutter', 1, 1, 'noshutter'], ['lamp', 2, 2, 'nolamp'],
    ['lamp', 1, 2, null], // lighting the lamp is legal (consumes a turn — handled below)
  ];
  for (const [tool, x, y, want] of cases) {
    if (want === null) continue;
    check(`denial ${tool}(${x},${y}) -> ${want}`,
      act(run, tool, x, y) === false && run.deniedReason === want,
      run.deniedReason);
  }
  check('denials cost nothing (turn + state unchanged)',
    run.turn === 0 && JSON.stringify([run.optics, run.shutterOpen, run.lampLit, run.oil, run.ships.map((s) => [s.x, s.y, s.guidance])]) === before);
}
{
  const run = createRun(L1);
  for (const m of L1.parPath) act(run, m.tool, m.x, m.y);
  check('denial after game over -> none', run.phase === 'won' && act(run, 'rotate', 4, 2) === false && run.deniedReason === 'none');
}
check('denial helpers agree with act (legalActions non-empty at start)',
  legalActions(L1, createRun(L1)).length > 0
  && rotateDenial(L1, createRun(L1), 4, 2) === null
  && lampDenial(L1, createRun(L1), 2, 2) === 'nolamp');

// --- win / lose ------------------------------------------------------------------
{
  // Winning on the LAST budget turn still wins (win checked before budget).
  const board = parseLevel({
    id: 94, name: 'Last Turn', hint: '', budget: 3, parActions: 3,
    map: [
      '########',
      '#......#',
      '#L.....#',
      '#......#',
      '########',
    ],
    lamp: { facing: 'E' },
    ships: [{ x: 5, y: 2, dx: -1, dy: 0, quota: 2, deadline: 20, name: 'Tender', berth: { x: 2, y: 2 } }],
  });
  const run = createRun(board);
  act(run, 'lamp', 1, 2); // ship (5,2) +1 -> (4,2)
  act(run, 'wait'); // ship (4,2) +1 -> (3,2)
  act(run, 'wait'); // ship (3,2) +1 -> (2,2) berth, turn 3 = budget
  check('berthing the last ship on the last budget turn wins', run.phase === 'won' && run.turn === 3, run.phase);
}
{
  const board = parseLevel({
    id: 95, name: 'Budget Lab', hint: '', budget: 2, parActions: 5,
    map: [
      '########',
      '#......#',
      '#L.....#',
      '#......#',
      '########',
    ],
    lamp: { facing: 'E' },
    ships: [{ x: 6, y: 2, dx: -1, dy: 0, quota: 3, deadline: 20, name: 'Tender', berth: { x: 2, y: 2 } }],
  });
  const run = createRun(board);
  act(run, 'lamp', 1, 2);
  act(run, 'wait');
  check('budget spent with a ship still at sea loses (budget)',
    run.phase === 'lost' && run.failReason === 'budget', `${run.phase}/${run.failReason}`);
}
{
  // Wreck beats a win on the same tick (the harbor is ruined).
  const board = parseLevel({
    id: 96, name: 'Wreck Wins Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '########',
      '#......#',
      '#L.....#',
      '#......#',
      '########',
    ],
    lamp: { facing: 'E' },
    ships: [
      { x: 3, y: 2, dx: -1, dy: 0, quota: 1, deadline: 20, name: 'First', berth: { x: 2, y: 2 } },
      { x: 3, y: 3, dx: -1, dy: 0, quota: 9, deadline: 20, name: 'Second', berth: { x: 2, y: 3 } },
    ],
  });
  const run = createRun(board);
  act(run, 'lamp', 1, 2); // First +1 and berths; Second reaches her berth with 0/9 -> wrecked
  check('a wreck on the berthing tick still loses (wrecked)',
    run.phase === 'lost' && run.failReason === 'wrecked', `${run.phase}/${run.failReason}`);
}

// --- ranks ------------------------------------------------------------------------
check('rank thresholds S<=par+1, A<=par+4, B beyond', (() => {
  const mk = (turn) => ({ phase: 'won', turn, board: { parActions: 5 } });
  return rankFor(mk(5)) === 'S' && rankFor(mk(6)) === 'S' && rankFor(mk(7)) === 'A'
    && rankFor(mk(9)) === 'A' && rankFor(mk(10)) === 'B'
    && rankFor({ phase: 'lost', turn: 5, board: { parActions: 5 } }) === null;
})());

// --- save ---------------------------------------------------------------------------
{
  const save = defaultSave();
  check('default save: unlocked 1, no bests', save.unlocked === 1 && Object.keys(save.best).length === 0);
  const round = parseSave(serializeSave(save));
  check('save roundtrip preserves shape', round.unlocked === 1 && round.settings.volume === 0.8);
  check('garbage save text -> defaults', parseSave('not json{').unlocked === 1);
  check('null save text -> defaults', parseSave(null).unlocked === 1);
  recordBest(save, 1, { score: 1650, turns: 6, rank: 'S', won: true });
  check('recordBest stores best + unlocks next level',
    save.best[1].score === 1650 && save.unlocked === 2);
  recordBest(save, 1, { score: 100, turns: 9, rank: 'B', won: true });
  check('recordBest keeps the better score', save.best[1].score === 1650);
  check('isLevelUnlocked gates by progress',
    isLevelUnlocked(save, 1) && isLevelUnlocked(save, 2) && !isLevelUnlocked(save, 3));
}

// --- determinism ----------------------------------------------------------------------
{
  const a = createRun(LEVELS[2]);
  const b = createRun(LEVELS[2]);
  for (const m of LEVELS[2].parPath) { act(a, m.tool, m.x, m.y); act(b, m.tool, m.x, m.y); }
  check('sim is deterministic (same actions -> same state)',
    JSON.stringify(a.optics) === JSON.stringify(b.optics)
    && a.ships.map((s) => s.guidance).join(',') === b.ships.map((s) => s.guidance).join(',')
    && a.score === b.score && a.oil === b.oil);
}
check('cloneRun copies state without aliasing', (() => {
  const a = createRun(LEVELS[2]);
  act(a, 'place', 5, 4);
  const c = cloneRun(a);
  act(c, 'lamp', 1, 4);
  return a.lampLit === false && c.lampLit === true && a.turn === c.turn - 1;
})());

// --- seeded systems: oil + ship schedule (locked in M1 UI, live in sim) ---------
{
  // Oil: the lamp burns 1 per lit tick; dimming saves it.
  const run = createRun(LEVELS[2]);
  check('oil: 5 at the start of L3', run.oil === 5);
  act(run, 'place', 5, 4); // dim, oil holds
  check('oil: a dim tick burns nothing', run.oil === 5, `oil=${run.oil}`);
  act(run, 'lamp', 1, 4); // lit, oil 4
  check('oil: a lit tick burns 1', run.oil === 4, `oil=${run.oil}`);
}
{
  // Deadlines: L3's Cormorant is due turn 3 — guiding her last fails.
  const blind = solve(LEVELS[2], { ignoreDeadlines: true });
  check('deadline-blind solver finds a plan', !!blind, blind ? `at ${blind.actions}` : '');
  if (blind) {
    const r2 = createRun(LEVELS[2]);
    for (const m of blind.path) act(r2, m.tool, m.x, m.y);
    check('deadline-blind plan still wins under real deadlines (par path respects them)',
      r2.phase === 'won', `${r2.phase}/${r2.failReason}`);
  }
  // A deadline-blind line that rotates the lens south first: the
  // Cormorant's quota is unmet at her turn-3 deadline.
  const r3 = createRun(LEVELS[2]);
  const lateLine = [
    { tool: 'place', x: 5, y: 4 }, { tool: 'lamp', x: 1, y: 4 },
    { tool: 'rotate', x: 5, y: 4 }, { tool: 'wait' },
  ];
  for (const m of lateLine) { if (r3.phase !== 'playing') break; act(r3, m.tool, m.x, m.y); }
  check('guiding the Cormorant last misses her deadline (late)',
    r3.phase === 'lost' && r3.failReason === 'late', `${r3.phase}/${r3.failReason} turn=${r3.turn}`);
}
{
  // Oil-blind: lighting L3's lamp on turn 1 and never dimming runs dry.
  const run = createRun(LEVELS[2]);
  act(run, 'lamp', 1, 4); // lit, oil 4
  act(run, 'place', 5, 4); // lit, oil 3
  act(run, 'wait'); // lit, oil 2
  act(run, 'rotate', 5, 4); // lit, oil 1
  act(run, 'wait'); // lit, oil 0 — the Petrel is still at sea
  check('oil-blind play runs the lamp dry (oilout)',
    run.phase === 'lost' && run.failReason === 'oilout', `${run.phase}/${run.failReason} oil=${run.oil}`);
}

// --- M1 feel data: lastEvent completeness + feedback tiers -------------------
{
  const run = createRun(L1);
  act(run, 'rotate', 4, 2);
  act(run, 'rotate', 4, 5);
  act(run, 'lamp', 1, 2);
  const ev = run.lastEvent;
  check('M1: lastEvent carries kind/tool/x/y + lit/oil/guided/berthed/wrecked',
    ev && ev.kind === 'lampOn' && ev.tool === 'lamp' && ev.x === 1 && ev.y === 2
    && ev.lit === true && ev.oil === 11
    && Array.isArray(ev.guided) && ev.guided.length === 1 && ev.guided[0].ship === 0
    && Array.isArray(ev.berthed) && ev.wrecked === null,
    JSON.stringify(ev));
  act(run, 'wait');
  act(run, 'wait');
  act(run, 'wait');
  check('M1: the ship berths on the last par turn (berthed reported)',
    run.phase === 'won' && run.lastEvent.berthed.length === 1 && run.lastEvent.berthed[0] === 0,
    JSON.stringify(run.lastEvent));
}
check('M1: every event has a feedback bundle (rotate/place/take/shutterOpen/shutterShut/lampOn/lampOff/wait/guide/berth/denied/wrecked/oilout/late/clear/fail/restart)',
  ['rotate', 'place', 'take', 'shutterOpen', 'shutterShut', 'lampOn', 'lampOff', 'wait', 'guide', 'berth', 'denied', 'wrecked', 'oilout', 'late', 'clear', 'fail', 'restart']
    .every((k) => FEEDBACK[k] && FEEDBACK[k].tier && typeof FEEDBACK[k].trauma === 'number' && FEEDBACK[k].sfx && typeof FEEDBACK[k].particles === 'number'));
check('M1: feedback trauma stays inside its tier band', Object.entries(FEEDBACK).every(([k, f]) => {
  const band = FEEDBACK_TIERS[f.tier];
  return band && f.trauma >= band.trauma[0] && f.trauma <= band.trauma[1] && f.hitStop === band.hitStop;
}));

// --- beam / ship unit checks ------------------------------------------------------
{
  const run = createRun(LEVELS[1]);
  check('beam: empty set while the lamp is dim',
    computeBeam(LEVELS[1], run.optics, run.shutterOpen, false).size === 0);
  act(run, 'lamp', 1, 3);
  const beam = computeBeam(run.board, run.optics, run.shutterOpen, run.lampLit);
  check('beam: reaches the switch mirror and the north lane, stops at the shut shutter',
    beam.has(idx(run.board, 4, 3)) && beam.has(idx(run.board, 4, 2)) && beam.has(idx(run.board, 5, 2))
    && !beam.has(idx(run.board, 6, 2)));
  check('beam: never enters rock',
    ![...beam].some((i) => run.board.terrain[i] === 'rock'));
}

console.log(`\nsmoke: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
