# Harborlight

A 3D lighthouse beam-routing puzzle built with Three.js. One dusk harbor, one lighthouse, and ships coming home through the dark. Turn the brass mirrors, place the lenses, open the shutters, and aim the light so every ship finds her berth before her deadline — without running the lamp dry. Reading the harbor is the skill.

**Status: v0.2.1 — M2 repair** (12 levels, solver pars 6,6,8,3,4,5,6,7,8,9,10,11, budgets par+5; ranks S ≤ par+1 / A ≤ par+4. Oil economy + ship schedule are defined and unit-tested in the sim but locked in the UI as `?` slots — they unlock at M4. Local play: `npm run serve` (port 8961), then open the printed URL.

![Harborlight menu — the demo harbor at work behind the panels](docs/screenshots/menu-1280x720.png)

![Harborlight gameplay — the beam running, a ship lit](docs/screenshots/gameplay-1280x720.png)

12 hand-crafted levels with solver-certified pars, a live animated menu (a demo harbor replays the solver route behind the panels), full feedback bundles for every event (mirror turn / lens place / shutter creak / lamp lit / guidance / berth / named denials / wreck / lamp dry / late / clear bell / fail / restart — the beam runs bright through lit cells, mirrors and lenses turn, shutter gates slide, ship lanterns brighten with guidance, pier lanterns light as ships berth), Web Audio SFX + generative music that lifts as ships berth, particles / trauma shake / hit-stop, per-level best scores with S/A/B clear ranks, accessibility toggles, and bot-verified sim rules. **Depth systems (seeded at M1, live at M4):** the lamp drinks one oil per lit tick — dim her to save it; every ship sails on a deadline — her guidance quota must be met by then. The systems interact: oil scarcity changes when the lamp can burn, deadlines change which ship gets the beam when.

## How to play

- **One action per turn.** Pick a tool — **LENS** places a spare lens on a mount or takes one back, **TURN** rotates a mirror or lens 90°, **SHUTTER** opens or closes a shutter gate, **LAMP** lights or dims the lighthouse — then click a cell, or move the cursor with arrow keys / WASD and press Enter. **WAIT** spends the turn. After your action, the harbor advances one deterministic tick: the beam travels from the lamp, every ship sails one cell, and the lamp drinks oil while lit. Discrete taps only, never holds.
- **Berth every ship** — each ship needs the beam on her for a guidance quota of ticks — inside the turn budget. A ship that reaches her berth unguided is wrecked. The lamp burns one oil per lit tick: dim her while no ship stands in the beam, or she runs dry. Shutters pass or block the beam — route the light between two channels. Win is checked before the budget fail, so berthing the last ship on the last turn still wins.
- Denied actions cost nothing and always name the reason ("No mirror or lens there to turn", "No spare lens to place — the rack is empty", "The lamp is dry — no oil left to light her with"). There is **no suggested mirror**: reading the harbor is the skill. Restart is instant with a fresh harbor — failure is cheap.
- Score: 1000 for clearing + 300 per ship berthed + 25 per guidance tick + 50 per turn spare. Best score and rank (S within 1 turn of par · A within 4 · B any other clear) are saved per level; clearing unlocks the next.
- **Oil:** the lamp drinks one oil on every lit tick — light only while a ship stands in the beam. **Schedule:** each ship carries a deadline in turns — her guidance quota must be met by then. The oil gauge and the ship board are the clock.

## Levels (12)

| # | Level | Size | Ships | Par turns | Budget (turns) | Identity |
|---|-------|------|-------|-----------|----------------|----------|
| 1 | First Light | 11×7 | 1 | 6 | 11 | Teaching level — one lamp, two mirrors, one ship: turn, light, guide |
| 2 | Two Channels | 11×7 | 2 | 6 | 11 | Two channels + a shutter choice: one lamp can light only one channel at a time |
| 3 | Three Ships | 12×8 | 3 | 8 | 13 | Three ships + sequencing: one spare lens to place, deadlines 4/3/6, oil binds |
| 4 | Borrowed Light | 10×6 | 1 | 3 | 8 | Lens carry — borrow the lens from its rack; oil lasts a single lit tick |
| 5 | Shutter Maze | 12×7 | 1 | 4 | 9 | Two shutters in series + a wrong mirror; oil is a single draught |
| 6 | Two Lanes, One Lens | 12×8 | 2 | 5 | 10 | One lens splits the beam down two lanes in parallel |
| 7 | Oil and Order | 12×8 | 2 | 6 | 11 | Tight oil + beam-switch: one mirror throws north or south, never both |
| 8 | Three Bells | 12×8 | 3 | 7 | 12 | Tight-deadline sequencing: three ships due on turns 3, 4, 5 |
| 9 | The Long Carry | 12×8 | 2 | 8 | 13 | Lens carry + shutter + tight oil on the longest north lane |
| 10 | The Second Gate | 12×8 | 2 | 9 | 14 | H9's hub plus a second shutter on the south channel |
| 11 | The Split Lantern | 12×8 | 3 | 10 | 15 | H10's hub plus a split lens branching south to a third ship |
| 12 | The Longest Night | 12×8 | 3 | 11 | 16 | Every lesson at once — the whole north row, deadlines 5/4/11, oil 5 |

Par is pinned to the longest ship lane (a ship berths the moment it arrives guided), so the difficulty curve is in systems, not par: the H4–H12 arc ramps 3→11 while lens carry, shutter mazes, tight oil and tight deadlines compound. H1–H3 teach; H4 opens the second arc with a short, zero-slack lens carry (a rest beat after H3, per sawtooth pacing).

## Design rules

- **One verb: aim the light.** Discrete taps only, never holds — so tap-only playtest tooling can genuinely play it.
- **No oracle:** no suggested mirror, no beam preview, no next-step hint. The HUD shows state only (turns, oil gauge, lamp state, ship pips with deadlines, cursor readout). Feedback shows where things *are* (the beam running, ships lit, oil falling, pier lanterns lit), never where to act.
- **Every denied act names its reason** (no mirror / no lens / occupied / no mount / empty / no shutter / no lamp / dry / off the harbor) — never silence.
- Budgets sit at solver par + 5, so flailing spends the turns before luck can berth every ship (random-act bot: 0/200 per level; greedy guidance-chasing, spam and pass bots lose everywhere).
- **Depth systems seeded (M1), live at M4:** oil economy + ship schedule are sim-complete and unit-tested (an oil-blind eager bot runs dry on Level 3; a deadline-blind solver's plan still wins under real rules, but a Cormorant-late line loses `late` at turn 3). Mirror-only / lamp-only solvers fail every level. The solver's lower bound is oil-aware: only ships that can be guided within the remaining oil count toward the bound.

## Tech

- Three.js **0.160.0** pinned via jsdelivr import map (`three` + `three/addons/`), no build step, static files.
- `physics.js` is a pure, deterministic simulation core (grid harbor, beam ray worklist, mirror/lens/shutter rules, named denials, exact IDA* solver over optics + shutters + lamp + oil + ship state, oil/schedule rules — no DOM/Three.js, no randomness). `game.js` is the presentation layer (rendering, input, audio, feel, screen stack).
- ACES tone mapping, shadow-casting dusk key light, procedural canvas slate/timber/sea textures, a lighthouse tower with a brass lamp room and a warm amber beam, brass mirrors and lenses with glass discs, sliding shutter gates, timber ships with lanterns and sails, pier berths whose lanterns light as ships berth, dusk-harbor backdrop with headlands, breakwater, mist and a far lighthouse sweeping its beam. Custom harbormaster's log UI kit (slate panels, brass rivets, stencilled labels) — no generic defaults, no neon.
- Web Audio synth SFX + generative music that lifts as ships berth. Accessibility toggles: shake %, reduce flashing, text size, high contrast.

## Tests

```sh
npm test              # smoke + bot gates
npm run smoke         # sim rules (beam/mirror/lens/shutter/denials/win/fail/score/rank/save,
                      # par certification, seeded oil + schedule rules, one-strategy gate)
npm run bot           # anti-slop gates: solver clears all 12 levels at par;
                      # greedy/spam/pass bots lose; random-act 0/200 per level;
                      # mirror-only / lamp-only solvers fail; oil-blind eager bot runs dry on L3
npm run render-check  # headless browser: menu over live demo, real keyboard/click acts,
                      # named denials, locked oil/schedule chips, autopilot clear, deep links, a11y
npm run tail-check    # short deep-link / a11y / portrait / HUD-overflow tail of render-check
                      # (split out: the full render-check's long swiftshader session kept
                      # getting killed externally; the tail proves in ~5 min what it covers)
npm run screenshots   # size sweep 1280x720 / 2560x1080 / 1080x2340 + levels 2/3 + fail states
```

## License

MIT — see [LICENSE](LICENSE).
