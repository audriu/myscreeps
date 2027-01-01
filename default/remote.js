/**
 * Remote mining: sources in the unowned rooms next to ours, and in the rooms
 * behind a highway or another room our creeps may cross (config.remote.depth).
 *
 * Every empire pass (20 ticks) at most one new room is taken on: a neighbour
 * of an owned room with sources, a free controller and no towers, picked from
 * intel (a 1-MOVE scout fetches it when missing). The home room then keeps a
 * miner on each source, haulers sized by the walking distance, a reserver
 * (CLAIM) that doubles the sources' output, and guards against invaders and
 * invader cores. Everything is kept in Memory.empire.remotes.
 *
 * Creep behaviour lives in roles.js (remoteMiner, remoteHauler, reserver,
 * guard); spawning goes through Memory.empire.wants like every cross-room
 * request.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');
const lines = require('lines');

const CFG = config.remote;
const INVADER = 'Invader';
const ARMED = [ATTACK, RANGED_ATTACK];

function all() {
    const e = Memory.empire || (Memory.empire = {});
    return e.remotes || (e.remotes = {});
}

/** Memory of one remote room, or null when the room is not (or no longer) mined. */
function get(name) {
    const e = Memory.empire;
    return (e && e.remotes && e.remotes[name]) || null;
}

/**
 * Do our creeps stay out of this remote right now: armed strangers in it, or in the remote
 * of ours they have to cross to get there.
 */
function unsafe(r) {
    if (r.unsafe > Game.time) return true;
    const way = r.way || (r.via ? [r.via] : []);
    return way.some(n => get(n) && get(n).unsafe > Game.time);
}

/**
 * Raids by other players within config.remote.raidWindow (r.raids: the ticks they began).
 * The counter of before took every armed creep a room ever saw, NPC invaders included, and
 * was only cleared by 20,000 quiet ticks, which a mined room never has: on 2026-12-23 three
 * rooms had been given up after their sixth lone invader. Its number is dropped here.
 */
function raided(r) {
    if (!Array.isArray(r.raids)) {
        delete r.raids;
        delete r.raidAt;
        return 0;
    }
    while (r.raids.length && Game.time - r.raids[0] > CFG.raidWindow) r.raids.shift();
    if (!r.raids.length) delete r.raids;
    return r.raids ? r.raids.length : 0;
}

function drop(name, why, skip) {
    const e = Memory.empire;
    const r = e.remotes[name];
    delete e.remotes[name];
    lines.forget(name);
    e.remoteSkip = e.remoteSkip || {};
    if (skip) e.remoteSkip[name] = Game.time + skip;
    util.warn('Remote ' + name + (r ? ' (from ' + r.home + ')' : '') + ' given up: ' + why);
}

/* ------------------------------------------------------------------ */
/* Every tick: what our creeps see in the remote rooms                  */
/* ------------------------------------------------------------------ */

function watch(name, r, room) {
    // Armed creeps of anyone else: ours leave until they are gone.
    const hostiles = util.find(room, FIND_HOSTILE_CREEPS);
    let threat = null;
    for (let i = 0; i < hostiles.length; i++) {
        const h = hostiles[i];
        if (!util.hasParts(h, ARMED)) continue;
        if (!threat) threat = { n: 0, parts: 0, npc: true, ttl: 0 };
        threat.n++;
        threat.parts += util.countParts(h, ATTACK) + util.countParts(h, RANGED_ATTACK) + util.countParts(h, HEAL);
        if (!h.owner || h.owner.username !== INVADER) threat.npc = false;
        threat.ttl = Math.max(threat.ttl, h.ticksToLive || 0);
    }
    if (threat) {
        if (!(r.unsafe > Game.time)) {
            // Only another player's raids count against the room (raided): NPC invaders come
            // with the energy mined, to every remote alike.
            if (!threat.npc) (Array.isArray(r.raids) ? r.raids : (r.raids = [])).push(Game.time);
            util.warn('Remote ' + name + ': ' + threat.n + ' armed ' + (threat.npc ? 'invader(s)' : 'creep(s) of ' + hostiles[0].owner.username) +
                ', ' + threat.parts + ' parts; ' + r.home + ' pulls its creeps out');
        }
        r.threat = threat;
        // Invaders die of old age; a player's squad is checked on again after a while.
        r.unsafe = Game.time + (threat.npc ? Math.min(CREEP_LIFE_TIME, threat.ttl + 5) : CFG.playerPause);
    } else if (r.threat || r.unsafe) {
        delete r.threat;
        delete r.unsafe;
        util.log('Remote ' + name + ' is clear again');
    }
    if (Game.time % 10 !== 0) return;
    const ctrl = room.controller;
    const res = ctrl && ctrl.reservation;
    const me = util.myName();
    r.res = res && res.username === me ? Game.time + res.ticksToEnd : 0;
    // Somebody else's reservation: the engine refuses our harvest until it is gone.
    r.resBy = res && res.username !== me ? res.username : null;
    r.resEnd = r.resBy ? Game.time + res.ticksToEnd : 0;
    const cores = util.find(room, FIND_HOSTILE_STRUCTURES, 'core', s => s.structureType === STRUCTURE_INVADER_CORE);
    r.core = cores.length ? Game.time : 0;
    if (ctrl && ctrl.owner && !ctrl.my) r.owner = ctrl.owner.username;
    else delete r.owner;
}

