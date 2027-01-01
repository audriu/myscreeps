/**
 * Towers and safe mode.
 */
const config = require('config');
const util = require('util');

/** What one tower does at a position: `base` up to TOWER_OPTIMAL_RANGE, a quarter of it from TOWER_FALLOFF_RANGE on. */
function towerPower(tower, pos, base) {
    const r = tower.pos.getRangeTo(pos);
    if (r <= TOWER_OPTIMAL_RANGE) return base;
    if (r >= TOWER_FALLOFF_RANGE) return base * (1 - TOWER_FALLOFF);
    return base * (1 - TOWER_FALLOFF * (r - TOWER_OPTIMAL_RANGE) / (TOWER_FALLOFF_RANGE - TOWER_OPTIMAL_RANGE));
}

/** Raw damage of all loaded towers on a position (falloff with range). */
function towerDamage(towers, pos) {
    let sum = 0;
    for (let i = 0; i < towers.length; i++) {
        if ((towers[i].store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        sum += towerPower(towers[i], pos, TOWER_POWER_ATTACK);
    }
    return sum;
}

/** Damage that actually lands after boosted TOUGH parts (same walk as the engine). */
function effectiveDamage(creep, raw) {
    let left = raw;
    let reduced = 0;
    const body = creep.body;
    for (let i = 0; i < body.length && left > 0; i++) {
        const p = body[i];
        if (p.hits <= 0) continue;
        const b = p.boost && BOOSTS[p.type] && BOOSTS[p.type][p.boost];
        const ratio = b && b.damage ? b.damage : 1;
        const taken = Math.min(p.hits / ratio, left);
        reduced += taken * (1 - ratio);
        left -= taken;
    }
    return raw - reduced;
}

/** HP per tick a hostile can get back: its own HEAL parts plus healers around it. */
function healOn(creep, hostiles) {
    let sum = 0;
    for (let i = 0; i < hostiles.length; i++) {
        const h = hostiles[i];
        const r = h === creep ? 0 : h.pos.getRangeTo(creep);
        if (r > 3) continue;
        const power = r <= 1 ? HEAL_POWER : RANGED_HEAL_POWER;
        for (let j = 0; j < h.body.length; j++) {
            const p = h.body[j];
            if (p.type !== HEAL || p.hits <= 0) continue;
            const b = p.boost && BOOSTS[HEAL][p.boost];
            sum += power * (b ? b.heal : 1);
        }
    }
    return sum;
}

/** Hostiles the towers can actually wear down; shooting the rest only burns energy. */
function hittable(st) {
    const out = [];
    for (let i = 0; i < st.hostiles.length; i++) {
        const h = st.hostiles[i];
        if (effectiveDamage(h, towerDamage(st.towers, h.pos)) > healOn(h, st.hostiles)) out.push(h);
    }
    return out;
}

/** Structures whose ramparts are thickened first. */
const KEY_STRUCTURES = [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_STORAGE, STRUCTURE_TERMINAL];

/**
 * Is this rampart of ours one the room keeps up? With config.defense.wallOnly and a
 * perimeter planned (plan.wall), only the perimeter tiles (the city wall) and ramparts
 * over stores other players left (only we may empty those); ramparts over our own
 * buildings are left to decay. A room without a perimeter keeps every rampart.
 */
function kept(st, r) {
    if (!config.defense.wallOnly) return true;
    const set = wallSet(st);
    if (!set) return true;
    if (set[r.pos.y * 50 + r.pos.x]) return true;
    for (let i = 0; i < st.loot.length; i++) if (st.loot[i].pos.isEqualTo(r.pos)) return true;
    return false;
}

/** Perimeter tiles of the room (y * 50 + x) as a lookup, or null when it has none. */
function wallSet(st) {
    const wall = st.mem.plan && st.mem.plan.wall;
    if (!wall || !wall.length) return null;
    const rh = util.roomHeap(st.name);
    if (!rh.wallSet || rh.wallSet.src !== wall) {
        const set = {};
        for (let i = 0; i < wall.length; i++) set[wall[i]] = true;
        rh.wallSet = { src: wall, set };
    }
    return rh.wallSet.set;
}

/**
 * The room's tiles (y * 50 + x) by what the planned perimeter makes of them, or null
 * in a room without one: 0 behind the wall, 1 outside (an exit can be walked to
 * without crossing it), 2 a tile of the wall itself. From the plan, not from the
 * ramparts standing, so a gap does not move a building outside.
 */
function wallSides(st) {
    const plan = st.mem.plan;
    const wall = plan && plan.wall;
    if (!wall || !wall.length) return null;
    const rh = util.roomHeap(st.name);
    const key = (plan.wallAt || 0) + ':' + wall.length;
    if (!rh.wallSides || rh.wallSides.key !== key) {
        const terrain = util.terrain(st.name);
        const side = new Uint8Array(2500);
        for (let i = 0; i < wall.length; i++) side[wall[i]] = 2;
        const queue = [];
        const open = (x, y) => {
            const k = y * 50 + x;
            if (side[k] || terrain.get(x, y) === TERRAIN_MASK_WALL) return;
            side[k] = 1;
            queue.push(k);
        };
        for (let i = 0; i < 50; i++) {
            open(i, 0);
            open(i, 49);
            open(0, i);
            open(49, i);
        }
        for (let q = 0; q < queue.length; q++) {
            const x = queue[q] % 50;
            const y = (queue[q] - x) / 50;
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const nx = x + dx;
                    const ny = y + dy;
                    if (nx >= 0 && nx <= 49 && ny >= 0 && ny <= 49) open(nx, ny);
                }
            }
        }
        rh.wallSides = { key, side };
    }
    return rh.wallSides.side;
}

