/**
 * Colonies on another shard (shardX ticks nearly twice as fast, and a point made there counts like one made here).
 *
 *   Memory.empire.colony = { shard: 'shardX', rooms: { W1N1: 'W0N0' }, free: ['W5N5'] }
 *
 * set on the shard that sends them. rooms: a room to hold there -> the room of the portal on the way to it; the
 * list is worked from its first entry on, config.colony.parallel at a time. free: rooms given up here, in this
 * order, one for every claim there that no free GCL slot is left for.
 * A room too far from any portal names another colony instead of a portal room, { W9N9: 'W1N1' }: that one claims it
 * and sends its first workers once it has reached config.colony.hopLevel (a claimer lives 600 ticks, some 12 rooms).
 *
 * A creep that steps through a portal keeps its body, its load and its name, and loses its memory: the name says
 * what it is and where it belongs (claimer_W1N1_..., worker_W1N1_...; adopt.js reads it). Memory is one a shard;
 * what the two have to know of each other goes through InterShardMemory: the list there, the state of the colonies back.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');

const CFG = config.colony;

function here() {
    return Game.shard && Game.shard.name;
}

/** What the other shard last wrote for us, or null. */
function remote(shard) {
    if (typeof InterShardMemory === 'undefined' || !shard) return null;
    const h = util.heap.ism || (util.heap.ism = {});
    const hit = h[shard];
    if (hit && Game.time - hit.t < 10) return hit.v;
    let v = null;
    try {
        v = JSON.parse(InterShardMemory.getRemote(shard) || 'null');
    } catch (e) { v = null; }
    h[shard] = { t: Game.time, v };
    return v;
}

/** The order given on this shard, or null. */
function order() {
    const e = Memory.empire;
    return CFG.enabled && e && e.colony && e.colony.shard && e.colony.rooms ? e.colony : null;
}

/** On the shard of the colonies: the list of the shard that sends them, or null. */
function sender() {
    if (order()) return null;
    return util.cache('colonySender', () => {
        const h = util.heap;
        if (h.sender && Game.time - h.sender.t < 50) return h.sender.v;
        let v = null;
        for (let i = 0; i < CFG.shards.length && !v; i++) {
            if (CFG.shards[i] === here()) continue;
            const r = remote(CFG.shards[i]);
            if (r && r.colony && r.colony.shard === here()) v = { shard: CFG.shards[i], rooms: r.colony.rooms, go: r.colony.go || [], stones: r.colony.stones };
        }
        h.sender = { t: Game.time, v };
        return v;
    });
}

/** Were the rooms of this shard founded from another one? (Kept in Memory.away: the other shard's list may be gone one day.) */
function away() {
    if (order()) return false;
    if (Memory.away === undefined && sender()) Memory.away = true;
    return !!Memory.away;
}

/** Rooms this shard may hold: the GCL counts the rooms of all shards. */
function slots() {
    const o = order();
    if (o) {
        const r = remote(o.shard);
        const held = (r && r.state) || {};
        let n = Object.keys(held).length;
        let wait = false;
        for (const name in o.rooms) {
            if (held[name] || spent(o, name, held) || (o.sent && o.sent[name] && o.sent[name].dropped)) continue;
            if (o.sent && o.sent[name] && o.sent[name].claim) n++;
            else wait = true;
        }
        // While a room of the list still waits for its slot none is taken here.
        return wait ? Math.min(util.ownedRooms().length, Game.gcl.level - n) : Game.gcl.level - n;
    }
    // (There the claims are those of the claimers that come through the portal, nothing is taken by itself.)
    if (sender()) return util.ownedRooms().length + sender().go.filter(n => !util.isOwned(n)).length;
    return Game.gcl.level;
}

/** Does a colony (and no portal) lead to that room of the list? */
function hop(o, name) {
    return !!o.rooms[o.rooms[name]];
}

/** On the shard of the colonies: the colony that claims and settles that room, or null. */
function via(name) {
    const s = sender();
    return s && s.rooms[name] && s.rooms[s.rooms[name]] && util.isOwned(s.rooms[name]) ? s.rooms[name] : null;
}

/**
 * On the shard of the colonies: a claimer for every room whose slot is free (the other shard says which), each from the
 * colony the list names for it, all at the same time. Three that did not get it: the room is left alone for a while.
 */
