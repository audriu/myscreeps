/**
 * Tunables. Everything else is discovered from live game state.
 * Room names are never hard-coded.
 */
module.exports = {
    // Rooms our creeps must never enter, path through, scout, claim or
    // reclaim. Empty by default; the war squad (Memory.war.target) may still
    // attack a listed room. Console override without a deploy:
    // Memory.avoidRooms = [...] (replaces this list; [] disables it).
    avoidRooms: [],

    // Bump to re-run the one-time Memory migration (old branch data is dropped).
    version: 3,
    signature: '🐸',
    // Body layout (bodies.assemble): TOUGH in front, the other parts mixed evenly with MOVE,
    // ending on a MOVE, so a creep under fire keeps walking and fighting. false: blocks, MOVE last.
    mixBody: true,
    // Roles whose creeps do not send the game's mail "Your creep ... is under attack!". The game
    // sends it for every creep another player's creep or tower hits (never for NPC invaders or
    // keepers). A scout walks into other players' rooms and there is nothing to do about one
    // that is shot. [] turns every mail back on for the creeps spawned from then on.
    quietRoles: ['scout'],
    // Speech bubbles cost CPU; keep off unless debugging.
    say: false,
    visuals: true,
    // Draw each walking creep's path ahead of it (needs visuals). Soldiers use pathStyleWar.
    pathStyle: { stroke: '#ffffff', opacity: 0.25, lineStyle: 'dashed', strokeWidth: 0.1 },
    pathStyleWar: { stroke: '#ff3333', opacity: 0.5, lineStyle: 'dashed', strokeWidth: 0.15 },
    // Fighting creeps (these roles) get their path in pathStyleWar and, every tick, a line to
    // their goal (where they walk or what they hit): in their room when the goal is there
    // (with a ring on it, else a "-> ROOM" label over the creep) and on the world map.
    // A goal not renewed is still drawn for `keep` ticks (a creep waiting at the rally point).
    trace: {
        roles: ['soldier', 'defender', 'guard', 'escort', 'keeperKiller'],
        keep: 50,
        map: true,
        style: { color: '#ff3333', opacity: 0.35, width: 0.08 },
        goalStyle: { radius: 0.35, fill: 'transparent', stroke: '#ff3333', strokeWidth: 0.08, opacity: 0.5 },
        textStyle: { color: '#ff6666', font: 0.4, opacity: 0.7 },
        mapStyle: { color: '#ff3333', opacity: 0.25, width: 0.5 },
        // On the world map also the way it plans to go (its path in this room, the tiles
        // through the next rooms, then the rooms of its route), every mapPathStep-th tile.
        mapPath: true,
        mapPathStep: 3,
        mapPathStyle: { color: '#ff3333', opacity: 0.6, width: 0.8, lineStyle: 'dashed' },
        // The same planned way in the room view, tile by tile, in every room it crosses
        // (pathStyleWar unless roomPathStyle is set).
        roomPath: true,
        roomPathStyle: null,
    },
    // Console summary interval (ticks).
    logEvery: 100,
    // Generate pixels when the bucket is full and average CPU is comfortable (market.growth sells them).
    pixels: true,

    planner: {
        version: 1,
        interval: 100,          // ticks between planning passes per room (staggered)
        maxPassesPerTick: 3,    // planner passes allowed empire-wide per tick (CPU spikes)
        maxSitesPerRoom: 10,    // soft cap, further limited by the 100-site account limit
        spawnFreeTiles: 3,      // destroy cheap blockers until every active spawn has this many exits
        pruneInactive: true,    // remove RCL-inactive extensions/towers that sit off the checkerboard
        leftoversPerPass: 50,   // empty structures and sites of other players removed per pass (0: keep them)
        roadsFromRcl: 3,
        rampartsFromRcl: 4,     // ramparts over spawns, towers, storage and terminal
        // Once nothing else is left to build and the room has spare energy
        // (defense.workerFortify), cover these too.
        coverFromRcl: 5,
        coverTypes: ['lab', 'factory', 'powerSpawn', 'nuker', 'observer', 'link', 'extension'],
        rampartTarget: { 4: 20000, 5: 50000, 6: 100000, 7: 300000, 8: 1000000 },
        // Perimeter: a rampart line on the fewest tiles that cut every exit off
        // from the base (min-cut), keeping this many tiles of room around our
        // structures where the terrain allows. Recomputed when the base grows.
        wallFromRcl: 4,
        wallMargin: 3,
    },

    population: {
        maxBootstrapWorkers: 3,
        maxHaulers: 4,
        maxUpgraders: 4,
        maxWorkers: 3,
        maxDefenders: 2,
        // At RCL 8 the controller takes 15 energy a tick and what is not burnt on a tick is lost:
        // the upgrader's successor is spawned ahead of time, so that it stands at the controller
        // when the old one dies (or leaves for the labs to give its boost back). The lead is the
        // spawn time plus the walk plus this many ticks for the boost and a busy spawn; false: a
        // successor is spawned after the old one is gone, as in the rooms below 8.
        upgraderLead: 20,
        // Treat a controller as endangered below this fraction of its downgrade timer.
        downgradeAlarm: 0.5,
    },

    defense: {
        towerRepairMinEnergy: 600,
        // A tower mends 800 hits for 10 energy up to 5 tiles off and 200 from 20 on (a creep
        // 1000): what is worn (repairBelow) is mended only by a tower this near, the nearest one.
        // 10 tiles: 600 hits a shot. What is farther off is left to workers, the miner on a
        // source container and the upgraders beside theirs ...
        towerRepairRange: 10,
        // ... until it is down to this share of its hits (or a rampart to 5000): then the
        // nearest free tower mends it at any distance.
        towerRepairAny: 0.25,
        // Towers only grow ramparts toward the target when storage holds this much.
        fortifyMinStorage: 50000,
        // Repair non-rampart structures (roads, containers) below this fraction of max hits.
        repairBelow: 0.5,
        // With nothing to build or repair, workers thicken ramparts toward
        // planner.rampartTarget instead of upgrading, once this much energy sits in
        // storage (or in the source containers of a room without storage). They stop
        // when it falls below half. Ramparts over spawns, towers, storage and terminal
        // go first, then the rest; the room gets one extra worker for it.
        workerFortify: { storage: 20000, containers: 1500 },
        // A fortifying worker raises the weakest rampart by this many hits, then
        // moves on to whichever is weakest now, so the whole line rises evenly.
        fortifyStep: 10000,
        // The wall is raised a little at a time, spare energy or not: while the weakest rampart
        // a room keeps is below wallShareTo (planner.rampartTarget if that is lower), its
        // upgraders take wallShare fewer WORK parts and its worker puts the energy that leaves
        // into the weakest rampart instead of the controller. Above that the wall only grows
        // with spare energy (workerFortify). wallShare 0: never, as before.
        wallShare: 0.1,
        wallShareTo: 100000,
        // Safe mode starts on a breach only: a hostile hits one of our buildings behind
        // the perimeter, or breaks one of its ramparts. A rampart counts as breaking once
        // it is losing hits (repairs counted) and has no more left than the hostiles took
        // off it in the last tick times this, so safe mode is on before the wall opens.
        // Hits on creeps, on buildings outside the wall and on ramparts that hold never
        // start it.
        safeModeWallTicks: 3,
        // A rampart of the perimeter that hostiles are hitting is held up. Workers mend it
        // before anything else, rearming towers included, once it would stand fewer than
        // wallHoldTicks ticks of what it took in the last one, until it would stand twice
        // as long. Towers that cannot out-damage the hostiles repair it below
        // towerHoldTicks (the nearest ones, as few as out-repair the hits): at range a
        // tower spends five times the energy a worker does.
        wallHoldTicks: 50,
        towerHoldTicks: 20,
        // A room with a perimeter keeps up only that city wall (and ramparts over other
        // players' leftovers): no new ramparts over spawns, towers, storage and the rest,
        // and the old ones are not repaired, so they decay. false: cover and mend those too.
        wallOnly: true,
    },

    links: { minSend: 400 },

    // Offensive squads, driven from the console through Memory.war:
    //   Memory.war = { muster: true }        every room accumulates soldiers (up to maxPerRoom)
    //   Memory.war.target = 'W1N1'           march in and kill everything (soldiers go as they spawn)
    //   Memory.war.go = true                 end a gathering wait and march now
    //   delete Memory.war.target             soldiers return home (still kept while muster is on)
    //   delete Memory.war.hold               attack again after the target's safe mode (the squad
    //                                        holds at the rally room until then; set by the script)
    //   Memory.war.muster = false            stop spawning; idle soldiers recycle themselves
    // Optional: Memory.war.rally = 'W1N1' (staging room, any room; else the owned one nearest the
    // target), Memory.war.rallyAt = { x, y } (the tile in it), Memory.war.gather = true (gather at
    // the rally room first), Memory.war.wave = N (soldiers that must gather before marching;
    // default: all alive).
    war: {
        maxPerRoom: 10,         // soldiers each room keeps while mustering
        minRcl: 4,
        minStorage: 20000,      // rooms with less stored energy sit the war out (ignored with Memory.war.cheap)
        // Memory.war.cheap = true: low-energy muster. No storage gate and haulers spend the
        // terminal reserve. Soldiers never wait for energy either way: each is built from what
        // the room holds at that moment.
        priority: 480,          // below miners/haulers/upgraders, above builders
        healers: 0.2,           // share of the squad that heals (2 of 10)
        tough: 0.3,             // share of a melee or ranged soldier's non-MOVE parts that are TOUGH (hit first)
        ranged: 0.3,            // share of the fighters that shoot (the rest are melee)
        // Last stage in the target: once no uncovered enemy is left, hit the closest thing with
        // hit points that is not ours: ramparts, walls, containers, covered and ownerless
        // structures (not the controller, roads, portals, keeper lairs or power banks).
        finalSweep: true,
        razeAll: true,          // finalSweep off: after the owned structures also flatten containers
        // Outside our rooms, harmless structures (not towers, spawns, extensions, nukers or power spawns) that
        // still hold energy or other resources are left standing so it is all there when we
        // settle the room.
        spareEnergy: true,
        closestFirst: true,     // hit whatever uncovered creep or structure is nearest (false: towers/armed creeps first)
        // "Nearest" is counted along the way there, not in a straight line: one search per tick gives
        // every tile its cost in ticks to the nearest target, walking around walls where that is
        // quicker and going through a wall or hostile rampart where it is not (its hits divided by
        // what the two strongest soldiers in the room deal per tick). A wall on the way is broken by
        // whoever stands at it, strongest in front, the rest queue. false: straight-line distance, and
        // walls are only hit by a soldier whose path search came back empty.
        breach: true,
        // On the way (march, rally, walk home) soldiers turn on armed enemy creeps (ATTACK or
        // RANGED_ATTACK) that come within this many tiles; unarmed creeps are let go. 0: walk past.
        engageRange: 5,
        // Rooms where nothing is spared: walls and rampart-covered structures join the
        // closest-first pool instead of being skipped. Console: Memory.war.everything = true.
        unrestrictedRooms: [],
        // Memory.war.unclaim = true (or a number of creeps per strike, up to the free tiles at the controller): CLAIM creeps hit the target's controller every time
        // its 1000-tick attack block runs out (-300 downgrade ticks per CLAIM part; the owner
        // cannot upgrade or start safe mode while it is blocked) until it goes neutral.
        unclaimRange: 5,        // linear rooms from the spawning room (a CLAIM creep lives 600 ticks: rooms more than 540 away on foot are left out)
        unclaimSync: 350,       // ticks the first unclaimer at an open controller waits for the rest of the team
        unclaimWindow: 330,     // spawn ticks a room may spend on one team; bodies shrink to fit (more spawns, bigger bodies)
        unclaimLead: 500,       // spawn this many ticks before the controller can be attacked again (energy fill + travel)
        gather: false,          // true: the squad gathers at the rally room before marching (or Memory.war.gather = true)
        maxGather: 600,         // ticks after the target is set before a partial squad marches anyway
        gatherShare: 0.8,       // fraction of the wave that must stand at the rally point
    },

    // Long-distance haulers moving energy from rich storages into weak neighbours.
    courier: {
        donorMinStorage: 150000,
        donorStopStorage: 80000,
        recipientMaxStorage: 30000,
        maxLinearDistance: 2,
        perRecipient: 2,
    },

    // Remote mining: sources in the unowned rooms next to ours (remote.js).
    // One new room per empire pass at most, and only while the CPU bucket is
    // comfortable; a home pays for the miners, haulers, reserver and guards
    // out of its own spawn. Memory.empire.remotes holds what is mined.
    remote: {
        enabled: true,
        minRcl: 4,              // homes below this (or without storage) mine no remotes
        perRoom: 3,             // remote rooms per home (one more with a second spawn)
        depth: 2,               // 2: also rooms behind a highway, a room of ours or an unguarded room; 1: neighbours only
        maxDist: 110,           // path tiles from the home storage to a source
        maxSpawnLoad: 0.75,     // share of a home's spawn time its creeps may take, remotes included
        minBucket: 6000,        // CPU bucket needed to take on another remote
        pauseBucket: 2000,      // below this no remote creep is replaced (they die out, the load drops)
        intelTtl: 10000,        // ticks before a neighbour is scouted again
        reserve: true,          // CLAIM creeps reserve the controller: sources give 3000 instead of 1500
        reserveBelow: 1500,     // send a reserver when the reservation has fewer ticks left
        reserveClaims: 4,       // CLAIM parts per reserver at most (2 at least, else none is sent)
        containers: true,       // miners build and maintain a container under their feet
        guardMaxParts: 30,      // invader groups with more ATTACK/RANGED/HEAL parts are waited out, not fought
        playerPause: 300,       // ticks our creeps stay out after another player's armed creeps were seen
        maxRaids: 6,            // this many raids by other players within raidWindow and the room is given up for
        raidWindow: 20000,      // 20000 ticks (NPC invaders are not counted: they come to every mined room)
    },

    // Keeper mining (keeper.js): the mineral of a source keeper room next to one of ours, while
    // the empire holds less than startBelow of it, until it holds stopAbove. A killer (ranged
    // and heal, 5400 energy) shoots each keeper from three tiles; a miner and a hauler work
    // between keepers. Memory.empire.keeper = false stops it.
    keeper: {
        enabled: true,
        minRcl: 7,              // a home of this level ...
        killerEnergy: 5400,     // ... with this much energy capacity (the killer's body) ...
        minEnergy: 20000,       // ... and this much energy in storage to start
        // NPC invaders: the killer shoots them when the best healer among them heals no more than killerOutheal of
        // its damage (18 RANGED_ATTACK) and all of them together deal no more than killerStands a tick. When it
        // takes more, everyone goes home until they are gone ...
        killerDamage: 180,
        killerOutheal: 0.7,
        killerStands: 200,
        squad: 3,               // ... or until as many killers as it takes, this many at most, have gathered and go in together (1: wait them out)
        squadMargin: 100,       // fewer than that go when they do this much more damage a tick than the two best healers heal
        squadPriority: 640,     // spawn priority of the missing ones (below the home's miners and haulers, above all else)
        squadHurt: 0.4,         // one below this share of its hits leaves the fight
        squadStall: 100,        // a fight that has lasted this long gets one more
        squadLeft: 500,         // no killers are spawned for a raid with fewer ticks than this to live
        squadWait: 600,         // gathering for longer than this, the killer looks into the room again as below
        peek: 100,              // the killer looks for them from the room's edge this often
        startBelow: 50000,      // a mine starts while the empire holds less than this of its mineral ...
        stopAbove: 60000,       // ... and stops at this much (the market sells above 60,000)
        max: 2,                 // mines at once (one per home)
        lairReach: 6,           // the mineral's lair is at most this far from it ...
        otherLair: 8,           // ... and no other lair this close (two keepers: left alone)
        reach: 5,               // a keeper or invader this close to the miner's tile sends miner and hauler out ...
        leave: 25,              // ... and so does a lair this many ticks from making the next keeper
        priority: 388,          // hauler; miner +1, killer +2 (below workers, above the mineral miner)
        walk: 60,               // ticks from the home's spawn to the mine, for timing replacements
        spawnWait: 60,          // ... and what a killer's replacement may wait for a free spawn
        haulers: 1,
        haulerEnergy: 2000,     // the hauler's body (20 CARRY: 1000 a load)
        oldAge: 60,             // a killer that dies with more ticks to live than this was lost ...
        maxLost: 2,             // ... and after this many the room is left alone ...
        skip: 20000,            // ... for this many ticks (also a room whose mineral cannot be worked)
        // The room's sources (three of 4000 each, 40 energy a tick) are mined all the time, the
        // killer going round their lairs: a miner on a container at each, haulers between
        // them and the home's storage. With a keeper about they wait a few tiles off.
        sources: true,
        srcWork: 10,            // WORK of a source's miner (7 empty it in its 300 ticks)
        srcHaulers: 6,          // haulers at most (counted from the walk, from srcShare of each source's 4000 ...
        srcShare: 0.8,
        srcCorpse: 600,         // ... and from what its keeper leaves when it is shot: a fifth of its body) ...
        srcHaulerEnergy: 2500,  // ... of this body (25 CARRY: 1250 a load)
        srcGather: 6,           // a hauler fetches what lies this far around the miner's tile (the keeper's corpse) first; 0: never ...
        srcGatherMin: 50,       // ... tombstones and piles of this much energy or more
        srcSpare: 20,           // a hauler makes no trip it is too old for (the walk and this many ticks; 0: it dies with its load)
        rest: 6,                // where they wait: this far from every lair and from what it guards
        margin: 6,              // a miner is off this many ticks (and its walk) before the lair makes a keeper ...
        enter: 40,              // ... and nobody on the way there goes in with fewer than this many more
        boxRepair: 0.8,         // a miner mends its container below this share of its hits
        hurt: 0.7,              // a miner or hauler below this share of its hits goes home to the towers first
    },

    // Minerals, labs, factory and the terminal network (industry.js). One room
    // is the hub (Memory.empire.hub, picked automatically; set it from the
    // console to move it): terminals send everything that is not energy there.
    industry: {
        enabled: true,
        // Mining: an extractor and a miner only while the empire holds less than
        // mineralCap of that mineral and the room less than roomStock.
        mineralCap: 60000,
        roomStock: 30000,
        minEnergy: 0,           // storage energy a room needs before it spawns a mineral miner ...
        shortBelow: 30000,      // ... unless the empire holds less than this of its mineral: then any room mines it
        shortCalm: 300,         // ... that has not waited for energy for a miner or hauler in this many ticks
        minerEnergy: 1500,      // energy for the miner's body (2 WORK : 1 MOVE)
        // Terminal network.
        hubCap: 60000,          // the hub takes each resource up to this much (storage + terminal)
        // ... and its storage holds this much at most of everything that is not energy, so energy
        // keeps its room. Near that mark nothing more is sent to the hub; above it the largest piles
        // of base minerals and first-tier compounds go back out to the emptiest storage.
        hubMax: 800000,
        batteryCap: 300000,     // ... and this many batteries
        terminalMax: 100000,    // non-energy a terminal away from the hub holds at most
        batch: 5000,            // largest single shipment
        feeEnergy: 3000,        // energy kept in a terminal that has something to ship
        chemistAt: 3000,        // units waiting to be carried inside a room before it gets a chemist
        // Lab rooms: the rooms that upgrade most build labs of their own (one site at a time),
        // make the upgrade boost with them and keep their upgraders boosted (GH +50%, GH2O +80%,
        // XGH2O +100% progress for the same energy). Each makes about 0.25 GH2O a tick from base
        // minerals (0.45 from GH), which keeps 12 WORK parts boosted; six of them use up the
        // ghodium our minerals give (zynthium is what there is least of, 1.4 a tick). More only
        // pay when zynthium or the boost is bought (Memory.empire.market.buy), or comes out of
        // compounds we hold (`reverse`). Memory.empire.labRooms holds the rooms (picked
        // automatically, editable). A lab room at RCL 8 no longer counts: another room below 8
        // is picked, and the one at 8 keeps supplyLow of the boost for its own upgrader (15 WORK,
        // 450 a life) and gives the rest of what it makes to the others.
        labRooms: 6,            // how many rooms below RCL 8 are picked (0: only those put on the list by hand)
        labRoomsAtOnce: 3,      // ... and how many of them build their labs at the same time
        upgradeWindow: 3000,    // ticks over which the upgrading of a room is measured before it can be picked
        roomLabs: 6,            // labs in each (0: no labs away from the hub)
        roomLabsWork: 4,        // WORK parts of upgrading such a room keeps while one of its labs is being built
        // What those labs make until the room holds `keep` of it. Console override:
        // Memory.empire.roomGoals = [{ res: 'XGH2O', keep: 1500 }]
        roomGoals: [{ res: 'GH2O', keep: 1500 }],
        // A boosted upgrader gives half of its boost back at the end of its life (unboostCreep:
        // 15 of the 30 units every part took), so the same ghodium keeps up to twice as many WORK parts
        // boosted. The lab that takes the boosts off then cools down for as long as that much
        // takes to make (GH2O: 180 ticks a part, 2,700 for 15 WORK), and while it cools it can
        // neither react nor take boosts off; it still boosts, and a reaction still draws on it.
        // So the creep goes to a lab that can spare the time (unboostLabs), and when none can,
        // it upgrades to its last tick as before.
        unboost: true,
        // 'free': only labs that never react (the two reagent labs, the one that keeps the boost
        // ready, the hub's loaded war labs); 'idle': also a lab that reacts, while the room has
        // nothing to react; 'any': any lab.
        unboostLabs: 'idle',
        unboostMargin: 15,      // ticks an upgrader keeps in hand on top of the walk to the lab (and a quarter of the walk)
        // An upgrader takes its boost fresh from the spawn, and what the lab did not hold at that
        // moment it used to do without for its whole life (4 of 15 WORK parts boosted, with the
        // next batch in the lab a hundred ticks later). Now one with unboosted WORK parts looks at
        // the labs again every boostAgain ticks and goes back when a lab holds enough for five of
        // them (or for all that are left), as long as it has boostAgainTtl ticks to live. 0: once
        // only. It needs `unboost`: on its own a second boost on an older creep wastes boost.
        boostAgain: 50,
        boostAgainTtl: 400,
        // What the labs need comes by terminal: a room holding less than supplyLow of a reagent
        // is topped up to `supply`, from the hub (what that holds beyond supplyFloor) or from
        // any other room with `supply` to spare. A lab room keeps twice `supply` of each.
        supply: 1500,
        supplyLow: 500,
        supplyFloor: 10000,
        // Labs (the hub's and the lab rooms').
        labBatch: 1000,         // units of product per reaction run at least ...
        labRun: 400,            // ... and what the labs that react make in this many ticks (3000 at most): the hub's
                                // eight make 3000 ZK, UL or G a run, a lab room's three stay at labBatch
        reagentLow: 1000,       // a reagent lab is refilled when it holds less than this (and the run needs more)
        labMin: 200,            // a reaction needs this much of each reagent in the room
        // What the labs make, in this order, until the room holds `keep` of it. Reagents that
        // are missing are made first. Console override: Memory.empire.labGoals = [{ res, keep }].
        goals: [{ res: 'GH', keep: 3000 }],
        // The hub makes these first, before `goals` or the armory's: ghodium (mostly out of the
        // GO we hold, see `reverse`) for the lab rooms, then the upgrade boost. Console override:
        // Memory.empire.upgradeGoals = [{ res, keep }] ([] makes the hub go straight to its goals).
        upgradeGoals: [{ res: 'G', keep: 5000 }, { res: 'GH', keep: 20000 }],
        // Compounds the labs break back into their reagents (reverseReaction) when a reaction
        // lacks one of those: GO gives ghodium in one step, ZH and ZO the zynthium there is
        // least of. Never one that the reaction is on the way to making. [] turns it off.
        reverse: ['GO', 'ZH', 'ZO', 'KH', 'KO', 'UH', 'UO', 'LH', 'LO'],
        // The hub with an armory (Memory.rooms[hub].armory = { x, y }: all labs at that spot)
        // makes war boosts instead: the strongest tier for TOUGH, HEAL, ATTACK, RANGED_ATTACK
        // and MOVE, 5000 of each first, then up to 20000. Console override: armory.goals.
        armoryGoals: [
            { res: 'XGHO2', keep: 5000 }, { res: 'XLHO2', keep: 5000 }, { res: 'XUH2O', keep: 5000 },
            { res: 'XKHO2', keep: 5000 }, { res: 'XZHO2', keep: 5000 },
            { res: 'XGHO2', keep: 20000 }, { res: 'XLHO2', keep: 20000 }, { res: 'XUH2O', keep: 20000 },
            { res: 'XKHO2', keep: 20000 }, { res: 'XZHO2', keep: 20000 },
        ],
        // Memory.war.boost = true: one lab per body part in this order, loaded with the
        // strongest boost in stock. A soldier takes boosts only from the labs of the room it was
        // spawned in (so only the hub's soldiers are boosted), then goes on.
        warBoosts: [ATTACK, HEAL, TOUGH, RANGED_ATTACK, MOVE],
        // Labs left over once each of those has one (the middle of the armory excepted) take a
        // second load of these, the most used first: every soldier has as many MOVE as other parts.
        warBoostsTwice: [MOVE, ATTACK, TOUGH, HEAL, RANGED_ATTACK],
        warChemists: 3,         // chemists the hub keeps while Memory.war.boost is on (spawned before soldiers)
        // Without a war the hub's labs keep one load of each of these ready (from six labs on;
        // five stay on the reactions), so Memory.war.boost needs no time to load them. [] turns it
        // off: all labs on the upgrade boost.
        readyBoosts: [],
        // A room with leftovers of another player and no storage or terminal of its own: their
        // stores take no deposits, so `porters` (CARRY/MOVE, spawned there) carry it all, boosts
        // first, to the nearest owned room with a terminal within `porterRange` rooms by road.
        porters: 3,
        porterRange: 3,
        // Salvage: stores of players who left, in rooms nobody owns or reserves (no keepers,
        // invader cores or armed players), found by scouts and any creep passing by. Porters
        // (priority 520: after miners and haulers, before upgraders) from the nearest base
        // (our terminal, storage with 50k room, a spawn)
        // within salvageRange rooms by a road around other players' towers carry them home:
        // boosts first, then batteries, the rest, and energy from piles of salvageEnergyMin.
        salvage: true,
        salvageRange: 5,
        salvageMin: 2000,       // units in a room before porters go
        salvageEnergyMin: 10000,
        salvageRooms: 3,        // rooms emptied at once, the richest (boosts counting 5x) first
        salvageScout: 20000,    // ticks before a room around a base is scouted again
        salvageStale: 40000,    // older intel sends no porters (the room is scouted again first)
        factoryMin: 5000,       // batteries in the empire before the hub builds a factory (RCL7)
    },

    // Market (market.js). Selling is automatic: base minerals and first-tier compounds the empire
    // holds beyond `stock` go to the best buy order within reach or into a sell order of ours,
    // never below a floor from the 14-day price history. Buying: only what the console lists.
    //   Memory.empire.market.buy = { energy: { price: 12 } }          energy at 12 Cr at most, the way included
    //   Memory.empire.market.buy = { XGH2O: { price: 300, stock: 20000 } }   until the empire holds 20000
    //   Memory.empire.market.keep = 100000        credits the script never goes below
    //   Memory.empire.market.stock = { U: 100000, XUH2O: 30000 }      keep this much (also sells what is not sold otherwise)
    //   Memory.empire.market.min = { H: 30 }      never sell H below 30 Cr
    //   Memory.empire.market.sell = false         stop selling;   Memory.empire.market.off = true   no trading at all
    market: {
        enabled: true,
        sell: true,
        perPass: 2,             // resources looked at per empire pass (20 ticks)
        stock: 60000,           // of each base mineral and first-tier compound the empire keeps this much ...
        never: ['GH', 'GO'],    // ... and of these everything (the upgrade boost, ghodium oxide)
        // ... and of these as much as it says: every GH2O takes two H and an O, and the labs
        // can turn over 70,000 H a day; power is burnt at a few thousand a day and sells at
        // 2500 Cr (anything else named here is sold above its number too).
        stocks: { H: 150000, O: 100000, power: 4000 },
        perRoom: 3,             // different resources a room offers at once (two batches of each wait in its terminal)
        batch: 5000,            // most units per deal
        orderSize: 10000,       // most units in one order of ours
        orderMin: 1000,         // ... and no order for less
        bookMin: 1000,          // other players' orders smaller than this do not move our prices
        historyDays: 7,         // price history used (days, weighted by volume)
        historyTtl: 500,        // ticks a price from the history is kept
        minVolume: 5000,        // units traded in those days before the price counts as known
        sellAt: 0.85,           // the least we take, as a share of the usual price (after the fee or the energy for the way)
        askAt: 1.1,             // our asking price when nobody else offers any, as a share of the usual price
        askMax: 1.5,            // ... and the most we ever ask
        maxFee: 0.25,           // a deal may cost this share of the amount in energy for the way (0.25: about 8 rooms) ...
        maxFeeValue: 0.05,      // ... or more, while that energy is worth no more than this share of the price
        energyFloor: 2000,      // energy a terminal keeps when it pays for a deal
        seed: 50000,            // credits of the present balance the script may use for order fees (the rest is `keep`)
        mineAt: 2,              // a mineral trading at this many times the price of energy is mined for sale ...
        mineAhead: 20000,       // ... up to this much beyond `stock`
        // Buying (only what Memory.empire.market.buy lists).
        bidAt: 0.95,            // our bid when nobody else bids, as a share of the usual price
        bidFloor: 0.5,          // other players' bids below this share of the usual price (of our cap without one) do not count; with a cap of ours below it nothing is bid
        takeAt: 1.05,           // a sell order is taken when it costs no more than this share of the usual price (and the cap)
        energyStock: 100000,    // bought energy goes to the room with the least, while that holds less than this
        energyOrder: 50000,     // units per energy order
        // Growth: every credit and pixel goes into GCL (Memory.empire.market.growth = false stops it).
        growth: {
            enabled: true,
            pixels: true,           // the account's pixels are sold to the best bids ...
            pixelAt: 0.9,           // ... never below this share of their usual price
            pixelMin: 30000,        // ... nor below this (Memory.empire.market.min.pixel raises it)
            pixelKeep: 0,           // pixels kept (Memory.empire.market.keepPixels)
            pixelDeals: 4,          // deals per pass (the game allows 10 a tick)
            energy: true,           // a buy order of energy for every room below RCL8 with a storage and a terminal ...
            energyTo: 200000,       // ... while its storage and terminal hold less than this
            energyLot: 50000,       // units per order
            energyMax: 1.5,         // the most we bid, as a share of the usual price (a cent over the best other bid)
            perPass: 6,             // orders placed or repriced per pass
            boosts: true,           // GH, GH2O, XGH2O bought for the lab rooms while their points cost less than bought energy's
            boostUse: 0.7,          // share of its life a boosted WORK part upgrades (what a boost is worth)
            boostStock: 15000,      // of each the empire holds at most
            boostLot: 2000,         // units per order: a bid of 10,000 at 3000 Cr held 28M back that energy could have had
            inputs: true,           // what ghodium is made of is bought for the hub's labs ...
            inputList: ['ZK', 'UL'],
            inputAt: 0.6,           // ... while the pair costs no more than this share of what the ghodium is worth as GH
            inputMax: 1.2,          // ... each at this share of its usual price at most
            inputStock: 6000,       // ... while the empire holds less than this of it
            inputLot: 3000,         // units per order
            // H and O (a GH2O takes two and one besides its ghodium) are bought while the empire
            // holds less than this and the two H and the O cost no more than chainAt of what the
            // GH2O is worth. The hub passes on to the lab rooms only what it holds above
            // industry.supplyFloor (10000): a number at or below that would feed nobody.
            chain: { H: 25000, O: 15000 },
            chainAt: 0.4,
        },
    },

    // Nukers (industry.js): every RCL8 room builds one and keeps it loaded (300k energy, 5000 G),
    // ready to launch. Ghodium comes from the hub (its labs make G first while a nuker lacks it;
    // other rooms keep G for their own nuker instead of shipping it). Energy is loaded only from
    // what the storage holds above fillAbove, never while towers need energy or hostiles are in.
    // Workers build everything else first. Launching is left to the
    // console: Game.getObjectById(id).launchNuke(new RoomPosition(x, y, 'W1N1')).
    nuker: {
        enabled: true,
        // 'hub': only the hub builds and loads one (a room that already has one keeps it loaded);
        // 'all': every RCL8 room does. Each costs 400k energy and 5000 G that the controllers
        // and the upgrade boost would otherwise get.
        rooms: 'hub',
        buildEnergy: 150000,    // energy in the room's storage and terminal before the planner places the nuker (it costs 100k)
        fillAbove: 50000,       // storage energy kept back from the nuker
        fund: true,             // a nuker that lacks energy gets what the terminals hold (its own room's and the others') ...
        fundKeep: 10000,        // ... above this much, which stays in each of them for what it sends
        fundMin: 2000,          // ... in shipments of this size at least
        beforeFocus: true,      // a donor of the upgrade focus fills its nuker before it gives (false: gives first)
    },

    // Power (power.js). Observers watch the highways for power banks, teams of an attacker
    // and a healer break them (a bank returns half of every hit) and haulers carry the power
    // home; the hub's power spawn turns power and energy into Global Power Level; each level
    // goes into an operator (power creep) that works in the hub. Everything waits for RCL8:
    // the observer and the power spawn are RCL8 structures.
    //   Memory.empire.banks                what is known of banks (room -> power, hits, team)
    //   Memory.empire.banks.W10N5.skip = Game.time + 5000     leave that bank alone
    //   Memory.empire.noBanks = true       no new teams (one that is out finishes)
    //   Memory.empire.noBurn = true        the power spawn is not loaded; the power waits in the storage
    power: {
        enabled: true,
        observerEnergy: 20000,  // storage energy before an RCL8 room places its observer (it costs 8k)
        spawnEnergy: 120000,    // ... and before the hub places its power spawn (100k), once there is power to burn
        scanRange: 5,           // an observer watches the highway rooms this many rooms around it (10 at most)
        scanEvery: 3,           // ticks between two looks
        banks: true,            // false: banks are recorded, nobody is sent
        bankRange: 5,           // rooms by road from the base to the bank at most
        bankMinPower: 3000,     // smaller banks are left alone (3000 sell for what the team costs twice over)
        // No new team while this much power is in stock. The market sells what the empire holds
        // above market.stocks.power (4000), so the stock no longer stands in the way: on
        // 2026-12-23 6117 waited, burnt at 129 in 1500 ticks, and no bank had been touched for weeks.
        bankStock: 8000,
        bankMinEnergy: 50000,   // storage energy a base needs to send a team (three pairs and their haulers cost 40k)
        // Ticks between two teams from one base. The hub spares about 7 energy a tick; a team
        // takes 50,000 of it, and what is left above processAbove burns power at 50 a unit.
        // With a bank in range all the time and no rest every spare unit went to teams
        // (2026-12-23: the storage fell from 60k to 23k and the power spawn stood still).
        // 10000: about a third of what the hub spares is burnt, the rest breaks banks. 0: no rest.
        bankEvery: 10000,
        // Only RCL8 rooms send teams: there a pair deals 600 a tick and three pairs break a bank
        // in one lifetime. An RCL7 room (420 a tick, 5400 energy for one healer) may be let in
        // with 7; it needs replacements and takes much longer to fill its extensions for them.
        bankMinRcl: 8,
        bankTeams: 3,           // pairs at one bank at most (also limited by the free tiles around it)
        bankRaids: 1,           // banks worked at the same time
        bankMargin: 300,        // ticks of the bank's life the plan leaves unused
        haulerSlack: 50,        // ticks the haulers are sent ahead of the last hit
        processAbove: 60000,    // storage energy above which the power spawn burns power (50 energy each)
        // A room first builds and loads its nuker (config.nuker), then its power spawn: that job
        // ends, this one never does. false: the power spawn first, the nuker with what is left.
        afterNuker: true,
        operator: true,         // false: no power creep is created or given powers (yours are still run)
        operatorRenew: 500,     // ticks of life left at which it walks to the power spawn (a renewal is free)
        // Powers in the order they are taken, one per level. An entry the creep's level does not
        // allow yet is passed over until it does (REGEN_SOURCE opens at level 10). OPERATE_LAB
        // comes first: the hub's labs make the ghodium every upgrade boost starts from, and a
        // lab under it turns out 7 a reaction instead of 5 (9 at level 2) for 10 ops per 1000 ticks.
        operatorBuild: [
            PWR_GENERATE_OPS, PWR_OPERATE_LAB, PWR_GENERATE_OPS, PWR_OPERATE_LAB, PWR_OPERATE_EXTENSION,
            PWR_OPERATE_SPAWN, PWR_OPERATE_TOWER, PWR_GENERATE_OPS, PWR_OPERATE_LAB, PWR_OPERATE_STORAGE,
            PWR_REGEN_SOURCE, PWR_REGEN_SOURCE, PWR_REGEN_SOURCE, PWR_OPERATE_POWER, PWR_REGEN_SOURCE,
            PWR_GENERATE_OPS, PWR_OPERATE_LAB, PWR_OPERATE_EXTENSION, PWR_OPERATE_SPAWN, PWR_OPERATE_EXTENSION,
            PWR_OPERATE_CONTROLLER, PWR_OPERATE_CONTROLLER, PWR_OPERATE_CONTROLLER, PWR_OPERATE_CONTROLLER, PWR_OPERATE_CONTROLLER,
        ],
    },

    terminal: {
        interval: 100,
        keep: 40000,            // energy haulers keep in each active terminal
        donorStorage: 400000,
        receiverStorage: 150000,
        amount: 25000,
        // Energy a room cannot use goes to rooms that can (logistics.shareEnergy). A controller
        // at RCL8 takes 15 energy a tick at most: what a room at RCL8 holds in its storage above
        // shareAbove is shared; below 8 the upgraders are at their most from a storage of 150k
        // on: what it holds above shareRich is. Haulers keep shareLoad of it in the terminal,
        // which sends it every 20 ticks to a room below 8 within shareRange with less than
        // shareTo in its storage (the one that holds and got least; a lab room, whose upgraders
        // are boosted, counts shareLab less). Its upgraders take one WORK part more for each
        // energy a tick that arrived over the last shareWindow ticks. The hub never shares.
        share: true,
        shareAbove: 40000,
        shareRich: 150000,
        shareLoad: 20000,
        shareTo: 50000,
        shareLab: 20000,
        shareRange: 5,          // rooms (linear) a shipment goes at most: the fee is 3% of it at 1 room, 15% at 5
        shareWindow: 3000,
    },

    // Upgrade focus (logistics.js): one room is pushed to RCL 8 with the energy of the others.
    //   Memory.empire.focus = 'W1N1'    start; the room needs a terminal. Ends by itself at RCL 8.
    //   delete Memory.empire.focus      stop now
    // Every other room with a storage and a terminal is a donor: it keeps upgrading with
    // donorWork WORK parts only, and what its storage holds above donorKeep goes to its
    // terminal and from there to the focus room.
    focus: {
        enabled: true,
        maxWork: 174,           // WORK parts upgrading in the focus room at most (1 energy a tick each): 6 upgraders of 29
        minWork: 15,            // ... and at least, however little energy is in stock
        workStock: 1000,        // energy in stock (storage + terminal above the reserve) per WORK part
        upgraderWork: 29,       // WORK parts per upgrader (50 parts with its CARRY and MOVE)
        upgraders: 6,           // upgraders at most
        replaceAt: 250,         // an upgrader or hauler with fewer ticks to live is replaced already
        haulers: 6,             // haulers at most (population.maxHaulers elsewhere), each of full size
        // Its haulers and chemist take the carry boost and its workers the build and repair
        // boost from the hub's labs while the stock lasts (false: only upgraders are boosted).
        roleBoosts: true,
        linkRate: 50,           // energy a tick the links bring to the controller; haulers carry the rest
        reserve: 20000,         // energy (storage + terminal) the focus room does not upgrade away
        terminalFloor: 5000,    // energy left in its terminal
        freeTerminal: 10000,    // nothing is sent while its terminal has less room than this
        donorWork: 2,           // WORK parts a donor keeps upgrading (enough to hold the downgrade timer)
        donorKeep: 25000,       // storage energy a donor keeps for itself
        donorLoad: 15000,       // energy haulers put into a donor's terminal to be sent
        minSend: 2000,          // smallest shipment
    },

    expansion: {
        enabled: true,
        minBucket: 8000,
        funderMinRcl: 5,
        // Storage energy a funder (it sends the claimer and the scout: 700 energy) needs. Every
        // room upgrades with what it gets, so storages stand near empty: at 50k no room was a
        // funder on 2026-12-20 and a free GCL slot would have stayed free.
        funderMinStorage: 0,
        allRoomsMinRcl: 3,      // never claim while any owned room is weaker than this
        maxLinearDistance: 2,
        helpers: 3,             // workers sent to a claimed room without a spawn
        helperMinRcl: 4,        // the full team only comes from a room at least this developed
        minHelpers: 1,          // otherwise any room with a working spawn sends this many
        claimTimeout: 4000,
        // A claim's target reserved by somebody else: the claimer takes the reservation
        // down with attackController (a tick per CLAIM part every tick), then claims.
        lockClaims: 25,         // CLAIM parts of such a claimer at most (650 energy each with its MOVE)
        lockMargin: 2,          // parts on top of what the reservation needs: the holder's reserver adds a tick per CLAIM part
        rankEvery: 1000,        // ticks between refreshes of Memory.empire.rank while no GCL slot is free
        rankShow: 8,            // rooms listed there, best first
    },

    // Rooms whose controller was lost while our buildings still stand are
    // claimed back before any new expansion, from the nearest capable room.
    reclaim: {
        enabled: true,
        minStructures: 5,       // without a surviving spawn, this many owned structures still qualify
        spawnerMinRcl: 3,       // a claimer costs 650 energy
        // Rooms of road at most from the room that sends the claimer (a CLAIM creep lives 600 ticks,
        // a room takes it about 50); the ranking takes 40 a room off beyond the first. 3 until
        // 2026-12-20, which left W42N29 (our spawn, 30 extensions, 2 towers, a storage) out: 6 rooms
        // from W46N29, its only way in being the highway.
        maxLinearDistance: 6,
        retry: 20000,           // ticks before a timed-out reclaim is tried again
    },

    cpu: {
        plannerMinBucket: 1000,
        empireMinBucket: 3000,
    },
};
