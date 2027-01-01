/**
 * Creep behaviours. Each role is a function (creep, memory) => void.
 * Shared pieces: energy acquisition with per-tick reservations, delivery with
 * target chaining, idling out of the way.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');
const war = require('war');
const defense = require('defense');
const remote = require('remote');
const empire = require('empire');
const industry = require('industry');
const logistics = require('logistics');
const power = require('power');
const keeper = require('keeper');
const praise = require('praise');
const lines = require('lines');

const heap = util.heap;

// One load, one place: a creep that has taken at least this share of its capacity at one
// place only tops up from what lies within LOAD_REACH tiles of it, then goes to unload.
// It does not walk on to a second source with the load on board.
const LOAD_COMMIT = 0.25;
// A remote hauler that began a load waits there until it is this full, or this many ticks (the way home is long).
const LOAD_FULL = 0.9;
const LOAD_WAIT = 150;
const NONE = [];
// What a boost has to do for a role to take it (BOOSTS effect names).
const UPGRADE_BOOST = ['upgradeController'];
const ROLE_BOOST = { hauler: ['capacity'], chemist: ['capacity'], worker: ['build'] };
const LOAD_REACH = 3;

const SITE_PRIORITY = {
    [STRUCTURE_SPAWN]: 10,
    [STRUCTURE_EXTENSION]: 8,
    [STRUCTURE_TOWER]: 9,
    [STRUCTURE_CONTAINER]: 7,
    [STRUCTURE_STORAGE]: 7,
    [STRUCTURE_LINK]: 6,
    [STRUCTURE_TERMINAL]: 5,
    [STRUCTURE_ROAD]: 3,
    [STRUCTURE_RAMPART]: 2,
    [STRUCTURE_WALL]: 1,
    // 50k of energy each, weeks of work in a poor room: roads and the wall (1 energy a
    // rampart) are not kept waiting for them.
    [STRUCTURE_LAB]: 1.5,
    // 100k of energy: everything else in the base is built first.
    [STRUCTURE_NUKER]: 1,
};

/* ------------------------------------------------------------------ */
/* Per-tick reservations so creeps do not all chase the same pile.     */
/* ------------------------------------------------------------------ */

function prepare() {
    heap.stood = heap.stood || {};
    heap.swapped = heap.swapped || {};
    heap.reserved = {};
    heap.fill = {};
    heap.harvesters = {};
    heap.moveClaim = {};
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        const m = c.memory;
        // A move somebody is already walking to (industry.moves).
        if (m.mv && !m.mv.got) heap.moveClaim[m.mv.f + m.mv.r + m.mv.t] = true;
        if (!m.t || !m.tk) continue;
        if (m.tk === 'pickup' || m.tk === 'withdraw') {
            heap.reserved[m.t] = (heap.reserved[m.t] || 0) + c.store.getFreeCapacity(RESOURCE_ENERGY);
        } else if (m.tk === 'transfer') {
            heap.fill[m.t] = (heap.fill[m.t] || 0) + (c.store[RESOURCE_ENERGY] || 0);
        } else if (m.tk === 'harvest') {
            heap.harvesters[m.t] = (heap.harvesters[m.t] || 0) + 1;
        }
    }
}

function freeSpotsAround(source) {
    const rh = util.roomHeap(source.room.name);
    rh.spots = rh.spots || {};
    if (rh.spots[source.id] == null) {
        let n = 0;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = source.pos.x + dx;
                const y = source.pos.y + dy;
                if (x < 0 || x > 49 || y < 0 || y > 49) continue;
                if (!util.isWall(source.room.name, x, y)) n++;
            }
        }
        rh.spots[source.id] = n;
    }
    return rh.spots[source.id];
}

function homeState(creep) {
    const room = Game.rooms[creep.memory.home];
    if (!room || !room.controller || !room.controller.my) return null;
    return roomState.get(room);
}

function toggleWorking(creep, m) {
    if (m.working && creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0) {
        m.working = false;
        delete m.t;
        delete m.tk;
        delete m.task;
        delete m.src;
        delete m.at;
    } else if (!m.working && creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0 && creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
        // Full, and of energy: a load of minerals alone is not "working" (the creep would
        // set off for a tower with nothing to give, then turn back, forever).
        m.working = true;
        delete m.t;
        delete m.tk;
        delete m.at;
    }
}

function nearSpawn(creep, st) {
    for (let i = 0; i < st.spawns.length; i++) {
        if (creep.pos.isNearTo(st.spawns[i])) return true;
    }
    return false;
}

/** Wait somewhere harmless: near the idle spot and never on a spawn exit. */
function idle(creep, st) {
    if (!st) return;
    util.markIdle(creep);
    if (nearSpawn(creep, st)) {
        util.travel(creep, st.idle, { range: 0 });
        return;
    }
    if (!creep.pos.inRangeTo(st.idle, 3)) util.travel(creep, st.idle, { range: 3 });
}

/**
 * Put config.signature on a controller the creep stands next to, unless it
 * already carries our signature. Every creep that works a controller with
 * CLAIM parts (claim, reserve, attack) calls this, whoever owns the room.
 */
function sign(creep, ctrl) {
    if (!ctrl || !creep.pos.isNearTo(ctrl)) return false;
    if (ctrl.sign && ctrl.sign.text === config.signature && ctrl.sign.username === util.myName()) return false;
    return creep.signController(ctrl, config.signature) === OK;
}

function recycle(creep) {
    const m = creep.memory;
    const room = Game.rooms[m.home] || creep.room;
    const spawn = room.find(FIND_MY_SPAWNS)[0] || creep.pos.findClosestByRange(FIND_MY_SPAWNS);
    if (!spawn) {
        creep.suicide();
        return;
    }
    if (creep.pos.isNearTo(spawn)) spawn.recycleCreep(creep);
    else util.travel(creep, spawn);
}

/* ------------------------------------------------------------------ */
/* Energy acquisition                                                  */
/* ------------------------------------------------------------------ */

function markBad(id) {
    heap.bad = heap.bad || {};
    heap.bad[id] = Game.time;
}

function isBad(id) {
    return !!(heap.bad && heap.bad[id] && Game.time - heap.bad[id] < 300);
}

/**
 * Travel helper that drops targets the creep cannot get to: no path, or no
 * progress for a while (an unreachable structure, a hopeless jam).
 */
function go(creep, m, target, opts) {
    const res = util.travel(creep, target, opts);
    const stuckFor = heap.stuck[creep.name] || 0;
    if (res === ERR_NO_PATH || (res !== ERR_TIRED && stuckFor >= 25)) {
        // Our own storage and terminal are never out of reach for good: when no path leads
        // there, creeps stand on every tile around them. This one waits its turn; writing
        // the store off would close it to the whole room for 300 ticks.
        if (target.my && (target.structureType === STRUCTURE_STORAGE || target.structureType === STRUCTURE_TERMINAL)) return res;
        markBad(target.id || (target.pos && target.pos.x + ':' + target.pos.y));
        delete m.t;
        delete m.tk;
        heap.stuck[creep.name] = 0;
        return ERR_NO_PATH;
    }
    return res;
}

function sourceStillGood(tgt, kind) {
    if (!tgt) return false;
    if (kind === 'pickup') return tgt.amount > 0;
    if (kind === 'harvest') return tgt.energy > 0;
    return !!(tgt.store && (tgt.store[RESOURCE_ENERGY] || 0) > 0);
}

/**
 * Energy haulers keep in this room's terminal: the usual reserve, or what the
 * upgrade focus asks for (a load to send in a donor, a floor in the focus room).
 * A low-energy muster (Memory.war.cheap) spends it all either way.
 */
function terminalKeep(st) {
    const keep = war.terminalKeep();
    const focus = logistics.focusKeep(st);
    return focus == null || keep === 0 ? keep : focus;
}

/** near: { x, y } of the place the creep already loaded at; only what lies right there counts then. */
function pickEnergy(creep, st, opts, near) {
    const need = creep.store.getFreeCapacity(RESOURCE_ENERGY);
    let best = null;
    let bestScore = -Infinity;
    const consider = (obj, amount, kind, bonus) => {
        if (isBad(obj.id)) return;
        if (near && !obj.pos.inRangeTo(near.x, near.y, LOAD_REACH)) return;
        const avail = amount - (heap.reserved[obj.id] || 0);
        // opts.minAmount: remote haulers wait for a real load instead of sipping every tick.
        if (avail < Math.min(need, opts.minAmount || 50)) return;
        const d = creep.pos.getRangeTo(obj);
        const score = Math.min(avail, need) + (bonus || 0) - d * 3;
        if (score > bestScore) {
            bestScore = score;
            best = { obj, kind, amount: avail };
        }
    };

    if (opts.dropped !== false) {
        for (let i = 0; i < st.dropped.length; i++) consider(st.dropped[i], st.dropped[i].amount, 'pickup', 20);
        for (let i = 0; i < st.tombstones.length; i++) consider(st.tombstones[i], (st.tombstones[i].store[RESOURCE_ENERGY] || 0), 'withdraw', 20);
        for (let i = 0; i < st.ruins.length; i++) consider(st.ruins[i], (st.ruins[i].store[RESOURCE_ENERGY] || 0), 'withdraw', 20);
        for (let i = 0; i < st.lootEnergy.length; i++) consider(st.lootEnergy[i], (st.lootEnergy[i].store[RESOURCE_ENERGY] || 0), 'withdraw', 10);
    }
    if (opts.sourceContainers) {
        for (let i = 0; i < st.sources.length; i++) {
            const c = st.sources[i].container;
            if (c) consider(c, (c.store[RESOURCE_ENERGY] || 0), 'withdraw', 0);
        }
    }
    // opts.ctrlContainer: true, or the energy to leave in it for the upgraders.
    if (opts.ctrlContainer && st.ctrlContainer) {
        consider(st.ctrlContainer, (st.ctrlContainer.store[RESOURCE_ENERGY] || 0) - (opts.ctrlContainer === true ? 0 : opts.ctrlContainer), 'withdraw', 10);
    }
    // (Where the upgraders drink from it a hauler takes only what they leave.)
    if (opts.storageLinkDrain && st.storageLink) {
        const left = config.links.drink && st.byCtrl && st.count('upgrader') > 0 && st.storageLink.pos.inRangeTo(st.ctrl, 4) ? 600 : 0;
        if ((st.storageLink.store[RESOURCE_ENERGY] || 0) > left) consider(st.storageLink, (st.storageLink.store[RESOURCE_ENERGY] || 0), 'withdraw', 30);
    }
    if (opts.links) {
        for (let i = 0; i < st.links.length; i++) consider(st.links[i], (st.links[i].store[RESOURCE_ENERGY] || 0), 'withdraw', 0);
    }
    if (opts.storage && st.storage) consider(st.storage, (st.storage.store[RESOURCE_ENERGY] || 0), 'withdraw', -10);
    if (opts.terminal && st.terminal) consider(st.terminal, (st.terminal.store[RESOURCE_ENERGY] || 0) - terminalKeep(st), 'withdraw', opts.terminalBonus || -10);

    if (best) {
        heap.reserved[best.obj.id] = (heap.reserved[best.obj.id] || 0) + Math.min(need, best.amount);
        return best;
    }

    if (opts.harvest && util.countParts(creep, WORK) > 0) {
        let bestSrc = null;
        let bestD = Infinity;
        for (let i = 0; i < st.sources.length; i++) {
            const src = st.sources[i].source;
            if (src.energy === 0 || isBad(src.id)) continue;
            if (near && !src.pos.inRangeTo(near.x, near.y, LOAD_REACH)) continue;
            const queued = heap.harvesters[src.id] || 0;
            // Over-subscribe by one: the extra creep queues next to the source.
            if (queued > freeSpotsAround(src)) continue;
            const d = creep.pos.getRangeTo(src) + queued * 4;
            if (d < bestD) {
                bestD = d;
                bestSrc = src;
            }
        }
        if (bestSrc) {
            heap.harvesters[bestSrc.id] = (heap.harvesters[bestSrc.id] || 0) + 1;
            return { obj: bestSrc, kind: 'harvest', amount: bestSrc.energy };
        }
    }
    return null;
}

/**
 * Acquire energy. Returns true when the creep is busy with it; false when
 * there is nothing (more) for it to take, and the caller sends a creep that
 * carries a real load off to unload it.
 */
function acquire(creep, st, opts) {
    const m = creep.memory;
    let tgt = m.t ? Game.getObjectById(m.t) : null;
    if (tgt && (m.tk === 'transfer' || !sourceStillGood(tgt, m.tk))) tgt = null;
    if (tgt && tgt.pos.roomName !== creep.room.name) tgt = null;
    if (!tgt) {
        // Loaded at one place already (m.at): only what lies right there may top the load up.
        const loaded = m.at && (creep.store[RESOURCE_ENERGY] || 0) >= creep.store.getCapacity() * LOAD_COMMIT;
        const pick = pickEnergy(creep, st, opts, loaded ? m.at : null);
        if (!pick) {
            delete m.t;
            delete m.tk;
            return false;
        }
        tgt = pick.obj;
        m.t = tgt.id;
        m.tk = pick.kind;
        m.src = tgt === st.storage ? 'storage' : tgt === st.terminal ? 'terminal' : undefined;
    }
    if (!creep.pos.isNearTo(tgt)) {
        if (m.tk === 'harvest') {
            // Queue at range 2 while every harvest spot is taken. Sources are
            // never marked unreachable: waiting for a spot is normal.
            const busy = tgt.pos.findInRange(FIND_MY_CREEPS, 1).length >= freeSpotsAround(tgt);
            util.travel(creep, tgt, { range: busy ? 2 : 1 });
        } else {
            go(creep, m, tgt);
        }
        return true;
    }
    let res;
    if (m.tk === 'pickup') res = creep.pickup(tgt);
    else if (m.tk === 'harvest') res = creep.harvest(tgt);
    else if (tgt === st.ctrlContainer && typeof opts.ctrlContainer === 'number') {
        // Only what lies above the upgraders' part of it (opts.ctrlContainer).
        const n = Math.min(creep.store.getFreeCapacity(RESOURCE_ENERGY), (tgt.store[RESOURCE_ENERGY] || 0) - opts.ctrlContainer);
        res = n > 0 ? creep.withdraw(tgt, RESOURCE_ENERGY, n) : ERR_NOT_ENOUGH_RESOURCES;
    } else res = creep.withdraw(tgt, RESOURCE_ENERGY);
    // A store we may not touch after all (someone else's rampart, safe mode).
    if (res === ERR_NOT_OWNER || res === ERR_INVALID_TARGET) markBad(tgt.id);
    if (res === OK) m.at = { x: tgt.pos.x, y: tgt.pos.y };
    if (m.tk !== 'harvest' || res !== OK) {
        delete m.t;
        delete m.tk;
    }
    return true;
}

/* ------------------------------------------------------------------ */
/* Delivery                                                            */
/* ------------------------------------------------------------------ */