function hopClaims(wants) {
    const s = sender();
    if (!s) return;
    const all = Memory.empire.hops || (Memory.empire.hops = {});
    for (let i = 0; i < s.go.length; i++) {
        const name = s.go[i];
        const from = via(name);
        if (!from || util.isOwned(name)) {
            delete all[name];
            continue;
        }
        const q = all[name] || (all[name] = { n: 0 });
        if (q.skip > Game.time) continue;
        if (q.last && !Game.creeps[q.last]) {
            q.n++;
            delete q.last;
            if (q.n >= 3) {
                util.warn('Colony ' + name + ': ' + q.n + ' claimers from ' + from + ' did not get it, left alone for a while');
                q.n = 0;
                q.skip = Game.time + 30000;
                continue;
            }
        }
        const out = Object.keys(Game.creeps).find(n => Game.creeps[n].memory.role === 'claimer' && Game.creeps[n].memory.targetRoom === name);
        if (out) q.last = out;
        // (Not before it can pay for one: a claimer it cannot afford would hold up the workers that build its extensions.)
        else if (Game.rooms[from] && Game.rooms[from].energyCapacityAvailable >= 800) wants.push({ role: 'claimer', spawnIn: from, home: from, count: 1, priority: 640, lead: 0, memory: { targetRoom: name }, match: { targetRoom: name } });
    }
}

/** Rooms of the list that could not be claimed lately. */
function failed() {
    const all = Memory.empire.hops || {};
    return Object.keys(all).filter(n => all[n].skip > Game.time);
}

/** A stepping stone whose colonies all stand on their own (held: what the shard of the colonies says of them). */
function spent(o, name, held) {
    if (!o.stones || o.stones.indexOf(name) === -1) return false;
    const next = Object.keys(o.rooms).filter(n => o.rooms[n] === name);
    // (One of them that was a stone itself may be gone again.)
    return next.length > 0 && next.every(n => (held[n] && held[n].spawns) || spent(o, n, held));
}

/** What a creep without memory is, by its name; true when it came through a portal for a colony of ours. */
function arrive(creep, m) {
    if (m.role || !sender()) return false;
    const q = /^([a-zA-Z]+)_([WE]\d+[NS]\d+)_/.exec(creep.name);
    if (!q) return false;
    m.role = q[1];
    m.home = q[2];
    m.colony = true;
    m.v = config.version;
    if (m.role === 'claimer') m.targetRoom = q[2];
    util.log('Colony ' + q[2] + ': ' + m.role + ' came through, ' + creep.ticksToLive + ' ticks left');
    return true;
}

/* ---------------- the shard that sends them ---------------- */

/** The room next to that portal by the way a creep walks, with a spawn that can pay for whole bodies: { room, ticks }. */
function nearest(states, portal) {
    const o = order();
    const at = o.at && o.at[portal];
    const h = util.heap.colonyWay || (util.heap.colonyWay = {});
    if (h[portal] && Game.time - h[portal].t < 3000 && util.isOwned(h[portal].room) && (h[portal].exact || !at)) return h[portal];
    const goal = at ? new RoomPosition(at[0], at[1], portal) : util.roomCenter(portal);
    let best = null;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (st.cap < CFG.minCap || !st.activeSpawns.length || st.bootstrap || (o.free && o.free.indexOf(st.name) !== -1)) continue;
        if (util.roomDistance(st.name, portal) > 8) continue;
        const r = PathFinder.search(st.activeSpawns[0].pos, { pos: goal, range: at ? 1 : 15 }, { plainCost: 1, swampCost: 1, maxRooms: 24, maxOps: 100000 });
        if (r.incomplete) continue;
        if (!best || r.path.length < best.ticks) best = { t: Game.time, room: st.name, ticks: r.path.length, exact: !!at };
    }
    if (best) h[portal] = best;
    return best;
}

/** Those that are still on this side. */
function out(name, as) {
    let n = 0;
    for (const c in Game.creeps) {
        const m = Game.creeps[c].memory;
        if (m.role === 'emigrant' && m.to === name && m.as === as) n++;
    }
    return n;
}