/** Does this room hold only its perimeter (no new ramparts over buildings)? */
function wallOnly(st) {
    return !!(config.defense.wallOnly && wallSet(st));
}

/** Energy in reserve: storage, or the source containers in a room without one. */
function reserve(st) {
    if (st.storage) return st.storage.store[RESOURCE_ENERGY] || 0;
    let n = 0;
    for (let i = 0; i < st.sources.length; i++) {
        if (st.sources[i].container) n += st.sources[i].container.store[RESOURCE_ENERGY] || 0;
    }
    return n;
}

/**
 * Can workers spend energy on thickening ramparts? Needs a reserve above
 * config.defense.workerFortify (storage, or source containers without one);
 * stays on until the reserve falls below half of it so workers do not flip
 * between fortifying and upgrading every time the spawn drains the room.
 */
function spareEnergy(st) {
    const rh = util.roomHeap(st.name);
    if (rh.spareAt === Game.time) return rh.spare;
    const cfg = config.defense.workerFortify;
    const need = st.storage ? cfg.storage : cfg.containers;
    const have = reserve(st);
    if (st.downgrade) rh.spare = false;
    else if (have >= need) rh.spare = true;
    else if (have < need / 2) rh.spare = false;
    rh.spareAt = Game.time;
    return !!rh.spare;
}

/**
 * Our ramparts below the RCL goal (config.planner.rampartTarget), the ones over
 * spawns, towers, storage and terminal first, weakest first within each group.
 */
function fortifyTargets(st) {
    const rh = util.roomHeap(st.name);
    let ids = rh.fortify && Game.time - rh.fortify.t < 10 ? rh.fortify.list : null;
    if (!ids) {
        const goal = config.planner.rampartTarget[st.rcl] || 0;
        const key = {};
        for (let t = 0; t < KEY_STRUCTURES.length; t++) {
            const list = st.byType[KEY_STRUCTURES[t]] || [];
            for (let i = 0; i < list.length; i++) if (list[i].my) key[list[i].pos.x + ':' + list[i].pos.y] = true;
        }
        const list = (st.byType[STRUCTURE_RAMPART] || [])
            .filter(r => r.my && r.hits < goal && kept(st, r))
            .map(r => ({ id: r.id, hits: r.hits, key: key[r.pos.x + ':' + r.pos.y] ? 0 : 1 }));
        list.sort((a, b) => a.key - b.key || a.hits - b.hits);
        ids = list.map(e => e.id);
        rh.fortify = { t: Game.time, list: ids };
    }
    const out = [];
    for (let i = 0; i < ids.length; i++) {
        const r = Game.getObjectById(ids[i]);
        if (r) out.push(r);
    }
    return out;
}

