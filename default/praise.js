/**
 * The cycling room (Memory.empire.praise = { room }): a controller at RCL 8 takes 15 energy a
 * tick and no more, one below 8 takes all it is given. So one room is filled with energy at
 * RCL 8, given up, claimed again on the next tick and pushed back up to 8 by boosted upgraders
 * from its neighbours, over and over. The buildings stay ours through all of it.
 *
 *  fill:  RCL 8; the other rooms' surplus energy comes in by terminal until storage and terminal
 *         hold config.praise.fillTo. The first upgraders and a claimer gather.
 *  gap:   the one tick between unclaim and claim.
 *  climb: RCL 1 to 7. The storage and the terminal give their energy at any level; the terminal
 *         takes more in from RCL 6 on.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');
const industry = require('industry');

const CFG = config.praise;
const DIRS = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

function picked() {
    const e = Memory.empire;
    return CFG.enabled && e && e.praise && e.praise.room ? e.praise : null;
}

/** Energy in storage and terminal before the room is given up. */
function fillTo() {
    const p = picked();
    return p && p.auto ? CFG.soloFill : CFG.fillTo;
}

/** config.praise.auto: the room whose turn it is, the one at 8 with the most in stock once the last one is on its way. */
function turns() {
    const e = Memory.empire;
    if (!e) return;
    const p = e.praise || (e.praise = { auto: true });
    if (!p.auto) return;
    if (p.room && p.state !== 'gap' && !util.isOwned(p.room)) free(p, 'lost');
    if (p.room && p.state === 'climb') {
        const room = Game.rooms[p.room];
        const alone = !(p.helpers && p.helpers.length);
        if (room && Game.time - p.t > 20 && (room.controller.level >= CFG.soloTo || stockOf(room) < 3000 || Game.time - p.t > CFG.soloMost || (alone && crewWork(room) < CFG.soloEnd))) {
            free(p, 'the crew is through at level ' + room.controller.level + ', stock ' + stockOf(room));
        }
    }
    if (p.room || Game.time % 50) return;
    let best = null;
    const rooms = util.ownedRooms();
    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        if (r.controller.level < 8 || !r.storage || !r.storage.my) continue;
        const st = roomState.get(r);
        if (st.danger || st.bootstrap || st.activeSpawns.length < 2) continue;
        const n = stockOf(r);
        if (n >= CFG.soloFill * CFG.gatherAt && (!best || n > best.n)) best = { n, r };
    }
    if (!best) return;
    p.room = best.r.name;
    util.log('Praise ' + p.room + ': its turn, ' + best.n + ' energy in stock');
}

/** The room goes on as an ordinary one: its crew with it. */
function free(p, why) {
    util.log('Praise ' + p.room + ': an ordinary room again (' + why + ')');
    for (const n in Game.creeps) {
        const m = Game.creeps[n].memory;
        if (m.praise !== p.room) continue;
        const as = { praiser: 'upgrader', praiseCarrier: 'hauler', praiseMover: 'hauler' }[m.role];
        if (!as) continue;
        Game.creeps[n].memory = { role: as, home: p.room, boosted: m.boosted || Game.time };
    }
    Memory.empire.praise = { auto: true, cycles: (p.cycles || 0) + 1 };
}

/** The cycling room's memory, or null while there is none or it waits for its turn. */
function mem() {
    const p = picked();
    return p && due(p) ? p : null;
}

/**
 * Below 8 a controller takes all it is given, so energy is worth as much in the other rooms as here: the
 * first drop waits until all of them that a terminal can feed are at 8. Then, still below 8 itself, it gets
 * the crew right away: with 880k in stock two ordinary upgraders burnt 24 a tick. A climb that has begun goes on.
 */
function due(p) {
    if (p.auto || !CFG.last || p.state === 'climb' || p.state === 'gap') return true;
    return util.cache('praiseDue', () => {
        const own = Game.rooms[p.room];
        if (!own || !own.controller || !own.controller.my) return false;
        for (const n in Game.rooms) {
            const c = Game.rooms[n].controller;
            if (n === p.room || !c || !c.my || c.level < 6 || c.level >= 8 || !Game.rooms[n].terminal || !Game.rooms[n].terminal.my) continue;
            // (One that has more in its storage than its upgraders burn takes nothing more in: what the others spare is idle then.)
            const s = Game.rooms[n].storage;
            if (!s || (s.store[RESOURCE_ENERGY] || 0) < config.terminal.shareTo * 0.8) return false;
        }
        return true;
    });
}

function isPraise(name) {
    const p = mem();
    return !!p && p.room === name;
}

/** Between the drop and RCL 8: the planner, the room's own upgraders and the helpers keep off. */
function climbing(name) {
    const p = mem();
    return !!p && p.room === name && (p.state === 'climb' || p.state === 'gap');
}

/** The room nobody owns for this one tick: its creeps stand still, nobody else takes the slot. */
function gap() {
    const p = mem();
    return p && p.state === 'gap' ? p.room : null;
}

function stockOf(room) {
    const s = room.storage;
    const t = room.terminal;
    return (s ? s.store[RESOURCE_ENERGY] || 0 : 0) + (t ? t.store[RESOURCE_ENERGY] || 0 : 0);
}

/** Does the room take the others' surplus in now (logistics.shareEnergy)? */
function wantsEnergy(st) {
    if (!isPraise(st.name) || !st.room.terminal || st.rcl < 6 || gap()) return false;
    return stockOf(st.room) < fillTo() * (mem().state === 'fill' ? 1 : 1.05) && st.room.terminal.store.getFreeCapacity() > (mem().state === 'fill' ? CFG.keepFree / 2 : CFG.keepFree);
}

/* ------------------------------------------------------------------ */
/* Where everybody stands                                               */
/* ------------------------------------------------------------------ */

const plans = {};

/**
 * Feeds (containers near the controller; up to config.praise.feeds, new ones are built while the
 * room is at 8), the tiles upgraders stand on (within 3 of the controller, beside a feed) and the
 * tiles kept free for the carriers' way from the storage.
 */
function layout(room) {
    const hit = plans[room.name];
    if (hit && Game.time - hit.t < 500) return hit;
    const out = plans[room.name] = Object.assign({ t: Game.time }, survey(room, big(room.storage, room.controller), big(room.terminal, room.controller)));
    out.inner = {};
    out.stand.forEach(s => { out.inner[s.join()] = true; });
    out.stand = out.stand.concat(out.outer);
    if (!hit || hit.stand.length !== out.stand.length) util.log('Praise ' + room.name + ': ' + out.stand.length + ' places at ' + out.feeds.length + ' feeds ' + JSON.stringify(out.feeds) + (out.direct ? ', from storage and terminal' : ''));
    return out;
}

/** The storage or terminal when the crew can take from it itself: a place beside it within three of the controller. */
function big(s, ctrl) {
    return s && s.pos.getRangeTo(ctrl) <= 4 ? [s.pos.x, s.pos.y] : null;
}

/**
 * The crew's places with the storage at `S` and the terminal at `T` ([x, y], or null when they stand
 * where they do now and are too far away): beside them, or beside up to config.praise.feeds
 * containers that carriers fill. One way to the storage is kept free.
 */
