# sim

Offline simulator for the `default` script. It mocks enough of the Screeps API
(rooms, structures, creeps, spawning, movement with fatigue, exit-tile bouncing, harvesting,
building, upgrading, links, towers, raiders (NPC invaders or another player's creeps) whose hits land in `Room.getEventLog()`, safe mode,
controller reservations, structures other players left behind, minerals and extractors, labs,
terminals, factories, boosts: upgrade, build, repair and carry ones change what a creep does, as do TOUGH ones) to run the script against
snapshots of real rooms and catch runtime errors and logic problems before
uploading. It is an approximation, not the engine.

Path finding follows the game where it matters for getting stuck:
`PathFinder.search` crosses room edges, opens 16 rooms at most, stops after
`maxOps` and then returns the way to the tile nearest the goal; `moveTo` to
another room is one such search (not a room-by-room route), so a creep sent
far away with a bare `moveTo` ends up in a dead-end corner like in the game.
`Game.map.findRoute` honours `routeCallback` costs.

`moveTo` keeps its path like the game does: for `reusePath` ticks from the
search, without looking again in between. A path that has run out short of
the target answers `ERR_NO_PATH` until that time is up, and a creep pushed
off its path searches again. Moves are resolved together: one creep per tile,
creeps may follow each other and change places, and creeps of other players
stand in the way.

Damage takes a creep's body parts out from the first one on, as in the game
(healing brings them back from the last), so a soldier that has lost half its
hits has usually lost its ATTACK parts. A hit on something under another
player's rampart lands on the rampart. `rangedMassAttack` hits every hostile
creep and owned hostile structure within 3 tiles (10, 4 and 1 per part).

Towers work as in the game: 600 damage, 400 healing and 800 repair up to
range 5, falling to a quarter at range 20 (until 2026-12-17 ours did a flat
300, 200 and 400, which made every distant rampart cheap to hold and every
close-in fight harder than it is); boosted TOUGH parts take their share off
a tower's hit.

A known difference that matters when reading the numbers: containers lose 5000
hits every 100 ticks even in owned rooms (the game: every 500 there). Towers
therefore burn several times more energy on container repairs than they do
live, and a room short of energy looks poorer than it is.

Safe mode follows the game: `activateSafeMode` takes a charge, lasts 20,000
ticks and starts a 50,000-tick cooldown; it answers `ERR_BUSY` while another
room of ours is in safe mode, `ERR_TIRED` on cooldown, with the controller's
upgrading blocked or its downgrade timer run low, `ERR_NOT_ENOUGH_RESOURCES`
without a charge. A snapshot keeps the safe mode, cooldown and charges the
room had, so one room in safe mode blocks every other in the run, as it does
live; `--safe=ROOM[:N]` clears a room's safe mode and cooldown (and gives it N
charges). While a room of ours is in safe mode nothing hostiles do there
lands. The status lines show `safe=ready/3` (charges), `safe=ON:19950/2`
(ticks left) or `safe=cooldown:21005/3`, and `hostiles=N`; the summary counts
`safeModes`, and the events list `SAFE MODE in ROOM at tick N`.

The event log is the game's: what happened in a tick is in
`Room.getEventLog()` on the next one, with `EVENT_ATTACK` and its
`attackType` (1 melee, 2 ranged, 4 dismantle, 5 hit back); a hit on something
under a rampart is logged against the rampart.

Unowned rooms behave like in the game where remote mining depends on it: a
source holds 1500 in a neutral room and 3000 in an owned or reserved one,
`reserveController` adds a tick per CLAIM part (5000 at most) and the timer
runs down by one each tick, `attackController` takes a reservation down by a
tick per CLAIM part with no 1000-tick block, and nobody can harvest or build
in a room somebody else owns or reserves. Structures of other players are
loaded with their stores (inactive unless their owner holds the controller):
they can be emptied, not used. A hostile rampart blocks walking and locks
the store under it. A creep that dies leaves a tombstone for 5 ticks a body
part with its load and, for the life it had left, a fifth of its body's
energy and of its boosts (a boosted invader shot at the exit: 95 GO, a
source keeper: some 600 energy); when the tombstone goes, what it holds
lies on the floor as piles, which have no `store`. A creep's `pickup` is an
action of its own, as in the game, which carries out a pickup and a
withdraw (or a transfer) of the same tick. Energy that rots on the floor is
counted by room (`rotted` in the stats), energy carried into a storage or
terminal by role (`banked`): what a mine's haulers bring home, and what
never gets there.

Power is modelled as far as `power.js` uses it: a power bank (`--bank`) has
2,000,000 hits, returns half of every hit to the creep that dealt it, lives
its `ticksToDecay` and leaves a ruin for 10 ticks, after which the power
lies on the floor (ruins drop what they hold when they go); a power spawn
turns 1 power and 50 energy a tick into `Game.gpl` (`--power=N` starts the
account with N power burnt: 4000 is level 2); `PowerCreep.create`, `upgrade`
(level requirements as in the game), `spawn`, `renew`, `enableRoom` and
`usePower` work, with ops, cooldowns, ranges and the effects of
GENERATE_OPS, OPERATE_EXTENSION, OPERATE_SPAWN, OPERATE_TOWER,
OPERATE_STORAGE, OPERATE_LAB, OPERATE_TERMINAL, OPERATE_CONTROLLER and
REGEN_SOURCE. A power creep is not a creep for the script, as in the game:
it has no body, fatigue or `getActiveBodyparts`, it is not in `Game.creeps`,
`FIND_MY_CREEPS` or `LOOK_CREEPS`, and it blocks its tile. With `--fog`
`Game.rooms` holds only rooms we own or have creeps or structures in, and the
room an observer looked at on the tick before, so observers are needed to
see a bank; without it every loaded room is visible, which the game is not.

