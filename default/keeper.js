/**
 * Keeper mining: the mineral of a source keeper room next to one of ours, while the empire
 * is short of it (config.keeper). A `keeperKiller` (ranged and heal) waits three tiles from
 * the lair and shoots each new keeper dead from there; the keeper's 100 a tick at that range
 * is less than the killer heals. Between keepers (a lair makes the next one 300 ticks after
 * the last is gone) a `keeperMiner` works the mineral and hands each harvest to a
 * `keeperHauler` beside it, which carries the loads to the home room. Both step out of the
 * room, into the home room, while a keeper is about or its lair is about to make one.
 *
 * Memory.empire.keeperMines = { ROOM: { from, t, mineral: [x, y], lair: [x, y], spot: [x, y],
 *   guard: [x, y], at, lost, k } }: the mines being worked. Memory.empire.keeperSkip = { ROOM:
 *   tick }: rooms left alone until then (mineral exhausted, killers lost).
 * Memory.empire.keeper = false stops it all (the creeps go home and are recycled).
 */
const config = require('config');
const util = require('util');
const industry = require('industry');

const CFG = config.keeper;
const KEEPER = 'Source Keeper';
const DIRS = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

function off() {
    return !CFG || !CFG.enabled || !!(Memory.empire && Memory.empire.keeper === false);
}

function mines() {
    const e = Memory.empire || (Memory.empire = {});
    return e.keeperMines || (e.keeperMines = {});
}

function skips() {
    const e = Memory.empire || (Memory.empire = {});
    return e.keeperSkip || (e.keeperSkip = {});
}

function at(xy, roomName) {
    return new RoomPosition(xy[0], xy[1], roomName);
}

function range(a, b) {
    return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
}

/* ------------------------------------------------------------------ */
/* Planning (empire pass)                                               */
/* ------------------------------------------------------------------ */

/**
 * Where the work is done, from the room's terrain and what the scouts saw: the tile beside
 * the mineral the miner stands on, the lair whose keeper guards it, and the killer's tile
 * (three from that lair, as near the miner's tile as that allows). Null when the mineral
 * cannot be worked: no free tile beside it, no lair near it, or a second lair close by.
 */
function layout(name, intel) {
    const m = [intel.min.x, intel.min.y];
    const lairs = intel.lairs || [];
    let lair = null;
    for (let i = 0; i < lairs.length; i++) if (!lair || range(lairs[i], m) < range(lair, m)) lair = lairs[i];
    if (!lair || range(lair, m) > CFG.lairReach) return null;
    for (let i = 0; i < lairs.length; i++) if (lairs[i] !== lair && range(lairs[i], m) <= CFG.otherLair) return null;
    const terrain = Game.map.getRoomTerrain(name);
    const open = (x, y) => x >= 1 && x <= 48 && y >= 1 && y <= 48 && terrain.get(x, y) !== TERRAIN_MASK_WALL;
    let spot = null;
    for (let i = 0; i < DIRS.length; i++) {
        const p = [m[0] + DIRS[i][0], m[1] + DIRS[i][1]];
        if (open(p[0], p[1]) && (!spot || range(p, lair) > range(spot, lair))) spot = p;
    }
    if (!spot) return null;
    let guard = null;
    let best = Infinity;
    for (let x = lair[0] - 4; x <= lair[0] + 4; x++) {
        for (let y = lair[1] - 4; y <= lair[1] + 4; y++) {
            const p = [x, y];
            if (!open(x, y) || range(p, m) <= 1 || range(p, spot) < 2) continue;
            // Three from the lair: in reach of a keeper the moment it appears, out of reach of its fists.
            const score = Math.abs(range(p, lair) - 3) * 100 + Math.max(0, range(p, spot) - 3) * 10 + (terrain.get(x, y) === TERRAIN_MASK_SWAMP ? 1 : 0);
            if (score < best) {
                best = score;
                guard = p;
            }
        }
    }
    if (!guard) return null;
    return { mineral: m, lair, spot, guard };
}

/** A home that can field a killer: level, a full set of extensions for it, energy to spare. */
function homeOk(st) {
    const ctrl = st.room.controller;
    return !!ctrl && ctrl.my && ctrl.level >= CFG.minRcl && st.cap >= CFG.killerEnergy && !!st.storage &&
        st.activeSpawns.length > 0;
}