function deliveryStillGood(tgt) {
    return !!(tgt && tgt.store && tgt.store.getFreeCapacity(RESOURCE_ENERGY) > 0);
}

function closestWithRoom(creep, list, exclude) {
    let best = null;
    let bestD = Infinity;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (s === exclude || isBad(s.id)) continue;
        if (s.store.getFreeCapacity(RESOURCE_ENERGY) - (heap.fill[s.id] || 0) <= 0) continue;
        const d = creep.pos.getRangeTo(s);
        if (d < bestD) {
            bestD = d;
            best = s;
        }
    }
    return best;
}

/** Energy the needy towers still lack after what is already on its way to them. */
function towerDeficit(st) {
    let n = 0;
    for (let i = 0; i < st.towersNeedy.length; i++) {
        const t = st.towersNeedy[i];
        if (isBad(t.id)) continue;
        n += Math.max(0, t.store.getFreeCapacity(RESOURCE_ENERGY) - (heap.fill[t.id] || 0));
    }
    return n;
}

function pickDelivery(creep, st, opts, exclude) {
    // Rearming towers comes first, ahead of spawns and extensions.
    let t = closestWithRoom(creep, st.towersNeedy, exclude);
    if (t) return t;
    // A terminal with something to ship needs energy for the fee: before upgrading and
    // storage, and before the extensions once the spawn can pay for its next creep (a room
    // that never fills them would otherwise never ship).
    const fee = opts.only === 'refill' ? 0 : industry.terminalFee(st);
    const feeDue = fee && st.terminal !== exclude && (st.terminal.store[RESOURCE_ENERGY] || 0) + (heap.fill[st.terminal.id] || 0) < fee &&
        st.terminal.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
    if (feeDue && st.energy >= Math.max(300, util.roomHeap(st.name).needEnergy || 0)) return st.terminal;
    t = closestWithRoom(creep, st.refill, exclude);
    if (t) return t;
    if (opts.only === 'refill') return null;
    if (feeDue) return st.terminal;

    const carrying = (creep.store[RESOURCE_ENERGY] || 0);
    // The link beside the storage first: it sends a load to the controller that a hauler
    // would otherwise walk there.
    if (opts.feedStorageLink && st.storageLink && st.storageLink !== exclude &&
        st.storageLink.store.getFreeCapacity(RESOURCE_ENERGY) - (heap.fill[st.storageLink.id] || 0) > 0) {
        return st.storageLink;
    }
    // opts.relay: source links the focus room sends to the controller from. A controller
    // container that is running dry comes first: the upgraders beside it reach no link.
    if (opts.relay && opts.relay.length) {
        const c = st.ctrlContainer;
        const dry = c && c !== exclude && st.count('upgrader') > 0 && (c.store[RESOURCE_ENERGY] || 0) + (heap.fill[c.id] || 0) < 1000;
        t = dry ? null : closestWithRoom(creep, opts.relay, exclude);
        if (t) return t;
    }
    if (st.ctrlContainer && st.ctrlContainer !== exclude && (st.count('upgrader') > 0 || opts.ctrl)) {
        const c = st.ctrlContainer;
        if (c.store.getFreeCapacity(RESOURCE_ENERGY) - (heap.fill[c.id] || 0) >= Math.min(carrying, 400)) return c;
    }
    const term = opts.terminal && st.terminal && st.terminal !== exclude && creep.memory.src !== 'terminal' &&
        st.terminal.store.getFreeCapacity(RESOURCE_ENERGY) > 0 ? st.terminal : null;
    const termLow = !!term && (term.store[RESOURCE_ENERGY] || 0) + (heap.fill[term.id] || 0) < terminalKeep(st);
    // opts.terminalFirst: a donor's surplus goes straight to the terminal, not through storage.
    if (termLow && opts.terminalFirst) return term;
    if (opts.storage !== false && st.storage && st.storage !== exclude && creep.memory.src !== 'storage' &&
        st.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        return st.storage;
    }
    // opts.overflow: with the storage full the terminal takes the rest, above its reserve too
    // (not a load that came out of the storage: that waits for somebody to need it).
    if (termLow || (term && opts.overflow && creep.memory.src !== 'storage')) return term;
    return null;
}

/** Deliver carried energy. Returns true when busy. */
function deliver(creep, st, opts) {
    const m = creep.memory;
    let tgt = m.t && m.tk === 'transfer' ? Game.getObjectById(m.t) : null;
    if (tgt && (!deliveryStillGood(tgt) || tgt.pos.roomName !== creep.room.name)) tgt = null;
    // A tower ran low while we were on the way elsewhere: go there instead.
    if (tgt && tgt.structureType !== STRUCTURE_TOWER && towerDeficit(st) > 0) tgt = null;
    if (!tgt) {
        tgt = pickDelivery(creep, st, opts, null);
        if (!tgt) {
            delete m.t;
            delete m.tk;
            return false;
        }
        m.t = tgt.id;
        m.tk = 'transfer';
        heap.fill[tgt.id] = (heap.fill[tgt.id] || 0) + (creep.store[RESOURCE_ENERGY] || 0);
    }
    if (!creep.pos.isNearTo(tgt)) {
        go(creep, m, tgt);
        return true;
    }
    const res = creep.transfer(tgt, RESOURCE_ENERGY);
    delete m.t;
    delete m.tk;
    if (res === OK) {
        const given = Math.min((creep.store[RESOURCE_ENERGY] || 0), tgt.store.getFreeCapacity(RESOURCE_ENERGY));
        const left = (creep.store[RESOURCE_ENERGY] || 0) - given;
        // Filled the link beside the storage it loaded at: it tops the load up right there
        // before the walk to the controller, instead of carrying what the link left over.
        if (left > 0 && tgt === st.storageLink && m.src && m.at && opts.topUp) {
            m.working = false;
            return true;
        }
        if (left > 0) {
            // Chain the next target this tick so the creep keeps moving.
            const next = pickDelivery(creep, st, opts, tgt);
            if (next) {
                m.t = next.id;
                m.tk = 'transfer';
                heap.fill[next.id] = (heap.fill[next.id] || 0) + left;
                if (!creep.pos.isNearTo(next)) util.travel(creep, next);
            }
        }
    }
    return true;
}

/* ------------------------------------------------------------------ */
/* Work helpers                                                        */
/* ------------------------------------------------------------------ */

function upgrade(creep, st) {
    const ctrl = st.ctrl;
    if (!creep.pos.inRangeTo(ctrl, 3)) {
        util.travel(creep, ctrl, { range: 3 });
        return;
    }
    creep.upgradeController(ctrl);
    util.markIdle(creep);
    sign(creep, ctrl);
}

function pickSite(creep, st) {
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < st.sites.length; i++) {
        const s = st.sites[i];
        if (isBad(s.id)) continue;
        const score = (SITE_PRIORITY[s.structureType] || 4) * 100 - creep.pos.getRangeTo(s) + (s.progress > 0 ? 30 : 0);
        if (score > bestScore) {
            bestScore = score;
            best = s;
        }
    }
    return best;
}

function repairTargets(st) {
    const rh = util.roomHeap(st.name);
    if (rh.repair && Game.time - rh.repair.t < 10) return rh.repair.list;
    const list = [];
    const all = st.room.find(FIND_STRUCTURES);
    const rampartMin = config.planner.rampartTarget[st.rcl] || 0;
    for (let i = 0; i < all.length; i++) {
        const s = all[i];
        if (s.structureType === STRUCTURE_WALL) continue;
        if (s.structureType === STRUCTURE_RAMPART) {
            if (s.my && s.hits < Math.min(rampartMin, 20000) && defense.kept(st, s)) list.push(s.id);
            continue;
        }
        if (s.hits < s.hitsMax * config.defense.repairBelow) list.push(s.id);
    }
    rh.repair = { t: Game.time, list };
    return list;
}

function repairObjects(st) {
    const ids = repairTargets(st);
    const out = [];
    for (let i = 0; i < ids.length; i++) {
        const s = Game.getObjectById(ids[i]);
        if (s && s.hits < s.hitsMax) out.push(s);
    }
    return out;
}

function doBuild(creep, st, m) {
    let site = m.t && m.tk === 'build' ? Game.getObjectById(m.t) : null;
    if (!site) {
        if (m.t && m.tk === 'build') {
            // The site it was working on is gone (built): that job is done. The worker
            // decides anew what the rest of the load is for (a fresh rampart needs
            // mending at once, or the next site).
            delete m.t;
            delete m.tk;
            return false;
        }
        site = pickSite(creep, st);
        if (!site) return false;
        m.t = site.id;
        m.tk = 'build';
    }
    if (!creep.pos.inRangeTo(site, 3)) {
        if (go(creep, m, site, { range: 3 }) === ERR_NO_PATH) return false;
        return true;
    }
    creep.build(site);
    util.markIdle(creep);
    return true;
}

/** Freshly built ramparts start at 1 hit and decay 300 every 100 ticks: save them first. */
const FRESH_RAMPART = 3000;

function freshRamparts(st) {
    return repairObjects(st).filter(s => s.structureType === STRUCTURE_RAMPART && s.hits < FRESH_RAMPART);
}

/**
 * Ramparts worn down to half the repair floor. During a long build (labs, a
 * terminal: more than 20000 energy of sites) a third of the workers' time
 * goes to them, so the line does not sink to the 5k the towers hold while
 * the sites take a day. Never more than a third: in a room where every
 * rampart is thin the sites would otherwise never be built.
 */
function thinRamparts(st) {
    const half = Math.min(config.planner.rampartTarget[st.rcl] || 0, 20000) / 2;
    return repairObjects(st).filter(s => s.structureType === STRUCTURE_RAMPART && s.hits < half);
}

function doRepair(creep, st, m) {
    let s = m.t && m.tk === 'repair' ? Game.getObjectById(m.t) : null;
    if (s && s.hits >= s.hitsMax * 0.95) s = null;
    // A rampart's hitsMax is millions: stop at the repair floor, and at the fresh
    // threshold while other new ramparts are still decaying toward 0.
    if (s && s.structureType === STRUCTURE_RAMPART) {
        const floor = Math.min(config.planner.rampartTarget[st.rcl] || 0, 20000);
        if (s.hits >= floor || (s.hits >= FRESH_RAMPART && freshRamparts(st).length)) s = null;
    }
    if (!s) {
        const fresh = freshRamparts(st);
        const thin = fresh.length ? fresh : thinRamparts(st);
        const list = thin.length ? thin : repairObjects(st);
        s = list.length ? creep.pos.findClosestByRange(list) : null;
        if (!s) return false;
        m.t = s.id;
        m.tk = 'repair';
    }
    if (!creep.pos.inRangeTo(s, 3)) {
        if (go(creep, m, s, { range: 3 }) === ERR_NO_PATH) return false;
        return true;
    }
    creep.repair(s);
    util.markIdle(creep);
    return true;
}

/**
 * Spare energy: thicken the most important / weakest rampart toward the RCL
 * goal, one step (config.defense.fortifyStep) at a time, then pick the
 * weakest again so the whole line rises evenly.
 */
function doFortify(creep, st, m) {
    const goal = config.planner.rampartTarget[st.rcl] || 0;
    let s = m.t && m.tk === 'fortify' ? Game.getObjectById(m.t) : null;
    if (s && s.hits >= Math.min(goal, m.fg || goal)) s = null;
    if (!s) {
        s = (defense.lean(st) ? defense.thin(st) : defense.fortifyTargets(st)[0]) || null;
        if (!s) return false;
        m.t = s.id;
        m.tk = 'fortify';
        m.fg = s.hits + config.defense.fortifyStep;
    }
    if (!creep.pos.inRangeTo(s, 3)) {
        if (go(creep, m, s, { range: 3 }) === ERR_NO_PATH) return false;
        return true;
    }
    creep.repair(s);
    util.markIdle(creep);
    return true;
}

/**
 * The tile this worker mends the rampart of the wall from that hostiles are breaking
 * (defense.underFire, defense.holdSpot), or null: no such rampart, or no tile out of
 * their reach that it can get to.
 */
function holdSpot(creep, st) {
    const rampart = defense.underFire(st);
    return rampart ? defense.holdSpot(st, rampart, creep, k => isBad('hold:' + creep.name + ':' + k)) : null;
}

/**
 * Hold the wall: mend the rampart of the perimeter that hostiles are breaking, from a
 * tile behind it that they do not reach. False when there is nothing (left) to hold.
 */
function doHold(creep, st) {
    const spot = holdSpot(creep, st);
    if (!spot) return false;
    const rampart = defense.underFire(st);
    if (creep.pos.isEqualTo(spot)) util.markIdle(creep);
    else {
        const res = util.travel(creep, spot, { range: 0 });
        // No way to that tile: another one next tick, or another job.
        if (res === ERR_NO_PATH || (res !== ERR_TIRED && (heap.stuck[creep.name] || 0) >= 25)) {
            markBad('hold:' + creep.name + ':' + (spot.y * 50 + spot.x));
            heap.stuck[creep.name] = 0;
        }
    }
    if (creep.pos.inRangeTo(rampart, 3)) creep.repair(rampart);
    return true;
}

/* ------------------------------------------------------------------ */
/* Roles                                                               */
/* ------------------------------------------------------------------ */

function miner(creep, m) {
    const st = homeState(creep);
    if (!st) {
        recycle(creep);
        return;
    }
    let info = null;
    for (let i = 0; i < st.sources.length; i++) if (st.sources[i].id === m.sourceId) info = st.sources[i];
    if (!info) {
        // Take a source nobody mines.
        const miners = st.creeps.miner || [];
        for (let i = 0; i < st.sources.length && !info; i++) {
            let taken = false;
            for (let j = 0; j < miners.length; j++) {
                if (miners[j] !== creep && miners[j].memory.sourceId === st.sources[i].id) taken = true;
            }
            if (!taken) info = st.sources[i];
        }
        if (!info) {
            recycle(creep);
            return;
        }
        m.sourceId = info.id;
    }
    const src = info.source;
    if (creep.room.name !== st.name) {
        util.travel(creep, src);
        return;
    }
    if (info.container) {
        const spot = info.container.pos;
        if (!creep.pos.isEqualTo(spot)) {
            const occupied = creep.pos.isNearTo(spot) && spot.lookFor(LOOK_CREEPS).length > 0;
            if (!(occupied && creep.pos.isNearTo(src))) {
                util.travel(creep, spot, { range: 0 });
                if (!creep.pos.isNearTo(src)) return;
            }
        }
    } else if (!creep.pos.isNearTo(src)) {
        util.travel(creep, src);
        return;
    }

    const work = util.countParts(creep, WORK);
    // A stronger miner has taken over this source: give the spot back.
    const peers = st.creeps.miner || [];
    for (let i = 0; i < peers.length; i++) {
        const p = peers[i];
        if (p !== creep && !p.spawning && p.memory.sourceId === info.id && p.room.name === st.name &&
            util.countParts(p, WORK) > work) {
            recycle(creep);
            return;
        }
    }
    util.park(creep);
    if (info.container && info.container.hits < info.container.hitsMax * 0.5 && (creep.store[RESOURCE_ENERGY] || 0) >= work) {
        creep.repair(info.container);
        return;
    }
    if (src.energy > 0) creep.harvest(src);
    const carried = (creep.store[RESOURCE_ENERGY] || 0);
    if (carried > 0 && creep.store.getFreeCapacity(RESOURCE_ENERGY) < work * 2) {
        if (info.link && info.link.store.getFreeCapacity(RESOURCE_ENERGY) > 0) creep.transfer(info.link, RESOURCE_ENERGY);
        else if (info.container && !creep.pos.isEqualTo(info.container.pos) && info.container.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            creep.transfer(info.container, RESOURCE_ENERGY);
        }
    }
}

