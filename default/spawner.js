/**
 * Per-room spawning. Needs are derived from live state every tick; bodies are
 * sized to the room's capacity and the spawn waits for energy instead of
 * producing tiny creeps (except in emergencies, which shrink to fit).
 */
const config = require('config');
const util = require('util');
const bodies = require('bodies');
const roomState = require('roomState');
const war = require('war');
const defense = require('defense');
const remote = require('remote');
const industry = require('industry');
const logistics = require('logistics');
const praise = require('praise');

const POP = config.population;
const FOCUS = config.focus;

function alive(list, minTtl) {
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c.spawning || c.ticksToLive == null || c.ticksToLive > minTtl) n++;
    }
    return n;
}

function sumParts(list, type) {
    let n = 0;
    for (let i = 0; i < list.length; i++) n += util.countParts(list[i], type);
    return n;
}

/** Path length from the anchor to a source (cached ~1500 ticks). */
function haulDistance(st, src) {
    const rh = util.roomHeap(st.name);
    rh.dist = rh.dist || {};
    const entry = rh.dist[src.id];
    if (entry && Game.time - entry.t < 1500) return entry.d;
    const goal = src.container ? { pos: src.container.pos, range: 0 } : { pos: src.pos, range: 1 };
    // (The storage may stand by the controller, far from the spawn: that is where the energy goes.)
    const home = POP.haulByStorage && st.storage ? st.storage.pos : st.anchor;
    const res = PathFinder.search(home, goal, { maxRooms: 1, maxOps: POP.haulByStorage ? 4000 : 2000, plainCost: 2, swampCost: 10 });
    const d = res.path.length || 25;
    rh.dist[src.id] = { t: Game.time, d };
    return d;
}

/** CARRY parts for what the spawn and its extensions are filled with from a storage that stands `d` tiles off. */
function fillCarry(st) {
    const rh = util.roomHeap(st.name);
    if (!rh.fillDist || Game.time - rh.fillDist.t > 1500) {
        const res = PathFinder.search(st.storage.pos, { pos: st.anchor, range: 2 }, { maxRooms: 1, maxOps: 4000, plainCost: 2, swampCost: 10 });
        rh.fillDist = { t: Game.time, d: res.path.length || 5 };
    }
    // What the creeps of the room cost in their lifetime, there and back.
    let cost = 0;
    for (const role in st.creeps) for (let i = 0; i < st.creeps[role].length; i++) cost += util.bodyCost(st.creeps[role][i].body.map(p => p.type));
    return Math.ceil(cost / CREEP_LIFE_TIME * (2 * rh.fillDist.d + 10) / CARRY_CAPACITY);
}

/** Path length from the storage to the controller container (cached ~1500 ticks). */
function feedDistance(st) {
    const rh = util.roomHeap(st.name);
    if (rh.feedDist && Game.time - rh.feedDist.t < 1500) return rh.feedDist.d;
    const from = st.storage ? st.storage.pos : st.anchor;
    const res = PathFinder.search(from, { pos: st.ctrlContainer.pos, range: 1 }, { maxRooms: 1, maxOps: 4000, plainCost: 2, swampCost: 10 });
    const d = res.incomplete || !res.path.length ? 25 : res.path.length;
    rh.feedDist = { t: Game.time, d };
    return d;
}

/**
 * Ticks an upgrader of this many parts needs from the start of its spawning to its place at the
 * controller: the spawn time, the way from the spawn (path cost: 1 a tile of road, 2 of plain;
 * cached ~1500 ticks) and config.population.upgraderLead for the boost and a busy spawn.
 */
function upgraderLead(st, parts) {
    const rh = util.roomHeap(st.name);
    if (!rh.ctrlDist || Game.time - rh.ctrlDist.t >= 1500) {
        const from = st.spawns.length ? st.spawns[0].pos : st.anchor;
        const res = PathFinder.search(from, { pos: st.ctrl.pos, range: 3 }, {
            maxRooms: 1, maxOps: 4000, plainCost: 2, swampCost: 10, roomCallback: name => util.routeMatrix(name),
        });
        rh.ctrlDist = { t: Game.time, d: res.incomplete ? 50 : res.cost };
    }
    return parts * CREEP_SPAWN_TIME + rh.ctrlDist.d + POP.upgraderLead;
}

