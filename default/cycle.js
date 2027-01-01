/**
 * Rooms that cycle by themselves (config.cycle): a controller at RCL 8 takes 15 energy a tick and no more, one below 8
 * all it is given. A room that makes more than that saves it up at 8, is given up with the stock, claimed again on the
 * next tick and works its way up once more, over and over: with its own spawns, its own mines and its own upgraders
 * (praise.js pushes one room with a crew from its neighbours and the energy of all; this needs neither). The buildings
 * stay ours; what the level does not allow stands still until it does.
 *
 * Memory.rooms[ROOM].cycle = { s: 'crew' | 'gap' | 'up', t, n }:
 *  crew: RCL 8 with config.cycle.from in stock: big upgraders and a claimer come out of its spawns.
 *  gap:  the one tick between unclaim and claim.
 *  up:   RCL 1 to 7.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');
const industry = require('industry');

const CFG = config.cycle;

function mem(name) {
    const m = Memory.rooms && Memory.rooms[name];
    return CFG.enabled && m && m.cycle ? m.cycle : null;
}

function state(name) {
    const c = mem(name);
    return c ? c.s : null;
}

/** The rooms nobody owns for this one tick: their creeps stand still, nobody else takes the slot. */
function gap(name) {
    if (!CFG.enabled) return false;
    const list = util.cache('cycleGap', () => {
        const out = [];
        for (const n in Memory.rooms) if (Memory.rooms[n].cycle && Memory.rooms[n].cycle.s === 'gap') out.push(n);
        return out;
    });
    return name ? list.indexOf(name) !== -1 : list.length > 0;
}

function stockOf(st) {
    return (st.storage ? st.storage.store[RESOURCE_ENERGY] || 0 : 0) + (st.terminal ? st.terminal.store[RESOURCE_ENERGY] || 0 : 0);
}

/**
 * A room that is being pushed: its crew gathers, or it still has stock to burn on the way up. Haulers of full size keep the
 * controller's container full and the upgraders stay at it, as in the focus room (logistics.pushed).
 */
function pushing(name) {
    const s = state(name);
    if (!s || s === 'gap') return false;
    return s === 'crew' || stockOf(roomState.get(Game.rooms[name])) > CFG.workFrom * 2;
}

/** WORK parts of the upgraders that stand in the room. */
function workThere(st) {
    let n = 0;
    const list = st.creeps.upgrader || [];
    for (let i = 0; i < list.length; i++) if (!list[i].spawning && list[i].room.name === st.name && list[i].ticksToLive > 300) n += list[i].getActiveBodyparts(WORK);
    return n;
}

function claimer(name) {
    for (const n in Game.creeps) {
        const c = Game.creeps[n];
        if (c.memory.role === 'cycleClaimer' && c.memory.home === name) return c;
    }
    return null;
}

/** Asked every time the empire plans its spawning: rooms that are ready begin, the claimer of those that have begun. */
function plan(wants, states) {
    if (!CFG.enabled) return;
    let busy = 0;
    for (let i = 0; i < states.length; i++) if (state(states[i].name) === 'crew' || state(states[i].name) === 'gap') busy++;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        const c = mem(st.name);
        if (st.rcl >= 8 && !c && busy < CFG.parallel && ready(st)) {
            st.mem.cycle = { s: 'crew', t: Game.time };
            busy++;
            util.log('Cycle ' + st.name + ': ' + stockOf(st) + ' energy in stock, the crew is called');
        }
        if (state(st.name) !== 'crew') continue;
        // (The claimer lives 600 ticks: it is made once the crew is there.)
        if (workThere(st) >= CFG.crewWork * CFG.dropAt) {
            wants.push({ role: 'cycleClaimer', spawnIn: st.name, home: st.name, count: 1, priority: 640, memory: {}, match: {}, bodyKey: 'claimer', energyCap: 650 });
        }
    }
}

function ready(st) {
    if ((industry.isHub(st.name) && !CFG.hub) || st.danger || st.hostiles.length || st.bootstrap || !st.storage || st.activeSpawns.length < 2) return false;
    if (require('praise').isPraise(st.name)) return false;
    return stockOf(st) >= CFG.from;
}

