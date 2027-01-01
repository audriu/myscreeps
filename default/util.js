/**
 * Shared helpers: per-tick caches, movement, room math, logging.
 * Screeps globals (Game, Memory, constants) are ambient.
 */
const config = require('config');

// Heap storage survives between ticks (until a global reset) and is not serialised.
const heap = global.__heap = global.__heap || {
    cache: { time: -1, data: {} },
    lastPos: {},
    prevPos: {},
    stuck: {},
    noPath: {},
    idleAt: {},
    parked: {},
    terrain: {},
    rooms: {},
};
// Route planning (see travel): room routes, per-creep exit tiles, room edges that
// turned out to be walled off, walkability matrices.
heap.routes = heap.routes || {};
heap.way = heap.way || {};
heap.badEdges = heap.badEdges || {};
heap.routeMatrix = heap.routeMatrix || {};

function cache(key, fn) {
    const c = heap.cache;
    if (c.time !== Game.time) {
        c.time = Game.time;
        c.data = {};
    }
    if (!(key in c.data)) c.data[key] = fn();
    return c.data[key];
}

/** room.find wrapped in the per-tick cache; `tag` must identify the filter. */
function find(room, type, tag, filter) {
    return cache(room.name + '|' + type + '|' + (tag || ''), () =>
        filter ? room.find(type, { filter }) : room.find(type));
}

/** All structures in a room grouped by type (per-tick cache). */
function structuresByType(room) {
    return cache(room.name + '|byType', () => {
        const out = {};
        const all = room.find(FIND_STRUCTURES);
        for (let i = 0; i < all.length; i++) {
            const s = all[i];
            (out[s.structureType] || (out[s.structureType] = [])).push(s);
        }
        return out;
    });
}

function roomHeap(name) {
    return heap.rooms[name] || (heap.rooms[name] = {});
}

function terrain(roomName) {
    return heap.terrain[roomName] || (heap.terrain[roomName] = Game.map.getRoomTerrain(roomName));
}

function isWall(roomName, x, y) {
    return terrain(roomName).get(x, y) === TERRAIN_MASK_WALL;
}

const BLOCKING = {};
for (let i = 0; i < OBSTACLE_OBJECT_TYPES.length; i++) BLOCKING[OBSTACLE_OBJECT_TYPES[i]] = true;

function isBlockingStructure(s) {
    if (s.structureType === STRUCTURE_RAMPART) return !(s.my || s.isPublic);
    return !!BLOCKING[s.structureType];
}

function isBlockingType(type) {
    return !!BLOCKING[type];
}

function log(msg) {
    console.log('[' + Game.time + '] ' + msg);
}

/**
 * A coloured line. Since 2026-01 console.log shows markup as text and only console.logUnsafe
 * renders it, so the text itself (names of other players' creeps and rooms may be in it) is
 * escaped first.
 */
function coloured(colour, msg) {
    const line = '[' + Game.time + '] ' + msg;
    if (typeof console.logUnsafe !== 'function') {
        console.log('<span style="color:' + colour + '">' + line + '</span>');
        return;
    }
    console.logUnsafe('<span style="color:' + colour + '">' + line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</span>');
}

function warn(msg) {
    coloured('#ffaa00', msg);
}

function error(msg) {
    coloured('#ff5555', msg);
}

function say(creep, text) {
    if (config.say) creep.say(text);
}

function hashString(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return Math.abs(h);
}

function bodyCost(body) {
    let c = 0;
    for (let i = 0; i < body.length; i++) c += BODYPART_COST[body[i]];
    return c;
}

function countParts(creep, type) {
    let n = 0;
    const body = creep.body;
    for (let i = 0; i < body.length; i++) if (body[i].type === type) n++;
    return n;
}

function hasParts(creep, types) {
    const body = creep.body;
    for (let i = 0; i < body.length; i++) {
        if (types.indexOf(body[i].type) !== -1 && body[i].hits > 0) return true;
    }
    return false;
}

/** Our account name (read off any spawn or owned controller, then remembered). */
function myName() {
    if (heap.myName) return heap.myName;
    for (const n in Game.spawns) return (heap.myName = Game.spawns[n].owner.username);
    for (const n in Game.rooms) {
        const c = Game.rooms[n].controller;
        if (c && c.my && c.owner) return (heap.myName = c.owner.username);
    }
    return null;
}

/** Is this room owned by me (controller mine)? Works without vision via Memory. */
function isOwned(roomName) {
    const room = Game.rooms[roomName];
    return !!(room && room.controller && room.controller.my);
}

function ownedRooms() {
    return cache('ownedRooms', () => {
        const out = [];
        for (const name in Game.rooms) {
            const room = Game.rooms[name];
            if (room.controller && room.controller.my) out.push(room);
        }
        out.sort((a, b) => (a.name < b.name ? -1 : 1));
        return out;
    });
}

function roomDistance(a, b) {
    return Game.map.getRoomLinearDistance(a, b);
}

function nearestOwnedRoom(roomName, pred) {
    let best = null;
    let bestD = Infinity;
    const rooms = ownedRooms();
    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        if (pred && !pred(r)) continue;
        const d = roomDistance(r.name, roomName);
        if (d < bestD) {
            bestD = d;
            best = r;
        }
    }
    return best;
}

