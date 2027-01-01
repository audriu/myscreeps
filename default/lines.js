/**
 * Supply lines: roads from a home's storage to the sources of its remote rooms and keeper mines
 * (config.lines). On a road a hauler needs one MOVE for two CARRY and swamp costs it nothing, so
 * the same energy in bodies carries half as much again, faster. The haulers carry two WORK and
 * build the road with what they fetch, from the source homewards, and mend it as they walk on it.
 */
const config = require('config');
const util = require('util');

const CFG = config.lines;
const store = {};

/** Tiles of every line that is planned, by room: the lines share what they can. */
const planned = {};

/** Ways worked out on this tick (config.lines.perTick). */
const traced = { t: 0, n: 0 };

/**
 * The roads that are there: 'ROOM:source' -> { h: home, d: tiles } (Memory.empire.roads). The ways themselves are worked
 * out again after every restart of the script, a few a tick; until then the haulers would be built for open ground.
 */
function record() {
    return Memory.empire.roads || (Memory.empire.roads = {});
}

/** A line as it starts out: with its road there when that is on record for this home. */
function begin(name, home, i) {
    const r = record()[key(name, i)];
    return Object.assign({ name, home, i }, r && r.h === home ? { done: true, told: true, d: r.d } : {});
}

/** A remote or mine that was given up: whoever takes it next makes ways of its own. */
function forget(name) {
    for (const k in store) if (store[k].name === name) delete store[k];
    const all = record();
    for (const k in all) if (k.indexOf(name + ':') === 0) delete all[k];
}

function matrixOf(roomName) {
    const base = util.routeMatrix(roomName);
    const m = base ? base.clone() : new PathFinder.CostMatrix();
    const p = planned[roomName];
    if (p) for (const k in p) if (m.get(Math.floor(k / 50), k % 50) < 2) m.set(Math.floor(k / 50), k % 50, 1);
    return m;
}

function key(name, i) {
    return name + ':' + i;
}

/** The way of a line, worked out once every room of it can be seen: [[room, x, y], ...] from the storage on. */
function trace(line, from, to, rooms) {
    const res = PathFinder.search(from, { pos: to, range: 1 }, {
        plainCost: 3,
        swampCost: 4,
        maxRooms: rooms.length + 1,
        maxOps: 6000 * rooms.length,
        roomCallback: rn => (rooms.indexOf(rn) !== -1 ? matrixOf(rn) : false),
    });
    if (res.incomplete || !res.path.length) return false;
    line.tiles = res.path.map(p => [p.roomName, p.x, p.y]);
    line.d = res.path.length;
    for (let i = 0; i < line.tiles.length; i++) {
        const t = line.tiles[i];
        (planned[t[0]] || (planned[t[0]] = {}))[t[1] * 50 + t[2]] = true;
    }
    return true;
}

/** Which of the line's tiles have no road yet, and construction sites for the first of them seen from the source. */
function survey(line, place) {
    let missing = 0;
    let open = 0;
    let blind = 0;
    for (let i = line.tiles.length - 1; i >= 0; i--) {
        const t = line.tiles[i];
        if (t[1] < 1 || t[1] > 48 || t[2] < 1 || t[2] > 48) continue;
        const room = Game.rooms[t[0]];
        if (!room) {
            blind++;
            continue;
        }
        const here = room.lookForAt(LOOK_STRUCTURES, t[1], t[2]);
        if (here.some(s => s.structureType === STRUCTURE_ROAD)) continue;
        // A container or a gap in the plan (something was built there since).
        if (here.some(s => s.structureType !== STRUCTURE_RAMPART)) continue;
        missing++;
        if (room.lookForAt(LOOK_CONSTRUCTION_SITES, t[1], t[2]).length) open++;
        else if (place && open < CFG.sites && Object.keys(Game.constructionSites).length < CFG.maxSites) {
            if (room.createConstructionSite(t[1], t[2], STRUCTURE_ROAD) === OK) open++;
        }
    }
    line.missing = missing;
    line.blind = blind;
    if (blind) return;
    line.done = missing <= line.tiles.length * 0.04;
    const k = key(line.name, line.i);
    if (line.done) record()[k] = { h: line.home, d: line.d };
    else delete record()[k];
}

