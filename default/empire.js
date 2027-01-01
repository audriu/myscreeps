/**
 * Cross-room decisions: helpers for spawnless rooms, couriers from rich rooms
 * into weak ones, scouting, reclaiming lost rooms and carefully gated claiming.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');
const remote = require('remote');
const industry = require('industry');
const colony = require('colony');
const power = require('power');
const keeper = require('keeper');
const logistics = require('logistics');
const market = require('market');

function ensure() {
    if (!Memory.empire) Memory.empire = {};
    const e = Memory.empire;
    if (!e.wants) e.wants = [];
    if (!e.scoutQueue) e.scoutQueue = [];
    if (!e.intel) e.intel = {};
    if (!e.blacklist) e.blacklist = {};
    if (!e.abandoned) e.abandoned = {};
    util.unpackClaim();
    dropAvoided(e);
    return e;
}

/** TEMPORARY: forget scout/claim targets that sit in an avoided room (see config.avoidRooms). */
function dropAvoided(e) {
    const avoided = util.avoidedRooms();
    if (!avoided.length) return;
    if (e.claim && util.isAvoided(e.claim.target)) {
        util.warn('Dropping claim of avoided room ' + e.claim.target);
        util.advanceClaim();
    }
    e.scoutQueue = e.scoutQueue.filter(n => !util.isAvoided(n));
}

/**
 * Console switch for a full GCL: `Memory.empire.release = 'W1N1'` unclaims
 * that room on the next empire pass and marks it abandoned, so neither the
 * reclaim logic nor expansion ever takes it back (delete it from
 * Memory.empire.abandoned to allow that again). The freed GCL slot then goes
 * to the best lost room, if any.
 */
function releaseRoom(e) {
    const name = e.release;
    if (!name) return;
    delete e.release;
    const room = Game.rooms[name];
    if (!room || !room.controller || !room.controller.my) {
        util.warn('Release of ' + name + ' ignored: not an owned room');
        return;
    }
    const res = room.controller.unclaim();
    if (res !== OK) {
        util.warn('Release of ' + name + ' failed (' + res + ')');
        return;
    }
    e.abandoned[name] = Game.time;
    if (e.claim && e.claim.target === name) e.claim = null;
    util.warn('Released ' + name + ': controller unclaimed, room marked abandoned');
    Game.notify('Released room ' + name + ' (controller unclaimed)');
}

/** Once per new GCL level: log and email that a room slot opened up. */
function watchGcl(e) {
    const level = Game.gcl.level;
    if (e.gclLevel == null) {
        e.gclLevel = level;
        return;
    }
    if (level <= e.gclLevel) return;
    e.gclLevel = level;
    const owned = util.ownedRooms().length;
    const msg = 'GCL rose to ' + level + ': ' + owned + ' room(s) owned, ' + (level - owned) + ' slot(s) free' +
        (level > owned ? '; lost rooms with our buildings are reclaimed first' : '');
    util.warn(msg);
    Game.notify(msg);
}

/**
 * Record intel for a visible room that is not ours (at most every 200 ticks
 * unless forced): owner, reservation, towers, and where the sources and the
 * controller are, so a remote mine can be planned without vision.
 */
function record(room, force) {
    const e = ensure();
    const name = room.name;
    if (room.controller && room.controller.my) return;
    const prev = e.intel[name];
    if (!force && prev && Game.time - prev.t < 200) return;
    const ctrl = room.controller;
    const owner = ctrl && ctrl.owner ? ctrl.owner.username : null;
    // Invader cores, and towers that can fire: a tower works only while its owner holds the
    // controller (the Invader's own in a stronghold). The towers a player left behind in a
    // room nobody owns are dead stone: W49N33 (2 sources, 2 such towers, next to two rooms of
    // ours) was never mined because of them.
    const hostile = room.find(FIND_HOSTILE_STRUCTURES, {
        filter: s => s.structureType === STRUCTURE_INVADER_CORE || (s.structureType === STRUCTURE_TOWER && !!s.owner &&
            (s.owner.username === owner || s.owner.username === 'Invader')),
    });
    const sources = room.find(FIND_SOURCES);
    const me = util.myName();
    const intel = e.intel[name] = {
        t: Game.time,
        sources: sources.length,
        src: sources.map(s => ({ id: s.id, x: s.pos.x, y: s.pos.y })),
        ctrl: !!ctrl,
        owner,
        reserved: ctrl && ctrl.reservation ? ctrl.reservation.username : null,
        level: ctrl ? ctrl.level : 0,
        towers: hostile.length,
        keeper: room.find(FIND_STRUCTURES, { filter: s => s.structureType === STRUCTURE_KEEPER_LAIR }).length > 0,
    };
    if (ctrl) {
        intel.cx = ctrl.pos.x;
        intel.cy = ctrl.pos.y;
        if (ctrl.reservation) intel.resTicks = ctrl.reservation.ticksToEnd;
    }
    if (hostile.some(s => s.structureType === STRUCTURE_INVADER_CORE)) intel.core = true;
    const mineral = room.find(FIND_MINERALS)[0];
    if (mineral) intel.mt = mineral.mineralType;   // for the expansion ranking (scoreRoom)
    // A keeper room: its mineral and lairs, for keeper mining (keeper.js).
    if (intel.keeper) {
        const min = room.find(FIND_MINERALS)[0];
        if (min) intel.min = { t: min.mineralType, x: min.pos.x, y: min.pos.y, a: min.mineralAmount, r: min.ticksToRegeneration ? Game.time + min.ticksToRegeneration : 0 };
        intel.lairs = room.find(FIND_STRUCTURES, { filter: s => s.structureType === STRUCTURE_KEEPER_LAIR }).map(s => [s.pos.x, s.pos.y]);
    }
    // Another player's armed creeps: not a room to send miners into.
    const armed = room.find(FIND_HOSTILE_CREEPS, {
        filter: c => c.owner && c.owner.username !== me && c.owner.username !== 'Invader' && util.hasParts(c, [ATTACK, RANGED_ATTACK]),
    }).length;
    if (armed) intel.armed = armed;
    // Stores other players left here that anyone may empty (industry.planSalvage).
    const salvage = industry.salvageIn(room);
    if (salvage.n) {
        intel.loot = salvage.n;
        if (salvage.b) intel.lootB = salvage.b;
    }
}

