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
 *   storage). Memory.empire.keeperSkip = { ROOM: tick }: rooms left alone until then (nothing
 *   there can be worked, killers lost).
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
 * Where the work on the thing at `m` (a mineral or a source) is done, from the room's terrain
 * and what the scouts saw: the tile beside it the miner stands on, the lair whose keeper
 * guards it, and the killer's tile (three from that lair, as near the miner's tile as that
 * allows). Null when it cannot be worked: no free tile beside it, no lair near it, or a
 * second lair close by.
 */
function layoutAt(name, intel, m) {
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
function approach(st, name, intel, spot) {
    const res = PathFinder.search(st.storage.pos, { pos: at(spot, name), range: 0 }, {
        plainCost: 2,
        swampCost: 10,
        maxRooms: 2,
        maxOps: 8000,
        roomCallback: rn => (rn === st.name || rn === name ? util.routeMatrix(rn) : false),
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
function sourceSites(st, name, intel) {
    const out = [];
    const src = (intel && intel.src) || [];
    for (let i = 0; i < src.length; i++) {
        const m = [src[i].x, src[i].y];
        const where = layoutAt(name, intel, m);
        const way = where && approach(st, name, intel, where.spot);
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
            if (it.core) continue;
            const dig = short(it.min.t) && grown(it);
            if (!dig && !CFG.sources) continue;
            const where = dig ? layout(name, it) : null;
            const src = CFG.sources ? sourceSites(st, name, it) : [];
            if (!where && !src.length) {
                skip[name] = Game.time + CFG.skip;
                continue;
            }
            all[name] = Object.assign({ from: st.name, t: it.min.t, at: Game.time, lost: 0, dig: !!where }, where || {});
            if (CFG.sources) all[name].src = src;
            util.log('Keeper mine ' + name + ': ' + st.name + ' takes ' + [
                where ? 'its ' + it.min.t + ' (the empire holds ' + ((util.heap.stockTotals && util.heap.stockTotals[it.min.t]) || 0) + ')' : null,
                src.length ? src.length + ' of its sources (' + src.map(s => s.d).join(', ') + ' ticks from the storage)' : null,
            ].filter(Boolean).join(' and '));
            busy[st.name] = true;
            n++;
            break;
        }
    }
    return scouts;
}

/**
 * Energy haulers a mine's sources need: what the sources make over the round trips, in
 * loads. A source gives srcShare of its 4000 (its miner is away while a keeper lives), and
 * its keeper leaves srcCorpse when it is shot, once in the same 300 ticks.
 */
function haulersWanted(st, src) {
    const load = util.clamp(Math.floor(Math.min(st.cap, CFG.srcHaulerEnergy) / 100), 1, 25) * CARRY_CAPACITY;
    const rate = (CFG.srcShare * SOURCE_ENERGY_KEEPER_CAPACITY + (CFG.srcGather ? CFG.srcCorpse || 0 : 0)) / ENERGY_REGEN_TIME;
    let need = 0;
    for (let i = 0; i < src.length; i++) need += rate * (2 * (src[i].d || CFG.walk) + 20);
    return util.clamp(Math.ceil(need / load), 1, CFG.srcHaulers);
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
            mine.src = sourceSites(st, name, intel[name]);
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
    for (const name in all) {
        const mine = all[name];
        const want = (role, count, priority, lead, tag, bodyKey) => wants.push({
            role, spawnIn: mine.from, home: mine.from, count, priority, lead, bodyKey: bodyKey || role,
            memory: Object.assign({ mine: name }, tag), match: Object.assign({ mine: name }, tag),
        });
        const lead = CREEP_SPAWN_TIME * MAX_CREEP_SIZE + CFG.walk;
        const src = sourcesOf(mine);
        // The next killer is there before this one dies: the walk to the farthest source, and a wait for a free spawn.
        const far = src.reduce((n, s) => Math.max(n, (s.d || 0) + CFG.spawnWait), CFG.walk);
        // In this order: a miner without its killer only waits, a hauler without its miner too.
        want('keeperKiller', 1, CFG.priority + 2, CREEP_SPAWN_TIME * MAX_CREEP_SIZE + far, {});
        if (mine.mineral && mine.dig !== false) {
            want('keeperMiner', 1, CFG.priority + 1, lead, { src: -1 });
            want('keeperHauler', CFG.haulers, CFG.priority, 0, { load: 'm' });
        }
        for (let i = 0; i < src.length; i++) {
            want('keeperMiner', 1, CFG.priority + 1, CREEP_SPAWN_TIME * (2 * CFG.srcWork + 4) + (src[i].d || CFG.walk), { src: i }, 'keeperSrcMiner');
        }
        if (src.length) want('keeperHauler', haulersWanted(byName[mine.from], src), CFG.priority, 0, { load: 'e' }, 'keeperEnergyHauler');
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

/**
 * NPC invaders in the mine room, once a tick by whoever sees it. The killer takes those it
 * can shoot dead at a loss of killerSpare hits at most (their damage beyond its healing,
 * over the ticks its shots need against their hits and healing). More than that and everyone
 * waits in the home room (mine.away) until they are gone: the last of them dead of age, or
 * the killer, which looks in now and then (mine.peek), finding the room empty.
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
        return;
    }
    let dmg = 0;
    let heal = 0;
    let hits = 0;
    let ttl = 0;
    for (let i = 0; i < list.length; i++) {
        const p = strength(list[i]);
        dmg += p.dmg;
        heal += p.heal;
        hits += list[i].hits;
        ttl = Math.max(ttl, list[i].ticksToLive || CREEP_LIFE_TIME);
    }
    if (heal < CFG.killerDamage && Math.max(0, dmg - CFG.killerHeal) * hits / (CFG.killerDamage - heal) <= CFG.killerSpare) return;
    if (!(mine.away > Game.time)) {
        util.warn('Keeper mine ' + name + ': invaders (' + dmg + ' damage and ' + heal + ' healing a tick, ' + hits + ' hits) are more than the killer can take; ' +
            'everyone waits in ' + mine.from + ' for ' + ttl + ' ticks at most');
    }
    mine.away = Game.time + ttl + 5;
    mine.peek = Game.time + CFG.peek;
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
    const lairAt = at(s.lair, name);
    // (Its keeper walks from the lair to what it guards: no farther from the lair than that is.)
    const span = range(s.lair, s.at);
    const list = foes(room);
    let near = false;
    for (let i = 0; i < list.length; i++) {
        if (!armed(list[i])) continue;
        // An armed invader goes for whoever it finds: out of the room.
        if (list[i].owner.username !== KEEPER) {
            out.v = OUT;
            return out;
        }
        if (list[i].pos.getRangeTo(spot) <= CFG.reach || list[i].pos.getRangeTo(lairAt) <= span) near = true;
    }
    if (near) return out;
    const lair = room.lookForAt(LOOK_STRUCTURES, s.lair[0], s.lair[1]).find(x => x.structureType === STRUCTURE_KEEPER_LAIR);
    if (lair && lair.ticksToSpawn != null) out.left = lair.ticksToSpawn;
    if (out.left > leave) out.v = WORK_ON;
    return out;
}

/** Out of the mine room and off the edge, then wait (the home room is next door). */
function retreat(creep, name, st) {
    if (creep.room.name !== name && !util.onEdge(creep.pos)) {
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
    if (Game.rooms[name]) assess(mine, name, Game.rooms[name]);
    if (mine.core || mine.away > Game.time) {
        // Invaders it cannot take, or a stronghold: home, shooting what comes in reach on the way.
        const near = creep.pos.findInRange(FIND_HOSTILE_CREEPS, 3, { filter: c => c.owner && (c.owner.username === KEEPER || c.owner.username === 'Invader') })[0];
        if (near) creep.rangedAttack(near);
        // Now and then, in full health, a look into the room from its edge: are they still there?
        // (What it sees there sets the next look, or ends the wait: assess.)
        if (!mine.core && creep.room.name !== name && Game.time >= (mine.peek || 0) && creep.hits === creep.hitsMax && sites(mine).length) {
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
    // Nobody about: to the lair that makes the next keeper.
    let next = null;
    let soon = Infinity;
    for (let i = 0; i < places.length; i++) {
        const s = places[i];
        const lair = creep.room.lookForAt(LOOK_STRUCTURES, s.lair[0], s.lair[1]).find(x => x.structureType === STRUCTURE_KEEPER_LAIR);
        const t = lair && lair.ticksToSpawn != null ? lair.ticksToSpawn : 0;
        if (t < soon) {
            soon = t;
            next = s;
        }
    }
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
    if (source.energy > 0) creep.harvest(source);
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
    plan, status, layout,
    roles: { keeperKiller, keeperMiner, keeperHauler },
};