/** Orthogonal neighbours that actually have exits. */
function exitRooms(roomName) {
    const exits = Game.map.describeExits(roomName);
    const out = [];
    for (const dir in exits) out.push(exits[dir]);
    return out;
}

/** TEMPORARY: rooms from config.avoidRooms (or the Memory.avoidRooms override) are off limits. */
function avoidedRooms() {
    const list = Array.isArray(Memory.avoidRooms) ? Memory.avoidRooms : config.avoidRooms;
    return list || [];
}

/** Off limits also for walking through (Memory.transitRooms: avoided, but the way may lead through them). */
function closed(roomName) {
    return isAvoided(roomName) && !(Array.isArray(Memory.transitRooms) && Memory.transitRooms.indexOf(roomName) !== -1);
}

function isAvoided(roomName) {
    return avoidedRooms().indexOf(roomName) !== -1;
}

/**
 * Memory.empire.claim.target may be one room or a list of rooms. A list is
 * unpacked into target (the room being claimed now) and next (the rest, in
 * order); an empty list drops the claim.
 */
function unpackClaim() {
    const e = Memory.empire;
    const c = e && e.claim;
    if (!c || !Array.isArray(c.target)) return;
    c.next = c.target.slice(1).concat(c.next || []);
    c.target = c.target[0];
    if (!c.target) e.claim = null;
}

/**
 * The current claim target is done (claimed or given up): move on to the next
 * room of the list, skipping owned and avoided ones, and restart the timeout.
 * Clears the claim when no room is left. Returns the new target or null.
 */
function advanceClaim() {
    unpackClaim();
    const e = Memory.empire;
    const c = e && e.claim;
    if (!c) return null;
    while (c.next && c.next.length) {
        const name = c.next.shift();
        if (isOwned(name) || isAvoided(name)) continue;
        c.target = name;
        c.t = Game.time;
        log('Claim moves on to ' + name + (c.next.length ? ' (' + c.next.length + ' more after it)' : ''));
        return name;
    }
    e.claim = null;
    return null;
}

/** Cost matrix with every tile impassable: makes PathFinder route around a room. */
function blockedMatrix() {
    if (heap.blockedMatrix) return heap.blockedMatrix;
    const m = new PathFinder.CostMatrix();
    for (let x = 0; x < 50; x++) for (let y = 0; y < 50; y++) m.set(x, y, 255);
    return (heap.blockedMatrix = m);
}

function roomCoords(name) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return null;
    return { x: Number(m[2]), y: Number(m[4]) };
}

function isHighway(name) {
    const c = roomCoords(name);
    return !!c && (c.x % 10 === 0 || c.y % 10 === 0);
}

function isKeeperRoom(name) {
    const c = roomCoords(name);
    if (!c) return false;
    const mx = c.x % 10;
    const my = c.y % 10;
    return mx >= 4 && mx <= 6 && my >= 4 && my <= 6;
}

const KEEPER_COST = 30;     // path cost of a tile a source keeper reaches
const KEEPER_REACH = 4;     // ... which is this far from its lair and from what it guards
const KEEPER_LIVE = 150;    // ... and of a tile within three of a keeper that is alive right now

/** Where the keepers of a room are found: its lairs, and each source or mineral with a lair near it. */
function keeperCentres(intel) {
    const lairs = (intel && intel.lairs) || [];
    const centres = lairs.slice();
    const guarded = ((intel && intel.src) || []).map(s => [s.x, s.y]);
    if (intel && intel.min) guarded.push([intel.min.x, intel.min.y]);
    for (let i = 0; i < guarded.length; i++) {
        const g = guarded[i];
        if (lairs.some(l => Math.max(Math.abs(l[0] - g[0]), Math.abs(l[1] - g[1])) <= 6)) centres.push(g);
    }
    return centres;
}

/**
 * The tiles of a keeper room its keepers reach, from what the scouts recorded: four around
 * every lair and around the source or mineral it guards (a keeper stands beside that, hits
 * what is next to it and shoots three tiles). Null for any other room, or one never seen.
 */
function keeperTiles(roomName) {
    if (!isKeeperRoom(roomName)) return null;
    const e = Memory.empire;
    const intel = e && e.intel && e.intel[roomName];
    if (!intel || !intel.lairs || !intel.lairs.length) return null;
    const cache = heap.keeperTiles || (heap.keeperTiles = {});
    const hit = cache[roomName];
    if (hit && hit.t === intel.t) return hit.tiles;
    const centres = keeperCentres(intel);
    const seen = {};
    const tiles = [];
    for (let i = 0; i < centres.length; i++) {
        for (let x = centres[i][0] - KEEPER_REACH; x <= centres[i][0] + KEEPER_REACH; x++) {
            for (let y = centres[i][1] - KEEPER_REACH; y <= centres[i][1] + KEEPER_REACH; y++) {
                if (x < 0 || x > 49 || y < 0 || y > 49 || seen[x * 50 + y] || isWall(roomName, x, y)) continue;
                seen[x * 50 + y] = true;
                tiles.push(x, y);
            }
        }
    }
    cache[roomName] = { t: intel.t, tiles };
    return tiles;
}