/** First non-energy resource type in a store, or null. */
function otherResource(store) {
    for (const r in store) if (r !== RESOURCE_ENERGY && store[r] > 0) return r;
    return null;
}

/**
 * Second half of a move (industry.moves): bring what was fetched to where the
 * move said, else to where the room keeps that resource. Loads nobody takes
 * are dropped so they do not block the energy work. Returns true while busy.
 */
function finishMove(creep, st, m) {
    const mv = m.mv;
    // On a round of the labs (startMove): the next lab first, the load goes home after the last.
    if (mv && mv.on && !mv.got) return false;
    const type = mv && mv.got && creep.store[mv.r] > 0 ? mv.r : otherResource(creep.store);
    if (!type) {
        if (mv && mv.got) delete m.mv;
        return false;
    }
    let dest = mv && mv.got && mv.r === type ? Game.getObjectById(mv.t) : null;
    if (dest && dest.store.getFreeCapacity(type) <= 0) dest = null;
    if (!dest) dest = type === RESOURCE_ENERGY ? industry.energySink(st) : industry.destination(st, type, null);
    if (!dest) {
        creep.drop(type);
        delete m.mv;
        return false;
    }
    if (!creep.pos.isNearTo(dest)) {
        util.travel(creep, dest);
        return true;
    }
    const res = creep.transfer(dest, type);
    if (res === OK) industry.touched(st);
    if (res !== OK && res !== ERR_FULL && !dest.my) {
        // Another player's store that takes nothing: stop gathering leftovers in it.
        st.mem.noDeposit = Game.time;
        util.warn(st.name + ': the ' + dest.structureType + ' left by ' + (dest.owner ? dest.owner.username : 'someone') +
            ' refuses deposits (' + res + '); leftovers stay where they are');
    }
    delete m.mv;
    return true;
}

/**
 * First half of a move: pick one nobody is on and fetch its load. Haulers
 * take the plain ones (mineral container, leftovers of other players,
 * tombstones, storage <-> terminal); with `all` (chemists) also lab and
 * factory work and energy. Returns true while busy.
 */
function startMove(creep, st, m, all) {
    let mv = m.mv;
    if (!mv || mv.got) {
        mv = null;
        const list = industry.moves(st);
        for (let i = 0; i < list.length; i++) {
            const c = list[i];
            if (!all && (c.k || c.r === RESOURCE_ENERGY)) continue;
            if (isBad(c.f) || isBad(c.t) || heap.moveClaim[c.f + c.r + c.t]) continue;
            // The first on the list, unless one further down starts where the creep stands: a
            // chemist that has just unloaded at the labs takes away what waits there, and walks
            // neither way with nothing aboard.
            const from = all ? Game.getObjectById(c.f) : null;
            if (from && from.pos && creep.pos.inRangeTo(from.pos, 3)) {
                mv = { f: c.f, t: c.t, r: c.r, n: c.n };
                break;
            }
            if (!mv) mv = { f: c.f, t: c.t, r: c.r, n: c.n };
            if (!all) break;
        }
        if (!mv) {
            delete m.mv;
            return false;
        }
        m.mv = mv;
        heap.moveClaim[mv.f + mv.r + mv.t] = true;
    }
    const from = Game.getObjectById(mv.f);
    // A pile on the floor is picked up, a store is withdrawn from.
    const pile = from && from.resourceType === mv.r && from.amount > 0;
    if (!from || (!pile && (!from.store || !(from.store[mv.r] > 0))) || creep.store.getFreeCapacity(mv.r) <= 0) {
        delete m.mv;
        return false;
    }
    if (!creep.pos.isNearTo(from)) {
        if (go(creep, m, from) === ERR_NO_PATH) delete m.mv;
        return true;
    }
    const free = creep.store.getFreeCapacity(mv.r);
    const res = pile ? creep.pickup(from)
        : creep.withdraw(from, mv.r, Math.min(mv.n, from.store[mv.r], free));
    if (res === OK) {
        mv.got = true;
        industry.touched(st);
        // A lab emptied and room left aboard: the other labs that give up the same thing for
        // the same store are emptied on this trip (eight labs of 375 each are two loads, not
        // eight walks to the storage and back while nothing reacts).
        // (A pile on the floor has no store.)
        const left = pile ? 0 : free - Math.min(mv.n, from.store[mv.r] || 0, free);
        if (all && !pile && from.structureType === STRUCTURE_LAB && left >= 50) {
            const list = industry.moves(st);
            for (let i = 0; i < list.length; i++) {
                const c = list[i];
                if (c.f === mv.f || c.r !== mv.r || c.t !== mv.t || isBad(c.f) || heap.moveClaim[c.f + c.r + c.t]) continue;
                const lab = Game.getObjectById(c.f);
                if (!lab || lab.structureType !== STRUCTURE_LAB || !(lab.store[c.r] > 0)) continue;
                m.mv = { f: c.f, t: c.t, r: c.r, n: c.n, on: 1 };
                heap.moveClaim[c.f + c.r + c.t] = true;
                break;
            }
        }
    } else {
        // A store we may not touch after all (someone else's rampart on top).
        markBad(from.id);
        delete m.mv;
    }
    return true;
}

/**
 * Where a creep waits for the armory's labs to be loaded (Memory.creeps[name].ws):
 * a free tile within 5 of the armory, 2 or more from every lab and off roads where
 * the ground allows, the nearest to the creep. Kept while nobody else stands on it.
 */
function boostWaitSpot(creep, m, st, a) {
    const rh = util.roomHeap(st.name);
    if (!rh.boostWait || rh.boostWait.k !== a.key || Game.time - rh.boostWait.t > 500) {
        const labs = st.labs;
        const roads = {};
        const tiles = [];
        for (let x = Math.max(2, a.x - 5); x <= Math.min(47, a.x + 5); x++) {
            for (let y = Math.max(2, a.y - 5); y <= Math.min(47, a.y + 5); y++) {
                if (util.isWall(st.name, x, y) || labs.some(l => l.pos.getRangeTo(x, y) <= 1)) continue;
                const here = st.room.lookForAt(LOOK_STRUCTURES, x, y);
                if (here.some(s => util.isBlockingStructure(s))) continue;
                if (here.some(s => s.structureType === STRUCTURE_ROAD)) roads[x * 50 + y] = 1;
                tiles.push(x * 50 + y);
            }
        }
        const offRoad = tiles.filter(k => !roads[k]);
        rh.boostWait = { k: a.key, t: Game.time, tiles: offRoad.length >= 10 ? offRoad : tiles };
    }
    const tiles = rh.boostWait.tiles;
    const taken = k => st.room.lookForAt(LOOK_CREEPS, (k / 50) | 0, k % 50).some(c => c !== creep);
    if (m.ws != null && tiles.indexOf(m.ws) >= 0 && !taken(m.ws)) return new RoomPosition((m.ws / 50) | 0, m.ws % 50, st.name);
    let best = null;
    let bestD = Infinity;
    for (let i = 0; i < tiles.length; i++) {
        const k = tiles[i];
        const d = creep.pos.getRangeTo((k / 50) | 0, k % 50);
        if (d >= bestD || taken(k)) continue;
        best = k;
        bestD = d;
    }
    m.ws = best;
    return best == null ? null : new RoomPosition((best / 50) | 0, best % 50, st.name);
}

/**
 * Take the boosts the labs of this room hold for the creep's unboosted parts.
 * patient: wait (150 ticks at most) while a lab is still being loaded.
 * effects: only boosts that do one of these (see industry.boostLab).
 * avoid: a room not to cross on the way (a soldier's target).
 * Returns true while busy; sets m.boosted once there is nothing more to get.
 */
function takeBoost(creep, m, st, patient, effects, avoid) {
    const lab = industry.boostLab(creep, st, effects);
    if (!lab || (lab === 'wait' && !patient)) {
        m.boosted = Game.time;
        delete m.ws;
        return false;
    }
    if (lab === 'wait') {
        if (creep.room.name === st.name && (m.bw = (m.bw || 0) + 1) > 150) {
            m.boosted = Game.time;
            delete m.ws;
            return false;
        }
        util.markIdle(creep);
        // With an armory the labs stand by the way in: wait a few tiles short of them, never
        // beside a lab, where it would hold a tile the chemist needs to refill it.
        const a = industry.armory(st);
        if (a && creep.room.name === st.name) {
            const spot = boostWaitSpot(creep, m, st, a);
            if (spot && !creep.pos.isEqualTo(spot)) util.travel(creep, spot, { range: 0, reusePath: 10 });
            return true;
        }
        const spot = a ? new RoomPosition(a.x, a.y, st.name) : st.idle;
        const range = a ? 5 : 3;
        if (creep.room.name !== st.name || !creep.pos.inRangeTo(spot, range)) util.travel(creep, spot, { range, reusePath: 40, avoidRoom: avoid });
        return true;
    }
    if (!creep.pos.isNearTo(lab)) {
        util.travel(creep, lab, { range: 1, reusePath: 40, avoidRoom: avoid });
        return true;
    }
    if (lab.boostCreep(creep) !== OK) m.boosted = Game.time;
    return true;
}

/**
 * Haulers, the chemist and workers of the focus room take their boost
 * (industry.roleLabs) when a lab holds it ready: with empty hands, between two
 * loads, and only with most of their life ahead. Nobody waits for a lab; a creep
 * that got nothing looks again before its next load. Returns true while the
 * creep is on its way to the lab or at it.
 */
function boostOnDuty(creep, m, st) {
    const effects = ROLE_BOOST[m.role];
    if (!effects || m.boosted || !st.labs.length || !logistics.isFocus(st.name)) return false;
    if (creep.ticksToLive < 800 || (Memory.war && Memory.war.boost)) {
        m.boosted = Game.time;
        return false;
    }
    if (creep.store.getUsedCapacity() > 0) return false;
    const lab = industry.boostLab(creep, st, effects);
    if (!lab || lab === 'wait') {
        // Nothing (more) for this creep: done once it carries a boost.
        if (!lab && creep.body.some(p => p.boost)) m.boosted = Game.time;
        return false;
    }
    // A lab it cannot get to (creeps in the way, a pocket between the labs) must not keep
    // it from its work: after 40 ticks on the way it goes without.
    if ((m.bw = (m.bw || 0) + 1) > 40) {
        m.boosted = Game.time;
        return false;
    }
    if (!creep.pos.isNearTo(lab)) util.travel(creep, lab, { range: 1 });
    else lab.boostCreep(creep);
    return true;
}

function hauler(creep, m) {
    const st = homeState(creep);
    if (!st) {
        recycle(creep);
        return;
    }
    toggleWorking(creep, m);
    if (creep.room.name !== st.name) {
        util.travel(creep, st.idle, { range: 2 });
        return;
    }
    // Carried energy goes to a tower that needs it before the trip is topped up
    // or loot is stashed.
    const rearm = towerDeficit(st) > 0;
    if (rearm && !m.working && (creep.store[RESOURCE_ENERGY] || 0) > 0) {
        m.working = true;
        delete m.t;
        delete m.tk;
    }
    if (!(rearm && m.working) && otherResource(creep.store) && finishMove(creep, st, m)) return;
    if (!rearm && !m.working && boostOnDuty(creep, m, st)) return;
    if (!m.working) {
        // A mineral container about to overflow comes before the next energy round.
        if (!rearm && st.mineralContainer && st.mineralContainer.store.getUsedCapacity() >= 1500 &&
            creep.store.getUsedCapacity() === 0 && startMove(creep, st, m, false)) return;
        const keep = terminalKeep(st);
        const storageEnergy = st.storage ? (st.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const focus = logistics.pushed(st.name);
        const linkFeed = feedsStorageLink(st) || relayLinks(st).length > 0;
        // A donor of the upgrade focus, or a room at RCL8 sharing its surplus, loads its terminal
        // with what the storage holds above its keep.
        const toTerminal = logistics.isDonor(st) || logistics.sharer(st) ? logistics.donorSurplus(st) >= creep.store.getCapacity() : storageEnergy > 100000;
        // The focus room keeps its controller container nearly full: a big load fits sooner.
        const demand = st.refill.length > 0 || st.towersNeedy.length > 0 ||
            (st.ctrlContainer && st.count('upgrader') > 0 && (st.ctrlContainer.store[RESOURCE_ENERGY] || 0) < (focus ? 1400 : 800)) ||
            linkFeed ||
            (st.terminal && (st.terminal.store[RESOURCE_ENERGY] || 0) < keep && toTerminal);
        const opts = {
            dropped: true,
            sourceContainers: true,
            storageLinkDrain: !!(st.storageLink && st.sourceLinks.length && !linkFeed && !focus),
            // Spawn starved of a miner or hauler: what sits in the links is spent on that.
            links: defense.starved(st),
            storage: !!(demand && st.storage && storageEnergy > 300),
            // The focus room spends what arrives in its terminal as it does its storage: the
            // terminal first once a few loads have gathered there (so it never fills up and
            // stops what the other rooms send), the storage otherwise.
            // (Not what a room at RCL8 loaded into its terminal to share: that goes out.)
            terminal: !!(st.terminal && (st.terminal.store[RESOURCE_ENERGY] || 0) > keep + 2000 && (storageEnergy < 50000 || (focus && demand)) &&
                !logistics.sharer(st)) ||
                !!(rearm && st.terminal && storageEnergy <= 300),
            terminalBonus: !focus || !st.terminal ? 0 : (storageEnergy < 50000 || (st.terminal.store[RESOURCE_ENERGY] || 0) > keep + 25000) ? 100 : -100,
        };
        if (!acquire(creep, st, opts)) {
            if ((creep.store[RESOURCE_ENERGY] || 0) >= creep.store.getCapacity() * LOAD_COMMIT) m.working = true;
            else if (!startMove(creep, st, m, false)) idle(creep, st);
        } else if (m.mv && !m.mv.got) {
            // Energy work came up: the move is left for someone else.
            delete m.mv;
        }
        return;
    }
    const focus = logistics.pushed(st.name);
    const surplus = logistics.donorSurplus(st) > 0;
    const opts = {
        feedStorageLink: feedsStorageLink(st),
        relay: relayLinks(st),
        terminal: !!(st.terminal && st.storage && ((st.storage.store[RESOURCE_ENERGY] || 0) > 100000 || surplus || focus)),
        terminalFirst: surplus,
        overflow: focus,
        topUp: true,
    };
    if (!deliver(creep, st, opts)) idle(creep, st);
}

/**
 * Do haulers carry energy from the storage to the link beside it: the controller
 * link is low and no source link feeds it, or this is the focus room, where the
 * source links alone cannot keep up with the upgraders.
 */
/**
 * Source links of the focus room that have room for half a link's load: haulers fill
 * them from the storage, and they send to the controller link (a short walk and a
 * link's cooldown instead of the walk to the controller).
 */
function relayLinks(st) {
    if (!st.ctrlLink || !st.sourceLinks.length || !logistics.pushed(st.name)) return NONE;
    return st.sourceLinks.filter(l => l.store.getFreeCapacity(RESOURCE_ENERGY) >= 400);
}

function feedsStorageLink(st) {
    if (!st.storageLink || !st.ctrlLink || (st.ctrlLink.store[RESOURCE_ENERGY] || 0) >= 400) return false;
    if (!st.sourceLinks.length) return true;
    return logistics.pushed(st.name) && st.storageLink.store.getFreeCapacity(RESOURCE_ENERGY) >= 400;
}

/**
 * A free tile next to `feed` within reach of the controller, kept in memory.
 * `other`: the room's second feed (link or container); a tile that touches
 * both is taken first, so the upgrader draws on whichever holds energy.
 */
function upgradeSpot(creep, st, feed, other, drink) {
    const m = creep.memory;
    if (m.spot && st.byCtrl && Math.max(Math.abs(m.spot.x - feed.pos.x), Math.abs(m.spot.y - feed.pos.y)) > 1 && !(other && Math.max(Math.abs(m.spot.x - other.pos.x), Math.abs(m.spot.y - other.pos.y)) <= 1)) delete m.spot;
    if (m.spot) {
        const p = new RoomPosition(m.spot.x, m.spot.y, st.name);
        if (creep.pos.isEqualTo(p)) return p;
        const others = p.lookFor(LOOK_CREEPS);
        if (!others.length) return p;
    }
    for (let pass = drink && drink !== feed ? -1 : other ? 0 : 1; pass < 2; pass++) {
        if (pass === 0 && !other) continue;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = feed.pos.x + dx;
                const y = feed.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (util.isWall(st.name, x, y)) continue;
                const p = new RoomPosition(x, y, st.name);
                if (!p.inRangeTo(st.ctrl, 3)) continue;
                if (pass === -1 && !p.isNearTo(drink)) continue;
                if (pass === 0 && !p.isNearTo(other)) continue;
                if (st.byCtrl && require('cycle').inWay(st.name, x, y)) continue;
                const structs = p.lookFor(LOOK_STRUCTURES);
                let blocked = false;
                for (let i = 0; i < structs.length; i++) if (util.isBlockingStructure(structs[i])) blocked = true;
                if (blocked) continue;
                const others = p.lookFor(LOOK_CREEPS);
                if (others.length && others[0] !== creep) continue;
                m.spot = { x, y };
                return p;
            }
        }
    }
    return null;
}

