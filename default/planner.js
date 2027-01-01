/**
 * Room layout planner. Idempotent: counts what exists, places what is missing.
 *
 * Rules that keep the base usable:
 *  - nothing non-walkable is ever placed next to a spawn;
 *  - blocking structures go on a checkerboard around the anchor so every
 *    structure stays reachable through diagonal lanes;
 *  - active spawns that are boxed in get cheap neighbours (extensions, walls,
 *    links) destroyed until they have exits again.
 */
const config = require('config');
const util = require('util');
const defense = require('defense');
const mincut = require('mincut');
const industry = require('industry');
const power = require('power');

const PLAN = config.planner;

// Lower rank = cheaper to lose when freeing a spawn.
const DESTROY_RANK = {
    [STRUCTURE_EXTENSION]: 1,
    [STRUCTURE_WALL]: 1,
    [STRUCTURE_LINK]: 2,
    [STRUCTURE_LAB]: 3,
    [STRUCTURE_OBSERVER]: 3,
    [STRUCTURE_NUKER]: 3,
    [STRUCTURE_FACTORY]: 4,
    [STRUCTURE_POWER_SPAWN]: 4,
    [STRUCTURE_TOWER]: 5,
};

function idx(x, y) {
    return y * 50 + x;
}

function inBounds(x, y, margin) {
    margin = margin || 0;
    return x >= margin && x <= 49 - margin && y >= margin && y <= 49 - margin;
}

function ring(cx, cy, d) {
    const out = [];
    if (d === 0) return [{ x: cx, y: cy }];
    for (let x = cx - d; x <= cx + d; x++) {
        out.push({ x, y: cy - d });
        out.push({ x, y: cy + d });
    }
    for (let y = cy - d + 1; y <= cy + d - 1; y++) {
        out.push({ x: cx - d, y });
        out.push({ x: cx + d, y });
    }
    return out;
}

function chebyshev(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

/* ------------------------------------------------------------------ */
/* Context                                                             */
/* ------------------------------------------------------------------ */

function buildContext(room, st) {
    const name = room.name;
    const terrain = util.terrain(name);
    const blocked = new Uint8Array(2500);
    const occupied = new Uint8Array(2500);
    const road = new Uint8Array(2500);
    const rampart = new Uint8Array(2500);

    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) blocked[idx(x, y)] = 1;
        }
    }

    const byType = st.byType;
    const count = {};
    for (const type in byType) {
        const list = byType[type];
        count[type] = (count[type] || 0) + list.length;
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            const k = idx(s.pos.x, s.pos.y);
            if (util.isBlockingStructure(s)) blocked[k] = 1;
            if (type === STRUCTURE_RAMPART) rampart[k] = 1;
            else occupied[k] = 1;
            if (type === STRUCTURE_ROAD) road[k] = 1;
        }
    }

    // Miners park on source containers for life: those tiles are obstacles.
    for (let i = 0; i < st.sources.length; i++) {
        const c = st.sources[i].container;
        if (c) blocked[idx(c.pos.x, c.pos.y)] = 1;
    }

    const siteAt = {};
    for (let i = 0; i < st.sites.length; i++) {
        const s = st.sites[i];
        const k = idx(s.pos.x, s.pos.y);
        count[s.structureType] = (count[s.structureType] || 0) + 1;
        siteAt[k] = s.structureType;
        if (util.isBlockingType(s.structureType)) blocked[k] = 1;
        if (s.structureType === STRUCTURE_RAMPART) rampart[k] = 1;
        else occupied[k] = 1;
        if (s.structureType === STRUCTURE_ROAD) road[k] = 1;
    }

    const spawnPos = [];
    for (let i = 0; i < st.spawns.length; i++) spawnPos.push({ x: st.spawns[i].pos.x, y: st.spawns[i].pos.y });
    for (let i = 0; i < st.sites.length; i++) {
        if (st.sites[i].structureType === STRUCTURE_SPAWN) spawnPos.push({ x: st.sites[i].pos.x, y: st.sites[i].pos.y });
    }

    const anchor = st.anchor;
    const mineral = st.mineral;
    // Tiles set aside for the lab cluster (and the open tiles inside an armory): nothing else is placed there.
    const keep = new Uint8Array(2500);
    const labTiles = st.mem.plan && st.mem.plan.labs;
    if (labTiles) for (let i = 0; i < labTiles.length; i++) keep[labTiles[i]] = 1;
    const labOpen = st.mem.plan && st.mem.plan.labsOpen;
    if (labOpen) for (let i = 0; i < labOpen.length; i++) keep[labOpen[i]] = 1;

    const ctx = {
        room,
        st,
        terrain,
        blocked,
        occupied,
        road,
        rampart,
        count,
        siteAt,
        spawnPos,
        anchor,
        mineral,
        keep,
        parity: (anchor.x + anchor.y) % 2,
        reach: null,
        sitesFull: false,
    };
    ctx.reach = computeReach(ctx);
    return ctx;
}

/** Flood fill of walkable tiles starting next to spawns and the controller. */
/**
 * The main region: walkable tiles connected to the controller area. Every
 * spawn exit, source and structure must touch it. If the controller sits in a
 * tiny pocket, the source areas are used as seeds instead.
 */
function computeReach(ctx, withSources) {
    const reach = new Uint8Array(2500);
    const queue = [];
    const seed = (x, y) => {
        if (!inBounds(x, y) || ctx.blocked[idx(x, y)] || reach[idx(x, y)]) return;
        reach[idx(x, y)] = 1;
        queue.push(x, y);
    };
    if (ctx.st.ctrl && !withSources) {
        const r = ring(ctx.st.ctrl.pos.x, ctx.st.ctrl.pos.y, 1);
        for (let j = 0; j < r.length; j++) seed(r[j].x, r[j].y);
    } else {
        for (let i = 0; i < ctx.st.sources.length; i++) {
            const r = ring(ctx.st.sources[i].pos.x, ctx.st.sources[i].pos.y, 1);
            for (let j = 0; j < r.length; j++) seed(r[j].x, r[j].y);
        }
    }
    for (let q = 0; q < queue.length; q += 2) {
        const x = queue[q];
        const y = queue[q + 1];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (dx || dy) seed(x + dx, y + dy);
            }
        }
    }
    if (!withSources && queue.length < 300) return computeReach(ctx, true);
    return reach;
}

function nearSpawn(ctx, x, y, range) {
    for (let i = 0; i < ctx.spawnPos.length; i++) {
        if (chebyshev(x, y, ctx.spawnPos[i].x, ctx.spawnPos[i].y) <= range) return true;
    }
    return false;
}

function nearImportant(ctx, x, y, ctrlMin, accessOk) {
    const st = ctx.st;
    for (let i = 0; i < st.sources.length; i++) {
        if (chebyshev(x, y, st.sources[i].pos.x, st.sources[i].pos.y) < 2) return true;
    }
    if (ctx.mineral && chebyshev(x, y, ctx.mineral.pos.x, ctx.mineral.pos.y) < 2) return true;
    if (st.ctrl && chebyshev(x, y, st.ctrl.pos.x, st.ctrl.pos.y) < ctrlMin) return true;
    if (accessOk) return false;
    // Containers and links are access points: keep their neighbours free.
    const access = (st.byType[STRUCTURE_CONTAINER] || []).concat(st.byType[STRUCTURE_LINK] || []);
    for (let i = 0; i < access.length; i++) {
        if (chebyshev(x, y, access[i].pos.x, access[i].pos.y) <= 1) return true;
    }
    for (const k in ctx.siteAt) {
        if (ctx.siteAt[k] !== STRUCTURE_CONTAINER && ctx.siteAt[k] !== STRUCTURE_LINK) continue;
        const sx = k % 50;
        const sy = (k - sx) / 50;
        if (chebyshev(x, y, sx, sy) <= 1) return true;
    }
    return false;
}

function lanes(ctx, x, y) {
    let n = 0;
    const d = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (let i = 0; i < 4; i++) {
        const nx = x + d[i][0];
        const ny = y + d[i][1];
        if (!inBounds(nx, ny)) continue;
        const k = idx(nx, ny);
        if (!ctx.blocked[k] && ctx.reach[k]) n++;
    }
    return n;
}

function walkableNeighbours(ctx, x, y, excludeX, excludeY) {
    let n = 0;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (!inBounds(nx, ny, 1)) continue;
            if (nx === excludeX && ny === excludeY) continue;
            if (!ctx.blocked[idx(nx, ny)]) n++;
        }
    }
    return n;
}

/** Can a blocking structure go here without hurting traffic? */
function canPlaceBlocking(ctx, x, y, opts) {
    opts = opts || {};
    if (!inBounds(x, y, 3)) return false;
    const k = idx(x, y);
    if (ctx.blocked[k] || ctx.occupied[k] || ctx.rampart[k]) return false;
    if (ctx.keep[k] && !opts.keepOk) return false;
    if (!opts.anyParity && (x + y) % 2 !== ctx.parity) return false;
    if (nearSpawn(ctx, x, y, 1)) return false;
    if (nearImportant(ctx, x, y, opts.ctrlMin != null ? opts.ctrlMin : 3, opts.accessOk)) return false;
    if (lanes(ctx, x, y) < (opts.minLanes != null ? opts.minLanes : 2)) return false;
    return true;
}