function run() {
    const e = Memory.empire;
    if (!e || !e.remotes) return;
    for (const name in e.remotes) {
        const room = Game.rooms[name];
        if (room) watch(name, e.remotes[name], room);
    }
}

/* ------------------------------------------------------------------ */
/* Picking rooms                                                        */
/* ------------------------------------------------------------------ */

/** Share of its spawn time a room already spends on the creeps it keeps alive. */
function spawnLoad(st) {
    let ticks = 0;
    for (const role in st.creeps) {
        const list = st.creeps[role];
        for (let i = 0; i < list.length; i++) {
            const c = list[i];
            ticks += c.body.length * CREEP_SPAWN_TIME / (util.countParts(c, CLAIM) ? CREEP_CLAIM_LIFE_TIME : CREEP_LIFE_TIME);
        }
    }
    return ticks / Math.max(1, st.activeSpawns.length);
}

/** A home has to run its own economy before it takes on (another) remote. */
function eligibleHome(st) {
    return st.rcl >= CFG.minRcl && st.activeSpawns.length > 0 && !!st.storage && !st.bootstrap && !st.danger &&
        !st.downgrade && st.count('miner') >= st.sources.length && st.count('hauler') > 0;
}

function reservePairs(st) {
    if (!CFG.reserve) return 0;
    const pairs = Math.min(CFG.reserveClaims, Math.floor(st.cap / (BODYPART_COST[CLAIM] + BODYPART_COST[MOVE])));
    // One CLAIM only holds the timer where it is: not worth a creep.
    return pairs >= 2 ? pairs : 0;
}

/**
 * Walking distance from the home storage to each source: d tiles, c ticks for a loaded hauler.
 * `way`: the rooms in between, when the remote is no neighbour.
 */
function measure(st, name, intel, way) {
    const out = [];
    for (let i = 0; i < intel.src.length; i++) {
        const s = intel.src[i];
        const res = PathFinder.search(st.storage.pos, { pos: new RoomPosition(s.x, s.y, name), range: 1 }, {
            plainCost: 2,
            swampCost: 10,
            maxRooms: 2 + way.length,
            maxOps: 8000 * (1 + way.length),
            roomCallback: rn => (rn === st.name || rn === name || way.indexOf(rn) !== -1 ? util.routeMatrix(rn) : false),
        });
        if (res.incomplete || !res.path.length || res.path.length > CFG.maxDist) continue;
        const q = { id: s.id, x: s.x, y: s.y, d: res.path.length, c: Math.ceil(res.cost / 2) };
        if (config.swampByBody) {
            // The way out is walked empty, straight over swamp (util.swampCost): e tiles.
            const e = PathFinder.search(st.storage.pos, { pos: new RoomPosition(s.x, s.y, name), range: 1 }, {
                plainCost: 2, swampCost: 2, maxRooms: 2 + way.length, maxOps: 8000 * (1 + way.length),
                roomCallback: rn => (rn === st.name || rn === name || way.indexOf(rn) !== -1 ? util.routeMatrix(rn) : false),
            });
            if (!e.incomplete && e.path.length && e.path.length < q.d) q.e = e.path.length;
        }
        out.push(q);
    }
    return out;
}

