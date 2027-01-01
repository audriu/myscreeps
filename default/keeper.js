/**
 * Keeper mining: a source keeper room next to one of ours (config.keeper). A `keeperKiller`
 * (ranged and heal) shoots each keeper dead from three tiles off; the keeper's 100 a tick at
 * that range is less than the killer heals. A lair makes its next keeper 300 ticks after the
 * last is gone, and the killer is at the lair that is next by then.
 *
 * The sources (three of 4000 each): a `keeperMiner` stands on a container at each, which it
 * builds and mends itself, and `keeperHauler`s carry the energy to the home's storage. With a
 * keeper at their source, or its lair about to make one, they wait a few tiles off (`rest`).
 *
 * The mineral, while the empire is short of it: a `keeperMiner` works it and hands each
 * harvest to a `keeperHauler` beside it; both step out of the room, into the home room, while
 * a keeper is about or its lair is about to make one.
 *
 * Memory.empire.keeperMines = { ROOM: { from, at, lost, k, t, dig, mineral: [x, y], lair: [x, y],
 *   spot: [x, y], guard: [x, y], src: [{ id, x, y, lair, spot, guard, rest, w, d }] } }: the
 *   mines being worked (`dig`: the mineral too; `src`: the sources, each with the miner's tile,
 *   the killer's, where to wait, the walk there from the miner's tile and from the home's
 *   storage; `away`: NPC invaders keep everyone out until then, `squad`: the killers that go
 *   in together against them, { n, t, need, go, lost }, `rally`: where they gather, `beaten`:
 *   one killer alone lost to a raid, until then two go). Memory.empire.keeperSkip = { ROOM: tick }: rooms left alone until then (nothing
 *   there can be worked, killers lost).
 * Memory.empire.keeper = false stops it all (the creeps go home and are recycled).
 */
const config = require('config');
const util = require('util');
const lines = require('lines');
const industry = require('industry');
const roomState = require('roomState');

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
 * Where the work on the thing at `m` (a mineral or a source) is done, from the room's terrain
 * and what the scouts saw: the tile beside it the miner stands on, the lair whose keeper
 * guards it, and the killer's tile (three from that lair, as near the miner's tile as that
 * allows). Null when it cannot be worked: no free tile beside it, no lair near it, or a
 * second lair close by.
 */
/** The same in the middle room of a sector, which has sources and a mineral but no keepers. */
function quietAt(name, m) {
    const terrain = Game.map.getRoomTerrain(name);
    let spot = null;
    let bestN = -1;
    for (let i = 0; i < DIRS.length; i++) {
        const p = [m[0] + DIRS[i][0], m[1] + DIRS[i][1]];
        if (p[0] < 1 || p[0] > 48 || p[1] < 1 || p[1] > 48 || terrain.get(p[0], p[1]) === TERRAIN_MASK_WALL) continue;
        let n = 0;
        for (let j = 0; j < DIRS.length; j++) if (terrain.get(p[0] + DIRS[j][0], p[1] + DIRS[j][1]) !== TERRAIN_MASK_WALL) n++;
        if (n > bestN) {
            bestN = n;
            spot = p;
        }
    }
    return spot ? { lair: null, spot, guard: spot } : null;
}

function layoutAt(name, intel, m) {
    const lairs = intel.lairs || [];
    if (!lairs.length) return quietAt(name, m);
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
    return { lair, spot, guard };
}

/** The mineral's layout: { mineral, lair, spot, guard }, or null. */
function layout(name, intel) {
    if (!intel || !intel.min) return null;
    const m = [intel.min.x, intel.min.y];
    const where = layoutAt(name, intel, m);
    return where ? { mineral: m, lair: where.lair, spot: where.spot, guard: where.guard } : null;
}

/**
 * Where the creeps of a source wait while its keeper is about: the tile nearest the miner's
 * by the walk (swamp counts five) that no keeper of the room reaches, `rest` tiles from every
 * lair and from what each guards. { rest: [x, y], w: ticks to walk there }, or null.
 */
function restFor(name, intel, spot) {
    const terrain = Game.map.getRoomTerrain(name);
    const centres = util.keeperCentres(intel);
    const far = (x, y) => {
        for (let i = 0; i < centres.length; i++) if (Math.max(Math.abs(centres[i][0] - x), Math.abs(centres[i][1] - y)) < CFG.rest) return false;
        return true;
    };
    const dist = new Uint16Array(2500).fill(65535);
    const buckets = [[spot[0] * 50 + spot[1]]];
    dist[spot[0] * 50 + spot[1]] = 0;
    for (let d = 0; d < buckets.length && d <= 80; d++) {
        const list = buckets[d];
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
            const k = list[i];
            if (dist[k] !== d) continue;
            const x = Math.floor(k / 50);
            const y = k % 50;
            if (x >= 2 && x <= 47 && y >= 2 && y <= 47 && far(x, y)) return { rest: [x, y], w: d };
            for (let j = 0; j < DIRS.length; j++) {
                const nx = x + DIRS[j][0];
                const ny = y + DIRS[j][1];
                if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
                const t = terrain.get(nx, ny);
                if (t === TERRAIN_MASK_WALL) continue;
                const nd = d + (t === TERRAIN_MASK_SWAMP ? 5 : 1);
                const nk = nx * 50 + ny;
                if (nd < dist[nk]) {
                    dist[nk] = nd;
                    (buckets[nd] || (buckets[nd] = [])).push(nk);
                }
            }
        }
    }
    return null;
}

/**
 * The way from the home's storage to a miner's tile: { d: ticks a creep with a MOVE a part
 * walks it (no roads; swamp counts five), rest: the last tile of it no keeper of the room
 * reaches, w: ticks from the miner's tile back to that }, or null. The creeps of a source wait
 * on the way in, not beyond the keeper: a miner sent to a rest tile on the far side walked
 * past the lair as it made one.
 */
function approach(st, name, intel, spot, via) {
    const res = PathFinder.search(st.storage.pos, { pos: at(spot, name), range: 0 }, {
        plainCost: 2,
        swampCost: 10,
        maxRooms: 2 + (via ? via.length : 0),
        maxOps: 8000 * (1 + (via ? via.length : 0)),
        roomCallback: rn => (rn === st.name || rn === name || (via && via.indexOf(rn) !== -1) ? util.routeMatrix(rn) : false),
    });
    if (res.incomplete || !res.path.length) return null;
    const centres = util.keeperCentres(intel);
    const far = p => {
        if (p.roomName !== name || p.x < 2 || p.x > 47 || p.y < 2 || p.y > 47) return false;
        for (let i = 0; i < centres.length; i++) if (Math.max(Math.abs(centres[i][0] - p.x), Math.abs(centres[i][1] - p.y)) < CFG.rest) return false;
        return true;
    };
    let d = 0;
    let w = 0;
    let rest = null;
    for (let i = res.path.length - 1; i >= 0; i--) {
        const p = res.path[i];
        const ticks = Game.map.getRoomTerrain(p.roomName).get(p.x, p.y) === TERRAIN_MASK_SWAMP ? 5 : 1;
        d += ticks;
        if (rest) continue;
        if (far(p)) rest = [p.x, p.y];
        else w += ticks;
    }
    if (!rest) {
        // The whole way lies in some keeper's reach: the nearest tile that does not.
        const other = restFor(name, intel, spot);
        if (!other) return null;
        rest = other.rest;
        w = other.w;
    }
    return { d, rest, w };
}