/** Record intel for visible rooms that are not ours. */
function observe() {
    for (const name in Game.rooms) record(Game.rooms[name], false);
}

function spawnRooms() {
    return util.ownedRooms().filter(r => roomState.get(r).activeSpawns.length > 0);
}

function addWant(wants, w) {
    wants.push(w);
}

/**
 * Owned rooms without a spawn get workers from the nearest healthy room. When
 * no room within reach is developed enough to send the full team, any room
 * with a working spawn sends a single worker so the new room never stalls.
 */
/**
 * The room that sends a spawnless room its helpers: of the rooms that pass `pred` and lie
 * within 5 rooms by road, the one with most energy at hand (storage and spawn energy), one
 * room further by road for every 20k more. The nearest in a straight line used to be taken:
 * on a claim of W45N28 in the simulator that was W46N27, which could not pay for its own
 * miners, and the helpers came 1,900 ticks late while W46N28 next door held 43k. (The hub
 * W46N29 is next to W45N28 too, but its only exit is to the north: four rooms by road.)
 */
function helperRoom(target, pred) {
    let best = null;
    let bestScore = -Infinity;
    const rooms = util.ownedRooms();
    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        if (!pred(r)) continue;
        const route = util.roomRoute(r.name, target);
        if (!route || route.length > 5) continue;
        const s = roomState.get(r);
        const score = (s.storage ? (s.storage.store[RESOURCE_ENERGY] || 0) : 0) + r.energyAvailable - route.length * 20000;
        if (score > bestScore) {
            bestScore = score;
            best = r;
        }
    }
    return best;
}

function planHelpers(wants, states) {
    const cfg = config.expansion;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        // (A colony far from the portals: the one that claimed it settles it too, colony.js.)
        const via = colony.via(st.name);
        const on = via && st.spawns.length && st.rcl < config.colony.helpTo && !st.rebuilt;
        if ((st.spawns.length && !on) || st.hostiles.length || require('praise').climbing(st.name) || require('cycle').state(st.name)) continue;
        const inReach = r => roomState.get(r).activeSpawns.length > 0 && (via ? r.name === via : util.roomDistance(r.name, st.name) <= 3);
        let count = via ? config.colony.hopHelpers : cfg.helpers;
        let from = helperRoom(st.name, r => inReach(r) && roomState.get(r).rcl >= cfg.helperMinRcl && !roomState.get(r).bootstrap);
        if (!from) {
            // The best developed room in reach, not merely the nearest: a fresh
            // RCL1 neighbour never gets past its own wants to spawn helpers.
            count = via ? config.colony.hopHelpers : cfg.minHelpers;
            for (const r of util.ownedRooms()) {
                if (!inReach(r)) continue;
                if (!from || r.energyCapacityAvailable > from.energyCapacityAvailable ||
                    (r.energyCapacityAvailable === from.energyCapacityAvailable &&
                        util.roomDistance(r.name, st.name) < util.roomDistance(from.name, st.name))) from = r;
            }
        }
        if (on) count = config.colony.hopAfter;
        if (!from || !count) continue;
        addWant(wants, {
            role: 'worker',
            bodyKey: via ? 'pioneer' : undefined,
            spawnIn: from.name,
            home: st.name,
            count,
            // Before the upgraders of the room that sends them (500): a new room is the
            // expansion itself, and three helpers cost 4,500 energy once.
            priority: 510,
            energyCap: via ? 3000 : 1500,
        });
    }
}