function place(ctx, type, x, y) {
    if (ctx.sitesFull) return false;
    // The crew's places by the controller of the cycling room stay free (praise.js).
    if (type !== STRUCTURE_ROAD && type !== STRUCTURE_RAMPART && (require('praise').reserved(ctx.room, x, y) || require('cycle').reserved(ctx.room.name, x, y, type))) return false;
    const res = ctx.room.createConstructionSite(x, y, type);
    if (res === OK) {
        const k = idx(x, y);
        ctx.count[type] = (ctx.count[type] || 0) + 1;
        ctx.siteAt[k] = type;
        if (util.isBlockingType(type)) ctx.blocked[k] = 1;
        if (type === STRUCTURE_RAMPART) ctx.rampart[k] = 1;
        else ctx.occupied[k] = 1;
        if (type === STRUCTURE_ROAD) ctx.road[k] = 1;
        if (type === STRUCTURE_SPAWN) ctx.spawnPos.push({ x, y });
        return true;
    }
    if (res === ERR_FULL) ctx.sitesFull = true;
    return false;
}

function have(ctx, type) {
    return ctx.count[type] || 0;
}

function allowed(type, rcl) {
    const row = CONTROLLER_STRUCTURES[type];
    return row ? (row[rcl] || 0) : 0;
}

/* ------------------------------------------------------------------ */
/* One-time adoption                                                   */
/* ------------------------------------------------------------------ */

function adopt(room, st) {
    let removed = 0;
    for (let i = 0; i < st.sites.length; i++) {
        if (st.sites[i].remove() === OK) removed++;
    }
    const anchorSpawn = st.activeSpawns.length ? st.activeSpawns[0] : st.spawns[0];
    let anchor = anchorSpawn ? anchorSpawn.pos : findSpawnSpot(room, st);
    st.mem.plan = {
        ver: PLAN.version,
        anchor: anchor ? { x: anchor.x, y: anchor.y } : null,
        dirty: true,
        roadsAt: 0,
    };
    if (anchor) st.mem.plan.idle = findIdleSpot(room, st, anchor);
    util.log(room.name + ': planner v' + PLAN.version + ' adopted room (removed ' + removed +
        ' old sites, anchor ' + (anchor ? anchor.x + ',' + anchor.y : 'none') + ')');
}

/** Pick a spawn location for a room that has none: open ground between sources and controller. */
function findSpawnSpot(room, st) {
    const terrain = util.terrain(room.name);
    const ctrl = st.ctrl;
    const mineral = util.find(room, FIND_MINERALS)[0];
    const byType = st.byType;
    const occupied = {};
    for (const type in byType) {
        for (let i = 0; i < byType[type].length; i++) {
            const p = byType[type][i].pos;
            occupied[idx(p.x, p.y)] = true;
        }
    }
    const candidates = [];
    for (let y = 5; y <= 44; y++) {
        for (let x = 5; x <= 44; x++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (occupied[idx(x, y)]) continue;
            let score = 0;
            let bad = false;
            if (ctrl) {
                const d = chebyshev(x, y, ctrl.pos.x, ctrl.pos.y);
                if (d < 4) bad = true;
                score -= d;
            }
            for (let i = 0; i < st.sources.length; i++) {
                const d = chebyshev(x, y, st.sources[i].pos.x, st.sources[i].pos.y);
                if (d < 3) bad = true;
                score -= d;
            }
            if (mineral && chebyshev(x, y, mineral.pos.x, mineral.pos.y) < 3) bad = true;
            if (!bad) candidates.push({ x, y, score });
        }
    }
    candidates.sort((a, b) => b.score - a.score);
    for (let i = 0; i < Math.min(candidates.length, 400); i++) {
        const c = candidates[i];
        let walls = 0;
        for (let dx = -2; dx <= 2 && walls === 0; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                if (terrain.get(c.x + dx, c.y + dy) === TERRAIN_MASK_WALL) {
                    walls++;
                    break;
                }
            }
        }
        if (walls === 0) return new RoomPosition(c.x, c.y, room.name);
    }
    if (candidates.length) return new RoomPosition(candidates[0].x, candidates[0].y, room.name);
    return null;
}

/** An open patch of ground near the anchor where idle creeps wait without blocking lanes. */
function findIdleSpot(room, st, anchor) {
    const terrain = util.terrain(room.name);
    const parity = (anchor.x + anchor.y) % 2;
    const occupied = {};
    const byType = st.byType;
    for (const type in byType) {
        if (type === STRUCTURE_ROAD || type === STRUCTURE_RAMPART) continue;
        for (let i = 0; i < byType[type].length; i++) {
            const p = byType[type][i].pos;
            occupied[idx(p.x, p.y)] = true;
        }
    }
    let best = null;
    let bestScore = -Infinity;
    for (let d = 3; d <= 10; d++) {
        const r = ring(anchor.x, anchor.y, d);
        for (let i = 0; i < r.length; i++) {
            const p = r[i];
            if (!inBounds(p.x, p.y, 3)) continue;
            if ((p.x + p.y) % 2 === parity) continue;
            if (terrain.get(p.x, p.y) === TERRAIN_MASK_WALL || occupied[idx(p.x, p.y)]) continue;
            let nearSp = false;
            for (let s = 0; s < st.spawns.length; s++) {
                if (chebyshev(p.x, p.y, st.spawns[s].pos.x, st.spawns[s].pos.y) <= 2) nearSp = true;
            }
            if (nearSp) continue;
            // Openness: free tiles within range 2.
            let open = 0;
            for (let dx = -2; dx <= 2; dx++) {
                for (let dy = -2; dy <= 2; dy++) {
                    const x = p.x + dx;
                    const y = p.y + dy;
                    if (!inBounds(x, y, 1)) continue;
                    if (terrain.get(x, y) === TERRAIN_MASK_WALL || occupied[idx(x, y)]) continue;
                    open++;
                }
            }
            const score = open * 3 - d;
            if (score > bestScore) {
                bestScore = score;
                best = { x: p.x, y: p.y };
            }
            if (open >= 22 && d <= 5) return best;
        }
    }
    return best || { x: anchor.x, y: anchor.y };
}

/* ------------------------------------------------------------------ */
/* Spawn exits                                                         */
/* ------------------------------------------------------------------ */

/** Tiles permanently occupied by parked miners (source containers) are not exits. */
function isParkingTile(ctx, x, y) {
    const st = ctx.st;
    for (let i = 0; i < st.sources.length; i++) {
        const c = st.sources[i].container;
        if (c && c.pos.x === x && c.pos.y === y) return true;
        if (!c && chebyshev(x, y, st.sources[i].pos.x, st.sources[i].pos.y) <= 1) return true;
    }
    return false;
}

/** Ring tiles that are walkable, connected to the rest of the room and not a parking spot. */
function exitsAround(ctx, x, y) {
    let n = 0;
    const r = ring(x, y, 1);
    for (let i = 0; i < r.length; i++) {
        const k = idx(r[i].x, r[i].y);
        if (inBounds(r[i].x, r[i].y, 1) && !ctx.blocked[k] && ctx.reach[k] && !isParkingTile(ctx, r[i].x, r[i].y)) n++;
    }
    return n;
}

function reachNeighbours(ctx, x, y) {
    let n = 0;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (!inBounds(nx, ny, 1)) continue;
            const k = idx(nx, ny);
            if (!ctx.blocked[k] && ctx.reach[k]) n++;
        }
    }
    return n;
}

/** What stands on a tile and could be removed to open a path (null if nothing removable). */
function removableAt(ctx, x, y, allowExpensive) {
    const room = ctx.room;
    const sites = room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y);
    for (let j = 0; j < sites.length; j++) {
        if (sites[j].my && util.isBlockingType(sites[j].structureType)) return { obj: sites[j], rank: 0, site: true };
    }
    const structs = room.lookForAt(LOOK_STRUCTURES, x, y);
    let best = null;
    for (let j = 0; j < structs.length; j++) {
        const str = structs[j];
        if (!util.isBlockingStructure(str)) continue;
        const rank = DESTROY_RANK[str.structureType];
        if (rank == null) return null;
        if (str.owner && !str.my) return null;
        if (rank >= 5 && !allowExpensive) return null;
        if (!best || rank > best.rank) best = { obj: str, rank, site: false };
    }
    return best;
}

/**
 * Cheapest chain of removable structures from a spawn's ring to open ground
 * (Dijkstra: walkable tiles cost 1, removable structures cost by rank).
 */
/** Tiny binary heap of [cost, index] pairs. */
function heapPush(h, item) {
    h.push(item);
    let i = h.length - 1;
    while (i > 0) {
        const p = (i - 1) >> 1;
        if (h[p][0] <= h[i][0]) break;
        const t = h[p];
        h[p] = h[i];
        h[i] = t;
        i = p;
    }
}