/** The sources of a keeper room that can be worked from `st`: [{ id, x, y, lair, spot, guard, rest, w, d }]. */
function sourceSites(st, name, intel, via) {
    const out = [];
    const src = (intel && intel.src) || [];
    for (let i = 0; i < src.length; i++) {
        const m = [src[i].x, src[i].y];
        const where = layoutAt(name, intel, m);
        const way = where && approach(st, name, intel, where.spot, via);
        if (!way) continue;
        out.push({ id: src[i].id, x: m[0], y: m[1], lair: where.lair, spot: where.spot, guard: where.guard, rest: way.rest, w: way.w, d: way.d });
    }
    return out;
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

/** Is the mineral the scouts saw there to be dug (not empty, or grown back since)? */
function grown(intel) {
    return !!intel && !!intel.min && !(intel.min.a === 0 && !(intel.min.r && Game.time >= intel.min.r));
}

function sourcesOf(mine) {
    return CFG.sources && mine.src && mine.src.length ? mine.src : [];
}

/** Killers that die young are counted (mine.lost); two and the room is left alone for a while. */
function countLosses(name, mine) {
    mine.k = mine.k || {};
    for (const n in mine.k) {
        if (Game.creeps[n]) continue;
        // (One lost in a squad's fight is that squad's affair: command.)
        if (mine.k[n] > CFG.oldAge && !(mine.squad && (mine.squad.go || mine.squad.lost))) {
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
    lines.forget(name);
    if (skipFor) skips()[name] = Game.time + skipFor;
}

/** May the creeps of a mine farther out cross this room: ours, a highway, a remote, a mine of ours, nobody's. */
function crossable(name, all, intel) {
    if (util.isAvoided(name)) return false;
    if (util.isOwned(name) || util.isHighway(name)) return true;
    const i = intel[name];
    if (util.isKeeperRoom(name)) return !!all[name] && !all[name].core;
    if (Memory.empire.remotes && Memory.empire.remotes[name]) return true;
    return !!i && !i.owner && !i.towers && !i.core;
}

/** Keeper rooms within config.keeper.depth rooms of a home: [{ name, via: [rooms in between] }]. */
function inReach(st, all, intel) {
    const out = [];
    const seen = { [st.name]: [] };
    let front = [st.name];
    for (let d = 1; d <= CFG.depth && front.length; d++) {
        const next = [];
        for (let i = 0; i < front.length; i++) {
            const exits = util.exitRooms(front[i]);
            for (let j = 0; j < exits.length; j++) {
                const to = exits[j];
                if (seen[to]) continue;
                seen[to] = front[i] === st.name ? [] : seen[front[i]].concat(front[i]);
                if (util.isKeeperRoom(to)) out.push({ name: to, via: seen[to] });
                if (crossable(to, all, intel)) next.push(to);
            }
        }
        front = next;
    }
    return out;
}

/** Share of its spawn time a room spends on the creeps it keeps alive. */
function spawnLoad(st) {
    let ticks = 0;
    for (const n in Game.creeps) {
        const c = Game.creeps[n];
        if (c.memory.home !== st.name) continue;
        ticks += c.body.length * CREEP_SPAWN_TIME / (util.countParts(c, CLAIM) ? CREEP_CLAIM_LIFE_TIME : CREEP_LIFE_TIME);
    }
    return ticks / Math.max(1, st.activeSpawns.length);
}

const measured = {};

function start(states) {
    const all = mines();
    const skip = skips();
    const intel = (Memory.empire && Memory.empire.intel) || {};
    const scouts = [];
    if (Object.keys(all).length >= CFG.max) return scouts;
    const per = {};
    let young = {};
    for (const name in all) {
        per[all[name].from] = (per[all[name].from] || 0) + 1;
        // (A home takes its next mine on when the creeps of the last one are there.)
        const from = states.find(s => s.name === all[name].from);
        if (Game.time - all[name].at < CFG.startEvery || (CFG.staged && from && !complete(from, all[name], name))) young[all[name].from] = true;
    }
    let best = null;
    const asked = {};
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (!homeOk(st) || young[st.name] || (st.storage.store[RESOURCE_ENERGY] || 0) < CFG.minEnergy) continue;
        if ((per[st.name] || 0) >= (CFG.perHome[st.rcl] || 0)) continue;
        // (Its own spawns, or those of the rooms around that build for it.)
        if (CFG.helpRange ? !builders(st, states).some(b => { const o = states.find(q => q.name === b.name); return o && busyShare(o) < CFG.maxLoad; }) : spawnLoad(st) > CFG.maxLoad) continue;
        const list = inReach(st, all, intel);
        for (let j = 0; j < list.length; j++) {
            const name = list[j].name;
            const via = list[j].via;
            if (all[name] || (skip[name] && Game.time < skip[name]) || util.isAvoided(name)) continue;
            const it = intel[name];
            if (!it || !it.min) {
                if (!asked[name]) scouts.push({ home: st.name, name });
                asked[name] = true;
                continue;
            }
            if (it.core) continue;
            const key = st.name + '>' + name + '>' + via.join();
            let hit = measured[key];
            if (!hit || Game.time - hit.t > 3000) hit = measured[key] = { t: Game.time, src: CFG.sources ? sourceSites(st, name, it, via) : [] };
            const src = hit.src;
            if (!src.length) continue;
            // What it brings home a tick: a source's 13.3 and its keeper's corpse less the haulers' bodies over that way.
            let v = it.lairs && it.lairs.length ? -CFG.killerEnergy / CREEP_LIFE_TIME : 0;
            for (let k = 0; k < src.length; k++) v += 11 * (1 - (2 * src[k].d + 20) / 750) - 0.9;
            if (v < CFG.minValue) continue;
            if (!best || v > best.v) best = { v, st, name, via, src, it };
        }
    }
    if (best) {
        const st = best.st;
        const name = best.name;
        const it = best.it;
        const dig = short(it.min.t) && grown(it);
        const where = dig ? layout(name, it) : null;
        all[name] = Object.assign({ from: st.name, t: it.min.t, at: Game.time, lost: 0, dig: !!where, via: best.via }, where || {});
        all[name].src = CFG.staged ? best.src.slice().sort((a, b) => a.d - b.d) : best.src;
        if (!(it.lairs && it.lairs.length)) all[name].quiet = true;
        util.log('Keeper mine ' + name + ': ' + st.name + ' takes ' + [
            where ? 'its ' + it.min.t : null,
            best.src.length + ' of its sources (' + best.src.map(x => x.d).join(', ') + ' ticks from the storage' + (best.via.length ? ' by way of ' + best.via.join(', ') : '') + ', about ' + best.v.toFixed(1) + ' energy a tick)',
        ].filter(Boolean).join(' and '));
    }
    return scouts;
}

/**
 * Energy haulers a mine's sources need: what the sources make over the round trips, in
 * loads. A source gives srcShare of its 4000 (its miner is away while a keeper lives), and
 * its keeper leaves srcCorpse when it is shot, once in the same 300 ticks.
 */
function haulersWanted(st, src, name) {
    const road = lines.ready(name);
    const load = (config.lines.enabled ? (road ? 30 : 23) : util.clamp(Math.floor(Math.min(st.cap, CFG.srcHaulerEnergy) / 100), 1, 25)) * CARRY_CAPACITY;
    const rate = (CFG.srcShare * SOURCE_ENERGY_KEEPER_CAPACITY + (CFG.srcGather ? CFG.srcCorpse || 0 : 0)) / ENERGY_REGEN_TIME;
    let need = 0;
    if (!src.length) return 0;
    for (let i = 0; i < src.length; i++) need += rate * (2 * ((road && lines.length(name, i)) || src[i].d || CFG.walk) + 20);
    const more = (mines()[name] && mines()[name].xh) || 0;
    return util.clamp(Math.ceil(need * CFG.srcMargin / load) + Math.round(more * src.length / Math.max(1, sourcesOf(mines()[name] || {}).length)), 1, CFG.srcHaulers);
}

/** The mine's creeps of a role that live (those in the spawn too): `src` a miner's source, `load` what a hauler carries. */
function staff(name, role, load) {
    const by = util.cache('keeperStaff', () => {
        const out = {};
        for (const n in Game.creeps) {
            const m = Game.creeps[n].memory;
            if (!m.mine) continue;
            const k = m.mine + '|' + m.role + '|' + (m.role === 'keeperMiner' ? (m.src === -1 ? 'm' : 'e') : m.load || '');
            out[k] = (out[k] || 0) + 1;
        }
        return out;
    });
    return by[name + '|' + role + '|' + load] || 0;
}

/**
 * How many of a mine's sources are worked: the next one is opened when the haulers of those before it are
 * there. All of it at once took a home's whole store (13 haulers and 6 miners, 40,000 energy), nobody
 * could be replaced then and 22,000 energy lay rotting in the mine.
 */
function opened(st, mine, name) {
    const src = sourcesOf(mine);
    if (!CFG.staged || !st) return src.length;
    const have = staff(name, 'keeperHauler', 'e');
    let n = Math.min(1, src.length);
    while (n < src.length && have >= haulersWanted(st, src.slice(0, n), name)) n++;
    return n;
}

/**
 * One hauler more when energy piles up at the sources though all of them are there (a full container spills and
 * rots, 5 to 8 a tick in a mine), one fewer when they stand and wait: mine.xh, looked at every srcTune ticks.
 */
function tune(st, mine, name) {
    const room = Game.rooms[name];
    if (!CFG.srcTune || !room || mine.away > Game.time || Game.time < (mine.xt || 0)) return;
    // (Not after a raid either: what lies there then piled up while everyone was out.)
    if (mine.raid > Game.time - 700) return;
    mine.xt = Game.time + 50;
    const src = sourcesOf(mine);
    const n = opened(st, mine, name);
    if (!n || n < src.length) return;
    let left = 0;
    for (let i = 0; i < src.length; i++) left += waiting(room, sourceSite(mine, i));
    left /= src.length;
    mine.wa = Math.round(mine.wa == null ? left : mine.wa * 0.8 + left * 0.2);
    if (Game.time < (mine.xn || 0) || staff(name, 'keeperHauler', 'e') < haulersWanted(st, src, name)) return;
    if (mine.wa > CFG.srcFull && (mine.xh || 0) < 8) mine.xh = (mine.xh || 0) + 1;
    else if (mine.wa < CFG.srcIdle && (mine.xh || 0) > -3) mine.xh = (mine.xh || 0) - 1;
    else return;
    mine.xn = Game.time + CFG.srcTune;
}

/** Is everybody there that the mine is to have (its home takes the next one on then)? */
function complete(st, mine, name) {
    const src = sourcesOf(mine);
    return !src.length || (staff(name, 'keeperMiner', 'e') >= src.length && staff(name, 'keeperHauler', 'e') >= haulersWanted(st, src, name));
}

/** A home that is still paying for a mine: its upgraders leave it the energy (spawner.js). */
function investing(st) {
    if (off() || !CFG.staged) return false;
    return util.cache('keeperInvest|' + st.name, () => {
        const all = mines();
        for (const name in all) if (all[name].from === st.name && !(all[name].away > Game.time) && !complete(st, all[name], name)) return true;
        return false;
    });
}

/**
 * Is a raid due? The game sends one once 100,000 energy (70 to 130%) has been dug in a room since the last,
 * while a stronghold stands in the sector. A second killer that is there when it comes saves the 600 ticks
 * the mine stood still while it was spawned (20,000 energy against its 5,600).
 */
function raidDue(mine) {
    return CFG.raidReady > 0 && (mine.h || 0) >= CFG.raidReady && mine.h < CFG.raidLate;
}

/** One killer, or as many as a raid takes while there is time left for them to come and be worth it. */
function killersWanted(mine) {
    const sq = mine.squad;
    if (!sq || sq.lost || !(mine.away > Game.time)) return mine.quiet ? 0 : raidDue(mine) ? 2 : 1;
    if (mine.away - Game.time < CFG.squadLeft) return mine.quiet ? 0 : 1;
    // (Two boosted healers can keep up with two killers for the rest of their lives: one more then.)
    return sq.go && Game.time - sq.go > CFG.squadStall ? sq.n + 1 : sq.n;
}

/**
 * How busy a room's spawns are: the share of them at work, over the last few hundred ticks (looked at when
 * mines are planned). What a room builds for its neighbours' mines counts, whoever's creeps they are.
 */
function busyShare(st) {
    const rh = util.roomHeap(st.name);
    let n = 0;
    for (let i = 0; i < st.activeSpawns.length; i++) if (st.activeSpawns[i].spawning) n++;
    const now = n / Math.max(1, st.activeSpawns.length);
    if (!rh.busy) rh.busy = { t: Game.time, v: now };
    else if (Game.time > rh.busy.t) {
        const k = Math.exp(-(Game.time - rh.busy.t) / 400);
        rh.busy = { t: Game.time, v: rh.busy.v * k + now * (1 - k) };
    }
    return rh.busy.v;
}

/** The rooms that may build a mine's creeps: its home, and those within helpRange rooms of it by road. */
function builders(home, states) {
    const hit = util.roomHeap(home.name).builders;
    if (hit && Game.time - hit.t < 1000) return hit.list;
    const list = [{ name: home.name, d: 0 }];
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (st === home || !homeOk(st) || util.roomDistance(st.name, home.name) > CFG.helpRange) continue;
        const route = util.roomRoute(st.name, home.name);
        if (route && route.length <= CFG.helpRange) list.push({ name: st.name, d: route.length });
    }
    list.sort((a, b) => a.d - b.d);
    util.roomHeap(home.name).builders = { t: Game.time, list };
    return list;
}

function praiseRoom(name) {
    return require('praise').isPraise(name);
}

/**
 * Who builds the next creep of a mine: its home while its spawns have the time, else a neighbour with spawns
 * standing idle (one far mine keeps 1.4 spawns at work: homes with two had a spawn load of 0.9, half their
 * haulers were missing and 5000 to 8000 energy lay at each source, while the rooms next door built nothing).
 */
function builder(home, states, given) {
    if (!home || !CFG.helpRange) return home;
    let best = home;
    let bestV = Infinity;
    const list = builders(home, states);
    for (let i = 0; i < list.length; i++) {
        const st = states.find(s => s.name === list[i].name);
        if (!st || st.bootstrap || st.danger || !homeOk(st) || praiseRoom(st.name)) continue;
        if (st !== home && st.energy < Math.min(st.cap, CFG.helpEnergy)) continue;
        const v = busyShare(st) + (given[st.name] || 0) / Math.max(1, st.activeSpawns.length) + list[i].d * 0.12;
        if (st === home && v < CFG.helpAbove) return home;
        if (v < bestV) {
            bestV = v;
            best = st;
        }
    }
    return best;
}

function plan(wants, states) {
    const all = mines();
    if (off()) return;
    const byName = {};
    for (let i = 0; i < states.length; i++) byName[states[i].name] = states[i];
    const intel = (Memory.empire && Memory.empire.intel) || {};
    for (const name in all) {
        const mine = all[name];
        const st = byName[mine.from];
        if (!st || !homeOk(st)) {
            stop(name, mine.from + ' cannot field a killer any more', CFG.skip);
            continue;
        }
        if (mine.core) {
            stop(name, 'an invader core stands there', CFG.skip);
            continue;
        }
        // The sources of a mine that began with the mineral alone.
        if (CFG.sources && !mine.src) {
            mine.src = sourceSites(st, name, intel[name], mine.via);
            if (mine.src.length) util.log('Keeper mine ' + name + ': ' + mine.src.length + ' of its sources are mined as well');
        }
        const src = sourcesOf(mine);
        if (mine.mineral && mine.dig !== false) {
            // The mineral: until it is exhausted or the empire holds enough of it.
            const room = Game.rooms[name];
            const mineral = room ? room.lookForAt(LOOK_MINERALS, mine.mineral[0], mine.mineral[1])[0] : null;
            const totals = util.heap.stockTotals;
            let why = null;
            let wait = 0;
            if (mineral && mineral.mineralAmount === 0) {
                why = 'its ' + mine.t + ' is exhausted for ' + mineral.ticksToRegeneration + ' ticks';
                wait = mineral.ticksToRegeneration || CFG.skip;
            } else if (totals && (totals[mine.t] || 0) >= CFG.stopAbove) why = 'the empire holds ' + totals[mine.t] + ' ' + mine.t;
            if (why && !src.length) {
                stop(name, why, wait);
                continue;
            }
            if (why) {
                mine.dig = false;
                mine.digAt = Game.time + wait;
                util.log('Keeper mine ' + name + ': the mineral is left alone, ' + why);
            }
        } else if (!src.length) {
            stop(name, 'nothing there to work', CFG.skip);
            continue;
        } else if (mine.t && short(mine.t) && !(mine.digAt > Game.time)) {
            // Short of its mineral again: that is dug as well.
            const where = mine.mineral ? mine : (grown(intel[name]) ? layout(name, intel[name]) : null);
            if (where) {
                Object.assign(mine, { mineral: where.mineral, lair: where.lair, spot: where.spot, guard: where.guard, dig: true });
                util.log('Keeper mine ' + name + ': its ' + mine.t + ' is dug as well (the empire holds ' +
                    ((util.heap.stockTotals && util.heap.stockTotals[mine.t]) || 0) + ')');
            } else mine.digAt = Game.time + CFG.skip;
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
    const given = {};
    const index = roomState.creepIndex().byHome;
    for (const name in all) {
        const mine = all[name];
        const want = (role, count, priority, lead, tag, bodyKey) => {
            const w = {
                role, spawnIn: mine.from, home: mine.from, count, priority, lead, bodyKey: bodyKey || role,
                memory: Object.assign({ mine: name }, tag), match: Object.assign({ mine: name }, tag),
            };
            // How many are missing: those are shared out among the rooms that have the spawn time.
            const pool = ((index[mine.from] || {})[role] || []).filter(c => Object.keys(w.match).every(k => c.memory[k] === w.match[k]) &&
                (c.spawning || c.ticksToLive == null || c.ticksToLive > (lead || 0)));
            const lack = count - pool.length;
            if (lack > 0) {
                const st = builder(byName[mine.from], states, given);
                if (st) {
                    given[st.name] = (given[st.name] || 0) + Math.min(lack, 2);
                    w.spawnIn = st.name;
                    // (It has farther to walk.)
                    if (st.name !== mine.from && lead) w.lead = lead + 50 * util.roomDistance(st.name, mine.from);
                }
            }
            wants.push(w);
        };
        const lead = CREEP_SPAWN_TIME * MAX_CREEP_SIZE + CFG.walk;
        tune(byName[mine.from], mine, name);
        const src = sourcesOf(mine).slice(0, opened(byName[mine.from], mine, name));
        const whole = src.length === sourcesOf(mine).length;
        // The next killer is there before this one dies: the walk to the farthest source, and a wait for a free spawn.
        const far = src.reduce((n, s) => Math.max(n, (s.d || 0) + CFG.spawnWait), CFG.walk);
        // In this order: a miner without its killer only waits, a hauler without its miner too.
        // (The one a raid is waiting for comes before all but the home's own miners and haulers: the whole mine stands still.)
        const killers = killersWanted(mine);
        if (killers) want('keeperKiller', killers, killers > 1 && mine.away > Game.time ? CFG.squadPriority : CFG.priority + 2, CREEP_SPAWN_TIME * MAX_CREEP_SIZE + far, {});
        if (mine.mineral && mine.dig !== false && (whole || !CFG.staged)) {
            want('keeperMiner', 1, CFG.priority + 1, lead, { src: -1 });
            want('keeperHauler', CFG.haulers, CFG.priority, 0, { load: 'm' });
        }
        for (let i = 0; i < src.length; i++) {
            want('keeperMiner', 1, CFG.priority + 1, CREEP_SPAWN_TIME * (2 * CFG.srcWork + 4) + (src[i].d || CFG.walk), { src: i }, 'keeperSrcMiner');
        }
        if (src.length && config.lines.enabled) {
            const st = byName[mine.from];
            lines.tend(name, st, sourcesOf(mine).map(s => at(s.spot, name)), [st.name].concat(mine.via || [], [name]), whole);
            want('keeperHauler', haulersWanted(st, src, name), CFG.priority, 0, { load: 'e' }, lines.ready(name) ? 'roadHauler' : 'pavingHauler');
        } else if (src.length) want('keeperHauler', haulersWanted(byName[mine.from], src), CFG.priority, 0, { load: 'e' }, 'keeperEnergyHauler');
    }
}

function status() {
    if (off()) return '';
    const all = mines();
    const names = Object.keys(all);
    if (!names.length) return '';
    return ' keeper=' + names.map(n => n + ':' + [
        all[n].mineral && all[n].dig !== false ? all[n].t : null,
        sourcesOf(all[n]).length ? sourcesOf(all[n]).length + 'src' : null,
    ].filter(Boolean).join('+')).join(',');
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

/** The mineral as a place of work (while it is dug), or null. */
function mineralSite(mine) {
    if (!mine.mineral || mine.dig === false) return null;
    return { i: -1, at: mine.mineral, lair: mine.lair, spot: mine.spot, guard: mine.guard };
}

/** Source `i` as a place of work, or null. */
function sourceSite(mine, i) {
    const s = sourcesOf(mine)[i];
    return s ? { i, id: s.id, at: [s.x, s.y], lair: s.lair, spot: s.spot, guard: s.guard, rest: s.rest, w: s.w, d: s.d } : null;
}

/** Every place of the mine that is worked: the killer keeps their keepers down. */
function sites(mine) {
    const out = [];
    const m = mineralSite(mine);
    if (m) out.push(m);
    const src = sourcesOf(mine);
    for (let i = 0; i < src.length; i++) out.push(sourceSite(mine, i));
    return out;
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

/** Hits a creep can take: boosted TOUGH parts take only their share of the damage. */
function stamina(c) {
    let n = 0;
    for (let i = 0; i < c.body.length; i++) {
        const p = c.body[i];
        const b = p.type === TOUGH && p.boost && BOOSTS[TOUGH][p.boost];
        n += p.hits / ((b && b.damage) || 1);
    }
    return n;
}

/**
 * Killers it takes to shoot these invaders dead. All of them shoot one target, so what counts
 * is not all the healing the invaders have but the strongest healer among them: it must be
 * outdone (killerOutheal of their damage), and each killer stands so much damage a tick
 * (killerStands) for as long as such a fight lasts. A squad smaller than it may be has
 * squadMargin to spare over the two best healers (`two`). Infinity when `squad` of them cannot.
 * (Measured on raids drawn by the game's own odds: tools/sim/README.md.)
 */
function killersFor(dmg, healer, two) {
    const most = Math.max(1, CFG.squad || 1);
    for (let n = 1; n <= most; n++) {
        if (healer > n * CFG.killerDamage * CFG.killerOutheal || dmg > n * CFG.killerStands) continue;
        if (n === 1 || n === most || n * CFG.killerDamage - two >= CFG.squadMargin) return n;
    }
    return Infinity;
}

/**
 * NPC invaders in the mine room, once a tick by whoever sees it. The killer takes those it
 * can shoot dead (killersFor). More than that and everyone goes to the home
 * room (mine.away). When a few killers can take them (mine.squad), the missing ones are
 * spawned and they go in together; the rest wait until the invaders are gone: shot, dead of
 * age, or no longer there when a killer looks in (mine.peek).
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
    if (!list.length) {
        if (mine.away > Game.time) {
            util.log('Keeper mine ' + name + ': the invaders are gone; back to work');
            delete mine.away;
            delete mine.peek;
        }
        delete mine.squad;
        return;
    }
    // A new raid: the game counts what is dug from zero again.
    if (!(mine.raid > Game.time - 300)) mine.h = 0;
    mine.raid = Game.time;
    let dmg = 0;
    let heal = 0;
    let healer = 0;
    let second = 0;
    let ttl = 0;
    for (let i = 0; i < list.length; i++) {
        const p = strength(list[i]);
        dmg += p.dmg;
        heal += p.heal;
        second = Math.max(second, Math.min(healer, p.heal));
        healer = Math.max(healer, p.heal);
        ttl = Math.max(ttl, list[i].ticksToLive || CREEP_LIFE_TIME);
    }
    let need = killersFor(dmg, healer, healer + second);
    // One killer was not enough after all (keeperKiller): two of them.
    if (need === 1 && mine.beaten > Game.time) need = 2;
    if (need === 1 && (!mine.squad || mine.squad.lost)) {
        // One killer takes what is there (now).
        delete mine.away;
        delete mine.squad;
        return;
    }
    // (No squad for invaders that are gone before it is there and has paid for itself.)
    const able = need <= CFG.squad && ttl >= CFG.squadLeft;
    if (!(mine.away > Game.time) || (!mine.squad && able)) {
        util.warn('Keeper mine ' + name + ': invaders (' + dmg + ' damage and ' + heal + ' healing a tick, the best of ' + list.length + ' heals ' + healer + ') are more than the killer can take; ' +
            (able ? need + ' killers gather in ' + mine.from + ' and go in together' : 'everyone waits in ' + mine.from + ' for ' + ttl + ' ticks at most'));
        delete mine.squad;
        if (able) mine.squad = { n: need, t: Game.time };
    }
    const sq = mine.squad;
    if (sq && !sq.lost) sq.need = need === Infinity ? CFG.squad + 1 : need;
    mine.away = Game.time + ttl + 5;
    mine.peek = Game.time + CFG.peek;
}

const orders = {};

/**
 * The killers of a mine whose invaders one cannot take, once a tick: { go, fit }. They gather
 * just inside the home room (`rallyAt`) and go in when there are enough of them, whole and
 * together. Inside, one that is badly hurt goes home; when those left are too few for the
 * invaders still standing, all go home and the rest of the raid is waited out (squad.lost).
 */
function command(mine, name) {
    const hit = orders[name];
    if (hit && hit.t === Game.time) return hit;
    const out = orders[name] = { t: Game.time, go: false };
    const sq = mine.squad;
    if (!sq || sq.lost || !(mine.away > Game.time)) return out;
    const rally = rallyAt(mine, name);
    let ready = 0;
    let fit = 0;
    for (const n in Game.creeps) {
        const c = Game.creeps[n];
        if (c.spawning || c.memory.role !== 'keeperKiller' || c.memory.mine !== name || c.memory.hurt) continue;
        if (c.hits >= c.hitsMax * CFG.squadHurt) {
            fit++;
            if (c.pos.roomName === (rally ? rally.roomName : mine.from) && (!rally || c.pos.inRangeTo(rally, 5))) out.coming = true;
        }
        if (c.hits === c.hitsMax && c.pos.roomName === (rally ? rally.roomName : mine.from) && c.ticksToLive > CFG.oldAge && !util.onEdge(c.pos) && (!rally || c.pos.inRangeTo(rally, 2))) ready++;
    }
    if (!sq.go && ready >= sq.n) {
        sq.go = Game.time;
        util.log('Keeper mine ' + name + ': ' + ready + ' killers go in');
    } else if (sq.go && fit < Math.min(sq.need || 1, sq.n)) {
        delete sq.go;
        const again = !sq.again && mine.away - Game.time >= CFG.squadLeft;
        util.warn('Keeper mine ' + name + ': ' + fit + ' killers left are too few for the invaders; ' + (again ? 'once more with ' + (sq.n + 1) : 'the raid is waited out'));
        if (again) Object.assign(sq, { n: sq.n + 1, t: Game.time, again: 1 });
        else sq.lost = Game.time;
    }
    out.go = !!sq.go;
    return out;
}

/**
 * Where the killers gather: the last tiles of the way there that are in no keeper room, two off the edge (the home
 * room, or the room between for a mine two rooms out: gathering in the home alone, no squad of such a mine ever
 * went in, since a killer that left the mine stopped in the room between). Kept in mine.rally: [x, y, room].
 */
function rallyAt(mine, name) {
    if (!mine.rally || mine.rally.length < 3) {
        const home = Game.rooms[mine.from];
        const place = sites(mine)[0];
        if (!home || !home.storage || !place) return null;
        const res = PathFinder.search(home.storage.pos, { pos: at(place.guard, name), range: 0 }, {
            plainCost: 2, swampCost: 10, maxRooms: 2 + (mine.via ? mine.via.length : 0), maxOps: 16000,
            roomCallback: rn => (rn === mine.from || rn === name || (mine.via && mine.via.indexOf(rn) !== -1) ? util.routeMatrix(rn) : false),
        });
        const way = res.path.filter(p => p.roomName !== name && !util.isKeeperRoom(p.roomName) && p.x > 1 && p.x < 48 && p.y > 1 && p.y < 48);
        if (res.incomplete || !way.length) return null;
        const p = way[way.length - 1];
        mine.rally = [p.x, p.y, p.roomName];
    }
    return at(mine.rally, mine.rally[2]);
}

const aims = {};

/**
 * Ticks until a creep is dead under `shots` damage and `heal` healing a tick: its body loses
 * parts from the front, boosted TOUGH takes only its share of the damage and is healed like any
 * other part, a healer's own healing fades with its parts. Not dead after 25: 100 and more, by
 * the hits it has left.
 */
function deadIn(c, shots, heal) {
    const parts = c.body.map(p => {
        const b = p.boost && BOOSTS[p.type] && BOOSTS[p.type][p.boost];
        return { h: p.hits, f: (p.type === TOUGH && b && b.damage) || 1, heal: p.type === HEAL ? HEAL_POWER * ((b && b.heal) || 1) : 0 };
    });
    let left = 0;
    for (let t = 1; t <= 25; t++) {
        let own = 0;
        for (let i = 0; i < parts.length; i++) if (parts[i].h > 0) own += parts[i].heal;
        let dmg = shots;
        for (let i = 0; i < parts.length && dmg > 0; i++) {
            const take = Math.min(parts[i].h, dmg * parts[i].f);
            parts[i].h -= take;
            dmg -= take / parts[i].f;
        }
        let mend = heal + own - dmg;
        if (mend <= 0 && parts.every(p => p.h <= 0)) return t;
        for (let i = parts.length - 1; i >= 0 && mend > 0; i--) {
            const add = Math.min(100 - parts[i].h, mend);
            parts[i].h += add;
            mend -= add;
        }
        left = parts.reduce((n, p) => n + p.h, 0);
    }
    return 100 + left / 100;
}

/**
 * The invader all killers in the room shoot, once a tick: the one that is dead first under
 * their shots and the healing of the others near it (deadIn), and the steps to it.
 */
function focus(name, room) {
    const hit = aims[name];
    if (hit && hit.t === Game.time) return hit.foe;
    const list = room.find(FIND_HOSTILE_CREEPS, { filter: c => c.owner && c.owner.username === 'Invader' });
    const guns = room.find(FIND_MY_CREEPS, { filter: c => c.memory.role === 'keeperKiller' && !c.memory.hurt });
    let foe = null;
    let best = Infinity;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        let heal = 0;
        for (let j = 0; j < list.length; j++) {
            const r = c.pos.getRangeTo(list[j]);
            if (j !== i && r <= 4) heal += strength(list[j]).heal / (r <= 2 ? 1 : 3);
        }
        let shots = 0;
        let steps = 0;
        for (let j = 0; j < guns.length; j++) {
            steps += Math.max(0, guns[j].pos.getRangeTo(c) - 3);
            shots += strength(guns[j]).dmg;
        }
        const score = deadIn(c, shots, heal) + 2 * steps / Math.max(1, guns.length);
        if (score < best) {
            best = score;
            foe = c;
        }
    }
    aims[name] = { t: Game.time, foe };
    return foe;
}

/**
 * A killer against NPC invaders: it shoots the common target, or whatever of theirs is in
 * reach, and presses on to two tiles (they keep three off and step back as it comes, so a
 * killer that stops at three is out of reach every other tick). Out of the keepers' reach.
 */
function battle(creep, name, foe, hold) {
    util.aim(creep, foe.pos);
    const inReach = creep.pos.findInRange(FIND_HOSTILE_CREEPS, 3, { filter: c => c.owner && c.owner.username === 'Invader' });
    const target = inReach.indexOf(foe) !== -1 ? foe : inReach.sort((a, b) => stamina(a) - stamina(b))[0];
    if (target) creep.rangedAttack(target);
    // Healing lands after the damage of the tick: on itself even while it is whole, or on a mate beside it that is worse off.
    let patient = creep;
    const mates = creep.pos.findInRange(FIND_MY_CREEPS, 1, { filter: c => c.memory.role === 'keeperKiller' });
    for (let i = 0; i < mates.length; i++) if (mates[i].hits < patient.hits) patient = mates[i];
    creep.heal(patient);
    // (`hold`: the others are still on their way in; it goes no farther than off the exit tile.)
    if (creep.fatigue > 0 || (hold && !util.onEdge(creep.pos))) return;
    if (creep.pos.getRangeTo(foe) > 3) util.travel(creep, foe, { range: 2 });
    else keepAt(creep, foe, 2, creep.room.find(FIND_HOSTILE_CREEPS, { filter: c => c.owner && c.owner.username === KEEPER }));
}

const WORK_ON = 0;      // the place can be worked
const WAIT = 1;         // a keeper is there or about to be: wait at the site's rest tile
const OUT = 2;          // out of the room: invaders, a stronghold, or no place in it to wait
const judged = {};

/**
 * Is a place of the mine one to work at right now. The mineral (no rest tile): only with the
 * room in sight (the killer gives it), and out of the room otherwise. A source: its creeps
 * wait at its rest tile for the keeper to be shot, and walk there without sight of the room.
 */
function state(mine, name, s, creep) {
    const key = name + ':' + s.i;
    let hit = judged[key];
    if (!hit || hit.t !== Game.time) hit = judged[key] = judge(mine, name, s);
    // A creep on its way to a source does not go in shortly before the lair makes a keeper:
    // it would turn round in the keeper's reach, on a swamp tile if it has no luck.
    if (creep && hit.v === WORK_ON && s.rest && hit.left <= hit.leave + CFG.enter &&
        !(creep.pos.roomName === name && creep.pos.inRangeTo(s.spot[0], s.spot[1], 1))) return WAIT;
    return hit.v;
}

function judge(mine, name, s) {
    const wait = s.rest ? WAIT : OUT;
    const leave = s.rest ? (s.w || 0) + CFG.margin : CFG.leave;
    const out = { t: Game.time, v: wait, left: Infinity, leave };
    const room = Game.rooms[name];
    if (mine.core || mine.away > Game.time) out.v = OUT;
    if (!room) return out;
    assess(mine, name, room);
    if (mine.core || mine.away > Game.time) {
        out.v = OUT;
        return out;
    }
    const spot = at(s.spot, name);
    const lairAt = s.lair ? at(s.lair, name) : null;
    // (Its keeper walks from the lair to what it guards: no farther from the lair than that is.)
    const span = s.lair ? range(s.lair, s.at) : 0;
    const list = foes(room);
    let near = false;
    for (let i = 0; i < list.length; i++) {
        if (!armed(list[i])) continue;
        // An armed invader goes for whoever it finds: out of the room.
        if (list[i].owner.username !== KEEPER) {
            out.v = OUT;
            return out;
        }
        if (list[i].pos.getRangeTo(spot) <= CFG.reach || (lairAt && list[i].pos.getRangeTo(lairAt) <= span)) near = true;
    }
    if (near) return out;
    const lair = s.lair && room.lookForAt(LOOK_STRUCTURES, s.lair[0], s.lair[1]).find(x => x.structureType === STRUCTURE_KEEPER_LAIR);
    if (lair && lair.ticksToSpawn != null) out.left = lair.ticksToSpawn;
    if (out.left > leave) out.v = WORK_ON;
    return out;
}

/** Out of the mine room and off the edge, then wait (the home room is next door); not in another keeper room. */
function retreat(creep, name, st) {
    if (creep.room.name !== name && !util.onEdge(creep.pos) && !util.isKeeperRoom(creep.room.name)) {
        util.markIdle(creep);
        return;
    }
    util.travel(creep, st.storage || st.anchor, { range: 3 });
}

/**
 * Wounded below a share of its hits: home, where the towers mend it, and back when it is
 * whole. A creep with dead MOVE parts does not get away from the next keeper (a miner an
 * invader had shot stood on a swamp tile with 94 fatigue when its lair made one).
 */
function mending(creep, m, st) {
    if (creep.hits >= creep.hitsMax) delete m.hurt;
    else if (creep.hits < creep.hitsMax * CFG.hurt) m.hurt = 1;
    if (!m.hurt) return false;
    util.travel(creep, st.storage || st.anchor, { range: 3 });
    return true;
}

/** To the site's rest tile, and wait there. */
function rest(creep, name, s, reach) {
    const p = at(s.rest, name);
    if (creep.pos.roomName === name && creep.pos.inRangeTo(p, reach)) util.markIdle(creep);
    else util.travel(creep, p, { range: reach });
}

/**
 * One step that keeps the creep `want` tiles from `foe` (or as near to that as the ground
 * allows), out of the reach of the creeps in `shun`.
 */
function keepAt(creep, foe, want, shun) {
    const room = creep.room;
    const terrain = Game.map.getRoomTerrain(room.name);
    const reached = (x, y) => (shun && shun.some(k => Math.max(Math.abs(x - k.pos.x), Math.abs(y - k.pos.y)) <= 3) ? 100 : 0);
    let best = null;
    let bestScore = Math.abs(creep.pos.getRangeTo(foe) - want) * 10 + reached(creep.pos.x, creep.pos.y);
    for (let i = 0; i < DIRS.length; i++) {
        const x = creep.pos.x + DIRS[i][0];
        const y = creep.pos.y + DIRS[i][1];
        if (x < 1 || x > 48 || y < 1 || y > 48 || terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        if (room.lookForAt(LOOK_CREEPS, x, y).length) continue;
        if (room.lookForAt(LOOK_STRUCTURES, x, y).some(s => OBSTACLE_OBJECT_TYPES.indexOf(s.structureType) !== -1)) continue;
        const d = Math.max(Math.abs(x - foe.pos.x), Math.abs(y - foe.pos.y));
        const score = Math.abs(d - want) * 10 + (terrain.get(x, y) === TERRAIN_MASK_SWAMP ? 1 : 0) + reached(x, y);
        if (score < bestScore) {
            bestScore = score;
            best = i + 1;
        }
    }
    if (best) creep.move(best);
}

const posted = {};

/**
 * Which lair each killer in the room waits at, once a tick: { killer's name: place }. The lair
 * that makes the next keeper gets the killer nearest to it, the one after that the nearest of
 * the others. Two killers sent to one lair (at a handover, or after a raid that took two) do
 * not both fit on its guard tile, and the second stood where the keeper came out.
 */
function posts(name, room, places) {
    const hit = posted[name];
    if (hit && hit.t === Game.time) return hit.by;
    const by = {};
    const due = places.map(s => {
        const lair = s.lair && room.lookForAt(LOOK_STRUCTURES, s.lair[0], s.lair[1]).find(x => x.structureType === STRUCTURE_KEEPER_LAIR);
        return { s, left: lair && lair.ticksToSpawn != null ? lair.ticksToSpawn : 0 };
    }).sort((a, b) => a.left - b.left);
    const free = room.find(FIND_MY_CREEPS, { filter: c => c.memory.role === 'keeperKiller' && c.memory.mine === name && !c.memory.hurt });
    for (let i = 0; i < due.length && free.length; i++) {
        const g = due[i].s.guard;
        let k = 0;
        for (let j = 1; j < free.length; j++) if (free[j].pos.getRangeTo(g[0], g[1]) < free[k].pos.getRangeTo(g[0], g[1])) k = j;
        by[free.splice(k, 1)[0].name] = due[i].s;
    }
    posted[name] = { t: Game.time, by };
    return by;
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
    if (Game.rooms[name]) assess(mine, name, Game.rooms[name]);
    // Enough killers together for the invaders: in they go. One that is badly hurt goes home and is out of it.
    if (!mine.core && mine.away > Game.time && command(mine, name).go) {
        if (creep.hits < creep.hitsMax * CFG.squadHurt) m.hurt = 1;
        if (!m.hurt) {
            const foe = Game.rooms[name] && focus(name, Game.rooms[name]);
            if (foe && creep.room.name === name) battle(creep, name, foe, command(mine, name).coming);
            else util.travel(creep, foe || at(sites(mine)[0].guard, name), { range: 2 });
            return;
        }
    } else if (creep.hits === creep.hitsMax) delete m.hurt;
    if (mine.core || mine.away > Game.time) {
        // Invaders it cannot take, or a stronghold: home, shooting what comes in reach on the way.
        const near = creep.pos.findInRange(FIND_HOSTILE_CREEPS, 3, { filter: c => c.owner && (c.owner.username === KEEPER || c.owner.username === 'Invader') })[0];
        if (near) creep.rangedAttack(near);
        // Now and then, in full health, a look into the room from its edge: are they still there?
        // (What it sees there sets the next look, or ends the wait: assess.)
        // While a squad gathers nobody looks in: it waits at the rally for the others.
        const sq = !mine.core && mine.squad && !mine.squad.lost ? mine.squad : null;
        if (sq && Game.time - sq.t < CFG.squadWait) {
            const p = rallyAt(mine, name);
            if (p && creep.hits === creep.hitsMax) {
                if (creep.pos.roomName === p.roomName && creep.pos.inRangeTo(p, 2) && !util.onEdge(creep.pos)) util.markIdle(creep);
                else util.travel(creep, p, { range: 1 });
                return;
            }
        } else if (!mine.core && creep.room.name !== name && Game.time >= (mine.peek || 0) && creep.hits === creep.hitsMax && sites(mine).length) {
            util.travel(creep, at(sites(mine)[0].guard, name), { range: 0 });
            return;
        }
        retreat(creep, name, st);
        return;
    }
    const places = sites(mine);
    if (!places.length) {
        retreat(creep, name, st);
        return;
    }
    // Badly hurt (a keeper that got next to it): home to the towers, and back when it is whole.
    // By invaders it took on alone: then it takes two (assess).
    if (creep.hits < creep.hitsMax * CFG.squadHurt) {
        m.hurt = 1;
        if (creep.room.name === name && foes(creep.room).some(c => c.owner.username !== KEEPER)) mine.beaten = Game.time + CREEP_LIFE_TIME;
    }
    if (m.hurt) {
        const near = creep.pos.findInRange(FIND_HOSTILE_CREEPS, 3, { filter: c => foes(creep.room).indexOf(c) !== -1 })[0];
        if (near) creep.rangedAttack(near);
        util.travel(creep, st.storage || st.anchor, { range: 3 });
        return;
    }
    if (creep.room.name !== name) {
        util.travel(creep, at(places[0].guard, name), { range: 0 });
        return;
    }
    // A keeper at a place that is worked, an invader anywhere, or whatever is in reach: the nearest.
    let foe = null;
    const list = foes(creep.room);
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c.owner.username === KEEPER && creep.pos.getRangeTo(c) > 3 &&
            !places.some(s => c.pos.getRangeTo(s.spot[0], s.spot[1]) <= CFG.reach * 2)) continue;
        if (!foe || creep.pos.getRangeTo(c) < creep.pos.getRangeTo(foe)) foe = c;
    }
    if (foe && foe.owner.username !== KEEPER) {
        battle(creep, name, focus(name, creep.room) || foe);
        return;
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
    // Nobody about: to the lair that makes the next keeper, each killer to its own.
    const next = posts(name, creep.room, places)[creep.name] || places[0];
    const guard = at(next.guard, name);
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
    if (mending(creep, m, st)) return;
    if (m.src >= 0) {
        sourceMiner(creep, m, h, mine, st);
        return;
    }
    const s = mineralSite(mine);
    if (!s) {
        h.recycle(creep);
        return;
    }
    const name = m.mine;
    if (state(mine, name, s) !== WORK_ON) {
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
    const ex = room.lookForAt(LOOK_STRUCTURES, mine.mineral[0], mine.mineral[1]).find(x => x.structureType === STRUCTURE_EXTRACTOR);
    if (!mineral || !ex) return;
    if (!ex.cooldown && mineral.mineralAmount > 0 && creep.store.getFreeCapacity() >= creep.getActiveBodyparts(WORK)) creep.harvest(mineral);
    // Each harvest goes to a hauler beside the miner.
    const type = mine.t;
    if ((creep.store[type] || 0) > 0) {
        const near = creep.pos.findInRange(FIND_MY_CREEPS, 1, {
            filter: c => c.memory.role === 'keeperHauler' && c.memory.mine === name && c.memory.load !== 'e' && c.store.getFreeCapacity() > 0,
        });
        if (near.length) creep.transfer(near[0], type);
    }
}

/**
 * A source's miner: on the container's tile, which it builds first and mends when it has
 * worn (in a room nobody owns a container loses 5000 hits every 100 ticks). What it harvests
 * beyond its own 100 falls into the container.
 */
function sourceMiner(creep, m, h, mine, st) {
    const name = m.mine;
    const s = sourceSite(mine, m.src);
    if (!s) {
        h.recycle(creep);
        return;
    }
    const what = state(mine, name, s, creep);
    if (what === OUT) {
        retreat(creep, name, st);
        return;
    }
    if (what === WAIT) {
        rest(creep, name, s, 1);
        return;
    }
    const spot = at(s.spot, name);
    if (!creep.pos.isEqualTo(spot)) {
        util.travel(creep, spot, { range: 0 });
        return;
    }
    util.park(creep);
    const room = creep.room;
    const source = room.lookForAt(LOOK_SOURCES, s.at[0], s.at[1])[0];
    if (!source) return;
    const carried = creep.store[RESOURCE_ENERGY] || 0;
    const work = creep.getActiveBodyparts(WORK);
    const box = room.lookForAt(LOOK_STRUCTURES, spot.x, spot.y).find(x => x.structureType === STRUCTURE_CONTAINER);
    if (!box) {
        const site = room.lookForAt(LOOK_CONSTRUCTION_SITES, spot.x, spot.y)[0];
        if (!site) room.createConstructionSite(spot.x, spot.y, STRUCTURE_CONTAINER);
        else if (carried >= Math.min(creep.store.getCapacity(), work * BUILD_POWER) || (carried > 0 && source.energy === 0)) {
            creep.build(site);
            return;
        }
    } else if (box.hits < box.hitsMax * CFG.boxRepair && carried >= work) {
        creep.repair(box);
        return;
    }
    // What was dug since the last raid tells when the next one is due (raidDue).
    if (source.energy > 0 && creep.harvest(source) === OK) mine.h = (mine.h || 0) + Math.min(source.energy, creep.getActiveBodyparts(WORK) * HARVEST_POWER);
}

function keeperHauler(creep, m, h) {
    const mine = mineOf(creep, m, h);
    const st = h.homeState(creep);
    if (!st) {
        h.recycle(creep);
        return;
    }
    if (!mine) return;
    if (m.load === 'e') {
        energyHauler(creep, m, h, mine, st);
        return;
    }
    const name = m.mine;
    const used = creep.store.getUsedCapacity();
    if (used === 0) m.full = false;
    else if (creep.store.getFreeCapacity() === 0) m.full = true;
    const s = mineralSite(mine);
    const ok = !!s && state(mine, name, s) === WORK_ON;
    // Sent off by a keeper with something aboard: that load goes home now.
    if (!ok && used > 0) m.full = true;
    if (m.full) {
        unload(creep, st);
        return;
    }
    if (!s) {
        h.recycle(creep);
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

const claimed = {};

/** Room the energy haulers on their way to each source of a mine still have: { index: capacity }. */
function claims(name) {
    const hit = claimed[name];
    if (hit && hit.t === Game.time) return hit.by;
    const by = {};
    for (const n in Game.creeps) {
        const c = Game.creeps[n];
        const cm = c.memory;
        if (cm.role === 'keeperHauler' && cm.mine === name && cm.load === 'e' && cm.s != null && !cm.full) by[cm.s] = (by[cm.s] || 0) + c.store.getFreeCapacity();
    }
    claimed[name] = { t: Game.time, by };
    return by;
}

const strewnAt = {};
const unreached = {};

/** Energy in a tombstone or a pile. */
function lies(o) {
    return o.store ? (o.store[RESOURCE_ENERGY] || 0) : (o.resourceType === RESOURCE_ENERGY ? o.amount : 0);
}

/**
 * Energy lying about a source, off the miner's tile (srcGather tiles around it): what its
 * keeper leaves when it is shot (a fifth of its body, some 600: in the tombstone for 250
 * ticks, on the ground after that, where it rots) and the load of a hauler that died there.
 * Tombstones and piles of srcGatherMin or more, looked up once a tick.
 */
function strewn(room, s) {
    if (!CFG.srcGather) return [];
    const key = room.name + ':' + s.i;
    const hit = strewnAt[key];
    if (hit && hit.t === Game.time) return hit.list;
    const spot = at(s.spot, room.name);
    const list = [];
    const tombs = spot.findInRange(FIND_TOMBSTONES, CFG.srcGather);
    for (let i = 0; i < tombs.length; i++) if (lies(tombs[i]) >= CFG.srcGatherMin) list.push(tombs[i]);
    const drops = spot.findInRange(FIND_DROPPED_RESOURCES, CFG.srcGather);
    for (let i = 0; i < drops.length; i++) if (lies(drops[i]) >= CFG.srcGatherMin && !drops[i].pos.isEqualTo(spot)) list.push(drops[i]);
    strewnAt[key] = { t: Game.time, list };
    return list;
}

/**
 * What of it a hauler fetches now: the nearest, while the lair leaves the time to walk there
 * and back to the container before nobody goes in any more (`state`). One it has walked
 * towards for too long is left alone for a while (no way to it).
 */
function gather(creep, m, room, name, s) {
    const list = creep.store.getFreeCapacity() >= CFG.srcGatherMin ? strewn(room, s) : [];
    let best = null;
    let bestRange = Infinity;
    const hit = judged[name + ':' + s.i];
    const time = hit && hit.t === Game.time ? hit.left - hit.leave - CFG.enter : 0;
    for (let i = 0; i < list.length; i++) {
        const o = list[i];
        if (lies(o) <= 0 || unreached[o.id] > Game.time) continue;
        const r = creep.pos.getRangeTo(o);
        if (r < bestRange && time > 2 * r + 5) {
            best = o;
            bestRange = r;
        }
    }
    if (!best) {
        delete m.g;
        return null;
    }
    if (!m.g || m.g[0] !== best.id) m.g = [best.id, Game.time];
    else if (Game.time - m.g[1] > 4 * CFG.srcGather + 20) {
        unreached[best.id] = Game.time + 500;
        delete m.g;
        return null;
    }
    return best;
}

/** Energy waiting at a source: in its container, on the ground at the miner's tile and lying about it. */
function waiting(room, s) {
    let n = 0;
    const box = room.lookForAt(LOOK_STRUCTURES, s.spot[0], s.spot[1]).find(x => x.structureType === STRUCTURE_CONTAINER);
    if (box) n += box.store[RESOURCE_ENERGY] || 0;
    const drops = room.lookForAt(LOOK_RESOURCES, s.spot[0], s.spot[1]);
    for (let i = 0; i < drops.length; i++) if (drops[i].resourceType === RESOURCE_ENERGY) n += drops[i].amount;
    const list = strewn(room, s);
    for (let i = 0; i < list.length; i++) n += lies(list[i]);
    return n;
}

/**
 * Has a hauler too little of its life left for source `s`: there and back from the home room,
 * the walk back alone once it is in the mine (`d`: the walk from the home's storage, swamp
 * and all; srcSpare ticks on top). Three of five died in the mine with a full load.
 */
function tooOld(creep, s, home) {
    const ttl = creep.ticksToLive;
    if (!CFG.srcSpare || ttl == null) return false;
    return ttl < (creep.room.name === home ? 2 : 1) * (s.d || CFG.walk) + CFG.srcSpare;
}

/**
 * The source an empty hauler goes to: the one with the most waiting that no other hauler is on
 * its way for, one that can be worked first, and before all one it has the life left for.
 */
function pickSource(creep, mine, name) {
    const room = Game.rooms[name];
    const by = claims(name);
    const src = sourcesOf(mine);
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < src.length; i++) {
        const s = sourceSite(mine, i);
        const mineClaim = creep.memory.s === i && !creep.memory.full ? creep.store.getFreeCapacity() : 0;
        const score = (room ? waiting(room, s) : 0) - ((by[i] || 0) - mineClaim) - (state(mine, name, s) === WORK_ON ? 0 : 100000) -
            (tooOld(creep, s, mine.from) ? 1000000 : 0);
        if (score > bestScore) {
            bestScore = score;
            best = i;
        }
    }
    return best;
}

/** May a hauler build here: out of every keeper's reach, or by a source nobody guards for the next 30 ticks. */
function quietPlace(mine, name, p) {
    if (p.roomName !== name) return true;
    const src = sourcesOf(mine);
    for (let i = 0; i < src.length; i++) {
        const s = sourceSite(mine, i);
        const near = Math.min(s.lair ? p.getRangeTo(s.lair[0], s.lair[1]) : 99, p.getRangeTo(s.at[0], s.at[1]));
        if (near > CFG.rest || !s.lair) continue;
        if (state(mine, name, s) !== WORK_ON) return false;
        const hit = judged[name + ':' + s.i];
        if (hit && hit.left - hit.leave < 30) return false;
    }
    return true;
}

/**
 * A hauler of the sources' energy: to the container with the most waiting, home when it is
 * full, or with what it has when a keeper sends it off. It waits beside the container for a
 * load worth the walk, at the rest tile while a keeper is about. What lies about the source
 * (the keeper's corpse) it fetches first: that rots, the container's does not. It makes no
 * trip it is too old to come back from, and goes home with what it has when its time is up.
 */
function energyHauler(creep, m, h, mine, st) {
    const name = m.mine;
    const used = creep.store.getUsedCapacity();
    const cap = creep.store.getCapacity();
    if (used === 0) m.full = false;
    // (Wounded with something aboard: that load goes home with it.)
    else if (creep.store.getFreeCapacity() === 0 || creep.hits < creep.hitsMax * CFG.hurt) m.full = true;
    if (!sourcesOf(mine).length) {
        if (used > 0) unload(creep, st);
        else h.recycle(creep);
        return;
    }
    if (m.full) {
        if (creep.hits === creep.hitsMax && !(mine.away > Game.time) && lines.work(creep, name, p => quietPlace(mine, name, p))) return;
        unload(creep, st);
        return;
    }
    if (mending(creep, m, st)) return;
    let s = m.s != null ? sourceSite(mine, m.s) : null;
    let what = s ? state(mine, name, s, creep) : WAIT;
    // Chosen on the way out, and again when a keeper holds the place it was going to.
    if (!s || (what !== WORK_ON && used === 0 && Game.time % 5 === 0) || (creep.room.name !== name && used === 0 && Game.time % 10 === 0) ||
        (used === 0 && tooOld(creep, s, mine.from))) {
        m.s = pickSource(creep, mine, name);
        s = sourceSite(mine, m.s);
        what = state(mine, name, s, creep);
    }
    if (tooOld(creep, s, mine.from)) {
        if (used > 0) {
            m.full = true;
            unload(creep, st);
        } else h.recycle(creep);
        return;
    }
    if (what !== WORK_ON) {
        // Sent off with something aboard: that load goes home now.
        if (used > 0) {
            m.full = true;
            unload(creep, st);
        } else if (what === OUT) retreat(creep, name, st);
        else rest(creep, name, s, 2);
        return;
    }
    const spot = at(s.spot, name);
    const room = creep.room;
    const lying = room.name === name ? gather(creep, m, room, name, s) : null;
    if (lying) {
        if (!creep.pos.isNearTo(lying)) util.travel(creep, lying, { range: 1 });
        else if (lying.store) creep.withdraw(lying, RESOURCE_ENERGY);
        else creep.pickup(lying);
        return;
    }
    if (creep.pos.isEqualTo(spot)) {
        // The miner's tile: off it.
        const dir = util.stepAwayFrom(creep, at(s.at, name));
        if (dir) creep.move(dir);
        return;
    }
    if (!creep.pos.isNearTo(spot)) {
        util.travel(creep, spot, { range: 1 });
        return;
    }
    util.park(creep);
    const drop = room.lookForAt(LOOK_RESOURCES, spot.x, spot.y).find(r => r.resourceType === RESOURCE_ENERGY);
    const box = room.lookForAt(LOOK_STRUCTURES, spot.x, spot.y).find(x => x.structureType === STRUCTURE_CONTAINER);
    const stored = box ? (box.store[RESOURCE_ENERGY] || 0) : 0;
    // The pile and the container in the same tick (two intents, the game carries out both):
    // with a full container the miner spills 20 every tick, and a hauler that took the pile
    // alone stood beside 2000 for 40 ticks, taking those 20.
    let free = creep.store.getFreeCapacity();
    if (drop) {
        creep.pickup(drop);
        free -= drop.amount;
    }
    if (stored > 0 && free > 0) creep.withdraw(box, RESOURCE_ENERGY, Math.min(stored, free));
    // Half a load and nothing more to take: home with it.
    else if (!drop && stored <= 0 && used >= cap * 0.5) m.full = true;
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
    plan, status, layout, investing,
    roles: { keeperKiller, keeperMiner, keeperHauler },
};