The market exists only with `--market[=CREDITS]`: `Game.market` then has
credits, orders, deals (10 a tick, terminal cooldown, energy for the way),
`createOrder`, `extendOrder`, `changeOrderPrice`, `cancelOrder` with their
5% fees, transactions and a 14-day history. The prices are made up
(energy 10, H 30, O 20, U/L/K/Z 15, X 60, G 150, first-tier compounds 40,
second 120, third 300, power 150; `--price=RES:PRICE` changes one, 0 takes
it off the market). Other players are four orders per resource: a buy
order at 92% and a sell order at 110% of that price at the nearest
crossroads, and a better pair (104% and 97%) on the far side of the map,
too far to be worth the energy. An order of ours is filled 1500 units
every fifth tick while it asks no more than 3% above the price (or bids no
less than 3% below it). A filled order stays among ours, inactive with 0 left, as in the
game. Pixels (`Game.resources.pixel`, `--pixels=N` to start with; 40,000
unless `--price=pixel:P`) have three bids of other players, at 105%, 98%
and 60% of their price, and are sold without a terminal.
`--order=buy|sell:RES:PRICE:AMOUNT:ROOM` adds an
order of another player. It tests the script's rules, not what the real
market would pay. Without the flag `Game.market` only calculates transfer
costs and `market.js` does nothing.