/** Rich storages feed weak neighbours through long-distance haulers. */
function planCouriers(wants, states) {
    const cfg = config.courier;
    // The focus room upgrades with its stock; it sends no couriers out.
    const donors = states.filter(s => s.storage && (s.storage.store[RESOURCE_ENERGY] || 0) >= cfg.donorMinStorage && s.activeSpawns.length &&
        !logistics.isFocus(s.name) && !require('praise').isPraise(s.name));
    if (!donors.length) return;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (!st.spawns.length || st.hostiles.length || require('praise').climbing(st.name)) continue;
        const storageEnergy = st.storage ? (st.storage.store[RESOURCE_ENERGY] || 0) : 0;
        if (storageEnergy >= cfg.recipientMaxStorage) continue;
        if (st.rcl >= 7) continue;
        let best = null;
        let bestDist = Infinity;
        for (let j = 0; j < donors.length; j++) {
            const d = donors[j];
            if (d.name === st.name) continue;
            const dist = util.roomDistance(d.name, st.name);
            if (dist > cfg.maxLinearDistance) continue;
            if (dist < bestDist) {
                bestDist = dist;
                best = d;
            }
        }
        if (!best) continue;
        addWant(wants, {
            role: 'courier',
            spawnIn: best.name,
            home: st.name,
            count: cfg.perRecipient,
            priority: 350,
            memory: { from: best.name },
        });
    }
}

function roomStatusOk(name) {
    if (util.isAvoided(name)) return false;
    if (util.isHighway(name) || util.isKeeperRoom(name)) return false;
    const status = Game.map.getRoomStatus ? Game.map.getRoomStatus(name) : null;
    if (status && status.status !== 'normal') return false;
    return true;
}

function myUsername() {
    const h = util.heap;
    if (h.myName) return h.myName;
    for (const n in Game.spawns) {
        const sp = Game.spawns[n];
        if (sp.owner && sp.owner.username) return (h.myName = sp.owner.username);
    }
    const owned = util.ownedRooms();
    if (owned.length && owned[0].controller.owner) return (h.myName = owned[0].controller.owner.username);
    return null;
}

/** 'W1N1' or 'W1N1 -> W2N1 -> W3N1' for a claim and the rest of its list. */
function claimRooms(c) {
    return [c.target].concat(c.next || []).join(' -> ');
}

/**
 * Ticks left of somebody else's reservation on a claim's target, 0 without
 * one. Seen through any creep of ours there, else as last seen
 * (Memory.empire.claim.locked, at first from the room's intel): whoever
 * holds a room keeps its reservation up, so it is not counted down unseen.
 */
function claimLock(c) {
    const me = util.myName();
    const room = Game.rooms[c.target];
    const ctrl = room && room.controller;
    if (ctrl) {
        const r = ctrl.reservation;
        if (r && r.username !== me) {
            // The holder's CLAIM parts in the room: its reservers keep the reservation up.
            let rate = 0;
            const hostiles = room.find(FIND_HOSTILE_CREEPS);
            for (let i = 0; i < hostiles.length; i++) {
                if (hostiles[i].owner.username === r.username) rate += util.countParts(hostiles[i], CLAIM);
            }
            if (!c.locked) {
                util.log('Claim of ' + c.target + ': reserved by ' + r.username + ' (' + r.ticksToEnd + ' ticks, ' + rate +
                    ' CLAIM of theirs in the room); the claimer breaks it first' + (rate ? ', an escort kills their reservers' : ''));
            }
            c.locked = { by: r.username, left: r.ticksToEnd, rate, t: Game.time };
        } else {
            delete c.locked;
        }
    } else if (!c.locked) {
        const intel = ensure().intel[c.target];
        if (intel && intel.reserved && intel.reserved !== me && intel.resTicks) {
            c.locked = { by: intel.reserved, left: intel.resTicks, t: intel.t };
        }
    }
    return c.locked ? c.locked.left : 0;
}

/**
 * CLAIM parts that take a reservation of `left` ticks down within one
 * claimer's stay at the controller (600 ticks of life less the walk). The
 * holder is taken to keep reserving meanwhile: the reservation grows while
 * the claimer spawns and walks, and `lockMargin` parts cover its reserver.
 */
function lockClaims(c, left) {
    const cfg = config.expansion;
    const route = util.roomRoute(c.from, c.target);
    const trip = route ? route.length * 50 : (util.roomDistance(c.from, c.target) + 1) * 60;
    const stay = Math.max(50, CREEP_CLAIM_LIFE_TIME - trip - 50);
    const size = Math.min(CONTROLLER_RESERVE_MAX, left + trip + 150);
    return util.clamp(Math.ceil(size / stay) + cfg.lockMargin, 2, cfg.lockClaims);
}