/**
 * WORK parts beyond the usual that burn a room's stock (config.population.stockWork). Bought energy arrives in the terminal and
 * stays there: what that holds above stockTerminal counts too (268,000 lay in one room's while 24 WORK upgraded).
 */
function stockWork(st) {
    const S = POP.stockWork;
    if (!S || !st.storage || st.rcl < (S.rcl || 5) || st.rcl >= 8) return 0;
    const bank = POP.stockTerminal && st.terminal && st.terminal.my ? Math.max(0, (st.terminal.store[RESOURCE_ENERGY] || 0) - POP.stockTerminal) : 0;
    return util.clamp(Math.floor(((st.storage.store[RESOURCE_ENERGY] || 0) + bank - S.from) / S.per), 0, S.most);
}

function upgraderWorkWanted(st) {
    const storageEnergy = st.storage ? (st.storage.store[RESOURCE_ENERGY] || 0) : 0;
    const cyc = require('cycle').state(st.name);
    if (cyc === 'crew') return config.cycle.crewWork;
    if (require('colony').exporting(st)) return st.downgrade ? 6 : config.colony.exportWork;
    if (st.rcl === 8) {
        // Saving for its nuker, building or loading it (config.nuker.rooms: the hub by default):
        // the controller only gets what holds its level.
        if (industry.nukerPending(st)) return 3;
        // The hub's labs, terminal fees, nuker and power spawn live on its storage.
        if (industry.isHub(st.name)) return storageEnergy > 300000 ? 15 : storageEnergy > 100000 ? 8 : 3;
        // Any other room: a controller at RCL8 takes 15 energy a tick, and every one of them
        // counts toward GCL; the rooms below 8 get what is left (logistics.shareEnergy). It
        // used to be 3 WORK up to a storage of 100k: W51N26 went from 23 points a tick at
        // RCL7 to 3 at RCL8.
        return CONTROLLER_MAX_UPGRADE_PER_TICK;
    }
    // Upgrade focus: the focus room burns what the empire sends it, a donor only holds its level.
    if (logistics.isFocus(st.name)) return logistics.focusWork(st);
    if (logistics.isDonor(st)) return FOCUS.donorWork;
    // The hub's labs and factory, and the first storage or terminal of a room that has no
    // storage: the income goes into those sites before it goes into the controller.
    if ((industry.isHub(st.name) || !st.storage || (POP.buildFirst && !st.terminal)) && !st.downgrade) {
        let owed = 0;
        for (let i = 0; i < st.sites.length; i++) owed += st.sites[i].progressTotal - st.sites[i].progress;
        if (owed > 20000) return util.clamp(6 + Math.floor(storageEnergy / 20000), 2, 24);
    }
    // A lab room building one of its labs (config.industry.roomLabs): the same, down to
    // roomLabsWork, so the lab stands within a day and the boost pays the pause back.
    if (industry.labRoom(st) && !st.downgrade) {
        let owed = 0;
        for (let i = 0; i < st.sites.length; i++) {
            if (st.sites[i].structureType === STRUCTURE_LAB) owed += st.sites[i].progressTotal - st.sites[i].progress;
        }
        if (owed > 5000) return util.clamp(config.industry.roomLabsWork + Math.floor(storageEnergy / 20000), 2, 24);
    }
    let w = st.sources.length * 10 - 4 - (st.sites.length ? 4 : 0);
    if (storageEnergy > 50000) w += 5;
    if (storageEnergy > 150000) w += 5;
    if (storageEnergy > 400000) w += 6;
    // Energy arriving from outside (couriers, remote mines, the surplus of rooms at RCL8) or
    // piling up at the controller.
    const shipped = logistics.inflowWork(st.name);
    w += st.count('courier') * 4 + remote.income(st.name) + shipped;
    if (st.ctrlContainer && (st.ctrlContainer.store[RESOURCE_ENERGY] || 0) > 1500) w += 3;
    // Beyond that, a stock that grows is burnt: what a full storage cannot take rots at the mines.
    const S = POP.stockWork;
    const over = stockWork(st);
    // (Given up and claimed again with its stock: cycle.js.)
    const more = cyc === 'up' ? util.clamp(Math.floor((storageEnergy - config.cycle.workFrom) / config.cycle.workPer), 0, config.cycle.work - 24) : 0;
    w = util.clamp(w + Math.max(over, more), 2, 24 + shipped + Math.max(over, more));
    // A share of it goes into the wall while that is below its goal (config.defense.wallShare).
    if (defense.wallShare(st)) w = Math.max(2, Math.round(w * (1 - config.defense.wallShare)));
    // A home that is paying for a keeper mine leaves it the energy.
    if (st.rcl < 8 && storageEnergy < 60000 && require('keeper').investing(st)) w = Math.min(w, config.keeper.investWork);
    if (st.downgrade) w = Math.max(w, 6);
    return w;
}