function short(type) {
    const totals = util.heap.stockTotals;
    return !!totals && (totals[type] || 0) < CFG.startBelow;
}

/** Killers that die young are counted (mine.lost); two and the room is left alone for a while. */
function countLosses(name, mine) {
    mine.k = mine.k || {};
    for (const n in mine.k) {
        if (Game.creeps[n]) continue;
        if (mine.k[n] > CFG.oldAge) {
            mine.lost = (mine.lost || 0) + 1;
            util.warn('Keeper mine ' + name + ': ' + n + ' died with ' + mine.k[n] + ' ticks to live (' + mine.lost + ' lost)');
        }
        delete mine.k[n];
    }
    for (const n in Game.creeps) {
        const c = Game.creeps[n];
        if (c.memory.role === 'keeperKiller' && c.memory.mine === name && !c.spawning) mine.k[n] = c.ticksToLive;
    }
}

function stop(name, why, skipFor) {
    const all = mines();
    if (!all[name]) return;
    util.log('Keeper mine ' + name + ' (' + all[name].from + '): stopped, ' + why);
    delete all[name];
    if (skipFor) skips()[name] = Game.time + skipFor;
}

function start(states) {
    const all = mines();
    const skip = skips();
    const intel = (Memory.empire && Memory.empire.intel) || {};
    let n = Object.keys(all).length;
    const busy = {};
    for (const name in all) busy[all[name].from] = true;
    const scouts = [];
    for (let i = 0; i < states.length && n < CFG.max; i++) {
        const st = states[i];
        if (busy[st.name] || !homeOk(st) || (st.storage.store[RESOURCE_ENERGY] || 0) < CFG.minEnergy) continue;
        const exits = Game.map.describeExits(st.name) || {};
        for (const dir in exits) {
            const name = exits[dir];
            if (!util.isKeeperRoom(name) || all[name] || (skip[name] && Game.time < skip[name]) || util.isAvoided(name)) continue;
            const it = intel[name];
            if (!it || !it.min) {
                scouts.push({ home: st.name, name });
                continue;
            }
            if (it.core || !short(it.min.t) || (it.min.a === 0 && !(it.min.r && Game.time >= it.min.r))) continue;
            const where = layout(name, it);
            if (!where) {
                skip[name] = Game.time + CFG.skip;
                continue;
            }
            all[name] = Object.assign({ from: st.name, t: it.min.t, at: Game.time, lost: 0 }, where);
            util.log('Keeper mine ' + name + ': ' + st.name + ' takes its ' + it.min.t + ' (the empire holds ' +
                ((util.heap.stockTotals && util.heap.stockTotals[it.min.t]) || 0) + ')');
            busy[st.name] = true;
            n++;
            break;
        }
    }
    return scouts;
}

function plan(wants, states) {
    const all = mines();
    if (off()) return;
    const byName = {};
    for (let i = 0; i < states.length; i++) byName[states[i].name] = states[i];
    for (const name in all) {
        const mine = all[name];
        const st = byName[mine.from];
        if (!st || !homeOk(st)) {
            stop(name, mine.from + ' cannot field a killer any more', CFG.skip);
            continue;
        }
        const room = Game.rooms[name];
        const mineral = room ? room.lookForAt(LOOK_MINERALS, mine.mineral[0], mine.mineral[1])[0] : null;
        if (mineral && mineral.mineralAmount === 0) {
            stop(name, 'its ' + mine.t + ' is exhausted for ' + mineral.ticksToRegeneration + ' ticks', mineral.ticksToRegeneration || CFG.skip);
            continue;
        }
        const totals = util.heap.stockTotals;
        if (totals && (totals[mine.t] || 0) >= CFG.stopAbove) {
            stop(name, 'the empire holds ' + totals[mine.t] + ' ' + mine.t, 0);
            continue;
        }
        if (mine.core) {
            stop(name, 'an invader core stands there', CFG.skip);
            continue;
        }
        countLosses(name, mine);
        if ((mine.lost || 0) >= CFG.maxLost) {
            util.warn('Keeper mine ' + name + ': ' + mine.lost + ' killers lost; left alone for ' + CFG.skip + ' ticks');
            stop(name, 'killers lost', CFG.skip);
            continue;
        }
    }
    const scouts = start(states);
    for (let i = 0; i < scouts.length; i++) {
        const s = scouts[i];
        if (wants.some(w => w.role === 'scout' && w.memory && w.memory.targetRoom === s.name)) continue;
        wants.push({ role: 'scout', spawnIn: s.home, home: s.home, count: 1, priority: 110, memory: { targetRoom: s.name }, match: { targetRoom: s.name } });
    }
    for (const name in all) {
        const mine = all[name];
        const want = (role, count, priority, lead) => wants.push({
            role, spawnIn: mine.from, home: mine.from, count, priority, lead, bodyKey: role, memory: { mine: name }, match: { mine: name },
        });
        // In this order: a miner without its killer only waits, a hauler without its miner too.
        want('keeperKiller', 1, CFG.priority + 2, CREEP_SPAWN_TIME * MAX_CREEP_SIZE + CFG.walk);
        want('keeperMiner', 1, CFG.priority + 1, CREEP_SPAWN_TIME * MAX_CREEP_SIZE + CFG.walk);
        want('keeperHauler', CFG.haulers, CFG.priority, 0);
    }
}