function wantClaimer(wants, c) {
    const w = {
        role: 'claimer',
        spawnIn: c.from,
        home: c.from,
        count: 1,
        // Before upgraders (500): a free GCL slot is worth more than an upgrader spawned sooner.
        priority: c.reclaim ? 520 : 510,
        memory: { targetRoom: c.target },
        match: { targetRoom: c.target },
    };
    const left = claimLock(c);
    if (left) {
        const need = lockClaims(c, left);
        w.bodyKey = 'lockbreaker';
        w.energyCap = need * (BODYPART_COST[CLAIM] + BODYPART_COST[MOVE]);
        // A claimer sent before the lock was seen cannot break it: a big one joins it.
        const pool = (roomState.creepIndex().byHome[c.from] || {}).claimer || [];
        let n = 0;
        let parts = 0;
        for (let i = 0; i < pool.length; i++) {
            if (pool[i].memory.targetRoom !== c.target) continue;
            n++;
            parts += util.countParts(pool[i], CLAIM);
        }
        if (n === 1 && parts * 2 < need) w.count = 2;
        // The holder's reserver at the controller races our claim on the tick the
        // reservation is gone (the user whose intents the server reads first wins, every
        // time), so it has to go: an escort kills the CLAIM creeps of anyone else there.
        if (c.locked.rate == null || c.locked.rate > 0) {
            addWant(wants, {
                role: 'escort',
                bodyKey: 'guard',
                spawnIn: c.from,
                home: c.from,
                count: 1,
                priority: w.priority + 5,
                memory: { targetRoom: c.target },
                match: { targetRoom: c.target },
            });
        }
    }
    addWant(wants, w);
}

/** Owned room with the shortest walking route (in rooms) to `target`, or null. */
function nearestByRoute(target, pred, maxHops) {
    const rooms = util.ownedRooms();
    let best = null;
    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        if (util.roomDistance(r.name, target) > maxHops) continue;
        if (pred && !pred(r)) continue;
        const route = Game.map.findRoute(r.name, target, {
            routeCallback: n => (util.isAvoided(n) ? Infinity : util.isHighway(n) ? 2 : util.isKeeperRoom(n) ? 10 : 1),
        });
        if (route === ERR_NO_PATH || !route.length || route.length > maxHops) continue;
        if (!best || route.length < best.hops) best = { room: r, hops: route.length };
    }
    return best;
}

/**
 * Rooms whose controller we lost while our buildings still stand. We keep
 * vision through the structures, so no scouting or funding gate applies: a
 * claimer costs 650 energy and the room restarts on its own (re-activated)
 * spawn. Returned as entries for rankRooms, with what our buildings there cost
 * to build (`value`).
 */
function lostRooms(e) {
    const cfg = config.reclaim;
    if (!cfg || !cfg.enabled) return [];
    const me = myUsername();
    const out = [];
    for (const name in Game.rooms) {
        const room = Game.rooms[name];
        const ctrl = room.controller;
        if (!ctrl || ctrl.my || ctrl.owner) continue;
        if (ctrl.reservation && ctrl.reservation.username !== me) continue;
        if (e.abandoned[name]) continue;
        if (e.blacklist[name] && Game.time - e.blacklist[name] < cfg.retry) continue;
        if (!roomStatusOk(name)) continue;
        const mine = room.find(FIND_MY_STRUCTURES);
        let spawns = 0;
        let value = 0;
        for (let i = 0; i < mine.length; i++) {
            if (mine[i].structureType === STRUCTURE_SPAWN) spawns++;
            if (mine[i].structureType !== STRUCTURE_RAMPART) value += CONSTRUCTION_COST[mine[i].structureType] || 0;
        }
        if (!spawns && mine.length < cfg.minStructures) continue;
        if (room.find(FIND_HOSTILE_STRUCTURES, { filter: s => s.structureType === STRUCTURE_INVADER_CORE }).length) continue;
        if (room.find(FIND_HOSTILE_CREEPS).length) continue;
        const from = nearestByRoute(name, r => {
            const s = roomState.get(r);
            return s.activeSpawns.length > 0 && s.rcl >= cfg.spawnerMinRcl && !s.hostiles.length;
        }, cfg.maxLinearDistance);
        if (!from) continue;
        const mineral = room.find(FIND_MINERALS)[0];
        out.push({
            name, from: from.room.name, hops: from.hops, reclaim: true, spawns, n: mine.length, value,
            sources: room.find(FIND_SOURCES).length, mineral: mineral ? mineral.mineralType : null, ours: !!ctrl.reservation,
        });
    }
    return out;
}

/**
 * Rooms nobody holds near our funders (exits of funders and their exits), as
 * rank entries; rooms without fresh intel go to `needScout`. Only rooms with
 * two sources, no owner, no keepers, no armed towers and nobody else's
 * reservation qualify. Ours does: the 2-source rooms next to ours are nearly
 * all our own remotes (five on 2026-12-20), and they used to be left out like
 * anybody's.
 */