/** A calm room that keeps one small worker (config.population.leanWorker). */
function lean(st) {
    return config.population.leanWorker > 0 && st.rcl >= config.population.leanFrom && !!st.storage && !st.sites.length && !st.danger && !st.downgrade && !underFire(st);
}

/**
 * Hits a calm room keeps its wall at: wallKeep, or what half of its ramparts had already when that is more (holding
 * a wall costs the same at any height, 3 hits a tick for a rampart; only raising it is dear). A new perimeter starts anew.
 */
function wallGoal(st, list) {
    const plan = st.mem.plan || {};
    const hits = list.map(r => r.hits).sort((a, b) => a - b);
    const now = hits.length ? Math.floor(hits[hits.length >> 1] / 10000) * 10000 : 0;
    const held = st.mem.wallHeld;
    if (!held || held.at !== plan.wallAt) st.mem.wallHeld = { at: plan.wallAt, hits: now };
    else if (now > held.hits) held.hits = now;
    return Math.min(config.planner.rampartTarget[st.rcl] || 0, Math.max(config.defense.wallKeep, st.mem.wallHeld.hits));
}

/** What the small worker mends of the wall, or null: the weakest rampart below wallGoal. */
function thin(st) {
    const rh = util.roomHeap(st.name);
    if (rh.thin && Game.time - rh.thin.t < 20) return rh.thin.id ? Game.getObjectById(rh.thin.id) : null;
    const list = (st.byType[STRUCTURE_RAMPART] || []).filter(r => r.my && kept(st, r));
    const goal = wallGoal(st, list);
    let best = null;
    for (let i = 0; i < list.length; i++) if (list[i].hits < goal && (!best || list[i].hits < best.hits)) best = list[i];
    rh.thin = { t: Game.time, id: best && best.id };
    return best;
}

/**
 * Does a share of this room's upgrading go into its wall (config.defense.wallShare): the
 * weakest rampart it keeps is below wallShareTo, it has a storage, and its storage is not
 * being spent on the wall already (spareEnergy). Not at RCL8, where the controller takes 15 a
 * tick and the rest piles up anyway, nor in the rooms of an upgrade focus, which have rules
 * of their own (logistics.isFocus, isDonor). Every room upgrades with all the energy it gets,
 * so without this its storage stood near empty and the wall at the 5k to 20k the towers and
 * the repairs hold (live, 2026-12-20: 17 of 21 rooms).
 */
function wallShare(st) {
    const cfg = config.defense;
    if (config.population.leanWorker > 0 && st.rcl >= config.population.leanFrom) return false;
    if (!cfg.wallShare || st.rcl >= 8 || !st.storage || st.downgrade) return false;
    const logistics = require('logistics');
    if (logistics.isFocus(st.name) || logistics.isDonor(st)) return false;
    if (spareEnergy(st)) return false;
    const list = fortifyTargets(st);
    // (Ramparts over key structures come first in that list: the weakest of all decides.)
    let weakest = Infinity;
    for (let i = 0; i < list.length; i++) if (list[i].hits < weakest) weakest = list[i].hits;
    return weakest < Math.min(cfg.wallShareTo, config.planner.rampartTarget[st.rcl] || 0);
}

/**
 * The spawn is waiting for energy to build a miner, a hauler or an emergency
 * creep (set by spawner.js). Peacetime tower repairs wait meanwhile: a tower
 * that repairs stays below the level at which it outranks the spawn, so a poor
 * room's whole income would go into roads and ramparts and nothing would spawn.
 */
function starved(st) {
    const at = util.roomHeap(st.name).starvedAt;
    return at != null && Game.time - at <= 1;
}