```
node tools/sim/fetch.js <username> [shard] [--neighbours]   # snapshots into tools/sim/data (ignored by git), shard1 by default; --neighbours adds every room next to one of yours
node tools/sim/fetch.js <username> shard1 --neighbours --memory [--out=DIR]   # ... and the live Memory as memory.json (needs the token), with the remotes and keeper mines it names; --out: another directory (run.js --data=DIR)
node tools/sim/run.js default W49N25 2000          # one room, 2000 ticks
node tools/sim/run.js default W46N28,W45N28 4000 --quiet                       # remote mining: a home room and its free neighbour
node tools/sim/run.js default W46N28,W45N28 3200 --invade=W45N28:1800          # invader in the remote room: retreat, guard, back to work
node tools/sim/run.js default W46N28,W45N28 3500 --core=W45N28                 # remote room held by an invader core
node tools/sim/run.js default W46N29 14000 --hub=W46N29 --give=W46N29:energy=300000,G=3000,H=3000   # hub: labs get built, make GH, upgraders take it
node tools/sim/run.js default W46N29,W46N28,W46N31,W47N27 14000 --hub=W46N29 --give=W46N28:energy=600000 --cfg=industry.labRooms=1   # lab room: W46N28 builds six labs, gets GH, O and H from the hub, makes GH2O, boosts its upgraders
node tools/sim/run.js default W46N29,W46N28,W46N31,W47N27 16000 --hub=W46N29 --give=W46N28:energy=700000 --cfg=industry.labRooms=1 --cfg=industry.supplyFloor=55000   # ... from base minerals (the hub's GH stays where it is)
node tools/sim/run.js default W46N29 6500 --hub=W46N29 --give=W46N29:energy=500000,XUH2O=3000,LHO2=3000 --war=W46N28:99999 --boost   # war boosts
node tools/sim/run.js default W46N29,W46N30,W46N31,W46N32,W46N33 3000 --hub=W46N29 --armory=W46N29:25,10 --boost --war=W46N33:200 --hostile=W46N33 --mem=2:war.gather=true '--mem=2:war.rally="W46N30"' --give=W46N29:energy=300000 --status=500   # boost at the hub, gather on the highway, march (W46N29's only exit is north into W46N30)
node tools/sim/run.js default W46N29 20000 --hub=W46N29 --armory=W46N29:25,10 --map   # armory: the labs move to 25,10 one at a time and make war boosts
node tools/sim/run.js default W46N29 12000 --hub=W46N29 --rcl=W46N29:7 --give=W46N29:energy=600000,battery=8000   # RCL7: second spawn, third tower, factory opens batteries
node tools/sim/run.js default W46N29,W46N28,W46N31,W47N27 6000 --hub=W46N29 --focus=W46N29   # upgrade focus: the others ship energy, W46N29 burns it (load every owned room for real numbers)
node tools/sim/run.js default W46N27 8000                                      # leftovers of another player gathered, the empty ones removed
node tools/sim/run.js default W46N29,W46N30,W47N30,W48N30 3400 --fog --hub=W46N29 --give=W46N29:energy=200000 --bank=W48N30:20,24:5200:40   # power bank three rooms from the hub: observer finds it, three pairs break it, five haulers bring 5200 home
node tools/sim/run.js default W46N29 22000 --hub=W46N29 --give=W46N29:energy=900000,power=6000 --power=3900   # nuker built and loaded, then the power spawn, 6000 power burnt, operator created at GPL 1, given powers and spawned from GPL 2
node tools/sim/run.js default $(ls tools/sim/data/rooms | sed 's/.json//' | paste -sd,) 12000 --hub=W46N29 --status=1200   # the hub's nuker with what the rooms really hold: placed at once, built, paid for by the other terminals (`Nuker: ROOM sent N energy`), `nuker=ENERGYe/GHODIUMG` in the status lines
node tools/sim/run.js default W46N29 6000 --hub=W46N29 --give=W46N29:energy=300000,power=3000 --power=16000 --cfg=power.afterNuker=false   # power spawn before the nuker; GPL 4 from the start: the operator takes three powers
node tools/sim/run.js default W46N29,W46N28,W46N31,W46N30 4000 --hub=W46N29   # the hub's storage is full of minerals: the largest piles go back out to W46N28
node tools/sim/run.js default W46N29,W46N28,W46N31,W47N31 1500 --hub=W46N29 --market=0 --dump=empire.market   # no credits: the first sale is a deal, then sell orders; 91k U sold
node tools/sim/run.js default W46N29,W46N28,W46N31,W47N31 3000 --hub=W46N29 --focus=W46N28 --market=500000 --mem=2:empire.market.buy='{"energy":{"price":12}}'   # 450k credits kept; the sales buy energy for the focus room
node tools/sim/run.js default W46N29,W46N28,W46N27,W48N27,W48N31,W48N32,W47N31,W46N31 800 --hub=W46N29 --market=28600000 --mem=2:empire.market.keep=0 --price=energy:129 --price=L:481 --order=buy:energy:160:50000:W39N42   # a big sale just came in: the credits go to the minerals, no energy is sold (f698ea7 bid for 122k energy and sold 40k of its own at the same time)
node tools/sim/run.js default E15N38,E14N38 3000 --quiet
node tools/sim/run.js default E15N38 800 --invade=E15N38:300:big
node tools/sim/run.js default W49N26 1700 --safe=W49N26 --raid=W49N26:10:Invader:boosted:2,21:3,22   # a boosted invader and two boosted healers at the rampart 3,22 for their whole life: workers hold it, no safe mode
node tools/sim/run.js default W47N31 80 --safe=W47N31 --raid=W47N31:10:SomePlayer:siege:8,48       # a player's boosted dismantlers at the wall: safe mode on the first hit that leaves the rampart three ticks
node tools/sim/run.js default W47N31 60 --safe=W47N31 --raid=W47N31:10:SomePlayer:siege:25,38      # the same squad behind the wall: safe mode after the first building is hit
node tools/sim/run.js default W47N31,W49N26 80 --safe=W47N31 --safe=W49N26 --memfile=tools/sim/data/plans.json --raid=W47N31:10:SomePlayer:siege:8,48 --raid=W49N26:30:OtherPlayer:siege:2,21   # two rooms breached: the second cannot start safe mode (-4) and loses 23 buildings
node tools/sim/run.js default $(ls tools/sim/data/rooms | sed 's/.json//' | paste -sd,) 1600 --memfile=tools/sim/data/plans.json --raid=W49N26:20:Invader:boosted:2,21:3,22   # the whole empire with its real perimeters (see --memfile below)
node tools/sim/run.js default W48N25 800 --invade=W48N25:300:dis   # 3 dismantlers (25 WORK) one-shotting extensions
node tools/sim/run.js default E15N38,E16N38 5000 --unowned=E16N38   # claim + settle test
node tools/sim/run.js default W46N29,W46N30,W45N30,W44N30,W43N30,W42N30,W42N29 2500 --hub=W46N29 --reserved=W42N29:1300:2 --mem=2:empire.claim='{"target":"W42N29","from":"W46N29","reclaim":true}'   # claim a neutral room another player keeps reserved (needs the six rooms on the road in data/)
node tools/sim/run.js default E12N34,E11N34 3000 --lost=E11N34      # reclaim a room whose controller was lost
node tools/sim/run.js default E13N34,E13N35,E12N36 1500 --lost=E13N35 --gcl=2 --release=E12N36:400  # GCL full, give a room up
node tools/sim/run.js default E13N34,E13N35 1500 --lost=E13N35 --gcl=1 --gclraise=500            # GCL full, then a level up
node tools/sim/run.js default E13N34 600 --trace=50 --map
node tools/sim/run.js default E12N37,E13N36,E13N38,E12N38,E13N37 4000 --war=E13N37:1 --go --hostile=E13N37   # attack, final sweep
node tools/sim/run.js default E12N39,E12N35 1500 --cheap                   # low-energy muster (Memory.war.cheap)
node tools/sim/run.js default E11N38,E12N39,E13N37,E11N39,E13N36,E12N37,E12N36,E11N37,E12N38,E11N35,E11N36 4500 --cheap --war=E11N36:1 --unclaim=5   # controller attack, 5 per strike (needs E11N36 in data/, see below)
```

The multi-room examples above use rooms from the old shard0 snapshot (abandoned
2026-11-02); they only run with those files still in `data/`.