function wants(room, st) {
    const list = [];
    const n = st.count;
    const roadsOk = st.roads >= 10;

    const miners = st.creeps.miner || [];
    const haulers = st.creeps.hauler || [];
    const workers = st.creeps.worker || [];
    const upgraders = st.creeps.upgrader || [];
    const defenders = st.creeps.defender || [];

    // Nobody alive who can carry energy: get anything out of the door.
    if (!alive(miners, 0) && !alive(haulers, 0) && !alive(workers, 0)) {
        list.push({ role: 'worker', count: 1, have: 0, priority: 1000, shrink: true, body: e => bodies.worker(e) });
    }

    if (st.danger && (!st.towers.length || st.towers.every(t => (t.store[RESOURCE_ENERGY] || 0) < 50))) {
        list.push({
            role: 'defender',
            count: Math.min(POP.maxDefenders, st.hostiles.length),
            have: alive(defenders, 0),
            priority: 900,
            shrink: true,
            // Only one that out-damages the healing of some hostile: any other is fed to them.
            body: e => {
                const body = bodies.defender(e);
                return defense.beatable(st, body) ? body : null;
            },
        });
    }

    // Hostiles the towers cannot wear down are breaking a rampart of the wall: workers mend
    // it, for a fifth of what the towers spend on it at range. One more while they have
    // fewer WORK parts than that takes (defense.holdWork), up to population.maxWorkers,
    // as big as the energy at hand allows and none too small to matter.
    const holdWork = defense.holdWork(st);
    if (holdWork && alive(workers, 30) < POP.maxWorkers) {
        let work = 0;
        for (let i = 0; i < workers.length; i++) {
            if (workers[i].spawning || workers[i].ticksToLive > 30) work += util.countParts(workers[i], WORK);
        }
        if (work < holdWork) {
            list.push({
                role: 'worker',
                count: alive(workers, 30) + 1,
                have: alive(workers, 30),
                priority: 900,
                shrink: true,
                body: e => (e >= 400 ? bodies.worker(e) : null),
            });
        }
    }

    if (st.downgrade && !st.bootstrap && alive(upgraders, 50) === 0) {
        list.push({ role: 'upgrader', count: 1, have: 0, priority: 950, shrink: true, body: e => bodies.upgrader(e, 20) });
    }

    // Economy down (no miner and no hauler alive): a couple of generalists get
    // things moving while the first miner/hauler pair is being funded.
    if (st.bootstrap) {
        const want = Math.min(POP.maxBootstrapWorkers, Math.max(2, st.sources.length));
        if (alive(workers, 30) < want) {
            list.push({ role: 'worker', count: want, have: alive(workers, 30), priority: 810, shrink: true, body: e => bodies.worker(e) });
        }
    }

    // Static miners: one per source. Miners without an assignment yet count
    // against whichever source is still free.
    const haulersAlive = alive(haulers, 0);
    const minersAlive = alive(miners, 0);
    const fullWork = util.countParts({ body: bodies.miner(st.cap).map(p => ({ type: p })) }, WORK);
    let spare = 0;
    for (let j = 0; j < miners.length; j++) {
        const c = miners[j];
        if (!c.memory.sourceId && (c.spawning || c.ticksToLive == null || c.ticksToLive > 60)) spare++;
    }
    for (let i = 0; i < st.sources.length; i++) {
        const src = st.sources[i];
        let work = 0;
        let count = 0;
        for (let j = 0; j < miners.length; j++) {
            const c = miners[j];
            if (c.memory.sourceId === src.id && (c.spawning || c.ticksToLive == null || c.ticksToLive > 60)) {
                work += util.countParts(c, WORK);
                count++;
            }
        }
        if (!count && spare > 0) {
            spare--;
            count++;
            work += fullWork;
        }
        // Covered when the miner(s) there have (nearly) the WORK the room can afford.
        if (count && (work >= Math.min(5, fullWork) || count >= 2)) continue;
        list.push({
            role: 'miner',
            count: 1,
            have: 0,
            priority: count ? 650 : 820,
            // Economy down, or nobody mining at all (a hauler alone brings no
            // income, and with empty extensions the spawn never holds more than
            // 300): any miner now beats a perfect one later.
            shrink: (st.bootstrap || minersAlive === 0) && st.energy >= 250,
            memory: { sourceId: src.id },
            body: e => bodies.miner(e),
        });
    }

    // Haulers sized by carry parts needed for the room's haul distances.
    let containerEnergy = 0;
    for (let i = 0; i < st.sources.length; i++) {
        if (st.sources[i].container) containerEnergy += (st.sources[i].container.store[RESOURCE_ENERGY] || 0);
    }
    if (minersAlive > 0 || containerEnergy > 500 || (st.storage && (st.storage.store[RESOURCE_ENERGY] || 0) > 1000)) {
        let wantedCarry = 0;
        const linked = POP.haulByStorage && (st.storageLink || st.ctrlLink);
        for (let i = 0; i < st.sources.length; i++) wantedCarry += linked && st.sources[i].link ? 2 : Math.ceil(haulDistance(st, st.sources[i]) * 0.4) + 2;
        if (st.storage) wantedCarry += 4;
        // What the remote haulers bring to storage still has to reach the spawn and the controller.
        if (POP.haulByStorage && st.storage && st.byCtrl) wantedCarry += fillCarry(st);
        else wantedCarry += Math.ceil(remote.income(st.name) / 2);
        // Upgrade focus: what the upgraders burn beyond what the links bring is carried to
        // the controller container (round trips from the storage).
        const focus = logistics.pushed(st.name);
        // A young room has no links: two haulers counted to the last CARRY left 6000 beside each source.
        const young = st.storage && st.rcl < POP.haulBelow;
        if (young) wantedCarry = Math.ceil(wantedCarry * POP.haulSpare);
        const maxHaulers = focus ? Math.max(POP.maxHaulers, FOCUS.haulers) : young ? Math.max(POP.maxHaulers, POP.haulMost) : POP.maxHaulers;
        // (The stock that is burnt beyond the income is carried to the controller as well.)
        if (!focus && POP.stockTerminal && st.ctrlContainer) wantedCarry += Math.ceil(1.2 * stockWork(st) * (2 * feedDistance(st) + 10) / CARRY_CAPACITY);
        if (focus && st.ctrlContainer) {
            // A round trip with some waiting at both ends, and a third on top: haulers walk in
            // a row and also fill the spawn for each 4000-energy upgrader.
            const rate = Math.max(0, upgraderWorkWanted(st) - (st.ctrlLink ? FOCUS.linkRate : 0));
            wantedCarry += Math.ceil(1.3 * rate * (2 * feedDistance(st) + 10) / CARRY_CAPACITY);
        }
        const maxPer = roadsOk ? Math.min(32, 2 * Math.floor(st.cap / 150)) : Math.min(25, Math.floor(st.cap / 100));
        const minCount = st.sources.length >= 2 && st.rcl >= 3 ? 2 : 1;
        let desired = util.clamp(Math.ceil(wantedCarry / Math.max(1, maxPer)), minCount, maxHaulers);
        // A rich storage means upgraders and the spawn both pull from it: one more pair of hands.
        if (st.storage && (st.storage.store[RESOURCE_ENERGY] || 0) > 100000) desired = Math.min(maxHaulers, desired + 1);
        // The focus room builds full-size haulers: fewer creeps on the one road to the
        // controller, and each takes the carry boost for all of its parts.
        if (focus) desired = util.clamp(Math.ceil(wantedCarry / Math.max(1, maxPer)), minCount, maxHaulers);
        const perHauler = focus ? maxPer : Math.ceil(wantedCarry / desired);
        const energyFor = roadsOk ? Math.ceil(perHauler / 2) * 150 : perHauler * 100;
        // The focus room replaces a hauler shortly before it dies: the upgraders stand idle
        // while a row of haulers that were spawned together is spawned again one by one.
        const staying = focus ? haulers.filter(c => c.spawning || c.ticksToLive == null || c.ticksToLive > FOCUS.replaceAt) : haulers;
        const haveCarry = sumParts(staying, CARRY);
        // Count haulers by capacity, so a crowd of tiny legacy haulers does not block real ones.
        const equivalent = haveCarry / Math.max(1, perHauler);
        if (haveCarry < wantedCarry && equivalent < desired && haulers.length < maxHaulers + 3) {
            list.push({
                role: 'hauler',
                count: desired,
                // A hauler smaller than it should be counts for the share it carries, so small
                // ones left from poorer days do not stand in for full ones.
                have: Math.round(staying.reduce((n, c) => n + Math.min(1, util.countParts(c, CARRY) / Math.max(1, perHauler)), 0)),
                priority: haulersAlive === 0 ? 850 : 700,
                shrink: haulersAlive === 0,
                body: e => bodies.hauler(Math.min(e, energyFor), roadsOk),
            });
        }
    }

    // Upgraders sized by WORK parts the economy can feed.
    const wantW = upgraderWorkWanted(st);
    const focused = logistics.pushed(st.name);
    // In the focus room an upgrader near its end is replaced ahead of time: spawning,
    // boosting and the walk take a few hundred ticks during which its place would stand empty.
    const cycling = require('cycle').state(st.name);
    const maxWork = cycling === 'crew' ? config.cycle.crewBody : st.rcl === 8 ? 15 : focused ? FOCUS.upgraderWork : 20;
    const fullBody = bodies.upgrader(st.cap, maxWork);
    // At RCL 8 too (config.population.upgraderLead): what the controller does not get on a tick is
    // lost there. The old one counts until it has as long left as its successor needs to get to
    // the controller, on top of the ticks it leaves early for the labs (roles.giveBoostBack: ubl).
    const lead = !focused && st.rcl === 8 && POP.upgraderLead !== false
        ? upgraderLead(st, bodies.upgrader(st.cap, Math.min(maxWork, Math.max(1, wantW))).length) : 0;
    const replaceAt = c => (focused ? FOCUS.replaceAt : lead ? lead + (c.memory.ubl || 0) : 0);
    // An upgrader on its last trip, giving its boost back at the labs (memory.ub), is gone already.
    const staying = upgraders.filter(c => !c.memory.ub && (c.spawning || c.ticksToLive == null || c.ticksToLive > replaceAt(c)));
    const haveW = sumParts(staying, WORK);
    const perUpgrader = Math.max(1, util.countParts({ body: fullBody.map(p => ({ type: p })) }, WORK));
    // (A room on its way up again with a stock to burn: a WORK part of an upgrader is worth three times what the same spawn time brings home from next door.)
    const soloRich = config.praise.auto && st.rcl < 7 && st.storage && (st.storage.store[RESOURCE_ENERGY] || 0) > config.praise.soloRich;
    const desiredUp = util.clamp(Math.ceil(wantW / perUpgrader) + (cycling === 'crew' ? 1 : 0), 1, focused ? FOCUS.upgraders : cycling ? config.cycle.upgraders : soloRich ? 8 : POP.maxUpgraders);
    // In the focus room a place at the controller is not spent on a stub: the next one waits
    // until a third of a full upgrader is wanted.
    const shortBy = wantW - haveW;
    // (The cycling room on its way up has the crew of praise.js at its controller.)
    if (!praise.climbing(st.name) && haveW < wantW && staying.length < desiredUp && (!focused || shortBy >= Math.min(wantW, perUpgrader / 3))) {
        list.push({
            role: 'upgrader',
            count: desiredUp,
            have: staying.length,
            priority: soloRich ? 545 : 500,
            shrink: false,
            body: e => bodies.upgrader(e, Math.min(maxWork, Math.max(1, wantW - haveW))),
        });
    }

    // Workers: builders / repairers / flexible labour.
    let workerWant = 1;
    if (st.sites.length > 0) workerWant++;
    if (st.sites.length > 6) workerWant++;
    if (st.rcl <= 4 && st.sources.length >= 2) workerWant++;
    // Spare energy and thin ramparts: one more worker thickens them (config.defense.workerFortify).
    // A donor of the upgrade focus keeps its ramparts up with the worker it has: no extra one.
    const lean = defense.lean(st);
    const fortify = !lean && !st.sites.length && !logistics.isDonor(st) && defense.spareEnergy(st) && defense.fortifyTargets(st).length > 0;
    if (fortify) workerWant++;
    // The wall's share of the upgrading (config.defense.wallShare) is spent by a full-size worker
    // (the one every room keeps).
    const share = defense.wallShare(st);
    // Costly sites (labs, terminal, factory) and a storage that can pay for them: more hands.
    const bigJob = st.sites.length > 0 && !!st.storage && ((st.storage.store[RESOURCE_ENERGY] || 0) > 50000 || (POP.buildFirst && st.rcl >= 6 &&
        st.sites.some(s => s.structureType === STRUCTURE_TERMINAL || s.structureType === STRUCTURE_LAB)));
    if (bigJob) workerWant++;
    // Hostiles at the wall and only the small worker of calm times: a full-size one beside it.
    if (POP.leanWorker > 0 && st.rcl >= POP.leanFrom && (st.danger || defense.underFire(st)) && sumParts(workers, WORK) < 5) workerWant++;
    workerWant = Math.min(workerWant, POP.maxWorkers);
    // The armory's labs stand far from the storage: there the walk is most of the trip, so
    // workers are built at full size (12 WORK, 600 a load).
    const far = bigJob && !!industry.armory(st);
    if (alive(workers, 30) < workerWant) {
        list.push({
            role: 'worker',
            count: workerWant,
            have: alive(workers, 30),
            priority: st.sites.length && !workers.length ? 600 : 400,
            shrink: false,
            body: e => bodies.worker(far ? e : Math.min(e, st.sites.length > 6 || fortify || share || bigJob ? 1500 : lean ? POP.leanWorker : 1000)),
        });
    }

    // Mineral miner: once the extractor and its container stand, the mineral is not exhausted
    // and the empire can still use it.
    if (st.extractor && st.mineralContainer && st.mineral.mineralAmount > 0 && industry.wantsMineral(st)) {
        list.push({
            role: 'mineralMiner',
            count: 1,
            have: alive(st.creeps.mineralMiner || [], 50),
            priority: 380,
            shrink: false,
            body: e => bodies.mineralMiner(Math.min(e, config.industry.minerEnergy)),
        });
    }

    // Chemist: lab and factory work, or a pile of minerals and compounds to move.
    // While Memory.war.boost is on, the hub keeps config.industry.warChemists full-size ones at
    // all times and builds them before soldiers: a squad empties the boost labs faster than one
    // chemist refills them, and a soldier that waits too long leaves half boosted.
    const warLabs = !st.bootstrap && !!(Memory.war && Memory.war.boost) && industry.isHub(st.name) && st.labs.length > 0;
    // Where the crew of the cycling room is boosted the chemist comes before the crew: its labs stood with 2952 GH and no
    // energy at level 7 while both spawns made upgraders, and four of six went to the controller without boost.
    const crewLabs = config.praise.crewFed && !st.bootstrap && st.labs.length > 0 && require('praise').boostLabs(st.name) > 0;
    const chem = st.bootstrap ? 0 : (warLabs ? 2 : Math.max(crewLabs ? 2 : 0, industry.chemistWanted(st)));
    if (chem) {
        const cost = chem > 2 ? 2400 : chem > 1 ? 1200 : 600;
        // The next one is asked for while the old one still has the time its body takes at
        // the spawn and the walk to the labs. With a run of the labs on it comes before
        // upgraders and whatever leaves the room: a bank team of fourteen creeps held the
        // hub's three spawns while its labs waited for a chemist.
        const lead = CREEP_SPAWN_TIME * bodies.chemist(Math.min(st.cap, cost)).length + 30;
        list.push({
            role: 'chemist',
            count: warLabs ? config.industry.warChemists : industry.isHub(st.name) && config.industry.net.enabled && st.labs.length >= 3 ? 2 : 1,
            have: alive(st.creeps.chemist || [], warLabs ? 100 : lead),
            priority: warLabs ? config.war.priority + 10 : crewLabs ? 630 : industry.labRun(st) ? 518 : 420,
            shrink: false,
            body: e => bodies.chemist(Math.min(e, cost)),
        });
    }

    // War effort: while Memory.war.muster is on, eligible rooms keep a squad
    // (melee, ranged and healers) and replace losses.
    const w = war.state();
    if (w && w.muster && war.roomEligible(st)) {
        const mix = war.composition(st);
        // No waiting: each soldier is built from all the energy the room holds
        // right now, the smallest body (one pair) when that is all there is.
        const squad = st.creeps.soldier || [];
        const bodyFor = { melee: bodies.soldier, ranged: bodies.marksman, healer: bodies.healer };
        for (let k = 0; k < war.KINDS.length; k++) {
            const kind = war.KINDS[k];
            if (!mix[kind]) continue;
            const have = alive(squad.filter(c => c.memory.kind === kind), 100);
            if (have >= mix[kind]) continue;
            list.push({
                role: 'soldier',
                count: mix[kind],
                have,
                priority: config.war.priority,
                shrink: true,
                memory: { kind },
                body: e => bodyFor[kind](e),
            });
        }
    }

    // Controller attack on the war target (Memory.war.unclaim).
    const unclaim = war.unclaimWant(st);
    if (unclaim) list.push(unclaim);

    // Empire requests assigned to this room.
    const empire = Memory.empire && Memory.empire.wants ? Memory.empire.wants : [];
    const index = roomState.creepIndex();
    for (let i = 0; i < empire.length; i++) {
        const w = empire[i];
        if (w.spawnIn !== room.name) continue;
        // Requests that are dropped first when CPU runs short (remote mining).
        if (w.minBucket && Game.cpu.bucket < w.minBucket) continue;
        // Stale claim requests: the room may have been claimed since the empire last planned.
        if (w.role === 'claimer' && w.memory && util.isOwned(w.memory.targetRoom)) continue;
        if (w.role === 'emigrant' && !require('colony').due(w)) continue;
        const pool = (index.byHome[w.home] && index.byHome[w.home][w.role]) || [];
        let have = 0;
        for (let j = 0; j < pool.length; j++) {
            const c = pool[j];
            let ok = true;
            if (w.match) {
                for (const k in w.match) if (c.memory[k] !== w.match[k]) ok = false;
            }
            if (ok && (c.spawning || c.ticksToLive == null || c.ticksToLive > (w.lead != null ? w.lead : 100))) have++;
        }
        list.push({
            role: w.role,
            home: w.home,
            count: w.count,
            have,
            priority: w.priority,
            shrink: false,
            memory: w.memory,
            tag: w.tag,
            energyCap: w.energyCap,
            body: e => bodies[w.bodyKey || w.role](e),
        });
    }

    return list;
}