function pickTarget(st, hostiles) {
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < hostiles.length; i++) {
        const h = hostiles[i];
        let score = 0;
        if (util.hasParts(h, [HEAL])) score += 300;
        if (util.hasParts(h, [ATTACK, RANGED_ATTACK, WORK, CLAIM])) score += 100;
        // Prefer targets near our spawns and ones our towers hit hard (close).
        let minRange = 50;
        for (let t = 0; t < st.towers.length; t++) minRange = Math.min(minRange, st.towers[t].pos.getRangeTo(h));
        score -= minRange * 3;
        score -= h.hits / 100;
        if (score > bestScore) {
            bestScore = score;
            best = h;
        }
    }
    return best;
}

/** Ramparts the towers hold up whatever the distance: below this they are about to be lost. */
const RAMPART_FLOOR = 5000;

/**
 * What the towers mend in peace, looked up every 10 ticks: `list`, everything that needs it
 * (ramparts under the floor first, then what is worn, then ramparts to thicken; weakest first),
 * and `jobs`, tower id -> the one thing that tower works on until the next look.
 *
 * A tower's repair is 800 hits for 10 energy up to 5 tiles and 200 from 20 on, a creep's 1000
 * for the same energy. On 2026-12-23 the towers of 22 rooms spent 33 energy a tick at 37 hits
 * for each: every tower took the next entry of the list whatever the distance, so half the
 * shots were fired over 20 tiles, most at containers (which the miner on them and the
 * upgraders beside them mend) and at ramparts far above the floor. So:
 *  - what is about to be lost (a rampart under the floor, anything below towerRepairAny of
 *    its hits) goes to the nearest tower that is free, at any distance, the weakest first;
 *  - the rest (below repairBelow; thin ramparts while the storage is rich) only to a tower
 *    within towerRepairRange of it. Workers, miners and upgraders mend what is farther off.
 */
function repairPlan(st) {
    const rh = util.roomHeap(st.name);
    if (rh.towerRepair && Game.time - rh.towerRepair.t < 10) return rh.towerRepair;
    const cfg = config.defense;
    const list = [];
    const target = config.planner.rampartTarget[st.rcl] || 0;
    // Fortifying ramparts is a luxury: only with a healthy storage.
    const storageEnergy = st.storage ? (st.storage.store[RESOURCE_ENERGY] || 0) : 0;
    const fortify = storageEnergy > cfg.fortifyMinStorage;
    const all = st.room.find(FIND_STRUCTURES);
    for (let i = 0; i < all.length; i++) {
        const s = all[i];
        if (s.structureType === STRUCTURE_WALL) continue;
        if (s.structureType === STRUCTURE_RAMPART) {
            if (!s.my || !kept(st, s)) continue;
            if (s.hits < RAMPART_FLOOR) list.push({ id: s.id, urgency: 2, hits: s.hits, pos: s.pos, any: true });
            else if (fortify && s.hits < target) list.push({ id: s.id, urgency: 0, hits: s.hits, pos: s.pos });
            continue;
        }
        if (s.structureType === STRUCTURE_CONTAINER && !cfg.towerContainers && s.hits > s.hitsMax * 0.15) continue;
        if (s.hits < s.hitsMax * cfg.repairBelow) {
            list.push({ id: s.id, urgency: 1, hits: s.hits, pos: s.pos, any: s.hits < s.hitsMax * cfg.towerRepairAny });
        }
    }
    list.sort((a, b) => b.urgency - a.urgency || a.hits - b.hits);
    const free = st.towers.filter(t => (t.store[RESOURCE_ENERGY] || 0) >= cfg.towerRepairMinEnergy);
    const jobs = {};
    const give = (e, reach) => {
        let best = -1;
        let bestR = Infinity;
        for (let t = 0; t < free.length; t++) {
            const r = free[t].pos.getRangeTo(e.pos);
            if (r < bestR) {
                bestR = r;
                best = t;
            }
        }
        if (best < 0 || bestR > reach) return;
        jobs[free[best].id] = e.id;
        free.splice(best, 1);
    };
    for (let i = 0; i < list.length && free.length; i++) if (list[i].any) give(list[i], Infinity);
    for (let i = 0; i < list.length && free.length; i++) if (!list[i].any) give(list[i], cfg.towerRepairRange);
    rh.towerRepair = { t: Game.time, list: list.map(e => e.id), jobs };
    return rh.towerRepair;
}

