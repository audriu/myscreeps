# default

Self-contained Screeps colony AI. Discovers everything from live game state
(no room names in code, apart from the optional `avoidRooms` list in
`config.js`), takes over an existing colony, repairs broken bases and grows
every owned room.

Upload the files in this folder as the `default` branch (Screeps client local
folder sync, or copy them into
`%LOCALAPPDATA%\Screeps\scripts\screeps.com\default\` on Windows). Remove old
modules from the branch first; `main.js` only requires the modules listed below.

## What it does

- **Economy per room**: static miners parked on source containers, haulers
  sized by haul distance (a hauler smaller than that counts for the share it
  carries, so proper ones are spawned beside small ones left from poorer days), upgraders fed from a
  controller container or link (they stand where they reach both when the
  room has both; the link beside the storage is filled before the container),
  workers for building and repairs. In the hub, and in a room without a
  storage of its own, upgrading drops to 6 WORK while sites worth more than
  20000 energy wait (labs, factory, the first storage or terminal), so the
  income goes into them; a storage above 50000 pays for one more worker. Bodies scale with the room's energy
  capacity; the spawn waits for energy instead of producing stubs, except in
  emergencies: nobody left who can carry, no hauler, or no miner at all (the
  first miner is then built from whatever is on hand, 250 energy at least,
  even while a hauler is still alive; a full-size one follows).
- **Creeps finish what they started**: a creep that has taken a real load
  (a quarter of its capacity or more) at one place only tops it up from what
  lies within 3 tiles of that place, then goes to unload; it does not walk
  on to a second source with the load on board (a remote hauler takes one
  source's container per trip, and waits beside it until it is 90% full,
  150 ticks at most: its way home is long). A worker picks its job once per load
  (build, repair, fortify, fill the spawn, upgrade) and spends the whole load
  on it; it only picks again when the job is done before the load is (the
  site got built, nothing is left to mend). Two things still pull a worker
  off its job: a rampart of the perimeter that hostiles are breaking (see
  Defense), and a tower that must be rearmed while there is no hauler or the
  room is in danger.
- **Towers are rearmed first**: a tower under 70% energy outranks spawns,
  extensions, the controller container, links, storage and terminal. Haulers
  carrying energy drop what they are doing (topping up, stashing loot, a trip
  elsewhere) and go to the tower, drawing on the terminal when storage is dry.
  Workers do it before anything else, the downgrade emergency included, when
  there is no hauler or the room is in danger; only a rampart of the perimeter
  that hostiles are breaking comes before that (their load mends five times
  what it would through a tower at range). Upgraders and workers leave in
  storage what the towers still need.
- **Spawn before peacetime repairs**: while the spawn lacks the energy for a
  miner, a hauler or an emergency creep, towers stop repairing roads,
  containers and ramparts (they still shoot, heal and hold ramparts under
  fire) and haulers also empty the links. A tower that repairs from 600 energy
  never reaches the 70% at which it stops outranking the spawn, so a room down
  to a stub miner used to feed its whole income to the ramparts and spawn
  nothing.
- **Base repair**: frees spawns that were boxed in by structures (destroys the
  cheapest chain of extensions/walls), opens walled pockets, removes
  unreachable extensions, prunes RCL-inactive structures that sit off the
  checkerboard grid, reconnects sources to the controller area.
- **Planner**: checkerboard layout around the first spawn, nothing non-walkable
  next to a spawn, containers at sources and controller, towers (before the
  extensions; further out when the base is cramped), storage (within five
  tiles of the first spawn; when the base has grown tight around that,
  beside the terminal or up to twelve tiles out),
  links, terminal, extractor, the hub's labs (at its [armory](#armory) when one is set) and factory, extra spawns, roads (RCL3+), ramparts on key structures
  (spawns, towers, storage, terminal) from RCL4, then a perimeter of ramparts
  (`planner.wallFromRcl`): the minimum cut between every exit and the base
  (our structures plus `planner.wallMargin` = 3 tiles where the terrain
  allows, sources and controller plus 1), found with max-flow in
  `mincut.js`. The fewest tiles that seal the base; our creeps walk through
  ramparts, hostiles have to break one. The tiles are kept in
  `Memory.rooms[r].plan.wall` and recomputed (one room per tick, ~15 CPU)
  after an RCL change or once the base has more structures than at the last
  cut, never because some were destroyed. With `defense.wallOnly` (on) a
  room that has a perimeter keeps up that city wall only: no ramparts over
  its own buildings are placed or mended any more, and the old ones decay
  (300 hits per 100 ticks). Ramparts over stores other players left are
  kept, so nobody else can empty them. A room without a perimeter (below
  `wallFromRcl`, or no cut found) still covers spawns, towers, storage and
  terminal from RCL4 and, from RCL5 with nothing left to build and spare
  energy, labs, factory, power spawn, nuker, observer, links and extensions
  (`planner.coverTypes`). In the simulator the whole empire spent 21% less
  energy on repairs over 3000 ticks and upgraded 2% more.
- **Defense**: towers focus the most dangerous hostile they can actually
  wear down (tower falloff, boosted TOUGH and nearby HEAL are counted).
  Hostiles they cannot wear down are sat out behind the wall: the towers hold
  fire and the rampart of the perimeter that is being hit is kept standing
  until the hostiles die of age (a creep lives 1,500 ticks).
  - **Workers mend it.** Once it would stand fewer than
    `defense.wallHoldTicks` (50) ticks of what it took in the last one, every
    worker puts its load into it, before anything else, until it would stand
    twice as long. They stand behind the wall, within repair range and out of
    the hostiles' reach (three tiles from ranged attackers), and take energy
    from any store of the room, the upgraders' container and the links
    included. Workers already there do this while the towers are winning
    too, for a thin rampart. A room whose towers cannot win builds more of
    them at once (priority 900, as big as the energy at hand allows, 400 at
    least) while its workers carry fewer WORK parts than three times what
    out-repairs the hits, `population.maxWorkers` at most: 14 parts against
    the 460 a tick of a boosted invader.
  - **Towers back them up.** They repair that rampart only once it would
    stand fewer than `defense.towerHoldTicks` (20) ticks: the nearest
    towers, as few as out-repair the hits. At range 20 a tower mends 20
    hits per energy, a worker 100. Of the other towers one a tick heals the
    creep of ours that has lost most, or saves a rampart about to decay
    away; all other repairs wait for the hostiles to go, so the towers do
    not sit below 70% taking every delivery.
  - **Defenders** are built when the towers are empty or missing, and only
    ones that out-damage the healing of some hostile; any other only feeds
    them its energy.

  With no hostiles around the towers heal creeps, repair roads, containers
  and ramparts (fortify only when storage is healthy). A tower mends 800
  hits for 10 energy up to 5 tiles off and 200 at 20, so each repair goes
  to one tower, the nearest free one, and only within
  `defense.towerRepairRange` (10); whatever is further off is left to the
  workers, the miners (their source's container) and the upgraders (the
  controller's container, which they mend from their own load when it is
  below `defense.repairBelow`). Containers are theirs alone until one is
  down to 15% of its hits (`defense.towerContainers: true` lets the towers
  mend them as before): an energy is worth 100 hits to the creep that stands
  beside it and 20 to 80 to a tower. Only what is about to be lost is mended at
  any range: a rampart under 5,000 hits, anything else under
  `defense.towerRepairAny` (a quarter) of its hits. On 2026-12-23 the
  towers of the 22 rooms put 33 energy a tick into repairs, a third of it
  into containers and more than half of it from beyond 10 tiles.
- **Safe mode on a breach only**: a charge, 20,000 ticks in which no other
  room of ours can start safe mode and a 50,000-tick cooldown are spent when
  hostiles are through the wall or about to be, read from the room's event
  log of the previous tick:
  - a hostile hit one of our buildings behind the perimeter, or the rampart
    over one (a hit that destroyed it outright counts: while hostiles are
    in the room our structures are remembered for a tick);
  - a rampart of the perimeter was broken;
  - a rampart of the perimeter is breaking: it lost hits in that tick,
    repairs counted, and has no more left than the hostiles took off it in
    `defense.safeModeWallTicks` (3) such ticks.

  Nothing else starts it: not hostiles that walk in, not a hit on one of our
  creeps, not one on a building outside the wall (a link at a far source),
  not one on a rampart of the wall that holds or on a stray rampart that
  covers nothing, not a nuke (safe mode does not stop one). NPC invaders do
  not count at all while the towers out-damage every hostile in the room. A
  room without a perimeter counts every building and every rampart of ours.
  A failed activation (another room already in safe mode: -4) is logged with
  the reason. Before 2026-12-17 any hit of a player on one of our creeps
  started it, and any hit at all while the towers were out-healed: of the
  four activations that still had a room replay, two were a worker hit on an
  exit tile by a pair of creeps the towers then killed (nine ticks later,
  the last time), one an invader the towers out-repaired, one a boosted
  invader on a rampart with 17k left. In the simulator none of them starts
  safe mode now; the boosted invader hits the wall 460 a tick for its whole
  1,500 ticks and the workers mend it with some 8,000 energy, the towers
  adding 3,500 to 6,500. With the whole empire loaded as it stood that day
  (one room in safe mode, so no other room could start it) the old script
  lost that room's wall after 200 ticks, and extensions, a tower, the spawn
  and the storage after it; the new one loses nothing.
- **Ramparts with spare energy** (rooms below level 6; from there on see *One
  small worker holds the wall*): new ramparts are repaired to 3k before more
  are built (they start at 1 hit and decay), and every rampart is kept at
  20k at least. During a long build (sites worth more than 20000 energy) a
  third of the workers' loads (those picked up in 100 ticks out of every
  300) go to ramparts that are down to half of that, so a day of lab
  building does not wear the line down to the 5k the towers hold. When there is nothing to build or repair and the room holds
  spare energy (20k in storage, or 1.5k in the source containers of a room
  without storage; `defense.workerFortify`), the worker thickens ramparts
  toward `planner.rampartTarget` (RCL5 50k, RCL6 100k, RCL7 300k, RCL8 1M)
  instead of upgrading: the ramparts the room keeps up (the perimeter, see
  `defense.wallOnly`; without one, those over spawns, towers, storage and
  terminal first), weakest first. A worker raises
  the rampart it picked by `defense.fortifyStep` (10k) and then picks the
  weakest again, so the whole line rises evenly. The room spawns one extra worker
  for it. It stops when the reserve drops below half the threshold.
- **The wall rises a little at a time** (`defense.wallShare`, 0.1; below
  level 6 as well): every
  room upgrades what it gets, so the spare energy above almost never
  happens (on 2026-12-20 17 of 21 rooms had ramparts of 5k to 20k against a
  goal of 300k). While the weakest rampart a room below RCL 8 keeps is under
  `defense.wallShareTo` (100k; the room's `rampartTarget` if that is lower)
  and the room has no spare energy, its upgraders carry a tenth fewer WORK
  parts, and its worker (every room keeps one) fortifies as above when it
  has nothing to build, mend or fill, instead of upgrading. It takes its
  energy where workers do, and also from the upgraders' container,
  whatever lies there above 1000: the part the trimmed upgraders leave
  (most storages stand empty, so it never reached the worker otherwise). Above 100k the
  wall grows only with spare energy, as before. Not in the rooms of an
  upgrade focus. `wallShare: 0` turns it off.
- **One small worker holds the wall** from level 6 on (`population.leanWorker`,
  600 energy; `leanFrom`, 6). A room with a storage, nothing to build, no
  hostiles and no downgrade to fear keeps one worker of 600 energy instead of
  one or two of 1,000 to 1,500. It keeps every rampart of the perimeter at
  `defense.wallKeep` (200,000) hits, the weakest first, and stands by when
  that is done: what it upgraded with had no boost. A wall that is thicker
  already stays as it is: the goal is then what half of its ramparts hold
  (`Memory.rooms.ROOM.wallHeld`), and the level's `planner.rampartTarget` at
  most. Holding a wall costs the same at any height, 3 hits a tick for a
  rampart; raising it is what is dear, and from this level on no energy goes
  into raising it beyond that goal. On 2027-01-01 seventeen of the 23 rooms
  stood below 200,000, seven of them below 50,000, and rise to it; W48N25 and
  W46N29 are held at a million, W47N24 at 900,000 and W46N28 at 690,000. Hostiles in the room bring a full-size worker
  beside the small one at once. `leanWorker: 0` brings the two rules above
  back at every level.
- **A stock is burnt** (`population.stockWork`, `stockTerminal`): a room of
  level 5 to 7 with more than 60,000 in its storage gets one WORK part of
  upgraders more for every 4,000 above that, 40 at most, on top of the 24 it
  could have before. What its terminal holds above 45,000 counts as stock too
  (268,000 of bought energy lay in one while 24 WORK upgraded), and the room's
  haulers are counted for carrying it to the controller.
- **Rooms at RCL 8**: their controller takes 15 energy a tick at most, and
  each of those counts toward GCL as in any other room, so their upgraders
  carry 15 WORK whatever the storage holds (they had 3 while the storage
  held under 100k: W51N26 went from 23 points a tick at RCL 7 to 3). Not
  the hub, whose labs, terminal fees, nuker and power spawn live on its
  storage (3 WORK under 100k, 8 under 300k, 15 above, as before), and not a
  room saving for its nuker.
- **Energy a room cannot use goes where it can** (`logistics.shareEnergy`):
  a room at RCL 8 with more than `terminal.shareAbove` (40k) in its
  storage, or a room below 8 with more than `shareRich` (150k; its
  upgraders are at their 24 WORK from there on), gives the rest away. Its
  haulers put it into the terminal (`shareLoad`, 20k at a time), and every
  20 ticks the terminal sends it to a room below RCL 8 within `shareRange`
  (5) rooms that has a terminal and less than `shareTo` (50k) in its
  storage: the one that holds and got least, nearer ones first among
  equals, and a lab room before others (it counts `shareLab`, 20k, less:
  its upgraders are boosted, so the same energy makes 1.8 times the
  progress there). That room's upgraders take one more WORK part for each
  energy a tick it got over the last `shareWindow` (3000) ticks, its
  haulers take it out of the terminal down to the fee (3000), and the
  console says `Shared (surplus energy): W51N26>W49N26 48000, ...` every
  500 ticks. A room with more than `shareFarAbove` (60k) in its storage sends
  as far as `shareFar` (12) rooms: a fifth of it for the way is less than all
  of it lying there. Nothing is shared while the market sells
  [energy for minerals](#minerals-for-the-upgrade-boost). Never the hub, never while an upgrade focus is on (the focus
  gets everything then). `terminal.share: false` turns it off. The old
  balancing (storage above `donorStorage`, 400k, to rooms under 150k)
  still runs every 100 ticks. Minerals and compounds are not spread: they
  only count where a lab turns them into a boost, so terminals send them to
  the hub, which supplies the lab rooms and sells the rest
  ([Minerals](#minerals), [Market](#market)).
- **Empire**: couriers carry energy from rich storages into weak neighbours;
  terminals balance energy between RCL6+ rooms (a room whose terminal has
  no space for two shipments gets none: a terminal takes only what fits); one room can be pushed to
  RCL 8 with everybody's spare energy (`Memory.empire.focus`, see
  [Upgrade focus](#upgrade-focus)); owned rooms without a spawn get
  helper workers (three from an RCL4+ room within 3 rooms, otherwise one from
  any room with a working spawn); a free GCL slot goes to the best room of one ranking
  (`Memory.empire.rank`): lost rooms that still hold our buildings and 2-source rooms near
  ours (our own remotes included), scored alike on sources, what our buildings there are
  worth, road, neighbours, enemies, free remotes, mineral and ground; new rooms are gated
  (all rooms RCL3+, an RCL5+ funder with a working spawn, CPU bucket high);
  `Memory.empire.claimNext` names the room the next free slot goes to. When GCL is full a lost room
  cannot be reclaimed: the console warns every 1000 ticks, and
  `Memory.empire.release = 'W1N1'` gives a room up (unclaimed, never retaken)
  so the slot goes to the lost room. Every new GCL level is logged and
  emailed with the number of free slots. See [Colonizing](#colonizing).
- **Remote mining** (`remote.js`): sources in the unowned rooms next to
  ours are mined by the neighbouring home room: a miner per source, haulers
  sized by the walk, a reserver that doubles the sources' output, guards
  against invaders and invader cores. Rooms two and three out (behind a
  highway, a room of ours or a remote) are mined too, up to nine for each
  home, in the order of what they bring for the spawn time they take. One new
  room per empire pass, only while CPU and the home's spawn time allow. See
  [Remote mining](#remote-mining).
- **Roads to the mines** (`lines.js`): the haulers of remote rooms and keeper
  mines build a road to each source with what they fetch, mend it as they walk
  on it, and then carry twice as much per MOVE. See
  [Roads to the mines](#roads-to-the-mines).
- **Minerals, labs, factory** (`industry.js`): one room is the hub. Rooms
  mine their mineral while the empire is short of it, terminals send
  everything that is not energy to the hub, its labs run reactions (the
  upgrade boost by default) and boost upgraders and, on request, soldiers;
  an armory (`Memory.rooms[hub].armory`) puts all its labs at a spot of your
  choosing and has them make war boosts; at RCL7 its factory turns batteries
  into energy. The rooms that upgrade most are **lab rooms**: up to ten labs of
  their own, the upgrade boost made from what the terminals bring, every
  upgrader boosted (+80% progress for the same energy); every other room of
  level 6 or more has one lab that puts the boost on. Stores another player
  left in a room of ours are emptied through that network and removed once
  empty. See [Minerals, labs and the factory](#minerals-labs-and-the-factory).
- **Nukers** (`industry.js`): the hub builds a nuker and keeps it loaded
  with 300k energy and 5000 G, ready to launch (`config.nuker.rooms: 'all'`:
  every RCL8 room); the hub makes and sends the ghodium, and the other
  rooms' terminals send the energy they hold in reserve. Launching is a
  console command. See [Nukers](#nukers).
- **Power** (`power.js`): RCL8 rooms build an observer and watch the
  highways for power banks; teams of an attacker and a healer break a bank
  and haulers bring the power home, where it is sold (since 2027-01-01; it
  used to be burnt into Global Power Level: 50 energy for a unit that sells
  for 2,500 Cr); every level reached goes into an operator
  (power creep) that works in the hub. See [Power](#power).
- **Market** (`market.js`): base minerals and first-tier compounds the
  empire holds beyond 60,000 of each are sold, to the best buy order within
  about 8 rooms or through sell orders of its own, never below 85% of what
  the resource traded at over the last week. Minerals that sell well are
  mined for sale. The base minerals the upgrade boost is made of are bought
  while the empire is short of them, paid with energy when the credits run
  low; anything else is bought only when you list it with a price cap.
  See [Market](#market).
- **A cycling room and colonies on another shard** (`praise.js`, `cycle.js`,
  `colony.js`): both are there and both are off; each starts with an order of
  yours in `Memory` and with nothing else. See
  [The cycling room](#the-cycling-room) and
  [Colonies on another shard](#colonies-on-another-shard).
- **Traffic**: parked miners are routed around, jammed creeps push idle
  neighbours aside, spawns push creeps off their exits, unreachable targets are
  dropped (for 300 ticks, for every creep of the room). Our own storage and
  terminal are the exception: no path there means creeps stand on every tile
  around them, so the creep waits its turn. One hauler finding the hub's
  terminal crowded used to close it to all of them, the storage was emptied
  instead and the terminal filled up. A creep that cannot step off an exit tile (the engine throws it
  back and forth between the two rooms) counts as jammed and paths around
  the creeps in its way; marching healers do not wait next to a fighter that
  stands on an exit tile, and healers standing around a blocked fighter are
  pushed aside like any idle creep.
- **Long trips**: a creep bound for another room walks a room route
  (`Game.map.findRoute`; highways and our rooms preferred, keeper rooms
  costly, avoided rooms left out) one exit tile at a time. The exit tile
  comes from a path search limited to the next three rooms of that route.
  The game's own `moveTo` searches 16 rooms at most and, when it gives up,
  walks the creep to the tile nearest the target, which on a long trip is
  the corner of a dead-end room. A room edge the route crosses but no path
  does is logged (`Route: no way from A into B`) and routed around for 300
  ticks. With no route at all the old direct `moveTo` is used. The
  "walled in, recycling it" suicide only applies in our own rooms now.
  Swamp costs a creep what it slows it (`swampByBody`): a claimer with five
  MOVEs, a scout and an empty hauler walk straight over it. On a way inside a
  room creeps keep off its edge tiles (`closedEdges`), where the game puts
  them into the next room: beside swamp the shortest way ran over them, and
  creeps were thrown back and forth until they died. No route leads through a
  room with a stronghold (an invader core with towers, from
  `Memory.empire.intel`).
- **War** (`war.js`, roles `soldier` and `unclaimer`): console-driven
  offence: squads from every eligible room, a rally point, closest-first
  destruction ending in a sweep of everything destroyable, an optional
  low-energy muster and CLAIM teams that run the enemy controller down to
  neutral. See [War](#war) below.
- **Bodies**: damage empties a body from its first part on, so every body
  is laid out the same way: TOUGH in front (a boosted TOUGH only cuts damage
  where it stands first), then WORK, CARRY, ATTACK, RANGED_ATTACK, CLAIM and
  HEAL with the MOVE parts spread evenly between them, the last part a MOVE
  (a soldier of 8 TOUGH, 17 ATTACK and 25 MOVE: `8×TOUGH, A M A M M A M ...
  A M M`). A creep under fire loses its weapons and its legs together and
  keeps walking and fighting at a falling rate. `config.mixBody = false`
  lays the parts out in blocks instead (TOUGH first, MOVE last). Bodies used
  to be shuffled at random (`config.shuffleBody`, gone), which left boosted
  TOUGH parts anywhere in the body.
- **Avoided rooms**: `config.avoidRooms` lists rooms creeps must not enter,
  path through, scout, claim or reclaim (empty by default; soldiers heading
  for `Memory.war.target` ignore it). `Memory.avoidRooms = [...]` overrides
  the list from the console; `[]` disables it.
  `Memory.transitRooms = ['W1N1']` names avoided rooms that creeps may still
  walk through on the way to somewhere else.
- **"Under attack" mails**: the game mails `Your creep NAME in room ROOM is
  under attack!` for every creep of ours that another player's creep or
  tower hits (never for NPC invaders or source keepers), and each creep
  makes a line of its own. A scout walks into other players' rooms, and
  there is nothing to do about one that is shot, so scouts switch the mail
  off on their first tick out of the spawn (`notifyWhenAttacked(false)`,
  once in a creep's life; `quiet` in its memory). `config.quietRoles`
  (`['scout']`) lists the roles that do so: add `'soldier'` or any other
  role name there, or set `[]` to get every mail again. A creep already
  alive switches on its next tick; one that has switched the mail off keeps
  it off for the rest of its life. Hits on our buildings and on every other creep are mailed as
  before, and so is what the script itself reports (`Game.notify`: safe
  mode, claims, war).

## War

Everything is driven from the console through `Memory.war`; nothing happens
while it is unset. Soldiers and unclaimers are the only creeps allowed into
an avoided room, and only into the target.

### Quick start

```js
// Attack now: build soldiers everywhere, march straight in, CLAIM teams of five on the controller
Memory.war = { muster: true, cheap: true, unclaim: 5, target: 'E11N36', go: Game.time }
```

### Full example: boosted wave from a rally point

Every field you can set, in one war: all rooms build soldiers, the hub's take
their boosts at its labs on the way out, they gather on the highway outside
the hub (W46N29's only exit is north into W46N30) and march together; CLAIM
teams follow. Paste the one line into the console (it **replaces** `Memory.war`):

```js
Memory.war = { muster: true, cheap: true, boost: true, gather: true, rally: 'W46N30', rallyAt: { x: 25, y: 25 }, wave: 12, unclaim: 3, target: 'W42N29' }
```

The same, field by field:

```js
Memory.war = {
    muster: true,               // every room at RCL4+ builds and replaces soldiers (config.war.maxPerRoom each)
    cheap: true,                // optional: no 20k storage gate, haulers spend the terminal reserve
    boost: true,                // soldiers take boosts at the labs of the room they were spawned in (only the hub's hold war boosts)
    gather: true,               // gather at the rally point first
    rally: 'W46N30',            // optional: rally room, any room (default: our room nearest the target)
    rallyAt: { x: 25, y: 25 },  // optional: the tile in it (default: anchor of our room, else open tile nearest the centre)
    wave: 12,                   // optional: soldiers the wave needs (gatherShare 80% of it; default: all alive when target set)
    unclaim: 3,                 // optional: CLAIM creeps per controller strike (true = 1, up to the free tiles at the controller)
    target: 'W42N29',           // the room to attack (setting fields one by one: set this last, it starts the war)
    // everything: true,        // optional: no sparing walls or covered structures from the start
    // go: true,                // set later to march at once without waiting
}
```

What follows, and what the console says:

1. `WAR: target W42N29 set with N soldier(s) alive`, `WAR: rally room ...`
   (only when the script picks it). The hub's soldiers take their boosts
   (⚗️) before they leave; the other rooms' go unboosted. All walk to
   W46N30; every 50 ticks `WAR: gathering at W46N30 7/10 (150 ticks)`.
2. Once 80% of `wave` stands there (or after `maxGather` 600 ticks with at
   least one): `WAR: 10 soldier(s) gathered, marching on W42N29`. Soldiers
   spawned from now on boost the same way and follow.
3. `warStatus()` at any time; the phase line reads `gathering at W46N30 ...`,
   then `attacking W42N29`.
4. If W42N29 goes into safe mode: `WAR: W42N29 is in safe mode for N ticks;
   squad holds at W46N30 until you delete Memory.war.hold or change the
   target`. The squad pulls back and stays there (⏳), also once safe mode is
   over (`WAR: safe mode in W42N29 is over; squad still holds`). Nothing
   resumes by itself: `delete Memory.war.hold` attacks W42N29 again, a new
   `Memory.war.target` attacks somewhere else.

Change one thing on the way, not the whole object:

```js
Memory.war.go = true            // march now, whoever is there
delete Memory.war.hold          // attack again after the target's safe mode
Memory.war.rally = 'W46N31'     // another rally room (delete Memory.war.rallyAt if the tile does not fit it)
Memory.war.muster = false       // no more soldiers; the living keep fighting
Memory.war = { muster: false }  // end: soldiers walk home and recycle, labs back to reactions
```

No boosts after all: `delete Memory.war.boost`. Soldiers still at their
labs go on unboosted and the labs go back to their reactions; a gathering
squad still waits for its wave (80% of `wave`, or `maxGather` 600 ticks after
the target was set). `Memory.war.go = true` marches at once. Why the squad
stands at the rally point: it is waiting for the wave. Every 50 ticks the
console says `WAR: gathering at W46N30 13/32 (200 ticks)`: 13 are there, 32
are needed; `Memory.war.wave = 12` (anything whose 80% is already standing
there) marches them.

The labs need nothing beforehand: the hub keeps ATTACK, HEAL, TOUGH and
RANGED_ATTACK boosts loaded at all times, and `boost: true` adds MOVE and
second loads within a few hundred ticks. Check the stock first (see
[Boosted soldiers](#boosted-soldiers-memorywarboost)).

**Traces**: every soldier, defender, guard and escort (`config.trace.roles`)
shows where it is going, every tick: its path in red (`pathStyleWar`) while
it walks, a thin red line to its goal (the tile it walks to, the creep or
wall it hits) with a ring on the goal when that is in the same room, a
`→ ROOM` label over it when the goal is in another room, and on the world
map a line from every fighter to its goal, so a squad crossing the map shows
where it is headed. Beside that line the world map shows the way it plans
to go, dashed (`trace.mapPath`): its path in its own room, the tiles planned
through the next rooms (three ahead) and then the rooms of its route, every
third tile (`mapPathStep`). The room view shows the same planned way tile
by tile in every room it crosses (`trace.roomPath`, in `pathStyleWar`), the
rooms ahead included; in the creep's own room it is drawn on the ticks it
does not walk (waiting at the rally point, stepping around a wall), since
its moving path is drawn there already. A creep standing at the rally point keeps its last goal
for `trace.keep` (50) ticks. `config.trace.map = false` leaves the world map
out, `config.trace.mapPath = false` only the planned way on it,
`config.trace.roomPath = false` the planned way in the room view; `config.visuals = false` draws nothing.

`warStatus()` (or `warState()`) in the console prints the war at a glance: the switches, the
phase (mustering, gathering, attacking, holding after safe mode, cleared), the target (owner,
towers' energy, targets left), soldiers by kind (count, body size, time to
live) and where they are, and per room what it wants and has of each kind,
why it sits the war out, what its spawns are making and the body the next
soldier would get from the energy on hand. The last soldiers created (room,
kind, body, energy) are kept until the next code reload. Bodies read like
`50p 8T 17A 25M`: parts, then TOUGH, ATTACK, RANGED_ATTACK (R), HEAL (H),
MOVE.

### Stopping (read this before typing)

`Memory.war = { ... }` **replaces** the whole war state. Change one switch
with `Memory.war.x = ...` instead.

| You want | Command |
|---|---|
| No new soldiers, the living ones keep fighting | `Memory.war.muster = false` |
| Call everyone home, keep building soldiers | `delete Memory.war.target` |
| Stop the controller attack only | `delete Memory.war.unclaim` |
| No more boosting, the war goes on (a gathering squad still waits for its wave) | `delete Memory.war.boost` |
| March now, without waiting for the wave | `Memory.war.go = true` |
| Attack again after the target's safe mode (the squad holds until then) | `delete Memory.war.hold` |
| End the war: soldiers and unclaimers walk home and recycle | `Memory.war = { muster: false }` |

A soldier with no target and muster off recycles itself; an unclaimer whose
target changed or whose `unclaim` switch is off does the same.

### How a war runs

1. **Muster** (`Memory.war.muster = true`): every room at RCL `minRcl` (4)+
   with an active spawn, not in bootstrap and (unless `cheap`) with at least
   `minStorage` (20k) in storage keeps `maxPerRoom` (10) soldiers and
   replaces losses: 20% healers, and of the fighters 30% ranged, the rest
   melee. Melee and ranged soldiers are ATTACK/MOVE or RANGED_ATTACK/MOVE
   pairs with `tough` (30%) of the pairs TOUGH/MOVE, which take hits first;
   healers are HEAL/MOVE pairs. For every kind spare energy buys more
   TOUGH/MOVE pairs, so every part has its MOVE. Soldiers never wait for
   energy: each is built from all the energy the room holds at that moment
   (up to 50 parts), the smallest body (one pair) when energy is low.
   Soldiers spawn at
   priority 480: after miners, haulers and upgraders, before workers.
   Without a target they wait at home and fight anything that enters it.
2. **March** (`Memory.war.target = 'E11N36'`): every soldier sets off for
   the target at once, and each one spawned later goes straight there, so
   nobody ages waiting. Healers stick to fighters. Armed enemy creeps
   (ATTACK or RANGED_ATTACK) that come within `engageRange` (5) tiles on the
   way are fought (⚔️) before the march goes on; unarmed creeps are let go.
   The same holds on the way to a rally point and back home.
3. **Rally** (only with `gather: true` in config or `Memory.war.gather = true`):
   the squad first gathers in the owned room nearest the target, walking
   around the target, and marches once `gatherShare` (80%) of the wave stands
   at the rally point, or `maxGather` (600) ticks have passed with at least
   one there, or `Memory.war.go` is set. The wave is the number of soldiers
   alive when the target was set (`Memory.war.wave` overrides).
   `Memory.war.rally = 'W46N30'` picks the rally room yourself: any room,
   ours or not, a highway too. The rally point is the base's anchor in a room
   of ours and the open tile nearest the centre elsewhere;
   `Memory.war.rallyAt = { x: 20, y: 20 }` names the tile. A rally room you
   set stays when the target is deleted (for the next one); `delete
   Memory.war.rally` lets the script pick again. With `boost` on, the wave
   goes to the labs from here before it marches, see
   [Boosted soldiers](#boosted-soldiers-memorywarboost).
4. **Destroy**, closest first (`closestFirst`):
   1. hostile creeps and hostile structures that are **not** under a
      rampart (hits on a covered target only dent the rampart). "Closest"
      is counted along the way there, see *The way in* below;
   2. **final sweep** (`finalSweep`): once none is left, everything with hit
      points that is not ours: ramparts, walls, containers, whatever
      the ramparts covered, ownerless leftovers. Never roads (pointless,
      they stay), the controller, portals, keeper lairs or power banks
      (they hit back), never the room's terminal node (every room has
      one, 2,000,000 hits, owned by nobody: until 2026-12-20 the squad
      stayed after everything else was gone to grind it down, since the
      room did not count as cleared while it stood), never anything in
      our own rooms.
   3. **loot is kept** (`spareEnergy`): at every stage, a harmless
      structure that still holds energy or any other resource (storage,
      terminal, container, link, lab, factory) is left standing so it is
      all there when we settle the room; once it is empty it goes. Towers,
      spawns, extensions, nukers and power spawns are always destroyed, full
      or not: they shoot, build the next creeps or are part of what a beaten
      player would rebuild around. Ranged soldiers aim
      instead of using mass attack within 3 tiles of a spared structure.
5. **Cleared**: when nothing destroyable is left the room is marked cleared
   (emailed) and the squad holds its centre. If something new appears the
   fight resumes.

**The way in** (`breach`). Once a tick the squad works out, for every tile
of the target room, how many ticks it takes to stand next to the nearest
target, and which tile to step on next. Plains and roads cost one tick,
swamp five. A wall or a hostile rampart can be gone through as well: it
costs its hits divided by what the two strongest soldiers in the room deal
per tick. So:

- a soldier goes for the target that is nearest by that count, not the one
  nearest in a straight line behind a wall. An enemy creep standing in a
  sealed chamber no longer pulls the whole squad to the nearest dead end;
- the way leads around a wall when walking is quicker (a maze, an open back
  door) and through its weakest spot when it is not. All soldiers get the
  same answer, so they hit the same rampart: the thin one, not the thick
  wall beside it;
- whoever stands at that wall stays there and hits every tick. The rest
  queue behind without path searches or random steps, step around each other
  onto any free tile that is nearer, and hit a wall they happen to stand next
  to while they wait (it widens the gap). A stronger soldier changes places
  with a weaker one in front of it, so the strongest end up at the wall and
  damaged ones drift back;
- something of theirs within weapon reach is hit before stone: an armed creep
  first, then any creep, then a structure. Ranged soldiers shoot over the
  wall;
- when the wall falls the same count leads everybody through the hole to the
  next target, and to the next wall if there is one.

A strong squad therefore breaks the gate and a weak one walks around it. What
this does not change: towers keep shooting, and soldiers that arrive one by
one are shot one by one. Send a wave (rally first) against a room whose
towers are kept full.

With `breach: false` the old rule applies: nearest in a straight line, and a
wall is only hit by a soldier whose path search came back empty.

Safe mode in the target: the squad pulls back to the rally room (⏳) and
holds there (`Memory.war.hold` = the target), also after safe mode ends,
until you delete `Memory.war.hold` or set another target. Rooms in `unrestrictedRooms` (or `Memory.war.everything =
true`) skip the waiting order: walls and covered structures are hit from the
start. With `closestFirst: false` armed creeps and loaded towers go first;
with `finalSweep: false` the old ending applies (ownerless containers, then
the whole squad on the weakest rampart, walls only when they block the
path). Roads are never hit.

### Boosted soldiers (`Memory.war.boost`)

The hub's labs (all ten at the [armory](#armory) in W46N29 when it is set)
boost the hub's soldiers before they leave it. A boosted part does far more: ATTACK and
RANGED_ATTACK hit up to 4 times as hard, HEAL heals up to 4 times as much,
TOUGH takes as little as 30% of the damage, MOVE takes off up to 4 times
the fatigue. Each part costs 30 units of the compound and 20 energy, so a
50-part soldier boosted all over takes 1500 units (750 of them the MOVE
boost) and 1000 energy.

**1. Check the stock** (the strongest tier of each part is used, as long as
the hub holds 300 of it; otherwise the next tier down):

```js
['XUH2O', 'XKHO2', 'XLHO2', 'XGHO2', 'XZHO2', 'UH2O', 'KHO2', 'LHO2', 'GHO2', 'ZHO2'].map(r => r + ' ' + ((Game.rooms.W46N29.storage.store[r] || 0) + (Game.rooms.W46N29.terminal.store[r] || 0))).join(', ')
```

(XUH2O ATTACK, XKHO2 RANGED_ATTACK, XLHO2 HEAL, XGHO2 TOUGH, XZHO2 MOVE; the
others are the tier below.) With an armory set, also check that the labs
have moved: while some still stand by the storage, soldiers walk there too.

**2. Load the labs.** With `readyBoosts` set (it is `[]` by default: the
hub's labs make ghodium and the upgrade boost) the hub keeps one lab each of
them (for example ATTACK, HEAL, TOUGH, RANGED_ATTACK; the strongest tier it
holds 300 of) loaded at all times, war or not, in the labs war mode uses for the same
boosts, so a squad can be boosted at once. The other labs go on reacting:
at the armory three labs instead of seven make boosts in peacetime (the
reagent labs and the upgrade-boost lab keep their jobs; in the simulator
300 XGHO2 in 3000 ticks instead of 465). With fewer than six labs nothing
is kept loaded. For MOVE and the second loads, switch war mode on some 300
ticks before the first soldier needs them:

```js
Memory.war = Memory.war || {}
Memory.war.boost = true
```

Reactions stop and the chemists load one boost per lab in the order of
`warBoosts`: ATTACK, HEAL, TOUGH, RANGED_ATTACK, MOVE, into the labs a
creep can reach from the most tiles first. Labs left over take a second
load of `warBoostsTwice` (MOVE, ATTACK, TOUGH, ...), but never one reached
from three tiles or fewer (the two in the middle of the armory, which stay
empty). Each lab is filled to 3000 and refilled below 2000, with 2000
energy refilled below 1333. The hub keeps `warChemists` (3) full-size
chemists all the while, spawned before soldiers. See what the labs hold:

```js
Game.rooms.W46N29.find(FIND_MY_STRUCTURES, { filter: s => s.structureType === STRUCTURE_LAB }).map(l => l.pos.x + ',' + l.pos.y + ' ' + (l.mineralType || '-') + ':' + (l.mineralType ? l.store[l.mineralType] : 0) + ' e' + l.store.energy).join(' | ')
```

**3. Go to war** as usual, keeping `boost` in (`Memory.war = { ... }`
replaces everything, so write it out):

```js
// boost in the hub, gather at the rally point, march together
Memory.war = { boost: true, muster: true, gather: true, rally: 'W46N30', target: 'E11N36' }
```

Every soldier fresh from the spawn (900 ticks or more to live) takes a boost
for every kind of part it has from the nearest lab **of the room it was
spawned in** that holds one (⚗️), then goes to the rally point (with
`gather`) or the target. Only the hub's labs hold war boosts, so in practice
the hub's soldiers are boosted and the rest go unboosted; a room with no labs,
or labs holding nothing for its soldier (the lab rooms make the upgrade
boost), sends it on at once. Nobody walks to another room for a boost. A lab
being loaded is waited for up to 150 ticks, then the soldier goes with what
it has. With an armory it waits on a free tile within 5 of the spot and 2 or
more from every lab (off roads where it can), never beside a lab, where it
would stand on the tile a chemist needs to refill it. Unclaimers, upgraders
and workers take no boost while it is on.

- **Switch it on before the target**: `boost` only reaches soldiers still in
  the room they were spawned in; one already on its way stays unboosted.
- **Use `gather`**: one that arrives alone is shot alone. With `gather` the
  wave meets at the rally room and marches together.
- **How many**: a lab of 3000 boosts four full MOVE sets; MOVE, ATTACK and
  TOUGH sit in two labs each at the armory. Ten soldiers in a row take
  about 15000 units and 10000 energy, carried 800 at a time some 25 tiles
  from the storage. In the simulator (W46N29, all ten labs at the armory,
  three spawns making soldiers, those of W46N28 coming as well, before
  soldiers boosted only at home) 25 of 28 soldiers left fully boosted, 98% of their parts, after 24 ticks at the
  labs (median); with one chemist, one lab per boost and soldiers waiting
  beside the labs it was 0 of 28 and 42%, after 170 ticks. Switching
  `boost` on together with `muster` leaves the first few soldiers short:
  the labs are not loaded yet.
- **Fewer MOVE boosts**: our soldiers have one MOVE per part already, so the
  MOVE boost only helps in swamps. Leaving MOVE out of `warBoosts` in
  `config.js` (a deploy) halves what each soldier takes.
- **Which are boosted**:
  `_.filter(Game.creeps, c => c.memory.role === 'soldier').map(c => c.name + ' ' + c.body.filter(p => p.boost).length + '/' + c.body.length).join(' | ')`

**4. After the war**: `delete Memory.war.boost` (or
`Memory.war = { muster: false }`, which ends the war too). The labs go back
to their reactions; the boosts still in them are carried back to storage.

### Low-energy muster (`Memory.war.cheap`)

`Memory.war.cheap = true` drops the storage gate and lets haulers spend the
40k energy normally kept in each terminal. Economy roles still spawn first.
It works only while `Memory.war.muster` is on (since 2027-01-01): left on after
a war it kept every terminal of the empire empty for days, so no room shared
its energy and the hub could pay for none of the labs' minerals.

### Controller attack (`Memory.war.unclaim`)

`Memory.war.unclaim = 5` (or `true` for one) sends unclaimers: CLAIM+MOVE
creeps as large as the room can afford (14 CLAIM at 9300 energy capacity).

- **Effect**: `attackController` takes 300 downgrade ticks per CLAIM part and
  blocks the controller for 1000 ticks. While blocked the owner can neither
  upgrade nor activate safe mode. Strikes repeat until the controller is
  neutral (emailed). Neutral is not ours: claiming it needs a free GCL slot
  (`Memory.empire.release` frees one).
- **Signature**: an unclaimer signs the controller with `config.signature`
  as soon as it stands next to it, also while it waits for the block or its
  team.
- **Teams**: hits landing in the same tick all count (the engine checks the
  block from the start of the tick), so the team waits at the controller
  (🏴🤝) and strikes together. It strikes without the stragglers
  `unclaimSync` (350) ticks after the first one arrived, or when a waiting
  one is about to expire. A team of four with 18 CLAIM each takes 21,600
  ticks in one strike.
- **How many fit**: never more than there are free tiles next to the
  controller (counted once the target has been seen,
  `Memory.war.unclaimSpots`); W42N29 has three, so `unclaim: 5` sends three.
- **Where from**: rooms within `unclaimRange` (5) of the target and at most
  540 ticks away on foot (50 a room on the road; a CLAIM creep lives 600, and
  W47N24 is five rooms from W42N29 but 14 on the road), ranked by
  the CLAIM parts their energy pays for now, then by that energy. Every room
  fills one slot before any fills a second (a big room with small ones
  beside it: 19 + 8 + 8); slots left over go round the rooms with at least
  half the best room's parts. The choice is made again every 500 ticks, not
  while a team is out.
- **Timing**: a team spawns `unclaimLead` (500) ticks before the block ends
  (energy fill and travel), at priority 490 (above soldiers). Bodies shrink
  so a room's share of the team spawns within `unclaimWindow` (330) ticks
  (one spawn, five slots: 11 CLAIM each), and a member that could not reach
  the controller before the team must strike is not spawned at all.
- **Energy is the real limit**: refilling extensions takes time, so in
  practice each strong room adds about one big unclaimer per strike. A
  member costs up to ~12k energy; keep `cheap` on so the terminal reserve
  pays for them. No soldiers needed for an empty room:
  `Memory.war = { muster: false, cheap: true, unclaim: 5, target: 'E11N36' }`.
- Each creep strikes once, then stays by the controller for vision.

### What you see

| Bubble | Meaning |
|---|---|
| ⚔️ | soldier fighting an armed enemy it met on the way |
| ⏳ | soldier holding at the rally room after the target went into safe mode |
| 🏴 | unclaimer on its way, or done striking |
| 🏴⏳941 | unclaimer at the controller, block still running (ticks left) |
| 🏴🤝 | unclaimer waiting for the rest of its team |

Console, every `logEvery` (100) ticks:

```
WAR: attacking E11N36 soldiers=88 inTarget=22 hostilesLeft=97 unclaim=RCL7:128994 hits=1 x5 from=E11N38+E12N39+E11N38+E12N39+E11N38
WAR: strike on E11N36 by 4 unclaimer(s), 72 CLAIM: -21600 ticks (expected -21600), 106260 left at RCL7
```

Emails: target set, marching, safe mode start and end (the squad holds), target cleared,
controller neutral.

### `Memory.war` fields

| Field | Set by | Meaning |
|---|---|---|
| `muster` | you | rooms build and replace soldiers |
| `boost` | you | the hub's labs hold war boosts; fresh soldiers take what the labs of their own room hold |
| `target` | you | room to attack |
| `go` | you / script | march now (tick it started) |
| `gather` | you (optional) | gather at the rally room before marching |
| `rally`, `wave` | you (optional) / script | staging room (any room); soldiers needed before marching (with `gather`) |
| `rallyAt` | you (optional) | `{ x, y }`: the rally tile in the rally room |
| `rallyAuto` | script | rally room the script picked |
| `hold` | script / you | the target, once it went into safe mode: the squad holds at the rally room until you delete it or change the target |
| `cheap` | you | low-energy muster (`true`) |
| `unclaim` | you | unclaimers per strike (`true` = 1, up to the free tiles at the controller) |
| `everything` | you | treat the target as an unrestricted room |
| `since`, `safeUntil`, `cleared` | script | target set at, safe mode end (for `warStatus()` only), cleared at |
| `unclaimFrom` | script | spawn room for each unclaimer slot |
| `unclaimSpots` | script | free tiles next to the target's controller (`{ room, n }`) |
| `unclaimAt`, `unclaimReady` | script | tick the block ends; first unclaimer ready at the open controller |
| `unclaimLeft`, `unclaimHits` | script | `RCL:ticksToDowngrade` last seen; strikes so far |
| `unclaimStrike`, `unclaimDone` | script | last strike (to log its real effect); controller went neutral at |

### Settings (`config.war`)

| Key | Default | |
|---|---|---|
| `maxPerRoom` | 10 | soldiers each eligible room keeps |
| `minRcl`, `minStorage` | 4, 20000 | eligibility (storage gate off with `cheap`) |
| `priority` | 480 | spawn priority (unclaimers +10) |
| `healers`, `ranged` | 0.2, 0.3 | squad mix |
| `tough` | 0.3 | share of a melee or ranged soldier's pairs that are TOUGH/MOVE |
| `closestFirst` | true | nearest target first |
| `breach` | true | "nearest" is counted along the way (walking, or through the weakest wall or rampart when that is quicker); the squad breaks what stands in the way, strongest in front. `false`: straight-line distance |
| `engageRange` | 5 | on the way: fight armed enemy creeps within this many tiles (0: walk past) |
| `finalSweep` | true | destroy everything destroyable at the end (roads and terminal nodes excepted) |
| `razeAll` | true | old ending only: ownerless containers |
| `spareEnergy` | true | outside our rooms, leave harmless structures holding energy or resources standing (not towers, spawns, extensions, nukers) |
| `unrestrictedRooms` | `[]` | rooms where nothing is spared from the start |
| `gather` | false | gather at the rally room before marching |
| `maxGather`, `gatherShare` | 600, 0.8 | when a partial squad marches (with `gather`) |
| `unclaimRange`, `unclaimLead`, `unclaimSync`, `unclaimWindow` | 5, 500, 350, 330 | unclaimer reach, spawn lead, team wait, spawn ticks per team |

## Remote mining

Rooms next to ours that nobody owns are mined from the neighbouring home
room, and so are the rooms one and two further out when our creeps can walk
there. Nothing has to be typed: `remote.js` picks the rooms, and
`Memory.empire.remotes` shows what is mined.

### How a remote runs

1. **Candidates**: every exit of an owned room at RCL `minRcl` (4)+ that has
   a storage, a working spawn, a miner on each of its own sources and a
   hauler. Highways, keeper rooms, avoided rooms, rooms owned by anyone,
   rooms with towers that can fire, rooms reserved by another player or holding another
   player's armed creeps are left out (and not looked at again for 3000 to
   20000 ticks). With `depth` 3 (the default; 2 until 2027-01-01) the rooms
   behind such an exit are candidates as well, and the rooms behind those,
   when every room in between is a highway, a room of
   ours, a remote of ours, or a room that intel shows to be nobody's, with
   no towers, invader core or armed players in it (never a keeper room or
   an avoided one). Several of our rooms have nothing but a highway next to
   them; this is how they get a remote at all. A room that lies next to a
   home with a place left for it is never taken by a home further away.
2. **Intel**: a room is judged from `Memory.empire.intel` (sources and
   controller position included). When that is missing or older than
   `intelTtl` (10000) the home sends a 1-MOVE scout; a room known to be
   somebody's base is never scouted. No word after 600 ticks: the room is
   left alone for 5000.
3. **Taking it on** (one room per empire pass, 20 ticks): every candidate is
   measured from the home storage with a path search (three a pass, kept for
   20000 ticks; for a room further out through the rooms in between, which
   its creeps then always walk through). Sources further than `maxDist`
   (170) tiles are dropped. What is left is ranked by what it brings for the
   spawn time it takes (`worth`): 10 energy a tick a source (5 where the home
   cannot pay a reserver) less the haulers that distance needs, the miners
   and the reserver, for each body part of theirs; a room held by an invader
   core counts 0.6 of that, and each remote the home has already takes a
   tenth off. The nearest rooms come first that way. One that would bring
   less than 1 a tick is set aside for that home for 20000 ticks, and none is
   taken before all in reach are measured. The room is only taken while the
   CPU bucket is at `minBucket` (6000)+, no muster is on, the home has fewer
   than `perRoom` (9, one more with a second spawn) remotes, its last remote
   is 600 ticks old, and the creeps it keeps alive plus the new ones take at
   most `maxSpawnLoad` (75%) of its spawn time: this last one is what ends
   the list in practice. The log says `Remote W45N28 taken
   on by W46N28: 2 source(s) at 24/38 tiles, spawn load 0.23 + 0.18`, or
   `Remote W49N29 taken on by W49N31 through W49N30: 1 source(s) at 109
   tiles, spawn load 0.10 + 0.14`.
4. **Creeps** (spawned by the home, counted against it):

   | Role | Body | Priority | What it does |
   |---|---|---|---|
   | `remoteMiner` | 6 WORK, 1 CARRY, 5 MOVE (900) | 540 | one per source; builds a container under its feet (5000 energy out of what it mines), mends it, stands on it |
   | `remoteHauler` | 2 WORK and a MOVE for every CARRY; on a finished [road](#roads-to-the-mines) a MOVE for two CARRY (1,500 a load for 2,500 energy) | 530 | loads at one container (or off the ground) once half a load is there, and waits beside it until it is 90% full, 150 ticks at most; builds and mends the road on its way; unloads at home like a hauler (towers, spawn, controller container, storage); recycles when too old for another round trip |
   | `reserver` | 2–4 CLAIM/MOVE pairs | 520 | sent while the reservation has under `reserveBelow` (1500) ticks; a reserved source gives 3000 per 300 ticks instead of 1500. Against somebody else's reservation (an invader core's) it uses `attackController`. Signs the controller with `config.signature` either way |
   | `guard` | ATTACK with some RANGED_ATTACK and HEAL, MOVE for each | 560 | see below |

   These priorities sit above upgraders (500) and below a home's own miners
   and haulers. Upgraders are sized for the extra income (4 WORK per mined
   source, 8 once it is reserved).
5. **Danger**: armed creeps of anyone else in the room and every creep of
   ours walks home (the log says who and how many parts). Invaders with up
   to `guardMaxParts` (30) ATTACK, RANGED_ATTACK and HEAL parts are met by
   guards (two for more than two invaders); bigger groups are waited out
   until they die of age. Another player's creeps: ours stay away for
   `playerPause` (300) ticks and try again. `maxRaids` (6) raids by other
   players within `raidWindow` (20000) ticks and the room is given up for
   20000 (`raids` holds the ticks they began). NPC invaders are not
   counted: they come with the energy mined, to every remote alike, and
   the counter that took them along gave up three rooms on 2026-12-23,
   each after a lone invader. A room reached through another remote of
   ours is left as well while that one is unsafe.
6. **Invader cores**: a lesser core reserves the controller, and the engine
   then refuses our harvest. A guard knocks the core down (it does not fight
   back), reservers wear the reservation down, miners follow. Rooms held by
   a core are taken on like any other, after the free ones.
7. **Given up** (logged with the reason): the home lost its spawn, the room
   was claimed or reserved by a player, it is on the avoid list, too many
   raids by players, or the room in between was claimed by somebody or put on the
   avoid list. Its haulers finish life as haulers at home, the rest recycle.

What going three rooms out is worth: in the simulator a home sector of eight
rooms made 7.8% more control points over 120,000 ticks with the nine nearest
rooms by that ranking, three rooms out at most, than with three rooms each,
two out.

What two rooms out is worth (2026-12-20): in the simulator (the whole empire, 12000
ticks) five more rooms were mined, 81 to 109 tiles from their homes. They
brought in 524,000 energy more, and 3.4% more went into the controllers
(the rest pays for the miners, reservers and the long hauls), for 13% more
creeps and 19% more CPU. If the CPU bucket runs low, set `depth` to 1: far
rooms already mined stay until they are given up or deleted.

Towers count only while they can fire: a tower works only for the owner of
the room's controller, so the towers a player left behind in a room nobody
owns (W49N33: two sources next to two rooms of ours, two such towers) no
longer keep the room from being mined, claimed or salvaged. Intel written
before 2026-12-20 still counts them until the room is scouted again
(`intelTtl`).

### Console

```js
JSON.stringify(Memory.empire.remotes)       // { W45N28: { home, t, src: [{ id, x, y, d, c, e }], via, way, res, resBy, core, unsafe, threat, raids } }
delete Memory.empire.remotes.W45N28         // give one up now (it may be picked again)
Memory.empire.remoteSkip.W45N28 = Game.time + 50000   // do not pick it again for 50000 ticks
delete Memory.empire.remoteSkip.W45N28      // allow a skipped room again
// Hand-pick a room the picker never looks at. Source id and positions from the room; d and c are rough tiles from
// home (they set lead times). Two rooms out: add via: 'W50N25', the room to walk through.
// core: Game.time sends a guard to break an invader core first; reservers then
// wear the Invader reservation down and reserve the room for us.
Memory.empire.remotes.W52N25 = { home: 'W51N26', t: Game.time, cx: 12, cy: 40, core: Game.time, src: [{ id: '59bbc4012052a716c3ce7380', x: 19, y: 18, d: 90, c: 70 }] }
_.filter(Game.creeps, c => c.memory.remote).map(c => c.name + ' ' + c.pos)
```

`res` is the tick our reservation runs out, `resBy` who else holds one,
`unsafe` the tick until which our creeps stay out, `via` the last room in
between when the remote is no neighbour (`way`: all of them, when it is three
rooms out). Of a source, `d` is the way in tiles, `c` what it costs a loaded
hauler and `e` the way an empty one takes, straight over swamp. The 100-tick summary shows `remotes=N`.

### Settings (`config.remote`)

| Key | Default | |
|---|---|---|
| `enabled` | true | off: every remote is given up |
| `minRcl` | 4 | homes below this mine no remotes |
| `perRoom` | 9 | remote rooms per home at most (one more with a second spawn); the spawn time ends the list earlier. 3 until 2027-01-01 |
| `depth` | 3 | rooms out: 3 and 2 also behind highways, rooms of ours, remotes and unguarded rooms; 1: neighbours only. 2 until 2027-01-01 |
| `maxDist` | 170 | path tiles from the home storage to a source; 110 until 2027-01-01 |
| `maxSpawnLoad` | 0.75 | share of its spawn time a home's creeps may take |
| `minBucket`, `pauseBucket` | 6000, 2000 | CPU bucket to take on another room; below the second no remote creep is replaced |
| `intelTtl` | 10000 | ticks before a neighbour is scouted again |
| `reserve`, `reserveBelow`, `reserveClaims` | true, 1500, 4 | reservers, when one is sent, CLAIM parts at most (rooms that cannot afford 2 send none) |
| `containers` | true | miners build containers |
| `guardMaxParts`, `playerPause` | 30, 300 | invader group size guards take on; ticks to stay away from a player's creeps |
| `maxRaids`, `raidWindow` | 6, 20000 | raids by other players, within this many ticks, before a room is given up |

### Roads to the mines

`lines.js`. Automatic: every remote room and keeper mine of a home with 1,300
spawn energy or more gets a road from the home's storage to each of its
sources. On a road a hauler needs one MOVE for two CARRY, so the same energy
in bodies carries twice as much, and swamp costs it nothing.

- **The way** is worked out once every room of it can be seen, with swamp at
  little more than plain ground; the roads of one home share what they can.
  The ways are kept in the script's own memory and worked out again after a
  restart of the script, `perTick` (4) a tick.
- **Building**: the haulers build it themselves with what they fetch (2 WORK
  each), from the source homewards, `sites` (5) construction sites a road at
  a time and `maxSites` (80) in all (the game allows 100). No new road is
  begun while the home's storage holds less than `minEnergy` (25,000), and
  below `buildAbove` (8,000) the haulers bring their load home first. A keeper
  mine gets its roads when all its creeps are there.
- **Mending**: a hauler mends the tile it walks on when that is below
  `mendBelow` (75%) of its hits.
- **Done**: the log says `Road W46N28 > W45N28 source 0: 41 tiles, done`, and
  from then on the home spawns road haulers. Which roads are there is kept in
  `Memory.empire.roads`, so that a restart does not bring back haulers for
  open ground; a remote or mine that is given up is forgotten there.

What it is worth: a day or two to pay (the roads cost 2 to 3% of the control
points while they are built), then 1.5 to 5% more, by three comparisons in the
simulator; on the longest of them the haulers took 117 energy a tick instead
of 146.

```js
Memory.empire.roads            // { 'W45N28:0': { h: 'W46N28', d: 41 } }: room and source, its home, tiles
```

| Key (`config.lines`) | Default | |
|---|---|---|
| `enabled` | true | off: no roads, haulers for open ground |
| `fromLevel` | 0 | homes below this controller level build none |
| `every`, `perTick` | 50, 4 | ticks between two looks at an unfinished road; ways worked out on one tick |
| `sites`, `maxSites` | 5, 80 | construction sites a road has open at once; of all our sites together |
| `seek` | 12 | a loaded hauler builds the sites this near to it |
| `mendBelow` | 0.75 | a road below this share of its hits is mended |
| `spare` | 1.25 | hauling capacity over what the sources make |
| `minEnergy`, `buildAbove` | 25000, 8000 | storage energy to begin a road; below the second, haulers bring their load home instead of building |

## Minerals, labs and the factory

`industry.js` decides, creeps carry. Nothing needs typing except the war
boost switch; `Memory.empire.hub` names the hub, `Memory.empire.labRooms`
the rooms that run labs of their own.

### The hub

The hub is an owned room with a terminal and a storage of ours: the highest
RCL, then the most central one that lies close to where the stock is. It is
picked once (`Hub: W46N29 collects minerals and compounds ...`) and kept in
`Memory.empire.hub`; set that from the console to move it. Only the hub
gets a factory; labs stand in the hub and in the [lab rooms](#lab-rooms).
The 100-tick summary shows `hub=ROOM`.

### Minerals

- **Mining**: an RCL6+ room builds an extractor and a container next to its
  mineral, and spawns a `mineralMiner` (2 WORK per MOVE, `minerEnergy` 1500,
  priority 380) while the empire holds less than `mineralCap` (60000) of
  that mineral and the room less than `roomStock` (30000), in any room,
  poor or not, unless its spawn waited for energy for a miner or hauler in
  the last `shortCalm` (300) ticks: on 2026-12-20 the empire had 7,000 Z,
  21,000 K and 28,000 O while the rooms with those minerals had under 3,000
  energy in storage and mined none of them. `minEnergy` (0; 5000 before
  2026-12-20) is the storage energy a room needs to mine a mineral the
  empire holds `shortBelow` (30000) or more of (a poorer room builds no
  extractor either); every room upgrades what it gets, so storages stand
  near empty and 5000 kept most of them from mining at all. The
  extractor and its container stay outside the rampart perimeter. The miner stands on the container and stops
  when it is full; haulers empty it (at 1500 before their next energy
  round). An exhausted mineral (50000 ticks) gets no miner.
- **Where things go inside a room**: away from the hub into the terminal
  while the hub still takes that resource, else into storage; in the hub
  into storage. A full storage (less than 1000 free) takes nothing: what was
  on its way there goes to the terminal or stays in it, never on the floor
  (the hub's storage was full on 2026-11-30 and 5591 GH lay decaying beside
  the terminal). Piles of minerals or compounds on the floor (50 or more)
  are picked up and put away before any other carrying, lab and factory
  work included: a pile loses a thousandth of itself every tick. Idle
  haulers carry.
- **Terminal network** (every 20 ticks, one shipment per terminal, `batch`
  5000 at most): a terminal sends what is not energy to the hub until the
  hub holds `hubCap` (60000) of that resource (`batteryCap` 300000
  batteries), the most valuable compounds first. Since 2026-12-16 the game
  lets a terminal send only to the four rooms beside its own and to rooms
  joined to it by a chain of terminal nodes (`ERR_NO_PATH` otherwise).
  Every shipment and market deal of ours asks
  `Game.map.hasTerminalConnection` first (`util.linked`, remembered for
  500 ticks): a room that is cut off is passed over for another, and the
  console says once `Terminals: no chain of terminal nodes between A and
  B; nothing is sent between them until there is one`. A terminal with something
  to ship is kept at `feeEnergy` (3000): before upgrading and storage, and
  before the extensions once the spawn can pay for its next creep. The
  hub's terminal is kept at it at all times: it supplies the lab rooms and
  the nukers, and haulers fill a terminal's reserve only from a storage
  above 100,000, which the hub's is not while its power spawn burns what
  it holds above 60,000 (from 2026-12-08 the hub's terminal stood at 0
  energy for 30,000 ticks with the lab rooms' GH, H and O in it, and 3 of
  434 upgrader WORK parts were boosted). Away
  from the hub a terminal holds `terminalMax` (100000) at most. Shipments
  are logged every 100 ticks (`Shipped: W46N27>W46N29 UH2O 5795, ...`).
- **The hub's storage keeps room for energy**: it holds `hubMax` (800000) at
  most of everything that is not energy. Within 20000 of that mark nothing
  more is sent to the hub and its terminal stops unloading into the
  storage; above it the largest piles of base minerals and first-tier
  compounds go back out, a `batch` at a time, to an owned room with 200k
  or more free in its storage, the nearest of those with plenty
  (`Shipped: W46N29>W46N28 UH (hub storage full) 5000`). Boosts of the
  higher tiers, the upgrade boost, ghodium, power and ops stay. On
  2026-12-07 the hub's storage held 929k of minerals and 71k of energy and
  was full: 60k of each of 27 kinds, and energy lay on the floor beside it.

### Stores other players left behind

A storage or terminal of a previous owner cannot be used, only emptied, and
it uses up our RCL allowance: while theirs stands, ours cannot be built.

1. Their stores get a rampart of ours once they hold 1000 of anything but
   energy: under it only we can withdraw.
2. With no storage or terminal of our own in the room, their stores take
   nothing in (the game refuses deposits into another player's store), so
   `porter`s carry it all out: CARRY/MOVE pairs (priority 520, above
   upgraders), `porters` (3) of them, spawned by the nearest owned room with
   a terminal and room in its storage within `porterRange` (3) rooms by road
   (the hub wins a tie). They load until full, boosts first (strongest tier
   first), then batteries, then the rest, and unload it all into that
   room's terminal or storage, from where the terminal network ships it to
   the hub. A porter with nothing left to carry becomes a hauler there.
   W46N27 to W47N27 in the simulator: every boost in the hub within 5000
   ticks, batteries following.
3. An empty leftover is removed by the planner (`removed the empty
   leftovers of MadDokMike: 1 terminal`).
4. Our terminal is then built next to their storage.

### Salvage: leftovers in rooms nobody holds

Players who left (respawned or quit) leave storages, terminals, labs and
factories full of minerals and compounds in rooms that are neither owned nor
reserved now. Anyone may empty them unless a rampart (not public) covers them.

- **Finding them**: whenever one of our creeps sees a room that is not ours,
  its intel (`Memory.empire.intel[ROOM]`) records `loot` (everything but
  energy in those structures, plus energy in piles of `salvageEnergyMin`) and
  `lootB` (the boost compounds among it). Rooms within `salvageRange` (5) of a
  base that nobody has seen for `salvageScout` (20000) ticks get a scout.
- **Which rooms**: no owner, no reservation but ours, no keepers, no invader
  core, no armed players seen, at least `salvageMin` (2000) units, intel not
  older than `salvageStale` (40000). The reservation a destroyed invader core
  leaves behind (up to 5000 ticks) does not count. The richest first (boosts
  count five times), `salvageRooms` (3) at a time.
- **A room held by an invader core** is not salvaged until the core is gone.
  A level-0 core does not fight back; to knock it down sooner, make the room
  the war target with cheap soldiers (`Memory.war = { target: 'ROOM', muster:
  true, go: true, cheap: true }`; every eligible room musters, so `delete
  Memory.war` once the log says the room is cleared). Soldiers leave stores
  that hold something standing. In the simulator, W51N26 alone broke the
  core in W52N25 in 490 ticks and porters brought 29k boosts home in the
  2500 ticks after.
- **Who goes**: `porter`s (CARRY/MOVE, priority 520: after miners and
  haulers, before upgraders) from the nearest base by road within
  `salvageRange`: an owned room with our terminal, a storage with 50k free
  and a spawn. A base keeps `porters` (3) at most, its own leftover room
  included; a room gets one porter per 10000 units, up to that.
- **The trip**: porters walk around other players' rooms with towers and
  around invader cores (`util.travel(..., { safe: true })`), load until full
  (boosts first, strongest tier first, then batteries, the rest, energy
  last), unload everything at home, from where the terminal ships it to the
  hub. Armed enemies in a room that is not ours send them home (with what
  they carry) and mark the room in the intel, which stops the trips there.
  A porter that finds nothing left becomes a hauler at home.
- In the simulator, W49N27 (SupernovaCode's storage and terminal next to
  W48N27, 265k units, 226k of them boosts) gave the hub 84k in 4000 ticks,
  6000 each of XUH2O and XLHO2 among it, for about 2% less upgrading
  empire-wide.

### Labs

Built in the hub and in the [lab rooms](#lab-rooms), in one cluster near the
storage (`plan.labs`: two reagent labs and up to six more within range 2 of
both; in the hub 3 at RCL6, 6 at RCL7, 8 at RCL8, or all ten at its
[armory](#armory) when one is set). One lab is already enough for boosting.
Labs are built after roads and ramparts: a rampart of the wall costs 1
energy and is not kept waiting for 50,000.

- **Reactions**: `goals` lists what to make and how much to keep
  (`[{ res: 'GH', keep: 3000 }]`: the upgrade boost, +50% per WORK part).
  A reagent that is missing is made first (GH needs G, G needs ZK and UL,
  and so on), as long as the room holds `labMin` (200) of both inputs. One
  run makes what the product labs turn out in `labRun` (1000) ticks,
  `labBatch` (2000) at least and a lab's fill of 3000 at most (400 and 1000
  until 2027-01-01: a run is followed by emptying and loading the labs, so
  longer ones leave them working more of the time). The two reagent labs are filled to the brim (with
  what the run still needs at most, so nothing is left in them at its end)
  and refilled below `reagentLow` (1000). The chemist empties several
  product labs in one trip, and a product that is the next run's reagent
  (ZK and UL for G, G for GH) goes straight from its lab into the reagent
  lab. A run ends when it is done or a reagent has run out; what a
  chemist is carrying counts as still there (the hub's carried its last
  675 ZK to the labs forty tiles off, the run was dropped on the way and
  the ZK carried back, every round). Until 2026-12-23 a run was 1000 and each one ended with the labs
  idle while ten of them were emptied one trip each: the hub's labs stood
  still 760 of 1,500 ticks and made 875 G in that time; in the simulator
  the hub alone now makes 3000 G and 1600 GH in 3000 ticks, 1765 G before.
  Console: `Memory.empire.labGoals =
  [{ res: 'XGH2O', keep: 3000 }, { res: 'XLHO2', keep: 2000 }]`.
  Before those (and before the armory's) the hub makes `upgradeGoals`:
  ghodium up to 5000, then GH up to 20,000; the lab rooms take both as fast
  as it makes them. Their jobs cut in on any other job of the hub (an XGHO2
  run of 150 ticks a batch held its labs for thousands of ticks): that job
  is dropped and its reagents go back to the storage.
- **Breaking compounds up**: a reagent the room lacks comes out of a
  compound of `reverse` it holds (`reverseReaction`: GO, ZH, ZO, KH, KO, UH,
  UO, LH, LO), `labBatch` × 3 at a time (`W46N29: labs break 3000 GO into O
  + G`), and a compound that only saves steps (GO for ghodium) not before
  the room holds a `labBatch` of it (345 GO held the hub's ten labs for
  as long as the loading of a run of 3,000 takes): the labs within range of the two reagent labs break it, the reagent
  labs collect what comes out and the chemist empties them at 1500 (which
  reagent goes into which lab is the game's choice, so the plan follows
  what the two labs hold). A
  compound is broken up before its reagent is made the long way, so GO
  gives ghodium in one step (10 ticks a lab for 5) where ZK + UL + G takes
  three and a zynthium. Never a compound that the reaction is on its way to
  making (no GO is broken up to make GHO2). On 2026-12-20 the hub held 42,850
  GO and 60,000 each of ZH and KH, and W51N26 91,679 ZH, all of it idle.
- **Upgraders** fresh from the spawn take the upgrade boost from a lab that
  holds one (the product lab itself, or a spare lab kept loaded from stock:
  1200 units, refilled below 600; the energy for it comes from the terminal
  when the storage is empty). A boost is in stock from 300 units in the
  room, and what the chemist is carrying counts. Until 2026-12-29 it did
  not, and a room with 300 to 699 of a boost lost the load on the way: the
  chemist took 400, the room then held under 300, the next plan of the labs
  (every 10 ticks) had no lab for the boost, and the load went in and came
  out again a tick later, round after round (W49N26: 549 GH2O in the
  storage and none of its upgraders' WORK parts (up to 32) boosted for
  1,850 ticks; 70 such loads in the 14 rooms with labs in 3,000 ticks; a
  room at RCL 8 keeps 500 of the boost it makes and ships the rest, which
  is in that band). A room that gives to the
  [upgrade focus](#upgrade-focus) keeps no upgrade boost loaded. A room at
  RCL 8 does (since 2026-12-23): its 15 energy a tick is all it may burn,
  and a boost is the only thing that makes more points of it (27 a tick
  with GH2O, 30 with XGH2O).
- **Half of the boost comes back** (`unboost`, since 2026-12-24): a boosted
  upgrader that is about to die walks to a lab and has its boosts taken off
  (`unboostCreep`), which leaves 15 of the 30 units every part took on the
  floor under it. It picks them up and puts them into the lab the next
  upgrader is boosted at (or into the terminal or storage when no lab
  holds that compound), then waits out its last ticks at the idle spot.
  The console says `W46N28: upgrader_W46N28_747757_19 gives the boost of 15
  parts back (225 units)`, and the summary line counts them
  (`unboosted=CREEPS/UNITS`).
  - **The price is lab time**: the lab that took the boosts off cools down
    for as long as that much takes to make from base minerals (GH2O: 180
    ticks a part, so 2,700 for 15 WORK; GH 75 a part, XGH2O 420). While it
    cools it can neither react nor take boosts off. It still boosts, and a
    reaction still draws its reagents from it. So the upgrader goes to a
    lab whose time is worth nothing: one of the two reagent labs first
    (they never react), then any other lab that does not react (the one
    that keeps the boost ready, the hub's loaded war labs), then
    (`unboostLabs: 'idle'`) a lab that reacts, while the room has nothing
    to react. A room of six labs has three that never react (the two
    reagent labs and the one that keeps the boost), which between them
    take the GH2O of 25 WORK parts off every 1,500 ticks; a room at RCL 8
    has 15. An upgrader that finds every such lab cooling upgrades to its
    last tick as before. In the simulator nine boosted parts in ten are
    given back, and 2 to 3% of what falls out rots before it is picked up.
    A run of reactions does not wait for a lab that cools like that: the
    labs sleep until the first of them has cooled down from a reaction,
    and a cooldown longer than a reaction of the run takes is not one of
    those. (Until 2026-12-29 it was, when no other lab could react on the
    tick the sleep was set: in W49N25 a lab that had taken the GH2O of 13
    WORK parts off was one of the four that were to make GH next, and the
    three others still held the GH2O of the run before. The labs stood
    for 1,757 ticks with G and H loaded.)
  - **When it leaves**: the way to the nearest lab is measured 300 ticks
    before the end (1 tick a tile of road, 2 of plain). The upgrader takes
    no more energy once it has the walk, a quarter of it and
    `unboostMargin` (15) ticks plus 20 left, burns what it holds and goes;
    with energy still in hand it goes when only the walk and the margin
    are left. A lab is kept for it from then on, so two upgraders that end
    together go to two labs. In the simulator the trips of the live rooms
    are 1 to 38 ticks.
  - **Its successor** is spawned when it leaves, not when it dies. At RCL 8
    (`population.upgraderLead`, 20) even earlier: there the 15 energy a
    tick that are not burnt are lost, so the next upgrader starts spawning
    when the old one has as long left as the spawning (3 ticks a part),
    the way from the spawn to the controller, the lead and the old one's
    own way to the labs take. `upgraderLead: false` spawns it after the
    old one is gone, as before and as in the rooms below 8.
  - **A second look at the labs** (`boostAgain`, 50): an upgrader takes
    its boost fresh from the spawn, and what the lab did not hold at that
    moment it used to do without for its whole life (4 of 15 WORK parts
    boosted, with the next batch in the lab a hundred ticks later). One
    with unboosted WORK parts now looks again every 50 ticks while it has
    400 or more to live (`boostAgainTtl`); when a lab holds the boost for
    five of them, or for all that are left, it takes no more energy, burns
    what it holds, walks over and takes the boost. This is what puts the
    returned boost to work: without it the empire's stock of it grew by
    6,000 units more than before in 12,000 ticks of the simulator. It needs `unboost`: a
    creep that is no longer fresh uses a boost for less time, and without
    the half that comes back that costs more boost than it brings.
  - **What it is worth** (simulator, the whole empire, old script and new
    on the same snapshot; see *Comparing two scripts* in
    [tools/sim/README.md](../tools/sim/README.md)): after 12,000 ticks 4.4
    to 8.3% more control points in seven pairs of runs (three snapshots of
    the live empire taken within two hours, three settings of the clock),
    after 24,000 ticks 8.0 to 9.6% in three pairs, where runs of one
    script lie within 2% of each other. Over those 24,000 ticks 40% of
    the upgraders' WORK parts carry a boost instead of 27% (in the rooms
    with labs 80% instead of 55%), from the same minerals; the rooms at
    RCL 8 make 18% more points, the other rooms with labs 15%. Each part
    alone after 12,000 ticks: the return 3.1%, the successor ahead of time
    1.5% (7% in the rooms at RCL 8), the second look without the return
    minus 1.3%; the second look on top of the other two adds one to two
    points in a hundred (it puts the returned boost on a creep sooner). With every
    room at RCL 8 the return and the successor gave 5.7%, on the snapshot
    of 2026-12-20 (45 labs instead of 57) 2.6%. It adds nothing in a room
    without labs, and twelve of the 22 rooms had none.
- **The focus room's other creeps** take a boost as well, see
  [Upgrade focus](#upgrade-focus): one lab holds the carry boost for haulers
  and the chemist, one the build and repair boost for workers.
- **Ready for war**: outside war the hub keeps one lab each of `readyBoosts`
  (`[]` by default; for example ATTACK, HEAL, TOUGH, RANGED_ATTACK) loaded
  with the strongest tier in stock, so soldiers can be boosted the moment
  `Memory.war.boost` comes on. Five labs stay on the reactions; with fewer
  than six none is kept loaded.
- **Soldiers**: `Memory.war.boost = true` stops the hub's reactions (the
  lab rooms go on with theirs) and loads one
  boost per lab in the order of `warBoosts` (ATTACK, HEAL, TOUGH,
  RANGED_ATTACK, MOVE), each time the strongest tier in stock, the labs
  easiest to reach first; labs left over hold a second load of
  `warBoostsTwice`. Soldiers spawned in the hub take them before they leave
  (⚗️) and wait up to 150 ticks for a lab that is being loaded; soldiers of
  other rooms do not come for them.
  `delete Memory.war.boost` puts the labs back to work.
- **Chemist**: a room gets one `chemist` (CARRY/MOVE, priority 420) while
  labs or a factory need loading, or more than `chemistAt` (3000) units
  wait to be carried; a bigger one (800 a load) for tens of thousands, the
  biggest (1600) while a power spawn burns power or a nuker takes its 300k
  of energy, and in a hub with six labs or more for any lab work (its
  labs stand far from the storage at the armory). A room keeps its
  chemist through a run of its labs as well, when there is nothing to
  carry until the run ends, and spawns it at priority 518 then: before
  upgraders, claimers and a power bank team. The next one is spawned
  while the old one still has the time its body takes at the spawn plus
  30 ticks to live. (On 2026-12-23 the hub's chemist died of old age in
  the middle of a run, the next one waited behind eight bank haulers and
  ten labs stood for 430 ticks; in the simulator the hub alone makes
  6,000 G in 4,000 ticks instead of 3,950.) While
  `Memory.war.boost` is on the hub keeps `warChemists` (3) full-size ones
  (priority above soldiers), replaced 100 ticks before they die. Two
  chemists can carry the same resource from the same store at once when
  it goes to different places.

### Lab rooms

A boosted WORK part upgrades more for the same energy: GH +50%, GH2O +80%,
XGH2O +100%, for 30 units of the compound and 20 energy per part, once in
the creep's life. Every room of ours burns all the energy it gets, so the
boost is the one thing that makes a room upgrade faster without more
energy. The hub's labs are too few to make it for everybody, and with an
[armory](#armory) they make war boosts instead, so the rooms that upgrade
most make it themselves, for themselves and for the rooms that have one lab
to put it on with. Nothing has to be typed.

1. **Which rooms**: `labRooms` (12) of them, level 7 (a level that allows
   `labsFrom`, six, labs) with a storage and a
   terminal, the ones that upgrade most. That is measured: the progress of
   every controller over `upgradeWindow` (3000) ticks, kept in
   `Memory.rooms.ROOM.upg.rate`, so the first rooms are picked 3000 ticks
   after the script starts counting (`Labs: W46N28 (upgrading 24.6 a tick)
   builds 6 labs, makes GH2O and boosts its upgraders`).
   Only `labRoomsAtOnce` (3) build their labs at the same time; the next
   one is picked when one of those has all of its labs. The list is
   `Memory.empire.labRooms` and can be edited: a room put there by hand
   becomes a lab room (level 6 gets three labs), a room taken off gets
   nothing more (its labs stay and use up what the room holds). A room in
   which the planner finds no place
   for labs near the storage is taken off again. A lab room that reaches
   RCL 8 stays on the list but no longer counts, so a room below 8 is picked
   in its place; the one at 8 keeps 1,500 (`supplyLow`) of the boost for its
   own upgrader (15 WORK take 450 a life, and at 8 the boost is the only way
   to more points than 15 a tick) and its terminal sends the rest of what it
   makes to the hub, which gives it to the others. The room of the
   [upgrade focus](#upgrade-focus) is a lab room in any case, and while a
   focus is on no other room is picked: their energy goes to that room.
2. **Building**: `roomLabs` (10) labs (six at level 7, the others at 8), one
   site at a time, 50,000 energy each. While one is being built the room upgrades with `roomLabsWork` (4)
   WORK parts plus one per 20,000 in the storage, so the six labs stand
   within a day instead of a week (about 4,500 ticks a lab in the rooms the
   simulator picked). The first lab already boosts with what the hub sends.
3. **Making the boost**: with three labs or more the room makes
   `roomGoals` (`[{ res: 'GH2O', keep: 600 }]`), the same way the hub
   works: two reagent labs, the others react, a spare lab keeps the boost
   loaded for the upgraders. With that in stock the labs go on, up to
   `idleKeep` (6,000) of it, for the rooms that make none, until the empire
   holds `boostMax` (90,000) of a boost. **While boost is short they stop at
   GH** (`cheapBoost`): a GH takes 10 ticks a lab and gives +50%, making a
   GH2O of it takes 15 more for the other 30. Short means that more than
   `cheapBare` (30%) of our upgraders' WORK parts carry no boost and the
   empire holds less than `cheapStock` (18,000, and once it has begun 27,000)
   of all of them together; the log says `Boost is short: the lab rooms make
   GH (131 of 342 WORK without)` and, once half of that is made up, `Boost is
   there for all: the lab rooms make GH2O`. From GH that is about 0.45 a tick
   with six labs, from base minerals about 0.25 (GH2O = GH + OH, GH = G + H,
   G = ZK + UL: one each of Z, K, U, L and O and two H).
4. **Supply** (every 20 ticks): a lab room that holds less than
   `supplyLow` (1500) of something its labs need gets it topped up to
   `supply` (3000) by terminal (500 and 1500 until 2027-01-01: the labs
   stood waiting for the next delivery). A compound stands in for its reagents while
   somebody can send it, so the hub's GH goes first and the base minerals
   follow when that is used up. The hub gives what it holds beyond
   `supplyFloor` (10,000), any other room what it has `supply` to spare of
   (a mining room its mineral, a room the hub's overflow went to); of
   ghodium and the upgrade boosts the hub keeps only `supply`. A giver
   that does not have it in its terminal has it carried there first
   (`Shipped: W46N29>W46N28 GH 1500`). A lab room keeps twice `supply` of
   each of those resources: its terminal does not send them to the hub.
   Sending costs energy, so the hub's terminal is kept at `feeEnergy`
   (3000); with none in it nothing is sent and no upgrader gets a boost.
   **A base mineral that is short comes out of the compounds** (`unbind`):
   the room is sent a compound of `reverse` that holds it, of those the empire
   has more than `unbindKeep` (3,000) of, and breaks it up itself. On
   2026-12-31 417,000 H lay bound in ZH, UH, LH and KH while H was bought at
   420 Cr.
5. **Chemist**: a lab room gets one while its labs need loading or
   emptying, like the hub; with `bigChemist` (6) labs or more it carries 800
   a load instead of 400.
6. **With the upgrade focus on**, the lab rooms that give to the focus
   keep none of the boost they make: it goes to the room of the focus,
   which burns it. That room takes its boosts 5000 at a time (the upgrade
   boost, and the carry and build boosts of its haulers and workers once it
   has five labs) and keeps all of them.
7. **Every other room** of level 6 or more with a storage and a terminal
   builds one lab (`oneLab`) and gets the finished boost by terminal: one lab
   is enough to put it on its upgraders and, with nothing to react, to take
   it off again at the end of their lives. Six would cost it 300,000 energy,
   and the lab rooms' own work no more than half of the time. With the
   energy for minerals of the [market](#minerals-for-the-upgrade-boost) this
   was the largest single gain of the rebuild of 2027-01-01: +23% control
   points in the simulator (ticks 40,000 to 60,000, the whole empire, old
   script and new on the same snapshot).

What it was worth on 2026-12-07: an upgrader with 19 WORK takes 570 GH2O and then makes
34 progress a tick out of 19 energy for its whole life. What limits it is
ghodium: every unit of the boost takes one Z, K, U and L, and on 2026-12-07
our rooms mined about 1.4 Z a tick (one room; 2.8 K, 3.5 L, 5.6 U). That
keeps about 70 WORK parts boosted for good: +56 progress a tick, a fifth
more than the whole empire made that day. The 43,000 GH the hub can spare
come first and boost every upgrader of the six rooms for about a day.
More Z means more boost, up to +80% for a room. The [market](#market) buys
it when told to: `Memory.empire.market.buy = { Z: { price: 30, stock:
60000 } }` keeps the empire at 60,000 Z by buying what the labs use beyond
what is mined (the price is the most you want to pay). Before that, the
compounds we hold are broken up (see Labs): 42,850 GO in the hub gave the
lab rooms ghodium at about 2.8 a tick in the simulator, and ZH, KH, UH and
LH give the Z, K, U and L for more. The same goes for
any other reagent, and for finished `GH2O` or `XGH2O`, which the lab rooms
then take from the hub without waiting for their own labs.

The cost: 300,000 energy a room for six labs, which is what such a room
upgrades in half a day, and it comes first. In the simulator (the whole empire from the
snapshot of 2026-12-07, 30,000 ticks, about a day of play) six rooms were
picked at tick 3000, three had their six labs at the end and 21 labs stood
in all. The boosts had added 630,000 progress by then and the labs had
taken 1.1M energy, so the empire upgraded 4.6% less over that day than
without lab rooms (8.52M against 8.93M). From then on the three finished
rooms make about 55 progress a tick more than before, which pays for the
other three within the second day; after that it is all gain. `roomLabs: 0`
in `config.js` turns the whole thing off (labs already built stay and are
no longer used); `labRooms: 0` only stops the picking.

```js
Memory.empire.labRooms                               // ['W46N28', 'W47N24', ...]: the lab rooms
Object.keys(Memory.rooms).filter(n => Memory.rooms[n].upg).map(n => n + ' ' + Memory.rooms[n].upg.rate)   // measured upgrading, progress a tick (undefined: first window not over)
Memory.empire.labRooms.push('W48N27')                // one more, by hand (it starts building labs)
Memory.empire.labRooms = Memory.empire.labRooms.filter(r => r !== 'W48N27')   // no longer a lab room
Memory.empire.roomGoals = [{ res: 'XGH2O', keep: 1500 }]   // what their labs make (needs X; replaces config.industry.roomGoals)
delete Memory.empire.roomGoals
Memory.rooms.W46N28.labs                             // { a, b, job: { p, a, b, left }, mode }: what its labs are doing
_.filter(Game.creeps, c => c.memory.role === 'upgrader').map(c => c.name + ' ' + c.body.filter(p => p.boost).length + '/' + c.getActiveBodyparts(WORK))   // boosted WORK parts per upgrader
```

### Upgrading faster, step by step

Every room burns all the energy it gets, so more progress comes from the
boost, and what limits the boost is the minerals: a unit of GH2O takes one
each of Z, K, U, L and O and two H, and is worth about 40 progress (30 units
keep one WORK part at +80% for 1500 ticks, and 15 of them come back at the
end, see *Half of the boost comes back* under [Labs](#labs)). Since 2027-01-01
all of this runs by itself: the labs, which rooms have them, the
[buying of the minerals](#minerals-for-the-upgrade-boost) and the energy sold
for it. What is left for you is to look whether it works, and to give it
credits.

1. **See that the boosts arrive.** An upgrader takes one fresh from the
   spawn and looks at the labs again every 50 ticks (`boostAgain`), so a
   change shows within a few hundred ticks. Half of each boost comes back
   when the upgrader ends at a lab (`unboost`, see [Labs](#labs)); the
   summary line counts them (`unboosted=CREEPS/UNITS`). The hub's
   terminal has to hold energy to send anything (see Supply under
   [Lab rooms](#lab-rooms)).

   ```js
   _.filter(Game.creeps, c => c.memory.role === 'upgrader').map(c => c.name + ' ' + c.body.filter(p => p.boost).length + '/' + c.getActiveBodyparts(WORK))   // boosted WORK parts per upgrader
   Game.rooms.W46N29.terminal.store.energy                    // the hub's terminal: about 3000
   ```

2. **See that the minerals come.** The six base minerals of the boost are
   bought while the empire holds less of them than `config.market.growth.list`
   says, the one that runs out first before the others, for 1.25 times their
   usual price at most. An entry of your own in `Memory.empire.market.buy`
   comes before that list, with your cap: a cap below what the others pay
   means that nothing is bought of it.

   ```js
   Game.market.getHistory('K').slice(-7).map(d => d.date + ' ' + d.avgPrice + ' x' + d.volume)   // the going price
   Game.market.credits - Memory.empire.market.keep - 50000    // credits the script may spend on buying
   Memory.empire.market.buy                                   // your own list: { Z: { price: 30, stock: 60000 } }
   delete Memory.empire.market.buy.Z                          // Z by the script's own list again
   ```

3. **Free credits** if the second line of step 2 shows too little (the log
   then says `Market: Z is not bought: N Cr to spend above
   Memory.empire.market.keep`). With `keep` at 0 there is nothing to free:
   below 3M credits the script sells energy for the minerals.

   ```js
   Memory.empire.market.keep = Math.max(0, Game.market.credits - 1000000)   // up to 950,000 of the present balance may be spent
   ```

4. **More lab rooms** than the twelve: only when the labs are what is
   short, not the minerals (in the simulator the labs of the lab rooms work
   about half of the time). Rooms of level 7, the ones that upgrade most.

   ```js
   _.sortBy(Object.keys(Memory.rooms).filter(n => Memory.rooms[n].upg && !_.includes(Memory.empire.labRooms, n)), n => -Memory.rooms[n].upg.rate).map(n => n + ' ' + Memory.rooms[n].upg.rate)   // candidates, the best first
   Memory.empire.labRooms.push('W48N27')
   ```

What does not make the empire faster: `Memory.empire.focus` gets one room
to level 8 sooner, not more progress in all (the energy pays for its way
there); `roomGoals` of `XGH2O` gives +100% instead of +80%, but
its reaction takes 80 ticks, and six labs make a quarter of what a room's
upgraders take.

### Armory

A room setting of the hub, meant to be temporary: all its labs stand
together at a spot you choose and make war boosts. Put by the way in, the
soldiers of other rooms are boosted there instead of deep in the base.

```js
Memory.rooms.W46N29.armory = { x: 25, y: 10 }   // the hub only; x and y between 3 and 46
delete Memory.rooms.W46N29.armory               // back to normal; the labs stay where they are
```

- **Where**: ten labs on a 4x4 square as near the spot as the ground allows
  (its middle within 6 tiles): the two reagent labs in the middle, the other
  eight around them within range 2 of both. The corners and the other two
  middle tiles stay open and nothing else is built on them, so every lab can
  be reached (war boosts go to the outer eight). Lab tiles hold nothing but roads, lie off the perimeter and
  keep clear of spawns, sources, the mineral, the controller and the tiles
  beside containers and links. The planner's next pass (every 100 ticks)
  logs `W46N29: armory of 10 labs planned on 23,8-26,11 (reagent labs 24,9
  and 25,10); the 8 lab(s) elsewhere are emptied and replaced one at a
  time`, or warns that there is no room for it (the labs then stay).
- **Moving**: free lab slots are built at the armory first; a lab site
  elsewhere is cancelled. Once every lab the RCL allows stands, one lab
  elsewhere is picked (the reagent labs last), the chemist empties it, the
  planner removes it (`armory: removed the emptied lab at 35,25 for one at
  25,10 (7 left elsewhere)`; energy left in it lies in the ruin for the
  haulers) and its slot goes to the next lab at the armory. The others keep
  working meanwhile. While a site waits and storage holds 50k energy,
  workers are built at full size (12 WORK): the walk from the storage is
  most of their trip.
- **What the labs make**: `upgradeGoals` first (ghodium and GH for the lab
  rooms), then `armoryGoals` instead of `goals`: the strongest
  tier for TOUGH, HEAL, ATTACK, RANGED_ATTACK and MOVE (XGHO2, XLHO2,
  XUH2O, XKHO2, XZHO2), 5000 of each first, then 20000 of each, reagents
  first as usual. `Memory.rooms.W46N29.armory.goals = [{ res, keep }]`
  replaces the list; `Memory.empire.labGoals` does not count while the
  armory is set. XGHO2 is the slowest (150 ticks for 5 units in a lab):
  seven output labs make about 1400 in 6000 ticks.
- **Soldiers**: see [Boosted soldiers](#boosted-soldiers-memorywarboost); a soldier waiting
  for a lab that is being loaded waits within 5 tiles of the spot and 2 or
  more from every lab, instead of at the idle spot of the base. Waiting
  beside a lab, soldiers held all three tiles that reach a middle lab while
  the chemist carrying its refill stood outside.
- **Deleted**: nothing more is moved (labs already at the armory stay, and
  so do those still elsewhere), the labs make `goals` again after the run
  in progress, workers are sized as before.

In the simulator (W46N29, snapshot of 2026-12-04, armory at 25,10) the
eight labs by the storage were gone after 15,400 ticks and all ten stood at
the armory after 17,500: 500k energy of building, most of it from the
factory's batteries; storage energy went down to 50k and the labs made
XGHO2 throughout, apart from a pause of a few hundred ticks when the
reagent labs changed sides. Soldiers of W46N31 came in by the highway and
the north gate, took their boosts at the armory and went home.

### Factory

At RCL7 the hub builds a factory once the empire holds `factoryMin` (5000)
batteries. It opens 50 batteries into 500 energy every 10 ticks; the chemist
feeds it and carries the energy to storage. With the storage full the energy
goes to the terminal while that holds less than `terminal.keep` (in the
[focus room](#upgrade-focus) always: it is burned from there); otherwise it
stays in the factory, which stops when it is full.

### Console

```js
Memory.empire.hub                                   // the hub room; assign another owned room to move it
Memory.rooms.W46N29.labs                            // { a, b, job: { p, a, b, left }, mode }
Memory.empire.labGoals = [{ res: 'GH2O', keep: 3000 }]   // what the hub's labs make (replaces config.industry.goals)
delete Memory.empire.labGoals
Memory.empire.upgradeGoals = []                     // the hub goes straight to its goals or the armory's (replaces config.industry.upgradeGoals)
delete Memory.empire.upgradeGoals
Memory.empire.labRooms                              // the rooms with labs of their own (see Lab rooms)
Memory.empire.roomGoals = [{ res: 'GH2O', keep: 1500 }]  // what their labs make (replaces config.industry.roomGoals)
Memory.war.boost = true                             // the hub's labs hold war boosts, its soldiers take them before they leave
Memory.war = { boost: true, muster: true, gather: true, rally: 'W46N30', target: 'W1N1' }   // boost, gather, march
Memory.rooms.W46N29.armory = { x: 25, y: 10 }       // all labs of the hub at that spot, making war boosts (see Armory)
Memory.rooms.W46N29.armory.goals = [{ res: 'XGHO2', keep: 30000 }]   // what the armory makes (replaces armoryGoals)
delete Memory.rooms.W46N29.armory                   // the labs stay, nothing more is moved, they make `goals` again
delete Memory.rooms.W46N27.noDeposit                // try again to gather leftovers in the storage a player left
```

### Settings (`config.industry`)

| Key | Default | |
|---|---|---|
| `enabled` | true | off: no mining, shipping, reactions or factory work |
| `mineralCap`, `roomStock` | 60000, 30000 | a mineral is mined while the empire and the room hold less |
| `minEnergy`, `minerEnergy` | 0, 1500 | storage energy before a mineral miner is spawned (5000 before 2026-12-20); energy for its body |
| `shortBelow`, `shortCalm` | 30000, 300 | below this much in the empire a mineral is mined without `minEnergy`; no mineral is mined in a room whose spawn waited for energy for a miner or hauler in the last `shortCalm` ticks |
| `hubCap`, `batteryCap` | 60000, 300000 | what the hub takes of each resource, and of batteries |
| `hubMax` | 800000 | what the hub's storage holds of everything but energy; above it the largest piles go back out |
| `terminalMax`, `batch`, `feeEnergy` | 100000, 5000, 3000 | non-energy in a terminal away from the hub; largest shipment; energy kept for fees |
| `chemistAt` | 3000 | units waiting inside a room before it gets a chemist |
| `labBatch`, `labMin` | 2000, 200 | product per reaction run at least; reagent stock a reaction needs |
| `labRun`, `reagentLow` | 1000, 1000 | ticks of the product labs' work one run is sized for (3000 units at most); a reagent lab is refilled below this |
| `goals` | `[{ res: 'GH', keep: 3000 }]` | what the hub's labs make |
| `upgradeGoals` | `[{ res: 'G', keep: 5000 }, { res: 'GH', keep: 20000 }]` | what the hub makes before `goals` or the armory's |
| `reverse` | GO, ZH, ZO, KH, KO, UH, UO, LH, LO | compounds broken back into their reagents when a reaction lacks one (`[]`: never) |
| `labRooms`, `labRoomsAtOnce`, `labsFrom` | 12, 3, 6 | [lab rooms](#lab-rooms) below RCL 8 picked automatically (0: only those on `Memory.empire.labRooms`); how many build their labs at the same time; labs (not levels) a room's level has to allow before it is picked |
| `oneLab` | true | every other room of level 6 or more builds one lab and gets the finished boost by terminal |
| `upgradeWindow` | 3000 | ticks over which the upgrading of a room is measured before it can be picked |
| `roomLabs`, `roomLabsWork` | 10, 4 | labs in a lab room (0: no labs away from the hub); WORK parts of upgrading it keeps while one is being built |
| `roomGoals` | `[{ res: 'GH2O', keep: 600 }]` | what the lab rooms' labs make |
| `cheapBoost`, `cheapGoals`, `cheapBare`, `cheapStock` | true, `[{ res: 'GH', keep: 1500 }]`, 0.3, 18000 | what they make instead while more than this share of the upgraders' WORK parts is without boost and the empire holds less than this of the upgrade boosts together |
| `idleKeep`, `boostMax` | 6000, 90000 | a lab room whose goals are met goes on up to this much of the boost, for the other rooms; none is made while the empire holds the second number of it |
| `bigChemist` | 6 | from this many labs on a room's chemist carries 800 a load (0: never) |
| `unbind`, `unbindKeep` | true, 3000 | a lab room short of a base mineral is sent a compound of `reverse` and breaks it up; what the empire keeps of each such compound |
| `supply`, `supplyLow`, `supplyFloor` | 3000, 1500, 10000 | a reagent is topped up to the first when a lab room holds less than the second; what the hub keeps of everything it gives (of ghodium and the upgrade boosts only `supply`) |
| `unboost` | true | a boosted upgrader gives half of its boost back at a lab before it dies (see [Labs](#labs)) |
| `unboostLabs` | `'idle'` | labs that take boosts off: `'free'` only those that never react, `'idle'` also a reacting lab while the room has nothing to react, `'any'` any lab (costs as much lab time as making the boost) |
| `unboostMargin` | 15 | ticks the upgrader keeps in hand on top of the walk to the lab and a quarter of it |
| `boostAgain` | 50 | ticks between two looks at the labs of an upgrader with unboosted WORK parts (it goes when a lab holds the boost for five of them); 0: it takes a boost fresh from the spawn only. Works only with `unboost` |
| `boostAgainTtl` | 400 | ticks to live below which an upgrader no longer goes back for a boost |
| `armoryGoals` | XGHO2, XLHO2, XUH2O, XKHO2, XZHO2: 5000 each, then 20000 each | what the labs make while the hub has an [armory](#armory) |
| `warBoosts` | ATTACK, HEAL, TOUGH, RANGED_ATTACK, MOVE | boost per lab in war |
| `warBoostsTwice` | MOVE, ATTACK, TOUGH, HEAL, RANGED_ATTACK | in war, the boosts that labs left over hold a second load of |
| `warChemists` | 3 | chemists the hub keeps while `Memory.war.boost` is on |
| `readyBoosts` | `[]` | boosts the hub keeps loaded in one lab each outside war (from six labs), e.g. ATTACK, HEAL, TOUGH, RANGED_ATTACK |
| `porters`, `porterRange` | 3; 3 | porters emptying another player's stores in a room with no store of ours; how far (rooms by road) they carry it |
| `salvage`, `salvageRange` | true; 5 | empty stores of players who left in rooms nobody holds; how far from a base (rooms by road around towers) |
| `salvageMin`, `salvageEnergyMin` | 2000; 10000 | units in a room before porters go; energy pile in one store worth taking |
| `salvageRooms`, `salvageScout`, `salvageStale` | 3; 20000; 40000 | rooms emptied at once; ticks between scouting a room around a base; intel older than this sends no porters |
| `factoryMin` | 5000 | batteries in the empire before a factory is built |

## Nukers

Automatic, nothing to switch on (`config.nuker.enabled = false` turns it all off).
Only the hub builds one (`config.nuker.rooms: 'hub'`, since 2026-12-20); a
room that has a nuker already keeps it loaded, and `rooms: 'all'` gives one
to every room at RCL 8 again. Each costs 400k energy and 5000 G, and a room
saving for one upgrades with 3 WORK instead of 15: W51N26 put 3 a tick into
GCL for days while it saved.

- **Building**: a nuker room at RCL 8 that holds `buildEnergy` (150k) of energy in
  its storage and terminal together places a nuker 2 to 8 tiles from the
  storage. It costs 100k energy to build; workers build every other site
  first (ramparts included), so it goes up when nothing else is waiting.
  With the storage under 50k they take the energy from the terminal (down to
  its usual reserve, `terminal.keep`).
- **Saving**: from the moment a nuker room at RCL 8 has no nuker until the nuker
  holds its 300k, the room puts nothing but 3 WORK into its controller
  (which gains no level any more) and its workers stand by instead of
  upgrading when they have nothing to build or mend.
- **Ghodium**: each nuker takes 5000 G, and that counts from the moment its
  construction site stands, so the G is there when the nuker is. A nuker
  room keeps the G it has for
  its own nuker instead of shipping it to the hub; what it still lacks the
  hub's terminal sends (every 20 ticks, `Nuker: W46N29 sent 1400 G to ...`
  in the console). While any nuker lacks G the hub's labs make G first (from
  ZK and UL, which they make from Z, K, U and L), and G kept for nukers is
  not used up in other reactions (GH, the war boosts). The hub's own nuker
  is loaded from its storage.
- **Energy**: a chemist carries energy into the nuker from the terminal
  (all but `fundKeep`, 10k) and from what the storage holds above
  `fillAbove` (50k), not while a tower
  is under 70% or armed hostiles are in the room. 300k is more than a room
  at RCL 8 puts aside in weeks, so the other rooms help (`fund`): while a
  nuker stands and lacks energy, every other terminal sends what it holds
  above `fundKeep`, the nearest first (`Nuker: W49N31 sent 27311 energy to
  W46N29 (its nuker still lacks 300000)`). That is energy that lies idle:
  haulers leave a terminal's reserve alone, and it is filled up again only
  by rooms with more than 100k in the storage. It is also what a low-energy
  muster (`Memory.war.cheap`) spends, so after a nuker is loaded there is
  less of that until rich rooms have refilled their terminals; `fund: false`
  or a higher `fundKeep` keeps it. Not while an upgrade focus is on: then
  the terminals' energy goes to that room. A donor of the [upgrade
  focus](#upgrade-focus) with a nuker to save for, to build or to load
  gives nothing to the focus room meanwhile, from its storage or its
  terminal (`beforeFocus`). With `beforeFocus: false` the donor gives
  first, so its nuker is only built and filled once the focus has ended.
- **Before the power spawn**: a room builds and loads its nuker first; its
  power spawn is built and burns power afterwards (`config.power.afterNuker`,
  see [Power](#power)). The nuker is a job that ends, burning power never does.
- **How long**: in the simulator, with the whole empire of 2026-12-07
  loaded, W46N29 (64k in the storage, 136k in the terminal, 1400 G) had its
  nuker built after 2,700 ticks, 200k of energy in it after 6,000, all the
  ghodium after 9,600 and 270k after 12,000. The first 180k came from nine
  terminals at once; the last 70k come at the 8 a tick the room makes to
  spare. Lowering `fundKeep` to 5000 and `fillAbove` to 30000 brings about
  65k more at once.
- **Armed**: once a nuker holds 300k energy and 5000 G the console says
  `W46N29: nuker armed (300k energy, 5000 G), ready to launch (id ...)` and a
  notification is mailed. After a launch it is refilled the same way.

Launching is never automatic. From the console (a nuke lands 50,000 ticks
later, anywhere within 10 rooms; the nuker then has a 100,000-tick cooldown):

```js
// Every nuker of ours, what it holds and its cooldown
_.filter(Game.structures, s => s.structureType === 'nuker').map(n => n.room.name + ' ' + n.id + ' ' + n.store.energy + 'e ' + n.store.G + 'G cooldown=' + n.cooldown)

// Launch the nuker of W46N29 at tile 25,25 of W42N29 (0 = OK)
Game.rooms.W46N29.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_NUKER } })[0].launchNuke(new RoomPosition(25, 25, 'W42N29'))
```

### Settings (`config.nuker`)

| Key | Default | |
|---|---|---|
| `enabled` | true | off: no nuker is placed, loaded or sent G |
| `rooms` | `'hub'` | `'hub'`: the hub and any room that has a nuker already; `'all'`: every room at RCL 8 |
| `buildEnergy` | 150000 | energy in storage and terminal before the planner places the nuker |
| `fillAbove` | 50000 | storage energy never loaded into the nuker |
| `fund`, `fundKeep`, `fundMin` | true, 10000, 2000 | terminals send a nuker that lacks energy what they hold above `fundKeep` (its own room's terminal keeps the same), in shipments of `fundMin` or more |
| `beforeFocus` | true | a donor of the upgrade focus fills its nuker before it gives |

## Keeper mining

`keeper.js`. Automatic: a source keeper room next to one of ours is worked
by a killer and miners. Its three sources (4,000 each, 40 energy a tick)
are mined all the time (`sources`, since 2026-12-23). Its mineral is mined
while the empire holds less than `startBelow` (50,000) of it, until it
holds `stopAbove` (60,000, the market sells above that). The first such
room was W46N24 (70,000 Z beside W47N24) on 2026-12-20, when the empire
held 7,000 Z.

- **Who works it**: a home of level 7 or more with
  5,400 energy capacity and 20,000 energy in storage when the mine starts:
  one mine at level 7, two at level 8 (`perHome`), `max` (2) in all, and the
  next one not before the last has all its creeps. Of the rooms in reach the
  one that brings most is taken (its sources, less the haulers for the way
  and the killer), and none that brings less than `minValue` (8) energy a
  tick. Its creeps are spawned by the home while that is less than
  `helpAbove` (60%) busy, and otherwise by the least busy of our rooms
  within `helpRange` (2) rooms by road: one far mine keeps 1.4 spawns at
  work, and in homes with two half of the haulers were missing.
  The first creep is a `keeperKiller` (19 RANGED_ATTACK, 6 HEAL, 25 MOVE, 5,600
  energy; 18 at 5,400), replaced before it dies (the walk to
  the farthest source and `spawnWait` ticks for a free spawn ahead of that).
- **The killer** shoots each keeper from three tiles off: a keeper (5,000
  hits) dies in under 30 ticks, and at that range it only reaches the
  killer with its 100 a tick of ranged attack, which the killer mostly
  heals. It keeps three tiles off while the keeper walks and never fights
  hand to hand. A lair makes its next keeper 300 ticks after the last is
  gone; with nobody to shoot the killer waits three tiles from the lair
  that is next, of the places that are worked. It also shoots NPC
  invaders, never another player's creeps.
- **The sources**: a `keeperMiner` each (10 WORK, 2 CARRY, 12 MOVE, 1,700
  energy; 7 WORK would empty a source in its 300 ticks, the rest makes up
  for the ticks a keeper keeps it away) on a container it builds beside
  the source and mends itself (a container in a room nobody owns loses
  5,000 hits every 100 ticks), and `keeperHauler`s (25 CARRY, 25 MOVE:
  1,250 a load, no roads there) that go to the container with the most
  waiting that no other hauler is on its way for, and bring full loads to
  the home's storage. Their number comes from the walk, from `srcShare` of
  each source's 4,000 and from what its keeper leaves (`srcHaulers` at
  most): W46N26, whose sources are 61, 55 and 84 ticks from W46N27's
  storage, takes five. They build a [road](#roads-to-the-mines) once the mine
  has all its creeps, and carry 1,500 a load on it with fewer MOVEs. Beside the container a hauler takes the pile on
  the miner's tile and the container's energy in the same tick (with a
  full container the miner spills 20 a tick, and a hauler that took the
  pile alone stood beside 2,000 for 40 ticks).
- **One source after the other** (`staged`, since 2027-01-01): the nearest
  first, the next one when the haulers of those before it are there. All of
  it at once took a home's whole store (13 haulers and 6 miners, 40,000
  energy), nobody could be replaced then, and 22,000 energy lay rotting in
  the mine. Until all are there the home's upgraders keep to `investWork` (5)
  WORK parts while its storage holds less than 60,000.
- **The number of haulers follows what waits at the sources**: every `srcTune`
  (500) ticks one more when there is more than `srcFull` (1,400) energy a
  source on average, one fewer below `srcIdle` (350).
- **What lies about a source** a hauler fetches before it goes to the
  container: a keeper that is shot leaves a fifth of its body, some 600
  energy (6 a tick for the room), in a tombstone for 250 ticks and on the
  ground after that, where it rots. Tombstones and piles of
  `srcGatherMin` (50) or more within `srcGather` (6) tiles of the miner's
  tile count as waiting at that source, and are fetched while the lair
  leaves the time for it.
- **An old hauler** makes no trip it would not come back from: at home
  with less of its life left than the way to a source and back (and
  `srcSpare`, 20 ticks) it takes a nearer source or is recycled, and in
  the mine it goes home with what it has when the walk back is all it
  has left. Three of five used to die in the mine with a full load.
- **While a keeper is about** the creeps of its source wait at the
  source's rest tile: the last tile of the way in that no keeper of the
  room reaches (`rest`: 6 tiles from every lair and from what each guards).
  A miner walks there `margin` (6) ticks and its walk before the lair
  makes the keeper, and nobody on the way to a source goes in with fewer
  than `enter` (20) ticks more to go. A hauler sent off with something
  aboard takes it home. The other keepers of the room are walked round:
  every path through a keeper room, of any creep of ours, keeps out of
  the four tiles round its lairs and what they guard where there is
  another way, and out of the three tiles round a keeper that is alive
  (`util.js`).
- **The mineral**: a `keeperMiner` (28 WORK, 4 CARRY, 16 MOVE) on the tile
  beside it hands each harvest to a `keeperHauler` (20 CARRY) next to it,
  which carries full loads home. Both step out into the home room while a
  keeper or invader is within 5 tiles of the miner's tile, while the lair
  is 25 ticks or less from making a keeper, and while the room is out of
  sight (no killer there).
- **NPC invaders** come for a room whose sources are harvested, about once
  per 100,000 energy (every 4,700 ticks in W46N26): two to five small
  creeps, shooters and healers, each boosted with a chance of a half. They
  live 1,500 ticks and stay in the room. The killer goes for them alone
  when their strongest healer heals no more than `killerOutheal` (0.7) of
  its damage (`killerDamage`, 180) and all of them together deal no more
  than `killerStands` (200) a tick: no boosted healer and at most one
  boosted shooter. It presses on to two tiles, since they step back from
  it, and shoots the one that is dead first under its shots and their
  healing (`deadIn`: boosted TOUGH takes 30% of the damage and is healed in
  full, so a shooter with a healer beside it may never die).
  A raid that is more than that sends everyone home (`mine.away`). The
  missing killers are spawned right after the home's own miners and haulers
  (`squadPriority`): two in all, or three (`squad`) when two would not do
  `squadMargin` (100) a tick more damage than the two best healers heal.
  They gather just inside the home room (`mine.rally`) and go in together
  (`mine.squad`; the log says so), the first holding at the entrance until
  the others are in. A fight that has lasted `squadStall` (100) ticks gets
  one more. A killer below `squadHurt` (40%) of its hits goes home to the
  towers; when those left are too few they all do, and go in once more with
  one killer more. After that, or when the raid is too strong for `squad`
  killers, it is waited out: until the
  last invader has died of age or a killer, which looks into the room from
  its edge every `peek` (100) ticks, finds it empty. The extra killers
  stay on and replace the first. Miners and haulers come
  back when the invaders are dead. A miner or hauler below `hurt` (70%) of
  its hits goes home to the towers first: with dead MOVE parts it does not
  get away from the next keeper.
- **A second killer stands by when a raid is due** (`raidReady`): the game
  sends one after about 100,000 energy dug (70 to 130%), so from 60,000 dug
  since the last one the home keeps two, up to `raidLate` (150,000: then no
  stronghold stands in the sector and no raid comes). A killer that is there
  when they come saves the 600 ticks the mine stood still while it was
  spawned, some 20,000 energy for its 5,600.
- **Two killers in the room** (at a handover, or after a raid) each wait at
  a lair of their own. Sent to the same one, the second stood beside the
  lair, and the keeper that came out killed it.
- **A stronghold** (an invader core in the room, with its towers and
  defenders) stops the mine and keeps the room skipped for 20,000 ticks;
  a scout's record of a core keeps it from starting.
- **When it stops**: the home cannot field a killer any more, or two
  killers died young (`maxLost`; the room is left alone for 20,000
  ticks). The mineral alone is left when it is exhausted (until it
  regrows) or the empire holds `stopAbove`; a mine without sources
  (`sources: false`, or none of them can be worked) stops with it. A
  source or mineral with no open tile beside it, no lair within 6 or a
  second lair within 8 is left alone. The creeps of a stopped mine go home
  and are recycled.
- **Which rooms**: keeper rooms that touch a home through an exit. The
  scouts' record of a keeper room (`Memory.empire.intel.ROOM.min`,
  `lairs`, `src`) says what is there; a room without that record gets a
  scout first.

In the simulator (6,000 ticks from the snapshot of 2026-12-23, W47N24 with
its remotes): 189,000 energy mined in W46N24, 33 a tick once the miners
stand, for about 15 a tick of creeps (the killer 3.7, three miners 3.4,
five haulers 8.3) and 2 of container repairs; W47N24 ended with 52,000
in its storage instead of 1,500 and upgraded 14% more. W46N26 from W46N27
(given the 20,000 it does not hold yet): 194,000 mined, and 95,000 more
built into its labs.
Raids (2026-12-28): W46N26 stood still for 1,500 ticks in four raids of
five, a quarter of the time. In the simulator 36 raids drawn by the game's
own odds, with random sides and times, were all won, on average 293 ticks
after they came in, and no killer was lost; the old script won 4 of the
same 36 within 700 ticks. Over 9,400 ticks with two raids (three draws) 317,000 to
333,000 energy came home instead of 216,000 to 276,000, and W46N27 ended
with 134,000 to 164,000 in its storage instead of 77,000 to 114,000, for two
more killers; W46N24 brought 248,000 instead of 203,000 in 7,000 ticks.
The mineral alone: 10,600 Z in 3,000 ticks for about 9 energy a tick.

Buying the same mineral on the market (`Memory.empire.market.buy`) also
counts toward `startBelow`, so the mineral is only dug while buying falls
short.

```js
Memory.empire.keeperMines                 // { W46N24: { from, t, dig, mineral, lair, spot, guard, src: [{ id, x, y, lair, spot, guard, rest, w, d }], at, lost, k } }: the mines worked now
Memory.empire.keeperSkip                  // { ROOM: tick }: rooms left alone until then
Memory.empire.keeper = false              // stop: the creeps go home and are recycled
delete Memory.empire.keeper
delete Memory.empire.keeperSkip.W46N24    // try a room again now
```

The summary line every 100 ticks shows `keeper=W46N24:Z+3src` while a mine
is worked (`Z`: its mineral is dug, `3src`: three of its sources).

### Settings (`config.keeper`)

| Key | Default | |
|---|---|---|
| `enabled` | true | off: no mines |
| `minRcl`, `killerEnergy`, `minEnergy` | 7, 5400, 20000 | a home: its level, energy capacity, storage energy to start |
| `killerDamage`, `killerOutheal`, `killerStands` | 180, 0.7, 200 | the killer's damage a tick; one killer takes NPC invaders whose best healer heals no more than this share of it and that deal no more than the third a tick; two take twice that |
| `squad`, `squadMargin` | 3, 100 | killers at most that go in together against more (1: everyone waits at home until the invaders are gone); fewer go when their damage a tick is this much more than the two best healers heal |
| `squadPriority` | 640 | spawn priority of the missing killer while a raid stands |
| `squadHurt` | 0.4 | a killer below this share of its hits goes home to the towers |
| `squadStall` | 100 | a squad's fight that has lasted this many ticks gets one more killer |
| `squadLeft`, `squadWait` | 500, 600 | no killers are spawned for a raid with fewer ticks than this to live; after gathering for this long a killer looks into the room again |
| `peek` | 100 | ticks between the killer's looks into a room it left to invaders |
| `sources` | true | mine the room's sources (off: the mineral only) |
| `srcWork` | 10 | WORK parts of a source's miner |
| `srcHaulers`, `srcShare`, `srcCorpse`, `srcHaulerEnergy` | 16, 0.8, 600, 2500 | energy haulers at most; the share of a source's 4,000 they are counted for, and what a shot keeper leaves; energy for each one's body |
| `srcGather`, `srcGatherMin` | 6, 50 | a hauler fetches tombstones and piles of this much energy this far around the miner's tile first (0: never) |
| `srcSpare` | 20 | a hauler makes no trip it is too old for: the walk and this many ticks (0: it dies with its load) |
| `srcMargin` | 1.15 | hauling capacity over what the round trips take |
| `srcTune`, `srcFull`, `srcIdle` | 500, 1400, 350 | ticks between two changes of the number of haulers by what waits at the sources (0: never); one more above the second, one fewer below the third, energy a source |
| `staged`, `investWork` | true, 5 | sources opened one after the other; WORK parts of the home's upgraders (below RCL 8) until the mine has its creeps |
| `raidReady`, `raidLate` | 60000, 150000 | energy dug since the last raid between which a second killer stands by (0: never) |
| `rest`, `margin`, `enter` | 6, 6, 20 | the rest tile is this far from every lair and what it guards; a miner leaves this many ticks (and its walk) before a keeper is made; nobody on the way goes in with fewer than this many more |
| `boxRepair`, `hurt` | 0.8, 0.7 | a miner mends its container below this share of its hits; a miner or hauler below this share of its own goes home to the towers |
| `startBelow`, `stopAbove` | 50000, 60000 | the empire's stock of the mineral at which it is dug and left |
| `max`, `perHome` | 2, `{ 7: 1, 8: 2 }` | mines at once; of a home at that level |
| `depth` | 1 | keeper rooms this many rooms out (2: also behind a highway, a remote or a mine of ours) |
| `startEvery`, `maxLoad`, `minValue` | 1500, 0.75, 8 | ticks between two new mines of a home; how busy the spawns that would build for it may be; energy a tick a mine has to bring |
| `helpRange`, `helpAbove`, `helpEnergy` | 2, 0.6, 3000 | rooms this near (by road) build creeps for a mine whose home's spawns are busier than the second (0: only the home), while they hold this much spawn energy |
| `lairReach`, `otherLair` | 6, 8 | the lair of a source or mineral at most this far from it; no other lair this close |
| `reach`, `leave` | 5, 25 | a keeper this close to the miner's tile stops the work there; the mineral's miner and hauler step out when the lair is this many ticks from a keeper |
| `priority` | 388 | the haulers' spawn priority; miners +1, killer +2 |
| `walk`, `spawnWait` | 60, 60 | ticks from the spawn to the mineral, for timing replacements; what a killer's replacement may wait for a free spawn |
| `haulers`, `haulerEnergy` | 1, 2000 | mineral haulers per mine; energy for each one's body |
| `oldAge`, `maxLost`, `skip` | 60, 2, 20000 | a killer dying with more ticks to live than this is lost; after this many the room is left alone for this long |

## Power

`power.js`. Automatic from the day a room is RCL 8: observers, bank teams,
the power spawn and the operator all start by themselves
(`config.power.enabled = false` turns everything off, `banks: false` and
`operator: false` the two halves that cost the most). The two console
switches are at the end of this section.

Power costs energy and brings none for a long time. A bank of 3000 power
costs about 40k energy to fetch and 150k to burn (50 a point). Global Power
Level n takes 1000 × n² power in all: 1000 for the first level, 4000 for
the second, 121000 for the eleventh, the one at which an operator can make
sources regenerate faster. Only energy the hub has to spare is spent on it.
On 2026-12-07 that was about 10 a tick (its storage grew by 2800 in 437
ticks with the room upgrading as usual), which burns one bank in 15000
ticks. To go faster the hub needs more energy than its two sources give.

### Looking for banks

Every RCL8 room builds an observer once its storage holds `observerEnergy`
(20000; it costs 8000), 3 to 10 tiles from the storage. Every `scanEvery`
(3) ticks it looks at the next highway room within `scanRange` (5) rooms,
round and round; a highway room one of our creeps stands in is read too.
A bank is logged once and kept in `Memory.empire.banks`:

```
Power bank in W47N30: 3000 power, 4989 ticks left, 8 tile(s) around it
```

### Breaking a bank

A bank has 2,000,000 hits, lives 5000 ticks, and returns half of every
hit to whoever dealt it. A team is sent when all of this holds:

- the bank has `bankMinPower` (2000) or more and no other player's
  fighters stand in its room;
- a base can do it: an RCL8 room (`bankMinRcl`) with `bankMinEnergy`
  (30000) in its storage, no hostiles, no war being mustered, at most
  `bankRange` (7) rooms away by a road that keeps out of other players'
  rooms, and the bank lives long enough for the spawning, the walk and the
  work plus `bankMargin` (300) ticks;
- the base sent its last team `bankEvery` (2500) ticks ago or longer
  (`Memory.empire.bankSent`; 10000 while the hub still burnt power);
- fewer than `bankRaids` (2) teams are out and less than `bankStock` (60000)
  power is in stock, what a team that is out will bring included.

The [market](#market) sells all the power that comes home
(`market.stocks.power` 0), at about 2,500 Cr a unit on 2026-12-23: a bank
of 5,000 pays twelve million credits for the 30,000 energy its team
costs, and those credits buy the minerals of the
[upgrade boost](#minerals-for-the-upgrade-boost). A highway room gets a bank
every 50,000 ticks (4,250 power on average): with 32 highway rooms within
five rooms of ours some eight a day of more than 3,000. In the simulator the
teams made 3.9% more control points (ticks 30,000 to 50,000). Until that day nothing was sold and no team went out: 6,117 power
stood above the old `bankStock` of 6,000 (the hub burns about 130 in 1,500
ticks), no RCL8 storage held the 60,000 a team needed, and the banks the
observers found were five rooms off.

```
Power bank W48N30 (5200 power, 4890 ticks left): W46N29 sends 3 pair(s), 3 room(s) away, about 1587 ticks, 30300 energy
Power bank W48N30: 805400 hits left, 5 hauler(s) set off from W46N29
Power bank W48N30: done
```

- **Pairs**: a `bankAttacker` (20 ATTACK, 20 MOVE at RCL8: 600 a tick, 300
  of it coming back) and a `bankHealer` (25 HEAL, 25 MOVE: 300 a tick), no
  boosts. Up to `bankTeams` (3) pairs, never more than there are free tiles
  around the bank: the fewest that break it in time, more when that lets
  one lifetime do. Three pairs break a bank in about 1100 ticks. The healer
  is spawned first, then its attacker (priority 514 to 516, above
  upgraders, below miners and haulers).
- **At the bank**: an attacker hits only with a healer beside it and more
  than 60% of its hits left; each healer stands by one attacker, beside it
  and off the bank's own tiles, and heals it every tick. Two healers that
  came to share an attacker part as soon as another one has nobody.
- **Replacements**: every 20 ticks the plan works out when the bank breaks
  with the creeps alive now (each pair until one of the two dies). Only
  when they do not get that far is another pair sent, early enough to
  arrive before the old one dies.
- **Haulers**: `bankHauler`s (25 CARRY, 25 MOVE: 1250 each, as many as the
  power needs) are spawned so that they arrive as the bank breaks
  (`haulerSlack` 50 ticks early) and wait 3 to 5 tiles off. The attackers
  leave the last hits (about 15 ticks' worth) standing until all the
  haulers but one are in the room, unless an attacker has under 150 ticks
  or the bank under 200 left: the ruin of a bank lasts 10 ticks, and power
  on the floor loses a thousandth every tick. The haulers empty the ruin,
  then the pile, and go home; power reaches the hub's storage, from
  another room through its terminal like every other resource.
- **Giving up**: a bank that decays first is logged (`decayed with N hits
  left`) and the team recycles at home; so it does when another player's
  fighters are found at the bank before ours got there.

In the simulator three pairs from W46N29 broke a bank of 5200 three rooms
away in 1500 ticks and all of it came home, for 43k energy.

### Burning power

**Off since 2027-01-01**: `processAbove` is 100,000,000, so the power is sold.
A unit burnt costs 50 energy and the 2,500 Cr it sells for, and the levels it
makes bring nothing for the controllers before the operator is at level 10
(PWR_REGEN_SOURCE: some 130,000 power more than we have). `processAbove: 60000`
with `bankStock: 8000` and `market.stocks.power: 4000` brings it back:

The hub builds a power spawn (100k) next to its storage once the storage
holds `spawnEnergy` (120000) and there is power in stock or a team is out
for some. A chemist keeps it loaded (before lab work: it burns 50 energy a
tick) and it processes 1 power and 50 energy every tick while

- the storage holds `processAbove` energy or more,
- no hostiles are in the room, no tower is under 70%, no war is mustered,
- the room's [nuker](#nukers) is built and holds its 300k energy
  (`afterNuker`; `false`: the power spawn first, the nuker with what is left).

The 100-tick summary shows `gpl=LEVEL+PERCENT%` once there is any.

### The operator

The first Global Power Level creates the power creep `operator1`; every
further level gives it one power, in the order of `operatorBuild`
(`Power: GPL 2, operator1 takes GENERATE_OPS 1 (0)`). With its first power
(GPL 2) it is spawned at the hub's power spawn, walks to the controller
once to enable powers in the room, and from then on:

- makes ops whenever it can (GENERATE_OPS; ops pay for the other powers);
  ops beyond 80% of what it carries go into the storage;
- OPERATE_TOWER on every tower while hostiles are in the room;
- OPERATE_EXTENSION (the extensions are filled straight from the storage)
  when they hold less than 60%;
- OPERATE_SPAWN on a spawning spawn while a war is mustered;
- REGEN_SOURCE on both sources (from creep level 10);
- OPERATE_LAB on the labs that are reacting;
- OPERATE_POWER on the power spawn, OPERATE_STORAGE when the storage has
  less than 100k room, OPERATE_CONTROLLER at RCL8 with 300k in storage;
- renews its life at the power spawn when it has `operatorRenew` (500)
  ticks left (it lives 5000; a death costs eight hours);
- waits beside the storage and steps aside for creeps it blocks.

A power creep you made by hand under another name is run the same way but
gets no levels. Enabling powers in a room also lets other players' power
creeps use theirs there.

### Console

```js
Memory.empire.banks                                   // banks known: power, hits, decay (the tick it is gone), free tiles, from (the base of its team), n (pairs)
Memory.empire.banks.W47N30.skip = Game.time + 5000    // leave that bank alone
delete Memory.empire.banks.W47N30.from                // with the line above: call the team back (its creeps recycle at home)
Memory.empire.noBanks = true                          // no new teams; one that is out finishes
delete Memory.empire.noBanks
Memory.empire.noBurn = true                           // the power spawn is not loaded any more; power waits in the storage
delete Memory.empire.noBurn
Game.gpl                                              // { level, progress, progressTotal }
Game.powerCreeps.operator1.powers                     // power id -> { level, cooldown }
_.filter(Game.creeps, c => c.memory.bank).map(c => c.name + ' ' + c.pos + ' ' + c.hits + '/' + c.hitsMax)   // a team on its way or at work
```

### Settings (`config.power`)

| Key | Default | |
|---|---|---|
| `enabled` | true | off: no observers, teams, power spawn or operator |
| `observerEnergy` | 20000 | storage energy before an RCL8 room places its observer |
| `scanRange`, `scanEvery` | 7, 3 | highway rooms this far from an observer are watched (10 at most); ticks between two looks |
| `banks` | true | off: banks are recorded, nobody is sent |
| `bankRange` | 7 | rooms by road from the base to the bank at most (4 until 2026-12-23, 5 until 2027-01-01) |
| `bankMinPower` | 2000 | smaller banks are left alone |
| `bankStock` | 60000 | no new team while this much power is in stock (the market sells it) |
| `bankMinEnergy` | 30000 | storage energy a base needs to send a team |
| `bankEvery` | 2500 | ticks between two teams from one base (0: no rest) |
| `bankMinRcl` | 8 | bases are RCL8 rooms; 7 lets RCL7 rooms in (pairs of 14 ATTACK and 18 HEAL, replacements needed, a healer takes nearly all the extensions hold) |
| `bankTeams`, `bankRaids` | 3, 2 | pairs at one bank at most; banks worked at the same time |
| `bankMargin`, `haulerSlack` | 300, 50 | ticks of the bank's life the plan leaves unused; ticks the haulers are sent ahead |
| `spawnEnergy` | 120000 | storage energy before the hub places its power spawn |
| `processAbove` | 100000000 | storage energy above which power is burnt (60000 until 2027-01-01; so high means never) |
| `afterNuker` | true | a room builds and loads its nuker before its power spawn |
| `operator` | true | off: no power creep is created or given powers (yours are still run) |
| `operatorRenew` | 500 | ticks of life left at which it walks to the power spawn |
| `operatorBuild` | GENERATE_OPS, OPERATE_LAB, GENERATE_OPS, OPERATE_LAB, OPERATE_EXTENSION, ... | the 25 powers in the order they are taken; one the creep's level does not allow yet is passed over until it does. OPERATE_LAB is second: a lab under it makes 7 a reaction instead of 5 |

## Market

`market.js`. Selling starts by itself, and so does [growth](#growth-credits-and-pixels-into-gcl):
the account's pixels are sold and the credits go into the
[minerals of the upgrade boost](#minerals-for-the-upgrade-boost), and into
energy when there are plenty. Anything else is bought only when you list it in
`Memory.empire.market.buy`, each with a price cap
(`config.market.enabled = false` turns all of it off; the console switches
are at the end of this section). A few resources are looked at every 20
ticks, so a change shows within a few hundred ticks, not at once.

### What is sold

The seven base minerals and the first-tier boosts (`UH`, `UO`, `KH`, `KO`,
`LH`, `LO`, `ZH`, `ZO`), and of each only what the whole empire holds
beyond `config.market.stock` (60,000, the amount the hub takes).
`config.market.stocks` names other amounts: 600,000 of H and of the compounds
that hold it or another mineral of the boost (`UH`, `KH`, `LH`, `ZH`, `LO`,
`KO`: the labs [break them up](#lab-rooms)), 100,000 of O and of L. 217,000 H
had been sold by 2026-12-23, when the empire held 19,700 and its H rooms were
mined out. X, which the boost does not take, is sold above 5,000, and all
power (see [Breaking a bank](#breaking-a-bank)). Energy, ops, batteries, ghodium,
`GH`, `GO`, `OH`, `ZK`, `UL` and every second- and third-tier boost are
never sold unless you name a stock for them
(`Memory.empire.market.stock = { XUH2O: 30000 }` sells XUH2O above
30,000; a stock named there wins over `stocks`).

The surplus is sold where it lies: the rooms that hold the most first, the
hub last. A room offers three resources at a time; haulers and the chemist
keep up to 10,000 of each waiting in its terminal.

### At what price

The script reads the 14-day history of the resource
(`Game.market.getHistory`) and takes the volume-weighted average of the
last 7 days as its usual price. A resource of which fewer than 5,000 units
changed hands in those days has no usual price and is not sold, unless you
give one (`Memory.empire.market.min = { ZO: 40 }`).

- **A buy order of another player** is taken when it pays at least 85% of
  the usual price after the energy for the way (valued at the usual price
  of energy) and the way costs no more than a quarter of the amount in
  energy, about 8 rooms; further off only when that energy is worth no
  more than 5% of the price (`maxFeeValue`: power at 2,500 is carried
  across the map, zynthium at 30 is not). 5,000 units a deal at most.
  Since 2026-12-16 a terminal reaches only its four neighbour rooms and
  rooms joined to it by a chain of terminal nodes: an order in a room
  without one is passed over (`Game.map.hasTerminalConnection`), and the
  energy for the way is what `Game.market.calcTransactionCost` says (the
  map no longer wraps round for it).
  `Market: sold 435 X at 55.2 from W46N29 to W50N30 (55 energy for the way, usual price 59.914)`.
- **Otherwise a sell order of ours**: 10,000 units at most, in the room
  that holds the most, priced just under the cheapest offer of other
  players (offers under 1,000 units do not count), never so low that less
  than 85% of the usual price is left after the 5% fee, never above 1.5
  times the usual price. The price follows the others down at no cost; it
  is raised (which costs a fee) only when the market moved up by 5%. An
  order nearly sold is extended while the room has more to sell, and one
  whose room has nothing left to spare is withdrawn. With an order open, a
  buy order is only taken when it pays more than the order would.
  `Market: offering 10000 U at 14.549 in W46N28 (fee 7275 Cr)`,
  `Market: orders filled: 2000 U at 14.549 in W46N28 sold; 70640 Cr`.

Orders you placed by hand are never touched: the script only manages the
ones it created (`Memory.empire.market.mine`).

### Credits

The script never takes your balance below `Memory.empire.market.keep`. On
its first tick that is set to what you had, less 50,000
(`config.market.seed`), which it may use for the fees of its first sell
orders; the log says `Market: trading starts; credits kept untouched: N`.
With no credits at all it can only take buy orders until the first sale
has paid (`Market: no credits yet for the fee of a sell order`).

### Mining for sale

A base mineral that trades at twice the price of energy or more
(`mineAt`) is mined up to 20,000 beyond the kept stock (`mineAhead`)
instead of stopping at `config.industry.mineralCap`, and the surplus is
sold. The other conditions of mining stay: 5,000 energy in the room's
storage, less than 30,000 of the mineral in the room. In the whole-empire
simulation selling and mining for sale together cost 0.9% of the upgrading
(miners, chemists, the carrying) while 629,000 units were sold in 6000
ticks.

### Minerals for the upgrade boost

Since 2027-01-01, by itself (`config.market.growth.list`, `mix`,
`sellEnergy`). Energy in a controller makes one point, with the boost up to
two, and what the labs stood still for was minerals: on 2027-01-01 the live
empire held 500 K, 14 of its 18 rooms with labs had nothing to react, and 122
of the upgraders' 386 WORK parts were boosted. So the credits go here first.

- **What is bought**: the six base minerals a GH2O is made of, while the
  empire holds less than 100,000 H, 40,000 O, 50,000 L, 60,000 K, 60,000 Z
  and 40,000 U, at `listAt` (1.25) times their usual price at most. Of one
  whose price is not known nothing is bought.
- **In the order in which they run out** (`mix`): what the empire holds is
  counted in ticks at `rate` (4.2) GH2O a tick, half of what is
  [bound in compounds](#lab-rooms) included while credits are scarce. The
  shortest gets the credits before any other, up to `ticks` (9,000) of
  supply, or `rich` (14,000) with 5M credits to spare, and while they do not
  reach for it nothing else takes them.
- **Paid with energy when the credits run low** (`sellEnergy`): below 3M
  credits, and with the shortest mineral under 9,000 ticks, energy is sold to
  the best bids, never for less than 60% of its usual price after the energy
  for the way, from terminals that hold more than 6,000 in rooms that hold
  18,000 or more: three deals of 5,000 a pass at most. An energy sold at 90
  Cr buys the minerals for more points than it would have made. The log says
  `Market: sold 5000 energy at 92.4 from W46N28 to W42N17 for minerals
  (1204331 Cr)`. While this is on no room shares its energy with another.
- **Energy is bought** only with credits to spare (`energyAbove`): from 20M
  on beyond what the missing minerals will still cost, until fewer than 8M
  are left beyond it. Then its open bids for energy go (`Market: order to buy
  energy in W47N31 withdrawn, 15500 left (the credits are for the minerals
  first)`). Credits that lie in bids for energy count as free, so energy is
  never sold for minerals while it is bought.

An entry in `Memory.empire.market.buy` comes before this list, with its own
cap and stock. `Memory.empire.market.growth = false` stops all of it.

### Buying

Anything else is bought only when you list it:

```js
Memory.empire.market.buy = { energy: { price: 12 } }                    // energy at 12 Cr a unit at most
Memory.empire.market.buy = { energy: { price: 12, stock: 300000 } }     // ... until the room holds 300,000 (default 100,000)
Memory.empire.market.buy = { energy: { price: 12 }, XGH2O: { price: 300, stock: 20000 } }   // and XGH2O until the empire holds 20,000
Memory.empire.market.buy = Memory.empire.market.buy || {}                // one more on the list, the others stay:
Memory.empire.market.buy.Z = { price: 30, stock: 60000 }                 // ... Z until the empire holds 60,000 (see Upgrading faster)
delete Memory.empire.market.buy.Z                                        // off the list again
delete Memory.empire.market.buy                                          // stop; open buy orders are withdrawn
```

`price` is the cap for one unit, the energy for the way included; without
it nothing happens. A sell order of another player is taken when it costs
no more than the cap and no more than 1.05 times the usual price;
otherwise the script places a buy order just over the best bid of the
others (never over the cap) and waits for sellers, who then pay for the
way. Bids of others below half the usual price (`bidFloor`) are nobody's
price and do not count: on 2026-12-23 our bid for GH stood at 0.002, a
hair over somebody's 0.001. With a cap of ours below half the usual price
nothing is bid at all (such an order only holds credits back). A filled
order is cancelled and the next one placed, one order of
at most 10,000 at a time (`lot` in the entry for another size), until `stock` is reached. Bought energy goes to the [focus room](#upgrade-focus) when there is
one, else to the room with the least energy; other things go to the hub.
The first 40,000 energy a poor room gets only fills its terminal reserve
(`config.terminal.keep`), and a room without the focus burns 5 to 8 energy
a tick more with a full storage, so bought energy pays best with
`Memory.empire.focus` set.

Buying uses only what is above `keep` and above the 50,000 held back for
order fees, so it cannot stop the selling that pays for it. Look at the
market page for the going prices before you set a cap; the script cannot
show them to you. While [growth](#growth-credits-and-pixels-into-gcl) buys
energy, `energy` on this list is ignored.

### Growth: credits and pixels into GCL

On by default (`config.market.growth`); `Memory.empire.market.growth = false`
stops it. GCL grows only by upgrading, so credits are worth only the
upgrading they buy. First come the [minerals](#minerals-for-the-upgrade-boost);
of the rest of this chapter the pixels are as they were, energy is bought only
with more than 20M credits beyond what the missing minerals will still cost
(`energyAbove`), and boosts and ghodium's ingredients are no longer bought
(`boosts`, `inputs`: false; the labs make them for less):

- **Pixels** (`Game.resources.pixel`, made from a full CPU bucket, see
  `config.pixels`) are sold to the best bids of other players, four deals
  every 20 ticks, never below 90% of their usual price (`pixelAt`) nor
  below 30,000 (`pixelMin`). Pixels belong to the account: a deal needs no
  terminal and no energy. `Market: sold 21000 pixels for 908600000 Cr (43267 each, usual 43937); 2071 left`.
  On 2026-12-20 the account held 23,071 and buyers paid 42,000 to 44,236.
- **Energy**: every room below RCL 8 with a storage and a terminal of its
  own gets a buy order of 50,000 energy (`energyLot`) a cent above the
  best bid of the others, never above 1.5 times the usual price
  (`energyMax`); the seller pays the energy for the way. A filled order is
  replaced while the room's storage and terminal hold less than 200,000
  (`energyTo`); the neediest rooms get theirs first, a room under attack
  gets none, and a room that reaches RCL 8 (its controller takes 15 a tick)
  or whose terminal is full has its order withdrawn. Outbid, an order is
  raised (the 5% fee on the difference); far above the others it is
  lowered. What arrives counts as shared energy: the room's upgraders take
  one WORK part more per energy a tick of the last 3,000 ticks
  (`logistics.inflowWork`) and its haulers carry it out of the terminal.
  `Market: asking for 50000 energy at 100.024 in W45N32 (fee 250060 Cr)`;
  every 1000 ticks `Growth: 20 energy orders at 100.024 (best other bid 100.014, usual 93.1, cap 139.65), 640000 energy still to come for 64015360 Cr; ...`.
- **Upgrade boosts** (`GH` +50%, `GH2O` +80%, `XGH2O` +100% progress for the
  same energy) are bought into the hub, which sends them to the lab rooms,
  while they make a point of progress for less than bought energy does: a
  WORK part boosted with 30 of them upgrades for 70% of its 1500 ticks
  (`boostUse`), so the cap is the energy price × 1.05 × 1500 × 0.7 × the
  gain / 30 (with energy at 93: about 1,700 for GH, 2,700 for GH2O, 3,400
  for XGH2O), up to 15,000 of each (`boostStock`), 2,000 an order
  (`boostLot`). An entry of your own in `Memory.empire.market.buy` for one
  of them wins. Every open bid counts against the credits in full, so the
  orders are small: on 2026-12-23 two bids of 9,000 each (XGH2O at 3,065
  while it traded at 5,300 and up, GH2O at 1,535) held all 42M credits
  and not one energy order was open.
- **What the boosts are made of** is bought first, for the hub's labs
  (`inputs`): `ZK` and `UL`, which make ghodium, while the two together
  cost no more than 60% (`inputAt`) of what a GH is worth by the rule
  above, each up to 1.2 times its usual price (`inputMax`), until the
  empire holds 6,000 of it (`inputStock`), 3,000 an order. On 2026-12-23
  ZK traded at 95 and UL at 685: a ghodium for 780 Cr, worth about 2,000
  as GH, a point of progress for a quarter to a half of what it costs as
  bought energy. `H` and `O` (`chain`; a GH2O takes two and one) are
  bought while the empire holds less than 25,000 and 15,000 of them, and
  while the two H and the O cost no more than 40% (`chainAt`) of what the
  GH2O is worth (780 + 209 against 3,175 that day). The hub passes on to
  the lab rooms only what it holds above 10,000
  (`config.industry.supplyFloor`), so a smaller number would feed nobody:
  on 2026-12-23 all seven H rooms were mined out (217,000 H had been
  sold), the hub held 12,000 H and six of the eight rooms with labs none,
  with ghodium piling up in them. The energy orders and the boost bids
  leave these their credits.

Credits go down to `Memory.empire.market.keep` (set when trading first
started; 0 on this account on 2026-12-20) and the 50,000 held back for
order fees. In the whole-empire simulation (3000
ticks, the credits of 2026-12-20 scaled to its prices) the rooms upgraded
1,445,000 instead of 694,000: 1,160,000 energy and 26,000 boosts were bought
and the credits spent; the extra upgraders cost about 15% more CPU.

```js
Memory.empire.market.growth = false        // stop: no pixels sold, no energy bought; open energy orders are withdrawn as their turn comes
delete Memory.empire.market.growth         // on again
Memory.empire.market.keepPixels = 1000     // keep 1,000 pixels
Memory.empire.market.min = { pixel: 45000 } // never sell a pixel below 45,000
Memory.empire.market.keep = 50000000       // keep 50M credits back from buying
```

### Console

```js
Memory.empire.market                                  // keep, sold and bought by resource, earned, spent, the script's order ids
Memory.empire.market.keep = 100000                    // credits the script never goes below (lower it to free credits, raise it to protect them)
Game.market.credits - Memory.empire.market.keep - 50000   // credits the script may spend on buying now
Memory.empire.market.stock = { U: 100000 }            // keep 100,000 U instead of 60,000
Memory.empire.market.stock = { U: 100000, XUH2O: 30000 }   // ... and sell XUH2O above 30,000 (not sold otherwise)
Memory.empire.market.min = { H: 30 }                  // never sell H below 30 Cr (also sells a resource that has no price history)
Memory.empire.market.sell = false                     // stop selling: the script's sell orders are withdrawn as their turn comes
delete Memory.empire.market.sell
Memory.empire.market.off = true                       // no trading at all; open orders stay as they are
delete Memory.empire.market.off
Game.market.credits
Game.market.orders                                    // every order of yours, the script's and your own
_.map(Game.market.orders, o => o.type + ' ' + o.resourceType + ' ' + o.remainingAmount + '@' + o.price + ' ' + o.roomName)
Game.market.getHistory('U').slice(-7).map(d => d.date + ' ' + d.avgPrice + ' x' + d.volume)   // what the script reads
```

### Settings (`config.market`)

| Key | Default | |
|---|---|---|
| `enabled`, `sell` | true, true | all trading; selling |
| `perPass` | 2 | resources looked at per empire pass (20 ticks) |
| `stock` | 60000 | of each base mineral and first-tier boost the empire keeps this much |
| `never` | `GH`, `GO` | kept whatever the amount |
| `perRoom` | 3 | resources a room offers at once |
| `batch` | 5000 | units per deal at most; twice that waits in a terminal |
| `orderSize`, `orderMin` | 10000, 1000 | units in one order of ours at most and at least |
| `bookMin` | 1000 | smaller orders of other players do not move our prices |
| `historyDays`, `minVolume`, `historyTtl` | 7, 5000, 500 | days of history used; units traded in them before a price counts; ticks a price is kept |
| `sellAt` | 0.85 | the least we take, as a share of the usual price, after the fee or the energy for the way |
| `askAt`, `askMax` | 1.1, 1.5 | our price when nobody else offers any, and the most we ask (shares of the usual price) |
| `stocks` | H 600000, O and L 100000, X 5000, UH, KH, LH, ZH, LO and KO 600000, power 0 | kept of these instead of `stock`; what is named here and not sold otherwise (power) is sold above its number |
| `maxFee`, `maxFeeValue` | 0.25, 0.05 | a deal may cost this share of the amount in energy for the way, or more while that energy is worth no more than the second share of the price |
| `energyFloor` | 2000 | energy a terminal keeps when it pays for a deal |
| `seed` | 50000 | credits of your balance at the first run that may go into order fees; later held back from buying |
| `mineAt`, `mineAhead` | 2, 20000 | a mineral at this many times the price of energy is mined for sale, this far beyond `stock` |
| `bidAt`, `takeAt` | 0.95, 1.05 | our bid when nobody else bids; a sell order is taken up to this share of the usual price |
| `bidFloor` | 0.5 | bids of others below this share of the usual price do not count; with a cap of ours below it nothing is bid |
| `energyStock`, `energyOrder` | 100000, 50000 | bought energy goes to a room holding less than this; units per energy order |
| `growth.enabled` | true | credits and pixels into GCL (`Memory.empire.market.growth = false` stops it) |
| `growth.pixels`, `pixelAt`, `pixelMin`, `pixelKeep`, `pixelDeals` | true, 0.9, 30000, 0, 4 | sell the pixels; the least taken (share of the usual price, and at all); pixels kept; deals per pass |
| `growth.energy`, `energyTo`, `energyLot`, `energyMax` | true, 200000, 50000, 1.5 | an energy order per room below RCL 8 while it holds less than `energyTo`; units per order; the most bid, as a share of the usual price |
| `growth.energyAbove` | on 20000000, off 8000000 | energy is bought only from the first number of credits on that are left beyond what the missing minerals will still cost, until fewer than the second are (null: always) |
| `growth.minerals`, `list`, `listAt` | true; H 100000, O 40000, L 50000, K 60000, Z 60000, U 40000; 1.25 | base minerals of the upgrade boost bought while the empire holds less; the most paid, as a share of the usual price |
| `growth.mix` | goal GH2O, rate 4.2, ticks 9000, rich 14000, lot 300, bound 0.5 | in which order and how deep: ticks of supply at `rate` of the goal a tick, deeper with `growth.rich` (5000000) credits; units per order at least; share of what is bound in compounds that counts |
| `growth.steady` | true | an order of the mix stands until it is filled |
| `growth.sellEnergy` | below 3000000, short 1, floor 4000, keep 18000, at 0.6, lot 5000, deals 3 | energy sold for minerals: with fewer credits than `below` and the shortest mineral under `short` of `ticks`; what the terminal and the room keep; the least taken, as a share of the usual price; units a deal, deals a pass (null: never) |
| `growth.perPass` | 6 | energy orders placed or repriced per pass |
| `growth.boosts`, `boostUse`, `boostStock`, `boostLot` | false, 0.7, 15000, 2000 | buy upgrade boosts while cheaper per point than energy; share of a boosted part's life spent upgrading; of each held at most; units per order |
| `growth.inputs`, `inputList`, `inputAt`, `inputMax`, `inputStock`, `inputLot` | false, ZK and UL, 0.6, 1.2, 6000, 3000 | buy what ghodium is made of while the pair costs no more than this share of a GH's worth; the most paid, as a share of the usual price; of each held at most; units per order |
| `growth.chain`, `chainAt` | H 25000, O 15000; 0.4 | bought as well while the empire holds less than this and the two H and the O of a GH2O cost no more than this share of its worth |

## Upgrade focus

One room can be pushed to RCL 8 with the energy of the whole empire:

```js
Memory.empire.focus = 'W46N29'   // start: an owned room of RCL 6 or 7 with a terminal
delete Memory.empire.focus       // stop now; every room upgrades for itself again
```

It ends by itself when the room reaches RCL 8 (a log line and an email, and
`Memory.empire.focus` is deleted). Until then:

- **Donors**: every other room with a storage, a terminal and a spawn, as
  long as its controller is not running down and its economy works; nothing
  leaves a room while armed hostiles are in it. A donor keeps upgrading with
  `donorWork` (2) WORK parts only, which holds its downgrade timer and its
  level. What its storage holds
  above `donorKeep` (25000) haulers carry to the terminal (`donorLoad`
  15000 at a time; fresh loads from the sources go there directly), and on
  every empire pass (20 ticks) the terminal sends all but the shipping fee
  (`industry.feeEnergy`) to the focus room, the nearest rooms first, while
  the terminal there has `freeTerminal` (10000) of room. A room that started
  empty first fills its storage to `donorKeep`, so the first shipments take
  a thousand ticks or two. A terminal sends once a tick: minerals for the
  hub go first, the energy on the next pass.
- **Donors still look after themselves**: spawning, towers, repairs and
  building go on as before, and the worker keeps thickening ramparts while
  the storage holds `defense.workerFortify.storage`; a donor only gets no
  extra worker for it. Rooms without a terminal are left alone.
- **The focus room** keeps one WORK part upgrading for every `workStock`
  (1000) energy in its storage and terminal above `reserve` (20000), between
  `minWork` and `maxWork` (174): up to `upgraders` (6) upgraders of
  `upgraderWork` (29) WORK, 50 parts each, boosted in the room's own labs
  (the lab that holds the upgrade boost is kept at 900 to 2400 units). Away
  from the hub the focus room is a [lab room](#lab-rooms): it builds six
  labs, and the hub and the other lab rooms send it the boost. An upgrader
  or hauler with fewer than `replaceAt` (250) ticks left is replaced
  already.
- **Feeding the controller**: haulers fill the link beside the storage
  whenever the controller link is under half, and the source links too,
  which then send to the controller link instead of the storage link; the
  rest is carried to the controller container (hauler CARRY is sized for
  it, up to `haulers` 6). Energy is taken from the terminal first once it
  holds more than 30000, from the storage otherwise; with the storage full
  haulers unload into the terminal. Upgraders do not walk off to fetch
  energy while a hauler is alive.
- **Its other creeps are boosted too** (`roleBoosts`, needs five labs in the
  room): haulers are built at full size (32 CARRY, 16 MOVE) and, like the
  chemist, take the carry boost (KH: a CARRY part holds 100 instead of 50);
  workers take the build and repair boost (LH: half as much again for the
  same energy). One lab holds each, loaded from stock like the upgrade
  boost: the carry boost always, the workers' boost only while the labs have
  nothing to react, so no reaction loses a lab to it. A creep takes its
  boost with empty hands between two loads, when the lab is loaded and it
  has 800 ticks or more to live; nobody waits for a lab, and one that cannot
  get to it within 40 ticks goes without. Miners take none: a source gives
  no more than a 6-WORK miner takes. Each takes the strongest tier in stock
  and none is made for it (the labs make only `industry.goals`): five
  haulers use about 4800 KH per generation, so 60000 last 15000 ticks.
  Away from the hub the focus room gets them by terminal like the upgrade
  boost: the strongest tier the hub can spare, topped up to 5000 whenever
  the room holds less than 2500, and it sends none of its boosts back.
- The focus room sends out no couriers and gives no terminal energy away.

Every 500 ticks: `Focus W46N29: RCL7 19.9%, 6 upgraders, 207k energy to
spend, 72390 received from 15 of 19 rooms (fees 7541)`. Not received from a
room means its storage is still under `donorKeep`, or the focus terminal was
full: then the focus room cannot burn what arrives.

What limited it at first was the energy that reaches the controller, not
the energy there is: three links send to the controller link (800 each,
once per cooldown, which is the distance in tiles) and haulers walk the rest
to the container. Upgraders that all stand empty in a trace are the sign;
more `maxWork` then only adds creeps (200 WORK, 7 upgraders and 8 plain
haulers gave 10% more and kept both spawns busy all the time). With
full-size boosted haulers the six upgraders are fed, and the limit is what
arrives: about 150 energy a tick from the donors plus the factory and the
room's own sources, which is what 174 WORK and their spawning use.

In the simulator, with the 21 rooms of 2026-11-30 loaded, W46N29 made 37
controller points a tick before and 183 on average over 12000 ticks with
the focus on: about 190 while its own stock lasts (2500 ticks), 110 to 130
until the donors have filled their storages to `donorKeep`, and 220 to 230
from tick 6000 on, with 14 to 16 of the 19 donors sending (190 to 195 with
plain haulers and 150 WORK). The boosts go at about 2600 GH and 3800 KH per
1000 ticks. The terminal network brings in what other rooms hold; the labs
only make more GH once the hub holds less than `industry.goals` asks for
(3000), three labs making 1500 per 1000 ticks, and no KH at all. When the
KH is gone the haulers carry half as much and upgraders stand empty part of
the time again.

### Settings (`config.focus`)

| Key | Default | |
|---|---|---|
| `enabled` | true | off: `Memory.empire.focus` is ignored |
| `maxWork`, `minWork`, `workStock` | 174, 15, 1000 | WORK parts upgrading in the focus room: one per `workStock` energy in stock, within these bounds |
| `upgraderWork`, `upgraders`, `replaceAt` | 29, 6, 250 | WORK per upgrader; upgraders at most; ticks to live below which a replacement is spawned |
| `haulers`, `linkRate` | 6, 50 | haulers at most (each of full size); energy a tick the links are counted on for when sizing them |
| `roleBoosts` | true | haulers, the chemist and workers of the focus room take boosts too (false: upgraders only) |
| `reserve`, `terminalFloor`, `freeTerminal` | 20000, 5000, 10000 | energy the focus room does not upgrade away; energy left in its terminal; room its terminal needs before anything is sent |
| `donorWork`, `donorKeep`, `donorLoad`, `minSend` | 2, 25000, 15000, 2000 | WORK a donor keeps upgrading; storage energy it keeps; energy put into its terminal at a time; smallest shipment |

## Colonizing

New rooms are claimed by `empire.js` through `Memory.empire.claim`. With the
defaults it happens on its own; the console can pick the room, force it or
stop it. Room names below are examples next to W49N25.

### Quick start

```js
// Free GCL slot? (owned rooms vs. slots)
Game.gcl.level - _.filter(Game.rooms, r => r.controller && r.controller.my).length