function heapPop(h) {
    const top = h[0];
    const last = h.pop();
    if (h.length) {
        h[0] = last;
        let i = 0;
        for (;;) {
            const l = 2 * i + 1;
            const r = l + 1;
            let m = i;
            if (l < h.length && h[l][0] < h[m][0]) m = l;
            if (r < h.length && h[r][0] < h[m][0]) m = r;
            if (m === i) break;
            const t = h[m];
            h[m] = h[i];
            h[i] = t;
            i = m;
        }
    }
    return top;
}

function tunnel(ctx, origin, allowExpensive, skipFirst, reachOverride) {
    const reachArr = reachOverride || ctx.reach;
    const dist = new Float64Array(2500).fill(Infinity);
    const prev = new Int32Array(2500).fill(-1);
    const closed = new Uint8Array(2500);
    const removable = {};
    const start = idx(origin.x, origin.y);
    dist[start] = 0;
    const open = [[0, start]];
    const costOf = (x, y) => {
        const k = idx(x, y);
        if (!inBounds(x, y, 1)) return Infinity;
        if (ctx.terrain.get(x, y) === TERRAIN_MASK_WALL) return Infinity;
        if (!ctx.blocked[k]) return 1;
        if (!(k in removable)) removable[k] = removableAt(ctx, x, y, allowExpensive);
        const r = removable[k];
        if (!r) return Infinity;
        const base = [1, 12, 25, 40, 50, 80][r.rank];
        return 1 + (base == null ? 100 : base);
    };
    let goal = -1;
    let guard = 0;
    while (open.length && guard++ < 6000) {
        const cur = heapPop(open)[1];
        if (closed[cur]) continue;
        closed[cur] = 1;
        if (cur !== start && !ctx.blocked[cur] && reachArr[cur]) {
            goal = cur;
            break;
        }
        if (dist[cur] > 400) break;
        const cx = cur % 50;
        const cy = (cur - cx) / 50;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const nx = cx + dx;
                const ny = cy + dy;
                const nk = idx(nx, ny);
                if (cur === start && skipFirst && skipFirst[nk]) continue;
                const c = costOf(nx, ny);
                if (c === Infinity) continue;
                if (dist[cur] + c < dist[nk]) {
                    dist[nk] = dist[cur] + c;
                    prev[nk] = cur;
                    heapPush(open, [dist[nk], nk]);
                }
            }
        }
    }
    if (goal < 0) return null;
    const chain = [];
    for (let k = goal; k !== start && k >= 0; k = prev[k]) {
        if (ctx.blocked[k] && removable[k]) chain.push({ k, x: k % 50, y: (k - (k % 50)) / 50, r: removable[k] });
    }
    return chain;
}

function removeChain(ctx, chain, label) {
    const st = ctx.st;
    let done = 0;
    for (let i = 0; i < chain.length; i++) {
        const c = chain[i];
        const res = c.r.site ? c.r.obj.remove() : c.r.obj.destroy();
        if (res === OK) {
            util.warn(ctx.room.name + ': ' + label + ' at ' + c.x + ',' + c.y + ' by ' +
                (c.r.site ? 'removing site ' : 'destroying ') + c.r.obj.structureType);
            ctx.blocked[c.k] = 0;
            ctx.occupied[c.k] = 0;
            ctx.reach[c.k] = 1;
            done++;
            st.mem.plan.dirty = true;
        } else {
            util.warn(ctx.room.name + ': could not remove ' + c.r.obj.structureType + ' at ' + c.x + ',' + c.y + ' (' + res + ')');
            break;
        }
    }
    if (done) ctx.reach = computeReach(ctx);
    return done;
}

/** Make sure every source area connects to the main region. */
function ensureConnected(ctx) {
    const st = ctx.st;
    if (!st.ctrl) return;
    for (let i = 0; i < st.sources.length; i++) {
        const p = st.sources[i].pos;
        const ringTiles = ring(p.x, p.y, 1);
        let connected = false;
        for (let j = 0; j < ringTiles.length; j++) {
            const k = idx(ringTiles[j].x, ringTiles[j].y);
            if (inBounds(ringTiles[j].x, ringTiles[j].y) && !ctx.blocked[k] && ctx.reach[k]) connected = true;
        }
        if (connected) continue;
        const chain = tunnel(ctx, p, true, null);
        if (chain && chain.length) removeChain(ctx, chain, 'connecting source ' + p.x + ',' + p.y);
    }
}

/** Structures nobody can stand next to are useless: open a way or remove them. */
function fixUnreachable(ctx) {
    const st = ctx.st;
    const cheap = [STRUCTURE_EXTENSION, STRUCTURE_LINK, STRUCTURE_LAB];
    const valuable = [STRUCTURE_TOWER, STRUCTURE_STORAGE, STRUCTURE_TERMINAL];
    let removed = 0;
    const check = (list, isCheap) => {
        for (let i = 0; i < list.length && removed < 6; i++) {
            const s = list[i];
            if (!s.my) continue;
            if (reachNeighbours(ctx, s.pos.x, s.pos.y) > 0) continue;
            if (isCheap) {
                if (s.destroy() === OK) {
                    util.warn(ctx.room.name + ': destroying unreachable ' + s.structureType + ' at ' + s.pos.x + ',' + s.pos.y);
                    const k = idx(s.pos.x, s.pos.y);
                    ctx.blocked[k] = 0;
                    ctx.occupied[k] = 0;
                    ctx.count[s.structureType]--;
                    removed++;
                    st.mem.plan.dirty = true;
                }
            } else {
                const chain = tunnel(ctx, s.pos, false, null);
                if (chain && chain.length && chain.length <= 4) removed += removeChain(ctx, chain, 'reaching ' + s.structureType);
            }
        }
    };
    for (let t = 0; t < valuable.length; t++) check(st.byType[valuable[t]] || [], false);
    for (let t = 0; t < cheap.length; t++) check(st.byType[cheap[t]] || [], true);
    if (removed) ctx.reach = computeReach(ctx);
}

/**
 * Rooms that fell many levels keep dozens of dead extensions and towers that
 * turn the base into a maze. Inactive ones off the checkerboard are removed;
 * the planner rebuilds them in sane places as the room recovers.
 */
function pruneInactive(ctx) {
    if (!PLAN.pruneInactive || require('cycle').state(ctx.room.name)) return;
    const st = ctx.st;
    const types = [STRUCTURE_EXTENSION, STRUCTURE_TOWER, STRUCTURE_LINK, STRUCTURE_LAB];
    let removed = 0;
    for (let t = 0; t < types.length && removed < 12; t++) {
        const list = st.byType[types[t]] || [];
        const cap = allowed(types[t], st.rcl);
        if (list.length <= cap) continue;
        for (let i = 0; i < list.length && removed < 12; i++) {
            const s = list[i];
            if (!s.my || st.active[s.id]) continue;
            if ((s.pos.x + s.pos.y) % 2 === ctx.parity) continue;
            if (s.destroy() === OK) {
                const k = idx(s.pos.x, s.pos.y);
                ctx.blocked[k] = 0;
                ctx.occupied[k] = 0;
                ctx.count[s.structureType]--;
                removed++;
            }
        }
    }
    if (removed) {
        util.warn(ctx.room.name + ': pruned ' + removed + ' inactive off-grid structures');
        st.mem.plan.dirty = true;
        ctx.reach = computeReach(ctx);
    }
}

function unboxSpawns(room, st, ctx) {
    const spawns = st.activeSpawns;
    const exits = {};
    for (let s = 0; s < spawns.length; s++) {
        const spawn = spawns[s];
        let free = exitsAround(ctx, spawn.pos.x, spawn.pos.y);
        let attempts = 0;
        while (free < PLAN.spawnFreeTiles && attempts < 3) {
            attempts++;
            // Already-open ring tiles are excluded so each pass opens a new exit.
            const skip = {};
            const r = ring(spawn.pos.x, spawn.pos.y, 1);
            for (let i = 0; i < r.length; i++) {
                const k = idx(r[i].x, r[i].y);
                if (inBounds(r[i].x, r[i].y, 1) && !ctx.blocked[k]) skip[k] = true;
            }
            // Expensive structures (towers) only go when the spawn has no exit at all.
            const chain = tunnel(ctx, spawn.pos, free === 0, skip);
            if (!chain || !chain.length) break;
            if (!removeChain(ctx, chain, 'opening ' + spawn.name)) break;
            free = exitsAround(ctx, spawn.pos.x, spawn.pos.y);
        }
        // Free ring tiles that are walled pockets would trap released creeps: open them too.
        const r = ring(spawn.pos.x, spawn.pos.y, 1);
        for (let i = 0; i < r.length; i++) {
            const k = idx(r[i].x, r[i].y);
            if (!inBounds(r[i].x, r[i].y, 1) || ctx.blocked[k] || ctx.reach[k]) continue;
            const chain = tunnel(ctx, { x: r[i].x, y: r[i].y }, false, null);
            if (chain && chain.length && chain.length <= 2) removeChain(ctx, chain, 'opening pocket at ' + r[i].x + ',' + r[i].y);
        }
        exits[spawn.id] = exitDirections(ctx, spawn);
    }
    st.mem.plan.exits = exits;
}