function repairList(st) {
    return repairPlan(st).list;
}

/**
 * What hostiles did to the base in the last tick, from the room's event log:
 * `wall`, the ramparts of the perimeter they hit and that still stand (`damage`
 * taken, `lost` once the towers' and workers' repairs are counted); `broken`, a
 * rampart of it they destroyed; `building`, one of our buildings behind it they
 * hit (a hit on a rampart over one counts as a hit on it). In a room without a
 * perimeter every rampart and building of ours counts. Left out: hits on our
 * creeps, on buildings outside the wall, on a rampart that is neither part of
 * the wall nor over a building, and nukes (safe mode does not stop them). `npc`
 * marks what only NPC invaders did.
 */
function hostileHits(st, mine) {
    const out = { wall: [], broken: null, building: null };
    let invadersOnly = true;
    for (let i = 0; i < st.hostiles.length; i++) if (st.hostiles[i].owner.username !== 'Invader') invadersOnly = false;
    const wall = wallSet(st);
    const sides = wallSides(st);
    const byId = {};
    const log = st.room.getEventLog();
    for (let i = 0; i < log.length; i++) {
        const ev = log[i];
        if (ev.event !== EVENT_ATTACK || !ev.data || ev.data.attackType === EVENT_ATTACK_TYPE_NUKE) continue;
        const attacker = Game.getObjectById(ev.objectId);
        // Our towers and creeps never hit our own things; an attacker that died since is not ours either.
        if (attacker && attacker.my) continue;
        const who = attacker && attacker.owner ? attacker.owner.username : null;
        // An attacker that died since was an invader if only invaders are left.
        const npc = who === 'Invader' || (!who && invadersOnly);
        const name = who || (npc ? 'Invader' : 'hostile');
        const target = Game.getObjectById(ev.data.targetId);
        // A hit that destroyed its target (a dismantler one-shots an extension)
        // leaves nothing to look up: last tick's list of our structures knows it.
        const hit = target
            ? (target.my && target.structureType ? { type: target.structureType, k: target.pos.y * 50 + target.pos.x } : null)
            : (mine && mine[ev.data.targetId]);
        if (!hit) continue;
        let type = hit.type;
        if (type === STRUCTURE_RAMPART && wall && !wall[hit.k]) {
            // Not a rampart of the wall: it stands for the building under it, if there is one.
            const under = st.room.lookForAt(LOOK_STRUCTURES, hit.k % 50, (hit.k - hit.k % 50) / 50)
                .filter(s => s.my && s.structureType !== STRUCTURE_RAMPART)[0];
            if (!under) continue;
            type = 'rampart over the ' + under.structureType;
        } else if (type === STRUCTURE_RAMPART) {
            if (!target) {
                if (!out.broken || (out.broken.npc && !npc)) out.broken = { name, k: hit.k, npc };
                continue;
            }
            let w = byId[target.id];
            if (!w) {
                w = byId[target.id] = { rampart: target, damage: 0, lost: 0, name, k: hit.k, npc: true };
                out.wall.push(w);
            }
            w.damage += ev.data.damage;
            if (!npc && w.npc) {
                w.npc = false;
                w.name = name;
            }
            continue;
        }
        if (sides && sides[hit.k]) continue;
        if (!out.building || (out.building.npc && !npc)) {
            out.building = { name, type, k: hit.k, damage: ev.data.damage, destroyed: !target, npc };
        }
    }
    for (let i = 0; i < out.wall.length; i++) {
        const w = out.wall[i];
        w.lost = mine && mine[w.rampart.id] ? mine[w.rampart.id].hits - w.rampart.hits : w.damage;
    }
    return out;
}

/**
 * A breach of the base in the last tick, as the reason for safe mode, or null.
 *  - One of our buildings behind the wall was hit: the wall has been passed.
 *  - A rampart of the wall was broken, or is breaking: it lost hits in that
 *    tick, repairs counted, and has no more left than the hostiles took off it
 *    in config.defense.safeModeWallTicks such ticks (what they took, not what
 *    it lost: the repairs that still slow them may be the last a tower had).
 * Nothing else is worth a charge, 20,000 ticks in which no other room of ours
 * can start safe mode, and the cooldown: not a hit on our creeps (a worker
 * caught at an exit), not one on a rampart that holds. NPC invaders do not
 * count at all while the towers out-damage every hostile in the room.
 */