function status() {
    if (off()) return '';
    const names = Object.keys(mines());
    return names.length ? ' keeper=' + names.map(n => n + ':' + mines()[n].t).join(',') : '';
}

/* ------------------------------------------------------------------ */
/* Roles (registered in roles.js; h = { recycle, homeState })            */
/* ------------------------------------------------------------------ */

/** The mine a creep works, or null (then it goes home to be recycled). */
function mineOf(creep, m, h) {
    const mine = off() ? null : mines()[m.mine];
    if (!mine) h.recycle(creep);
    return mine || null;
}

function armed(c) {
    return c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0;
}

/** What the killer shoots: keepers and NPC invaders, never another player's creeps. */
function foes(room) {
    return room.find(FIND_HOSTILE_CREEPS, { filter: c => c.owner && (c.owner.username === KEEPER || c.owner.username === 'Invader') });
}

/** What a creep's live parts do in a tick, boosts counted: damage (hand to hand and at range together) and healing. */
function strength(c) {
    let dmg = 0;
    let heal = 0;
    for (let i = 0; i < c.body.length; i++) {
        const p = c.body[i];
        if (p.hits <= 0) continue;
        const b = p.boost && BOOSTS[p.type] && BOOSTS[p.type][p.boost];
        if (p.type === ATTACK) dmg += ATTACK_POWER * ((b && b.attack) || 1);
        else if (p.type === RANGED_ATTACK) dmg += RANGED_ATTACK_POWER * ((b && b.rangedAttack) || 1);
        else if (p.type === HEAL) heal += HEAL_POWER * ((b && b.heal) || 1);
    }
    return { dmg, heal };
}

const seen = {};

/**
 * NPC invaders in the mine room, once a tick by whoever sees it. More than a killer can take
 * (they hit harder than it heals, or heal half of what it shoots) and everyone waits in the
 * home room until the last of them dies of age (mine.away); the killer shoots smaller ones.
 * An invader core (a stronghold: towers, ramparts, its own defenders) stops the mine.
 */
function assess(mine, name, room) {
    if (seen[name] === Game.time) return;
    seen[name] = Game.time;
    if (room.find(FIND_HOSTILE_STRUCTURES, { filter: s => s.structureType === STRUCTURE_INVADER_CORE }).length) {
        mine.core = true;
        return;
    }
    const list = room.find(FIND_HOSTILE_CREEPS, { filter: c => c.owner && c.owner.username === 'Invader' });
    if (!list.length) return;
    let dmg = 0;
    let heal = 0;
    let ttl = 0;
    for (let i = 0; i < list.length; i++) {
        const p = strength(list[i]);
        dmg += p.dmg;
        heal += p.heal;
        ttl = Math.max(ttl, list[i].ticksToLive || CREEP_LIFE_TIME);
    }
    if (dmg <= CFG.killerHeal && heal * 2 < CFG.killerDamage) return;
    if (!(mine.away > Game.time)) {
        util.warn('Keeper mine ' + name + ': invaders (' + dmg + ' damage and ' + heal + ' healing a tick) are more than the killer can take; ' +
            'everyone waits in ' + mine.from + ' for ' + ttl + ' ticks');
    }
    mine.away = Game.time + ttl + 5;
}