function survey(room, S, T) {
    const ctrl = room.controller;
    const terrain = Game.map.getRoomTerrain(room.name);
    const solid = {};
    const boxes = [];
    const structs = room.find(FIND_STRUCTURES);
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        const t = s.structureType;
        if ((t === STRUCTURE_STORAGE && S) || (t === STRUCTURE_TERMINAL && T)) continue;
        if (t === STRUCTURE_CONTAINER) {
            if (s.pos.getRangeTo(ctrl) <= 4 && !s.pos.findInRange(FIND_SOURCES, 1).length) boxes.push(s.pos);
        } else if (OBSTACLE_OBJECT_TYPES.indexOf(t) !== -1) solid[s.pos.x * 50 + s.pos.y] = true;
    }
    if (S) solid[S[0] * 50 + S[1]] = true;
    if (T) solid[T[0] * 50 + T[1]] = true;
    const open = (x, y) => x > 1 && x < 48 && y > 1 && y < 48 && terrain.get(x, y) !== TERRAIN_MASK_WALL && !solid[x * 50 + y];
    const near = [];
    for (let x = ctrl.pos.x - 3; x <= ctrl.pos.x + 3; x++) for (let y = ctrl.pos.y - 3; y <= ctrl.pos.y + 3; y++) if (open(x, y)) near.push([x, y]);
    const store = room.storage || room.terminal;
    const spawn = room.find(FIND_MY_SPAWNS)[0];
    const from = S && spawn ? spawn.pos : store.pos;
    const matrix = util.routeMatrix(room.name).clone();
    if (S) matrix.set(S[0], S[1], 255);
    if (T) matrix.set(T[0], T[1], 255);
    const walk = p => {
        const r = PathFinder.search(from, { pos: p, range: 1 }, { plainCost: 2, swampCost: 6, maxRooms: 1, maxOps: 4000, roomCallback: () => matrix });
        return r.incomplete ? null : r.path;
    };
    // Only tiles a creep gets to count.
    const seen = {};
    const q = [];
    for (let i = 0; i < DIRS.length; i++) {
        const x = from.x + DIRS[i][0];
        const y = from.y + DIRS[i][1];
        if (open(x, y)) {
            seen[x * 50 + y] = true;
            q.push([x, y]);
        }
    }
    for (let i = 0; i < q.length; i++) for (let j = 0; j < DIRS.length; j++) {
        const x = q[i][0] + DIRS[j][0];
        const y = q[i][1] + DIRS[j][1];
        if (seen[x * 50 + y] || !open(x, y)) continue;
        seen[x * 50 + y] = true;
        q.push([x, y]);
    }
    const spots = near.filter(p => seen[p[0] * 50 + p[1]]);
    const feeds = [];
    const way = {};
    const covered = {};
    const beside = f => {
        for (let i = 0; i < spots.length; i++) if (Math.max(Math.abs(spots[i][0] - f[0]), Math.abs(spots[i][1] - f[1])) <= 1) covered[spots[i][0] * 50 + spots[i][1]] = true;
    };
    const cover = f => {
        const path = walk(new RoomPosition(f[0], f[1], room.name));
        if (!path) return false;
        feeds.push(f);
        for (let i = 0; i < path.length; i++) {
            way[path[i].x * 50 + path[i].y] = true;
            matrix.set(path[i].x, path[i].y, 1);
        }
        beside(f);
        return true;
    };
    const direct = !!(S && T);
    if (S) cover(S);
    if (T) {
        beside(T);
        feeds.push(T);
    }
    if (!direct) {
        for (let i = 0; i < boxes.length && feeds.length < CFG.feeds; i++) cover([boxes[i].x, boxes[i].y]);
        while (feeds.length < CFG.feeds) {
            let best = null;
            let bestScore = 2;
            for (let i = 0; i < q.length; i++) {
                const f = q[i];
                if (Math.max(Math.abs(f[0] - ctrl.pos.x), Math.abs(f[1] - ctrl.pos.y)) > 4 || way[f[0] * 50 + f[1]]) continue;
                let n = 0;
                for (let j = 0; j < spots.length; j++) {
                    const k = spots[j][0] * 50 + spots[j][1];
                    if (!covered[k] && !way[k] && Math.max(Math.abs(spots[j][0] - f[0]), Math.abs(spots[j][1] - f[1])) <= 1) n++;
                }
                const score = n - store.pos.getRangeTo(f[0], f[1]) * 0.1;
                if (score > bestScore) {
                    bestScore = score;
                    best = f;
                }
            }
            if (!best || !cover(best)) break;
        }
    }
    // One tile beside both stores is the mover's: it evens them out (outside the controller's reach if there is one).
    let mid = null;
    if (direct) {
        const by = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) <= 1;
        for (let i = 0; i < q.length; i++) {
            const t = q[i];
            if (!by(t, S) || !by(t, T)) continue;
            const far = ctrl.pos.getRangeTo(t[0], t[1]) > 3;
            if (!mid || (far && !mid.far) || (far === mid.far && i > mid.i)) mid = { t, far, i };
        }
        mid = mid && mid.t;
    }
    const stand = spots.filter(p => covered[p[0] * 50 + p[1]] && !way[p[0] * 50 + p[1]] && !(mid && p[0] === mid[0] && p[1] === mid[1]));
    // The way in, tile by tile: the places furthest in come first (nobody has to walk past those who stand).
    const rank = {};
    for (let i = 0; i < q.length; i++) rank[q[i][0] * 50 + q[i][1]] = i;
    stand.sort((a, b) => rank[b[0] * 50 + b[1]] - rank[a[0] * 50 + a[1]]);
    // The claimer's tile beside the controller: a place of the crew once the room is claimed again.
    let claim = null;
    for (let i = 0; i < DIRS.length; i++) {
        const x = ctrl.pos.x + DIRS[i][0];
        const y = ctrl.pos.y + DIRS[i][1];
        const k = x * 50 + y;
        if (rank[k] != null && !way[k] && (!claim || rank[k] < rank[claim[0] * 50 + claim[1]])) claim = [x, y];
    }
    // The second row: beside one of those places, not beside a store; who stands there is handed energy (handOver).
    const outer = [];
    if (direct && CFG.outer > 0) {
        const by = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) <= 1;
        const fits = spots.filter(p => !covered[p[0] * 50 + p[1]] && !way[p[0] * 50 + p[1]] && !(mid && by(p, mid) && p[0] === mid[0] && p[1] === mid[1]))
            .map(p => ({ p, n: stand.filter(s => by(s, p)).length })).filter(o => o.n > 0);
        fits.sort((a, b) => b.n - a.n || rank[b.p[0] * 50 + b.p[1]] - rank[a.p[0] * 50 + a.p[1]]);
        for (let i = 0; i < fits.length && outer.length < CFG.outer; i++) outer.push(fits[i].p);
        outer.sort((a, b) => rank[b[0] * 50 + b[1]] - rank[a[0] * 50 + a[1]]);
    }
    return { feeds, stand, outer, way, direct, rank, claim, mid };
}

/**
 * Where the storage and the terminal of a cycling room belong: the two tiles by the controller with
 * the most places for the crew beside them. { storage: [x, y], terminal: [x, y], places }.
 */