// Claim W48N25, claimer from W49N25
Memory.empire.claim = { target: 'W48N25', from: 'W49N25', t: Game.time }

// Claim several rooms one after another, all from W49N25
Memory.empire.claim = { target: ['W48N25', 'W48N24', 'W47N25'], from: 'W49N25', t: Game.time }

// GCL still full: claim W42N29 the moment the next level frees a slot (see below)
Memory.empire.claimNext = 'W42N29'
```

### The next free slot (`Memory.empire.claimNext`)

A claim typed while the GCL is full is dropped at once (`dropped: GCL
full`), and when the level comes the automatic pick takes the slot within
20 ticks. `Memory.empire.claimNext` waits instead: once a slot is free it
becomes `Memory.empire.claim`, before the automatic pick and before a lost
room is reclaimed (`Claiming W42N29 from W46N29 (Memory.empire.claimNext)`,
and a mail). The claimer comes from `from`, or from the room of ours with
a spawn (RCL3+) nearest by road, 10 rooms at most. Like any claim it waits
while one of our rooms is below RCL3 or has no spawn; `reclaim: true`
skips that and spawns the claimer at priority 520.

```js
Memory.empire.claimNext = 'W42N29'                                          // nearest room of ours sends the claimer
Memory.empire.claimNext = { target: 'W42N29', from: 'W46N29' }              // this room sends it
Memory.empire.claimNext = { target: 'W42N29', from: 'W46N29', reclaim: true }   // and skip the RCL3 gate
JSON.stringify(Memory.empire.claimNext)                                     // still waiting? (gone once it became the claim)
delete Memory.empire.claimNext                                              // changed your mind
```

One room at a time; a list goes in `Memory.empire.claim` once the slot is
there. A target that is ours already, or out of reach of every spawn, is
dropped with a warning.

### Claim lists

`target` may be a list. The empire unpacks it at once into `target` (the
room being claimed now) and `next` (the rest, in order), and works through
it:

- When `target` is claimed, times out, has no controller or turns out to be
  owned by someone else, the claim moves on to the first room of `next` that
  is not ours or avoided (`Claim moves on to W48N24`) and `t` restarts, so
  each room gets its own `claimTimeout`. The claim is cleared after the last
  room.
- The claimer does not suicide after a claim while the list has rooms left:
  it signs the controller and walks on to the next one. If it dies on the
  way (600 ticks), `from` spawns a new one for the room the list is at.
- Rooms the list already claimed (`done`) do not count against the
  `allRoomsMinRcl` gate, so the rest of the list is not stopped by the new
  RCL1 rooms. Every room still needs a free GCL slot: when the GCL is full
  the remaining rooms are dropped with a warning.

### How a claim runs

1. **Target**: either yours (above) or picked automatically every 20 ticks
   (see [Automatic expansion](#automatic-expansion)). A running claim is
   kept until it ends; a new one is the best room of the ranking, lost rooms
   with our buildings (reclaim) and new rooms alike (see
   [The ranking](#the-ranking-memoryempirerank)).
2. **Claimer**: the `from` room spawns one CLAIM+MOVE creep (650 energy, so
   RCL3+) at priority 510 (reclaims 520), before its upgraders (500); it was
   320 and 450 before 2026-12-20. It signs its home controller with
   `config.signature`, walks to the target (avoided rooms are routed
   around), claims, signs and suicides (or walks on to the next room of a
   [claim list](#claim-lists)). A claimer lives 600 ticks: keep
   `from` within 2–3 rooms of the target.
3. **Claimed**: logged (`Claimed W48N25`), emailed, `Memory.empire.claim` is
   cleared (a list moves on to its next room). If the controller turns out to
   be owned the claim is dropped (a list skips the room); one that is only
   reserved by somebody else is
   [broken first](#a-room-somebody-else-has-reserved).
4. **First spawn**: the planner of the new room places a spawn site at once
   (RCL1 allows one) and plans the rest of the base around it.
5. **Helpers**: while the room has no spawn, an owned room at
   `helperMinRcl` (4)+ with a working spawn and within 3 rooms sends
   `expansion.helpers` (3) workers (bodies up to 1500 energy, priority 510,
   before its upgraders) to build the spawn: the one with most energy at
   hand (storage and spawn) within 5 rooms by road, a room further by road
   needing 20k more for each room (the hub W46N29 touches W45N28 but is four
   rooms from it by road). Until 2026-12-20 it was the nearest at priority 300: in
   the simulator a claim of W45N28 got its helpers from W46N27, which could
   not pay for its own miners, 1,900 ticks late, while W46N28 next door held
   43k. Without such a room, the best developed room in reach (largest
   energy capacity, then nearest) sends `minHelpers` (1).
6. **Own feet**: once the spawn stands the room runs its own economy;
   couriers bring energy from storages with 150k+ within 2 rooms until it
   holds 30k.

A claim that is not done within `claimTimeout` (4000) ticks of `t` is
dropped and the room blacklisted for 20000 ticks.

### A room somebody else has reserved

A neutral controller reserved by another player (or still by an invader
core that is gone) cannot be claimed: `claimController` returns
`ERR_INVALID_TARGET` until the reservation has run out, and a holder with a
reserver on the controller keeps it from running out. A running claim
breaks it:

```js
// W42N29: neutral, reserved by its former owner. Claimer from the hub, six rooms away on foot
Memory.empire.claim = { target: 'W42N29', from: 'W46N29', t: Game.time, reclaim: true }
```

- **Seen**: through any creep of ours in the room or the observer, else
  from the room's intel. The console says `Claim of W42N29: reserved by
  ThatTomPerson (1317 ticks, 2 CLAIM of theirs in the room); the claimer
  breaks it first, an escort kills their reservers`, and
  `Memory.empire.claim.locked` holds `{ by, left, rate, t }` as last seen (kept
  while the room is out of sight, deleted when the reservation is gone).
- **Claimer**: CLAIM+MOVE pairs instead of one CLAIM. At the controller it
  uses `attackController` every tick (a reservation loses a tick per CLAIM
  part, with no 1000-tick block) and claims on the first tick the
  controller is free. If the holder's reserver takes it back in that same
  tick, the claimer breaks the few ticks it got and claims again.
- **Size**: enough parts to take the reservation down during the claimer's
  stay (600 ticks of life less 50 a room on the road), counting the ticks
  it grows while the claimer spawns and walks, plus `lockMargin` (2) for
  the holder's reserver; `lockClaims` (25) at most and what `from` can pay
  (650 a pair). 1,317 ticks from six rooms away: 10 CLAIM, 6500 energy,
  claimed 530 ticks after the command in the simulator.
- **Too small**: a claimer that was sent before the reservation was seen
  stays and keeps hitting; `from` sends a big one after it.
- **Escort**: on the tick the reservation is gone, the holder's reserver
  (`reserveController`) and our claimer (`claimController`) race for the
  free controller, and the server takes the user whose intents it reads
  first. In the simulator a reserver that wins every time held the claim
  off 28 times in a row. So while the holder has CLAIM parts in the room
  (`locked.rate`, or not seen yet), `from` also sends an `escort` (the
  remote guard's body, up to 3200 energy, priority above the claimer's).
  It kills creeps of other players with CLAIM parts in the room, then armed
  ones, and otherwise waits within 3 of the controller; it stays after the
  claim, since a reserver can still attack the new room's controller and
  block its upgrading for 1000 ticks. The holder's miners and haulers are
  left alone.
- The automatic expansion still never picks a reserved room; this is for
  a claim that is already running.

### Leftovers of other players

Structures another player left in a room we claim stay theirs: they can
not be taken over, only emptied or dismantled. In every room of ours the
script empties what it may withdraw from: everything of another player
that has a store (storage, terminal, spawns, extensions, towers, labs,
links, factory...; never a nuker) and neutral containers that are not
source or controller containers, unless a non-public rampart of someone
else covers it (those stay locked, see `roomState.findLoot`).

- **Energy** counts like a ruin: workers and haulers take it for spawning,
  building and upgrading.
- **Everything else** (minerals, compounds, power...) is carried by idle
  haulers, or by a chemist when there is a lot, to where the room keeps such
  things: the terminal while the hub still takes that resource, else our
  storage. Tombstones and ruins in our rooms are emptied the same way. With
  neither a storage nor a terminal of ours, it is gathered in the biggest
  storage a player left, the emptied leftovers are removed and ours get
  built: see [Stores other players left behind](#stores-other-players-left-behind).
- **Soldiers leave them standing** while they still hold something: they
  are inactive, so harmless, and razing them would only drop the loot into
  a ruin that decays. Ranged soldiers and defenders aim single shots
  instead of a mass attack when such a structure is within range 3. Empty
  leftovers are still fair targets. A leftover tower (its owner does not own
  the controller) never counts as one that can fire back, so it no longer
  draws soldiers away from real intruders.

The engine counts every owner's structures against the RCL allowance, so
leftovers also use up our limits, and their ramparts stop our creeps and
lock what they cover. On its pass (every `planner.interval` = 100 ticks per
room, never with hostile creeps in the room) the planner therefore removes
every structure of another player that holds nothing, ramparts first, and
cancels their construction sites (`removed the empty leftovers of
MadDokMike: 20 rampart, 3 spawn, 41 extension`, `removed 2 construction
sites of other players`). At most `planner.leftoversPerPass` (50) go per
pass; the rest follows on the next ticks. Set it to 0 to keep them.

- One that still holds something stays until it is emptied, then goes on
  the next pass. A nuker cannot be emptied, so a loaded one stays.
- Ownerless structures (walls, roads, containers) are not touched.
- Their ramparts are gone with the rest, however thick: a line that kept
  third players out goes too, and our own perimeter is all that is left.

### Gates

| Gate | Manual claim | Automatic | Reclaim / forced |
|---|---|---|---|
| free GCL slot | yes | yes | yes |
| `expansion.enabled` | yes | yes | – |
| every owned room RCL3+ with a spawn (`allRoomsMinRcl`) | yes | yes | – |
| CPU bucket `minBucket` (8000) | – | yes | – |
| a funder: RCL5+, a working spawn, no hostiles (`funderMinStorage` 0) | – | yes | – |
| 2 sources, no owner, towers, keepers, nobody else's reservation | – | yes | – |
| somebody else's reservation on the target | broken first | never picked | broken first |

Within 20 ticks the console says what became of a manual claim: `Claiming
W48N25 -> W48N24 from W49N25` when it runs, or `Claim of W48N25 dropped:
W48N26 is RCL2 (every room needs RCL3 and a spawn); add reclaim: true to
force it` (or `dropped: GCL full`) when a gate stops it, after which
`Memory.empire.claim` is `null` again. Typing the assignment itself only
echoes `[object Object]`.

### Forcing a claim

`reclaim: true` treats the target like a lost room of ours: it skips the
`enabled` and RCL gates and spawns the claimer at priority 520 (before
soldiers, workers and upgraders). The log then says `Reclaimed W48N25` instead of
`Expansion W48N25 claimed`.

```js
Memory.empire.claim = { target: 'W48N25', from: 'W49N25', t: Game.time, reclaim: true }
```

### Automatic expansion

Every 20 ticks with no claim running, all gates passed and a free slot:

- **Candidates**: rooms one or two exits from each funder
  (`maxLinearDistance` 2), not owned, not abandoned, not blacklisted, not a
  highway, keeper room, avoided or novice/respawn room.
- **Scouting**: candidates without intel younger than 30000 ticks are queued
  (`Memory.empire.scoutQueue`, up to 12) and a 1-MOVE scout from the first
  funder visits them. Each room is queued at most once per 5000 ticks.
- **Ranking**: the qualifying rooms (2 sources, a free controller, nobody
  else's reservation) and the lost rooms with our buildings are scored
  alike, see [The ranking](#the-ranking-memoryempirerank). The best becomes
  `Memory.empire.claim` (`Expansion target: W45N28 223 from W46N28 (1 room):
  src 200, near 20, ...`, or `Reclaiming W47N28 ...`). A lost room needs none
  of the gates above. Until 2026-12-20 our own reservation counted like
  anybody's and every reserved remote was left out: the 2-source rooms next
  to ours (W45N28, W47N23, W47N28, W47N34, W53N26) are nearly all our
  remotes. A funder needed 50k in its storage, which on 2026-12-20 no room
  had: every room upgrades what it gets. A free slot would have stayed free.

### The ranking (`Memory.empire.rank`)

Every room the next GCL slot could go to gets one score, about 100 a
source. Before 2026-12-20 a lost room always came first, whatever it held
(W47N28: a spawn and 5 extensions), and new rooms were scored on sources,
distance and our neighbours only; W42N29 (our spawn, 30 extensions, 2
towers, a storage, 2 links) was not considered at all, being 6 rooms of road
from W46N29.

| Part | Points |
|---|---|
| `src` | 100 a source |
| `built` | our buildings still standing there (lost rooms): 1 per 1000 energy they cost to build, ramparts not counted, and 60 more for a spawn (the room restarts at once, no helpers walk there) |
| `road` | −40 a room of road beyond the first from the room that sends the claimer, −60 without a spawn there (helpers walk the same road) |
| `near` | 20 a room of ours next to it, three at most |
| `ours` | 20 for our own reservation (its roads and containers stand) |
| `foes` | another player's room next to it (diagonals too): −(40 + 15 a tower), half that two rooms off; −30 for armed creeps of theirs seen in it or next door |
| `remotes` | 15 a source in the rooms next to it that nobody mines or holds (60 at most) |
| `mineral` | 50 for a mineral none of our rooms has, 25 if one room has it, 10 if two |
| `ground` | −80 × its swamp share, −1 per 3 open exit tiles (40 at most), −60 when under 60 tiles have a 5x5 patch of open ground around them (−20 under 150) |

The list is refreshed every `expansion.rankEvery` (1000) ticks while the
GCL is full and on every pick; the best `rankShow` (8) are kept in
`Memory.empire.rank`. On 2026-12-20 it read (live intel, simulator):

```
W47N28 328 from W46N28 (1 room), reclaim: src 200, built 90, near 40, ours 20, ground -22
W45N28 223 from W46N28 (1 room): src 200, near 20, ours 20, foes -20, remotes 15, mineral 10, ground -22
W42N29 165 from W46N28 (5 rooms), reclaim: src 200, built 215, road -160, foes -83, remotes 15, mineral 10, ground -32
W53N26 120 from W51N26 (2 rooms): src 200, road -60, ours 20, ground -40
W47N23 73 from W47N24 (1 room): src 200, near 20, ours 20, foes -130, ground -37
W47N34 -23 from W47N32 (2 rooms): src 200, road -60, ours 20, foes -160, ground -23
```

```js
Memory.empire.rank.top.join('\n')      // the ranking, best first, with what each part added
delete Memory.empire.rank              // refresh it on the next pass (within 20 ticks)
Memory.empire.claimNext = 'W42N29'     // overrule it for the next slot
Memory.empire.abandoned.W47N23 = Game.time   // keep a room out of it
```

The mineral of a room nobody holds comes from its intel (`mt`, recorded
since 2026-12-20, so older intel scores it 0 until the room is seen again).

Which scouted rooms would qualify:

```js
const me = _.find(Game.spawns).owner.username;
Object.keys(Memory.empire.intel).filter(n => {
    const i = Memory.empire.intel[n];
    return i.ctrl && !i.owner && (!i.reserved || i.reserved === me) && !i.keeper && !i.towers && i.sources >= 2;
})
Memory.empire.intel.W48N25            // { t, sources, ctrl, owner, reserved, level, towers, keeper, mt }
```

### Stopping and steering

| You want | Command |
|---|---|
| Drop the current claim (a new automatic one may follow in 20 ticks) | `Memory.empire.claim = null` |
| Skip the rest of a claim list, finish the current room | `Memory.empire.claim.next = []` |
| Also kill a claimer already on its way | `_.filter(Game.creeps, c => c.memory.role === 'claimer').forEach(c => c.suicide())` |
| Never pick a room automatically for 20000 ticks | `Memory.empire.blacklist.W48N24 = Game.time` |
| Never claim or reclaim a room (until deleted) | `Memory.empire.abandoned.W48N24 = Game.time` |
| Keep creeps out of a room entirely | `Memory.avoidRooms = ['W48N24']` |
| No automatic expansion at all | `expansion.enabled: false` in `config.js` and deploy |
| Free a slot for a better room | `Memory.empire.release = 'W48N26'` (unclaims it, marks it abandoned) |

`blacklist` and `abandoned` only steer the automatic pick; a manual
`Memory.empire.claim` ignores them.

### Watching progress

```js
JSON.stringify(Memory.empire.claim)   // { target, from, t[, reclaim][, next, done] } or null
_.filter(Game.creeps, c => c.memory.role === 'claimer').map(c => c.name + ' ' + c.pos + ' ttl=' + c.ticksToLive)
_.filter(Game.creeps, c => c.memory.home === 'W48N25').map(c => c.name + ' ' + c.memory.role)   // helpers in the new room
Game.rooms.W48N25.find(FIND_MY_CONSTRUCTION_SITES).map(s => s.structureType + ' ' + s.progress + '/' + s.progressTotal)
Memory.empire.wants                   // what the empire asked rooms to spawn this pass
```

The 100-tick summary shows `claim=W48N25` while a claim runs. Log lines:
`Expansion target: …`, `Claimed …`, `Expansion … claimed; helpers will
build the spawn`, `Claim of … timed out`, `… is owned by …; dropping claim`.
Email: `Claimed room …`.

### Settings (`config.expansion`, `config.reclaim`)

| Key | Default | |
|---|---|---|
| `expansion.enabled` | true | automatic and manual claims (reclaim ignores it) |
| `expansion.minBucket` | 8000 | CPU bucket for picking a new room |
| `expansion.funderMinRcl`, `funderMinStorage` | 5, 0 | rooms that fund and scout an automatic expansion (50000 storage before 2026-12-20) |
| `expansion.allRoomsMinRcl` | 3 | no claim while any owned room is below this |
| `expansion.maxLinearDistance` | 2 | candidate reach from a funder |
| `expansion.helpers` | 3 | workers for a claimed room without a spawn |
| `expansion.helperMinRcl`, `minHelpers` | 4, 1 | RCL a room needs to send the full team; workers sent otherwise |
| `expansion.claimTimeout` | 4000 | ticks before a claim is dropped and blacklisted |
| `expansion.lockClaims`, `lockMargin` | 25, 2 | claimer against somebody else's reservation: CLAIM parts at most; parts on top of what the reservation needs |
| `expansion.rankEvery`, `rankShow` | 1000, 8 | ticks between refreshes of `Memory.empire.rank` while the GCL is full; rooms kept there |
| `reclaim.minStructures` | 5 | owned structures that make a spawnless lost room worth reclaiming |
| `reclaim.spawnerMinRcl`, `maxLinearDistance` | 3, 6 | who sends the reclaim claimer, and from how many rooms of road at most (3 before 2026-12-20; the ranking's `road` part weighs the distance now) |
| `reclaim.retry` | 20000 | ticks before a timed-out reclaim is tried again |

## The cycling room

`praise.js`. **Off until you order it**, and with all rooms at home it brings
nothing (see below). A controller at RCL 8 takes 15 energy a tick and no more,
one below 8 takes all it is given. So one room is filled with energy at RCL 8,
given up, claimed again on the next tick, and pushed back up to 8 by a crew of
large boosted upgraders, over and over. The buildings stay ours through all
of it, the storage and the terminal give their energy at any level, and the
land stays claimed.

```js
Memory.empire.praise = { room: 'W47N24' }   // start: a room of ours at RCL 8 with a storage and a terminal, neighbours of level 7 or 8 near it
Memory.empire.praise                        // { room, state: 'fill' | 'gap' | 'climb', helpers, cycles, last }
Memory.empire.praise.hold = true            // fill it, but do not give it up yet
delete Memory.empire.praise.hold
delete Memory.empire.praise                 // stop: the crew is recycled, the room goes on as an ordinary one at the level it has
```

- **Fill**: the other rooms send their surplus until storage and terminal hold
  `fillTo` (1.2M energy), and 10,000 of the upgrade boost for the crew. The
  first drop waits until every other room of level 6 or 7 with a terminal is at
  8 (`last`): below 8 energy is worth as much there.
- **Crew**: up to 480 WORK parts, 40 each, spawned by the room itself and by up
  to four neighbours (`helpers`) within four rooms by road.
- **Drop**: once 60% of the crew stands at the controller boosted and a claimer
  beside it, the room is unclaimed and claimed again on the next tick. Never
  with hostiles in the room.
- **Climb**: RCL 1 to 7 on the stock alone, with boosted upgraders from the
  neighbours; the terminal takes more energy in from level 6 on.

What it is worth, by simulation (2027-01-01): with all 23 rooms at home
nothing in 240,000 ticks (625.9 points a tick with it, 624.7 without), because
energy is short, not controllers to put it in. With only 13 or 14 rooms left
at home it adds 25 to 29%. Settings: `config.praise`; `cycle.js`
(`config.cycle`, off) is the same for colonies, where every room takes its
turn.

## Colonies on another shard

`colony.js`. **Off until you order it.** Points count the same on every shard
and the GCL counts the rooms of all of them, so rooms on poor land here can be
given up for better land there. The order is given on the shard that sends:

```js
Game.cpu.setShardLimits({ shard1: 170, shard2: 80 })   // first: the CPU is given to shards, once in 12 hours
Memory.empire.colony = {
    shard: 'shard2',                                   // where the colonies are to stand
    rooms: { W1N1: 'W0N0', W2N2: 'W0N0', W9N9: 'W1N1' },   // room to take there -> room of the portal here; or a colony that claims it
    free: ['W5N5', 'W6N6'],                            // rooms given up here, in this order, one for every claim that no GCL slot is free for
}
JSON.stringify(Memory.empire.colony.sent)              // what was sent for each room so far
delete Memory.empire.colony                            // stop: nobody else is sent; what stands there goes on by itself
```

**A room on the `free` list is unclaimed for good** once a claimer is on its
way. A claimer goes through the portal first, then three workers of 12 WORK
that live there until the colony has a spawn and level 3; upgrade boost is
carried to a colony that has labs. A creep keeps its body, load and name on the
way through and loses its memory: the name says what it is (`worker_W1N1_...`).
What the two shards have to know of each other goes through
`InterShardMemory`. On the shard of the colonies `config.away` is laid over
`config.js` (smaller stocks, storage and terminal beside the controller, no
keeper mines, no automatic claims). Settings: `config.colony`, `config.away`.

## Files

| File | Role |
|------|------|
| `main.js` | Game loop, error isolation, logging, pixels |
| `config.js` | Tunables |
| `util.js` | Caches, movement, room helpers, logging |
| `bodies.js` | Body plans by energy budget |
| `roomState.js` | Per-tick room snapshot and creep index |
| `planner.js` | Layout, spawn un-boxing, cleanup, perimeter ramparts |
| `mincut.js` | Minimum cut between exits and the base (perimeter tiles) |
| `spawner.js` | Population targets and spawning |
| `roles.js` | Creep behaviours |
| `war.js` | Offensive squads: muster, rally, march, the way into the target, clear, controller attack (Memory.war) |
| `defense.js` | Towers, holding the wall, safe mode |
| `logistics.js` | Links, terminal balancing, upgrade focus |
| `empire.js` | Helpers, couriers, scouting, claiming |
| `remote.js` | Remote mining: picking rooms, spawn requests, danger |
| `lines.js` | Roads to the sources of remote rooms and keeper mines, built and mended by the haulers |
| `industry.js` | Hub, mineral mining, terminal network, labs, boosts, factory, nukers |
| `power.js` | Observers and power banks, bank teams, the power spawn, the operator (power creep) |
| `keeper.js` | Keeper mining: the sources of a source keeper room next door, and its mineral while the empire is short of it |
| `market.js` | Selling the surplus of minerals, first-tier boosts and power, buying what the console lists; growth: pixels sold, the minerals of the upgrade boost bought, energy sold for them or, with credits to spare, bought |
| `praise.js` | The cycling room: filled at RCL 8, given up, claimed again and pushed back up by a boosted crew (off until ordered) |
| `colony.js` | Colonies on another shard: claimers, workers and boost through a portal (off until ordered) |
| `cycle.js` | Rooms of a shard of colonies that take turns at being given up and claimed again (off) |
| `adopt.js` | Memory migration and legacy creep adoption (a soldier without memory gets its kind from its body) |

## Console

Every 100 ticks: `rooms=N/GCL creeps=N cpu~X/limit bucket=N` (plus `remotes=N`
while rooms are mined remotely, `gpl=2+35%` once power has been burnt,
`banks=W47N30:1340k` for a bank a team is at, with the hits it has left,
`keeper=W46N24:Z+3src` for a keeper room whose mineral and three sources are mined,
`unboosted=37/7650` for the upgraders that gave their boost back and the units that came out of them, and
`credits=1.25M` once the script trades). Every 500 ticks a
line per room (RCL, energy, storage, sites, downgrade timer, creeps by role).
Warnings in orange, errors and safe mode in red (through
`console.logUnsafe` where the game has it: since 2026-01-25 `console.log`
shows HTML as text).

### Console commands

War: see [War](#war) above. Claiming rooms: see [Colonizing](#colonizing).
One room to RCL 8 first: see [Upgrade focus](#upgrade-focus).
Remote rooms: see [Remote mining](#remote-mining). Hub, labs and boosts: see
[Minerals, labs and the factory](#minerals-labs-and-the-factory). Power banks,
the power spawn and the operator: see [Power](#power). Selling and buying:
see [Market](#market). Faster controllers:
see [Upgrading faster, step by step](#upgrading-faster-step-by-step).

Rooms:

```js
Memory.avoidRooms = ['E11N36']        // creeps never enter these rooms (overrides config.avoidRooms)
Memory.avoidRooms = []                // disable avoidance without a deploy
delete Memory.avoidRooms              // back to the config list
Memory.empire.focus = 'W46N29'        // push this room to RCL 8 with every room's spare energy (ends by itself)
delete Memory.empire.focus            // stop the upgrade focus
Memory.empire.release = 'E11N39'      // give a room up when GCL is full so a lost room can be reclaimed
delete Memory.empire.abandoned.E11N39 // allow a released room to be taken again
Memory.empire.rank.top.join('\n')     // where the next free GCL slot goes, best first, with the score's parts
Memory.empire                         // claim target, scout queue, blacklist, abandoned rooms
```

Status:

```js
warStatus()                           // war at a glance: switches, phase, target, soldiers by kind and place,
                                      // per room want/have, what is spawning, the next body, last soldiers created