/**
 * Is the mine a place to work right now: the room in sight (the killer gives it), no armed
 * invader in it and no keeper near the miner's tile, the lair not about to make one, and
 * nobody waiting out invaders or a stronghold.
 */
function safe(mine, name) {
    const room = Game.rooms[name];
    if (!room) return false;
    assess(mine, name, room);
    if (mine.core || mine.away > Game.time) return false;
    const spot = at(mine.spot, name);
    const list = foes(room);
    for (let i = 0; i < list.length; i++) {
        if (!armed(list[i])) continue;
        if (list[i].owner.username !== KEEPER || list[i].pos.getRangeTo(spot) <= CFG.reach) return false;
    }
    const lair = room.lookForAt(LOOK_STRUCTURES, mine.lair[0], mine.lair[1]).find(s => s.structureType === STRUCTURE_KEEPER_LAIR);
    return !(lair && lair.ticksToSpawn != null && lair.ticksToSpawn <= CFG.leave);
}

/** Out of the mine room and off the edge, then wait (the home room is next door). */
function retreat(creep, name, st) {
    if (creep.room.name !== name && !util.onEdge(creep.pos)) {
        util.markIdle(creep);
        return;
    }
    util.travel(creep, st.storage || st.anchor, { range: 3 });
}

/** One step that keeps the creep `want` tiles from `foe` (or as near to that as the ground allows). */
function keepAt(creep, foe, want) {
    const room = creep.room;
    const terrain = Game.map.getRoomTerrain(room.name);
    let best = null;
    let bestScore = Math.abs(creep.pos.getRangeTo(foe) - want) * 10;
    for (let i = 0; i < DIRS.length; i++) {
        const x = creep.pos.x + DIRS[i][0];
        const y = creep.pos.y + DIRS[i][1];
        if (x < 1 || x > 48 || y < 1 || y > 48 || terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        if (room.lookForAt(LOOK_CREEPS, x, y).length) continue;
        if (room.lookForAt(LOOK_STRUCTURES, x, y).some(s => OBSTACLE_OBJECT_TYPES.indexOf(s.structureType) !== -1)) continue;
        const d = Math.max(Math.abs(x - foe.pos.x), Math.abs(y - foe.pos.y));
        const score = Math.abs(d - want) * 10 + (terrain.get(x, y) === TERRAIN_MASK_SWAMP ? 1 : 0);
        if (score < bestScore) {
            bestScore = score;
            best = i + 1;
        }
    }
    if (best) creep.move(best);
}

function keeperKiller(creep, m, h) {
    const mine = mineOf(creep, m, h);
    if (!mine) return;
    const st = h.homeState(creep);
    if (!st) {
        h.recycle(creep);
        return;
    }
    if (creep.hits < creep.hitsMax) creep.heal(creep);
    const name = m.mine;
    const guard = at(mine.guard, name);
    if (Game.rooms[name]) assess(mine, name, Game.rooms[name]);
    if (mine.core || mine.away > Game.time) {
        // Invaders it cannot take, or a stronghold: home, shooting what comes in reach on the way.
        const near = creep.pos.findInRange(FIND_HOSTILE_CREEPS, 3, { filter: c => c.owner && (c.owner.username === KEEPER || c.owner.username === 'Invader') })[0];
        if (near) creep.rangedAttack(near);
        retreat(creep, name, st);
        return;
    }
    if (creep.room.name !== name) {
        util.travel(creep, guard, { range: 0 });
        return;
    }
    const spot = at(mine.spot, name);
    let foe = null;
    const list = foes(creep.room);
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c.pos.getRangeTo(spot) > CFG.reach * 2 && creep.pos.getRangeTo(c) > 3) continue;
        if (!foe || creep.pos.getRangeTo(c) < creep.pos.getRangeTo(foe)) foe = c;
    }
    if (foe) {
        util.aim(creep, foe.pos);
        const d = creep.pos.getRangeTo(foe);
        if (d <= 3) creep.rangedAttack(foe);
        // Three tiles off: its ranged hits land, its fists never do; it does not chase.
        if (d !== 3 && creep.fatigue === 0) {
            if (d < 3) keepAt(creep, foe, 3);
            else util.travel(creep, foe, { range: 3 });
        }
        return;
    }
    if (!creep.pos.isEqualTo(guard)) util.travel(creep, guard, { range: 0 });
    else util.park(creep);
}