/** Boost for a colony that has a lab: carriers from the room next to the portal while it holds less than boostStock. */
function mules(wants, states, name, s, q, portal, more, stock) {
    if (!CFG.boosts.length || !s.labs) return;
    // (A unit of it is worth the same on both shards: only what is left over here goes there.)
    const t = util.heap.stockTotals || {};
    if (CFG.boostSpare && CFG.boosts.reduce((n, r) => n + (t[r] || 0), 0) < CFG.boostSpare) return;
    q.m = (q.m || []).filter(t => Game.time - t < (stock ? CFG.earlyWait : CFG.muleWait));
    const near = nearest(states, portal);
    if (!near) return;
    const h = util.heap.colonySends || (util.heap.colonySends = {});
    h[near.room] = Game.time;
    const lack = (stock || CFG.boostStock * (1 + (more || 0) * 0.5)) - (s.boost || 0) - 1250 * q.m.length;
    if (lack < 1250) return;
    const st = states.find(x => x.name === near.room);
    const have = st ? held(st) : 0;
    const count = Math.min(2, Math.floor(lack / 1250), out(name, 'mule') + Math.floor(have / 1250));
    if (count <= 0) return;
    wants.push({ role: 'emigrant', spawnIn: near.room, home: near.room, count, priority: 380, lead: 0, bodyKey: 'mule', tag: 'mule_' + name,
        memory: { as: 'mule', to: name, portal }, match: { to: name, as: 'mule' } });
}

/** The rooms that can send carriers through a portal: the nearest few with energy in stock, those on the list to be given up too. */
function nearby(states, portal) {
    const o = order();
    const at = o.at && o.at[portal];
    const h = util.heap.colonyNear || (util.heap.colonyNear = {});
    if (!h[portal] || Game.time - h[portal].t >= 3000) {
        const goal = at ? new RoomPosition(at[0], at[1], portal) : util.roomCenter(portal);
        const all = [];
        for (let i = 0; i < states.length; i++) {
            const st = states[i];
            if (st.cap < CFG.minCap || !st.activeSpawns.length || util.roomDistance(st.name, portal) > 9) continue;
            const r = PathFinder.search(st.activeSpawns[0].pos, { pos: goal, range: at ? 1 : 15 }, { plainCost: 1, swampCost: 1, maxRooms: 24, maxOps: 100000 });
            if (!r.incomplete) all.push({ room: st.name, ticks: r.path.length });
        }
        all.sort((a, b) => a.ticks - b.ticks);
        h[portal] = { t: Game.time, all };
    }
    const all = h[portal].all;
    const stock = n => {
        const st = util.isOwned(n) && states.find(s => s.name === n);
        return st ? [st.storage, st.terminal].reduce((e, x) => e + (x && x.my ? x.store[RESOURCE_ENERGY] || 0 : 0), 0) : 0;
    };
    return all.filter(x => x.ticks <= all[0].ticks + 150 && stock(x.room) >= 15000).slice(0, CFG.fuelRooms).map(x => x.room);
}

/** Carriers with energy for a room that has yet to grow up (o.fuel: how many in all), from the room next to its portal; pioneers with them where no portal is named for it. */
function fuels(wants, states, o, held, go) {
    for (const name in o.fuel || {}) {
        const s = held[name];
        const q = o.sent[name] || (o.sent[name] = {});
        const under = q.claim && Game.time - q.claim < CFG.claimWait;
        if (!s && go.indexOf(name) === -1 && !under) continue;
        if (s && s.level >= CFG.helpTo && s.cap >= 800) continue;
        const portal = o.rooms[first(o, name)];
        const near = nearest(states, portal);
        if (!near) continue;
        const from = { role: 'emigrant', spawnIn: near.room, home: near.room, lead: 0 };
        const left = o.fuel[name] - (q.f || 0);
        const list = left > 0 ? nearby(states, portal) : [];
        for (let i = 0; i < list.length && i < left; i++) {
            wants.push(Object.assign({}, from, { spawnIn: list[i], home: list[i], count: Math.min(CFG.fuelOut, Math.ceil(left / list.length)), priority: 504, bodyKey: 'mule', tag: 'fuel_' + name,
                memory: { as: 'fuel', to: name, portal }, match: { to: name, as: 'fuel' } }));
        }
        if (o.rooms[name] === portal) continue;
        q.p = (q.p || []).filter(t => Game.time - t < CFG.pioneerLife);
        const count = CFG.pioneers - q.p.length;
        if (count > 0) {
            wants.push(Object.assign({}, from, { count, priority: 505, bodyKey: 'pioneer', tag: 'worker_' + name,
                memory: { as: 'worker', to: name, portal }, match: { to: name, as: 'worker' } }));
        }
    }
}