/**
 * An upgrader with unboosted WORK parts and most of its life ahead looks at the labs again
 * every config.industry.boostAgain ticks (m.boosted: when it last did): true when one of them
 * holds the upgrade boost for five of those parts, or for all that are left. The lab was empty
 * or half empty when the creep was fresh; a batch made or given back since is not left lying
 * until the next upgrader is spawned. Only while boosts are given back (config.industry.unboost):
 * a creep that is no longer fresh uses the boost for less time, and without the half that
 * returns this costs more boost than it brings (simulator, 2026-12-24: 2% fewer points).
 */
function boostAgain(creep, m, st) {
    const every = config.industry.boostAgain;
    if (!every || !config.industry.unboost || m.ub || m.ubw || m.ubn || Game.time - m.boosted < every) return false;
    if (creep.ticksToLive < config.industry.boostAgainTtl || (Memory.war && Memory.war.boost && industry.isHub(st.name))) return false;
    m.boosted = Game.time;
    let open = 0;
    for (let i = 0; i < creep.body.length; i++) if (creep.body[i].type === WORK && !creep.body[i].boost) open++;
    if (!open) return false;
    const lab = industry.boostLab(creep, st, UPGRADE_BOOST);
    if (!lab || lab === 'wait' || !lab.mineralType) return false;
    const can = Math.min(open, Math.floor((lab.store[lab.mineralType] || 0) / LAB_BOOST_MINERAL), Math.floor((lab.store[RESOURCE_ENERGY] || 0) / LAB_BOOST_ENERGY));
    return can >= Math.min(open, 5);
}

// A boosted upgrader's last trip (config.industry.unboost).
const UNBOOST_LOOK = 300;   // ticks before its end at which it measures the way to the labs
const UNBOOST_WIND = 20;    // ... and ticks before it has to leave at which it takes no more energy

function hasBoost(creep) {
    for (let i = 0; i < creep.body.length; i++) if (creep.body[i].boost) return true;
    return false;
}

/**
 * Ticks from where the creep stands to the nearest lab (null: no way there). The path costs 1 a
 * tile of road, 2 of plain and 10 of swamp, which is what a creep with a MOVE part for every two
 * others needs; one with fewer needs that many times more. Kept in memory (ubd, measured at ubp)
 * and measured again when the creep has moved away from there.
 */
function labTrip(creep, m, st) {
    if (m.ubd != null && m.ubp != null &&
        Math.max(Math.abs(((m.ubp / 50) | 0) - creep.pos.x), Math.abs((m.ubp % 50) - creep.pos.y)) <= 2) return m.ubd < 0 ? null : m.ubd;
    let moves = 0;
    let weight = 0;
    for (let i = 0; i < creep.body.length; i++) {
        if (creep.body[i].type === MOVE) moves++;
        else weight++;
    }
    const goals = [];
    for (let i = 0; i < st.labs.length; i++) goals.push({ pos: st.labs[i].pos, range: 1 });
    const res = moves && goals.length ? PathFinder.search(creep.pos, goals, {
        maxRooms: 1, maxOps: 4000, plainCost: 2, swampCost: 10, roomCallback: name => util.routeMatrix(name),
    }) : null;
    m.ubp = creep.pos.x * 50 + creep.pos.y;
    m.ubd = !res || res.incomplete ? -1 : res.cost * Math.max(1, Math.ceil(weight / (2 * moves)));
    return m.ubd < 0 ? null : m.ubd;
}

/** The trip is off: back to the controller for what is left of its life. */
function stayBoosted(m) {
    m.ubn = 1;
    delete m.ub;
    delete m.ubw;
    return false;
}

/**
 * A boosted upgrader near its end gives half of its boost back (config.industry.unboost). It
 * takes no more energy once a last load would see it out, leaves when that is burnt (or when
 * time is up), walks to a lab that can spare the cooldown (industry.unboostLab), has its boosts
 * taken off there and carries what falls out of them to the lab the next upgrader is boosted
 * at, or to the store. While no lab can spare the time it stays at the controller as before.
 * Memory: ubl the ticks to live at which it has to leave (the spawner reads it), ubw: on its
 * last load, ub: the lab it walks to, then 'x' (boosts off: collect) and 'z' (done), ubn: not
 * going. Returns true while the creep is busy with the trip.
 */
function giveBoostBack(creep, m, st) {
    if (m.ubn) return false;
    if (m.ub === 'z') {
        idle(creep, st);
        return true;
    }
    if (m.ub === 'x') return collectBoost(creep, m, st);
    const ttl = creep.ticksToLive;
    if (!m.ub) {
        if (!config.industry.unboost || ttl > UNBOOST_LOOK || !st.labs.length || !hasBoost(creep)) return false;
        const trip = labTrip(creep, m, st);
        if (trip == null) return false;
        m.ubl = Math.ceil(trip * 1.25) + config.industry.unboostMargin;
        if (ttl > m.ubl + UNBOOST_WIND) return false;
        // Too late for the walk (no lab was free in time).
        if (ttl < trip + 3) return stayBoosted(m);
        // A lab that will be free when it gets there. None: it goes on as before and asks again.
        if (!industry.unboostLab(creep, st, trip + Math.max(0, ttl - m.ubl))) {
            delete m.ubw;
            return false;
        }
        // The last load: no more energy is taken (see upgrader), and it leaves when that is burnt.
        m.ubw = 1;
        if (ttl > m.ubl && (creep.store[RESOURCE_ENERGY] || 0) > 0) return false;
        m.ub = 1;
    }
    // On the way. The lab is asked for on every tick: one that was taken meanwhile is replaced
    // by the nearest that is free, and the lab stays kept for this creep.
    const prev = typeof m.ub === 'string' ? Game.getObjectById(m.ub) : null;
    const lab = industry.unboostLab(creep, st, prev ? Math.max(0, creep.pos.getRangeTo(prev) - 1) : 0);
    if (!lab) return stayBoosted(m);
    m.ub = lab.id;
    if (!creep.pos.isNearTo(lab)) {
        util.travel(creep, lab, { range: 1 });
        return true;
    }
    if (lab.cooldown) return true;
    const e = creep.store[RESOURCE_ENERGY] || 0;
    if (lab.unboostCreep(creep) !== OK) return stayBoosted(m);
    industry.unboosted(creep, st);
    m.ub = 'x';
    m.ubp = creep.pos.x * 50 + creep.pos.y;
    // Energy it still holds is in the way of the load: into the lab, else onto the floor.
    if (e > 0) {
        if (lab.store.getFreeCapacity(RESOURCE_ENERGY) >= e) creep.transfer(lab, RESOURCE_ENERGY);
        else creep.drop(RESOURCE_ENERGY);
    }
    return true;
}

/** The boosts are off: what fell out of them (on the tile m.ubp) is carried to where it is used again. */
function collectBoost(creep, m, st) {
    // Still on a tick later: the lab served another creep on that tick. Once more, at another lab.
    if (hasBoost(creep)) {
        m.ubk = (m.ubk || 0) + 1;
        if (m.ubk > 3) return stayBoosted(m);
        m.ub = 1;
        return true;
    }
    for (const r in creep.store) {
        if (r === RESOURCE_ENERGY || !(creep.store[r] > 0)) continue;
        const to = industry.boostStore(creep, st, r, creep.store[r]);
        if (!to) {
            // Nothing takes it (every store is full): it stays in the creep's hands.
            m.ub = 'z';
            return true;
        }
        if (creep.pos.isNearTo(to)) creep.transfer(to, r);
        else util.travel(creep, to, { range: 1 });
        return true;
    }
    const piles = creep.room.lookForAt(LOOK_RESOURCES, (m.ubp / 50) | 0, m.ubp % 50);
    let pile = null;
    for (let i = 0; i < piles.length; i++) if (piles[i].resourceType !== RESOURCE_ENERGY && piles[i].amount > 0) pile = piles[i];
    if (pile && creep.store.getFreeCapacity() > 0) {
        if (creep.pos.isNearTo(pile)) creep.pickup(pile);
        else util.travel(creep, pile, { range: 1 });
        return true;
    }
    m.ub = 'z';
    return true;
}

function upgrader(creep, m) {
    const st = homeState(creep);
    if (!st) {
        recycle(creep);
        return;
    }
    const ctrl = st.ctrl;
    if (creep.room.name !== st.name) {
        util.travel(creep, ctrl, { range: 3 });
        return;
    }
    // Fresh from the spawn: take the upgrade boost when the labs here hold one.
    // (While Memory.war.boost is on the hub's labs hold war boosts; the other rooms' labs go on.)
    if (!m.boosted && !m.again && st.labs.length) {
        if (creep.ticksToLive < 1200 || (Memory.war && Memory.war.boost && industry.isHub(st.name))) m.boosted = Game.time;
        else if (takeBoost(creep, m, st, false, UPGRADE_BOOST)) return;
    } else if (!m.again && m.boosted && st.labs.length && boostAgain(creep, m, st)) m.again = 2;
    // Back to the labs for the parts they had nothing for the first time (boostAgain): the load
    // it holds is burnt first (m.again 2: no more energy is taken, below), then it goes (1).
    if (m.again === 2 && !(creep.store[RESOURCE_ENERGY] > 0)) m.again = 1;
    if (m.again === 1) {
        if (takeBoost(creep, m, st, false, UPGRADE_BOOST)) return;
        delete m.again;
    }
    // Near its end a boosted upgrader takes its boost back to the labs: half of it comes out again.
    if ((m.ub || creep.ticksToLive <= UNBOOST_LOOK) && giveBoostBack(creep, m, st)) return;
    // (Storage and terminal beside the controller: whichever of them holds energy.)
    // (What the source links send is drunk first: nobody has to carry it then.)
    const drink = config.links.drink && st.byCtrl && st.storageLink && st.storageLink.pos.inRangeTo(ctrl, 4) ? st.storageLink : null;
    const big = st.byCtrl ? [st.storage, creep.room.terminal, drink].filter(s => s && s.my && (s.store[RESOURCE_ENERGY] || 0) > 0 && s.pos.inRangeTo(ctrl, 4)) : null;
    const feed = big && big.length ? big[0] : (st.ctrlLink && (st.ctrlLink.store[RESOURCE_ENERGY] || 0) > 0) ? st.ctrlLink
        : (st.ctrlContainer ? st.ctrlContainer : (st.ctrlLink || null));
    // The other of the two (link and container), when the room has both.
    const other = big && big.length ? big[1] || null : feed && st.ctrlLink && st.ctrlContainer ? (feed === st.ctrlLink ? st.ctrlContainer : st.ctrlLink) : null;
    const carried = creep.store[RESOURCE_ENERGY] || 0;
    if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) m.fetching = false;
    // In the focus room haulers bring the energy: an upgrader that walked off to the
    // storage would be gone for a hundred ticks and lose its place.
    const stay = !!feed && logistics.pushed(st.name) && st.count('hauler') > 0;
    if (stay) m.fetching = false;

    // Parked next to a fed container/link: withdraw and upgrade in place.
    if (feed && !m.fetching && (stay || carried > 0 || (feed.store[RESOURCE_ENERGY] || 0) > 0)) {
        const spot = upgradeSpot(creep, st, feed, other, drink) || (big && other ? upgradeSpot(creep, st, other, feed, drink) : null);
        if (spot && !creep.pos.isEqualTo(spot)) {
            util.travel(creep, spot, { range: 0 });
            if (!creep.pos.inRangeTo(ctrl, 3)) return;
        } else if (!spot && !creep.pos.isNearTo(feed)) {
            util.travel(creep, feed);
            return;
        }
        // (m.ubw: on its last load before it leaves for the labs, giveBoostBack; m.again: before it goes back for its boost.)
        if (carried <= creep.store.getCapacity() / 2 && !m.ubw && !m.again) {
            if (drink && creep.pos.isNearTo(drink) && (drink.store[RESOURCE_ENERGY] || 0) >= 50) creep.withdraw(drink, RESOURCE_ENERGY);
            else if (creep.pos.isNearTo(feed) && (feed.store[RESOURCE_ENERGY] || 0) > 0) creep.withdraw(feed, RESOURCE_ENERGY);
            else if (other && creep.pos.isNearTo(other) && (other.store[RESOURCE_ENERGY] || 0) > 0) creep.withdraw(other, RESOURCE_ENERGY);
        }
        // Their container wears like any other (5000 hits every 500 ticks): the upgraders
        // beside it mend it for a third of what a tower twenty tiles off would spend.
        const box = st.ctrlContainer;
        if (carried > 0 && box && box.hits < box.hitsMax * config.defense.repairBelow && creep.pos.inRangeTo(box, 3)) {
            creep.repair(box);
            return;
        }
        if (carried > 0) upgrade(creep, st);
        return;
    }

    // No feed or a dry one: fetch energy ourselves, then come back.
    if (carried === 0) {
        m.fetching = true;
        delete m.at;
    } else if (m.ubw || m.again) m.fetching = false;
    if (m.fetching) {
        const ok = acquire(creep, st, {
            dropped: true,
            sourceContainers: true,
            // Leave what the towers still need in storage.
            storage: !!(st.storage && (st.storage.store[RESOURCE_ENERGY] || 0) > 500 + towerDeficit(st)),
            harvest: st.count('miner') < st.sources.length,
        });
        if (!ok) {
            if (carried > 0) m.fetching = false;
            else idle(creep, st);
        }
        return;
    }
    upgrade(creep, st);
}