function newRooms(e, states) {
    const cfg = config.expansion;
    const out = { list: [], needScout: [], funders: [] };
    const funders = out.funders = states.filter(s => s.activeSpawns.length && s.rcl >= cfg.funderMinRcl && !s.bootstrap &&
        s.storage && (s.storage.store[RESOURCE_ENERGY] || 0) >= cfg.funderMinStorage && !s.hostiles.length);
    if (!funders.length) return out;
    const isFunder = {};
    for (let i = 0; i < funders.length; i++) isFunder[funders[i].name] = true;
    const candidates = {};
    for (let i = 0; i < funders.length; i++) {
        const first = util.exitRooms(funders[i].name);
        for (let a = 0; a < first.length; a++) {
            candidates[first[a]] = true;
            if (cfg.maxLinearDistance >= 2) {
                const second = util.exitRooms(first[a]);
                for (let b = 0; b < second.length; b++) candidates[second[b]] = true;
            }
        }
    }
    const me = util.myName();
    for (const name in candidates) {
        if (util.isOwned(name)) continue;
        if (e.abandoned[name]) continue;
        if (e.blacklist[name] && Game.time - e.blacklist[name] < 20000) continue;
        if (!roomStatusOk(name)) continue;
        const intel = e.intel[name];
        if (!intel || Game.time - intel.t > 30000) {
            out.needScout.push(name);
            continue;
        }
        if (!intel.ctrl || intel.owner || intel.keeper || intel.towers || intel.core) continue;
        const ours = intel.reserved === me;
        if (intel.reserved && !ours) continue;
        if (intel.sources < 2) continue;
        const from = nearestByRoute(name, r => !!isFunder[r.name], cfg.maxLinearDistance + 1);
        if (!from) continue;
        out.list.push({ name, from: from.room.name, hops: from.hops, sources: intel.sources, mineral: intel.mt || null, ours });
    }
    return out;
}

/** Wall share, swamp share of the open ground, open exit tiles and room to build, per room (kept on the heap). */
function groundOf(name) {
    const h = util.heap.ground || (util.heap.ground = {});
    if (h[name]) return h[name];
    const t = util.terrain(name);
    // Prefix sums of walls, for "no wall within 2 tiles" (a 5x5 patch: room for a spawn and its ring).
    const S = new Int32Array(51 * 51);
    let wall = 0;
    let swamp = 0;
    for (let y = 0; y < 50; y++) {
        let row = 0;
        for (let x = 0; x < 50; x++) {
            const v = t.get(x, y);
            const w = v & TERRAIN_MASK_WALL ? 1 : 0;
            if (w) wall++;
            else if (v & TERRAIN_MASK_SWAMP) swamp++;
            row += w;
            S[(y + 1) * 51 + x + 1] = S[y * 51 + x + 1] + row;
        }
    }
    let exits = 0;
    for (let i = 1; i < 49; i++) {
        if (!(t.get(i, 0) & TERRAIN_MASK_WALL)) exits++;
        if (!(t.get(i, 49) & TERRAIN_MASK_WALL)) exits++;
        if (!(t.get(0, i) & TERRAIN_MASK_WALL)) exits++;
        if (!(t.get(49, i) & TERRAIN_MASK_WALL)) exits++;
    }
    let open = 0;
    for (let y = 5; y <= 44; y++) {
        for (let x = 5; x <= 44; x++) {
            const walls = S[(y + 3) * 51 + x + 3] - S[(y - 2) * 51 + x + 3] - S[(y + 3) * 51 + x - 2] + S[(y - 2) * 51 + x - 2];
            if (!walls) open++;
        }
    }
    return (h[name] = { swamp: swamp / Math.max(1, 2500 - wall), exits, open });
}

/**
 * Score one rank entry (`c.score`, and `c.parts`: what each thing added). About 100 is a source:
 *   src     100 per source
 *   built   our buildings still standing there, a point per 1000 energy they cost to build,
 *           and 60 for a spawn (the room restarts at once, no helpers walk there)
 *   road    -40 per room of road beyond the first from the room that sends the claimer, -60
 *           without a spawn there (helpers walk the same road and build it)
 *   near    20 per room of ours next to it (help, defence, short haul), three at most
 *   ours    20 for our own reservation (roads and containers stand, nobody contests it)
 *   foes    other players' rooms around it: -(40 + 15 a tower) next door, half that two rooms
 *           off; -30 for armed creeps of theirs seen in it or next door
 *   remotes 15 per source in rooms next to it that nobody mines yet (60 at most)
 *   mineral 50 for a mineral none of our rooms has, 25 for one only one room has, 10 for two
 *   ground  swamp (-80 for all swamp), open exit tiles (-1 per 3, -40 at most) and a cramped
 *           room (-60 under 60 tiles with a 5x5 patch of open ground around them, -20 under 150)
 */