/**
 * Paths through a keeper room keep out of the keepers' reach where there is another way
 * (a cost, not a wall: a creep sent to a lair still gets there). Never set on a wall, which
 * a cost would open to the path search.
 */
function shunKeepers(roomName, matrix) {
    const tiles = keeperTiles(roomName);
    if (!tiles) return;
    for (let i = 0; i < tiles.length; i += 2) {
        if (matrix.get(tiles[i], tiles[i + 1]) < KEEPER_COST) matrix.set(tiles[i], tiles[i + 1], KEEPER_COST);
    }
    // On the way from place to place in the room nobody steps on its edge: he would stand in the next room then
    // (around the keepers' reach the way led along the edge, and beyond it stood a stronghold).
    if (roomName === heap.pathingFrom && roomName === heap.pathingTo) {
        for (let i = 0; i < 50; i++) {
            matrix.set(i, 0, 255);
            matrix.set(i, 49, 255);
            matrix.set(0, i, 255);
            matrix.set(49, i, 255);
        }
    }
    const room = Game.rooms[roomName];
    if (!room) return;
    const alive = find(room, FIND_HOSTILE_CREEPS, 'keepers', c => !!c.owner && c.owner.username === 'Source Keeper');
    for (let i = 0; i < alive.length; i++) {
        const p = alive[i].pos;
        for (let x = Math.max(0, p.x - 3); x <= Math.min(49, p.x + 3); x++) {
            for (let y = Math.max(0, p.y - 3); y <= Math.min(49, p.y + 3); y++) {
                if (matrix.get(x, y) < KEEPER_LIVE && !isWall(roomName, x, y)) matrix.set(x, y, KEEPER_LIVE);
            }
        }
    }
}

/** Creeps that stay put for a long time (miners on containers) register here every tick. */
function park(creep) {
    const r = heap.parked[creep.room.name] || (heap.parked[creep.room.name] = {});
    r[creep.pos.x + ':' + creep.pos.y] = Game.time;
}

/**
 * Cost matrix callback: avoided rooms are impassable (unless the creep is
 * already inside one and has to walk out), recently parked creeps too.
 */
function parkedCallback(roomName, matrix) {
    if (closed(roomName) && roomName !== heap.pathingFrom && roomName !== heap.pathingTo) return blockedMatrix();
    if (heap.pathingAvoid === roomName && roomName !== heap.pathingFrom) return blockedMatrix();
    shunKeepers(roomName, matrix);
    const r = heap.parked[roomName];
    if (!r) return;
    for (const key in r) {
        if (Game.time - r[key] > 1) {
            delete r[key];
            continue;
        }
        const i = key.indexOf(':');
        matrix.set(+key.slice(0, i), +key.slice(i + 1), 255);
    }
}

/**
 * For a way that stays inside the room: its edge tiles are closed, all but the one it leads to (`open`). The game's
 * search takes them for ordinary tiles, but a creep that ends its tick on one is carried into the next room: where
 * swamp lies beside a plain edge the shortest way runs over them, and creeps were thrown back and forth until they died.
 */
function insideCallback(open) {
    return (roomName, matrix) => {
        const r = parkedCallback(roomName, matrix);
        if (r) return r;
        const x = open && open.roomName === roomName ? open.x : -1;
        const y = x === -1 ? -1 : open.y;
        for (let i = 0; i < 50; i++) {
            if (!(x === i && y === 0)) matrix.set(i, 0, 255);
            if (!(x === i && y === 49)) matrix.set(i, 49, 255);
            if (!(x === 0 && y === i)) matrix.set(0, i, 255);
            if (!(x === 49 && y === i)) matrix.set(49, i, 255);
        }
    };
}

const ROUTE_TTL = 100;      // ticks a room route is shared by every creep making the trip
const WAY_TTL = 150;        // ticks a creep keeps the exit tile it was given
const BAD_EDGE_TTL = 300;   // ticks a walled-off room edge stays out of the routes
const LOOKAHEAD = 3;        // rooms of the route planned through to pick the exit tile
const PLANS_PER_TICK = 20;  // exit-tile plans (one path search each) allowed per tick

/** Does the intel show another player's room with towers (or an invader core) here? */
function defended(name) {
    const e = Memory.empire;
    const intel = e && e.intel && e.intel[name];
    if (!intel) return false;
    return !!(intel.core || (intel.owner && intel.owner !== myName() && intel.towers));
}

/** A stronghold (an invader core with its towers): whatever crosses the room is shot, 245 haulers in one run of the mines. */
function stronghold(name) {
    const e = Memory.empire;
    const intel = e && e.intel && e.intel[name];
    return !!(intel && intel.core && (intel.towers || isKeeperRoom(name)));
}

/**
 * Rooms to cross from one room to another (Game.map.findRoute), or null.
 * Highways and our own rooms are preferred, keeper rooms cost extra; avoided
 * rooms (other than the two ends) and edges found walled off are left out.
 * `via`: a room the route has to pass (when there is a way through it).
 */
function routeKey(from, to, avoid, safe) {
    return from + '>' + to + '|' + (avoid || '') + (safe ? '|safe' : '');
}