/**
 * May our creeps walk through this room on their way to a remote two rooms out: a highway,
 * a room of ours, a remote of ours, or a room known to be nobody's and unguarded. Never a
 * keeper room or an avoided one.
 */
function passable(name, remotes, intel) {
    if (util.closed(name) || util.isKeeperRoom(name)) return false;
    if (util.isHighway(name) || util.isOwned(name) || remotes[name]) return true;
    const i = intel[name];
    return !!i && Game.time - i.t < 100000 && !i.owner && !i.towers && !i.core && !i.armed;
}

/** The room in between was claimed by somebody, or put on the avoid list: no way through any more. */
function closed(name, intel) {
    if (util.closed(name)) return true;
    const i = intel[name];
    return !!i && !!i.owner && i.owner !== util.myName();
}

/**
 * Rooms a home could mine: its neighbours, and (config.remote.depth 2) the rooms behind a
 * neighbour it may walk through. [{ name, via }], via null for a neighbour.
 */
function candidates(st, remotes, intel) {
    const out = [];
    const seen = { [st.name]: true };
    let front = [{ name: st.name, way: [] }];
    for (let d = 1; d <= Math.max(1, CFG.depth); d++) {
        const next = [];
        for (let i = 0; i < front.length; i++) {
            if (d > 1 && !passable(front[i].name, remotes, intel)) continue;
            const way = d > 1 ? front[i].way.concat(front[i].name) : [];
            const exits = util.exitRooms(front[i].name);
            for (let j = 0; j < exits.length; j++) {
                if (seen[exits[j]]) continue;
                seen[exits[j]] = true;
                const c = { name: exits[j], via: way.length ? way[way.length - 1] : null, way };
                out.push(c);
                next.push(c);
            }
        }
        front = next;
    }
    return out;
}

/** The measured ways to a room's sources, kept for 20000 ticks; undefined while this pass has measured enough. */
function measured(st, name, intel, way, pass) {
    const h = util.heap.remoteWays || (util.heap.remoteWays = {});
    const key = st.name + '>' + name + '>' + way.join();
    const hit = h[key];
    if (hit && Game.time - hit.t < 20000) return hit.src;
    if (pass.n >= 3) return undefined;
    pass.n++;
    h[key] = { t: Game.time, src: measure(st, name, intel, way) };
    return h[key].src;
}

/**
 * Energy a tick a room brings once its creeps are paid, and the body parts they have: { net, parts }.
 * A miner (12 parts) and its container for every source, the haulers' CARRY and MOVE, the reserver.
 */
function worth(st, src) {
    const pairs = reservePairs(st);
    const rate = pairs ? 10 : 5;
    let net = pairs ? -1.35 : 0;
    let parts = pairs ? pairs * 5 : 0;
    for (let i = 0; i < src.length; i++) {
        const carry = (src[i].c + (src[i].e || src[i].d)) * rate / CARRY_CAPACITY * 1.25;
        net += rate - carry * 100 / CREEP_LIFE_TIME - 1.2;
        parts += carry * 2 + 12;
    }
    return { net, parts };
}

/** CARRY parts that keep up with these sources at `rate` energy per tick each. */
function carryNeeded(src, rate) {
    let need = 0;
    for (let i = 0; i < src.length; i++) need += (src[i].c + (src[i].e || src[i].d)) * rate / CARRY_CAPACITY;
    return Math.ceil(need * 1.25) + 1;
}

function wantScout(wants, e, home, name) {
    e.remoteScout = e.remoteScout || {};
    const at = e.remoteScout[name];
    if (!at) e.remoteScout[name] = Game.time;
    else if (Game.time - at > 600) {
        // No word after 600 ticks (the scout died, or cannot get there): leave the room alone for a while.
        delete e.remoteScout[name];
        e.remoteSkip[name] = Game.time + 5000;
        return;
    }
    wants.push({ role: 'scout', spawnIn: home, home, count: 1, priority: 110, memory: { targetRoom: name } });
}