function scoreRoom(e, c, minerals) {
    const me = util.myName();
    const p = {};
    p.src = (c.sources || 0) * 100;
    p.built = c.reclaim ? Math.round((c.value || 0) / 1000) + (c.spawns ? 60 : 0) : 0;
    p.road = -Math.max(0, c.hops - 1) * (c.spawns ? 40 : 60);
    const exits = util.exitRooms(c.name);
    let near = 0;
    let free = 0;
    let armed = (e.intel[c.name] && e.intel[c.name].armed) ? 1 : 0;
    for (let i = 0; i < exits.length; i++) {
        const n = exits[i];
        if (util.isOwned(n)) {
            near++;
            continue;
        }
        const it = e.intel[n];
        if (!it) continue;
        if (it.armed) armed++;
        if (it.ctrl && !it.owner && !it.reserved && !it.keeper && !it.towers && !it.core && roomStatusOk(n)) free += it.sources || 0;
    }
    p.near = 20 * Math.min(3, near);
    p.ours = c.ours ? 20 : 0;
    let foes = armed ? -30 : 0;
    const xy = worldXY(c.name);
    if (xy) {
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                if (!dx && !dy) continue;
                const it = e.intel[worldName(xy.x + dx, xy.y + dy)];
                if (!it || !it.owner || it.owner === me || it.owner === 'Invader' || !it.level) continue;
                const hit = 40 + 15 * (it.towers || 0);
                foes -= Math.max(Math.abs(dx), Math.abs(dy)) === 1 ? hit : Math.round(hit / 2);
            }
        }
    }
    p.foes = foes;
    p.remotes = 15 * Math.min(4, free);
    const have = c.mineral ? (minerals[c.mineral] || 0) : 3;
    p.mineral = have === 0 ? 50 : have === 1 ? 25 : have === 2 ? 10 : 0;
    const g = groundOf(c.name);
    p.ground = -Math.round(g.swamp * 80) - Math.min(40, Math.round(g.exits / 3)) - (g.open < 60 ? 60 : g.open < 150 ? 20 : 0);
    let score = 0;
    for (const k in p) score += p[k];
    c.score = score;
    c.parts = p;
    return c;
}

/** 'W1N1 352 from W2N1 (1 room), reclaim: src 200, built 90, ...' (the parts that count). */
function rankText(c) {
    const parts = [];
    for (const k in c.parts) if (c.parts[k]) parts.push(k + ' ' + c.parts[k]);
    return c.name + ' ' + c.score + ' from ' + c.from + ' (' + c.hops + (c.hops === 1 ? ' room' : ' rooms') + ')' +
        (c.reclaim ? ', reclaim' : '') + ': ' + parts.join(', ');
}

/**
 * Every room the next GCL slot could go to, best first: lost rooms with our buildings
 * (reclaim) and rooms nobody holds near our funders, scored alike (scoreRoom). The best
 * few are kept readable in Memory.empire.rank ({ t, top: [text] }).
 */
function rankRooms(e, states) {
    const list = lostRooms(e);
    const fresh = newRooms(e, states);
    for (let i = 0; i < fresh.list.length; i++) {
        if (!list.some(c => c.name === fresh.list[i].name)) list.push(fresh.list[i]);
    }
    const minerals = {};
    const owned = util.ownedRooms();
    for (let i = 0; i < owned.length; i++) {
        const m = owned[i].find(FIND_MINERALS)[0];
        if (m) minerals[m.mineralType] = (minerals[m.mineralType] || 0) + 1;
    }
    for (let i = 0; i < list.length; i++) scoreRoom(e, list[i], minerals);
    list.sort((a, b) => b.score - a.score);
    e.rank = { t: Game.time, top: list.slice(0, config.expansion.rankShow).map(rankText) };
    return { list, needScout: fresh.needScout, funders: fresh.funders };
}

/**
 * Memory.empire.claimNext: the room the next free GCL slot goes to ('W1N1', or
 * { target, from, reclaim }), set while the GCL is still full. A claim made then is dropped
 * (no slot), and an automatic pick takes the slot within 20 ticks of the new level. Once a
 * slot is free it becomes Memory.empire.claim, from the given room or the nearest of ours
 * by road; true when it did. Like any claim it waits while one of our rooms is below
 * expansion.allRoomsMinRcl or has no spawn, unless reclaim is set.
 */
function claimNext(e, expansionOk) {
    const next = e.claimNext;
    if (!next) return false;
    const want = typeof next === 'string' ? { target: next } : next;
    if (!expansionOk && !want.reclaim) return false;
    delete e.claimNext;
    if (!want.target || typeof want.target !== 'string' || util.isOwned(want.target)) {
        util.warn('Memory.empire.claimNext = ' + JSON.stringify(next) + ' dropped: not a room we could claim');
        return false;
    }
    let from = want.from;
    if (!from || !util.isOwned(from)) {
        const near = nearestByRoute(want.target, r => roomState.get(r).activeSpawns.length > 0 && roomState.get(r).rcl >= 3, 10);
        from = near ? near.room.name : null;
    }
    if (!from) {
        util.warn('Memory.empire.claimNext = ' + JSON.stringify(next) + ' dropped: no room of ours with a spawn within 10 rooms by road');
        return false;
    }
    e.claim = { target: want.target, from, t: Game.time, announced: true };
    if (want.reclaim) e.claim.reclaim = true;
    util.log('Claiming ' + want.target + ' from ' + from + ' (Memory.empire.claimNext)');
    Game.notify('Claiming ' + want.target + ' from ' + from + ': a GCL slot is free');
    return true;
}