function roomRoute(from, to, avoid, safe, via) {
    // By way of a given room (a remote two rooms out is reached the way it was measured,
    // not through whichever neighbour the map makes cheapest).
    if (via && via !== from && via !== to) {
        const a = roomRoute(from, via, avoid, safe);
        const b = a && roomRoute(via, to, avoid, safe);
        if (b) return a.concat(b);
    }
    const key = routeKey(from, to, avoid, safe);
    const hit = heap.routes[key];
    if (hit && Game.time - hit.t < ROUTE_TTL) return hit.route;
    const res = Game.map.findRoute(from, to, {
        routeCallback: (name, fromName) => {
            if (name !== to && name !== from && (name === avoid || closed(name))) return Infinity;
            if (safe && name !== to && name !== from && defended(name)) return Infinity;
            if (name !== to && name !== from && stronghold(name)) return Infinity;
            const bad = heap.badEdges[fromName + '>' + name];
            if (bad != null && Game.time - bad < BAD_EDGE_TTL) return Infinity;
            if (isHighway(name) || isOwned(name)) return 1;
            return isKeeperRoom(name) ? 5 : config.colony.roomCost || 2.5;
        },
    });
    const route = Array.isArray(res) && res.length ? res : null;
    // The caches only grow: start over now and then.
    if ((heap.routesN = (heap.routesN || 0) + 1) > 2000) {
        heap.routes = {};
        heap.badEdges = {};
        heap.routesN = 0;
    }
    heap.routes[key] = { t: Game.time, route };
    return route;
}

/**
 * Walkability for route planning: roads cheap, structures that block walking
 * impassable; with `self`, every other creep is an obstacle too. Rooms without
 * vision are planned on terrain alone (undefined), a keeper room on its terrain and
 * what its keepers reach.
 */
function routeMatrix(roomName, self) {
    const room = Game.rooms[roomName];
    if (!room) {
        if (!keeperTiles(roomName)) return undefined;
        const blind = heap.keeperMatrix || (heap.keeperMatrix = {});
        if (!blind[roomName] || Game.time - blind[roomName].t >= 1000) {
            const m = new PathFinder.CostMatrix();
            shunKeepers(roomName, m);
            blind[roomName] = { t: Game.time, m };
        }
        return blind[roomName].m;
    }
    let hit = heap.routeMatrix[roomName];
    if (!hit || Game.time - hit.t >= 50) {
        const m = new PathFinder.CostMatrix();
        const structs = room.find(FIND_STRUCTURES);
        for (let i = 0; i < structs.length; i++) {
            const st = structs[i];
            if (isBlockingStructure(st)) m.set(st.pos.x, st.pos.y, 255);
            else if (st.structureType === STRUCTURE_ROAD && m.get(st.pos.x, st.pos.y) !== 255) m.set(st.pos.x, st.pos.y, 1);
        }
        shunKeepers(roomName, m);
        hit = heap.routeMatrix[roomName] = { t: Game.time, m };
    }
    if (!self) return hit.m;
    const m = hit.m.clone();
    const creeps = room.find(FIND_CREEPS);
    for (let i = 0; i < creeps.length; i++) {
        if (creeps[i].id !== self.id) m.set(creeps[i].pos.x, creeps[i].pos.y, 255);
    }
    return m;
}

/**
 * Plan through the first `look` rooms of a route. Returns { exit, ops }: exit is
 * the tile where that path leaves the origin room (the origin itself when it
 * already stands on it), or null when no way out toward the route was found;
 * ops is how much ground the search covered.
 */
/**
 * What a tile of swamp costs this creep when a plain one costs 2, by the ticks it takes on either: 10 for a body of a
 * MOVE a part, 2 for one that swamp does not slow: a claimer with five MOVEs, a scout, a hauler with nothing in it
 * (an empty CARRY weighs nothing).
 */
function swampCost(creep) {
    if (!config.swampByBody || !creep.body) return 10;
    const all = heap.weights || (heap.weights = {});
    let b = all[creep.name];
    if (!b || b.hits !== creep.hits) {
        b = all[creep.name] = { hits: creep.hits, move: 0, solid: 0 };
        for (let i = 0; i < creep.body.length; i++) {
            const p = creep.body[i];
            if (p.type === MOVE) b.move += p.hits > 0 ? 1 : 0;
            else if (p.type !== CARRY) b.solid++;
        }
    }
    if (!b.move) return 10;
    const weight = b.solid + Math.ceil(creep.store.getUsedCapacity() / CARRY_CAPACITY);
    const plain = Math.max(1, Math.ceil(weight / b.move));
    const swamp = Math.max(1, Math.ceil(5 * weight / b.move));
    return Math.max(2, Math.min(10, Math.round(2 * swamp / plain)));
}

