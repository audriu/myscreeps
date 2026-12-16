# AGENTS.md

Instructions for coding agents working in this repository.

## Environment & Account

- **Game**: [Screeps](https://screeps.com/), account `Dzioba`.
- **Active shard**: `shard1` (home room `W49N25`). `shard0` was abandoned on 2026-11-02; all rooms there are gone.
- **Output rule**: Do not create or publish Artifacts. Give output in the terminal or as regular repository files only.

## Repository Layout

- `default/` — self-contained Screeps colony AI (CommonJS modules, no external runtime dependencies). See [default/README.md](default/README.md) for full behaviour, console commands, and configuration tables.
  - `main.js` — game loop (`module.exports.loop`), per-stage `guard()` error isolation, periodic console summaries, pixel generation.
  - `config.js` — all tunables (population caps, planner, defense, links, war, courier, terminal, expansion, reclaim, CPU thresholds).
  - `util.js` — caches, movement/traffic (`travel`: room routes and exit waypoints for trips to other rooms; `safe: true` keeps out of other players' rooms with towers, `via` names a room to pass), room helpers, logging.
  - `bodies.js` — body plans scaled to room energy budget.
  - `roomState.js` — per-tick room snapshot, structure index, creep index, and loot discovery (`findLoot`).
  - `planner.js` — checkerboard layout around the first spawn, spawn un-boxing, road/rampart placement (the min-cut perimeter; key structures only in a room without one), cleanup of off-grid inactive structures.
  - `mincut.js` — max-flow minimum cut between room exits and the base: the perimeter rampart tiles.
  - `spawner.js` — population targets and priority-ordered spawning.
  - `roles.js` — creep behaviours (`miner`, `hauler`, `upgrader`, `worker`, `defender`, `claimer`, `courier`, `scout`, `escort` (kills the reservers of a room we are claiming), the remote roles, `mineralMiner`, `chemist`, `porter`, plus war roles).
  - `war.js` — console-driven offence via `Memory.war` (`soldier` and `unclaimer` roles, muster, rally, march, the squad's way into the target (`plan`: walk around or break the weakest wall), closest-first clearing, final sweep, controller strikes).
  - `defense.js` — tower targeting/healing/repairing, safe mode triggers, worker rampart fortification thresholds, which ramparts are kept up (`kept`: only the perimeter where there is one, `defense.wallOnly`).
  - `logistics.js` — source/controller/storage links, cross-room terminal energy balancing, and the upgrade focus (`Memory.empire.focus`: one room is pushed to RCL 8, the others cut their upgrading and send their spare energy there by terminal).
  - `empire.js` — cross-room helpers, couriers, scouting (also of rooms around salvage bases), automatic and manual claiming (`Memory.empire.claim`; a target reserved by somebody else gets a bigger claimer that breaks the reservation first, and an `escort` while the holder's reservers are there), reclaiming lost rooms, room release (`Memory.empire.release`).
  - `remote.js` — remote mining of unowned neighbour rooms and of rooms two out (`Memory.empire.remotes`, `via`: the room in between): room choice, spawn requests for `remoteMiner`, `remoteHauler`, `reserver` and `guard`, retreat from invaders.
  - `power.js` — power: observers and the banks they find (`Memory.empire.banks`), bank teams (`bankAttacker`, `bankHealer`, `bankHauler`: the forecast of when a bank breaks decides replacements and haulers), the hub's power spawn, the operator (power creep `operator1`: created, given powers, spawned, renewed, put to work).
  - `market.js` — the market: selling what the empire holds beyond a kept stock (base minerals and first-tier boosts; floor from the 14-day price history, deals within reach or sell orders of its own), mining minerals for sale, buying only what `Memory.empire.market.buy` lists; never below `Memory.empire.market.keep` credits, never touching orders it did not create.
  - `industry.js` — the hub (`Memory.empire.hub`), mineral mining, the terminal network (the hub's storage keeps room for energy: `industry.hubMax`), labs (reactions, upgrade and war boosts; the armory, `Memory.rooms[hub].armory`: all labs at one spot making war boosts, the planner moving them there one at a time; lab rooms, `Memory.empire.labRooms`: the rooms that upgrade most get six labs each, their reagents by terminal (`supplyLabs`), and make the upgrade boost for their own upgraders), the factory, nukers (built at RCL 8 once storage and terminal together hold the energy, loaded with the hub's ghodium and with energy from every terminal's idle reserve, `nuker.fund`; launching stays manual), the carry jobs for `chemist` and idle haulers (`moves`), and `porter`s that carry other players' leftovers out of a room with no store of ours or out of rooms nobody holds (salvage).
  - `adopt.js` — one-time `Memory` migration and legacy creep adoption.
- `tools/sim/` — offline simulator (`fetch.js`, `run.js`, `engine.js`, `constants.js`) that runs `default/` against real room snapshots in `tools/sim/data/` (gitignored). See [tools/sim/README.md](tools/sim/README.md).
- `tools/mem.js` — prints a path of the live `Memory` (`node tools/mem.js empire.hub`); the auth token comes from `~/.screeps_token` or `SCREEPS_TOKEN`.
- `README.md` — top-level overview and quick commands.

## Coding & Architecture Rules

- **No hard-coded room names** in `default/` (discover everything from live game state; only optional overrides in `config.avoidRooms` / `Memory` are room-specific).
- **Error isolation**: keep per-room and per-subsystem work wrapped so an exception in one room or creep never halts the tick for the rest of the empire.
- **Tower priority**: towers below 70% energy outrank spawns, extensions, upgrading, links, storage, and terminal. Preserve this invariant when touching `roles.js`, `roomState.js`, or `spawner.js`.
- **Creeps finish what they started**: a creep decides when it loads or empties, not on a timer in between. One that has taken a real load at one place (a quarter of its capacity) unloads it before visiting another source; a worker keeps the job it picked (build, repair, fortify, fill, upgrade) until the load is gone or the job is done. The only interrupt is the tower priority above. Preserve this when touching `roles.js`.
- **Leftover structures**: structures belonging to previous owners in our rooms cannot be taken over, only looted (when uncovered by hostile ramparts) or dismantled; soldiers leave loot-holding leftovers standing while they still contain resources. The planner removes every leftover that holds nothing (ramparts included) and cancels other players' construction sites (`planner.leftoversPerPass`); never one that still holds something.
- **Documentation**: when changing behaviour, `Memory` console commands, or `config.js` keys, update [default/README.md](default/README.md) (and [README.md](README.md) / [tools/sim/README.md](tools/sim/README.md) if relevant) in the same commit.

## Testing Before Deploying

Run the offline simulator against local snapshots before committing code changes:

```bash
# Refresh room snapshots from shard1 (saved to tools/sim/data/, gitignored)
node tools/sim/fetch.js Dzioba shard1

# Run the AI for 2000 ticks and verify 0 exceptions
node tools/sim/run.js default W49N25 2000
```

Additional scenario flags (`--quiet`, `--invade`, `--core`, `--unowned`, `--reserved`, `--lost`, `--gcl`, `--release`, `--war`, `--go`, `--hostile`, `--cheap`, `--unclaim`, `--nomuster`, `--give`, `--rcl`, `--hub`, `--focus`, `--boost`, `--bank`, `--fog`, `--power`, `--market`, `--price`, `--order`, `--cfg`, `--mem`, `--dump`, `--trace`, `--map`, `--data`) are documented in [tools/sim/README.md](tools/sim/README.md).

After a change to soldiers, also run them against a real enemy room: a snapshot of another player's room loads with its creeps, and its towers, defenders and wall menders act (see "Enemy rooms" in the simulator README).

## Lessons From Live Incidents

Found the hard way on 2026-11-14 (a raid on the home room, then a war party stranded in a dead-end room). Read them before diagnosing something that happened in the live game.

- **Check the cause in live data before fixing it**: the public web API returns the objects of any room without a token (`https://screeps.com/api/game/room-objects?room=ROOM&shard=shard1`; also `game/room-terrain`, `game/time`, `user/find`, `user/rooms`): creeps with bodies and boosts, tombstones, ruins, stores, the controller's `safeMode` and `safeModeAvailable`, nukes. It works for other players' rooms too. `Memory` needs an auth token: `node tools/mem.js PATH` reads one path of it (`empire.hub`, `rooms.ROOM`, `war`; no path lists the top-level keys) with the token in `~/.screeps_token` or `SCREEPS_TOKEN`, which is never kept in this repository. The API allows 1,440 `Memory` reads a day. Only read with it; ask the user before writing `Memory` or running a console command. The first explanation of the raid, made from the code alone, was wrong; the attackers' tombstones and our controllers showed the real cause.
- **Safe mode is one room at a time**: `activateSafeMode()` returns `ERR_BUSY` (-4) while any other room of ours is in safe mode (20,000 ticks), so a poke at a minor room can leave the home room without it. When safe mode "did not fire", look at every owned controller first; the script logs `safe mode failed (<code>) after <reason>`.
- **The event log names targets that may be gone**: a hit that destroys its target cannot be looked up with `Game.getObjectById` a tick later, which is why `defense.js` remembers our ids while hostiles are in the room. `EVENT_ATTACK_TYPE_DISMANTLE` is 4 (5 is hit-back, 6 is nuke).
- **The room replay shows who did what**: `https://screeps.com/room-history/shard1/ROOM/TICK.json` (`TICK` a multiple of 100, no token, gzip) holds 100 ticks of every object in the room, with each creep's and tower's `actionLog` (what it hit, healed or repaired, and where). On 2026-11-15 it showed in minutes why 100 soldiers died in W49N17 without breaking anything: 426 hits on eleven walls, none on the two thin ramparts they stood in front of.
- **Nearest in a straight line is not nearest**: soldiers picked the closest enemy by range. In a walled room that was a creep in a sealed chamber behind the gate, so the path search ended at the gate and the squad stood there; walls were only hit by a soldier whose search came back empty, and `util.travel` took a soldier standing still at a wall for a traffic jam and stepped it away. Targets in a hostile room are now chosen by the way there (`war.plan`); keep it that way when touching soldier targeting.
- **A wall is not the whole defence**: with the fix the same squad breaks the gate rampart in 15 ticks in the simulator and still dies, because two towers that are kept full deal 600 to 1000 damage a tick. Soldiers that arrive one by one are shot one by one. Before telling the user a room can be taken, run the squad against a snapshot of it (`tools/sim/data/gate-W49N17` is the set from that day).
- **`moveTo` does not cross the map**: its path search opens 16 rooms at most and, when it runs out, returns the path to the tile nearest the target, so the creep walks into a corner of a dead-end room and stays there. All movement goes through `util.travel`, which follows a room route one exit tile at a time; do not call `creep.moveTo` anywhere else.
- **Never recycle a creep for being stuck outside our rooms**: abroad, "no path" means the route is wrong, not that the creep is walled in.
- **"0 errors" is not "healthy"**: the standard run only proves the script does not throw. Read the `[start]`/`[end]` lines and the spawn log as well. After the raid the home room spawned nothing for 1,100 ticks (a hauler was alive, no miner, the spawn stuck at 300 energy because every delivery went to the towers); every standard run of that day showed it, three spawns in 2000 ticks, and it went unnoticed.
- **An invader core's reservation outlives the core**: a level-0 core keeps the controller reserved for the Invader up to 5,000 ticks ahead, and that reservation stays after the core is destroyed. On 2026-11-29 salvage ignored W52N25 (278k of boosts) because of it; anything that waits for "not reserved by somebody else" must accept an Invader reservation once the core is gone (b14b28c).
- **"Is it happening?" is a diff, not a guess**: compare a store with an earlier snapshot of the same room, then read the room replay for the creep that did it (its `store` changing trip by trip). On 2026-11-29 that showed in minutes that porters had emptied W48N32 and taken 23k of boosts from W49N27 within about 1,000 ticks of the deploy, while W52N22 had not been touched.
- **A full store drops things on the floor**: a creep whose load nothing takes drops it, and dropped resources decay. On 2026-11-30 the hub's storage stood at 999k of 1M and the chemist, told to carry the terminal's compounds there, had left 5,591 GH and 1,058 batteries beside the terminal. Dropped resources are in `room-objects` as type `energy` with a `resourceType`; look for them when a room is full, and check a store's free capacity before planning a move into it (`industry.build`). A full storage also shows as a clogged factory and labs that are never refilled.
- **A room burns only what reaches its controller**: with 150k energy in stock and six upgraders W46N29 still upgraded at a third of what the WORK parts allowed, because three small haulers walked 300 energy at a time to the controller container. Before raising upgrader numbers, count what the links (800 per cooldown, the cooldown being the distance) and the haulers can bring; upgraders shown with 0 energy in a trace are the sign. A store the haulers stop using for a few hundred ticks while it is full is another one: `roles.go` writes a target off for the whole room after one failed path search, which a crowd around the terminal is enough for (our own storage and terminal are exempt now).
- **Check a room's exits before routing through it, in the game and in the simulator**: on 2026-12-07 soldiers in a war test stood still for 900 ticks and one walked through the target to reach the labs. The code was fine. W46N29 (the hub) has one exit, four tiles on its north edge into the W46N30 highway, and the test target could only be entered from rooms the run had not loaded (the simulator knows only the rooms on its list). Count the open edge tiles per side from `game/room-terrain` first; a rally point next to the hub means W46N30.
- **A live bug the simulator does not show is a simulator bug first**: its `moveTo` used to route room by room, which hid the stranding above. Make `tools/sim/engine.js` behave like the game, reproduce the problem with the old script on snapshots of the real rooms (`--data=DIR`), then fix the AI and compare old and new on the same snapshot.
- **A stall only the simulator shows may be the simulator**: on 2026-12-07 the hub stopped sending reagents to the lab rooms in a 14,000-tick run because its terminal stood 230,000 over its capacity: the simulator's `send` put everything into the other terminal, while the game moves only what fits. The live terminal had 107,000 free. Compare the simulated store with the live one (`room-objects`) before changing the AI for it.
- **A rule that never fires passes every run**: the nuker of f229902 waited for 150k energy in the hub's storage. On 2026-12-07 the hub held 64k there and 136k in its terminal (haulers leave a terminal's reserve alone) and made 5 a tick to spare, so no nuker was ever placed, live or in any whole-empire run of that day; `built` in the summaries never listed one, and nobody looked. It had been tested with `--give=W46N29:energy=900000`. Test a threshold with what the rooms really hold, and look for the thing itself in `built`, `reactions`, `boosted` or the status lines (`nuker=ENERGYe/GHODIUMG`).
- **Count the thing itself in the live rooms, not the machinery around it**: on 2026-12-10, three days after the lab rooms went live, 34 labs stood in six rooms and 3 of 434 upgrader WORK parts carried a boost (`room-objects`: `boost` on the body parts). The hub's terminal had held 0 energy since 2026-12-08: the nuker took it down to 10k within hours of 6979a56, the fees took the rest in a day, and haulers refill a terminal only from a storage above 100k, which the hub's is not (its power spawn burns what it holds above 60k). A terminal that cannot pay sends nothing and logs nothing (`supplyLabs` cuts the shipment to what the energy pays for), so 8,764 GH, 16,568 H and 8,929 O waited in it for 30,000 ticks. When something that travels by terminal is slow, read the sender's `terminal.store.energy` first, then the room replay for the tick it ran dry.

## Commit & Deploy Workflow

- **Pushing to `main` deploys**: the Screeps GitHub integration syncs `default/*.js` from `main` directly into the in-game `default` branch.
- **Always commit and push finished changes**: once a change in this repository is complete and verified with the simulator, commit it and run `git push` to `main` right away without leaving it uncommitted or asking first, then report the commit hash.
- **Commit message style**: concise one-line subject in the form `Area: what changed.` (for example, `Towers: rearm them before anything else.` or `Claims: log when a claim starts and why one is dropped.`).
