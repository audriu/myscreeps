/**
 * Cross-room decisions: helpers for spawnless rooms, couriers from rich rooms
 * into weak ones, scouting, reclaiming lost rooms and carefully gated claiming.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');
const remote = require('remote');
const industry = require('industry');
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
        if (st.spawns.length || st.hostiles.length) continue;
        const inReach = r => roomState.get(r).activeSpawns.length > 0 && util.roomDistance(r.name, st.name) <= 3;
        let count = cfg.helpers;
        let from = helperRoom(st.name, r => inReach(r) && roomState.get(r).rcl >= cfg.helperMinRcl && !roomState.get(r).bootstrap);
        if (!from) {
            // The best developed room in reach, not merely the nearest: a fresh
            // RCL1 neighbour never gets past its own wants to spawn helpers.
            count = cfg.minHelpers;
            for (const r of util.ownedRooms()) {
                if (!inReach(r)) continue;
                if (!from || r.energyCapacityAvailable > from.energyCapacityAvailable ||
                    (r.energyCapacityAvailable === from.energyCapacityAvailable &&
                        util.roomDistance(r.name, st.name) < util.roomDistance(from.name, st.name))) from = r;
            }
        }
        if (!from || !count) continue;
        addWant(wants, {
            role: 'worker',
            spawnIn: from.name,
            home: st.name,
            count,
            // Before the upgraders of the room that sends them (500): a new room is the
            // expansion itself, and three helpers cost 4,500 energy once.
            priority: 510,
            energyCap: 1500,
        });
    }
}

/** Rich storages feed weak neighbours through long-distance haulers. */
function planCouriers(wants, states) {
    const cfg = config.courier;
    // The focus room upgrades with its stock; it sends no couriers out.
    const donors = states.filter(s => s.storage && (s.storage.store[RESOURCE_ENERGY] || 0) >= cfg.donorMinStorage && s.activeSpawns.length &&
        !logistics.isFocus(s.name));
    if (!donors.length) return;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (!st.spawns.length || st.hostiles.length) continue;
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
 * spawn. pickReclaim returns the best candidate (or null); planReclaim sets
 * e.claim from it and returns true when a target was picked.
 */
function pickReclaim(e) {
    const cfg = config.reclaim;
    if (!cfg || !cfg.enabled) return null;
    const me = myUsername();
    let best = null;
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
        for (let i = 0; i < mine.length; i++) if (mine[i].structureType === STRUCTURE_SPAWN) spawns++;
        if (!spawns && mine.length < cfg.minStructures) continue;
        if (room.find(FIND_HOSTILE_STRUCTURES, { filter: s => s.structureType === STRUCTURE_INVADER_CORE }).length) continue;
        if (room.find(FIND_HOSTILE_CREEPS).length) continue;
        const from = nearestByRoute(name, r => {
            const s = roomState.get(r);
            return s.activeSpawns.length > 0 && s.rcl >= cfg.spawnerMinRcl && !s.hostiles.length;
        }, cfg.maxLinearDistance);
        if (!from) continue;
        const score = spawns * 100 + mine.length - from.hops * 50;
        if (!best || score > best.score) best = { score, name, from: from.room.name, spawns, n: mine.length };
    }
    return best;
}