function adopt(wants, states, perHome, busy, record) {
    const e = Memory.empire;
    const remotes = e.remotes;
    const me = util.myName();
    const skip = e.remoteSkip || (e.remoteSkip = {});
    for (const key in skip) if (!(skip[key] > Game.time)) delete skip[key];
    const scoutFor = {};
    const pass = { n: 0 };
    let best = null;
    // Homes that can take on a room now. A room next to a home that still has a place for it
    // (busy with its last one or not) is left to that home: nobody two rooms away takes it.
    const homes = [];
    const nextTo = {};
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (!eligibleHome(st)) continue;
        if ((perHome[st.name] || 0) >= CFG.perRoom + (st.activeSpawns.length > 1 ? 1 : 0)) continue;
        const exits = util.exitRooms(st.name);
        for (let j = 0; j < exits.length; j++) nextTo[exits[j]] = true;
        if (!busy[st.name]) homes.push(st);
    }
    for (let i = 0; i < homes.length; i++) {
        const st = homes[i];
        const list = candidates(st, remotes, e.intel);
        for (let j = 0; j < list.length; j++) {
            const name = list[j].name;
            const via = list[j].via;
            const way = list[j].way;
            if (remotes[name] || util.isOwned(name) || util.isAvoided(name) || util.isHighway(name) || util.isKeeperRoom(name)) continue;
            // (name|home: too far from this home, another one may still be near enough.)
            if (skip[name] > Game.time || skip[name + '|' + st.name] > Game.time || (via && nextTo[name])) continue;
            if (Game.rooms[name]) record(Game.rooms[name], true);
            const intel = e.intel[name];
            // Somebody's base (seen at any time): no scout needs to die there to confirm it.
            if (intel && intel.owner && Game.time - intel.t < 100000) {
                skip[name] = Game.time + 20000;
                continue;
            }
            if (!intel || !intel.src || Game.time - intel.t > CFG.intelTtl) {
                if (!scoutFor[st.name]) scoutFor[st.name] = name;
                continue;
            }
            delete (e.remoteScout || {})[name];
            if (!intel.ctrl || !intel.sources || intel.owner || (intel.towers || 0) > (intel.core ? 1 : 0)) {
                skip[name] = Game.time + 20000;
                continue;
            }
            if ((intel.reserved && intel.reserved !== me && intel.reserved !== INVADER) || intel.armed) {
                skip[name] = Game.time + 3000;
                continue;
            }
            // What it brings for the spawn time it takes: the nearest rooms come first that way. A room held by an
            // invader core has to be cleared before it pays.
            const src = measured(st, name, intel, way, pass);
            if (!src) {
                pass.more = true;
                continue;
            }
            const w = src.length ? worth(st, src) : null;
            if (!w || w.net < 1) {
                skip[name + '|' + st.name] = Game.time + 20000;
                continue;
            }
            const score = w.net / w.parts * (intel.reserved === INVADER || intel.core ? 0.6 : 1) / (1 + 0.1 * (perHome[st.name] || 0));
            if (!best || score > best.score) best = { score, name, st, intel, via, way };
        }
    }
    for (const home in scoutFor) wantScout(wants, e, home, scoutFor[home]);
    // Not before every room in reach has been measured: the best one may be among them.
    if (!best || pass.more) return;

    const st = best.st;
    const name = best.name;
    const src = measure(st, name, best.intel, best.way);
    if (!src.length) {
        // Too far from this home. Two rooms out another home may be nearer: only this pair is set aside.
        skip[best.via ? name + '|' + st.name : name] = Game.time + 20000;
        util.log('Remote ' + name + ': no source within ' + CFG.maxDist + ' tiles of ' + st.name + (best.via ? ' through ' + best.via : '') + '; skipped');
        return;
    }
    // Spawn time: a miner per source, the haulers, the reserver.
    const pairs = reservePairs(st);
    const parts = src.length * 12 + carryNeeded(src, pairs ? 10 : 5) * 2;
    const extra = (parts * CREEP_SPAWN_TIME / CREEP_LIFE_TIME + pairs * 2 * CREEP_SPAWN_TIME / CREEP_CLAIM_LIFE_TIME) / st.activeSpawns.length;
    const load = spawnLoad(st);
    if (load + extra > CFG.maxSpawnLoad) {
        skip[name + '|' + st.name] = Game.time + 2000;
        return;
    }
    const r = remotes[name] = { home: st.name, t: Game.time, src };
    if (best.via) r.via = best.via;
    if (best.way.length > 1) r.way = best.way;
    if (best.intel.cx != null) {
        r.cx = best.intel.cx;
        r.cy = best.intel.cy;
    }
    if (best.intel.core) r.core = Game.time;
    if (best.intel.reserved && best.intel.reserved !== me) {
        r.resBy = best.intel.reserved;
        r.resEnd = best.intel.t + (best.intel.resTicks || 0);
    }
    util.log('Remote ' + name + ' taken on by ' + st.name + (r.via ? ' through ' + r.via : '') + ': ' + src.length + ' source(s) at ' + src.map(s => s.d).join('/') +
        ' tiles, spawn load ' + load.toFixed(2) + ' + ' + extra.toFixed(2) + (r.core ? ', invader core to clear first' : ''));
}