function haulable(st) {
    let n = 0;
    for (let i = 0; i < st.sources.length; i++) {
        if (st.sources[i].container) n += st.sources[i].container.store[RESOURCE_ENERGY] || 0;
    }
    for (let i = 0; i < st.dropped.length; i++) n += st.dropped[i].amount;
    if (st.storage) n += st.storage.store[RESOURCE_ENERGY] || 0;
    return n;
}

/** Workers rearm towers when no hauler can, and in danger alongside the haulers. */
function workerRearm(st) {
    return towerDeficit(st) > 0 && (st.count('hauler') === 0 || st.danger);
}

function chooseTask(creep, st) {
    const haulers = st.count('hauler');
    const rh = util.roomHeap(st.name);
    const needEnergy = rh.needEnergy || 0;
    // A rampart of the wall is being broken: the load goes into it. The towers have not
    // stopped that, and a worker mends for a fifth of what a tower at range spends.
    if (holdSpot(creep, st)) return 'hold';
    // Rearming towers outranks everything else, the downgrade emergency included.
    if (workerRearm(st)) return 'fill';
    if (st.downgrade && st.ctrl.ticksToDowngrade < 3000) return 'upgrade';
    // Keep the spawn fed for its next creep when no hauler can do it (none alive,
    // or nothing lying around for them to haul).
    if (st.refill.length && st.energy < Math.max(300, needEnergy) && (haulers === 0 || haulable(st) < 200)) return 'fill';
    if (st.downgrade) return 'upgrade';
    if (st.sites.length) {
        if (freshRamparts(st).length) return 'repair';
        // Loads picked up in 100 ticks out of every 300 (a job is chosen once per load).
        if (Game.time % 300 < 100 && thinRamparts(st).length) {
            let owed = 0;
            for (let i = 0; i < st.sites.length; i++) owed += st.sites[i].progressTotal - st.sites[i].progress;
            if (owed > 20000) return 'repair';
        }
        return 'build';
    }
    if (repairObjects(st).length) return 'repair';
    // Spare energy, or the wall's share of the upgrading (its upgraders take fewer WORK parts).
    if (defense.lean(st)) return defense.thin(st) ? 'fortify' : 'wait';
    if ((defense.spareEnergy(st) || defense.wallShare(st)) && defense.fortifyTargets(st).length) return 'fortify';
    return saving(st) ? 'wait' : 'upgrade';
}

/**
 * A room at level 8 that saves for its nuker, builds it or loads it (industry.nukerPending):
 * its workers do not put the spare energy into the controller, which gains no level from it.
 */
function saving(st) {
    return st.rcl === 8 && !st.downgrade && industry.nukerPending(st);
}

function worker(creep, m) {
    let st = homeState(creep);
    if (!st && m.colony) {
        // A pioneer whose room is not claimed yet waits for it there.
        util.travel(creep, util.roomCenter(m.home), { range: 10, reusePath: 50 });
        return;
    }
    if (!st) {
        const near = util.nearestOwnedRoom(creep.room.name, r => r.find(FIND_MY_SPAWNS).length > 0);
        if (!near) {
            creep.suicide();
            return;
        }
        m.home = near.name;
        st = roomState.get(near);
    }
    toggleWorking(creep, m);
    if (creep.room.name !== st.name) {
        util.travel(creep, st.anchor, { range: 4 });
        return;
    }
    // A rampart of the wall is being broken: energy for it comes from any store of the room,
    // the upgraders' container and the links included.
    const holding = !!defense.underFire(st);
    // That, or towers to rearm: no detour to the labs, and the storage down to nothing.
    const urgent = holding || workerRearm(st);
    // The wall's share of the upgrading (config.defense.wallShare): what the upgraders, a tenth
    // fewer, leave in their container above 1000. Most storages stand empty, so it never got
    // to the worker otherwise.
    const share = !holding && defense.wallShare(st);
    if (!m.working && !urgent && boostOnDuty(creep, m, st)) return;
    if (!m.working) {
        const haulers = st.count('hauler');
        const reserve = urgent ? 0 : (haulers ? 2000 : 300) + towerDeficit(st);
        const stored = st.storage ? (st.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const ok = acquire(creep, st, {
            dropped: true,
            sourceContainers: true,
            ctrlContainer: holding || (share ? 1000 : false),
            links: holding,
            storage: !!(st.storage && stored > reserve),
            // Something to build and the storage run low: what the terminal holds beyond its
            // reserve is there to be spent (haulers take it under the same rule).
            terminal: !!(st.terminal && st.sites.length && stored < 50000 &&
                (st.terminal.store[RESOURCE_ENERGY] || 0) > terminalKeep(st) + 2000),
            // Harvest only while sources lack miners: miners own the harvest spots.
            harvest: st.count('miner') < st.sources.length,
        });
        if (!ok) {
            // Nothing (more) to take here: a real load goes to work, a few scraps wait for more.
            if ((creep.store[RESOURCE_ENERGY] || 0) >= creep.store.getCapacity() * LOAD_COMMIT) {
                m.working = true;
                delete m.t;
                delete m.tk;
            } else idle(creep, st);
        }
        return;
    }
    // A load is spent on the job it was taken for: the job is picked once per load and
    // kept until the load is gone or the job is done (the site got built, nothing is left
    // to mend). Only towers that must be rearmed pull a worker off it, and a rampart of
    // the wall that is being broken.
    if (!m.task || (m.task !== 'fill' && workerRearm(st)) || (m.task !== 'hold' && holdSpot(creep, st))) {
        setTask(m, chooseTask(creep, st));
    }
    if (runTask(creep, st, m)) return;
    // Done before the load ran out: the next job gets the rest. The same job again means
    // another target (an unreachable one has been marked).
    setTask(m, chooseTask(creep, st));
    if (runTask(creep, st, m)) return;
    // Nothing of that can be done right now: upgrade this tick and look again on the next.
    delete m.task;
    delete m.t;
    delete m.tk;
    if (saving(st) || defense.lean(st)) idle(creep, st);
    else upgrade(creep, st);
}

function setTask(m, task) {
    if (task === m.task) return;
    m.task = task;
    delete m.t;
    delete m.tk;
}

/** Carry on with the worker's job. False when there is nothing (left) to do for it. */
function runTask(creep, st, m) {
    if (m.task === 'hold') return doHold(creep, st);
    if (m.task === 'fill') return deliver(creep, st, { only: 'refill' });
    if (m.task === 'build') return doBuild(creep, st, m);
    if (m.task === 'repair') return doRepair(creep, st, m);
    if (m.task === 'fortify') return doFortify(creep, st, m);
    // Nothing to do and the energy is being saved: stand by, and look for a job again next tick.
    if (m.task === 'wait') {
        delete m.task;
        idle(creep, st);
        return true;
    }
    upgrade(creep, st);
    return true;
}

function courier(creep, m) {
    const recipient = Game.rooms[m.home];
    if (!recipient || !recipient.controller || !recipient.controller.my) {
        recycle(creep);
        return;
    }
    toggleWorking(creep, m);
    if (!m.working) {
        const donor = Game.rooms[m.from];
        const dst = donor && donor.controller && donor.controller.my ? roomState.get(donor) : null;
        if (!dst || !dst.storage || (dst.storage.store[RESOURCE_ENERGY] || 0) < config.courier.donorStopStorage) {
            m.role = 'hauler';
            return;
        }
        const stor = dst.storage;
        if (!creep.pos.isNearTo(stor)) {
            util.travel(creep, stor, { reusePath: 50 });
            return;
        }
        creep.withdraw(stor, RESOURCE_ENERGY);
        return;
    }
    const st = roomState.get(recipient);
    if (creep.room.name !== st.name) {
        util.travel(creep, st.anchor, { range: 4, reusePath: 50 });
        return;
    }
    if (!deliver(creep, st, { ctrl: true, storage: st.storageActive })) idle(creep, st);
}

function defender(creep, m) {
    const st = homeState(creep);
    if (!st) {
        recycle(creep);
        return;
    }
    if (creep.room.name !== st.name) {
        util.travel(creep, st.anchor, { range: 4 });
        return;
    }
    if (!st.hostiles.length) {
        if (creep.ticksToLive < 200) recycle(creep);
        else idle(creep, st);
        return;
    }
    let target = null;
    let bestD = Infinity;
    for (let i = 0; i < st.hostiles.length; i++) {
        const h = st.hostiles[i];
        const d = creep.pos.getRangeTo(h) - (util.hasParts(h, [HEAL]) ? 3 : 0);
        if (d < bestD) {
            bestD = d;
            target = h;
        }
    }
    if (creep.pos.isNearTo(target)) {
        creep.attack(target);
        if (util.countParts(creep, RANGED_ATTACK)) {
            // The splash would wear down leftovers we are emptying: aim instead.
            if (nearSpared(creep)) creep.rangedAttack(target);
            else creep.rangedMassAttack();
        }
    } else {
        if (util.countParts(creep, RANGED_ATTACK) && creep.pos.inRangeTo(target, 3)) creep.rangedAttack(target);
        util.travel(creep, target);
    }
}

/**
 * Room a claimer should go on to after `done`: the first room of the claim
 * list (Memory.empire.claim target, then next) that is not ours yet, or null.
 */
function nextClaimRoom(done) {
    util.unpackClaim();
    const c = Memory.empire && Memory.empire.claim;
    if (!c) return null;
    const list = [c.target].concat(c.next || []);
    for (let i = 0; i < list.length; i++) {
        if (list[i] !== done && !util.isOwned(list[i]) && !util.isAvoided(list[i])) return list[i];
    }
    return null;
}

/** Done with `target` (claimed or given up): walk on to the next room of the claim list, else suicide. */
function claimerMoveOn(creep, m, target) {
    const next = nextClaimRoom(target);
    if (!next) {
        creep.suicide();
        return;
    }
    util.log(creep.name + ' moves on from ' + target + ' to ' + next);
    m.targetRoom = next;
}

function claimer(creep, m) {
    const target = m.targetRoom;
    if (!target || util.isAvoided(target)) {
        recycle(creep);
        return;
    }
    // Before leaving, put our signature on the controller of the room we spawned in.
    if (!m.homeSigned && !require('colony').via(target) && creep.room.name === m.home && creep.room.name !== target) {
        const home = creep.room.controller;
        if (!home || !home.my || (home.sign && home.sign.text === config.signature && home.sign.username === util.myName())) {
            m.homeSigned = true;
        } else if (creep.pos.isNearTo(home)) {
            if (sign(creep, home)) m.homeSigned = true;
        } else {
            util.travel(creep, home);
            return;
        }
    }
    if (creep.room.name !== target) {
        util.travel(creep, util.roomCenter(target), { range: 20, reusePath: 50 });
        return;
    }
    const ctrl = creep.room.controller;
    if (!ctrl) {
        if (Memory.empire && Memory.empire.claim && Memory.empire.claim.target === target) util.advanceClaim();
        claimerMoveOn(creep, m, target);
        return;
    }
    if (ctrl.my) {
        if (creep.pos.isNearTo(ctrl)) {
            if (!sign(creep, ctrl)) claimerMoveOn(creep, m, target);
        } else {
            util.travel(creep, ctrl);
        }
        return;
    }
    if (ctrl.owner) {
        util.warn(target + ' is owned by ' + ctrl.owner.username + '; dropping claim');
        if (Memory.empire && Memory.empire.claim && Memory.empire.claim.target === target) util.advanceClaim();
        claimerMoveOn(creep, m, target);
        return;
    }
    if (!creep.pos.isNearTo(ctrl)) {
        util.travel(creep, ctrl);
        return;
    }
    // Somebody else's reservation locks the controller (claimController fails with
    // ERR_INVALID_TARGET): take it down first, a tick per CLAIM part every tick.
    if (ctrl.reservation && ctrl.reservation.username !== util.myName()) {
        creep.attackController(ctrl);
        sign(creep, ctrl);
        return;
    }
    const res = creep.claimController(ctrl);
    sign(creep, ctrl);
    if (res === OK) {
        util.log('Claimed ' + target);
        Game.notify('Claimed room ' + target);
    } else if (res === ERR_GCL_NOT_ENOUGH) {
        creep.reserveController(ctrl);
    } else if (res !== ERR_TIRED) {
        util.warn('claimController in ' + target + ' failed with ' + res);
    }
}

/**
 * Escort of a claim whose target somebody else keeps reserved: kills the CLAIM
 * creeps of other players in the room (their reservers; armed ones next), then
 * waits near the controller for the next one. It stays after the claim: a
 * reserver can still attack a new room's controller and block its upgrading.
 */
function escort(creep, m) {
    const target = m.targetRoom;
    const mend = () => {
        if (creep.hits < creep.hitsMax && creep.getActiveBodyparts(HEAL)) creep.heal(creep);
    };
    if (!target) {
        recycle(creep);
        return;
    }
    if (creep.room.name !== target) {
        mend();
        util.travel(creep, util.roomCenter(target), { range: 20, reusePath: 20 });
        return;
    }
    const hostiles = util.find(creep.room, FIND_HOSTILE_CREEPS);
    let prey = null;
    let best = Infinity;
    for (let i = 0; i < hostiles.length; i++) {
        const h = hostiles[i];
        const claims = util.countParts(h, CLAIM) > 0;
        if (!claims && !armed(h)) continue;
        const d = creep.pos.getRangeTo(h) - (claims ? 100 : 0);
        if (d < best) {
            best = d;
            prey = h;
        }
    }
    if (prey) {
        engage(creep, prey, true);
        if (!creep.pos.isNearTo(prey)) mend();
        return;
    }
    mend();
    const ctrl = creep.room.controller;
    if (ctrl && !creep.pos.inRangeTo(ctrl, 3)) {
        util.travel(creep, ctrl, { range: 2 });
        return;
    }
    util.markIdle(creep);
}

function scout(creep, m) {
    const queue = Memory.empire && Memory.empire.scoutQueue ? Memory.empire.scoutQueue : [];
    while (!m.targetRoom && queue.length) {
        const next = queue.shift();
        if (!util.isAvoided(next)) m.targetRoom = next;
    }
    if (m.targetRoom && util.isAvoided(m.targetRoom)) delete m.targetRoom;
    if (!m.targetRoom) {
        recycle(creep);
        return;
    }
    if (creep.room.name !== m.targetRoom) {
        util.travel(creep, util.roomCenter(m.targetRoom), { range: 20, reusePath: 50 });
        return;
    }
    // Arrived: note what is here (sources, controller, owner) and move on.
    empire.record(creep.room, true);
    delete m.targetRoom;
    if (!queue.length) recycle(creep);
}


/* ------------------------------------------------------------------ */
/* War: soldiers (melee / ranged / healer)                             */
/* ------------------------------------------------------------------ */

const ARMED_PARTS = [ATTACK, RANGED_ATTACK];
const KEEPER = 'Source Keeper';

const STRUCTURE_KILL_ORDER = {
    [STRUCTURE_TOWER]: 100,
    [STRUCTURE_SPAWN]: 90,
    [STRUCTURE_STORAGE]: 60,
    [STRUCTURE_TERMINAL]: 60,
    [STRUCTURE_EXTENSION]: 50,
    [STRUCTURE_LINK]: 40,
    [STRUCTURE_LAB]: 40,
    [STRUCTURE_RAMPART]: 5,
};

/** Ownerless structures razed after the hostile ones (config.war.razeAll); higher goes first. Walls and roads are kept. */
const NEUTRAL_RAZE = {
    [STRUCTURE_CONTAINER]: 30,
};

/** Hostile ramparts in the room keyed by position (per-tick cache). */
function rampartMap(room) {
    return util.cache(room.name + '|rampartMap', () => {
        const out = {};
        const list = room.find(FIND_HOSTILE_STRUCTURES, { filter: s => s.structureType === STRUCTURE_RAMPART });
        for (let i = 0; i < list.length; i++) out[list[i].pos.x + ':' + list[i].pos.y] = list[i];
        return out;
    });
}

/** Is this object standing under a hostile rampart (attacks hit the rampart instead)? */
function covered(obj) {
    return !!rampartMap(obj.room)[obj.pos.x + ':' + obj.pos.y];
}

/**
 * A structure of a player who does not own the room's controller: left behind
 * by a previous owner, inactive, so a tower like that cannot fire.
 */
function leftover(s) {
    const ctrl = s.room.controller;
    // Without a controller (stronghold towers) everything stays active.
    if (!ctrl || !s.owner) return false;
    return !(ctrl.owner && ctrl.owner.username === s.owner.username);
}

/**
 * Left standing: another player's leftover in a room of ours that we are
 * still emptying (roomState loot), or elsewhere a harmless structure holding
 * energy or resources for when we settle (config.war.spareEnergy).
 */
function spared(s) {
    const room = s.room;
    if (!room.controller || !room.controller.my) return war.sparesEnergy(s);
    const ids = util.cache(room.name + '|lootIds', () => {
        const out = {};
        const loot = roomState.get(room).loot;
        for (let i = 0; i < loot.length; i++) out[loot[i].id] = true;
        return out;
    });
    return !!ids[s.id];
}

/** Would a mass attack from here chip a structure we leave standing? */
function nearSpared(creep) {
    const room = creep.room;
    if (!room.controller || !room.controller.my) {
        return creep.pos.findInRange(FIND_HOSTILE_STRUCTURES, 3, { filter: war.sparesEnergy }).length > 0;
    }
    const loot = roomState.get(room).loot;
    for (let i = 0; i < loot.length; i++) if (loot[i].owner && creep.pos.inRangeTo(loot[i], 3)) return true;
    return false;
}

/** Can this creep or structure hurt us (or keep others alive)? */
function canResist(obj) {
    if (obj.structureType) return obj.structureType === STRUCTURE_TOWER && (obj.store[RESOURCE_ENERGY] || 0) >= 10 && !leftover(obj);
    return util.hasParts(obj, [ATTACK, RANGED_ATTACK, HEAL]);
}

/**
 * What to hit among hostile creeps and towers: the closest thing that can
 * fight back wins, healers break ties, harmless creeps come after that.
 * Leftover towers of a previous owner cannot fire and are not counted here.
 */
function pickHostileCreep(creep, hostiles) {
    const towers = util.find(creep.room, FIND_HOSTILE_STRUCTURES, 'towers', s => s.structureType === STRUCTURE_TOWER);
    const candidates = hostiles.concat(towers);
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < candidates.length; i++) {
        const h = candidates[i];
        // Anything under a rampart only soaks damage into millions of rampart hits: last resort.
        if (covered(h) || (h.structureType && leftover(h))) continue;
        let score = -creep.pos.getRangeTo(h) * 10;
        if (canResist(h)) score += 1000;
        if (!h.structureType && util.hasParts(h, [HEAL])) score += 15;
        score -= h.hits / 2000;
        if (score > bestScore) {
            bestScore = score;
            best = h;
        }
    }
    return best;
}