function site(room) {
    const ctrl = room.controller;
    const terrain = Game.map.getRoomTerrain(room.name);
    const hard = {};
    const structs = room.find(FIND_STRUCTURES);
    for (let i = 0; i < structs.length; i++) {
        const t = structs[i].structureType;
        if (OBSTACLE_OBJECT_TYPES.indexOf(t) !== -1 && t !== STRUCTURE_STORAGE && t !== STRUCTURE_TERMINAL && t !== STRUCTURE_LINK && t !== STRUCTURE_EXTENSION) hard[structs[i].pos.x * 50 + structs[i].pos.y] = true;
    }
    const ok = (x, y) => x > 1 && x < 48 && y > 1 && y < 48 && terrain.get(x, y) !== TERRAIN_MASK_WALL && !hard[x * 50 + y];
    const tiles = [];
    for (let x = ctrl.pos.x - 4; x <= ctrl.pos.x + 4; x++) for (let y = ctrl.pos.y - 4; y <= ctrl.pos.y + 4; y++) if (ok(x, y) && !ctrl.pos.isNearTo(x, y)) tiles.push([x, y]);
    const stand = (a, b) => {
        const set = {};
        let n = 0;
        [a, b].forEach(f => DIRS.forEach(d => {
            const x = f[0] + d[0];
            const y = f[1] + d[1];
            const k = x * 50 + y;
            if (set[k] || !ok(x, y) || ctrl.pos.getRangeTo(x, y) > 3 || (x === a[0] && y === a[1]) || (x === b[0] && y === b[1])) return;
            set[k] = true;
            n++;
        }));
        return n;
    };
    const pairs = [];
    for (let i = 0; i < tiles.length; i++) for (let j = 0; j < tiles.length; j++) if (i !== j) pairs.push([tiles[i], tiles[j], stand(tiles[i], tiles[j])]);
    pairs.sort((a, b) => b[2] - a[2]);
    let best = null;
    for (let i = 0; i < pairs.length && i < 400; i++) {
        if (best && pairs[i][2] <= best.places) break;
        const v = survey(room, pairs[i][0], pairs[i][1]);
        const n = v.stand.length;
        if (!v.mid) continue;
        if (!best || n > best.places) best = { storage: pairs[i][0], terminal: pairs[i][1], places: n, mid: v.mid };
    }
    return best;
}

/** Is this tile one of the crew's places or on the way to them? The planner builds nothing there. */
function reserved(room, x, y) {
    const p = picked();
    if (!p || p.room !== room.name || !room.storage) return false;
    const lay = layout(room);
    return !!lay.way[x * 50 + y] || lay.stand.some(s => s[0] === x && s[1] === y);
}

/** The feeds that are not built yet, while the room is at 8. */
function buildFeeds(room) {
    if (layout(room).direct) return;
    const f = layout(room).feeds;
    for (let i = 0; i < f.length; i++) {
        const pos = new RoomPosition(f[i][0], f[i][1], room.name);
        if (pos.lookFor(LOOK_STRUCTURES).some(s => s.structureType === STRUCTURE_CONTAINER)) continue;
        if (pos.lookFor(LOOK_CONSTRUCTION_SITES).length) continue;
        room.createConstructionSite(pos.x, pos.y, STRUCTURE_CONTAINER);
    }
}

/* ------------------------------------------------------------------ */
/* What is wanted                                                       */
/* ------------------------------------------------------------------ */

function crew(role) {
    const p = mem();
    const out = [];
    for (const n in Game.creeps) {
        const c = Game.creeps[n];
        if (c.memory.role === role && c.memory.praise === p.room) out.push(c);
    }
    return out;
}

/** WORK parts wanted at the controller. */
function workWanted(room) {
    const p = mem();
    const lay = layout(room);
    const max = Math.min(CFG.work, lay.stand.length * CFG.upgraderWork);
    const stock = stockOf(room);
    if (p.state === 'fill') {
        // (Once they are asked for they come: the stock goes down while they are spawned and boosted.)
        if (stock >= fillTo()) {
            if (!p.full) p.full = Game.time;
            if (p.gather || (helped(p) && ownBoost(room))) p.gather = Game.time;
        }
        return p.gather && Game.time - p.gather < 2500 ? Math.min(CFG.crewWork, max - CFG.upgraderWork) : 0;
    }
    const level = room.controller.my ? room.controller.level : 1;
    // The places beside a store that is not empty (below 6 nothing comes into the terminal, below 4 nothing into the storage).
    let places = lay.stand.length;
    if (lay.direct) {
        const full = [room.storage, room.terminal].filter(s => s && (s.store[RESOURCE_ENERGY] || 0) >= 20000);
        const near = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) <= 1;
        const wet = lay.stand.filter(q => full.some(s => near([s.pos.x, s.pos.y], q)));
        // (Whoever stands beside a full store hands energy on to one neighbour: handOver.)
        const dry = lay.stand.filter(q => wet.indexOf(q) === -1 && wet.some(w => near(w, q)));
        places = wet.length + Math.min(dry.length, wet.length);
    }
    const now = Math.min(max, places * CFG.upgraderWork);
    if (level < 6) return stock > 20000 ? Math.max(CFG.minWork, now) : CFG.minWork;
    // From 6 on what comes in is burnt, and the stock above a small reserve within some 1500 ticks.
    return util.clamp(Math.floor((stock - 15000) / CFG.workStock) + Math.round((p.rate || 0) * 0.9), CFG.minWork, max);
}

/** Is the boost for the first crew there (or nothing to be had for a long time)? */
function ownBoost(room) {
    const p = mem();
    if (p.gather || (p.full && Game.time - p.full > CFG.boostWait)) return true;
    return boostHeld(roomState.get(room)) >= CFG.ownBoost * 0.9;
}

/** Do the helpers hold enough of it for the second crew? Without it the room ran dry in level 5 and crawled for 11,000 ticks. */
function helped(p) {
    if (p.full && Game.time - p.full > CFG.boostWait) return true;
    return !(p.helpers && p.helpers.length) || helpersHold() >= CFG.crewBoost * CFG.helpersShare;
}

/** The rooms that send the crew: level 7 or 8 with a spawn and labs, the nearest by road. */
function helpers(states, name) {
    const list = [];
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (st.name === name || st.rcl < 7 || !st.activeSpawns.length || st.bootstrap || st.danger || st.cap < 4600) continue;
        const route = util.roomRoute(st.name, name);
        if (!route || route.length > CFG.range) continue;
        list.push({ st, d: route.length + (st.labs.length ? 0 : 5) });
    }
    list.sort((a, b) => a.d - b.d || b.st.activeSpawns.length - a.st.activeSpawns.length);
    return list.slice(0, CFG.helpers).map(h => h.st);
}