function breach(hits, towersWin) {
    const counts = h => !!h && !(towersWin && h.npc);
    const at = k => (k % 50) + ',' + ((k - k % 50) / 50);
    if (counts(hits.broken)) return hits.broken.name + ' broke the rampart at ' + at(hits.broken.k);
    const b = hits.building;
    if (counts(b)) return b.name + ' hit the ' + b.type + ' at ' + at(b.k) + ' for ' + b.damage + (b.destroyed ? ' (destroyed)' : '');
    for (let i = 0; i < hits.wall.length; i++) {
        const w = hits.wall[i];
        if (counts(w) && w.lost > 0 && w.rampart.hits <= w.damage * config.defense.safeModeWallTicks) {
            return w.name + ' took ' + w.damage + ' off the rampart at ' + at(w.k) + ', ' + w.rampart.hits + ' left';
        }
    }
    return null;
}

/**
 * Remembers the rampart of the perimeter that hostiles are breaking, for the
 * workers (underFire): one that would stand fewer than
 * config.defense.wallHoldTicks ticks of what it took in the last one, the
 * one with the fewest left. Once held it stays held until it would stand
 * twice as long, or the hits stop.
 */
function noteFire(st, hits) {
    const rh = util.roomHeap(st.name);
    if (!hits || !wallSet(st)) {
        rh.fire = null;
        return;
    }
    let worst = null;
    for (let i = 0; i < hits.wall.length; i++) {
        const w = hits.wall[i];
        const held = rh.fire && rh.fire.id === w.rampart.id;
        if (w.rampart.hits >= w.damage * config.defense.wallHoldTicks * (held ? 2 : 1)) continue;
        if (!worst || w.rampart.hits / w.damage < worst.rampart.hits / worst.damage) worst = w;
    }
    if (worst) rh.fire = { t: Game.time, id: worst.rampart.id, damage: worst.damage };
    else if (rh.fire && Game.time - rh.fire.t > FIRE_TICKS) rh.fire = null;
}

/** A rampart stays under fire for this many ticks after the last hit (hostiles shift, a tick is missed). */
const FIRE_TICKS = 5;

/** The rampart of the perimeter that hostiles are breaking and workers are to mend (see noteFire), or null. */
function underFire(st) {
    const fire = util.roomHeap(st.name).fire;
    if (!fire || Game.time - fire.t > FIRE_TICKS) return null;
    return Game.getObjectById(fire.id);
}

/**
 * WORK parts the room wants among its workers while hostiles its towers cannot
 * wear down are breaking a rampart of the wall, 0 otherwise: three times what
 * out-repairs the hits, since a worker spends more than half its time fetching
 * energy.
 */
function holdWork(st) {
    const rh = util.roomHeap(st.name);
    if (rh.standoff !== Game.time || !underFire(st)) return 0;
    return Math.ceil(rh.fire.damage * 3 / REPAIR_POWER);
}

/**
 * Where a worker mends that rampart from: a tile behind the wall within repair
 * range that no hostile reaches (three tiles for ranged attackers, one hand to
 * hand), the nearest one to the worker; the tile it stands on when that will
 * do. Null when there is none. `skip(k)`: tiles (y * 50 + x) it could not get to.
 */