/** A carrier that came through with energy: the load goes where it is needed, then the spawn takes the creep apart. */
function fuel(creep, m) {
    const st = util.isOwned(m.home) ? roomState.get(Game.rooms[m.home]) : null;
    if (!st || creep.room.name !== m.home) {
        util.travel(creep, util.roomCenter(m.home), { range: 10, reusePath: 50 });
        return;
    }
    const spawn = st.spawns[0];
    const load = creep.store[RESOURCE_ENERGY] || 0;
    if (load > 0) {
        const room = s => s.store.getFreeCapacity(RESOURCE_ENERGY);
        const near = l => l.filter(s => s && room(s) > 0).sort((a, b) => creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b))[0];
        const to = near(st.spawns.concat(st.extensions || [])) || (st.storage && st.storage.my && room(st.storage) > 0 ? st.storage : null) ||
            near([st.ctrlContainer].concat(st.sources.map(s => s.container)).filter(c => c && room(c) >= 300));
        if (to) {
            if (creep.transfer(to, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) util.travel(creep, to);
            return;
        }
        // Nowhere to put it yet: on the ground beside what is being built, or by the controller.
        const site = Object.keys(Game.constructionSites).map(id => Game.constructionSites[id]).find(s => s.pos.roomName === m.home && s.structureType === STRUCTURE_SPAWN);
        const at = site || spawn || creep.room.controller;
        if (creep.pos.getRangeTo(at) > 2) util.travel(creep, at, { range: 2 });
        else creep.drop(RESOURCE_ENERGY);
        return;
    }
    if (!spawn) {
        // (Worth waiting: the body gives back what it has still to live.)
        util.travel(creep, creep.room.controller, { range: 4 });
        return;
    }
    if (creep.pos.isNearTo(spawn)) spawn.recycleCreep(creep);
    else util.travel(creep, spawn, { range: 1 });
}

/** The colony next to the portal on the way to that room. */
function first(o, name) {
    for (let i = 0; i < 9 && o.rooms[o.rooms[name]]; i++) name = o.rooms[name];
    return name;
}

/** Is this colony further from its portal than a carrier from home gets in its life? */
function tooFar(o, name) {
    return util.roomDistance(o.rooms[first(o, name)], name) > CFG.muleRooms;
}

/** How many colonies beyond the reach of our carriers get their boost from that one (the nearest within reach that has a lab). */
function passes(o, held, name) {
    const near = Object.keys(o.rooms).filter(n => held[n] && held[n].labs && !tooFar(o, n));
    let k = 0;
    for (const n in o.rooms) {
        if (!held[n] || !held[n].labs || held[n].term || !tooFar(o, n)) continue;
        const from = near.slice().sort((a, b) => util.roomDistance(a, n) - util.roomDistance(b, n) || (a < b ? -1 : 1))[0];
        if (from === name) k++;
    }
    return k;
}

/** On the shard of the colonies: boost for one with an early lab that carriers from home do not reach, from the nearest colony that holds some. */
function passOn(wants, states) {
    const s = sender();
    if (!s || !config.industry.earlyLab || !CFG.boosts.length) return;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (!s.rooms[st.name] || st.rcl < 6 || !st.labs.length || st.terminal || !tooFar(s, st.name)) continue;
        let have = held(st) + st.labs.reduce((n, l) => n + CFG.boosts.reduce((k, r) => k + (l.store[r] || 0), 0), 0);
        for (const c in Game.creeps) {
            const m = Game.creeps[c].memory;
            if (m.role === 'mule' && m.home === st.name) have += CFG.boosts.reduce((k, r) => k + (Game.creeps[c].store[r] || 0), 0);
        }
        if (have >= CFG.earlyStock / 2) continue;
        const from = states.filter(d => d !== st && s.rooms[d.name] && d.labs.length && !tooFar(s, d.name) && d.activeSpawns.length && held(d) >= 1500 && util.roomDistance(d.name, st.name) <= CFG.muleRooms + 5)
            .sort((a, b) => util.roomDistance(a.name, st.name) - util.roomDistance(b.name, st.name))[0];
        if (from) wants.push({ role: 'mule', spawnIn: from.name, home: from.name, count: 1, priority: 380, lead: 0, bodyKey: 'mule', memory: { pass: st.name }, match: { pass: st.name } });
    }
}