warState()                            // the same (alias)
Game.gcl.level                        // room slots; the 100-tick summary shows rooms=owned/GCL
_.filter(Game.creeps, c => c.memory.role === 'soldier').length
_.filter(Game.creeps, c => c.memory.role === 'unclaimer').map(c => c.name + ' ' + c.pos)
JSON.stringify(Memory.war)            // full war state
Game.rooms.E11N36.controller.ticksToDowngrade // controller attack progress (needs vision)
Game.rooms.E11N36.controller.safeMode // ticks of safe mode left in the target (needs vision)
```

## Tuning

`config.js`: population caps (the small worker of calm rooms: `leanWorker`,
`leanFrom`; upgraders that burn a stock: `stockWork`, `stockTerminal`; and `population.upgraderLead`, 20: at RCL 8 an
upgrader's successor is spawned ahead of time, see *Half of the boost comes
back* under [Labs](#labs)), courier/terminal thresholds (the `terminal`
block also holds the sharing of energy a room cannot use: `share`,
`shareAbove`, `shareRich`, `shareLoad`, `shareTo`, `shareLab`,
`shareRange`, `shareFarAbove`, `shareFar`, `shareWindow`, see *Energy a room cannot use goes where it
can* above), the share of upgrading that goes into the wall below level 6
(`defense.wallShare`, `wallShareTo`) and the hits it is kept at from there on
(`defense.wallKeep`), the roads to the mines (the `lines` block, see
[Roads to the mines](#roads-to-the-mines)), the `focus` block
(see [Upgrade focus](#settings-configfocus)), expansion gating,
planner intervals, the `nuker` block (see [Nukers](#settings-confignuker)), the `power` block (see [Power](#settings-configpower)), the `market` block (see [Market](#settings-configmarket)), `pixels`, `signature` (written on every controller a
claimer, reserver, unclaimer or upgrader stands next to, unless it already
carries ours), path visuals (`pathStyle`,
`pathStyleWar`), the traces of fighting creeps (`trace`, below) and the `war` block (see [War settings](#settings-configwar)).