function holdSpot(st, rampart, creep, skip) {
    const sides = wallSides(st);
    if (!sides) return null;
    const armed = [];
    for (let i = 0; i < st.hostiles.length; i++) {
        const h = st.hostiles[i];
        const reach = util.hasParts(h, [RANGED_ATTACK]) ? 3 : (util.hasParts(h, [ATTACK]) ? 1 : 0);
        if (reach) armed.push({ x: h.pos.x, y: h.pos.y, reach });
    }
    const safe = (x, y) => {
        if (sides[y * 50 + x] !== 0) return false;
        for (let i = 0; i < armed.length; i++) {
            if (Math.max(Math.abs(armed[i].x - x), Math.abs(armed[i].y - y)) <= armed[i].reach) return false;
        }
        return true;
    };
    if (creep.pos.inRangeTo(rampart, 3) && safe(creep.pos.x, creep.pos.y)) return creep.pos;
    const terrain = util.terrain(st.name);
    let best = null;
    let bestD = Infinity;
    for (let x = Math.max(1, rampart.pos.x - 3); x <= Math.min(48, rampart.pos.x + 3); x++) {
        for (let y = Math.max(1, rampart.pos.y - 3); y <= Math.min(48, rampart.pos.y + 3); y++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL || !safe(x, y) || (skip && skip(y * 50 + x))) continue;
            const d = Math.max(Math.abs(creep.pos.x - x), Math.abs(creep.pos.y - y));
            if (d >= bestD) continue;
            if (st.room.lookForAt(LOOK_CREEPS, x, y).length) continue;
            if (st.room.lookForAt(LOOK_STRUCTURES, x, y).some(util.isBlockingStructure)) continue;
            best = new RoomPosition(x, y, st.name);
            bestD = d;
        }
    }
    return best;
}

/**
 * Would a defender with this body wear down any of the hostiles: its ATTACK
 * parts against the healing that hostile gets. One that would not only feeds
 * them its energy.
 */
function beatable(st, body) {
    let attack = 0;
    for (let i = 0; i < body.length; i++) if (body[i] === ATTACK) attack += ATTACK_POWER;
    for (let i = 0; i < st.hostiles.length; i++) {
        const h = st.hostiles[i];
        if (effectiveDamage(h, attack) > healOn(h, st.hostiles)) return true;
    }
    return false;
}

/**
 * Towers that cannot out-damage the hostiles keep the wall standing instead. A
 * rampart that was hit is left to the workers while it would stand more than
 * config.defense.towerHoldTicks ticks of that damage (they mend for a fifth of
 * what a tower at range spends); below that the nearest towers out-repair the
 * hits, as few of them as it takes. Returns the towers that are left.
 */
function holdWall(st, hits) {
    const free = st.towers.filter(t => (t.store[RESOURCE_ENERGY] || 0) >= TOWER_ENERGY_COST);
    const jobs = hits ? hits.wall.filter(w => w.rampart.hits < w.damage * config.defense.towerHoldTicks) : [];
    jobs.sort((a, b) => a.rampart.hits / a.damage - b.rampart.hits / b.damage);
    for (let i = 0; i < jobs.length && free.length; i++) {
        const rampart = jobs[i].rampart;
        free.sort((a, b) => a.pos.getRangeTo(rampart) - b.pos.getRangeTo(rampart));
        let need = jobs[i].damage * 1.25;
        while (need > 0 && free.length) {
            const tower = free.shift();
            tower.repair(rampart);
            need -= towerPower(tower, rampart.pos, TOWER_POWER_REPAIR);
        }
    }
    return free;
}

/**
 * The towers that have nothing to hold, in a room whose hostiles they cannot
 * out-damage. A siege lasts as long as its creeps live and what the towers
 * hold is for the wall, so one tower acts in a tick, the nearest: it heals
 * the creep of ours that has lost most, or mends a rampart of the wall that is
 * about to decay away (the rest of the upkeep waits for the hostiles to go).
 */
function standBy(st, free) {
    if (!free.length) return;
    const nearest = pos => free.reduce((a, t) => (!a || t.pos.getRangeTo(pos) < a.pos.getRangeTo(pos) ? t : a), null);
    const hurt = util.find(st.room, FIND_MY_CREEPS, 'hurt', c => c.hits < c.hitsMax);
    if (hurt.length) {
        const worst = hurt.reduce((a, c) => (!a || c.hitsMax - c.hits > a.hitsMax - a.hits ? c : a), null);
        nearest(worst.pos).heal(worst);
        return;
    }
    const list = repairList(st);
    const rampart = list.length ? Game.getObjectById(list[0]) : null;
    if (rampart && rampart.structureType === STRUCTURE_RAMPART && rampart.hits <= RAMPART_DECAY_AMOUNT * 2) nearest(rampart.pos).repair(rampart);
}