function run() {
    if (!CFG.enabled) return;
    for (const name in Memory.rooms) {
        const c = Memory.rooms[name].cycle;
        if (!c) continue;
        const room = Game.rooms[name];
        const ctrl = room && room.controller;
        if (!ctrl) continue;
        if (!ctrl.my) {
            if (c.s !== 'gap') c.s = 'gap';
            continue;
        }
        if (c.s === 'gap') {
            c.s = 'up';
            c.t = Game.time;
            c.level = 1;
            util.log('Cycle ' + name + ': claimed again with ' + stockOf(roomState.get(room)) + ' energy in stock');
        }
        if (c.s === 'up') {
            if (ctrl.level !== c.level) {
                const st = roomState.get(room);
                util.log('Cycle ' + name + ': level ' + ctrl.level + ' after ' + (Game.time - c.t) + ' ticks, stock ' + stockOf(st) + ', ' + workThere(st) + ' WORK');
                c.level = ctrl.level;
            }
            if (ctrl.level >= 8) delete Memory.rooms[name].cycle;
            continue;
        }
        if (ctrl.level < 8) {
            delete Memory.rooms[name].cycle;
            continue;
        }
        // (Not on a tick that the once-every-so-often passes look at what we own.)
        if (Game.time % 1000 >= 997 || Game.time % 20 >= 18 || Game.time % 20 < 1) continue;
        const st = roomState.get(room);
        if (st.hostiles.length || workThere(st) < CFG.crewWork * CFG.dropAt) continue;
        const cl = claimer(name);
        if (!cl || cl.spawning || cl.pos.roomName !== name || !cl.pos.isNearTo(ctrl) || cl.ticksToLive < 5) continue;
        if (ctrl.unclaim() === OK) {
            c.s = 'gap';
            util.log('Cycle ' + name + ': given up at RCL 8 with ' + stockOf(st) + ' energy in stock, ' + workThere(st) + ' WORK at the controller');
        }
    }
}

function cycleClaimer(creep, m) {
    const room = Game.rooms[m.home];
    const ctrl = room && room.controller;
    const c = mem(m.home);
    if (!ctrl || !c || (ctrl.my && c.s === 'up')) {
        creep.suicide();
        return;
    }
    if (!creep.pos.isNearTo(ctrl)) {
        util.travel(creep, ctrl, { range: 1 });
        return;
    }
    if (ctrl.my) {
        util.park(creep);
        return;
    }
    const res = creep.claimController(ctrl);
    if (res !== OK) util.warn('Cycle ' + m.home + ': the claim failed (' + res + ')');
}

/**
 * Where the storage and the terminal of a new room go (config.cycle.stores): the two tiles by the controller with the most
 * places for upgraders beside them (praise.site), so that they take their energy from the stores themselves and nobody
 * carries it there. Kept in the room's plan: { s, t, stand, way }; null in a room whose storage stands elsewhere.
 */
function stores(room, st) {
    const plan = CFG.enabled && CFG.stores && Memory.rooms[room.name] && Memory.rooms[room.name].plan;
    if (!plan) return null;
    if (plan.stores !== undefined) return plan.stores;
    if (room.storage) return plan.stores = null;
    if (!st.spawns.length || !st.ctrl) return null;
    const praise = require('praise');
    const q = praise.site(room);
    if (!q || q.places < 4) return plan.stores = null;
    const lay = praise.survey(room, q.storage, q.terminal);
    const key = p => p[0] * 50 + p[1];
    plan.stores = { s: q.storage, t: q.terminal, stand: lay.stand.map(key), way: Object.keys(lay.way).map(Number).concat(lay.mid ? [key(lay.mid)] : []) };
    util.log(room.name + ': storage at ' + q.storage + ' and terminal at ' + q.terminal + ', by the controller (' + lay.stand.length + ' places)');
    return plan.stores;
}

function planned(name) {
    const plan = CFG.enabled && Memory.rooms[name] && Memory.rooms[name].plan;
    return (plan && plan.stores) || null;
}

/** Is this tile kept free for the stores, the upgraders beside them or the way there? The planner builds nothing else on it. */
function reserved(name, x, y, type) {
    const s = planned(name);
    if (!s) return false;
    if (x === s.s[0] && y === s.s[1]) return type !== STRUCTURE_STORAGE && type !== STRUCTURE_CONTAINER;
    if (x === s.t[0] && y === s.t[1]) return type !== STRUCTURE_TERMINAL && type !== STRUCTURE_CONTAINER;
    const k = x * 50 + y;
    return s.stand.indexOf(k) !== -1 || s.way.indexOf(k) !== -1;
}

/** The carriers' tiles: no upgrader stands there. */
function inWay(name, x, y) {
    const s = planned(name);
    return !!s && s.way.indexOf(x * 50 + y) !== -1;
}

module.exports = { state, pushing, gap, plan, run, cycleClaimer, stores, reserved, inWay };