function plan(wants, states) {
    const p = mem();
    if (!p) return;
    const room = Game.rooms[p.room];
    if (!room || !room.controller || !room.storage) return;
    begin(p, room.controller);
    // What came in and what was burnt, over the last 500 ticks: the rate the upgraders can count on.
    const stock = stockOf(room);
    if (!p.m || Game.time - p.m[0] >= 500) {
        if (p.m) p.rate = Math.max(0, Math.round(((p.in || 0)) / (Game.time - p.m[0])));
        p.m = [Game.time, stock];
        p.in = 0;
    }
    const near = p.auto && !CFG.soloHelp ? [] : helpers(states, p.room);
    p.helpers = near.map(s => s.name);
    const home = states.find(s => s.name === p.room);
    const level = room.controller.my ? room.controller.level : 1;
    if (p.state === 'fill' && level === 8) buildFeeds(room);
    // Who spawns the crew: the room itself while it has the extensions for whole bodies (at 8 before
    // the drop, from 7 on again), the neighbours on the way between.
    const own = home && home.cap >= 4500 && home.activeSpawns.length && !home.bootstrap ? [home] : [];
    // (Alone it took one room's spawns longer than an upgrader lives: the first were dead before the last was there.)
    let from = p.state === 'fill' && !p.gather ? own : own.concat(near);
    const climb = CFG.crewByDose && p.state !== 'fill';
    if (!from.length || (p.auto && p.state !== 'fill' && !near.length)) return;
    let work = workWanted(room);
    if (p.state === 'fill' && home && !labsReady(home)) work = Math.min(work, crewSpawned());
    const each = s => (s === home ? CFG.upgraderWork : CFG.farWork);
    // From level 7 on its own two or three spawns keep the crew up: nobody walks a tenth of a life to the controller, a body has
    // 40 WORK instead of 30 and the boost waits at its labs. The others help only while most of the crew is missing.
    if (climb && CFG.ownFirst && level >= 7 && own.length && crewSpawned() >= work * CFG.ownFirst && doses(home, CFG.upgraderWork) > 0) from = own;
    const at = s => (climb && home && there(room) ? home : s);
    const armedFrom = climb ? from.filter(s => doses(at(s), each(s)) > 0) : from;
    if (!climb || (!armedFrom.length && bareToo(room, level))) ask(wants, from, p, 'praiser', climb && CFG.bareFew && !bareAll(room, level) ? Math.min(work, CFG.minWork) : work, each, p.state === 'fill' ? 615 : 600);
    else if (armedFrom.length) ask(wants, armedFrom, p, 'praiser', work, each, 600, s => doses(at(s), each(s)));
    // Carriers: the way from the storage to the feeds and back.
    let carriers = 1;
    const lay = layout(room);
    let d = 0;
    for (let i = 0; i < lay.feeds.length; i++) d = Math.max(d, room.storage.pos.getRangeTo(lay.feeds[i][0], lay.feeds[i][1]));
    const full = util.clamp(Math.ceil(work * (2 * d + 6) / 1600), 2, CFG.carriers);
    if (lay.direct) carriers = 0;
    else if (p.state !== 'fill') carriers = full;
    else if (work) carriers = crewWork(room) >= Math.min(CFG.crewWork, lay.stand.length * CFG.upgraderWork) * (p.auto ? 0.1 : 0.6) ? full : 2;
    ask(wants, from, p, 'praiseCarrier', carriers, () => 1, 610);
    // The mover between the two stores: the room's own spawn makes it (900 energy). At 8 it empties the terminal into
    // the storage while the room is filled: a full terminal takes neither energy nor the crew's boost in.
    const filling = p.state === 'fill' && level === 8 && room.terminal && (room.terminal.store[RESOURCE_ENERGY] || 0) > 30000 && room.storage.store.getFreeCapacity() > 20000;
    if (lay.direct && lay.mid && ((p.state === 'climb' && level >= 4) || filling)) {
        const by = home && home.cap >= 900 && home.activeSpawns.length ? home : near[0];
        if (by) wants.push({ role: 'praiseMover', spawnIn: by.name, home: by.name, count: 1, priority: 625, lead: by === home ? 80 : 200, memory: { praise: p.room }, match: { praise: p.room }, bodyKey: 'praiseMover' });
    }
    if (p.state === 'gap' || (p.state === 'fill' && work && crewWork(room) >= Math.min(work, CFG.crewWork) * 0.5)) {
        wants.push({ role: 'praiseClaimer', spawnIn: from[0].name, home: from[0].name, count: 1, priority: 620, memory: { praise: p.room }, match: { praise: p.room }, bodyKey: 'claimer', energyCap: 650 });
    }
}

/**
 * Asks the rooms `from` for what is missing of `total` (WORK parts of upgraders, or carriers):
 * those that live long enough to be replaced in time count, wherever they come from.
 */
function ask(wants, from, p, role, total, each, priority, most) {
    const lead = s => (s.name === p.room ? 220 : CFG.farLead);
    const list = crew(role);
    let have = 0;
    const by = {};
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        const st = from.find(s => s.name === c.memory.home);
        if (!c.spawning && (c.memory.ub || c.ticksToLive <= (st ? lead(st) : CFG.farLead) + (c.memory.ubl || 0))) continue;
        have += role === 'praiser' ? util.countParts(c, WORK) : 1;
        by[c.memory.home] = (by[c.memory.home] || 0) + 1;
    }
    const extra = {};
    // One more from each in turn, the first (nearest) first, as many as its spawns can start now.
    for (let round = 0; round < 3 && have < total; round++) {
        for (let i = 0; i < from.length && have < total; i++) {
            if (round >= from[i].activeSpawns.length || (most && round >= most(from[i]))) continue;
            extra[from[i].name] = (extra[from[i].name] || 0) + 1;
            have += each(from[i]);
        }
    }
    for (let i = 0; i < from.length; i++) {
        const n = from[i].name;
        if (!extra[n]) continue;
        wants.push({ role, spawnIn: n, home: n, count: (by[n] || 0) + extra[n], priority, lead: lead(from[i]), memory: { praise: p.room }, match: { praise: p.room },
            bodyKey: role === 'praiser' && n !== p.room ? 'praiserFar' : role });
    }
}

/** Units of the upgrade boost this room keeps for the crew it is to spawn (industry.js sends them there). */
function boostKeep(name) {
    const p = mem();
    if (!p) return 0;
    const room = Game.rooms[p.room];
    if (!room || !room.controller) return 0;
    if (name === p.room) {
        if (p.state === 'fill') return stockOf(room) >= fillTo() * CFG.saveAt ? CFG.ownBoost : 0;
        return room.controller.my && room.controller.level >= (there(room) ? 6 : 7) ? (CFG.crewByDose ? CFG.selfKeep : CFG.ownBoost / 2) : 0;
    }
    return p.helpers && p.helpers.indexOf(name) !== -1 && (p.state !== 'fill' ? !there(room) && room.controller.level < (CFG.crewByDose ? 7 : CFG.boostTo) : stockOf(room) >= fillTo() * CFG.saveAt) ? CFG.crewBoost / p.helpers.length : 0;
}

/** Does the crew (or the one after it) still lack boost: the labs of all rooms make more of it then (industry.pickJob). */
function lacksBoost() {
    return util.cache('praiseLacks', () => {
        const p = mem();
        const room = p && Game.rooms[p.room];
        if (!room || !room.storage || !room.controller) return false;
        if (CFG.crewByDose && CFG.crewStock && !p.auto) {
            const t = util.heap.stockTotals || {};
            if (BOOSTS.reduce((n, r) => n + (t[r] || 0), 0) < CFG.crewStock) return true;
        }
        if (p.state === 'fill' && stockOf(room) < fillTo() * CFG.saveAt) return false;
        if (CFG.crewByDose && p.state !== 'fill' && room.controller.my && room.controller.level >= (there(room) ? 6 : 7)) return boostHeld(roomState.get(room)) < CFG.selfKeep;
        return boostHeld(roomState.get(room)) + helpersHold() < CFG.ownBoost + CFG.crewBoost;
    });
}

/** On the climb: do the rooms that boost the crew hold less than they should right now? */
function crewWaits() {
    return util.cache('praiseWaits', () => {
        const p = mem();
        const room = p && !p.auto && Game.rooms[p.room];
        if (!room || !room.controller || !room.controller.my) return false;
        if (p.state === 'fill') {
            if (!due(p) || stockOf(room) < fillTo() * CFG.saveAt) return false;
            return boostHeld(roomState.get(room)) < CFG.ownBoost * 0.9 || helpersHold() < CFG.crewBoost * CFG.helpersShare;
        }
        if (room.controller.level >= (there(room) ? 6 : 7)) return boostHeld(roomState.get(room)) < CFG.selfKeep;
        return helpersHold() < CFG.crewBoost;
    });
}