/**
 * Hostile structure to hit: towers and spawns first, then the rest, closest
 * wins ties. Leftovers in our rooms that still hold loot are never hit.
 */
function pickHostileStructure(creep) {
    const list = util.find(creep.room, FIND_HOSTILE_STRUCTURES, 'killable',
        s => s.structureType !== STRUCTURE_CONTROLLER && s.hits != null && s.structureType !== STRUCTURE_RAMPART);
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (covered(s) || spared(s)) continue;
        const score = (STRUCTURE_KILL_ORDER[s.structureType] || 20) * 100 - creep.pos.getRangeTo(s);
        if (score > bestScore) {
            bestScore = score;
            best = s;
        }
    }
    if (best) return best;
    if (!(creep.room.controller && creep.room.controller.my)) {
        // Last stage: everything with hit points goes, closest first.
        const sweep = war.sweepTargets(creep.room);
        if (sweep.length) return creep.pos.findClosestByRange(sweep);
    }
    // Only rampart-covered things remain: the whole squad focuses the weakest rampart.
    const ramparts = util.find(creep.room, FIND_HOSTILE_STRUCTURES, 'ramparts', s => s.structureType === STRUCTURE_RAMPART);
    if (ramparts.length) {
        return util.cache(creep.room.name + '|weakestRampart', () => {
            let weakest = ramparts[0];
            for (let i = 1; i < ramparts.length; i++) if (ramparts[i].hits < weakest.hits) weakest = ramparts[i];
            return weakest;
        });
    }
    if (!config.war.razeAll || (creep.room.controller && creep.room.controller.my)) return null;
    // Nothing owned is left: flatten the neutral leftovers, quick ones first, walls last.
    const neutral = util.find(creep.room, FIND_STRUCTURES, 'neutral', s => NEUTRAL_RAZE[s.structureType] && !s.my && !war.sparesEnergy(s));
    best = null;
    bestScore = -Infinity;
    for (let i = 0; i < neutral.length; i++) {
        const s = neutral[i];
        const score = NEUTRAL_RAZE[s.structureType] * 100 - creep.pos.getRangeTo(s);
        if (score > bestScore) {
            bestScore = score;
            best = s;
        }
    }
    return best;
}

/**
 * What the soldiers in this room are after right now, the same list for every one of them
 * (per-tick cache): hostile creeps and structures that are not under a rampart; once none is
 * left, the final sweep takes everything with hit points except roads (ramparts, walls,
 * leftovers; config.war.finalSweep). In our own rooms (war target set to fight an intruder)
 * only enemies count, and leftovers that still hold loot are left standing.
 */
function targetPool(room, hostiles) {
    return util.cache(room.name + '|warPool', () => {
        const own = !!(room.controller && room.controller.my);
        const all = !own && war.unrestricted(room.name);
        const ok = o => all || !covered(o);
        const candidates = [];
        for (let i = 0; i < hostiles.length; i++) if (ok(hostiles[i])) candidates.push(hostiles[i]);
        const structs = util.find(room, FIND_HOSTILE_STRUCTURES, 'killable',
            s => s.structureType !== STRUCTURE_CONTROLLER && s.hits != null && s.structureType !== STRUCTURE_RAMPART);
        for (let i = 0; i < structs.length; i++) if (ok(structs[i]) && !spared(structs[i])) candidates.push(structs[i]);
        if (all) {
            // Nothing is spared here: ramparts and walls are ordinary targets.
            const extra = util.find(room, FIND_STRUCTURES, 'rampartsWalls',
                s => (s.structureType === STRUCTURE_RAMPART && !s.my) || s.structureType === STRUCTURE_WALL);
            for (let i = 0; i < extra.length; i++) candidates.push(extra[i]);
        }
        if (candidates.length || own) return candidates;
        // Last stage: nothing uncovered is left, so everything with hit points goes.
        const sweep = war.sweepTargets(room);
        if (sweep.length) return sweep;
        if (!config.war.razeAll) return candidates;
        const neutral = util.find(room, FIND_STRUCTURES, 'neutral', s => NEUTRAL_RAZE[s.structureType] && !s.my && !war.sparesEnergy(s));
        for (let i = 0; i < neutral.length; i++) if (ok(neutral[i])) candidates.push(neutral[i]);
        return candidates;
    });
}

/**
 * Closest-first targeting in a straight line: the nearest thing of the pool. Used in our own
 * rooms and when the way in cannot be planned (siege); a wall next to a soldier never
 * outranks an enemy. Soldiers are short-lived, so time spent walking to a "better" target is
 * wasted.
 */
function pickClosestTarget(creep, hostiles) {
    const pool = targetPool(creep.room, hostiles);
    return pool.length ? creep.pos.findClosestByRange(pool) : null;
}

/** Nothing reachable: chew through the nearest wall or rampart instead of standing still. */
function breachTarget(creep) {
    const walls = util.find(creep.room, FIND_STRUCTURES, 'walls',
        s => s.hits > 0 && (s.structureType === STRUCTURE_WALL || (s.structureType === STRUCTURE_RAMPART && !s.my)));
    // Of the nearest ones the weakest: a thin rampart beside a thick wall goes first.
    let best = null;
    let bestRange = Infinity;
    for (let i = 0; i < walls.length; i++) {
        const d = creep.pos.getRangeTo(walls[i]);
        if (d < bestRange || (d === bestRange && walls[i].hits < best.hits)) {
            best = walls[i];
            bestRange = d;
        }
    }
    return best;
}

/** Can this creep hurt ours (live ATTACK or RANGED_ATTACK parts)? Peaceful creeps are let go on the way. */
function armed(c) {
    return util.hasParts(c, ARMED_PARTS);
}

/**
 * Armed enemy met outside the target room: the nearest one within
 * config.war.engageRange tiles that can be hurt (not under a rampart, not in
 * a room under someone's safe mode). Source keepers only count once they are
 * in their own shooting range.
 */
function armedInReach(creep) {
    const reach = config.war.engageRange;
    if (!reach) return null;
    const ctrl = creep.room.controller;
    if (ctrl && !ctrl.my && ctrl.safeMode) return null;
    const hostiles = util.find(creep.room, FIND_HOSTILE_CREEPS);
    let best = null;
    let bestD = Infinity;
    for (let i = 0; i < hostiles.length; i++) {
        const h = hostiles[i];
        const d = creep.pos.getRangeTo(h);
        if (d >= bestD || d > (h.owner && h.owner.username === KEEPER ? Math.min(reach, 3) : reach)) continue;
        if (!armed(h) || covered(h)) continue;
        bestD = d;
        best = h;
    }
    return best;
}

/**
 * On the road (march, rally, way home): fight an armed enemy within reach
 * instead of walking past it. Healers stay with the fighters meanwhile.
 * False when there is nobody to fight (or no way to get at them): walk on.
 */
function fightOnTheWay(creep, healer) {
    const foe = armedInReach(creep);
    if (!foe) return false;
    if (healer) {
        const fighters = util.find(creep.room, FIND_MY_CREEPS, 'fighters',
            c => c.memory.role === 'soldier' && c.memory.kind !== 'healer');
        if (!fighters.length) return false;
        healerFollow(creep);
        return true;
    }
    if (!engage(creep, foe, true)) return false;
    creep.say('⚔️', true);
    return true;
}

/**
 * Hit the target, closing in first. While it is still out of weapon reach an
 * armed enemy that is within reach gets the hit instead. noBreach: never chew
 * through walls to get there; false is returned when the target cannot be
 * reached or hit.
 */
function engage(creep, target, noBreach) {
    util.aim(creep, target.pos);
    const melee = util.countParts(creep, ATTACK) > 0;
    const ranged = util.countParts(creep, RANGED_ATTACK) > 0;
    const range = creep.pos.getRangeTo(target);
    if (ranged) {
        // Mass attack only hurts owned things: ownerless walls and containers need an aimed shot.
        // Never next to leftovers we are emptying: the splash would wear them down.
        if (range <= 1 && target.owner && !nearSpared(creep)) creep.rangedMassAttack();
        else if (range <= 3) creep.rangedAttack(target);
    }
    if (melee && range <= 1) creep.attack(target);
    if ((melee && range > 1) || (ranged && range > 3)) {
        const hostiles = util.find(creep.room, FIND_HOSTILE_CREEPS);
        for (let i = 0; i < hostiles.length; i++) {
            const h = hostiles[i];
            if (h === target || !armed(h) || covered(h)) continue;
            const d = creep.pos.getRangeTo(h);
            if (melee && range > 1 && d <= 1) {
                creep.attack(h);
                break;
            }
            if (ranged && range > 3 && d <= 3) {
                creep.rangedAttack(h);
                break;
            }
        }
    }
    let res = OK;
    if (melee || range > 3) {
        if (range > 1 || melee) res = util.travel(creep, target, { range: melee ? 1 : 3, reusePath: 5 });
    } else if (ranged && range < 3 && !target.structureType && target.getActiveBodyparts(ATTACK)) {
        // Keep melee creeps at arm's length.
        const dir = util.stepAwayFrom(creep, target.pos);
        if (dir) creep.move(dir);
    }
    if (res === ERR_NO_PATH) {
        if (noBreach) return range <= (ranged ? 3 : 1);
        const wall = breachTarget(creep);
        if (wall) {
            if (creep.pos.isNearTo(wall)) {
                if (melee) creep.attack(wall);
                if (ranged) creep.rangedAttack(wall);
                // Standing still on purpose: not a traffic jam to step out of.
                util.settle(creep);
            } else util.travel(creep, wall, { range: 1, reusePath: 5 });
        }
    }
    return true;
}