/** Our structures in the room by id (type, tile and hits), kept while hostiles are around. */
function rememberMine(st) {
    const mine = {};
    for (const type in st.byType) {
        const list = st.byType[type];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (s.my) mine[s.id] = { type, k: s.pos.y * 50 + s.pos.x, hits: s.hits };
        }
    }
    return mine;
}

/** Safe mode only once hostiles have breached the base: see breach(). */
function maybeSafeMode(st, hits, towersWin) {
    const ctrl = st.ctrl;
    if (!hits || !ctrl.safeModeAvailable || ctrl.safeMode || ctrl.safeModeCooldown || ctrl.upgradeBlocked) return;
    const reason = breach(hits, towersWin);
    if (!reason) return;

    const res = ctrl.activateSafeMode();
    if (res === OK) {
        util.error(st.name + ': SAFE MODE (' + reason + ')');
        Game.notify('Safe mode activated in ' + st.name + ': ' + reason);
    } else {
        const rh = util.roomHeap(st.name);
        if (!rh.safeFailAt || Game.time - rh.safeFailAt > 100) {
            rh.safeFailAt = Game.time;
            util.error(st.name + ': safe mode failed (' + res + ') after ' + reason);
        }
    }
}

function run(room, st) {
    const rh = util.roomHeap(st.name);
    // What hostiles did last tick, read against last tick's list of our structures.
    const hits = st.danger ? hostileHits(st, rh.mine) : null;
    rh.mine = st.hostiles.length ? rememberMine(st) : null;
    noteFire(st, hits);

    const targets = st.hostiles.length && st.towers.length ? hittable(st) : [];
    // Hostiles the towers cannot wear down, or no towers: the wall has to outlast them.
    rh.standoff = st.danger && !targets.length ? Game.time : 0;
    if (targets.length) {
        const target = pickTarget(st, targets);
        for (let i = 0; i < st.towers.length; i++) st.towers[i].attack(target);
    } else if (st.hostiles.length && st.towers.length) {
        // Out-healed (e.g. boosted TOUGH + HEAL): hold fire and out-repair what they take off the wall instead.
        if (!rh.outhealedAt || Game.time - rh.outhealedAt > 500) {
            rh.outhealedAt = Game.time;
            util.warn(st.name + ': towers cannot out-damage the hostiles\' healing; keeping the wall up instead');
        }
        standBy(st, holdWall(st, hits));
    } else if (st.towers.length) {
        const hurt = util.find(room, FIND_MY_CREEPS, 'hurt', c => c.hits < c.hitsMax);
        let jobs = null;
        const hold = starved(st);
        for (let i = 0; i < st.towers.length; i++) {
            const tower = st.towers[i];
            if (hurt.length) {
                tower.heal(tower.pos.findClosestByRange(hurt));
                continue;
            }
            if (hold || (tower.store[RESOURCE_ENERGY] || 0) < config.defense.towerRepairMinEnergy) continue;
            if (!jobs) jobs = repairPlan(st).jobs;
            const target = jobs[tower.id] ? Game.getObjectById(jobs[tower.id]) : null;
            if (target && target.hits < target.hitsMax) tower.repair(target);
        }
    }
    if (st.danger) {
        maybeSafeMode(st, hits, st.hostiles.length > 0 && targets.length === st.hostiles.length);
        if (!rh.alertAt || Game.time - rh.alertAt > 500) {
            rh.alertAt = Game.time;
            const owners = {};
            for (let i = 0; i < st.hostiles.length; i++) owners[st.hostiles[i].owner.username] = true;
            util.warn(st.name + ': ' + st.hostiles.length + ' hostile creep(s) from ' + Object.keys(owners).join(','));
        }
    }
}

module.exports = { run, spareEnergy, lean, thin, wallShare, fortifyTargets, starved, kept, wallOnly, underFire, holdWork, holdSpot, beatable, KEY_STRUCTURES };