function planExpansion(wants, states) {
    const e = ensure();
    // (On the shard of the colonies rooms are claimed from the list of the other shard only.)
    if (colony.sender() && !e.claim) return;
    if (require('praise').gap() || require('cycle').gap()) return;
    const cfg = config.expansion;
    const owned = util.ownedRooms();
    if (colony.slots() <= owned.length) {
        if (e.claim && util.isOwned(e.claim.target) && !(e.claim.next && e.claim.next.length)) {
            // The claim took the last slot: it is done, not dropped.
            util.log(e.claim.reclaim ? 'Reclaimed ' + e.claim.target + '; its spawn restarts the room'
                : 'Expansion ' + e.claim.target + ' claimed; helpers will build the spawn');
        } else if (e.claim) {
            util.warn('Claim of ' + claimRooms(e.claim) + ' dropped: GCL full (' + owned.length + '/' + colony.slots() + ')');
        }
        e.claim = null;
        // The ranking stays readable while no slot is free (Memory.empire.rank), and a lost
        // room with our spawn in it stays lost until a slot frees up: say so.
        if (!e.rank || Game.time - e.rank.t >= cfg.rankEvery) {
            const lost = rankRooms(e, states).list.find(c => c.reclaim);
            if (lost) {
                util.warn('GCL full (' + owned.length + '/' + colony.slots() + '): lost room ' + lost.name + ' (' + lost.spawns +
                    ' spawn(s), ' + lost.n + ' structures) cannot be reclaimed; set Memory.empire.release = \'ROOM\' to give one up');
                if (e.gclFullNotified !== lost.name) {
                    e.gclFullNotified = lost.name;
                    Game.notify('GCL full: lost room ' + lost.name + ' with ' + lost.spawns + ' spawn(s) cannot be reclaimed');
                }
            }
        }
        return;
    }
    // A running claim whose room is claimed or timed out moves on to the next room of its list.
    if (e.claim) {
        const c = e.claim;
        if (util.isOwned(c.target)) {
            util.log(c.reclaim
                ? 'Reclaimed ' + c.target + '; its spawn restarts the room'
                : 'Expansion ' + c.target + ' claimed; helpers will build the spawn');
            c.done = (c.done || []).concat(c.target);
            // The room counts towards the GCL from the next tick on: pick nothing new before then.
            if (!util.advanceClaim()) return;
        } else if (Game.time - c.t > cfg.claimTimeout) {
            util.warn('Claim of ' + c.target + ' timed out');
            e.blacklist[c.target] = Game.time;
            util.advanceClaim();
        }
    }

    // Rooms the running claim list already took do not hold the rest of the list back.
    const done = (e.claim && e.claim.done) || [];
    const weak = [];
    for (let i = 0; i < states.length; i++) {
        if (done.indexOf(states[i].name) !== -1) continue;
        if (states[i].rcl < cfg.allRoomsMinRcl) weak.push(states[i].name + ' is RCL' + states[i].rcl);
        else if (!states[i].spawns.length) weak.push(states[i].name + ' has no spawn');
    }
    const expansionOk = !!cfg.enabled && !weak.length;

    // Keep an existing claim alive.
    if (e.claim) {
        const c = e.claim;
        if (!c.reclaim && !expansionOk) {
            util.warn('Claim of ' + claimRooms(c) + ' dropped: ' +
                (cfg.enabled ? weak.join(', ') + ' (every room needs RCL' + cfg.allRoomsMinRcl + ' and a spawn)' : 'expansion.enabled is off') +
                '; add reclaim: true to force it');
            e.claim = null;
        } else {
            if (!c.announced) {
                c.announced = true;
                util.log('Claiming ' + claimRooms(c) + ' from ' + c.from + (c.reclaim ? ' (forced)' : ''));
            }
            wantClaimer(wants, e.claim);
            return;
        }
    }

    // The room picked from the console for the next free slot (Memory.empire.claimNext) first,
    // then the best of the ranking (rankRooms): lost rooms with our buildings and rooms nobody
    // holds, scored alike. Lost rooms bypass the gates of the automatic pick.
    if (claimNext(e, expansionOk)) {
        wantClaimer(wants, e.claim);
        return;
    }
    const ranked = rankRooms(e, states);
    const newOk = expansionOk && Game.cpu.bucket >= cfg.minBucket;
    const funders = ranked.funders;
    if (newOk && ranked.needScout.length && funders.length) {
        e.scoutAt = e.scoutAt || {};
        let queued = 0;
        for (let i = 0; i < ranked.needScout.length; i++) {
            const name = ranked.needScout[i];
            // One attempt per room per 5000 ticks: unreachable rooms must not eat scouts forever.
            if (e.scoutAt[name] && Game.time - e.scoutAt[name] < 5000) continue;
            if (e.scoutQueue.indexOf(name) === -1 && e.scoutQueue.length < 12) {
                e.scoutQueue.push(name);
                e.scoutAt[name] = Game.time;
            }
            queued++;
        }
        if (queued || e.scoutQueue.length) {
            addWant(wants, {
                role: 'scout',
                spawnIn: funders[0].name,
                home: funders[0].name,
                count: 1,
                priority: 100,
            });
        }
    }
    const pick = ranked.list.find(c => c.reclaim || newOk);
    if (!pick) {
        e.claim = null;
        return;
    }
    e.claim = { target: pick.name, from: pick.from, t: Game.time, announced: true };
    if (pick.reclaim) {
        e.claim.reclaim = true;
        util.log('Reclaiming ' + pick.name + ' (' + pick.spawns + ' spawn(s), ' + pick.n + ' structures): ' + rankText(pick));
        Game.notify('Reclaiming lost room ' + pick.name + ' from ' + pick.from);
    } else {
        util.log('Expansion target: ' + rankText(pick));
    }
    wantClaimer(wants, e.claim);
}