/** Of the boost in a room, what its storage and terminal hold. */
function held(st) {
    return CFG.boosts.reduce((n, r) => n + (st.storage ? st.storage.store[r] || 0 : 0) + (st.terminal ? st.terminal.store[r] || 0 : 0), 0);
}

/** Does this room send boost to colonies (industry: it asks for more of it and gives none away)? */
function sends(st, r) {
    const h = util.heap.colonySends;
    return CFG.boosts.length > 0 && (!r || CFG.boosts.indexOf(r) !== -1) && !!h && !!h[st.name] && Game.time - h[st.name] < 100;
}

/** A carrier that came through: its load goes into the terminal (or the storage), then it is one of the room's haulers. */
function mule(creep, m) {
    const st = util.isOwned(m.home) ? roomState.get(Game.rooms[m.home]) : null;
    if (!st) {
        util.travel(creep, util.roomCenter(m.home), { range: 10, reusePath: 50 });
        return;
    }
    if (m.pass) {
        // For a colony further on: it loads here and goes there.
        const what = CFG.boosts.find(k => [st.storage, st.terminal].some(x => x && (x.store[k] || 0) >= 200));
        const from = what && [st.storage, st.terminal].find(x => x && (x.store[what] || 0) >= 200);
        if (creep.store.getUsedCapacity() >= 600 || (!from && creep.store.getUsedCapacity() > 0)) {
            m.home = m.pass;
            delete m.pass;
        } else if (!from) {
            delete m.pass;
            m.role = 'hauler';
        } else if (creep.withdraw(from, what) === ERR_NOT_IN_RANGE) util.travel(creep, from);
        return;
    }
    const r = Object.keys(creep.store).find(k => k !== RESOURCE_ENERGY && creep.store[k] > 0);
    const to = [st.terminal, st.storage].find(x => x && x.my && x.store.getFreeCapacity() >= 1250);
    if (!r || !to) {
        m.role = 'hauler';
        return;
    }
    if (creep.transfer(to, r) === ERR_NOT_IN_RANGE) util.travel(creep, to);
}