const DIRS = [[0, -1, TOP], [1, -1, TOP_RIGHT], [1, 0, RIGHT], [1, 1, BOTTOM_RIGHT],
    [0, 1, BOTTOM], [-1, 1, BOTTOM_LEFT], [-1, 0, LEFT], [-1, -1, TOP_LEFT]];

function exitDirections(ctx, spawn) {
    const out = [];
    for (let i = 0; i < DIRS.length; i++) {
        const x = spawn.pos.x + DIRS[i][0];
        const y = spawn.pos.y + DIRS[i][1];
        if (!inBounds(x, y, 1)) continue;
        const k = idx(x, y);
        if (!ctx.blocked[k] && ctx.reach[k] && !isParkingTile(ctx, x, y)) out.push(DIRS[i][2]);
    }
    return out;
}

/* ------------------------------------------------------------------ */
/* Placement                                                           */
/* ------------------------------------------------------------------ */

function siteBudget(st) {
    const total = util.cache('siteTotal', () => Object.keys(Game.constructionSites).length);
    const rooms = util.ownedRooms().length || 1;
    const perRoom = util.clamp(Math.floor(95 / rooms), 3, PLAN.maxSitesPerRoom);
    return Math.min(perRoom - st.sites.length, 95 - total);
}

function placeOnBoard(ctx, type, need, maxRing, opts) {
    let placed = 0;
    for (let d = 1; d <= maxRing && placed < need; d++) {
        const r = ring(ctx.anchor.x, ctx.anchor.y, d);
        for (let i = 0; i < r.length && placed < need; i++) {
            if (!canPlaceBlocking(ctx, r[i].x, r[i].y, opts)) continue;
            if (place(ctx, type, r[i].x, r[i].y)) placed++;
            if (ctx.sitesFull) return placed;
        }
    }
    return placed;
}

function placeNear(ctx, type, center, minRing, maxRing, opts) {
    for (let d = minRing; d <= maxRing; d++) {
        const r = ring(center.x, center.y, d);
        for (let i = 0; i < r.length; i++) {
            if (!canPlaceBlocking(ctx, r[i].x, r[i].y, opts)) continue;
            if (place(ctx, type, r[i].x, r[i].y)) return true;
            if (ctx.sitesFull) return false;
        }
    }
    return false;
}

function hasSiteOrStructNear(ctx, type, x, y, range) {
    const room = ctx.room;
    const list = ctx.st.byType[type] || [];
    for (let i = 0; i < list.length; i++) {
        if (chebyshev(list[i].pos.x, list[i].pos.y, x, y) <= range) return true;
    }
    for (let i = 0; i < ctx.st.sites.length; i++) {
        const s = ctx.st.sites[i];
        if (s.structureType === type && chebyshev(s.pos.x, s.pos.y, x, y) <= range) return true;
    }
    void room;
    return false;
}

function placeContainerNear(ctx, target, range, preferFar) {
    let best = null;
    let bestScore = -Infinity;
    for (let d = 1; d <= range; d++) {
        const r = ring(target.x, target.y, d);
        for (let i = 0; i < r.length; i++) {
            const x = r[i].x;
            const y = r[i].y;
            if (!inBounds(x, y, 1)) continue;
            const k = idx(x, y);
            if (ctx.blocked[k] || ctx.occupied[k]) continue;
            if (nearSpawn(ctx, x, y, 1)) continue;
            const nb = walkableNeighbours(ctx, x, y, -1, -1);
            if (nb < 2) continue;
            let score = -chebyshev(x, y, ctx.anchor.x, ctx.anchor.y) * 2 + nb * 0.1;
            if (preferFar && d === 1) score -= 3;
            if (score > bestScore) {
                bestScore = score;
                best = { x, y };
            }
        }
    }
    if (best) return place(ctx, STRUCTURE_CONTAINER, best.x, best.y);
    return false;
}

function placeLinkNear(ctx, around, maxRange, extra) {
    let best = null;
    let bestScore = -Infinity;
    for (let d = 1; d <= maxRange; d++) {
        const r = ring(around.x, around.y, d);
        for (let i = 0; i < r.length; i++) {
            const x = r[i].x;
            const y = r[i].y;
            if (!canPlaceBlocking(ctx, x, y, { anyParity: true, minLanes: 1, ctrlMin: 2, accessOk: true })) continue;
            if (extra && !extra(x, y)) continue;
            // (place() refuses the crew's tiles: the next best one it is.)
            if (config.links.receiverFirst && (require('praise').reserved(ctx.room, x, y) || require('cycle').reserved(ctx.room.name, x, y, STRUCTURE_LINK))) continue;
            const score = -d * 2 + walkableNeighbours(ctx, x, y, -1, -1) * 0.1;
            if (score > bestScore) {
                bestScore = score;
                best = { x, y };
            }
        }
    }
    if (best) return place(ctx, STRUCTURE_LINK, best.x, best.y);
    return false;
}

/** The link that receives, where the storage stands by the controller: the tile that most of the upgraders' places touch. */
function placeCrewLink(ctx, stores) {
    const S = stores.s;
    const list = [];
    for (let x = S[0] - 2; x <= S[0] + 2; x++) for (let y = S[1] - 2; y <= S[1] + 2; y++) {
        const k = x * 50 + y;
        if ((x === S[0] && y === S[1]) || (x === stores.t[0] && y === stores.t[1]) || stores.way.indexOf(k) !== -1) continue;
        const stands = stores.stand.indexOf(k) !== -1;
        if (stands && stores.stand.length <= 6) continue;
        if (!canPlaceBlocking(ctx, x, y, { anyParity: true, minLanes: 1, ctrlMin: 2, accessOk: true })) continue;
        let n = 0;
        for (let i = 0; i < stores.stand.length; i++) {
            const q = stores.stand[i];
            if (q !== k && chebyshev(x, y, (q / 50) | 0, q % 50) <= 1) n++;
        }
        if (n) list.push([n * 10 - (stands ? 15 : 0) - chebyshev(x, y, S[0], S[1]), x, y]);
    }
    list.sort((a, b) => b[0] - a[0]);
    for (let i = 0; i < list.length; i++) {
        const k = list[i][1] * 50 + list[i][2];
        const stand = stores.stand;
        stores.stand = stand.filter(q => q !== k);
        if (place(ctx, STRUCTURE_LINK, list[i][1], list[i][2])) return true;
        stores.stand = stand;
    }
    return false;
}