/** Directions a creep can leave the spawn by: planner-verified exits when known. */
function spawnDirections(room, spawn) {
    const plan = Memory.rooms[room.name] && Memory.rooms[room.name].plan;
    if (plan && plan.exits && plan.exits[spawn.id]) return plan.exits[spawn.id];
    const rh = util.roomHeap(room.name);
    rh.dirs = rh.dirs || {};
    const entry = rh.dirs[spawn.id];
    if (entry && Game.time - entry.t < 20) return entry.dirs;
    const dirs = [];
    const offsets = [[0, -1, TOP], [1, -1, TOP_RIGHT], [1, 0, RIGHT], [1, 1, BOTTOM_RIGHT],
        [0, 1, BOTTOM], [-1, 1, BOTTOM_LEFT], [-1, 0, LEFT], [-1, -1, TOP_LEFT]];
    for (let i = 0; i < offsets.length; i++) {
        const x = spawn.pos.x + offsets[i][0];
        const y = spawn.pos.y + offsets[i][1];
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        if (util.isWall(room.name, x, y)) continue;
        const structs = room.lookForAt(LOOK_STRUCTURES, x, y);
        let blocked = false;
        for (let j = 0; j < structs.length; j++) if (util.isBlockingStructure(structs[j])) blocked = true;
        if (!blocked) {
            const sites = room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y);
            for (let j = 0; j < sites.length; j++) if (util.isBlockingType(sites[j].structureType)) blocked = true;
        }
        if (!blocked) dirs.push(offsets[i][2]);
    }
    rh.dirs[spawn.id] = { t: Game.time, dirs };
    return dirs;
}