/** WORK parts of the crew that is there or being spawned. */
function crewSpawned() {
    let n = 0;
    const list = crew('praiser');
    for (let i = 0; i < list.length; i++) n += util.countParts(list[i], WORK);
    return n;
}

/** Units of the upgrade boost the helpers hold: what the crew after the first is boosted with. */
function helpersHold() {
    const p = mem();
    let n = 0;
    for (let i = 0; i < (p.helpers || []).length; i++) {
        const room = Game.rooms[p.helpers[i]];
        if (room) n += boostHeld(roomState.get(room));
    }
    return n;
}

/** How many of a room's labs hold the upgrade boost for the crew it spawns (industry.planLabs). */
function boostLabs(name) {
    const p = mem();
    if (!p) return 0;
    const room = Game.rooms[p.room];
    if (!room || !room.controller) return 0;
    if (name === p.room) {
        if (p.state === 'fill') return stockOf(room) >= fillTo() * (CFG.gatherAt - 0.1) ? 4 : 0;
        return room.controller.my && room.controller.level >= (CFG.crewFed ? 6 : 7) ? (CFG.crewFed && room.controller.level >= 7 ? 3 : 2) : 0;
    }
    return p.state !== 'fill' && !there(room) && p.helpers && p.helpers.indexOf(name) !== -1 && room.controller.level < (CFG.crewByDose ? 7 : CFG.boostTo) ? 2 : 0;
}

const BOOSTS = ['XGH2O', 'GH2O', 'GH'];

/** Units of the best upgrade boost the crew of this room could use: in its labs, storage and terminal. */
function boostHeld(st) {
    let n = 0;
    const all = st.labs.concat(st.storage || [], st.terminal || []);
    for (let i = 0; i < all.length; i++) for (let j = 0; j < BOOSTS.length; j++) n += all[i].store[BOOSTS[j]] || 0;
    return n;
}

/** Are two labs ready for the crew (or is there nothing to load them with)? */
function labsReady(st) {
    if (!boostLabs(st.name) || boostHeld(st) < 1200) return true;
    let n = 0;
    for (let i = 0; i < st.labs.length; i++) {
        const l = st.labs[i];
        if (BOOSTS.indexOf(l.mineralType) !== -1 && l.store[l.mineralType] >= 1200 && l.store[RESOURCE_ENERGY] >= 800) n++;
    }
    return n >= 2;
}

/** Does one lab of the room hold all that the bare WORK parts of this creep take (20 parts or more), energy included? */
function dose(creep, st) {
    let parts = 0;
    for (let i = 0; i < creep.body.length; i++) if (creep.body[i].type === WORK && !creep.body[i].boost) parts++;
    if (parts < 15) return false;
    for (let i = 0; i < st.labs.length; i++) {
        const l = st.labs[i];
        if (BOOSTS.indexOf(l.mineralType) !== -1 && l.store[l.mineralType] >= parts * 30 && l.store[RESOURCE_ENERGY] >= parts * 20) return true;
    }
    return false;
}

/** The crew's boost: true while the creep is on its way to a lab or waits for one. */
function armed(creep, m, st) {
    let parts = 0;
    for (let i = 0; i < creep.body.length; i++) if (creep.body[i].type === WORK && !creep.body[i].boost) parts++;
    if (!parts) return false;
    let best = null;
    let bestV = -Infinity;
    let all = 0;
    if (CFG.crewByDose) for (let i = 0; i < st.labs.length; i++) if (BOOSTS.indexOf(st.labs[i].mineralType) !== -1) all += Math.min(Math.floor(st.labs[i].store[st.labs[i].mineralType] / 30), Math.floor(st.labs[i].store[RESOURCE_ENERGY] / 20));
    for (let i = 0; i < st.labs.length; i++) {
        const l = st.labs[i];
        const k = BOOSTS.indexOf(l.mineralType);
        if (k === -1) continue;
        const n = Math.min(Math.floor(l.store[l.mineralType] / 30), Math.floor(l.store[RESOURCE_ENERGY] / 20), parts);
        // A whole dose at once; a part of one only from a creep that has waited long.
        if (n < (all >= parts ? Math.min(5, parts) : m.bw > 150 ? 5 : parts)) continue;
        const v = n * (3 - k) * 10 - creep.pos.getRangeTo(l);
        if (v > bestV) {
            bestV = v;
            best = l;
        }
    }
    if (best) {
        if (creep.pos.isNearTo(best)) best.boostCreep(creep, Math.min(parts, Math.floor(best.store[best.mineralType] / 30), Math.floor(best.store[RESOURCE_ENERGY] / 20)));
        else util.travel(creep, best, { range: 1 });
        return true;
    }
    if (!boostLabs(st.name) || boostHeld(st) < 300 || (m.bw = (m.bw || 0) + 1) > 400) return false;
    if (st.idle && !creep.pos.inRangeTo(st.idle, 3)) util.travel(creep, st.idle, { range: 3 });
    else util.markIdle(creep);
    return true;
}

/** On the climb the crew stands all round the terminal of the cycling room: what is in there only the mover gets at. */
function walled(name) {
    if (!CFG.moverGoods || !isPraise(name)) return false;
    const p = mem();
    const room = Game.rooms[name];
    return !!(room && room.storage && room.terminal && room.controller && room.controller.my && room.controller.level >= 6 && p.state === 'climb' && layout(room).direct);
}

/** From level 6 on the crew takes its boost in the cycling room when it arrives: boosted at home it walked a fifth of its life. */
function there(room) {
    return !!(CFG.boostThere && room && room.controller && room.controller.my && room.controller.level >= 6 && mem() && mem().state !== 'fill');
}

/** At the labs of the cycling room: as many of the bare ones at a time as there are whole doses, those with the longest life ahead first. */
function turn(creep, st) {
    if (!there(st.room)) return true;
    return util.cache('praiseTurn', () => {
        const ok = {};
        const labs = st.labs.filter(l => BOOSTS.indexOf(l.mineralType) !== -1).map(l => Math.min(Math.floor(l.store[l.mineralType] / 30), Math.floor(l.store[RESOURCE_ENERGY] / 20)));
        crew('praiser').filter(c => c.room.name === st.name && !c.spawning && !c.memory.ub && c.ticksToLive > CFG.lateBoost && bare(c) >= 15)
            .sort((a, b) => b.ticksToLive - a.ticksToLive).forEach(c => {
                const n = bare(c);
                const i = labs.findIndex(k => k >= n);
                if (i < 0) return;
                labs[i] -= n;
                ok[c.name] = true;
            });
        return ok;
    })[creep.name] === true;
}

/** WORK parts of a creep without boost. */
function bare(creep) {
    let n = 0;
    for (let i = 0; i < creep.body.length; i++) if (creep.body[i].type === WORK && !creep.body[i].boost) n++;
    return n;
}