function planReclaim(e) {
    const best = pickReclaim(e);
    if (!best) return false;
    e.claim = { target: best.name, from: best.from, t: Game.time, reclaim: true, announced: true };
    util.log('Reclaiming ' + best.name + ' (' + best.spawns + ' spawn(s), ' + best.n + ' structures) from ' + best.from);
    Game.notify('Reclaiming lost room ' + best.name + ' from ' + best.from);
    return true;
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
    const cfg = config.expansion;
    const owned = util.ownedRooms();
    if (Game.gcl.level <= owned.length) {
        if (e.claim && util.isOwned(e.claim.target) && !(e.claim.next && e.claim.next.length)) {
            // The claim took the last slot: it is done, not dropped.
            util.log(e.claim.reclaim ? 'Reclaimed ' + e.claim.target + '; its spawn restarts the room'
                : 'Expansion ' + e.claim.target + ' claimed; helpers will build the spawn');
        } else if (e.claim) {
            util.warn('Claim of ' + claimRooms(e.claim) + ' dropped: GCL full (' + owned.length + '/' + Game.gcl.level + ')');
        }
        e.claim = null;
        // A lost room with our spawn in it stays lost until a slot frees up: say so.
        if (Game.time % 1000 === 0) {
            const lost = pickReclaim(e);
            if (lost) {
                util.warn('GCL full (' + owned.length + '/' + Game.gcl.level + '): lost room ' + lost.name + ' (' + lost.spawns +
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
            util.advanceClaim();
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
    // then lost rooms with our buildings; both bypass the gates of the automatic pick.
    if (claimNext(e, expansionOk) || planReclaim(e)) {
        wantClaimer(wants, e.claim);
        return;
    }

    if (!expansionOk) {
        e.claim = null;
        return;
    }
    if (Game.cpu.bucket < cfg.minBucket) return;

    const funders = states.filter(s => s.activeSpawns.length && s.rcl >= cfg.funderMinRcl && !s.bootstrap &&
        s.storage && (s.storage.store[RESOURCE_ENERGY] || 0) >= cfg.funderMinStorage && !s.hostiles.length);
    if (!funders.length) return;

    // Candidate rooms: exits of funders (and their exits), not owned, not bad.
    const candidates = {};
    for (let i = 0; i < funders.length; i++) {
        const first = util.exitRooms(funders[i].name);
        for (let a = 0; a < first.length; a++) {
            candidates[first[a]] = funders[i].name;
            if (cfg.maxLinearDistance >= 2) {
                const second = util.exitRooms(first[a]);
                for (let b = 0; b < second.length; b++) if (!candidates[second[b]]) candidates[second[b]] = funders[i].name;
            }
        }
    }
    const scored = [];
    const needScout = [];
    const me = util.myName();
    for (const name in candidates) {
        if (util.isOwned(name)) continue;
        if (e.abandoned[name]) continue;
        if (e.blacklist[name] && Game.time - e.blacklist[name] < 20000) continue;
        if (!roomStatusOk(name)) continue;
        const intel = e.intel[name];
        if (!intel || Game.time - intel.t > 30000) {
            needScout.push(name);
            continue;
        }
        if (!intel.ctrl || intel.owner || intel.keeper || intel.towers) continue;
        // Somebody else's reservation keeps the controller locked. Ours does not: the 2-source
        // rooms next to ours are nearly all our own remotes (five on 2026-12-20), and they
        // used to be left out like anybody's.
        const ours = intel.reserved === me;
        if (intel.reserved && !ours) continue;
        if (intel.sources < 2) continue;
        const dist = util.roomDistance(candidates[name], name);
        let adjacentOwned = 0;
        const exits = util.exitRooms(name);
        for (let i = 0; i < exits.length; i++) if (util.isOwned(exits[i])) adjacentOwned++;
        scored.push({ name, from: candidates[name], score: intel.sources * 100 - dist * 50 + adjacentOwned * 20 + (ours ? 30 : 0) });
    }

    if (needScout.length) {
        e.scoutAt = e.scoutAt || {};
        let queued = 0;
        for (let i = 0; i < needScout.length; i++) {
            const name = needScout[i];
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
    if (!scored.length) return;
    scored.sort((a, b) => b.score - a.score);
    e.claim = { target: scored[0].name, from: scored[0].from, t: Game.time, announced: true };
    util.log('Expansion target: ' + scored[0].name + ' (from ' + scored[0].from + ')');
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
    remote.plan(wants, states, record);
    planExpansion(wants, states);
    industry.planPorters(wants, states);
    power.plan(wants, states);
    keeper.plan(wants, states);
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