function planExit(origin, pos, range, route, look, self, swamp) {
    const from = origin.roomName;
    const n = Math.min(route.length, look);
    const allowed = {};
    allowed[from] = true;
    for (let i = 0; i < n; i++) allowed[route[i].room] = true;
    const last = route[n - 1].room;
    // Mid-route the goal is simply "well inside that room".
    const goal = last === pos.roomName ? { pos, range: Math.max(1, range) } : { pos: roomCenter(last), range: 22 };
    const res = PathFinder.search(origin, goal, {
        roomCallback: name => (allowed[name] ? routeMatrix(name, name === from ? self : null) : false),
        plainCost: 2,
        swampCost: swamp || 10,
        maxRooms: n + 1,
        maxOps: 4000 * (n + 1),
    });
    let prev = origin;
    for (let i = 0; i < res.path.length; i++) {
        if (res.path[i].roomName !== from) return { exit: prev, ops: res.ops, path: res.path };
        prev = res.path[i];
    }
    return { exit: null, ops: res.ops };
}

/**
 * The exit tile of the creep's room to walk to on the way to `pos` in another
 * room; null when there is no route (the caller falls back to plain moveTo),
 * undefined when the plan has to wait for the next tick.
 *
 * The game's own path search covers 16 rooms at most and, when it runs out,
 * walks the creep to the tile nearest the target: on a long trip that is the
 * corner of a dead-end room, where the creep then sits. So trips are planned
 * on the room map first and walked one exit at a time. An edge the route
 * crosses but no path does is remembered and routed around.
 */
function exitWaypoint(creep, pos, range, avoid, replan, safe, via) {
    const from = creep.pos.roomName;
    const dest = pos.roomName + '|' + (avoid || '') + (safe ? '|safe' : '') + (via ? '|' + via : '');
    let way = heap.way[creep.name];
    if (!way || way.dest !== dest) way = heap.way[creep.name] = { dest, at: {} };
    const hit = way.at[from];
    const fresh = hit && Game.time - hit.t < (hit.x == null ? 20 : WAY_TTL);
    const known = fresh ? (hit.x == null ? null : new RoomPosition(hit.x, hit.y, from)) : undefined;
    if (fresh && !replan) return known;
    // A plan costs a path search: only so many per tick (a deploy or a whole squad
    // changing rooms at once would spike the CPU); the rest wait a tick.
    const budget = cache('travelPlans', () => ({ n: 0 }));
    if (budget.n >= PLANS_PER_TICK || Game.cpu.getUsed() > Game.cpu.tickLimit * 0.7) return known;
    budget.n++;
    let exit = null;
    let plan = null;
    let route = null;
    const swamp = swampCost(creep);
    for (let attempt = 0; attempt < 3 && !exit; attempt++) {
        route = roomRoute(from, pos.roomName, avoid, safe, via);
        if (!route) break;
        // Jammed: first try around the creeps in the way, then the plain plan again.
        if (replan) exit = (plan = planExit(creep.pos, pos, range, route, LOOKAHEAD, creep, swamp)).exit;
        if (exit) break;
        exit = (plan = planExit(creep.pos, pos, range, route, LOOKAHEAD, null, swamp)).exit;
        if (exit) break;
        // Which edge has no way through? The first one the plan cannot get past.
        let bad = 0;
        for (let k = 1; k < Math.min(route.length, LOOKAHEAD); k++) {
            if (planExit(creep.pos, pos, range, route, k, null, swamp).exit) bad = k;
            else break;
        }
        // No way out of one of our own rooms: the creep is boxed in by our buildings
        // where it stands; the exits themselves are fine for everybody else.
        if (!bad && isOwned(from)) break;
        const a = bad ? route[bad - 1].room : from;
        heap.badEdges[a + '>' + route[bad].room] = Game.time;
        delete heap.routes[routeKey(from, pos.roomName, avoid, safe)];
        if (via) {
            delete heap.routes[routeKey(from, via, avoid, safe)];
            delete heap.routes[routeKey(via, pos.roomName, avoid, safe)];
        }
        log('Route: no way from ' + a + ' into ' + route[bad].room + ' (' + creep.name + ' at ' + creep.pos.x + ',' + creep.pos.y + ' ' + from + ' bound for ' + pos.roomName + '); going around');
    }
    // Keep this room and the one before it (a creep may be thrown back across the edge).
    let keep = null;
    for (const name in way.at) if (name !== from && (!keep || way.at[name].t > way.at[keep].t)) keep = name;
    const at = {};
    if (keep) at[keep] = way.at[keep];
    at[from] = exit ? { x: exit.x, y: exit.y, t: Game.time } : { t: Game.time };
    way.at = at;
    // The plan as it stands, for the traces on the world map: the tiles through the next
    // rooms and the rooms after them.
    if (exit && plan && plan.path && route) {
        way.path = plan.path;
        way.route = route.map(r => r.room);
    }
    return exit;
}

/**
 * Move toward target (object or RoomPosition) until within `range`.
 * Reuses paths, routes around parked creeps and recovers from traffic jams.
 * A target in another room is reached along a room route, one exit tile at
 * a time (see exitWaypoint).
 * opts.avoidRoom: a room name the path must not cross (e.g. the war target
 * while the squad is still gathering). opts.safe: keep out of other players'
 * rooms with towers and of invader cores (other than the target room).
 * opts.via: a room to pass on the way (remote.js: the room between a home and
 * a remote two rooms out).
 */