function placeAll(room, st, ctx) {
    let budget = siteBudget(st);
    if (budget <= 0) return;
    const startBudget = budget;
    const rcl = st.rcl;
    const used = () => budget <= 0 || ctx.sitesFull;
    const spend = n => { budget -= n; };

    // The engine counts spawns of every owner against the RCL allowance: when
    // another player's leftover spawns use it up, no spawn of ours can ever be
    // placed, so no miner comes either and containers or roads are wasted work.
    // Helpers then only upgrade with what they loot and harvest.
    if (!st.spawns.length && !st.sites.some(s => s.structureType === STRUCTURE_SPAWN) &&
        have(ctx, STRUCTURE_SPAWN) >= allowed(STRUCTURE_SPAWN, rcl)) {
        if (!st.mem.noSpawnWarned || Game.time - st.mem.noSpawnWarned > 5000) {
            st.mem.noSpawnWarned = Game.time;
            util.warn(room.name + ': no spawn can be placed, ' + have(ctx, STRUCTURE_SPAWN) + ' spawn(s) of other players use the RCL' + rcl +
                ' allowance; nothing is planned here (release the room or remove those spawns)');
        }
        return;
    }

    // First spawn of a new room.
    if (!st.spawns.length && have(ctx, STRUCTURE_SPAWN) === 0 && allowed(STRUCTURE_SPAWN, rcl) > 0) {
        const a = ctx.anchor;
        if (place(ctx, STRUCTURE_SPAWN, a.x, a.y)) spend(1);
        else {
            const spot = findSpawnSpot(room, st);
            if (spot) {
                st.mem.plan.anchor = { x: spot.x, y: spot.y };
                st.mem.plan.dirty = true;
            }
            return;
        }
    }
    if (used()) return;

    // Storage and terminal beside the controller (cycle.js): their tiles are chosen before anything else is built.
    const stores = require('cycle').stores(room, st);
    if (config.cycle.enabled && config.cycle.stores && !room.storage && !st.spawns.length) return;
    const free = at => {
        const box = room.lookForAt(LOOK_STRUCTURES, at[0], at[1]).find(s => s.structureType === STRUCTURE_CONTAINER);
        if (box) box.destroy();
        return !box;
    };

    // Towers: close to the anchor, and before the extensions take the tiles there. In a
    // cramped base a tower further out still beats none.
    const towerNeed = allowed(STRUCTURE_TOWER, rcl) - have(ctx, STRUCTURE_TOWER);
    if (towerNeed > 0) {
        const n = placeOnBoard(ctx, STRUCTURE_TOWER, Math.min(towerNeed, budget), 7);
        spend(n);
        if (n < Math.min(towerNeed, budget) && !used()) spend(placeOnBoard(ctx, STRUCTURE_TOWER, Math.min(towerNeed - n, budget), 12));
    }
    if (used()) return;

    // Extensions.
    const extNeed = allowed(STRUCTURE_EXTENSION, rcl) - have(ctx, STRUCTURE_EXTENSION);
    if (extNeed > 0) spend(placeOnBoard(ctx, STRUCTURE_EXTENSION, Math.min(extNeed, budget), 12));
    if (used()) return;

    // Ramparts on critical structures come before everything else that is
    // optional: a bare tower or spawn is the first thing a raid takes down.
    // With a perimeter (config.defense.wallOnly) the city wall alone is kept up.
    if (rcl >= PLAN.rampartsFromRcl && !defense.wallOnly(st)) spend(placeRamparts(ctx, budget, defense.KEY_STRUCTURES));
    if (used()) return;
    // ... and over what other players left full of minerals and compounds: under our
    // rampart only we can empty it.
    if (rcl >= PLAN.rampartsFromRcl) spend(placeLootRamparts(ctx, budget));
    if (used()) return;

    // Perimeter ramparts sealing the base off from every exit.
    if (rcl >= PLAN.wallFromRcl) spend(placeWall(ctx, budget));
    if (used()) return;

    // Storage: near the anchor. In a base that grew tight around it before it had a storage of
    // ours (another player's stood there), beside the terminal or further out: a room is never
    // left without one for want of a tile within five.
    if (allowed(STRUCTURE_STORAGE, rcl) > have(ctx, STRUCTURE_STORAGE)) {
        if (stores) {
            if (free(stores.s) && place(ctx, STRUCTURE_STORAGE, stores.s[0], stores.s[1])) spend(1);
        } else if (placeNear(ctx, STRUCTURE_STORAGE, ctx.anchor, 2, 5) ||
            (st.terminal && placeNear(ctx, STRUCTURE_STORAGE, st.terminal.pos, 1, 3)) ||
            placeNear(ctx, STRUCTURE_STORAGE, ctx.anchor, 6, 12)) spend(1);
    }
    if (used()) return;

    // Containers next to sources and the controller.
    for (let i = 0; i < st.sources.length && !used(); i++) {
        const src = st.sources[i];
        if (src.container) continue;
        if (hasSiteOrStructNear(ctx, STRUCTURE_CONTAINER, src.pos.x, src.pos.y, 1)) continue;
        if (placeContainerNear(ctx, src.pos, 1, false)) spend(1);
    }
    if (used()) return;
    if (st.ctrl && !st.byCtrl && !st.ctrlContainer && !hasSiteOrStructNear(ctx, STRUCTURE_CONTAINER, st.ctrl.pos.x, st.ctrl.pos.y, 3)) {
        const at = stores && [stores.t, stores.s].find(q => st.ctrl.pos.getRangeTo(q[0], q[1]) <= 3);
        if (at ? place(ctx, STRUCTURE_CONTAINER, at[0], at[1]) : placeContainerNear(ctx, st.ctrl.pos, 2, true)) spend(1);
    }
    if (used()) return;

    // Links: controller first, then storage, then sources.
    let linkCap = allowed(STRUCTURE_LINK, rcl) - have(ctx, STRUCTURE_LINK);
    if (linkCap > 0 && !stores && st.ctrl && !st.ctrlLink && !hasSiteOrStructNear(ctx, STRUCTURE_LINK, st.ctrl.pos.x, st.ctrl.pos.y, 3)) {
        const around = st.ctrlContainer ? st.ctrlContainer.pos : st.ctrl.pos;
        const ctrlPos = st.ctrl.pos;
        const ok = placeLinkNear(ctx, around, st.ctrlContainer ? 1 : 3,
            (x, y) => chebyshev(x, y, ctrlPos.x, ctrlPos.y) <= 3 && chebyshev(x, y, ctrlPos.x, ctrlPos.y) >= 2);
        if (ok) {
            spend(1);
            linkCap--;
        }
    }
    if (used()) return;
    if (linkCap > 0 && st.storage && !st.storageLink &&
        !hasSiteOrStructNear(ctx, STRUCTURE_LINK, st.storage.pos.x, st.storage.pos.y, 2)) {
        if ((config.links.drink && stores && st.byCtrl && placeCrewLink(ctx, stores)) ||
            placeLinkNear(ctx, st.storage.pos, 2, (x, y) => (x + y) % 2 === ctx.parity) ||
            (config.links.receiverFirst && placeLinkNear(ctx, st.storage.pos, 2))) {
            spend(1);
            linkCap--;
        }
    }
    if (used()) return;
    // A link at a source is of use only while another one receives: without one the room's whole allowance stood at
    // the sources, full, and the energy beside them.
    const receives = !config.links.receiverFirst || st.ctrlLink || st.storageLink ||
        (st.storage && hasSiteOrStructNear(ctx, STRUCTURE_LINK, st.storage.pos.x, st.storage.pos.y, 2)) ||
        (st.ctrl && hasSiteOrStructNear(ctx, STRUCTURE_LINK, st.ctrl.pos.x, st.ctrl.pos.y, 3));
    if (!receives && st.storage && st.sourceLinks.length && st.sourceLinks.length >= allowed(STRUCTURE_LINK, rcl)) {
        const near = st.sourceLinks.slice().sort((a, b) => a.pos.getRangeTo(st.storage) - b.pos.getRangeTo(st.storage))[0];
        util.log(room.name + ': the link at ' + near.pos.x + ',' + near.pos.y + ' makes room for one that receives');
        near.destroy();
        return;
    }
    const far = config.links.drink && st.byCtrl ? st.sources.slice().sort((a, b) => b.pos.getRangeTo(st.storage) - a.pos.getRangeTo(st.storage)) : st.sources;
    for (let i = 0; receives && i < far.length && linkCap > 0 && !used(); i++) {
        const src = far[i];
        if (src.link) continue;
        if (!src.container) continue;
        if (hasSiteOrStructNear(ctx, STRUCTURE_LINK, src.pos.x, src.pos.y, 2)) continue;
        const sp = src.pos;
        if (placeLinkNear(ctx, src.container.pos, 1, (x, y) => chebyshev(x, y, sp.x, sp.y) >= 1)) {
            spend(1);
            linkCap--;
        }
    }
    if (used()) return;

    // Terminal: next to our storage, or to the one another player left (its contents go
    // through the terminal), or near the anchor.
    if (allowed(STRUCTURE_TERMINAL, rcl) > have(ctx, STRUCTURE_TERMINAL) && rcl >= (PLAN.terminalFrom || 6)) {
        const near = st.storage || room.storage;
        if (stores ? free(stores.t) && place(ctx, STRUCTURE_TERMINAL, stores.t[0], stores.t[1])
            : near ? placeNear(ctx, STRUCTURE_TERMINAL, near.pos, 1, 4) : placeNear(ctx, STRUCTURE_TERMINAL, ctx.anchor, 2, 6)) spend(1);
    }
    if (used()) return;

    // Extractor and a container for its miner, while the mineral is worth mining.
    if (rcl >= 6 && ctx.mineral && allowed(STRUCTURE_EXTRACTOR, rcl) > 0 && industry.wantsMineral(st)) {
        const m = ctx.mineral.pos;
        if (!have(ctx, STRUCTURE_EXTRACTOR)) {
            if (place(ctx, STRUCTURE_EXTRACTOR, m.x, m.y)) spend(1);
        } else if (st.extractor && !st.mineralContainer && !hasSiteOrStructNear(ctx, STRUCTURE_CONTAINER, m.x, m.y, 1)) {
            if (placeContainerNear(ctx, m, 1, false)) spend(1);
        }
    }
    if (used()) return;

    // Labs in one cluster: the hub as many as its level allows, a lab room
    // config.industry.roomLabs, one site at a time (the first one boosts upgraders already).
    const labsWanted = st.storage ? industry.labsWanted(st) : 0;
    if (labsWanted > 0) {
        const hub = industry.isHub(room.name);
        const labNeed = labsWanted - have(ctx, STRUCTURE_LAB);
        const building = !hub && st.sites.some(s => s.structureType === STRUCTURE_LAB);
        if (labNeed > 0 && !building) spend(placeLabs(ctx, Math.min(labNeed, budget, hub ? labNeed : 1)));
        if (used()) return;
    }
    // Hub: a factory once there are batteries to open.
    if (industry.isHub(room.name) && st.storage) {
        if (allowed(STRUCTURE_FACTORY, rcl) > have(ctx, STRUCTURE_FACTORY) && industry.wantsFactory()) {
            if (placeNear(ctx, STRUCTURE_FACTORY, st.storage.pos, 1, 5)) spend(1);
        }
        if (used()) return;
    }

    // Extra spawns at RCL7+.
    const spawnNeed = allowed(STRUCTURE_SPAWN, rcl) - have(ctx, STRUCTURE_SPAWN);
    for (let n = 0; n < spawnNeed && !used(); n++) {
        // Open ground near the anchor first; in a cramped base further out with fewer free sides.
        if (placeNear(ctx, STRUCTURE_SPAWN, ctx.anchor, 2, 6, { minLanes: 4 }) ||
            placeNear(ctx, STRUCTURE_SPAWN, ctx.anchor, 2, 10, { minLanes: 3 })) spend(1);
        else break;
    }
    if (used()) return;

    // Observer and power spawn at RCL8 (power.js): the observer as soon as the storage can pay
    // for it, the power spawn in the hub once there is power to burn; both near the storage.
    if (st.storage && allowed(STRUCTURE_OBSERVER, rcl) > have(ctx, STRUCTURE_OBSERVER) && power.wantsObserver(st)) {
        if (placeNear(ctx, STRUCTURE_OBSERVER, st.storage.pos, 3, 10)) spend(1);
    }
    if (used()) return;
    if (st.storage && allowed(STRUCTURE_POWER_SPAWN, rcl) > have(ctx, STRUCTURE_POWER_SPAWN) && power.wantsSpawn(st)) {
        if (placeNear(ctx, STRUCTURE_POWER_SPAWN, st.storage.pos, 1, 6)) spend(1);
    }
    if (used()) return;

    // Nuker at RCL8, once the room can pay for it (100k; the energy in the storage and in
    // the terminal counts), near the storage inside the wall.
    if (industry.nukerRoom(st) && st.storage && allowed(STRUCTURE_NUKER, rcl) > have(ctx, STRUCTURE_NUKER) &&
        industry.nukerFunds(st) >= config.nuker.buildEnergy) {
        if (placeNear(ctx, STRUCTURE_NUKER, st.storage.pos, 2, 8)) spend(1);
    }
    if (used()) return;

    // Roads from RCL3: spawn rings, then paths to containers.
    if (rcl >= PLAN.roadsFromRcl) spend(placeRoads(ctx, budget));
    if (used()) return;

    // Everything is built (nothing placed this pass, no other site waiting) and
    // energy is to spare: cover the rest of the base too.
    if (rcl >= PLAN.coverFromRcl && budget === startBudget && !defense.wallOnly(st) && defense.spareEnergy(st) &&
        st.sites.every(s => s.structureType === STRUCTURE_RAMPART)) {
        spend(placeRamparts(ctx, budget, PLAN.coverTypes));
    }
}