/** Map coordinates of a room (W and S negative) and back. */
function worldXY(name) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return null;
    return { x: m[1] === 'W' ? -Number(m[2]) - 1 : Number(m[2]), y: m[3] === 'S' ? -Number(m[4]) - 1 : Number(m[4]) };
}

function worldName(x, y) {
    return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
}

/**
 * Rooms around the salvage bases that nobody has seen for a while get a scout, so
 * leftovers of players who left are found (config.industry.salvageRange, Scout).
 */
function planSalvageScouting(wants, states) {
    const cfg = config.industry;
    if (!cfg.enabled || !cfg.salvage) return;
    const e = ensure();
    // Every 500 ticks is plenty for rooms that are scouted every salvageScout ticks.
    if (util.heap.salvageScoutAt && Game.time - util.heap.salvageScoutAt < 500 && !e.scoutQueue.length) return;
    util.heap.salvageScoutAt = Game.time;
    const bases = industry.salvageBases(states);
    if (!bases.length) return;
    e.scoutAt = e.scoutAt || {};
    const seen = {};
    const r = cfg.salvageRange;
    let base = null;
    for (let i = 0; i < bases.length && e.scoutQueue.length < 12; i++) {
        const c = worldXY(bases[i].name);
        if (!c) continue;
        for (let dx = -r; dx <= r && e.scoutQueue.length < 12; dx++) {
            for (let dy = -r; dy <= r && e.scoutQueue.length < 12; dy++) {
                const name = worldName(c.x + dx, c.y + dy);
                if (seen[name]) continue;
                seen[name] = true;
                const intel = e.intel[name];
                if (intel && Game.time - intel.t < cfg.salvageScout) continue;
                if (e.scoutAt[name] && Game.time - e.scoutAt[name] < 5000) continue;
                if (Game.rooms[name] || util.isOwned(name) || e.scoutQueue.indexOf(name) !== -1 || !roomStatusOk(name)) continue;
                e.scoutQueue.push(name);
                e.scoutAt[name] = Game.time;
                if (!base) base = bases[i].name;
            }
        }
    }
    if (base || e.scoutQueue.length) {
        const from = base || bases[0].name;
        if (!wants.some(w => w.role === 'scout')) addWant(wants, { role: 'scout', spawnIn: from, home: from, count: 1, priority: 100 });
    }
}

/** Trading must never take the rest of the empire pass down with it. */
function guardMarket(states) {
    try {
        market.run(states);
    } catch (err) {
        util.error('market: ' + (err && err.stack ? err.stack : err));
    }
}

function run() {
    const e = ensure();
    watchGcl(e);
    releaseRoom(e);
    if (Game.cpu.bucket < config.cpu.empireMinBucket) return;
    if (Game.time % 20 !== 0 && e.wants.length !== undefined && e.plannedAt && Game.time - e.plannedAt < 20) return;
    e.plannedAt = Game.time;

    const states = util.ownedRooms().map(r => roomState.get(r));
    const wants = [];
    planHelpers(wants, states);
    planCouriers(wants, states);
    colony.plan(wants, states);
    remote.plan(wants, states, record);
    planExpansion(wants, states);
    industry.planPorters(wants, states);
    power.plan(wants, states);
    keeper.plan(wants, states);
    require('praise').plan(wants, states);
    require('cycle').plan(wants, states);
    planSalvageScouting(wants, states);
    e.wants = wants;
    industry.plan(states);
    logistics.feedFocus(states);
    logistics.shareEnergy(states);
    guardMarket(states);

    if (Game.time % config.terminal.interval === 0) {
        logistics.balanceTerminals(states);
    }
}

module.exports = { run, observe, record, ensure };