function plan(wants, states) {
    const o = order();
    if (!o) {
        hopClaims(wants);
        passOn(wants, states);
        return;
    }
    o.sent = o.sent || {};
    const r = remote(o.shard);
    const held = (r && r.state) || {};
    let busy = 0;
    let pending = 0;
    const go = [];
    // Slots for claims: what the GCL leaves free, and a room of `free` for each beyond that.
    let left = Game.gcl.level - util.ownedRooms().length - Object.keys(held).length + ((o.free && o.free.length) || 0);
    for (const name in o.rooms) {
        const s = held[name];
        const q = o.sent[name] || (o.sent[name] = {});
        if (q.dropped || spent(o, name, held) || (r && r.failed && r.failed.indexOf(name) !== -1)) continue;
        // One lab and no terminal yet: carriers from here bring its boost all the way.
        if (CFG.earlyStock && s && s.spawns && s.labs && !s.term) {
            // (Too far for a carrier's life: another colony passes it on, and is sent that much more.)
            if (!tooFar(o, name)) mules(wants, states, name, s, q, o.rooms[first(o, name)], 0, CFG.earlyStock * (1 + 0.6 * passes(o, held, name)));
            continue;
        }
        if (hop(o, name)) {
            // Another colony claims it and sends the first workers.
            const from = held[o.rooms[name]];
            if (s || !from || !from.spawns || from.level < CFG.hopLevel || from.cap < 800 || go.length >= CFG.hopParallel || left-- <= 0) continue;
            go.push(name);
            pending++;
            continue;
        }
        if (s && s.spawns && s.level >= CFG.helpTo) {
            // (What the colonies beyond it need comes to it too: it passes that on by terminal.)
            const more = Object.keys(o.rooms).filter(n => first(o, n) === name && n !== name && held[n] && held[n].labs).length;
            mules(wants, states, name, s, q, o.rooms[name], more);
            continue;
        }
        if (busy >= CFG.parallel) continue;
        if (!s && left-- <= 0) continue;
        busy++;
        const portal = o.rooms[name];
        const near = nearest(states, portal);
        if (!near) continue;
        const from = { spawnIn: near.room, home: near.room };
        if (!s) {
            // Not ours yet. The next claimer when the last one had the time to get there.
            const away = q.claim && Game.time - q.claim < CFG.claimWait;
            if (away || out(name, 'claimer')) pending++;
            if (away) continue;
            if ((q.tries || 0) >= CFG.claimTries && !out(name, 'claimer')) {
                q.dropped = true;
                delete q.claim;
                util.warn('Colony ' + name + ' on ' + o.shard + ' given up: ' + q.tries + ' claimers did not get it');
                continue;
            }
            wants.push(Object.assign(from, { role: 'emigrant', count: 1, priority: 640, lead: 0, bodyKey: 'emigrantClaimer', tag: 'claimer_' + name,
                memory: { as: 'claimer', to: name, portal }, match: { to: name, as: 'claimer' } }));
            continue;
        }
        // Ours: pioneers until it has a spawn and has reached helpTo.
        q.p = (q.p || []).filter(t => Game.time - t < CFG.pioneerLife);
        const count = CFG.pioneers - q.p.length;
        if (count > 0) {
            wants.push(Object.assign(from, { role: 'emigrant', count, priority: 505, lead: 0, bodyKey: 'pioneer', tag: 'worker_' + name,
                memory: { as: 'worker', to: name, portal }, match: { to: name, as: 'worker' } }));
        }
    }
    o.go = go;
    fuels(wants, states, o, held, go);
    // A slot for every claimer on its way: the next room of the list goes.
    const mine = util.ownedRooms().length;
    if (pending && mine + Object.keys(held).length + pending > Game.gcl.level && o.free && o.free.length && !Memory.empire.release) {
        const claimers = Object.keys(Game.creeps).map(n => Game.creeps[n]).filter(c => c.memory.role === 'emigrant' && c.memory.as === 'claimer' && !c.spawning);
        const under = Object.keys(o.rooms).some(n => !held[n] && o.sent[n] && o.sent[n].claim && Game.time - o.sent[n].claim < CFG.claimWait);
        if (claimers.length || under || go.length) {
            const name = o.free.shift();
            if (util.isOwned(name)) {
                Memory.empire.release = name;
                util.log('Colony: ' + name + ' is given up for a slot on ' + o.shard);
            }
        }
    }
}

/** Is a request of the last planning (up to 20 ticks old) still open: one that went through the portal since is no longer counted here. */
function due(w) {
    const o = order();
    const q = o && o.sent && o.sent[w.memory.to];
    if (!q) return !!o;
    if (w.memory.as === 'claimer') return !(q.claim && Game.time - q.claim < CFG.claimWait);
    if (w.memory.as === 'mule') return true;
    if (w.memory.as === 'fuel') return (q.f || 0) < ((o.fuel || {})[w.memory.to] || 0);
    return out(w.memory.to, 'worker') + (q.p || []).filter(t => Game.time - t < CFG.pioneerLife).length < CFG.pioneers;
}