/** Whole doses of the upgrade boost for an upgrader of `work` WORK that the room has, less those its crew still waits for. */
function doses(st, work) {
    let n = boostHeld(st);
    const list = crew('praiser');
    const all = isPraise(st.name) && there(st.room);
    for (let i = 0; i < list.length; i++) {
        if (all) {
            if (list[i].spawning || (!list[i].memory.ub && list[i].ticksToLive > CFG.lateBoost)) n -= bare(list[i]) * 30;
        } else if (list[i].memory.home === st.name && !list[i].memory.boosted) n -= util.countParts(list[i], WORK) * 30;
    }
    return Math.max(0, Math.floor(n / (work * 30)));
}

/** May the crew go without boost now: with more energy at hand than it can boost, or with nobody at the controller. */
function bareToo(room, level) {
    return bareAll(room, level) || crewSpawned() < CFG.minWork;
}

/** ... because of the energy: all of the crew, not only so many that somebody stands there (bareFew: eight came at once, and burnt for 1,300 ticks what the boosted ones after them lacked). */
function bareAll(room, level) {
    const stock = stockOf(room);
    if (level >= 6) return stock > CFG.bareFrom;
    let left = room.controller.my ? room.controller.progressTotal - room.controller.progress : CONTROLLER_LEVELS[1];
    for (let l = level + 1; l < 6; l++) left += CONTROLLER_LEVELS[l];
    return stock > left * CFG.bareSpare;
}

/** WORK parts of the crew that stand in the room. */
function crewWork(room) {
    let n = 0;
    const list = crew('praiser');
    for (let i = 0; i < list.length; i++) if (list[i].room.name === room.name && !list[i].spawning && list[i].memory.boosted) n += list[i].getActiveBodyparts(WORK);
    return n;
}

/* ------------------------------------------------------------------ */
/* Every tick                                                           */
/* ------------------------------------------------------------------ */

function run() {
    if (CFG.auto) turns();
    const p = mem();
    if (!p) return;
    const room = Game.rooms[p.room];
    const ctrl = room && room.controller;
    if (!ctrl) return;
    begin(p, ctrl);
    if (!ctrl.my) {
        if (p.state !== 'gap') p.state = 'gap';
        return;
    }
    if (p.state === 'gap') {
        p.state = 'climb';
        p.t = Game.time;
        p.level = 1;
        util.log('Praise ' + p.room + ': claimed again with ' + stockOf(room) + ' energy in stock and ' + crewWork(room) + ' WORK at the controller');
    }
    if (p.state === 'climb' && ctrl.level !== p.level) {
        util.log('Praise ' + p.room + ': level ' + ctrl.level + ' after ' + (Game.time - p.t) + ' ticks, stock ' + stockOf(room) + ', ' + crewWork(room) + ' WORK');
        p.level = ctrl.level;
        if (ctrl.level >= 8 && p.auto) return free(p, 'level 8');
        if (ctrl.level >= 8) {
            p.state = 'fill';
            delete p.full;
            delete p.gather;
            p.cycles = (p.cycles || 0) + 1;
            p.last = Game.time - p.t;
        }
    }
    if (p.state !== 'fill' || ctrl.level < 8 || p.hold) return;
    if (stockOf(room) < fillTo() * CFG.gatherAt || crewWork(room) < Math.min(CFG.crewWork, (layout(room).stand.length - 1) * CFG.upgraderWork) * CFG.dropAt) return;
    if (!p.gather) return;
    // (Not on a tick that the once-every-so-often passes look at what we own.)
    if (Game.time % 1000 >= 997 || Game.time % 20 >= 18 || Game.time % 20 < 1) return;
    if (roomState.get(room).hostiles.length) return;
    const claimer = crew('praiseClaimer').find(c => c.pos.roomName === p.room && c.pos.isNearTo(ctrl) && c.ticksToLive > 5);
    if (!claimer) return;
    if (ctrl.unclaim() === OK) {
        p.state = 'gap';
        p.dropped = Game.time;
        util.log('Praise ' + p.room + ': given up at RCL 8 with ' + stockOf(room) + ' energy in stock');
    }
}

/* ------------------------------------------------------------------ */
/* Creeps                                                               */
/* ------------------------------------------------------------------ */

/** A room that is not at 8 yet starts with the climb: it takes all the others can spare, no unclaim needed. */
function begin(p, ctrl) {
    if (p.state) return;
    p.state = !ctrl.my || ctrl.level >= 8 ? 'fill' : 'climb';
    p.t = Game.time;
    p.level = ctrl.level;
}

/** Is there energy beside this place? */
function fed(room, lay, s) {
    if (!lay.direct) return true;
    const list = [room.storage, room.terminal];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t && Math.max(Math.abs(t.pos.x - s[0]), Math.abs(t.pos.y - s[1])) <= 1 && (t.store[RESOURCE_ENERGY] || 0) >= 1000) return true;
    }
    return false;
}

const served = {};

/**
 * Below level 6 the terminal takes nothing in: once it is empty half of the crew stands beside nothing, and the
 * other half burnt 200 a tick instead of 440 (in the first whole cycle the room ran dry of time, not of energy).
 * So one that stands beside a store with energy hands some on to a neighbour that does not. (Transfer, withdraw and
 * upgrade are carried out in the same tick, in that order.)
 */
function handOver(creep, room, lay, others) {
    if (!lay.direct || !creep.memory.spot || !fed(room, lay, creep.memory.spot)) return;
    const have = creep.store[RESOURCE_ENERGY] || 0;
    let best = null;
    let least = Infinity;
    for (let i = 0; i < others.length; i++) {
        const o = others[i];
        if (o === creep || o.spawning || o.room.name !== room.name || !o.memory.spot || served[o.name] === Game.time || !creep.pos.isNearTo(o)) continue;
        if (!o.pos.isEqualTo(o.memory.spot[0], o.memory.spot[1]) || fed(room, lay, o.memory.spot)) continue;
        const n = o.store[RESOURCE_ENERGY] || 0;
        if (n < least && n < o.getActiveBodyparts(WORK) * 3) {
            least = n;
            best = o;
        }
    }
    if (!best) return;
    const n = Math.min(have, best.store.getFreeCapacity(), best.getActiveBodyparts(WORK) * 2);
    if (n < 10 || creep.transfer(best, RESOURCE_ENERGY, n) !== OK) return;
    served[best.name] = Game.time;
}