function travel(creep, target, opts) {
    opts = opts || {};
    const pos = target.pos || target;
    const range = opts.range != null ? opts.range : 1;
    aim(creep, pos);
    if (creep.pos.roomName === pos.roomName && creep.pos.inRangeTo(pos, range)) return OK;
    if (creep.fatigue > 0) return ERR_TIRED;

    const key = creep.name;
    const here = creep.pos.x + ':' + creep.pos.y + ':' + creep.pos.roomName;
    const prevPos = heap.prevPos || (heap.prevPos = {});
    // A creep that cannot step off an exit tile is thrown back and forth between the two
    // rooms every tick: its position changes, yet it is jammed all the same.
    const bouncing = prevPos[key] === here && heap.lastPos[key] !== here && onEdge(creep.pos);
    if (heap.lastPos[key] === here || bouncing) heap.stuck[key] = (heap.stuck[key] || 0) + 1;
    else heap.stuck[key] = 0;
    prevPos[key] = heap.lastPos[key];
    heap.lastPos[key] = here;

    const stuckFor = heap.stuck[key];
    const stuck = stuckFor >= 2;
    const sameRoom = pos.roomName === creep.pos.roomName;
    // Another room: head for the exit tile the room route leads through. Jammed for
    // a while: plan again around the creeps in the way (another exit tile may be free).
    const exit = sameRoom ? null : exitWaypoint(creep, pos, range, opts.avoidRoom, !bouncing && stuckFor >= 6 && stuckFor % 6 === 0, !!opts.safe, opts.via);
    if (exit === undefined) {
        heap.stuck[key] = 0;
        return ERR_TIRED;
    }
    const local = sameRoom || !!exit;
    // Standing on the exit tile: the game carries the creep across by itself.
    if (exit && creep.pos.isEqualTo(exit)) return OK;
    // While jammed alternate between creep-aware and creep-blind pathing. A bouncing creep
    // is only on each side every other tick, so there it is creep-aware every time.
    const ignoreCreeps = !stuck || (!bouncing && stuckFor % 2 === 1);

    if (config.visuals) (heap.pathDrawn || (heap.pathDrawn = {}))[creep.name] = Game.time;
    heap.pathingFrom = creep.pos.roomName;
    heap.pathingTo = pos.roomName;
    heap.pathingAvoid = opts.avoidRoom || null;
    const res = creep.moveTo(exit || pos, {
        range: exit ? 0 : range,
        reusePath: stuck ? 4 : (opts.reusePath || (sameRoom ? 15 : 40)),
        ignoreCreeps,
        costCallback: local && config.closedEdges ? insideCallback(exit || pos) : parkedCallback,
        maxRooms: local ? 1 : 16,
        maxOps: local ? 2000 : 10000,
        plainCost: opts.plainCost,
        swampCost: opts.swampCost || swampCost(creep),
        visualizePathStyle: config.visuals ? (opts.pathStyle || (fighter(creep) ? config.pathStyleWar : config.pathStyle)) : undefined,
    });
    // Blocked last tick already: idle neighbours (parked creeps, healers shadowing this one) step aside.
    if (stuckFor >= 1) shoveIdleNeighbours(creep);
    if (!bouncing && stuckFor >= 6 && stuckFor % 3 === 0) {
        // Still jammed: step somewhere random to break the deadlock.
        creep.move(((stuckFor * 7 + Game.time) % 8) + 1);
    }
    if (res === ERR_NO_PATH && exit) {
        // The exit tile cannot be reached right now: plan again in a few ticks.
        const at = heap.way[key] && heap.way[key].at[creep.pos.roomName];
        if (at) at.t = Math.min(at.t, Game.time - WAY_TTL + 5);
    }
    if (res === ERR_NO_PATH && ignoreCreeps) {
        heap.noPath[key] = (heap.noPath[key] || 0) + 1;
        // Walled in by our own construction at home. Abroad it is a routing dead end:
        // the creep keeps trying instead of being thrown away.
        // (Not a power creep: it would be gone for eight hours.)
        if (heap.noPath[key] > 60 && isOwned(creep.pos.roomName) && !creep.className) {
            warn(creep.name + ' is walled in at ' + creep.pos + '; recycling it');
            creep.suicide();
        }
    } else if (res === OK) {
        heap.noPath[key] = 0;
    }
    return res;
}

/** A fighting creep (config.trace.roles): its path is drawn in the war colour and its goal is traced. */
function fighter(creep) {
    const roles = config.trace && config.trace.roles;
    return !!(roles && creep.memory && roles.indexOf(creep.memory.role) !== -1);
}

/** Where the creep is going or what it is hitting this tick (drawn by traces()). */
function aim(creep, pos) {
    const g = heap.goals || (heap.goals = {});
    g[creep.name] = { x: pos.x, y: pos.y, r: pos.roomName, t: Game.time };
}

/**
 * Every tick, a line from each fighting creep to its goal (config.trace): in the creep's room
 * when the goal is in the same room, and on the world map (Game.map.visual) always, so a
 * squad crossing the map shows where it is headed. A goal not renewed for `keep` ticks (a
 * creep waiting at the rally point) is still drawn; an older one is dropped.
 */