/* ------------------------------------------------------------------ */
/* Spawn requests                                                       */
/* ------------------------------------------------------------------ */

function addWants(wants, name, r, st) {
    const index = roomState.creepIndex().byHome[r.home] || {};
    const want = (role, count, priority, memory, match, extra) => wants.push(Object.assign({
        role, spawnIn: r.home, home: r.home, count, priority, memory, match, minBucket: CFG.pauseBucket,
    }, extra || {}));

    // Guards: invaders we can beat, or a core to knock down (it does not fight back).
    const beatable = r.unsafe > Game.time && r.threat && r.threat.npc && r.threat.parts <= CFG.guardMaxParts;
    if (beatable || r.core) {
        want('guard', beatable && r.threat.n > 2 ? 2 : 1, 560, { remote: name }, { remote: name }, { lead: 50 });
    }
    if (unsafe(r)) return;

    const blocked = !!r.resBy;
    if (!blocked) {
        for (let i = 0; i < r.src.length; i++) {
            const s = r.src[i];
            // The replacement leaves early enough to arrive as the old miner dies.
            want('remoteMiner', 1, 540, { remote: name, sourceId: s.id }, { sourceId: s.id }, { lead: Math.ceil(s.c * 1.4) + 60, energyCap: 900 });
        }
        const miners = (index.remoteMiner || []).filter(c => c.memory.remote === name);
        if (miners.length) {
            const pairs = reservePairs(st);
            const need = carryNeeded(r.src, pairs || r.res > Game.time ? 10 : 5);
            const maxPer = Math.min(25, Math.floor(st.cap / 100));
            const count = Math.ceil(need / maxPer);
            if (config.lines.enabled && st.cap >= 1300 && st.rcl >= (config.lines.fromLevel || 0)) {
                const targets = r.src.map(s => {
                    const seen = Game.getObjectById(s.id);
                    return seen ? seen.pos : null;
                });
                lines.tend(name, st, targets, [st.name].concat(r.way || (r.via ? [r.via] : []), [name]));
                const road = lines.ready(name);
                const rate = pairs || r.res > Game.time ? 10 : 5;
                // CARRY for the round trips, on the road or over open ground, and ten ticks at the ends.
                let carry = 0;
                for (let i = 0; i < r.src.length; i++) carry += ((road ? 2 * lines.length(name, i) : r.src[i].c + (r.src[i].e || r.src[i].d)) + 10) * rate / CARRY_CAPACITY;
                carry *= config.lines.spare;
                const most = road ? 2 * util.clamp(Math.floor((st.cap - 250) / 150), 1, 15) : util.clamp(Math.floor((st.cap - 300) / 100), 1, 23);
                const n = Math.max(1, Math.ceil(carry / most - 0.15));
                const each = Math.min(most, Math.ceil(carry / n));
                want('remoteHauler', n, 530, { remote: name }, { remote: name },
                    { lead: 90, energyCap: road ? 250 + 150 * Math.ceil(each / 2) : 300 + 100 * each, bodyKey: road ? 'roadHauler' : 'pavingHauler' });
            } else want('remoteHauler', count, 530, { remote: name }, { remote: name },
                { lead: 120, energyCap: Math.ceil(need / count) * 100, bodyKey: 'courier' });
        }
    }
    // Reserver: tops our reservation up, or wears somebody else's (an invader core's) down.
    const pairs = reservePairs(st);
    if (pairs && !r.core && r.cx != null && (blocked || (r.res || 0) - Game.time < CFG.reserveBelow)) {
        want('reserver', 1, 520, { remote: name }, { remote: name }, { lead: 50, energyCap: pairs * 650 });
    }
}

/**
 * Empire pass: drop remotes that stopped making sense, take on at most one
 * new room, and ask the homes for the creeps each remote needs.
 * record(room, force) stores intel for a visible room (empire.record).
 */