/**
 * Looks after the lines of one remote or mine: `targets` its miners' places. Called every empire
 * pass, does something every config.lines.every ticks.
 */
function tend(name, st, targets, rooms, grown) {
    if (!CFG.enabled || !st.storage) return;
    // No new road while its home is short of energy, or a mine still gets its creeps: the first loads are worth more at home.
    const pay = grown !== false && (st.storage.store[RESOURCE_ENERGY] || 0) >= CFG.minEnergy;
    for (let i = 0; i < targets.length; i++) {
        const k = key(name, i);
        const line = store[k] && store[k].home === st.name ? store[k] : (store[k] = begin(name, st.name, i));
        if (line.t && Game.time - line.t < (line.done ? CFG.every * 5 : CFG.every)) continue;
        line.t = Game.time;
        if (!line.tiles) {
            if (!targets[i] || rooms.some(r => !Game.rooms[r])) continue;
            if (traced.t !== Game.time) Object.assign(traced, { t: Game.time, n: 0 });
            if (traced.n >= CFG.perTick) {
                line.t = 0;
                continue;
            }
            traced.n++;
            if (!trace(line, st.storage.pos, targets[i], rooms)) continue;
        }
        survey(line, pay);
        if (line.done && !line.told) {
            line.told = true;
            util.log('Road ' + st.name + ' > ' + name + ' source ' + i + ': ' + line.tiles.length + ' tiles, done');
        }
    }
}

function all(name) {
    const out = [];
    for (let i = 0; store[key(name, i)]; i++) out.push(store[key(name, i)]);
    return out;
}

/** Is the road to every source of this remote or mine there (so that haulers with half the MOVE walk it)? */
function ready(name) {
    if (!CFG.enabled) return false;
    const l = all(name);
    return l.length > 0 && l.every(x => x.done);
}

/** Tiles from the storage to source i by road (null while not planned). */
function length(name, i) {
    const l = store[key(name, i)];
    return l && l.d ? l.d : null;
}

/**
 * A loaded hauler on its way home: mends the road it stands on, and builds the sites of its lines
 * in this room until its load is gone. True while it stays to build.
 */
function work(creep, name, safe) {
    if (!CFG.enabled) return false;
    const w = creep.getActiveBodyparts(WORK);
    const e = creep.store[RESOURCE_ENERGY] || 0;
    if (!w || !e) return false;
    const rn = creep.pos.roomName;
    const here = creep.pos.lookFor(LOOK_STRUCTURES).find(s => s.structureType === STRUCTURE_ROAD);
    if (here && here.hits <= here.hitsMax * CFG.mendBelow) creep.repair(here);
    const home = Game.rooms[creep.memory.home];
    if (home && home.storage && (home.storage.store[RESOURCE_ENERGY] || 0) < CFG.buildAbove) return false;
    const lines = all(name);
    let best = null;
    let bestD = Infinity;
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (!l.tiles || l.done || !l.missing) continue;
        const room = creep.room;
        for (let j = l.tiles.length - 1; j >= 0; j--) {
            const t = l.tiles[j];
            if (t[0] !== rn) continue;
            const d = Math.max(Math.abs(t[1] - creep.pos.x), Math.abs(t[2] - creep.pos.y));
            if (d >= bestD || d > CFG.seek) continue;
            const site = room.lookForAt(LOOK_CONSTRUCTION_SITES, t[1], t[2])[0];
            if (!site || (safe && !safe(site.pos))) continue;
            best = site;
            bestD = d;
        }
    }
    if (!best) return false;
    if (bestD <= 3) {
        creep.build(best);
        // Off the tile of a container: the miner's and the next hauler's place.
        util.markIdle(creep);
    } else util.travel(creep, best, { range: 3 });
    return true;
}

module.exports = { tend, ready, length, work, all, forget, store };