/** On its way to the portal (memory: as, to, portal). A pioneer takes a load of energy along. */
function emigrant(creep, m) {
    const o = order();
    if (!o) {
        creep.suicide();
        return;
    }
    if (m.as === 'mule' && !m.loaded) {
        const st = util.isOwned(m.home) ? roomState.get(Game.rooms[m.home]) : null;
        const what = st && CFG.boosts.find(r => [st.terminal, st.storage].some(s => s && (s.store[r] || 0) >= 200));
        const from = what && [st.terminal, st.storage].find(s => s && (s.store[what] || 0) >= 200);
        if (creep.store.getFreeCapacity() === 0) m.loaded = true;
        else if (!from) {
            // Nothing there yet: it waits, and goes with what it has when that is most of a load.
            if (creep.store.getUsedCapacity() >= 1000) m.loaded = true;
            else if (creep.ticksToLive < 700) creep.suicide();
            else if (st) util.travel(creep, st.terminal || st.idle, { range: 3 });
            if (!m.loaded) return;
        } else if (creep.withdraw(from, what) === ERR_NOT_IN_RANGE) {
            util.travel(creep, from);
            return;
        } else return;
    }
    if ((m.as === 'worker' || m.as === 'fuel') && !m.loaded) {
        const st = util.isOwned(m.home) ? roomState.get(Game.rooms[m.home]) : null;
        const from = st && [st.storage, st.terminal].filter(s => s && (s.store[RESOURCE_ENERGY] || 0) >= 3000)
            .sort((a, b) => creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b))[0];
        if (!from || creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) m.loaded = true;
        else if (creep.withdraw(from, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) {
            util.travel(creep, from);
            return;
        } else {
            m.loaded = true;
            return;
        }
    }
    const at = o.at && o.at[m.portal];
    if (creep.room.name !== m.portal) {
        util.travel(creep, at ? new RoomPosition(at[0], at[1], m.portal) : util.roomCenter(m.portal), { range: at ? 1 : 15, reusePath: 50 });
        return;
    }
    const p = creep.room.find(FIND_STRUCTURES).find(s => s.structureType === STRUCTURE_PORTAL && s.destination && s.destination.shard === o.shard);
    if (!p) {
        util.travel(creep, util.roomCenter(m.portal), { range: 5 });
        return;
    }
    if (!at) (o.at || (o.at = {}))[m.portal] = [p.pos.x, p.pos.y];
    if (!creep.pos.isNearTo(p)) {
        util.travel(creep, p);
        return;
    }
    if (creep.move(creep.pos.getDirectionTo(p)) !== OK || m.gone) return;
    m.gone = true;
    const q = (o.sent || (o.sent = {}))[m.to] || (o.sent[m.to] = {});
    if (m.as === 'claimer') {
        q.claim = Game.time;
        q.tries = (q.tries || 0) + 1;
    } else if (m.as === 'mule') (q.m || (q.m = [])).push(Game.time);
    else if (m.as === 'fuel') q.f = (q.f || 0) + 1;
    else (q.p || (q.p = [])).push(Game.time);
    util.log('Colony ' + m.to + ': ' + m.as + ' goes through the portal in ' + m.portal + ', ' + creep.ticksToLive + ' ticks left');
}

/** Every few ticks: what the other shard has to know. */
function run() {
    if (typeof InterShardMemory === 'undefined' || !CFG.enabled || Game.time % 10 || require('cycle').gap() || require('praise').gap()) return;
    const o = order();
    const out1 = { t: Game.time };
    if (o) out1.colony = { shard: o.shard, rooms: o.rooms, go: o.go || [], stones: o.stones };
    else if (sender()) {
        out1.state = {};
        const own = util.ownedRooms();
        for (let i = 0; i < own.length; i++) {
            const st = roomState.get(own[i]);
            out1.state[own[i].name] = { level: require('cycle').state(own[i].name) || require('praise').climbing(own[i].name) ? 8 : st.rcl, spawns: st.spawns.length, cap: st.cap, labs: st.rcl >= 6 ? st.labs.length : 0, term: st.rcl >= 6 && st.terminal ? 1 : 0, boost: held(st) + st.labs.reduce((n, l) => n + CFG.boosts.reduce((k, r) => k + (l.store[r] || 0), 0), 0) };
        }
    } else return;
    if (out1.state) {
        out1.failed = failed();
        // (A released room is not claimed back; release takes one at a time.)
        const s = sender();
        const stone = (s.stones || []).find(n => util.isOwned(n) && spent(s, n, out1.state));
        if (stone && !Memory.empire.release) {
            Memory.empire.release = stone;
            util.log('Colony ' + stone + ': a stepping stone no longer needed, given up');
        }
    }
    InterShardMemory.setLocal(JSON.stringify(out1));
}

/** On the shard that sends them: do more than half of the colonies with a lab hold less than a third of the boost they should? */
function lacking() {
    const o = order();
    const s = o && (remote(o.shard) || {}).state;
    if (!s) return false;
    let all = 0;
    let low = 0;
    for (const name in s) {
        if (!s[name].labs) continue;
        all++;
        if (s[name].boost < CFG.boostStock / 3) low++;
    }
    return low * 2 > all;
}

/** Do the colonies sell energy now (config.colony.sellBelow)? */
function sells() {
    return CFG.sellBelow > 0 && !!sender() && Game.market.credits < CFG.sellBelow;
}

/** Does this colony live on selling its energy (config.colony.exportFrom)? */
function exporting(st) {
    return CFG.exportFrom > 0 && st.rcl >= CFG.exportFrom && !!st.terminal && !!sender();
}

module.exports = { away, exporting, lacking, via, sells, order, sender, remote, slots, arrive, plan, due, run, emigrant, mule, fuel, sends };