function traces() {
    const t = config.trace;
    if (!config.visuals || !t || !t.roles || !heap.goals) return;
    const mapVisual = t.map && Game.map && Game.map.visual;
    for (const name in heap.goals) {
        const g = heap.goals[name];
        const creep = Game.creeps[name];
        if (!creep || Game.time - g.t > (t.keep || 50)) {
            delete heap.goals[name];
            continue;
        }
        if (!fighter(creep) || creep.spawning) continue;
        const goal = new RoomPosition(g.x, g.y, g.r);
        if (goal.roomName === creep.pos.roomName) {
            if (!creep.pos.isEqualTo(goal)) {
                creep.room.visual.line(creep.pos, goal, t.style);
                creep.room.visual.circle(goal, t.goalStyle);
            }
        } else {
            creep.room.visual.text('\u2192 ' + goal.roomName, creep.pos.x, creep.pos.y - 0.6, t.textStyle);
        }
        if (mapVisual && !creep.pos.isEqualTo(goal)) {
            mapVisual.line(creep.pos, goal, t.mapStyle);
            if (t.mapPath) {
                const pts = plannedPath(creep, goal, t.mapPathStep || 3, true);
                if (pts.length > 1) mapVisual.poly(pts, t.mapPathStyle);
            }
        }
        if (t.roomPath && !creep.pos.isEqualTo(goal)) roomPath(creep, goal, t.roomPathStyle || config.pathStyleWar);
    }
}

/**
 * The planned way in the room view, tile by tile, in every room it crosses. In the creep's own
 * room moveTo draws it already on the ticks the creep walks; there it is drawn only when not.
 */
function roomPath(creep, goal, style) {
    const pts = plannedPath(creep, goal, 1, false);
    const drawn = heap.pathDrawn && heap.pathDrawn[creep.name] === Game.time;
    let seg = [];
    const flush = () => {
        const r = seg.length && seg[0].roomName;
        if (seg.length > 1 && !(drawn && r === creep.pos.roomName)) new RoomVisual(r).poly(seg, style);
        seg = [];
    };
    for (let i = 0; i < pts.length; i++) {
        if (seg.length && seg[0].roomName !== pts[i].roomName) flush();
        seg.push(pts[i]);
    }
    flush();
}

/**
 * Index of the step of `path` the creep stands on or nearest to in its room (-1: none there).
 * Steps are RoomPositions or {x, y} of the creep's room.
 */
function nearestStep(creep, path, roomName) {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < path.length; i++) {
        const p = path[i];
        if ((p.roomName || roomName) !== creep.pos.roomName) continue;
        const d = Math.max(Math.abs(p.x - creep.pos.x), Math.abs(p.y - creep.pos.y));
        if (d <= bestD) {
            bestD = d;
            best = i;
        }
    }
    return best;
}

/**
 * The way a creep means to go, as world-map points from where it stands: its path in this room
 * (the game keeps moveTo's in creep.memory._move) or the planned tiles through the next rooms
 * (exitWaypoint), every `step`th tile and every room change, then (`tail`) the centres of the
 * rooms the route crosses after them and the goal. Empty when nothing is planned.
 */
function plannedPath(creep, goal, step, tail) {
    const pts = [creep.pos];
    const add = (p, force) => {
        const last = pts[pts.length - 1];
        if (force || last.roomName !== p.roomName || Math.max(Math.abs(last.x - p.x), Math.abs(last.y - p.y)) >= step) pts.push(p);
    };
    if (goal.roomName === creep.pos.roomName) {
        const mv = creep.memory && creep.memory._move;
        if (!mv || mv.room !== creep.pos.roomName || typeof mv.path !== 'string' || typeof Room.deserializePath !== 'function') return [];
        const steps = Room.deserializePath(mv.path);
        const i = nearestStep(creep, steps, creep.pos.roomName);
        if (i < 0) return [];
        for (let k = i + 1; k < steps.length; k++) add(new RoomPosition(steps[k].x, steps[k].y, creep.pos.roomName), k === steps.length - 1);
        return pts;
    }
    const way = heap.way[creep.name];
    if (!way || !way.path || !way.path.length || way.dest.split('|')[0] !== goal.roomName) return [];
    const path = way.path;
    const i = nearestStep(creep, path);
    if (i < 0) return [];
    for (let k = i + 1; k < path.length; k++) {
        const p = path[k];
        add(p, k === path.length - 1 || p.roomName !== path[k - 1].roomName);
    }
    if (!tail) return pts;
    const route = way.route || [];
    for (let k = route.indexOf(path[path.length - 1].roomName) + 1; k > 0 && k < route.length; k++) {
        add(route[k] === goal.roomName ? goal : roomCenter(route[k]), true);
    }
    const last = pts[pts.length - 1];
    if (last.roomName === goal.roomName && (last.x !== goal.x || last.y !== goal.y)) pts.push(goal);
    return pts;
}

/**
 * The creep stays where it is on purpose (hitting something from there): the turns it has not
 * moved are not a traffic jam, so travel() does not try other paths or a random step for it.
 */
function settle(creep) {
    heap.stuck[creep.name] = 0;
}

function onEdge(pos) {
    return pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49;
}

/** Mark a creep as idle this tick so others may push it out of the way. */
function markIdle(creep) {
    heap.idleAt[creep.name] = Game.time;
}