function placeRoads(ctx, budget) {
    let placed = 0;
    const st = ctx.st;
    const room = ctx.room;

    // Ring roads around spawns keep exits open and fast.
    for (let s = 0; s < ctx.spawnPos.length && placed < budget; s++) {
        const r = ring(ctx.spawnPos[s].x, ctx.spawnPos[s].y, 1);
        for (let i = 0; i < r.length && placed < budget; i++) {
            const x = r[i].x;
            const y = r[i].y;
            if (!inBounds(x, y, 1)) continue;
            const k = idx(x, y);
            if (ctx.road[k] || ctx.occupied[k] || ctx.terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (place(ctx, STRUCTURE_ROAD, x, y)) placed++;
            if (ctx.sitesFull) return placed;
        }
    }
    if (placed >= budget) return placed;

    // Paths: anchor -> every source container, controller container.
    if (st.mem.plan.roadsDone && Game.time - (st.mem.plan.roadsAt || 0) < 1500) return placed;

    const matrix = new PathFinder.CostMatrix();
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const k = idx(x, y);
            if (ctx.blocked[k]) matrix.set(x, y, 255);
            else if (ctx.road[k]) matrix.set(x, y, 1);
            else if (ctx.terrain.get(x, y) === TERRAIN_MASK_SWAMP) matrix.set(x, y, 6);
            else matrix.set(x, y, 3);
        }
    }

    const goals = [];
    for (let i = 0; i < st.sources.length; i++) {
        const src = st.sources[i];
        const p = src.container ? src.container.pos : src.pos;
        goals.push({ pos: p, range: src.container ? 0 : 1 });
    }
    if (st.ctrl) {
        const p = st.ctrlContainer ? st.ctrlContainer.pos : st.ctrl.pos;
        goals.push({ pos: p, range: st.ctrlContainer ? 1 : 2 });
    }

    const origin = new RoomPosition(ctx.anchor.x, ctx.anchor.y, room.name);
    let missing = 0;
    for (let g = 0; g < goals.length; g++) {
        const res = PathFinder.search(origin, goals[g], {
            roomCallback: name => (name === room.name ? matrix : false),
            maxRooms: 1,
            maxOps: 2000,
            plainCost: 3,
            swampCost: 6,
        });
        for (let i = 0; i < res.path.length; i++) {
            const p = res.path[i];
            const k = idx(p.x, p.y);
            if (ctx.road[k] || ctx.occupied[k] || ctx.blocked[k]) continue;
            if (chebyshev(p.x, p.y, goals[g].pos.x, goals[g].pos.y) === 0 && goals[g].range === 0) continue;
            missing++;
            if (placed >= budget || ctx.sitesFull) continue;
            if (place(ctx, STRUCTURE_ROAD, p.x, p.y)) placed++;
        }
    }
    st.mem.plan.roadsAt = Game.time;
    st.mem.plan.roadsDone = missing === 0;
    return placed;
}

/** Rampart sites over our structures of these types. */
function placeRamparts(ctx, budget, types) {
    let placed = 0;
    const st = ctx.st;
    for (let t = 0; t < types.length && placed < budget; t++) {
        const list = st.byType[types[t]] || [];
        for (let i = 0; i < list.length && placed < budget; i++) {
            const s = list[i];
            if (!s.my) continue;
            const k = idx(s.pos.x, s.pos.y);
            if (ctx.rampart[k]) continue;
            if (place(ctx, STRUCTURE_RAMPART, s.pos.x, s.pos.y)) placed++;
            if (ctx.sitesFull) return placed;
        }
    }
    return placed;
}

/** Rampart sites over stores of other players that hold at least 1000 of something besides energy. */
function placeLootRamparts(ctx, budget) {
    let placed = 0;
    const list = ctx.st.lootOther;
    for (let i = 0; i < list.length && placed < budget; i++) {
        const s = list[i];
        if (!s.structureType || industry.nonEnergy(s.store) < 1000) continue;
        const k = idx(s.pos.x, s.pos.y);
        if (ctx.rampart[k]) continue;
        if (place(ctx, STRUCTURE_RAMPART, s.pos.x, s.pos.y)) placed++;
        if (ctx.sitesFull) return placed;
    }
    return placed;
}

/**
 * Tiles for the lab cluster (y * 50 + x), kept in plan.labs: two reagent labs
 * diagonal to each other first, then every checkerboard tile within range 2
 * of both, so each of those can react from the two. Up to 8 labs; the lanes
 * between them stay free for the chemist.
 */
function planLabs(ctx) {
    const st = ctx.st;
    const plan = st.mem.plan;
    if (plan.labs) return plan.labs;
    if (plan.labsAt && Game.time - plan.labsAt < 5000) return null;
    plan.labsAt = Game.time;
    const origin = st.storage.pos;
    const ok = (x, y) => canPlaceBlocking(ctx, x, y);
    let best = null;
    for (let d = 2; d <= 12; d++) {
        const r = ring(origin.x, origin.y, d);
        for (let i = 0; i < r.length; i++) {
            const a = r[i];
            if (!ok(a.x, a.y)) continue;
            for (let q = 0; q < 4; q++) {
                const b = { x: a.x + (q & 1 ? 1 : -1), y: a.y + (q & 2 ? 1 : -1) };
                if (!ok(b.x, b.y)) continue;
                const tiles = [idx(a.x, a.y), idx(b.x, b.y)];
                for (let x = Math.max(a.x, b.x) - 2; x <= Math.min(a.x, b.x) + 2; x++) {
                    for (let y = Math.max(a.y, b.y) - 2; y <= Math.min(a.y, b.y) + 2; y++) {
                        if ((x === a.x && y === a.y) || (x === b.x && y === b.y)) continue;
                        if (ok(x, y)) tiles.push(idx(x, y));
                    }
                }
                // Six tiles cover RCL7; beyond that, closer to the storage beats bigger.
                const n = Math.min(tiles.length, 8);
                const score = (n >= 6 ? 100 : 0) + n * 5 - d * 4;
                if (n >= 3 && (!best || score > best.score)) best = { score, tiles: tiles.slice(0, 8) };
            }
        }
    }
    if (!best) {
        util.warn(st.name + ': no room for a lab cluster near the storage');
        return null;
    }
    plan.labs = best.tiles;
    for (let i = 0; i < best.tiles.length; i++) ctx.keep[best.tiles[i]] = 1;
    util.log(st.name + ': lab cluster planned on ' + best.tiles.length + ' tiles around ' + (best.tiles[0] % 50) + ',' + ((best.tiles[0] / 50) | 0));
    return plan.labs;
}