/** Something of theirs already within weapon reach: an armed creep first, then any creep, then a structure. */
function prey(creep, pool, reach) {
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < pool.length; i++) {
        const o = pool[i];
        const d = creep.pos.getRangeTo(o);
        if (d > reach) continue;
        const score = (o.structureType ? 0 : (armed(o) ? 200 : 100)) - d * 10 - o.hits / 100000;
        if (score > bestScore) {
            bestScore = score;
            best = o;
        }
    }
    return best;
}

/** Counts the turns a soldier has stood on the same tile; called once at each of its turns in the target. */
function standing(creep) {
    const key = creep.pos.x + ':' + creep.pos.y + ':' + creep.pos.roomName;
    const prev = heap.stood[creep.name];
    if (prev && prev.k === key) return ++prev.n;
    heap.stood[creep.name] = { k: key, n: 0 };
    return 0;
}

/** Turns a creep of ours had stood still when it last had its turn (-1: not a soldier in the target). */
function stoodStill(creep) {
    const a = heap.stood[creep.name];
    return a ? a.n : -1;
}

/**
 * In the target room: go for the target that is nearest by the way there (war.plan), not in a
 * straight line, and break the wall or rampart that lies on that way. The squad moves along the
 * plan itself, one step a tick, without path searches: whoever stands at the target or the wall
 * stays there and hits every tick, the others queue behind it instead of milling about, the
 * stronger ones changing places with weaker ones in front of them. An enemy within weapon reach
 * is always worth more than stone. False when no way was found (the caller then picks in a
 * straight line as before).
 */
function siege(creep, pool) {
    const room = creep.room;
    if (!config.war.breach || !pool.length || (room.controller && room.controller.my)) return false;
    const plan = war.plan(room, pool);
    const w = plan && war.way(plan, creep.pos);
    if (!w) return false;
    const melee = creep.getActiveBodyparts(ATTACK) > 0;
    const ranged = creep.getActiveBodyparts(RANGED_ATTACK) > 0;
    const reach = melee ? 1 : 3;
    const aim = w.barrier || w.goal;
    util.aim(creep, aim.pos);
    const range = creep.pos.getRangeTo(aim);
    // A wall beside a soldier is hit on the way to the one being broken, and by one stuck in a
    // queue: it costs nothing and widens the gap.
    const idle = w.barrier ? range > 1 : stoodStill(creep) >= 1;
    if (melee) {
        const t = prey(creep, pool, 1) || (w.barrier && range <= 1 ? aim : null) || (idle ? war.beside(plan, creep.pos) : null);
        if (t) creep.attack(t);
    }
    if (ranged) {
        const t = prey(creep, pool, 3) || (w.barrier && range <= 3 ? aim : null);
        if (t) creep.rangedAttack(t);
    }
    if (range > reach) advance(creep, plan, w, reach);
    else if (!melee && ranged && range < 3 && !aim.structureType && aim.getActiveBodyparts(ATTACK)) {
        // Keep melee creeps at arm's length.
        const dir = util.stepAwayFrom(creep, aim.pos);
        if (dir) creep.move(dir);
    }
    return true;
}

/** One step along the squad's plan toward the target or the wall on the way (w.tile). */
function advance(creep, plan, w, reach) {
    const aim = w.barrier || w.goal;
    const n = war.step(plan, creep.pos);
    if (!n) {
        util.travel(creep, aim, { range: reach, reusePath: 5 });
        return;
    }
    const ahead = war.occupants(creep.room)[n.k];
    if (!ahead) {
        creep.move(creep.pos.getDirectionTo(n.x, n.y));
        return;
    }
    // Somebody stands on the way: step around, onto any free tile that is nearer than this one.
    const side = war.around(plan, creep.pos);
    if (side) {
        creep.move(creep.pos.getDirectionTo(side.x, side.y));
        return;
    }
    // Is another place beside the target free?
    if (reach === 1) {
        const spot = war.freeSpot(plan, creep.pos, w.tile);
        if (spot) {
            if (creep.pos.isNearTo(spot)) creep.move(creep.pos.getDirectionTo(spot));
            else util.travel(creep, spot, { range: 0, reusePath: 3 });
            return;
        }
    }
    if (ahead.my && stoodStill(ahead) >= 1) {
        // A queue. The stronger one belongs in front: the two change places.
        if (!ahead.fatigue && heap.swapped[ahead.name] !== Game.time && heap.swapped[creep.name] !== Game.time &&
            war.power(creep) > war.power(ahead) * 1.3 + 20) {
            creep.move(creep.pos.getDirectionTo(ahead));
            ahead.move(ahead.pos.getDirectionTo(creep));
            heap.swapped[ahead.name] = heap.swapped[creep.name] = Game.time;
        } else util.markIdle(creep);
        return;
    }
    // Somebody on the move: follow. A creep that is not of the squad and does not move: go around it.
    if (stoodStill(creep) >= 3 && !(ahead.my && ahead.memory.role === 'soldier')) {
        util.travel(creep, aim, { range: reach, reusePath: 5 });
    } else creep.move(creep.pos.getDirectionTo(n.x, n.y));
}

function healAround(creep) {
    const hurt = util.find(creep.room, FIND_MY_CREEPS, 'hurt', c => c.hits < c.hitsMax);
    if (!hurt.length) return false;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < hurt.length; i++) {
        const c = hurt[i];
        const range = creep.pos.getRangeTo(c);
        if (range > 3) continue;
        const score = c.hits / c.hitsMax + range * 0.1;
        if (score < bestScore) {
            bestScore = score;
            best = c;
        }
    }
    if (!best) return false;
    if (creep.pos.isNearTo(best)) creep.heal(best);
    else creep.rangedHeal(best);
    return true;
}

/** Healers shadow the most damaged fighter nearby, or the closest one. */
function healerFollow(creep, fallbackPos) {
    const fighters = util.find(creep.room, FIND_MY_CREEPS, 'fighters',
        c => c.memory.role === 'soldier' && c.memory.kind !== 'healer');
    if (!fighters.length) {
        if (fallbackPos) util.travel(creep, fallbackPos, { range: 3 });
        return;
    }
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < fighters.length; i++) {
        const c = fighters[i];
        const score = c.hits / c.hitsMax * 10 + creep.pos.getRangeTo(c) * 0.5;
        if (score < bestScore) {
            bestScore = score;
            best = c;
        }
    }
    // Already beside it: a fighter boxed in by its healers may push this one aside.
    if (creep.pos.isNearTo(best)) util.markIdle(creep);
    util.travel(creep, best, { range: 1, reusePath: 3 });
}

function soldier(creep, m) {
    const w = war.state();
    const healer = m.kind === 'healer';
    if (healer) healAround(creep);

    // No war, or muster switched off and no target: go home and recycle.
    if (!w || (!w.muster && !w.target)) {
        recycle(creep);
        return;
    }

    // Memory.war.boost: a fresh soldier takes what the labs of the room it was spawned in hold
    // for its parts, then goes on. No labs there, or nothing for it: it goes on unboosted.
    if (w.boost && !m.boosted) {
        const home = Game.rooms[m.home];
        const hs = home && home.controller && home.controller.my ? roomState.get(home) : null;
        if (!hs || !hs.labs.length || creep.ticksToLive < 900 || creep.room.name !== m.home) m.boosted = Game.time;
        else if (takeBoost(creep, m, hs, true, null, w.target)) {
            creep.say('⚗️', true);
            return;
        }
    }

    // Target set: gather at the rally room, then march in and clear it.
    if (w.target) {
        const inTarget = creep.room.name === w.target;
        // Armed enemies met on the way are fought, not walked past.
        if (!inTarget && fightOnTheWay(creep, healer)) return;
        if (war.holding(w)) {
            // The target went into safe mode: pull back and wait at the rally point until
            // Memory.war.hold is deleted or the target changes, safe mode over or not.
            creep.say('⏳', true);
            const rally = war.rallyPos(w);
            if (rally) {
                util.markIdle(creep);
                if (!creep.pos.inRangeTo(rally, 6) || creep.pos.roomName !== rally.roomName) {
                    util.travel(creep, rally, { range: 5, reusePath: 50, avoidRoom: w.target });
                }
                return;
            }
            if (inTarget) {
                util.travel(creep, util.roomCenter(w.target), { range: 6 });
                return;
            }
        }
        if (inTarget && !war.holding(w)) {
            const hostiles = util.find(creep.room, FIND_HOSTILE_CREEPS);
            standing(creep);
            if (healer) {
                healerFollow(creep, war.rallyPos(w));
                return;
            }
            if (config.war.closestFirst && siege(creep, targetPool(creep.room, hostiles))) return;
            const target = config.war.closestFirst
                ? (pickClosestTarget(creep, hostiles) || pickHostileStructure(creep))
                : (pickHostileCreep(creep, hostiles) || pickHostileStructure(creep));
            if (target) engage(creep, target);
            else {
                // Cleared: hold the room near its centre, out of the exits.
                util.markIdle(creep);
                util.travel(creep, util.roomCenter(w.target), { range: 6 });
            }
            return;
        }
        if (w.go) {
            if (healer) {
                // Travel with the pack: stick to a fighter heading the same way if one is near.
                // Not to one on an exit tile: waiting next to it would block its way into the room.
                const near = creep.pos.findInRange(FIND_MY_CREEPS, 3, {
                    filter: c => c.memory.role === 'soldier' && c.memory.kind !== 'healer' && !util.onEdge(c.pos),
                });
                if (near.length && creep.pos.roomName !== w.target) {
                    // Already beside it: a fighter boxed in by its healers may push this one aside.
                    if (creep.pos.isNearTo(near[0])) util.markIdle(creep);
                    util.travel(creep, near[0], { range: 1, reusePath: 3 });
                    return;
                }
            }
            util.travel(creep, util.roomCenter(w.target), { range: 20, reusePath: 50 });
            return;
        }
        const rally = war.rallyPos(w);
        if (rally) {
            util.markIdle(creep);
            if (!creep.pos.inRangeTo(rally, 6) || creep.pos.roomName !== rally.roomName) {
                // Never cut through the target on the way to the rally point.
                util.travel(creep, rally, { range: 5, reusePath: 50, avoidRoom: w.target });
            }
            return;
        }
        // No rally room known yet: wait at home.
    }

    // Mustering at home: defend it if attacked, otherwise stay out of the way.
    const st = homeState(creep);
    if (!st) {
        recycle(creep);
        return;
    }
    if (creep.room.name !== st.name) {
        if (fightOnTheWay(creep, healer)) return;
        util.travel(creep, st.anchor, { range: 4, reusePath: 50 });
        return;
    }
    if (st.hostiles.length) {
        const target = healer ? null : pickHostileCreep(creep, st.hostiles);
        if (healer) healerFollow(creep, st.idle);
        else if (target) engage(creep, target);
        else idle(creep, st);
        return;
    }
    idle(creep, st);
}

/**
 * War: walk to the target's controller and attackController once its attack
 * block (or safe mode) is over and the whole team stands there, so all hits
 * land in the same tick and add up. One strike per creep; it then stays next
 * to the controller for vision until it dies.
 */
function unclaimer(creep, m) {
    const w = war.state();
    const target = m.targetRoom;
    if (!w || !w.unclaim || w.target !== target) {
        recycle(creep);
        return;
    }
    if (creep.room.name !== target) {
        creep.say('🏴', true);
        util.travel(creep, util.roomCenter(target), { range: 20, reusePath: 50 });
        return;
    }
    const ctrl = creep.room.controller;
    if (!war.enemyController(ctrl)) {
        creep.suicide();
        return;
    }
    if (!creep.pos.isNearTo(ctrl)) {
        creep.say('🏴', true);
        util.travel(creep, ctrl);
        return;
    }
    sign(creep, ctrl);
    if (m.struck || ctrl.upgradeBlocked || ctrl.safeMode) {
        creep.say(m.struck ? '🏴' : '🏴⏳' + (ctrl.upgradeBlocked || ctrl.safeMode), true);
        return;
    }
    // Hits only add up within one tick: wait for the rest of the team.
    if (!war.unclaimGo(w, ctrl)) {
        creep.say('🏴🤝', true);
        return;
    }
    const before = ctrl.ticksToDowngrade;
    const res = creep.attackController(ctrl);
    if (res === OK) {
        m.struck = Game.time;
        const parts = util.countParts(creep, CLAIM);
        let s = w.unclaimStrike;
        if (!s || s.t !== Game.time) {
            s = w.unclaimStrike = { t: Game.time, before, parts: 0, creeps: 0 };
            w.unclaimHits = (w.unclaimHits || 0) + 1;
        }
        s.parts += parts;
        s.creeps++;
        util.log('WAR: ' + creep.name + ' hit the ' + target + ' controller with ' + parts +
            ' CLAIM (RCL' + ctrl.level + ', ' + before + ' ticks to downgrade)');
    } else if (res !== ERR_TIRED) {
        util.warn('attackController in ' + target + ' failed with ' + res);
    }
}

/* ------------------------------------------------------------------ */
/* Remote mining (remote.js picks the rooms and asks for these creeps)  */
/* ------------------------------------------------------------------ */

/**
 * Miner on a source in an unowned room next to its home. Stands on the
 * container, which it builds and mends itself; without one the energy drops
 * at its feet for the haulers. Walks home while the room is unsafe.
 */
function remoteMiner(creep, m) {
    const st = homeState(creep);
    const r = remote.get(m.remote);
    let s = null;
    if (r) for (let i = 0; i < r.src.length; i++) if (r.src[i].id === m.sourceId) s = r.src[i];
    if (!st || !r || r.home !== st.name || !s) {
        recycle(creep);
        return;
    }
    if (remote.unsafe(r)) {
        idle(creep, st);
        return;
    }
    if (creep.room.name !== m.remote) {
        util.travel(creep, new RoomPosition(s.x, s.y, m.remote), { range: 1, reusePath: 40, via: r.via });
        return;
    }
    const src = Game.getObjectById(s.id);
    if (!src) return;
    const sources = remote.view(creep.room).sources;
    let box = null;
    for (let i = 0; i < sources.length; i++) if (sources[i].id === s.id) box = sources[i].container;
    if (box) {
        if (!creep.pos.isEqualTo(box.pos)) {
            // The miner being replaced may still stand on it: any tile next to the source will do.
            const taken = creep.pos.isNearTo(box.pos) && box.pos.lookFor(LOOK_CREEPS).length > 0;
            if (!(taken && creep.pos.isNearTo(src))) {
                util.travel(creep, box.pos, { range: 0 });
                if (!creep.pos.isNearTo(src)) return;
            }
        }
    } else if (!creep.pos.isNearTo(src)) {
        util.travel(creep, src, { range: 1 });
        return;
    }
    util.park(creep);
    const work = creep.getActiveBodyparts(WORK);
    const carried = creep.store[RESOURCE_ENERGY] || 0;
    if (box) {
        // Containers in unowned rooms lose 5000 hits every 100 ticks.
        if (box.hits < box.hitsMax - 4000 && carried >= work) {
            creep.repair(box);
            return;
        }
    } else if (config.remote.containers) {
        const sites = util.find(creep.room, FIND_MY_CONSTRUCTION_SITES, 'box', x => x.structureType === STRUCTURE_CONTAINER);
        let site = null;
        for (let i = 0; i < sites.length; i++) if (sites[i].pos.isNearTo(src)) site = sites[i];
        if (!site) {
            if (Game.time % 10 === 0 && !r.resBy && Object.keys(Game.constructionSites).length < 90) {
                creep.room.createConstructionSite(creep.pos.x, creep.pos.y, STRUCTURE_CONTAINER);
            }
        } else {
            // Fill up, then build until empty (m.b), like every builder.
            if (carried === 0) delete m.b;
            else if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) m.b = 1;
            if (m.b) {
                creep.build(site);
                return;
            }
        }
    }
    if (src.energy > 0) creep.harvest(src);
    if (box && carried > 0 && creep.store.getFreeCapacity(RESOURCE_ENERGY) < work * 2 && !creep.pos.isEqualTo(box.pos) &&
        box.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        creep.transfer(box, RESOURCE_ENERGY);
    }
}