function isIdle(creep) {
    const t = heap.idleAt[creep.name];
    return t != null && Game.time - t <= 1;
}

/** Push idle creeps standing next to a jammed creep one step away. */
function shoveIdleNeighbours(creep) {
    const near = creep.pos.findInRange(FIND_MY_CREEPS, 1);
    for (let i = 0; i < near.length; i++) {
        const other = near[i];
        if (other === creep || !isIdle(other) || other.fatigue > 0) continue;
        const dir = stepAwayFrom(other, creep.pos);
        if (dir) other.move(dir);
    }
    // A power creep is not among FIND_MY_CREEPS, and it blocks a tile all the same.
    for (const name in Game.powerCreeps) {
        const pc = Game.powerCreeps[name];
        if (!pc.pos || pc.pos.roomName !== creep.pos.roomName || !pc.pos.isNearTo(creep.pos) || !isIdle(pc)) continue;
        const dir = stepAwayFrom(pc, creep.pos);
        if (dir) pc.move(dir);
    }
}

/** A direction that moves `creep` to a free tile not adjacent to `from` (or any free tile). */
function stepAwayFrom(creep, from) {
    const room = creep.room;
    let best = 0;
    let bestScore = -Infinity;
    const offsets = [[0, -1, TOP], [1, -1, TOP_RIGHT], [1, 0, RIGHT], [1, 1, BOTTOM_RIGHT],
        [0, 1, BOTTOM], [-1, 1, BOTTOM_LEFT], [-1, 0, LEFT], [-1, -1, TOP_LEFT]];
    for (let i = 0; i < offsets.length; i++) {
        const x = creep.pos.x + offsets[i][0];
        const y = creep.pos.y + offsets[i][1];
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        if (isWall(room.name, x, y)) continue;
        if (room.lookForAt(LOOK_CREEPS, x, y).length) continue;
        const structs = room.lookForAt(LOOK_STRUCTURES, x, y);
        let blocked = false;
        for (let j = 0; j < structs.length; j++) if (isBlockingStructure(structs[j])) blocked = true;
        if (blocked) continue;
        const d = Math.max(Math.abs(x - from.x), Math.abs(y - from.y));
        const score = d * 10 + ((x + y + Game.time) % 3);
        if (score > bestScore) {
            bestScore = score;
            best = offsets[i][2];
        }
    }
    return best;
}

function forgetCreep(name) {
    if (heap.weights) delete heap.weights[name];
    delete heap.lastPos[name];
    if (heap.prevPos) delete heap.prevPos[name];
    delete heap.stuck[name];
    delete heap.noPath[name];
    delete heap.idleAt[name];
    delete heap.way[name];
    if (heap.goals) delete heap.goals[name];
    if (heap.pathDrawn) delete heap.pathDrawn[name];
    if (heap.stood) delete heap.stood[name];
    if (heap.swapped) delete heap.swapped[name];
}

/**
 * Can a terminal in room `a` trade with one in room `b`? Rooms that share a border always
 * can; any others need a chain of active terminal nodes between them since 2026-12-16
 * (Game.map.hasTerminalConnection), and a send or a deal across a broken chain comes back
 * ERR_NO_PATH with nothing else to tell. Asked once per pair in 500 ticks; a pair of our own
 * rooms that is cut off is logged.
 */
function linked(a, b) {
    if (!a || !b || a === b || !Game.map || typeof Game.map.hasTerminalConnection !== 'function') return true;
    const key = a < b ? a + '>' + b : b + '>' + a;
    let all = heap.linked || (heap.linked = { n: 0, at: {} });
    const hit = all.at[key];
    if (hit && Game.time - hit.t < 500) return hit.ok;
    // (The pairs with rooms of market orders come and go: start over now and then.)
    if (all.n > 3000) all = heap.linked = { n: 0, at: {} };
    const ok = Game.map.hasTerminalConnection(a, b) !== false;
    if (!hit) all.n++;
    if (!ok && (!hit || hit.ok) && isOwned(a) && isOwned(b)) {
        warn('Terminals: no chain of terminal nodes between ' + a + ' and ' + b + '; nothing is sent between them until there is one');
    }
    all.at[key] = { t: Game.time, ok };
    return ok;
}

/** Centre-ish position used when travelling to a room without a specific target. */
function roomCenter(roomName) {
    return new RoomPosition(25, 25, roomName);
}

function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

module.exports = {
    closed,
    heap,
    cache,
    linked,
    find,
    structuresByType,
    roomHeap,
    terrain,
    isWall,
    isBlockingStructure,
    isBlockingType,
    log,
    warn,
    error,
    say,
    hashString,
    bodyCost,
    countParts,
    hasParts,
    myName,
    isOwned,
    ownedRooms,
    roomDistance,
    nearestOwnedRoom,
    exitRooms,
    avoidedRooms,
    isAvoided,
    unpackClaim,
    advanceClaim,
    roomCoords,
    isHighway,
    isKeeperRoom,
    routeMatrix,
    keeperCentres,
    travel,
    aim,
    traces,
    fighter,
    roomRoute,
    settle,
    park,
    markIdle,
    onEdge,
    isIdle,
    stepAwayFrom,
    forgetCreep,
    roomCenter,
    clamp,
};