`--reserved=ROOM[:TICKS[:RATE]]` gives a neutral room another player's
reservation (`TICKS` left; without it the snapshot's own is kept). With
`RATE`, a reserver of that many CLAIM parts stands next to the controller,
adds them every tick and takes every freed controller back before our
claim gets in (the worst case of the game's race; `RESERVED AGAIN` in the
events, `retaken` in the stats). Killed, it comes back 300 ticks later on a
free tile next to the controller (`RESERVER of ... died`). `claimController`
returns `ERR_INVALID_TARGET` on a controller that is owned or reserved by
somebody else, `ERR_GCL_NOT_ENOUGH` when we already own `--gcl` rooms (a
claimer still on its way when the last slot was taken claimed one more
until 2026-12-20), and a claim is listed in the events (`CLAIMED ROOM at TICK`).

`--raid=ROOM:TICK:OWNER:BODIES[:X,Y[:GX,GY]]` (repeatable) walks creeps of
another player into a room at `TICK`, next to `X,Y` when given (else at the
first free tile along the top edge, or the left one); `OWNER` `Invader` makes
them NPC invaders. `BODIES` is creeps joined by `+`, each a body in order like
`5T,20A.UH,25M` (T tough, A attack, R ranged attack, H heal, W work, M move,
C carry, X claim; a boost after the dot), or one of the sets taken from live
raids: `pair` (an attacker and its healer, no boosts: W47N31, 2026-12-17),
`invaders` (an NPC invader and its healer: W46N27, 2026-12-01), `boosted`
(a boosted NPC invader with two boosted healers: W49N26, 2026-12-11) and
`siege` (two fully boosted dismantlers and two healers). In a room of ours
those with ATTACK or RANGED_ATTACK go for the nearest creep of ours they can
walk to; with none, and always for those with only WORK, they head for the
nearest spawn (or for `GX,GY`, to replay a raid at the rampart it really
hit) as if our ramparts were not there and hit the one in the way: melee,
dismantling and shots land on the covering rampart, creeps of ours with
ATTACK hit back, healers heal whoever of theirs has lost most (12 a part
next to it, 4 up to three tiles away) and keep beside a fighter. They live
1,500 ticks. The summary counts `raidHits` by what was hit (`rampart`,
`creep`, `extension`, ...), `raidersKilled`, `towerHeals` and
`towerRepairs`. `--invade=ROOM:TICK[:big|:dis]` is the older shorthand for
one to three NPC invaders.

A run starts with an empty `Memory`, and the planner plans nothing while
hostiles are in a room: a raid that arrives before the perimeter was
planned meets a room the script treats as having no wall (every rampart and
building counts for safe mode, nobody holds the wall), and the events say
so (`RAID on ROOM, which has no perimeter in its plan`). One room plans its
perimeter on the second tick, so `--raid=ROOM:10:...` is late enough; with
more rooms loaded the cuts are spread over thousands of ticks (the second
of two rooms has none after 400). Start those runs from the live plans:
`--memfile=FILE` merges a JSON file into `Memory` on the second tick, e.g.
`{"rooms":{"W49N26":{"plan":{...}}}}`. One read of the live `Memory` makes
it for every room:

```
node tools/mem.js rooms | jq -c '{rooms: with_entries(.value |= {plan})}' > tools/sim/data/plans.json
```

With the plans in place a run also stops rebuilding ramparts where its own
fresh cut differs from the live one (70 ramparts built and 47 lost in 1,600
ticks without them, none with).

`--core=ROOM` puts a lesser invader core (100k hits, no weapons) into a
room; it keeps the controller reserved and wears down anyone else's
reservation. `--invade=ROOM:TICK` also works for rooms without a spawn: the
invader then hunts our creeps, and dies of age after 1500 ticks. NPC
invaders in a room that is not ours act by the engine's own code
(`processor/intents/creeps/invaders`): shooters keep three tiles off and
shoot the weakest creep in reach, healers go to whoever of theirs is hurt
and flee to four tiles otherwise, swamp slows them; those a snapshot holds
are loaded. Healing lands after the damage of the tick, and boosted TOUGH
takes its share off our hits too. A creep heals once a tick: a second
`heal` call replaces the first. Rooms
without an owner are listed as `transit` with their reservation, source and
container contents and the energy mined there (`mined=`).

A run with a single room that has a terminal makes that room the hub, so it
starts on its labs (sites of 50000 each) and upgrades less meanwhile; load
the real hub as well when that matters.

Lab rooms (labs away from the hub) need the hub loaded, since their reagents
come from it by terminal. Read the `Labs: ROOM builds ...` and `ROOM: labs
make ...` / `ROOM: labs break ...` console lines and, in the summary,
`built.lab`, `reactions` (units made per compound; `reactionsBy` the same room by room), `reversed` (units broken
up per compound, `reverseReaction` as in the game: lab1 takes the first
reagent of the first pair that fits what the two labs hold), `boosted` (body
parts per compound) and `sent`. The ghodium in the hub's stock against the
committed script, the six lab rooms from the live list:

```bash
R=W46N29,W51N26,W47N24,W46N28,W48N33,W49N28,W48N25
M='--mem=2:empire.labRooms=["W46N28","W47N24","W51N26","W48N33","W49N28","W48N25"]'
node tools/sim/run.js default $R 16000 --hub=W46N29 --armory=W46N29:25,10 "$M"
``` A poor
room takes about 20,000 ticks per lab; `--give=ROOM:energy=600000` shows
the labs at work within 7,000. `--cfg=industry.roomLabs=0` is the run
without them to compare with.

Boosts come off as in the game (`lab.unboostCreep(creep)`; the engine's
`processor/intents/labs/unboost-creep.js`): the lab has to be ours, active,
free of cooldown and next to the creep (`ERR_TIRED`, `ERR_NOT_FOUND` for a
creep without a boost, `ERR_NOT_IN_RANGE`). At the end of that tick every
boost is gone, 15 of each compound per part lie on the creep's tile (in a
container when one stands there; none of the energy comes back), and the
lab cools down for the compound's reaction time from base minerals, three
times over per part: GH2O 180 ticks, GH 75, XGH2O 420, so 2,700 ticks for
an upgrader of 15 WORK. A cooling lab cannot react or take boosts off; it
still boosts and still gives its reagent to another lab's reaction. The
pile can be picked up from the next tick on and loses one unit a tick. The
summary counts `unboosts` (creeps), `unboosted` (parts per compound),
`unboostBack` (units), `unboostCooldown` (lab ticks) and `decayed` (what
rotted on the floor, by resource, energy left out). Labs, terminals and
factories start a run with the cooldown the snapshot shows.