function praiser(creep, m, h) {
    const p = mem();
    const room = Game.rooms[m.praise];
    if (!p || !room) {
        h.recycle(creep);
        return;
    }
    if (!m.boosted) {
        const st = h.homeState(creep);
        if (!there(room) && st && creep.room.name === st.name && armed(creep, m, st)) return;
        m.boosted = Game.time;
    }
    const ctrl = room.controller;
    if (creep.room.name !== m.praise) {
        util.travel(creep, ctrl, { range: 3 });
        return;
    }
    // Came without boost (its room had none, or it waited in vain): it takes it here as soon as a lab has a whole dose, energy included.
    if (CFG.crewFed && m.boosted && ctrl.my && ctrl.level >= 6 && creep.ticksToLive > CFG.lateBoost && !m.ub) {
        const own = roomState.get(room);
        if (own.labs.length >= 3 && dose(creep, own) && turn(creep, own) && armed(creep, m, own)) return;
    }
    // Near its end: half of its boost comes out again at the labs here.
    if (CFG.crewByDose && CFG.crewBack && h.giveBoostBack && ctrl.my && ctrl.level >= 6 && (m.ub || creep.ticksToLive <= 300)) {
        const own = roomState.get(room);
        if (own.labs.length >= 3 && h.giveBoostBack(creep, m, own)) {
            if (m.ub) delete m.spot;
            return;
        }
    }
    const lay = layout(room);
    const others = crew('praiser');
    const kept = p.state !== 'climb' && lay.claim ? lay.claim.join() : '';
    const valid = m.spot && lay.stand.some(s => s[0] === m.spot[0] && s[1] === m.spot[1]) && m.spot.join() !== kept;
    const at = valid && creep.pos.isEqualTo(m.spot[0], m.spot[1]);
    // A new place: at first, and one further in beside its own that has come free.
    if (!valid || (at && Game.time % 3 === 0)) {
        const taken = {};
        for (let i = 0; i < others.length; i++) if (others[i] !== creep && others[i].memory.spot) taken[others[i].memory.spot.join()] = true;
        const here = valid ? lay.rank[m.spot[0] * 50 + m.spot[1]] : -1;
        const out = valid && !lay.inner[m.spot.join()];
        let best = null;
        let dry = null;
        for (let i = 0; i < lay.stand.length; i++) {
            const s = lay.stand[i];
            if (taken[s.join()] || s.join() === kept) continue;
            // (From the second row into any free place of the first.)
            if (valid && (!creep.pos.isNearTo(s[0], s[1]) || (out ? !lay.inner[s.join()] : lay.rank[s[0] * 50 + s[1]] <= here))) continue;
            // A newcomer leaves a place to the one of the second row beside it and takes that one's: it need not get past it.
            if (!valid && lay.outer.length && lay.inner[s.join()] && others.some(o => o !== creep && o.room.name === room.name && o.memory.spot && !lay.inner[o.memory.spot.join()] &&
                o.pos.isEqualTo(o.memory.spot[0], o.memory.spot[1]) && o.pos.isNearTo(s[0], s[1]))) continue;
            if (fed(room, lay, s)) {
                best = s;
                break;
            }
            if (!dry) dry = s;
        }
        if (best || (!valid && dry)) m.spot = best || dry;
        else if (!valid) delete m.spot;
        // The store beside it is empty: over to a place where there is energy.
        if (valid && !best && !fed(room, lay, m.spot)) {
            const s = lay.stand.find(q => !taken[q.join()] && q.join() !== kept && fed(room, lay, q));
            if (s) m.spot = s;
        }
    }
    if (ctrl.my && (creep.store[RESOURCE_ENERGY] || 0) > 0 && creep.pos.inRangeTo(ctrl, 3)) creep.upgradeController(ctrl);
    if (m.spot && !creep.pos.isEqualTo(m.spot[0], m.spot[1])) {
        const at = new RoomPosition(m.spot[0], m.spot[1], room.name);
        util.travel(creep, at, { range: 0 });
        if (!creep.pos.inRangeTo(at, 1)) return;
    } else if (m.spot) util.park(creep);
    else if (!creep.pos.inRangeTo(ctrl, 3)) util.travel(creep, ctrl, { range: 3 });
    const work = creep.getActiveBodyparts(WORK);
    if (m.spot && creep.pos.isEqualTo(m.spot[0], m.spot[1])) handOver(creep, room, lay, others);
    if (creep.store.getFreeCapacity() < Math.min(work, creep.store.getCapacity() / 2) || m.ubw) return;
    // The fullest thing beside it.
    let best = null;
    let most = 0;
    const list = creep.pos.findInRange(FIND_STRUCTURES, 1);
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s.store || (s.structureType !== STRUCTURE_CONTAINER && s.structureType !== STRUCTURE_LINK && s.structureType !== STRUCTURE_STORAGE && s.structureType !== STRUCTURE_TERMINAL)) continue;
        const n = s.store[RESOURCE_ENERGY] || 0;
        if (n > most) {
            most = n;
            best = s;
        }
    }
    if (best) creep.withdraw(best, RESOURCE_ENERGY);
    else {
        const drop = creep.pos.findInRange(FIND_DROPPED_RESOURCES, 1).find(r => r.resourceType === RESOURCE_ENERGY);
        if (drop) creep.pickup(drop);
    }
}

function praiseCarrier(creep, m, h) {
    const p = mem();
    const room = Game.rooms[m.praise];
    if (!p || !room || !room.storage) {
        h.recycle(creep);
        return;
    }
    const stor = room.storage;
    const term = room.terminal;
    if (creep.room.name !== m.praise) {
        util.travel(creep, stor, { range: 2 });
        return;
    }
    const used = creep.store[RESOURCE_ENERGY] || 0;
    const climb = p.state !== 'fill' || crewWork(room) > 0;
    if (used === 0) m.load = false;
    // What does not belong in a feed (batteries, minerals) goes to the storage or the terminal.
    for (const r in creep.store) {
        if (r === RESOURCE_ENERGY || !creep.store[r]) continue;
        const to = term && term.store.getFreeCapacity() > 5000 ? term : stor;
        if (creep.pos.isNearTo(to)) creep.transfer(to, r);
        else util.travel(creep, to, { range: 1 });
        return;
    }
    if (used === 0) {
        const mess = messIn(room);
        if (mess && crew('praiseCarrier').every(c => c === creep || c.memory.clean !== Game.time)) {
            m.clean = Game.time;
            if (creep.pos.isNearTo(mess[0])) creep.withdraw(mess[0], mess[1]);
            else util.travel(creep, mess[0], { range: 1 });
            return;
        }
    }
    if (!m.load) {
        // At 8 the terminal is emptied into the storage; on the climb both feed the controller, the
        // terminal first from level 6 on (so that it takes more in).
        const level = room.controller.my ? room.controller.level : 1;
        const inTerm = term ? Math.max(0, (term.store[RESOURCE_ENERGY] || 0) - (level >= 6 ? CFG.terminalKeep : 0)) : 0;
        const inStor = stor.store[RESOURCE_ENERGY] || 0;
        let from = null;
        if (!climb) from = inTerm > 5000 && stor.store.getFreeCapacity() > 5000 ? term : null;
        else if (level >= 6 && inTerm > 20000) from = term;
        else if (inStor >= inTerm * 0.2 && inStor > 0) from = stor;
        else if (inTerm > 0) from = term;
        if (!from) {
            util.markIdle(creep);
            if (!creep.pos.inRangeTo(stor, 3)) util.travel(creep, stor, { range: 2 });
            return;
        }
        if (!creep.pos.isNearTo(from)) {
            util.travel(creep, from, { range: 1 });
            return;
        }
        if (creep.withdraw(from, RESOURCE_ENERGY) === OK) m.load = true;
        delete m.feed;
        return;
    }
    if (!climb) {
        if (creep.pos.isNearTo(stor)) creep.transfer(stor, RESOURCE_ENERGY);
        else util.travel(creep, stor, { range: 1 });
        return;
    }
    const lay = layout(room);
    // The emptiest feed, what the others are bringing it and what is burnt on the way counted.
    const coming = {};
    const others = crew('praiseCarrier');
    for (let i = 0; i < others.length; i++) {
        const o = others[i];
        if (o !== creep && o.memory.feed) coming[o.memory.feed] = (coming[o.memory.feed] || 0) + (o.store[RESOURCE_ENERGY] || 0);
    }
    const burn = burnAt(room, lay);
    let best = null;
    let bestN = Infinity;
    for (let i = 0; i < lay.feeds.length; i++) {
        const f = lay.feeds[i];
        const box = room.lookForAt(LOOK_STRUCTURES, f[0], f[1]).find(s => s.structureType === STRUCTURE_CONTAINER);
        if (!box) continue;
        const k = f.join();
        const d = creep.pos.getRangeTo(box);
        const n = (box.store[RESOURCE_ENERGY] || 0) + (coming[k] || 0) - (burn[k] || 0) * (d + 2) - (m.feed === k ? 300 : 0);
        if (n < bestN) {
            bestN = n;
            best = box;
        }
    }
    if (!best || (!m.feed && bestN + used > best.store.getCapacity())) {
        // Nothing takes the load yet: wait by the storage, out of the crew's way.
        if (!creep.pos.inRangeTo(stor, 1)) util.travel(creep, stor, { range: 1 });
        else util.markIdle(creep);
        return;
    }
    m.feed = best.pos.x + ',' + best.pos.y;
    if (!creep.pos.isNearTo(best)) {
        util.travel(creep, best, { range: 1 });
        return;
    }
    if (best.store.getFreeCapacity() > 0) creep.transfer(best, RESOURCE_ENERGY);
}