/** A finished creep that cannot leave the spawn: push whoever stands on the exits. */
function clearExits(room, spawn) {
    const near = spawn.pos.findInRange(FIND_MY_CREEPS, 1);
    for (let i = 0; i < near.length; i++) {
        const c = near[i];
        if (c.spawning || c.fatigue > 0) continue;
        const dir = util.stepAwayFrom(c, spawn.pos);
        if (dir) c.move(dir);
    }
}

/**
 * The room cannot pay for a creep it cannot do without (miner, hauler or an
 * emergency creep, priority 650 and up): until it can, towers stop peacetime
 * repairs (defense.js) and haulers empty the links (roles.js).
 */
const CORE_PRIORITY = 650;

function markStarved(rh, w) {
    if (w.priority >= CORE_PRIORITY) rh.starvedAt = Game.time;
}

function run(room, st) {
    util.roomHeap(room.name).needEnergy = 0;
    for (let i = 0; i < st.activeSpawns.length; i++) {
        const s = st.activeSpawns[i];
        if (s.spawning && s.spawning.remainingTime === 0) clearExits(room, s);
    }
    const usable = [];
    for (let i = 0; i < st.activeSpawns.length; i++) {
        const s = st.activeSpawns[i];
        if (s.spawning) continue;
        if (spawnDirections(room, s).length === 0) continue;
        usable.push(s);
    }
    if (!usable.length) return;
    // Spawns with the most exits first: creeps leave faster and block less.
    usable.sort((a, b) => spawnDirections(room, b).length - spawnDirections(room, a).length);

    const list = wants(room, st);
    list.sort((a, b) => b.priority - a.priority);
    const rh = util.roomHeap(room.name);
    // What the room holds, less what a spawn took earlier in this tick.
    let energy = st.energy;

    for (let i = 0; i < list.length; i++) {
        const w = list[i];
        if (w.have >= w.count) continue;
        if (w.minEnergy && energy < w.minEnergy) {
            if (!rh.needEnergy) rh.needEnergy = w.minEnergy;
            return;
        }

        let budget = w.shrink ? energy : st.cap;
        if (w.energyCap) budget = Math.min(budget, w.energyCap);
        let body = w.body(budget);
        if (!body || !body.length) continue;
        let cost = util.bodyCost(body);
        if (!rh.needEnergy) rh.needEnergy = w.shrink ? Math.min(cost, st.cap) : cost;

        if (cost > energy) {
            if (w.shrink) {
                body = w.body(energy);
                cost = util.bodyCost(body);
                if (cost > energy) {
                    markStarved(rh, w);
                    return;
                }
            } else {
                if (rh.waitRole !== w.role) {
                    rh.waitRole = w.role;
                    rh.waitSince = Game.time;
                }
                // Starved for too long: take what we can get (but never a useless stub).
                if (Game.time - rh.waitSince > 250 && energy >= Math.max(300, Math.min(cost, st.cap) * 0.4)) {
                    body = w.body(energy);
                    cost = util.bodyCost(body);
                    if (cost > energy) {
                        markStarved(rh, w);
                        return;
                    }
                } else {
                    markStarved(rh, w);
                    return;
                }
            }
        }

        const spawn = usable.shift();
        const suffix = usable.length || st.activeSpawns.length > 1 ? '_' + spawn.name.replace(/\D/g, '') : '';
        // (tag: what a creep that goes through a portal is on the other side, where only its name is left.)
        const name = (w.tag || w.role + '_' + room.name) + '_' + (Game.time % 1000000) + suffix;
        const memory = Object.assign({ role: w.role, home: w.home || room.name, v: config.version }, w.memory || {});
        const res = spawn.spawnCreep(body, name, { memory, directions: spawnDirections(room, spawn) });
        if (res === OK) {
            rh.waitRole = null;
            if (w.role === 'soldier') war.noteSpawn(room.name, w.memory && w.memory.kind, body, cost);
            util.log(room.name + ': spawning ' + name + ' (' + body.length + ' parts, ' + cost + 'e)' +
                (w.home && w.home !== room.name ? ' for ' + w.home : ''));
            w.have++;
            energy -= cost;
            if (!usable.length) return;
        } else {
            if (!rh.spawnErrAt || Game.time - rh.spawnErrAt > 100) {
                rh.spawnErrAt = Game.time;
                util.warn(room.name + ': spawnCreep ' + w.role + ' failed with ' + res);
            }
            return;
        }
    }
}

module.exports = { run, wants, spawnDirections };