Two counters in the summary show labs that are busy with nothing. `labBounces`
(by room): a load a creep took out of a lab within three ticks of one being
put in, which is a chemist carrying a boost into the lab and out again.
`labsAsleep` (by room): ticks on which a room's labs, with a run of reactions
on, were set to sleep more than 200 ticks ahead (`Memory.rooms[ROOM].labs.wake`;
no reaction takes longer than 160). Both happened live on 2026-12-29, and two
data sets hold the rooms as they stood then (merged from the room replays up
to that tick and saved like `room-objects`; `mem.json` has the live plans and
the labs' job of that tick):

```bash
D=tools/sim/data/lab-loop    # W49N26 and the hub at 75843400: 549 GH2O in the storage, the lab that keeps the boost empty
node tools/sim/run.js default W49N26,W46N29 600 --data=$D --hub=W46N29 --gcl=2 --cpu=76/240 --series=100 --memfile=$D/mem.json --quiet    # script of 2026-12-28: labBounces 14, W49N26=0/26 in every [labs] line; now none and 18/26 after 100 ticks
D=tools/sim/data/lab-sleep   # W49N25 and the hub at 75841190: G and H loaded, three labs still holding GH2O, the fourth 1,762 ticks from cool
node tools/sim/run.js default W49N25,W46N29 2000 --data=$D --hub=W46N29 --gcl=2 --cpu=76/240 --series=250 --memfile=$D/mem.json --quiet   # script of 2026-12-28: labsAsleep 1,562 and 480 GH made; now none and 1,120 GH, 675 OH, 275 GH2O
```

### Comparing two scripts

Two runs of the same script on the same snapshot do **not** give the same
result by themselves: `Game.cpu.getUsed()` is the wall clock, the planner
waits when a tick has cost more than half the limit, the bucket decides
about pixels, new remotes and the empire pass, and from there the runs
drift apart (two runs of the whole empire, 400 ticks, one machine:
149,461 and 155,661 points). `--cpu=USED[/LIMIT]` makes `getUsed()` return
USED at any time of every tick and sets `Game.cpu.limit` (`--cpu=76/240`
is the live account on 2026-12-24: a pixel every 61 ticks). With it a run
is repeatable to the last digit, whatever else the machine is doing, and
several can run side by side. A different USED (70, 82) is a different
roll of the dice for the same script: the spread between such runs is what
a difference between two scripts has to beat.

`--series=N` prints one line of totals every N ticks: points and the
energy they took (the difference is what the boosts added), the upgraders'
WORK parts and how many of them carry a boost, boosts given and taken
back, reactions, and what the empire holds of the upgrade boosts and their
reagents (`hold`: stores, labs, creeps, tombstones, the floor). All of it
is cumulative, so any stretch of a run is the difference of two lines.
`upgradedBy` in the summary is the points room by room. A `[labs]` line
goes with each: for every room with labs `ROOM=BOOSTED/WORK:HELD:COOLING`,
the upgraders' WORK parts that carry a boost and all of them, the upgrade
boost in the room's stores and labs, and the labs that cool down for more
than 200 ticks (an unboost; a reaction takes 5 to 80). It shows the room
whose upgraders work unboosted beside a full lab, which the totals hide.

```bash
R=$(ls tools/sim/data/rooms | sed 's/.json//' | paste -sd,)
mkdir -p scratch/old scratch/runs && git archive HEAD~1 default | tar -x -C scratch/old   # the script before the change (scratch/ is ignored by git and survives a reboot)
M=tools/sim/data/memory.json
node tools/sim/run.js scratch/old/default $R 12000 --hub=W46N29 --gcl=22 --cpu=76/240 --series=250 --memfile=$M > scratch/runs/old.txt
node tools/sim/run.js default             $R 12000 --hub=W46N29 --gcl=22 --cpu=76/240 --series=250 --memfile=$M > scratch/runs/new.txt
node tools/sim/run.js default             $R 12000 --hub=W46N29 --gcl=22 --cpu=76/240 --series=250 --memfile=$M --cfg=industry.unboost=false --cfg=population.upgraderLead=false > scratch/runs/off.txt   # the change switched off: must equal old.txt line for line
grep -h '^\[series\] 12000' scratch/runs/old.txt scratch/runs/new.txt
```

`memory.json` there is the whole live `Memory`, which `fetch.js --memory`
saves beside the rooms within a tick or two of them (`tools/sim/data/memory.json`,
ignored by git; one of the 1,440 reads a day, token from `SCREEPS_TOKEN` or
`~/.screeps_token`). It holds the lab rooms, remotes and creep roles, so the
run starts where the game is instead of planning every room from nothing.
A run on a few rooms must not get it: the rooms would spawn miners for
remotes that are not loaded and starve. The gain of a change to the labs
shows late: the first boosts given back are on creeps again after 1,500
ticks, and the runs of 2026-12-24 were still pulling apart at 12,000.

`terminal.send` moves only what fits into the other terminal, as in the
game (the call still returns `OK`; nothing goes and no cooldown starts when
that terminal is full): `sendsCut` and `sendsFull` in the summary count
those. Before 2026-12-07 the simulator let a terminal fill beyond 300,000,
and the hub's ended up 230,000 over, which stopped everything that waits for
room in it.

Terminal nodes: `Game.map.hasTerminalConnection(a, b)` is true for the same
room, for rooms that touch side to side, and for every other pair unless one
of the two is named by `--cut=ROOM[,ROOM]` (a room whose chain of terminal
nodes is broken). `terminal.send` and `Game.market.deal` return
`ERR_NO_PATH` between rooms that are not connected, counted as
`sendsNoPath` and `dealsNoPath` in the summary.

```bash
node tools/sim/run.js default W46N29,W47N31,W48N31,W46N28 1500 --hub=W46N29 --cut=W48N31   # W48N31 cut off: one warning, the other rooms go on shipping
```

`console.logUnsafe` exists as in the game (tags are stripped for the
terminal); `console.log` prints what it is given.

`--give=ROOM:energy=300000,G=5000` puts resources into our storage in that
room (the terminal when there is no storage), `--rcl=ROOM:7` sets a
controller level, `--hub=ROOM` sets `Memory.empire.hub`, `--focus=ROOM` sets
`Memory.empire.focus` (both on the second tick: the first one migrates
`Memory` and drops `Memory.empire`, which used to wipe `--hub`),
`--armory=ROOM:X,Y[:TICK]` sets `Memory.rooms[ROOM].armory` on the second tick
(and deletes it at TICK), `--boost` sets `Memory.war.boost`,
`--mem=TICK:path=JSON` sets any `Memory` field at that tick as the console
would (`--mem=2:war.gather=true '--mem=2:war.rally="W46N30"'`; `null`
deletes it; repeat the flag for several), `--cfg=path=JSON` a setting of the
script's `config.js` for the run (`--cfg=power.afterNuker=false`), and
`--dump=path` prints that part of `Memory` at the end
(`--dump=empire.banks`). `--bank=ROOM:X,Y:POWER[:TICK[:DECAY]]` puts a power
bank on that tile at TICK (1) with DECAY ticks to live (5000); the room is
then listed with `bank=POWERp hits=N decay=N lying=N` (`lying`: power in
the ruin or on the floor). `--fog` and `--power=N` are described above; a
`power:` line at the end shows `Game.gpl` and every power creep with its
level, powers, place, life and ops, and the summary counts `powerProcessed`,
`hitBack` (damage banks returned), `ops` and `powers` (uses per power id).
With `--market` a `market:` line shows the credits and our open orders, and
the summary counts `sold` and `bought` by resource, `dealEnergy`,
`marketFees` and orders created, extended, repriced and cancelled.
With a focus, read the `Focus ROOM: ...` console lines
(every 500 ticks) and the focus room's `prog=`; `sent.energy` and `sendFees`
in the summary are what the terminals moved. Owned rooms list what they hold besides energy
(`stock=`, `terminal=`, `labs=[mineral:amount/energy ...]`, `factory=`, `powerSpawn=POWERp/ENERGYe`, `observer`, `nuker=ENERGYe/GHODIUMG`,
`leftovers=[...]` for stores of other players, `mineral=` once an extractor
stands); `sites=N(type:progress/total,...)` lists the construction sites. Construction sites of other players in a snapshot are loaded
too: they take their tile, count against the RCL allowance and can be
removed in a room we own (`remove() extension site of ...` in the events). Their storages and terminals in a room we own can be emptied but take
no deposits (`transfer` returns `ERR_RCL_NOT_ENOUGH`), as in the live
game: nothing reached MadDokMike's storage in W46N27 in two weeks. Porters
going to and from a room need every room on their road loaded, e.g.
`W46N27,W47N27,W46N29` (the hub) and the rooms between.

War flags: `--war=TARGET:TICK` (muster from tick 1, target at TICK), `--go`
(march at once), `--hostile=ROOM` (one of your snapshots turned into an enemy
room with a guard), `--cheap`, `--unclaim[=N]`, `--status=N` (print `warStatus()` every N ticks), `--nomuster` (no soldiers, e.g. unclaimers only). Enemy controllers run
down, lose levels and go neutral; same-tick `attackController` hits stack like
in the engine. Hostile rooms report `structures=` (owned) and `leftovers=`
(ownerless) so the final sweep can be checked.

### Restarts of the script

The game starts the script anew every now and then (a deploy, another server),
and what it kept in variables is gone; only `Memory` is left. A run never does
that by itself, so a change that remembers something outside `Memory` passes
every run and forgets it live. `--reset=N` loads the modules again every N
ticks (`--cfg` settings are applied each time):

```bash
node tools/sim/run.js default W49N25 2000 --reset=300
```

Compare it with the same run without the flag: no `console errors`, and
points that lie close together. On 2027-01-01 the whole empire made 5.68M
points in 12,000 ticks with a restart every 700 ticks, 5.58M with one every
450 and 5.75M and 5.79M (two clocks) without; the script before it 5.22M with
one every 700 and 5.34M and 5.29M without. The pixels are part of that: the
script makes none in the first 2,000 ticks after a start.

### Keeper rooms

A keeper room in the data set (`fetch.js --neighbours` saves the ones next to
ours) is loaded with its keepers, and they act like the game's: a keeper
(5000 hits, 10 ATTACK, 10 RANGED_ATTACK, 17 TOUGH, 13 MOVE) walks from its
lair to the source or mineral nearest to it, a step every third tick, and
stays there; each tick it hits the weakest creep of ours beside it (300, hit
back by that creep's ATTACK parts) and shoots the weakest one within three
tiles (100); it never chases. When it is gone (killed, or its 1500 ticks
over) the lair makes a new one 300 ticks later and counts down in
`ticksToSpawn` meanwhile. The extractor of a keeper room belongs to nobody
and anyone may harvest with it. `lookForAt` knows `LOOK_SOURCES` and
`LOOK_MINERALS`. Kills show as `keepersKilled` in the stats and `keeper
killed in ROOM` among the events.

A run needs the home's remotes loaded as well when it starts from the live
`Memory` (`--memfile`): creeps sent to a room that is not in the run walk
into the edge and are recycled, which eats the home's energy before a
killer is ever spawned. `--gcl=1` keeps the home from claiming one of them.

```bash
node tools/sim/run.js default W47N24,W46N24 3000   # keeper mining of W46N24's Z and of its three sources from W47N24
node tools/sim/run.js default W46N27,W46N26,W45N27,W44N27 6000 --data=DIR --gcl=1 --hub=W46N29 --give=W46N27:H=60000 --cpu=76/240 --memfile=DIR/memory.json   # a mine as it stands live (fetch.js --neighbours --memory --out=DIR): `banked.keeperHauler` and `rotted.W46N26` in the stats (old script 179k and 43k, with the corpses fetched 227k and 7k)
node tools/sim/run.js default W47N24,W46N24,W47N23,W48N24 6000 --gcl=1 --hub=W46N29 --give=W47N24:Z=60000 --memfile=FILE   # the sources alone (the empire holds enough Z), with W47N24's remotes: about 180,000 energy, `mined=` in the room's lines
node tools/sim/run.js default W47N24,W46N24,W47N23,W48N24 6000 --gcl=1 --hub=W46N29 --give=W47N24:Z=60000 --memfile=FILE --invade=W46N24:2500       # one invader: the killer shoots it, nobody is lost
node tools/sim/run.js default W47N24,W46N24,W47N23,W48N24 6000 --gcl=1 --hub=W46N29 --give=W47N24:Z=60000 --memfile=FILE --invade=W46N24:2500:big   # two at once, the stronger with 6 ATTACK
node tools/sim/run.js default W47N24,W46N24 3000 --raid=W46N24:700:Invader:boosted:2,20   # a boosted group in the mine, too strong for two killers: waited out
node tools/sim/run.js default W46N27,W46N26,W45N27,W44N27 1150 --data=DIR --gcl=1 --hub=W46N29 --give=W46N27:H=60000 --cpu=76/240 --memfile=DIR/memory.json --raid=W46N26:300:Invader:2T.XGHO2,4M,3R.XKHO2,1M+2T.XGHO2,4M,3R.XKHO2,1M+4M,5H.XLHO2,1M+4M,5H,1M:16,48   # the raid of 2026-12-28: three killers go in together
```

What raids a keeper room gets is in `backend-local`, `lib/cronjobs.js`
(`createRaid`; a sector's nine middle rooms): 2 to 5 creeps with equal
chances, the first a shooter (`2T,4M,3R,1M`), the second a shooter with a
chance of a half (with five creeps the third too), the rest healers
(`4M,5H,1M`), each boosted (XGHO2, XKHO2, XLHO2) with a chance of a half. That
makes 70 different raids. A fight's outcome hangs on where and when it
starts, so one run of a raid says little: `config.keeper`'s rules for how many
killers go come from raids drawn by these odds and from single make-ups
fought from 10 to 14 different starts each.

### Enemy rooms

A snapshot of a room another player owns is loaded with that player's creeps
(other players' creeps anywhere else are still left out), and the room
defends itself. It is no opponent AI, only what a walled base does to
attackers:

- its towers fire at our creeps with the game's falloff (600 up to range 5,
  150 at range 20), 10 energy a shot, each at the creep nearest to it until
  that one is dead, and get 20 energy a tick while the room has a hauler
  (CARRY and no WORK or weapon) and energy in its storage;
- armed creeps come up behind their own walls and ramparts and shoot or hit
  whatever of ours gets in reach (10 per RANGED_ATTACK, 30 per ATTACK);
- what they deal empties our creeps' bodies from the front, and boosted
  TOUGH parts take only their share (GO 70%, GHO2 50%, XGHO2 30%) as in the
  game. Our creeps in a snapshot keep their boosts, so a hand-made set of
  boosted soldiers in front of a gate shows what the boosts are worth;
- up to two workers (WORK, CARRY and at least as many MOVE; those with
  "wall" or "repair" in the name first) mend the walls and ramparts we
  damage, back to the hits of the snapshot, and fetch energy from the storage;
- none of them steps on a tile our creeps can walk to. Nobody harvests,
  upgrades, spawns or rebuilds, and creeps that die are not replaced.

The `[end]` line of such a room shows what is left: `structures=`, `creeps=`
(theirs), `ours=`, `ramparts=` and the towers' energy. The summary counts what
our creeps hit by kind of target (`hit`), what the room did to them
(`enemyDamage`, `towerShots`) and what it mended (`enemyRepair`).

The mails the game would send for it are listed at the end of a run, equal
lines put together as the game does: `attack mails: 44 (193 hits): Your
creep soldier_... in room W49N17 is under attack! | ...`. As in the engine
(`intents/_damage.js`), every hit by another player's creep or tower on
something of ours makes one (in an enemy room and in a `--raid` by a player
on ours), a hit by an Invader or a Source Keeper never does, and a creep
or building that has called `notifyWhenAttacked(false)` sends none (a creep
cannot call it while spawning; `notifyIntents` in the summary counts the
switches). `--cfg=quietRoles='["soldier"]'` on the gate snapshot above:
no mail left; `--mem=1:creeps={...}` with every creep's role set to `scout`:
44 mails with the script of 2026-12-24, none with the current one.

To see what soldiers do at a real gate, snapshot the room while they stand in
front of it and run the script from before a change and the current one:

```
D=tools/sim/data/gate-W49N17      # rooms/W49N17.json, terrain/W49N17.json, time.json
node tools/sim/run.js scratch/old-ai/default W49N17 400 --data=$D --war=W49N17:1 --go --nomuster --quiet
node tools/sim/run.js default W49N17 400 --data=$D --war=W49N17:1 --go --nomuster --quiet
```

On the snapshot of 2026-11-15 (44 soldiers before a two-tile gate with ramparts
of 12k and 24k hits, two defenders in the chamber behind it, two towers kept
full) the script of that day puts 56k damage on walls, none on a rampart, and
loses everyone in 80 ticks; the current one breaks the gate rampart in 15
ticks and kills the defenders, and still loses everyone to the towers.

`fetch.js` only saves your own rooms. For any other room (an enemy target,
neutral and highway rooms on the way) save two responses of the public API by
hand; both work without a token for every room:

```
https://screeps.com/api/game/room-objects?room=ROOM&shard=shard1             -> rooms/ROOM.json
https://screeps.com/api/game/room-terrain?room=ROOM&shard=shard1&encoded=1   -> terrain/ROOM.json
```

Creeps cannot leave the loaded rooms: load every room on the way (rally room,
transit rooms), or they stall at an exit. W46N29's only exit is on its north
edge (to the highway W46N30), so soldiers of W46N28 walking to its labs need
`W46N29,W46N28,W45N28,W45N29,W45N30,W46N30`.

To test boosting at the armory without the 17,500 ticks of moving labs, copy
`data/` to a scratch directory, replace the hub's labs in
`rooms/W46N29.json` with ten at the armory's tiles (23,8-26,11: reagent
labs 24,9 and 25,10, open 23,8 26,8 25,9 24,10 23,11 26,11) and run with
`--data`, `--armory=W46N29:25,10 --boost`, a `--war` target far off and the
boosts given. `--trace=1` lines show each soldier's place; counting the
soldiers that leave the armory with every part boosted is the measure. On
2026-12-04 (cc02d38) that went from 2 of 20 to 20 of 20, and with the
soldiers of W46N28 coming as well from 0 of 28 to 25 of 28.

`--data=DIR` runs against another snapshot set laid out like `data/`:
`rooms/`, `terrain/` and a `time.json` holding
`{"time": <tick>, "user": "<your user id>", "username": "<your name>"}`, e.g. a
block of neutral and highway rooms around a route. Rooms without a controller,
or with an unowned one, are listed as `transit` with the creeps standing in
them; `transit` and `HOSTILE` lines also show the controller's `sign=`. `--trace=N` prints every creep's room and position.

To reproduce a movement problem seen in the live game, snapshot the rooms
around it while the creeps are still there, then run the script from before
the fix and the current one on the same set (anything under `data/` stays out
of git):

```
D=tools/sim/data/trap
ROOMS=$(ls $D/rooms | sed 's/.json//' | paste -sd,)
mkdir -p scratch/old-ai && git archive COMMIT_BEFORE_THE_FIX default | tar -x -C scratch/old-ai
node tools/sim/run.js scratch/old-ai/default $ROOMS 600 --data=$D --war=W50N21:1 --go --quiet
node tools/sim/run.js default $ROOMS 600 --data=$D --war=W50N21:1 --go --quiet
```

The summary line reports exceptions, average/max milliseconds per tick,
Memory size and counters (harvested, upgraded, built, blocked moves, path
searches; `mapLines` and `mapPaths`: lines and polylines drawn on
`Game.map.visual`, `roomPaths`: polylines drawn by `RoomVisual`s, none of
which draw anything here, e.g. the traces of fighting creeps and their
planned way. A planned way in the creep's own room comes
from the game's `creep.memory._move`, which the simulator does not keep, so
only the way across rooms is counted).