function keeperMiner(creep, m, h) {
    const mine = mineOf(creep, m, h);
    if (!mine) return;
    const st = h.homeState(creep);
    if (!st) {
        h.recycle(creep);
        return;
    }
    const name = m.mine;
    if (!safe(mine, name)) {
        retreat(creep, name, st);
        return;
    }
    const spot = at(mine.spot, name);
    if (!creep.pos.isEqualTo(spot)) {
        util.travel(creep, spot, { range: 0 });
        return;
    }
    util.park(creep);
    const room = creep.room;
    const mineral = room.lookForAt(LOOK_MINERALS, mine.mineral[0], mine.mineral[1])[0];
    const ex = room.lookForAt(LOOK_STRUCTURES, mine.mineral[0], mine.mineral[1]).find(s => s.structureType === STRUCTURE_EXTRACTOR);
    if (!mineral || !ex) return;
    if (!ex.cooldown && mineral.mineralAmount > 0 && creep.store.getFreeCapacity() >= creep.getActiveBodyparts(WORK)) creep.harvest(mineral);
    // Each harvest goes to a hauler beside the miner.
    const type = mine.t;
    if ((creep.store[type] || 0) > 0) {
        const near = creep.pos.findInRange(FIND_MY_CREEPS, 1, { filter: c => c.memory.role === 'keeperHauler' && c.memory.mine === name && c.store.getFreeCapacity() > 0 });
        if (near.length) creep.transfer(near[0], type);
    }
}

function keeperHauler(creep, m, h) {
    const mine = mineOf(creep, m, h);
    const st = h.homeState(creep);
    if (!st) {
        h.recycle(creep);
        return;
    }
    if (!mine) return;
    const name = m.mine;
    const used = creep.store.getUsedCapacity();
    if (used === 0) m.full = false;
    else if (creep.store.getFreeCapacity() === 0) m.full = true;
    const ok = safe(mine, name);
    // Sent off by a keeper with something aboard: that load goes home now.
    if (!ok && used > 0) m.full = true;
    if (m.full) {
        unload(creep, st);
        return;
    }
    if (!ok) {
        retreat(creep, name, st);
        return;
    }
    const spot = at(mine.spot, name);
    if (creep.room.name === name) {
        // What lies about near the miner (a dead miner's load, a spill) comes first.
        const drop = spot.findInRange(FIND_DROPPED_RESOURCES, 2).find(r => r.resourceType !== RESOURCE_ENERGY);
        const tomb = !drop && spot.findInRange(FIND_TOMBSTONES, 2).find(t => t.store.getUsedCapacity() > (t.store[RESOURCE_ENERGY] || 0));
        if (drop || tomb) {
            const o = drop || tomb;
            if (!creep.pos.isNearTo(o)) util.travel(creep, o);
            else if (drop) creep.pickup(drop);
            else for (const r in tomb.store) if (r !== RESOURCE_ENERGY && tomb.store[r] > 0) {
                creep.withdraw(tomb, r);
                break;
            }
            return;
        }
    }
    if (!creep.pos.isNearTo(spot) || creep.pos.isEqualTo(spot)) {
        util.travel(creep, spot, { range: 1 });
        return;
    }
    util.park(creep);
}

/** The load goes into the home room's terminal or storage, wherever industry sends that resource. */
function unload(creep, st) {
    if (creep.room.name !== st.name) {
        util.travel(creep, st.storage || st.terminal || st.anchor);
        return;
    }
    let type = null;
    for (const r in creep.store) if (creep.store[r] > 0) type = r;
    if (!type) return;
    let dest = type === RESOURCE_ENERGY ? (st.storageActive ? st.storage : st.terminal) : industry.destination(st, type, null);
    if (!dest || dest.store.getFreeCapacity(type) <= 0) dest = st.storage && st.storage.store.getFreeCapacity(type) > 0 ? st.storage : st.terminal;
    if (!dest) return;
    if (!creep.pos.isNearTo(dest)) util.travel(creep, dest);
    else creep.transfer(dest, type);
}

module.exports = {
    plan, status, layout,
    roles: { keeperKiller, keeperMiner, keeperHauler },
};