/**
 * Stands beside the storage and the terminal and evens them out, 400 a tick (a transfer and a withdraw in the same
 * tick): from level 6 on everything arrives in the terminal, and the half of the crew beside the storage had nothing.
 */
function praiseMover(creep, m, h) {
    const p = mem();
    const room = Game.rooms[m.praise];
    if (!p || !room || !room.storage || !room.terminal) {
        h.recycle(creep);
        return;
    }
    const lay = layout(room);
    if (!lay.mid) {
        h.recycle(creep);
        return;
    }
    if (creep.room.name !== m.praise || !creep.pos.isEqualTo(lay.mid[0], lay.mid[1])) {
        util.travel(creep, new RoomPosition(lay.mid[0], lay.mid[1], m.praise), { range: 0 });
        return;
    }
    util.park(creep);
    const level = room.controller.my ? room.controller.level : 1;
    const stor = room.storage;
    const term = room.terminal;
    const inS = stor.store[RESOURCE_ENERGY] || 0;
    const inT = term.store[RESOURCE_ENERGY] || 0;
    const full = creep.store.getCapacity();
    // Into the storage from level 4 on, into the terminal from 6: there, what the crew beside it needs, no more.
    let from = null;
    let to = null;
    if (level >= 4 && inT > Math.max(p.state === 'fill' ? 0 : inS * 0.3, CFG.terminalKeep) && stor.store.getFreeCapacity() >= full) {
        from = term;
        to = stor;
    } else if (level >= 6 && inT < CFG.terminalKeep && inS > CFG.terminalKeep * 2) {
        from = stor;
        to = term;
    }
    // The crew stands all round the terminal: what the labs want of it goes to the storage by this creep's hands.
    if (CFG.moverGoods && level >= 6 && p.state !== 'fill') {
        const aboard = Object.keys(creep.store).find(r => r !== RESOURCE_ENERGY && creep.store[r] > 0);
        if (aboard) creep.transfer(stor, aboard);
        const r = stor.store.getFreeCapacity() >= full * 2 ? labGoods(room, term) : null;
        const free = creep.store.getFreeCapacity();
        if (r && free > 0) {
            creep.withdraw(term, r, Math.min(free, term.store[r]));
            if (aboard) return;
            from = null;
        } else if (aboard) return;
        if (r && free <= 0 && creep.store[RESOURCE_ENERGY]) {
            creep.transfer(stor, RESOURCE_ENERGY);
            return;
        }
    }
    const load = creep.store[RESOURCE_ENERGY] || 0;
    if (load) {
        const into = to || (level >= 4 ? stor : null);
        if (into) creep.transfer(into, RESOURCE_ENERGY);
    }
    // Half a load at a time: the game lets a creep take in what it had room for at the start of the tick, so it can hand
    // over and load on every tick only with half of its room empty.
    if (from && creep.store.getFreeCapacity() > 0) creep.withdraw(from, RESOURCE_ENERGY, Math.min(creep.store.getFreeCapacity(), full / 2, from.store[RESOURCE_ENERGY]));
}

/** What lies in the terminal and is wanted at the labs: the crew's boost first. */
function labGoods(room, term) {
    for (let i = 0; i < BOOSTS.length; i++) if ((term.store[BOOSTS[i]] || 0) > 0) return BOOSTS[i];
    const want = util.roomHeap(room.name).labWant || {};
    for (const id in want) {
        const w = want[id];
        if (w && w.r && !w.out && w.r !== RESOURCE_ENERGY && (term.store[w.r] || 0) > 0) return w.r;
    }
    return null;
}

/** Energy the crew standing at each feed burns a tick. */
function burnAt(room, lay) {
    if (lay.burnT === Game.time) return lay.burn;
    lay.burnT = Game.time;
    const out = lay.burn = {};
    const cap = room.controller.my && room.controller.level >= 8;
    const list = crew('praiser');
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c.room.name !== room.name || !c.memory.spot || !c.pos.isEqualTo(c.memory.spot[0], c.memory.spot[1])) continue;
        const f = lay.feeds.find(g => Math.max(Math.abs(g[0] - c.pos.x), Math.abs(g[1] - c.pos.y)) <= 1);
        if (f) out[f.join()] = (out[f.join()] || 0) + (cap ? 1 : c.getActiveBodyparts(WORK));
    }
    return out;
}

/** [container, resource] of a feed that holds something else than energy. */
function messIn(room) {
    const feeds = layout(room).feeds;
    for (let i = 0; i < feeds.length; i++) {
        const box = room.lookForAt(LOOK_STRUCTURES, feeds[i][0], feeds[i][1]).find(s => s.structureType === STRUCTURE_CONTAINER);
        if (!box) continue;
        for (const r in box.store) if (r !== RESOURCE_ENERGY && box.store[r] > 0) return [box, r];
    }
    return null;
}

function praiseClaimer(creep, m, h) {
    const p = mem();
    const room = Game.rooms[m.praise];
    if (!p || (room && room.controller.my && p.state === 'climb')) {
        creep.suicide();
        return;
    }
    if (!room || creep.room.name !== m.praise) {
        util.travel(creep, room ? room.controller : util.roomCenter(m.praise), { range: 1 });
        return;
    }
    // Its own tile beside the controller, which the crew leaves free.
    const spot = layout(room).claim;
    if (spot && !creep.pos.isEqualTo(spot[0], spot[1])) util.travel(creep, new RoomPosition(spot[0], spot[1], room.name), { range: 0 });
    if (!creep.pos.isNearTo(room.controller)) {
        if (!spot) util.travel(creep, room.controller, { range: 1 });
        return;
    }
    if (!room.controller.my) {
        const res = creep.claimController(room.controller);
        if (res !== OK) util.warn('Praise ' + p.room + ': the claim failed (' + res + ')');
    } else util.park(creep);
}

/** The cycling room and its helpers: their labs make the strong boost for the crew also while the empire is short of it. */
function crewRoom(name) {
    const p = Memory.empire && Memory.empire.praise;
    return !!p && (p.room === name || (p.helpers || []).indexOf(name) !== -1);
}

module.exports = { crewRoom,
    crewWaits, lacksBoost, walled,
    isPraise, climbing, gap, site, survey, reserved, wantsEnergy, plan, run, stockOf, mem, boostLabs, boostKeep,
    roles: { praiser, praiseCarrier, praiseClaimer, praiseMover },
};