function placeLabs(ctx, need) {
    const tiles = planLabs(ctx);
    if (!tiles) return 0;
    let placed = 0;
    for (let i = 0; i < tiles.length && placed < need; i++) {
        const k = tiles[i];
        // Free, or only a road on it (roads do not stop a building).
        if (ctx.blocked[k] || ctx.rampart[k] || (ctx.occupied[k] && !ctx.road[k])) continue;
        if (place(ctx, STRUCTURE_LAB, k % 50, (k / 50) | 0)) placed++;
        if (ctx.sitesFull) break;
    }
    return placed;
}

/* ------------------------------------------------------------------ */
/* Armory: all of the hub's labs at a spot of the player's choosing     */
/* ------------------------------------------------------------------ */

// Ten labs on a 4x4 square: the two reagent labs in the middle of one diagonal, the other
// eight around them, each within range 2 of both. The corners and the middle of the other
// diagonal stay open, so a creep gets to every lab. Two mirror images; reagent labs first.
const ARMORY = [
    {
        labs: [[1, 1], [2, 2], [1, 0], [2, 0], [0, 1], [3, 1], [0, 2], [3, 2], [1, 3], [2, 3]],
        open: [[0, 0], [3, 0], [2, 1], [1, 2], [0, 3], [3, 3]],
    },
    {
        labs: [[2, 1], [1, 2], [1, 0], [2, 0], [0, 1], [3, 1], [0, 2], [3, 2], [1, 3], [2, 3]],
        open: [[0, 0], [3, 0], [1, 1], [2, 2], [0, 3], [3, 3]],
    },
];
// How far from the chosen spot the middle of the square may lie.
const ARMORY_REACH = 6;

/** Labs on these offsets from (ox, oy): does each keep a free neighbour that creeps can walk to from the base? */
function armoryReachable(ctx, ox, oy, labs) {
    const lab = {};
    for (let i = 0; i < labs.length; i++) lab[idx(ox + labs[i][0], oy + labs[i][1])] = 1;
    const inWindow = (x, y) => x >= ox - 1 && x <= ox + 4 && y >= oy - 1 && y <= oy + 4;
    const free = (x, y) => inBounds(x, y, 1) && !lab[idx(x, y)] && !ctx.blocked[idx(x, y)];
    const seen = {};
    const queue = [];
    // From the walkable ground of the base around the square, inward.
    for (let x = ox - 1; x <= ox + 4; x++) {
        for (let y = oy - 1; y <= oy + 4; y++) {
            const inside = x >= ox && x <= ox + 3 && y >= oy && y <= oy + 3;
            if (inside || !free(x, y) || !ctx.reach[idx(x, y)]) continue;
            seen[idx(x, y)] = 1;
            queue.push(x, y);
        }
    }
    for (let q = 0; q < queue.length; q += 2) {
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                const x = queue[q] + dx;
                const y = queue[q + 1] + dy;
                if (!inWindow(x, y) || seen[idx(x, y)] || !free(x, y)) continue;
                seen[idx(x, y)] = 1;
                queue.push(x, y);
            }
        }
    }
    return labs.every(p => {
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) if (seen[idx(ox + p[0] + dx, oy + p[1] + dy)]) return true;
        }
        return false;
    });
}

/**
 * The armory's square (industry.armory), as near the chosen spot as the ground
 * allows: lab tiles free of everything but roads (or holding a lab of ours already),
 * off the perimeter, clear of spawns, sources, the mineral, the controller and the
 * container and link access tiles; open tiles walkable; every lab reachable; the
 * most open ground around it on a tie. It becomes plan.labs (reagent labs first),
 * with plan.labsOpen (kept free) and plan.labsFor (the spot it was made for).
 */
function planArmory(ctx, a) {
    const st = ctx.st;
    const plan = st.mem.plan;
    if (plan.labsFor === a.key && plan.labs) return true;
    if (plan.armoryFail && plan.armoryFail.k === a.key && Game.time - plan.armoryFail.t < 5000) return false;
    const wall = {};
    if (plan.wall) for (let i = 0; i < plan.wall.length; i++) wall[plan.wall[i]] = 1;
    const ours = {};
    const labs = st.byType[STRUCTURE_LAB] || [];
    for (let i = 0; i < labs.length; i++) if (labs[i].my) ours[idx(labs[i].pos.x, labs[i].pos.y)] = 1;
    const labOk = (x, y) => {
        if (!inBounds(x, y, 3)) return false;
        const k = idx(x, y);
        if (ours[k]) return true;
        if (ctx.blocked[k] || ctx.rampart[k] || wall[k] || (ctx.occupied[k] && !ctx.road[k])) return false;
        return !nearSpawn(ctx, x, y, 1) && !nearImportant(ctx, x, y, 3, false);
    };
    const openOk = (x, y) => inBounds(x, y, 2) && !ctx.blocked[idx(x, y)];
    let best = null;
    // The middle of the square is (ox + 1.5, oy + 1.5).
    for (let oy = a.y - ARMORY_REACH - 1; oy <= a.y + ARMORY_REACH - 2; oy++) {
        for (let ox = a.x - ARMORY_REACH - 1; ox <= a.x + ARMORY_REACH - 2; ox++) {
            const d = (ox + 1.5 - a.x) * (ox + 1.5 - a.x) + (oy + 1.5 - a.y) * (oy + 1.5 - a.y);
            if (best && d > best.d) continue;
            let ring = 0;
            for (let x = ox - 1; x <= ox + 4; x++) {
                for (let y = oy - 1; y <= oy + 4; y++) {
                    if (x >= ox && x <= ox + 3 && y >= oy && y <= oy + 3) continue;
                    if (inBounds(x, y, 1) && !ctx.blocked[idx(x, y)]) ring++;
                }
            }
            if (best && d === best.d && ring <= best.ring) continue;
            for (let v = 0; v < ARMORY.length; v++) {
                const s = ARMORY[v];
                if (!s.labs.every(p => labOk(ox + p[0], oy + p[1]))) continue;
                if (!s.open.every(p => openOk(ox + p[0], oy + p[1]))) continue;
                if (!armoryReachable(ctx, ox, oy, s.labs)) continue;
                best = { d, ring, ox, oy, s };
                break;
            }
        }
    }
    if (!best) {
        plan.armoryFail = { k: a.key, t: Game.time };
        util.warn(st.name + ': no room for an armory of 10 labs within ' + ARMORY_REACH + ' tiles of ' + a.key + '; the labs stay where they are');
        return false;
    }
    delete plan.armoryFail;
    const at = p => idx(best.ox + p[0], best.oy + p[1]);
    plan.labs = best.s.labs.map(at);
    plan.labsOpen = best.s.open.map(at);
    plan.labsFor = a.key;
    for (let i = 0; i < plan.labs.length; i++) ctx.keep[plan.labs[i]] = 1;
    for (let i = 0; i < plan.labsOpen.length; i++) ctx.keep[plan.labsOpen[i]] = 1;
    let away = 0;
    for (let i = 0; i < labs.length; i++) if (labs[i].my && plan.labs.indexOf(idx(labs[i].pos.x, labs[i].pos.y)) < 0) away++;
    const r1 = best.s.labs[0];
    const r2 = best.s.labs[1];
    util.log(st.name + ': armory of 10 labs planned on ' + best.ox + ',' + best.oy + '-' + (best.ox + 3) + ',' + (best.oy + 3) +
        ' (reagent labs ' + (best.ox + r1[0]) + ',' + (best.oy + r1[1]) + ' and ' + (best.ox + r2[0]) + ',' + (best.oy + r2[1]) + ')' +
        (away ? '; the ' + away + ' lab(s) elsewhere are emptied and replaced one at a time' : ''));
    return true;
}

/**
 * The armory of the hub: plan its square, then remove the lab that leaves next
 * (industry.leaving) once the chemist has emptied it of minerals; its energy
 * stays in the ruin for the haulers, its slot goes to the next lab of the armory
 * on the following pass. An armory set in any other room is reported.
 */
function runArmory(ctx) {
    const st = ctx.st;
    const a = industry.armory(st);
    if (!a) {
        if (st.mem.armory && (!st.mem.armoryWarned || Game.time - st.mem.armoryWarned > 5000)) {
            st.mem.armoryWarned = Game.time;
            util.warn(st.name + ': Memory.rooms.' + st.name + '.armory is ignored: ' + (industry.isHub(st.name)
                ? 'x and y must lie between 3 and 46' : 'only the hub (' + industry.hubName() + ') has labs'));
        }
        return;
    }
    if (!st.storage || !planArmory(ctx, a)) return;
    // A lab site placed elsewhere before the armory was set would only be built to be removed.
    const plan = st.mem.plan;
    for (let i = 0; i < st.sites.length; i++) {
        const s = st.sites[i];
        if (s.structureType !== STRUCTURE_LAB || plan.labs.indexOf(idx(s.pos.x, s.pos.y)) >= 0 || s.remove() !== OK) continue;
        plan.dirty = true;
        util.log(st.name + ': armory: cancelled the lab site at ' + s.pos.x + ',' + s.pos.y);
    }
    const lab = industry.leaving(st);
    if (!lab || lab.mineralType || lab.destroy() !== OK) return;
    plan.dirty = true;
    let left = 0;
    for (let i = 0; i < st.labs.length; i++) {
        const l = st.labs[i];
        if (l !== lab && plan.labs.indexOf(idx(l.pos.x, l.pos.y)) < 0) left++;
    }
    util.log(st.name + ': armory: removed the emptied lab at ' + lab.pos.x + ',' + lab.pos.y + ' for one at ' + a.key + ' (' + left + ' left elsewhere)');
}