function plan(wants, states, record) {
    const e = Memory.empire;
    const remotes = all();
    if (!CFG.enabled) {
        for (const name in remotes) drop(name, 'remote mining is switched off');
        return;
    }
    const me = util.myName();
    const byName = {};
    for (let i = 0; i < states.length; i++) byName[states[i].name] = states[i];
    const perHome = {};
    const busy = {};
    // The first pass with the raid rule of today: the rooms the old counter set aside are looked at again.
    for (const name in remotes) {
        if (typeof remotes[name].raids !== 'number') continue;
        e.remoteSkip = {};
        break;
    }
    for (const name in remotes) {
        const r = remotes[name];
        const st = byName[r.home];
        const raids = raided(r);
        // A reservation seen long ago has run out by now.
        if (r.resBy && r.resEnd && Game.time > r.resEnd && !Game.rooms[name]) r.resBy = null;
        let why = null;
        if (!st || !st.activeSpawns.length || (st.rcl < CFG.minRcl && !require('praise').climbing(r.home))) why = 'home ' + r.home + ' cannot support it';
        else if (util.isOwned(name)) why = 'the room is ours now';
        else if (util.isAvoided(name)) why = 'the room is on the avoid list';
        else if ((r.way || (r.via ? [r.via] : [])).some(n => !util.isOwned(n) && closed(n, e.intel))) why = 'the way through ' + (r.way || [r.via]).join(', ') + ' is closed';
        else if (r.owner) why = 'claimed by ' + r.owner;
        else if (r.resBy && r.resBy !== INVADER && r.resBy !== me) why = 'reserved by ' + r.resBy;
        else if (raids >= CFG.maxRaids) why = raids + ' raids by other players within ' + CFG.raidWindow + ' ticks';
        if (why) {
            drop(name, why, 20000);
            continue;
        }
        perHome[r.home] = (perHome[r.home] || 0) + 1;
        // One at a time: the last one has to be staffed before the next is added.
        if (Game.time - r.t < 600) busy[r.home] = true;
    }
    const war = Memory.war && Memory.war.muster;
    if (!war && Game.cpu.bucket >= CFG.minBucket) adopt(wants, states, perHome, busy, record);
    for (const name in remotes) addWants(wants, name, remotes[name], byName[remotes[name].home]);
}

/** WORK parts of upgrading the remote income of a home pays for (4 per source, 8 once reserved). */
function income(homeName) {
    return util.cache('remoteIncome|' + homeName, () => {
        const list = (roomState.creepIndex().byHome[homeName] || {}).remoteMiner || [];
        let w = 0;
        for (let i = 0; i < list.length; i++) {
            const c = list[i];
            const r = get(c.memory.remote);
            if (c.spawning || !r || unsafe(r) || r.resBy) continue;
            w += r.res > Game.time ? 8 : 4;
        }
        return w;
    });
}

/**
 * What a hauler needs to know about a remote room, shaped like the room state
 * of an owned room so the shared energy pick-up code works there too.
 */
function view(room) {
    return util.cache('remoteView|' + room.name, () => {
        const boxes = util.find(room, FIND_STRUCTURES, 'box', s => s.structureType === STRUCTURE_CONTAINER);
        const sources = util.find(room, FIND_SOURCES).map(s => {
            let container = null;
            for (let i = 0; i < boxes.length; i++) if (boxes[i].pos.isNearTo(s)) container = boxes[i];
            return { id: s.id, source: s, pos: s.pos, container };
        });
        return {
            name: room.name,
            sources,
            dropped: util.find(room, FIND_DROPPED_RESOURCES, 'e', r => r.resourceType === RESOURCE_ENERGY && r.amount >= 30),
            tombstones: util.find(room, FIND_TOMBSTONES, 'e', t => (t.store[RESOURCE_ENERGY] || 0) > 0),
            ruins: util.find(room, FIND_RUINS, 'e', x => (x.store[RESOURCE_ENERGY] || 0) > 0),
            lootEnergy: [],
            links: [],
            storage: null,
            terminal: null,
            storageLink: null,
            ctrlContainer: null,
        };
    });
}

/** Remote rooms being mined right now (for the console summary). */
function count() {
    const e = Memory.empire;
    return e && e.remotes ? Object.keys(e.remotes).length : 0;
}

module.exports = { get, run, plan, income, view, count, spawnLoad, unsafe };