/**
 * Hauler between a remote room and its home: loads at the source containers
 * (or from the ground), unloads like any hauler (towers, spawn, controller
 * container, storage). Too old for another round trip, it recycles at home.
 */
function remoteHauler(creep, m) {
    const st = homeState(creep);
    if (!st) {
        recycle(creep);
        return;
    }
    const r = remote.get(m.remote);
    if (!r || r.home !== st.name) {
        // The remote was given up: finish life as a hauler at home.
        m.role = 'hauler';
        delete m.remote;
        delete m.t;
        delete m.tk;
        return;
    }
    const carried = creep.store[RESOURCE_ENERGY] || 0;
    const unsafe = remote.unsafe(r);
    if (m.working && carried === 0) {
        m.working = false;
        delete m.t;
        delete m.tk;
        delete m.at;
        delete m.since;
    } else if (!m.working && (creep.store.getFreeCapacity() === 0 || (unsafe && carried > 0))) {
        m.working = true;
        delete m.t;
        delete m.tk;
    }
    if (m.working) {
        if (!unsafe && lines.work(creep, m.remote)) return;
        if (creep.room.name !== st.name) {
            util.travel(creep, st.storage || st.anchor, { range: 1, reusePath: 40, via: r.via });
            return;
        }
        if (!deliver(creep, st, {})) idle(creep, st);
        return;
    }
    if (unsafe) {
        idle(creep, st);
        return;
    }
    let trip = 0;
    for (let i = 0; i < r.src.length; i++) trip = Math.max(trip, r.src[i].c + r.src[i].d);
    if (creep.room.name === st.name && creep.ticksToLive < trip + 40) {
        recycle(creep);
        return;
    }
    let wait = r.src[util.hashString(creep.name) % r.src.length];
    if (creep.room.name !== m.remote) {
        util.travel(creep, new RoomPosition(wait.x, wait.y, m.remote), { range: 2, reusePath: 40, via: r.via });
        return;
    }
    const view = remote.view(creep.room);
    const free = creep.store.getFreeCapacity();
    if (acquire(creep, view, { dropped: true, sourceContainers: true, minAmount: Math.min(free, Math.max(100, creep.store.getCapacity() / 2)) })) return;
    // Loaded at one source: home it goes, not on to the other source (the next hauler takes
    // that one). Also when age presses.
    const begun = carried >= creep.store.getCapacity() * LOAD_COMMIT;
    if (begun && !m.since) m.since = Game.time;
    if (carried >= creep.store.getCapacity() * LOAD_FULL || (begun && Game.time - m.since > LOAD_WAIT) || (carried > 0 && creep.ticksToLive < trip + 40)) {
        m.working = true;
        delete m.t;
        delete m.tk;
        delete m.since;
        return;
    }
    if (begun && m.at) {
        // The rest of the load comes from where it was begun (acquire): it waits there.
        util.markIdle(creep);
        const there = new RoomPosition(m.at.x, m.at.y, m.remote);
        if (!creep.pos.inRangeTo(there, 3)) util.travel(creep, there, { range: 2 });
        return;
    }
    // Wait at the fullest container, out of the miner's way.
    let most = -1;
    for (let i = 0; i < view.sources.length; i++) {
        const c = view.sources[i].container;
        const n = c ? (c.store[RESOURCE_ENERGY] || 0) : -1;
        if (n > most) {
            most = n;
            for (let j = 0; j < r.src.length; j++) if (r.src[j].id === view.sources[i].id) wait = r.src[j];
        }
    }
    util.markIdle(creep);
    const pos = new RoomPosition(wait.x, wait.y, m.remote);
    if (!creep.pos.inRangeTo(pos, 3)) util.travel(creep, pos, { range: 2 });
}

/**
 * CLAIM creep on a remote controller: reserves it for us, or attacks the
 * reservation of whoever holds it (an invader core's outlives the core).
 */
function reserver(creep, m) {
    const st = homeState(creep);
    const r = remote.get(m.remote);
    if (!st || !r || r.cx == null) {
        recycle(creep);
        return;
    }
    if (remote.unsafe(r)) {
        idle(creep, st);
        return;
    }
    const pos = new RoomPosition(r.cx, r.cy, m.remote);
    if (creep.room.name !== m.remote || !creep.pos.isNearTo(pos)) {
        util.travel(creep, pos, { range: 1, reusePath: 40, via: r.via });
        return;
    }
    const ctrl = creep.room.controller;
    if (!ctrl || ctrl.owner) return;
    util.park(creep);
    sign(creep, ctrl);
    if (ctrl.reservation && ctrl.reservation.username !== util.myName()) {
        creep.attackController(ctrl);
        return;
    }
    creep.reserveController(ctrl);
}

/**
 * Guard for a remote room: kills invaders (armed ones first), then an invader
 * core, heals itself between blows, and goes home to recycle once the room
 * has been quiet for a while.
 */
function guard(creep, m) {
    const st = homeState(creep);
    const r = remote.get(m.remote);
    if (!st || !r) {
        recycle(creep);
        return;
    }
    const mend = () => {
        if (creep.hits < creep.hitsMax && creep.getActiveBodyparts(HEAL)) creep.heal(creep);
    };
    if (creep.room.name !== m.remote) {
        mend();
        if (m.clear > 20) recycle(creep);
        else util.travel(creep, util.roomCenter(m.remote), { range: 20, reusePath: 20, via: r.via });
        return;
    }
    const hostiles = util.find(creep.room, FIND_HOSTILE_CREEPS);
    let target = null;
    let best = Infinity;
    for (let i = 0; i < hostiles.length; i++) {
        const d = creep.pos.getRangeTo(hostiles[i]) - (armed(hostiles[i]) ? 100 : 0);
        if (d < best) {
            best = d;
            target = hostiles[i];
        }
    }
    if (!target) target = util.find(creep.room, FIND_HOSTILE_STRUCTURES, 'core', s => s.structureType === STRUCTURE_INVADER_CORE)[0] || null;
    if (target) {
        m.clear = 0;
        engage(creep, target, true);
        // Healing replaces a melee hit in the same tick: only while not in reach.
        if (!creep.pos.isNearTo(target)) mend();
        return;
    }
    mend();
    m.clear = (m.clear || 0) + 1;
    if (m.clear > 20) {
        recycle(creep);
        return;
    }
    util.markIdle(creep);
    if (util.onEdge(creep.pos) || !creep.pos.inRangeTo(util.roomCenter(m.remote), 12)) util.travel(creep, util.roomCenter(m.remote), { range: 10 });
}

/* ------------------------------------------------------------------ */
/* Minerals and chemistry (industry.js decides, these carry it out)     */
/* ------------------------------------------------------------------ */

/** Stands on the mineral's container and harvests every time the extractor has cooled down. */
function mineralMiner(creep, m) {
    const st = homeState(creep);
    if (!st || !st.mineral || !st.extractor) {
        recycle(creep);
        return;
    }
    const box = st.mineralContainer;
    if (creep.room.name !== st.name || (box ? !creep.pos.isEqualTo(box.pos) : !creep.pos.isNearTo(st.mineral))) {
        util.travel(creep, box || st.mineral, { range: box ? 0 : 1 });
        return;
    }
    util.park(creep);
    if (st.mineral.mineralAmount === 0) {
        // Exhausted for the next 50000 ticks.
        recycle(creep);
        return;
    }
    // A full container would spill onto the ground, where minerals decay.
    if (!st.extractor.cooldown && (!box || box.store.getFreeCapacity() >= creep.getActiveBodyparts(WORK))) creep.harvest(st.mineral);
}

/**
 * Empties stores other players left in `m.from` (a room of ours with no store of
 * its own, or a room nobody holds) into our terminal or storage in `m.home`:
 * loads until full or until nothing is left, then unloads everything before
 * going back. Travels around other players' rooms with towers, and turns home
 * when armed enemies are about outside our rooms.
 */
function porter(creep, m) {
    const st = homeState(creep);
    if (!st) {
        recycle(creep);
        return;
    }
    if (creep.store.getUsedCapacity() === 0) m.full = false;
    const abroad = !creep.room.controller || !creep.room.controller.my;
    const danger = abroad && creep.room.find(FIND_HOSTILE_CREEPS, { filter: c => util.hasParts(c, [ATTACK, RANGED_ATTACK]) }).length > 0;
    if (danger) {
        empire.record(creep.room, true);
        if (creep.store.getUsedCapacity() > 0) m.full = true;
        else {
            util.travel(creep, st.anchor, { range: 4, safe: true });
            return;
        }
    }
    if (!m.from) {
        // No room to empty (its memory was lost): it helps the haulers at home.
        m.role = 'hauler';
        return;
    }
    if (!m.full) {
        const fromRoom = Game.rooms[m.from];
        if (creep.room.name !== m.from || !fromRoom) {
            util.travel(creep, new RoomPosition(25, 25, m.from), { range: 20, safe: true });
            return;
        }
        const job = industry.porterLoad(fromRoom);
        if (!job) {
            // All gone: what is on board goes home, then the porter helps the haulers there.
            if (abroad) empire.record(fromRoom, true);
            if (creep.store.getUsedCapacity() > 0) m.full = true;
            else m.role = 'hauler';
            return;
        }
        if (!creep.pos.isNearTo(job.s)) {
            util.travel(creep, job.s);
            return;
        }
        const free = creep.store.getFreeCapacity();
        const res = creep.withdraw(job.s, job.r);
        if (res === OK) {
            if (free - Math.min(free, job.s.store[job.r]) <= 0) m.full = true;
        } else if (creep.store.getUsedCapacity() > 0) {
            m.full = true;
        } else {
            util.warn(m.from + ': a porter cannot take ' + job.r + ' from the ' + (job.s.structureType || 'ruin') + ' (' + res + ')');
            m.role = 'hauler';
        }
        return;
    }
    if (creep.room.name !== st.name) {
        util.travel(creep, st.storage || st.terminal || st.anchor, { safe: true });
        return;
    }
    let type = null;
    for (const r in creep.store) if (creep.store[r] > 0) type = r;
    let dest = type === RESOURCE_ENERGY ? (st.storageActive ? st.storage : st.terminal) : industry.destination(st, type, null);
    if (!dest || dest.store.getFreeCapacity(type) <= 0) dest = st.storageActive && st.storage.store.getFreeCapacity(type) > 0 ? st.storage : st.terminal;
    if (!dest) {
        recycle(creep);
        return;
    }
    if (!creep.pos.isNearTo(dest)) {
        util.travel(creep, dest);
        return;
    }
    creep.transfer(dest, type);
}

/**
 * Carries for the labs, the factory and the terminal: whatever industry.moves
 * lists for the room, one load at a time.
 */
function chemist(creep, m) {
    const st = homeState(creep);
    if (!st) {
        recycle(creep);
        return;
    }
    if (creep.room.name !== st.name) {
        util.travel(creep, st.anchor, { range: 4 });
        return;
    }
    if (finishMove(creep, st, m)) return;
    // Energy left from a move that fell through: put it away before the next load.
    if ((creep.store[RESOURCE_ENERGY] || 0) > 0) {
        const to = industry.energySink(st);
        if (to && to.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            if (creep.pos.isNearTo(to)) creep.transfer(to, RESOURCE_ENERGY);
            else util.travel(creep, to);
            return;
        }
    }
    if (!(m.mv && !m.mv.got) && boostOnDuty(creep, m, st)) return;
    if (!startMove(creep, st, m, true)) idle(creep, st);
}

// Power bank teams: power.js decides and carries out; it borrows two helpers from here.
const BANK_HELP = { recycle, homeState, takeBoost, giveBoostBack };
const ROLES = {
    emigrant: (creep, m) => require('colony').emigrant(creep, m),
    mule: (creep, m) => require('colony').mule(creep, m),
    fuel: (creep, m) => require('colony').fuel(creep, m),
    miner, hauler, upgrader, worker, courier, defender, claimer, scout, soldier, unclaimer,
    remoteMiner, remoteHauler, reserver, guard, escort, mineralMiner, chemist, porter,
    bankAttacker: (creep, m) => power.roles.bankAttacker(creep, m, BANK_HELP),
    bankHealer: (creep, m) => power.roles.bankHealer(creep, m, BANK_HELP),
    bankHauler: (creep, m) => power.roles.bankHauler(creep, m, BANK_HELP),
    keeperKiller: (creep, m) => keeper.roles.keeperKiller(creep, m, BANK_HELP),
    keeperMiner: (creep, m) => keeper.roles.keeperMiner(creep, m, BANK_HELP),
    keeperHauler: (creep, m) => keeper.roles.keeperHauler(creep, m, BANK_HELP),
    praiser: (creep, m) => praise.roles.praiser(creep, m, BANK_HELP),
    praiseCarrier: (creep, m) => praise.roles.praiseCarrier(creep, m, BANK_HELP),
    praiseClaimer: (creep, m) => praise.roles.praiseClaimer(creep, m, BANK_HELP),
    cycleClaimer: (creep, m) => require('cycle').cycleClaimer(creep, m),
    praiseMover: (creep, m) => praise.roles.praiseMover(creep, m, BANK_HELP),
};

/**
 * No "under attack" mail for the roles of config.quietRoles (scouts). The switch belongs to the
 * creep and stays for its life, so it is set once, on its first tick out of the spawn (the game
 * refuses it before), and remembered in `quiet`.
 */
function hush(creep, m) {
    if (m.quiet || (config.quietRoles || []).indexOf(m.role) === -1) return;
    if (creep.notifyWhenAttacked(false) === OK) m.quiet = 1;
}

function run(creep) {
    if (creep.spawning) return;
    const m = creep.memory;
    const fn = ROLES[m.role];
    if (!fn) {
        recycle(creep);
        return;
    }
    hush(creep, m);
    fn(creep, m);
}

module.exports = { run, prepare, ROLES };