/**
 * Structures of other players in a room of ours are dead weight: inactive, in
 * the way and counted against our RCL allowance. Every one that holds nothing
 * is removed, their ramparts first (they stop our creeps and lock what they
 * cover), and so are their construction sites. One that still holds something
 * stays until it is emptied. At most planner.leftoversPerPass a pass; the
 * rest follows on the next ticks for as long as their number goes down.
 */
function clearLeftovers(ctx) {
    const max = PLAN.leftoversPerPass;
    if (!max) return;
    const st = ctx.st;
    let n = 0;
    let found = 0;
    let gone = 0;
    const sites = ctx.room.find(FIND_HOSTILE_CONSTRUCTION_SITES);
    for (let i = 0; i < sites.length; i++) {
        found++;
        if (n >= max) continue;
        if (sites[i].remove() === OK) {
            n++;
            gone++;
        }
    }
    const removed = {};
    const owners = {};
    let failed = null;
    const sweep = ramparts => {
        const list = util.find(ctx.room, FIND_HOSTILE_STRUCTURES);
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            const type = s.structureType;
            if ((type === STRUCTURE_RAMPART) !== ramparts || !CONSTRUCTION_COST[type]) continue;
            let full = false;
            if (s.store) for (const r in s.store) if (s.store[r] > 0) full = true;
            if (full && (type !== STRUCTURE_SPAWN || st.spawns.length)) continue;
            found++;
            if (n >= max) continue;
            const res = s.destroy();
            if (res !== OK) {
                failed = type + ' of ' + s.owner.username + ' (' + res + ')';
                continue;
            }
            n++;
            removed[type] = (removed[type] || 0) + 1;
            owners[s.owner.username] = true;
            const k = idx(s.pos.x, s.pos.y);
            if (ramparts) {
                // Another rampart cannot share the tile; what stands under it stays.
                ctx.rampart[k] = 0;
                if (!ctx.occupied[k]) ctx.blocked[k] = ctx.terrain.get(s.pos.x, s.pos.y) === TERRAIN_MASK_WALL ? 1 : 0;
            } else {
                ctx.blocked[k] = 0;
                ctx.occupied[k] = 0;
            }
            ctx.count[type]--;
        }
    };
    sweep(true);
    sweep(false);
    const types = Object.keys(removed);
    if (types.length) {
        util.warn(st.name + ': removed the empty leftovers of ' + Object.keys(owners).join(', ') + ': ' +
            types.map(t => removed[t] + ' ' + t).join(', '));
    }
    if (gone) util.warn(st.name + ': removed ' + gone + ' construction sites of other players');
    if (n) {
        // Again next tick (the rest, then what we build in their place), unless
        // the last round changed nothing: then the usual interval will do.
        if (!(found >= st.mem.leftovers)) st.mem.plan.dirty = true;
        ctx.reach = computeReach(ctx);
    }
    if (found) st.mem.leftovers = found;
    else delete st.mem.leftovers;
    if (failed && (!st.mem.leftoverWarned || Game.time - st.mem.leftoverWarned > 5000)) {
        st.mem.leftoverWarned = Game.time;
        util.warn(st.name + ': an empty leftover cannot be removed: ' + failed);
    }
}

/** Our structures the perimeter keeps inside (roads, ramparts and walls do not count). */
const WALL_SKIP = { [STRUCTURE_ROAD]: true, [STRUCTURE_RAMPART]: true, [STRUCTURE_WALL]: true };

/** The extractor and its container sit at the mineral, often far out: not worth a longer perimeter. */
function outsideWall(st, s) {
    return s.structureType === STRUCTURE_EXTRACTOR || s === st.mineralContainer;
}

function wallStructureCount(st) {
    let n = 0;
    for (const type in st.byType) {
        if (WALL_SKIP[type]) continue;
        const list = st.byType[type];
        for (let i = 0; i < list.length; i++) if ((list[i].my || type === STRUCTURE_CONTAINER) && !outsideWall(st, list[i])) n++;
    }
    return n;
}

/**
 * Perimeter tiles (y * 50 + x) from the min-cut between the exits and the
 * base: our structures plus wallMargin tiles, sources and the controller plus
 * one. Kept in plan.wall; recomputed after an RCL change or once the base has
 * more structures than at the last cut (never because some were destroyed).
 */
function wallPlan(ctx) {
    const st = ctx.st;
    const plan = st.mem.plan;
    const n = wallStructureCount(st);
    if (plan.wall && plan.wallRcl === st.rcl && n <= (plan.wallN || 0)) return plan.wall;
    if (plan.wall && Game.time - (plan.wallAt || 0) < 1000) return plan.wall;
    // One cut per tick empire-wide (~15 CPU each); the others wait for their next pass.
    const runs = util.cache('wallCuts', () => ({ n: 0 }));
    if (runs.n++ > 0) {
        plan.dirty = true;
        return plan.wall || [];
    }
    const protect = new Uint8Array(2500);
    const mark = (px, py, m) => {
        for (let x = Math.max(1, px - m); x <= Math.min(48, px + m); x++) {
            for (let y = Math.max(1, py - m); y <= Math.min(48, py + m); y++) protect[idx(x, y)] = 1;
        }
    };
    for (const type in st.byType) {
        if (WALL_SKIP[type]) continue;
        const list = st.byType[type];
        for (let i = 0; i < list.length; i++) {
            if ((list[i].my || type === STRUCTURE_CONTAINER) && !outsideWall(st, list[i])) mark(list[i].pos.x, list[i].pos.y, PLAN.wallMargin);
        }
    }
    for (let i = 0; i < st.sources.length; i++) mark(st.sources[i].pos.x, st.sources[i].pos.y, 1);
    if (st.ctrl) mark(st.ctrl.pos.x, st.ctrl.pos.y, 1);
    const terrain = ctx.terrain;
    const cpu = Game.cpu.getUsed();
    const tiles = mincut.cut((x, y) => terrain.get(x, y), protect);
    const old = plan.wall ? plan.wall.length : 0;
    plan.wall = tiles || [];
    plan.wallRcl = st.rcl;
    plan.wallN = n;
    plan.wallAt = Game.time;
    util.log(st.name + ': perimeter ' + plan.wall.length + ' rampart tiles (was ' + old + ', ' +
        (Game.cpu.getUsed() - cpu).toFixed(1) + ' CPU)');
    return plan.wall;
}

/** Rampart sites on the perimeter tiles. */
function placeWall(ctx, budget) {
    const wall = wallPlan(ctx);
    let placed = 0;
    for (let i = 0; i < wall.length && placed < budget; i++) {
        const k = wall[i];
        if (ctx.rampart[k]) continue;
        const x = k % 50;
        const y = (k / 50) | 0;
        if (ctx.terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        if (place(ctx, STRUCTURE_RAMPART, x, y)) placed++;
        if (ctx.sitesFull) return placed;
    }
    return placed;
}

/* ------------------------------------------------------------------ */

function run(room, st) {
    if (!st.ctrl || !st.ctrl.my) return;
    // The cycling room on its way up: what its level does not use stays where it stands.
    if (require('praise').climbing(room.name)) return;
    const mem = st.mem;
    if (!mem.plan || mem.plan.ver !== PLAN.version) {
        adopt(room, st);
        return;
    }
    const plan = mem.plan;
    const due = plan.dirty || ((Game.time + util.hashString(room.name)) % PLAN.interval === 0);
    if (!due) return;
    if (Game.cpu.bucket < config.cpu.plannerMinBucket) return;
    // Heavy passes are spread out: a few rooms per tick, and never when the tick is already expensive.
    const budget = util.cache('plannerBudget', () => ({ n: 0 }));
    if (budget.n >= PLAN.maxPassesPerTick || Game.cpu.getUsed() > Game.cpu.limit * 0.5) {
        plan.dirty = true;
        return;
    }
    budget.n++;
    plan.dirty = false;
    if (st.hostiles.length) return;
    if (!plan.anchor) {
        const spot = findSpawnSpot(room, st);
        if (!spot) return;
        plan.anchor = { x: spot.x, y: spot.y };
        plan.idle = findIdleSpot(room, st, spot);
        st.anchor = spot;
    }

    const ctx = buildContext(room, st);
    clearLeftovers(ctx);
    pruneInactive(ctx);
    ensureConnected(ctx);
    unboxSpawns(room, st, ctx);
    fixUnreachable(ctx);
    runArmory(ctx);
    placeAll(room, st, ctx);
}

module.exports = { run, adopt };
