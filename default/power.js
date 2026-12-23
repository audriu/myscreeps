/**
 * Power: the end-game chain from the highways to a power creep.
 *
 *  - Observers (RCL8) look at the highway rooms around them, one room every few
 *    ticks; any creep of ours passing through a highway reports what it sees too.
 *    Power banks are kept in Memory.empire.banks.
 *  - A bank worth the trip is broken by pairs of an attacker and a healer (the bank
 *    returns half of every hit) from the nearest base that can pay for them;
 *    haulers are sent so that they arrive as it breaks and carry the power home.
 *  - The hub's power spawn burns the power (1 power and 50 energy a tick) while
 *    the storage holds energy to spare: that raises the Global Power Level.
 *  - Every GPL level goes into an operator (a power creep): it is created, given
 *    its powers in the order of config.power.operatorBuild, spawned at the power
 *    spawn, kept alive, and uses its powers on the hub.
 *
 * This module decides; the planner builds the observer and the power spawn,
 * industry.moves lists what has to be carried to the power spawn, and the three
 * bank roles are registered in roles.js.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');
const industry = require('industry');

const CFG = config.power;
const ARMED = [ATTACK, RANGED_ATTACK, HEAL];
const OPERATOR = 'operator1';
// For the console.
const POWER_NAME = {
    [PWR_GENERATE_OPS]: 'GENERATE_OPS', [PWR_OPERATE_SPAWN]: 'OPERATE_SPAWN', [PWR_OPERATE_TOWER]: 'OPERATE_TOWER',
    [PWR_OPERATE_STORAGE]: 'OPERATE_STORAGE', [PWR_OPERATE_LAB]: 'OPERATE_LAB', [PWR_OPERATE_EXTENSION]: 'OPERATE_EXTENSION',
    [PWR_REGEN_SOURCE]: 'REGEN_SOURCE', [PWR_OPERATE_POWER]: 'OPERATE_POWER', [PWR_OPERATE_CONTROLLER]: 'OPERATE_CONTROLLER',
    [PWR_OPERATE_TERMINAL]: 'OPERATE_TERMINAL', [PWR_OPERATE_FACTORY]: 'OPERATE_FACTORY', [PWR_OPERATE_OBSERVER]: 'OPERATE_OBSERVER',
};

function banks() {
    const e = Memory.empire || (Memory.empire = {});
    return e.banks || (e.banks = {});
}

/** What is known about the bank in this room, or null. */
function bank(name) {
    const e = Memory.empire;
    return (e && e.banks && e.banks[name]) || null;
}

/* ------------------------------------------------------------------ */
/* Structures                                                           */
/* ------------------------------------------------------------------ */

function storageEnergy(st) {
    return st.storage ? (st.storage.store[RESOURCE_ENERGY] || 0) : 0;
}

/** Should this room build an observer now: RCL8, and the storage can pay for it. */
function wantsObserver(st) {
    return CFG.enabled && st.rcl >= 8 && !!st.storage && storageEnergy(st) >= CFG.observerEnergy;
}

/**
 * Should this room build a power spawn now: the hub at RCL8 with energy to spare,
 * once there is power to burn (in stock, or a team is out for some).
 */
function wantsSpawn(st) {
    if (!CFG.enabled || st.rcl < 8 || !st.storage || !industry.isHub(st.name)) return false;
    if (storageEnergy(st) < CFG.spawnEnergy) return false;
    if (CFG.afterNuker && industry.nukerPending(st)) return false;
    if (powerStock() > 0) return true;
    const all = banks();
    for (const name in all) if (all[name].from) return true;
    return false;
}

/** Power in our stores that has not been burnt yet (counted by industry.plan every 20 ticks; -1 before the first count). */
function powerStock() {
    const totals = util.heap.stockTotals;
    return totals ? (totals[RESOURCE_POWER] || 0) : -1;
}

/* ------------------------------------------------------------------ */
/* Looking at the highways                                              */
/* ------------------------------------------------------------------ */

function worldXY(name) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return null;
    return { x: m[1] === 'W' ? -Number(m[2]) - 1 : Number(m[2]), y: m[3] === 'S' ? -Number(m[4]) - 1 : Number(m[4]) };
}

function worldName(x, y) {
    return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
}

/** Highway rooms within scanRange of a room (kept until the next code reload). */
function scanList(name) {
    const h = util.heap.scanLists || (util.heap.scanLists = {});
    if (h[name]) return h[name];
    const list = [];
    const at = worldXY(name);
    const range = util.clamp(CFG.scanRange, 1, OBSERVER_RANGE);
    if (at) {
        for (let dx = -range; dx <= range; dx++) {
            for (let dy = -range; dy <= range; dy++) {
                const n = worldName(at.x + dx, at.y + dy);
                if (util.isHighway(n) && !util.isAvoided(n)) list.push(n);
            }
        }
    }
    h[name] = list;
    return list;
}

/** Tiles next to a spot that are not natural walls: where attackers can stand. */
function freeTiles(roomName, x, y) {
    let n = 0;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 1 || tx > 48 || ty < 1 || ty > 48 || util.isWall(roomName, tx, ty)) continue;
            n++;
        }
    }
    return n;
}

/** Power lying where a bank stood: its ruin (10 ticks), then a pile on the floor. */
function loot(room, b) {
    const out = [];
    const ruins = room.find(FIND_RUINS, { filter: r => (r.store[RESOURCE_POWER] || 0) > 0 });
    for (let i = 0; i < ruins.length; i++) out.push(ruins[i]);
    const piles = room.find(FIND_DROPPED_RESOURCES, { filter: r => r.resourceType === RESOURCE_POWER && r.amount > 0 });
    for (let i = 0; i < piles.length; i++) out.push(piles[i]);
    // A hauler that died on the way out.
    const graves = room.find(FIND_TOMBSTONES, { filter: t => (t.store[RESOURCE_POWER] || 0) > 0 });
    for (let i = 0; i < graves.length; i++) out.push(graves[i]);
    if (b) out.sort((p, q) => p.pos.getRangeTo(b.x, b.y) - q.pos.getRangeTo(b.x, b.y));
    return out;
}

function lootAmount(list) {
    let n = 0;
    for (let i = 0; i < list.length; i++) n += list[i].store ? (list[i].store[RESOURCE_POWER] || 0) : list[i].amount;
    return n;
}

/** Record what a visible highway room holds: its power bank, or that the bank is gone. */
function see(room) {
    const all = banks();
    const name = room.name;
    const found = room.find(FIND_STRUCTURES, { filter: s => s.structureType === STRUCTURE_POWER_BANK });
    let b = all[name];
    if (!found.length) {
        if (!b) return;
        const left = lootAmount(loot(room, b));
        if (left > 0) {
            // Broken: what lies there is still to be carried home.
            b.hits = 0;
            b.left = left;
            b.t = Game.time;
            return;
        }
        if (b.from) util.log('Power bank ' + name + ': done' + (b.hits > 0 ? ' (it is gone with ' + b.hits + ' hits left)' : ''));
        delete all[name];
        return;
    }
    const s = found[0];
    if (!b || b.id !== s.id) {
        b = all[name] = { id: s.id, x: s.pos.x, y: s.pos.y, power: s.power, free: freeTiles(name, s.pos.x, s.pos.y) };
        util.log('Power bank in ' + name + ': ' + s.power + ' power, ' + s.ticksToDecay + ' ticks left, ' + b.free + ' tile(s) around it');
    }
    b.hits = s.hits;
    b.decay = Game.time + s.ticksToDecay;
    b.t = Game.time;
    // Somebody else's fighters at the bank: not ours to take.
    const me = util.myName();
    const others = room.find(FIND_HOSTILE_CREEPS, {
        filter: c => c.owner && c.owner.username !== me && c.owner.username !== 'Invader' && c.owner.username !== 'Screeps' && util.hasParts(c, ARMED),
    });
    if (others.length) b.rival = others[0].owner.username;
    else delete b.rival;
}

/** Every tick: observers look at the next highway room; visible highways are read. */
function watch(states) {
    if (Game.time % Math.max(1, CFG.scanEvery) === 0) {
        for (let i = 0; i < states.length; i++) {
            const st = states[i];
            if (!st.observer) continue;
            const list = scanList(st.name);
            if (!list.length) continue;
            const rh = util.roomHeap(st.name);
            rh.scanAt = ((rh.scanAt || 0) + 1) % list.length;
            st.observer.observeRoom(list[rh.scanAt]);
        }
    }
    const seen = util.heap.bankSeen || (util.heap.bankSeen = {});
    for (const name in Game.rooms) {
        if (!util.isHighway(name)) continue;
        // A room with a raid going on is read every few ticks, others when they come into view.
        const every = bank(name) && bank(name).from ? 5 : 20;
        if (seen[name] && Game.time - seen[name] < every) continue;
        seen[name] = Game.time;
        see(Game.rooms[name]);
    }
}

/* ------------------------------------------------------------------ */
/* Raids                                                                */
/* ------------------------------------------------------------------ */

/** HEAL parts of a team's healer and ATTACK parts of its attacker for a room's energy capacity. */
function teamParts(cap) {
    const heal = util.clamp(Math.floor(cap / (BODYPART_COST[HEAL] + BODYPART_COST[MOVE])), 1, 25);
    // What one healer mends (12 a part) has to cover what the bank returns (15 a part).
    const attack = util.clamp(Math.floor(heal * HEAL_POWER / (ATTACK_POWER * POWER_BANK_HIT_BACK)), 1, 25);
    return { heal, attack };
}

function haulerCarry(cap) {
    return util.clamp(Math.floor(cap / 100), 1, 25) * CARRY_CAPACITY;
}

/** Ticks a creep with a MOVE for every other part needs from a base to a bank `dist` rooms away. */
function travelTicks(dist) {
    return dist * 50 + 25;
}

/** The creeps out for one bank (looked up once a tick). */
function team(name) {
    return util.cache('bankTeam:' + name, () => {
        const out = { attackers: [], healers: [], haulers: [] };
        for (const cn in Game.creeps) {
            const c = Game.creeps[cn];
            const m = c.memory;
            if (m.bank !== name) continue;
            if (m.role === 'bankAttacker') out.attackers.push(c);
            else if (m.role === 'bankHealer') out.healers.push(c);
            else if (m.role === 'bankHauler') out.haulers.push(c);
        }
        return out;
    });
}

/** Ticks a creep of the team still needs to get to the bank: 0 when it stands there, the whole walk at worst. */
function arrival(c, name, b, walk) {
    if (c.spawning) return CREEP_SPAWN_TIME * c.body.length + walk;
    if (c.room.name !== name) return walk;
    return Math.max(0, c.pos.getRangeTo(b.x, b.y) - 1);
}

/**
 * How the bank goes down with the team that is alive now. An attacker hits from the tick
 * it and its healer are there until one of the two dies or the bank is gone (they are
 * matched longest-lived with longest-lived; an attacker without a healer does not hit).
 * Returns { t, left }: ticks until it breaks (Infinity when they do not get that far) and
 * the hits it has left then. A twentieth is added to its hits for the ticks that get lost.
 */
function forecast(name, b, t, walk) {
    const life = c => (c.spawning ? CREEP_LIFE_TIME + CREEP_SPAWN_TIME * c.body.length : (c.ticksToLive || 0));
    const end = b.decay - Game.time;
    const byLife = (p, q) => q.until - p.until;
    const heal = t.healers.map(c => ({ from: arrival(c, name, b, walk), until: life(c) })).sort(byLife);
    const hit = t.attackers.map(c => ({ dps: c.getActiveBodyparts(ATTACK) * ATTACK_POWER, from: arrival(c, name, b, walk), until: life(c) })).sort(byLife);
    const work = [];
    const marks = [];
    for (let i = 0; i < hit.length && i < heal.length; i++) {
        const from = Math.max(hit[i].from, heal[i].from);
        const until = Math.min(hit[i].until, heal[i].until, end);
        if (until <= from || hit[i].dps <= 0) continue;
        work.push({ dps: hit[i].dps, from, until });
        marks.push(from, until);
    }
    marks.sort((p, q) => p - q);
    let left = Math.ceil(b.hits * 1.05);
    let prev = 0;
    for (let i = 0; i < marks.length; i++) {
        const at = marks[i];
        if (at <= prev) continue;
        let dps = 0;
        for (let j = 0; j < work.length; j++) if (work[j].from <= prev && work[j].until > prev) dps += work[j].dps;
        if (dps > 0 && left <= dps * (at - prev)) return { t: prev + Math.ceil(left / dps), left: 0 };
        left -= dps * (at - prev);
        prev = at;
    }
    return { t: Infinity, left };
}

/** Hits of the bank that are left standing until the haulers are in the room (see bankAttacker). */
function holdHits(b, attack) {
    return (b.n || 1) * attack * ATTACK_POWER * 15;
}

/** Are the haulers at the bank: all that were asked for but one (one at least). */
function haulersThere(name, b) {
    const list = team(name).haulers;
    let n = 0;
    for (let i = 0; i < list.length; i++) if (!list[i].spawning && list[i].room.name === name && list[i].store.getFreeCapacity() > 0) n++;
    return n >= Math.max(1, (b.haulers || 1) - 1);
}

/**
 * When each base last sent a team (Memory.empire.bankSent[room] = tick). A base whose team is
 * out without a note of it (sent before this was kept) counts from now.
 */
function lastTeam(name) {
    const e = Memory.empire || (Memory.empire = {});
    const sent = e.bankSent || (e.bankSent = {});
    if (sent[name] == null) {
        const out = util.cache('bankHomes', () => {
            const homes = {};
            for (const cn in Game.creeps) {
                const m = Game.creeps[cn].memory;
                if (m.bank && (m.role === 'bankAttacker' || m.role === 'bankHealer' || m.role === 'bankHauler')) homes[m.home] = true;
            }
            return homes;
        });
        if (out[name]) sent[name] = Game.time;
    }
    return sent[name];
}

/**
 * Can this room send a team: developed, rich enough, at peace, not mustering for a war, and
 * bankEvery ticks after its last one. A team takes the energy the power spawn would burn
 * (bankMinEnergy is below processAbove): without the rest the hub sent one whenever a bank
 * stood within range and never burnt power again.
 */
function baseOk(st) {
    if (st.rcl < CFG.bankMinRcl || !st.storageActive || !st.activeSpawns.length || st.bootstrap || st.danger || st.downgrade) return false;
    if (Memory.war && Memory.war.muster) return false;
    const last = lastTeam(st.name);
    if (CFG.bankEvery > 0 && last != null && Game.time - last < CFG.bankEvery) return false;
    return storageEnergy(st) >= CFG.bankMinEnergy;
}

/**
 * How a raid on bank `b` from base `st` would go: pairs sent, ticks until the
 * bank breaks, or null when it cannot be done before the bank is gone.
 */
function assess(st, name, b) {
    const route = util.roomRoute(st.name, name, null, true);
    if (!route || route.length > CFG.bankRange) return null;
    const dist = route.length;
    const parts = teamParts(st.cap);
    const dps = parts.attack * ATTACK_POWER;
    const walk = travelTicks(dist);
    const spawns = st.activeSpawns.length;
    const left = b.decay - Game.time - CFG.bankMargin;
    const max = Math.min(b.free || 1, CFG.bankTeams);
    for (let n = 1; n <= max; n++) {
        // Two creeps a pair, 150 spawn ticks each at most, on all spawns at once.
        const spawning = Math.ceil(2 * n / spawns) * CREEP_SPAWN_TIME * MAX_CREEP_SIZE;
        const breaking = Math.ceil(b.hits / (n * dps));
        // Fewer pairs are cheaper, but only when one life of theirs is enough.
        const oneLife = breaking <= CREEP_LIFE_TIME - walk - 50;
        if (spawning + walk + breaking <= left && (oneLife || n === max)) {
            return { n, dist, walk, breaking, total: spawning + walk + breaking, cost: n * (parts.attack * 130 + parts.heal * 300) };
        }
    }
    return null;
}

/** Pick banks to break (richest first), up to bankRaids at a time, one per base. */
function start(states) {
    const all = banks();
    let running = 0;
    const busy = {};
    for (const name in all) {
        if (!all[name].from) continue;
        running++;
        busy[all[name].from] = true;
    }
    if (running >= CFG.bankRaids || !CFG.banks || Memory.empire.noBanks) return;
    // Enough power waiting for the power spawn already (and what the teams out there will bring).
    let stock = powerStock();
    if (stock < 0) return;
    for (const name in all) if (all[name].from) stock += all[name].power;
    if (stock >= CFG.bankStock) return;
    const names = Object.keys(all).filter(n => !all[n].from && !all[n].rival && all[n].hits > 0 &&
        all[n].power >= CFG.bankMinPower && !(all[n].skip > Game.time) && Game.time - all[n].t < 1000);
    names.sort((a, b) => all[b].power - all[a].power);
    for (let i = 0; i < names.length && running < CFG.bankRaids; i++) {
        const name = names[i];
        const b = all[name];
        let best = null;
        for (let j = 0; j < states.length; j++) {
            const st = states[j];
            if (busy[st.name] || !baseOk(st) || util.roomDistance(st.name, name) > CFG.bankRange) continue;
            const a = assess(st, name, b);
            if (a && (!best || a.total < best.a.total)) best = { st, a };
        }
        if (!best) {
            b.skip = Game.time + 500;
            continue;
        }
        b.from = best.st.name;
        b.n = best.a.n;
        b.dist = best.a.dist;
        b.at = Game.time;
        (Memory.empire.bankSent || (Memory.empire.bankSent = {}))[b.from] = Game.time;
        busy[b.from] = true;
        running++;
        util.log('Power bank ' + name + ' (' + b.power + ' power, ' + (b.decay - Game.time) + ' ticks left): ' + b.from + ' sends ' + b.n +
            ' pair(s), ' + b.dist + ' room(s) away, about ' + best.a.total + ' ticks, ' + best.a.cost + ' energy');
    }
}

/**
 * Empire pass: forget banks that are gone, start raids, and ask the bases for
 * the creeps each raid needs.
 */
function plan(wants, states) {
    if (!CFG.enabled) return;
    const all = banks();
    for (const name in all) {
        const b = all[name];
        // Gone unseen: its time ran out (a broken one is dropped by see() once the floor is clear).
        if (b.hits > 0 && Game.time > b.decay) {
            if (b.from) util.warn('Power bank ' + name + ' decayed with ' + b.hits + ' hits left; ' + b.from + ' calls its team back');
            delete all[name];
        } else if (b.hits <= 0 && Game.time - b.t > 300) {
            // Power left on the floor and nobody there to look for 300 ticks.
            delete all[name];
        }
    }
    // (A team that is out with no note of when it was sent counts from now: lastTeam.)
    for (let i = 0; i < states.length; i++) if (states[i].rcl >= CFG.bankMinRcl) lastTeam(states[i].name);
    start(states);
    const byName = {};
    for (let i = 0; i < states.length; i++) byName[states[i].name] = states[i];
    for (const name in all) {
        const b = all[name];
        if (!b.from) continue;
        const st = byName[b.from];
        if (!st || !st.activeSpawns.length) {
            util.warn('Power bank ' + name + ': ' + b.from + ' cannot go on with it');
            delete b.from;
            b.skip = Game.time + 2000;
            continue;
        }
        if (b.rival && b.hits > 0 && !team(name).attackers.length) {
            util.warn('Power bank ' + name + ': ' + b.rival + ' is at it; ' + b.from + ' leaves it');
            delete b.from;
            b.skip = Game.time + 2000;
            continue;
        }
        const walk = travelTicks(b.dist || 1);
        const parts = teamParts(st.cap);
        const t = team(name);
        const spawnTicks = CREEP_SPAWN_TIME * MAX_CREEP_SIZE;
        const est = b.hits > 0 ? forecast(name, b, t, walk) : { t: 0, left: 0 };
        const want = (role, count, priority, lead, extra) => wants.push(Object.assign({
            role, spawnIn: b.from, home: b.from, count, priority, lead, memory: { bank: name }, match: { bank: name },
        }, extra || {}));
        // Pairs: only while those alive do not break it. A creep too old to see a replacement
        // arrive (lead) is not counted, so the new pair is on its way before the old one dies.
        if (b.hits > 0 && est.t === Infinity) {
            const lead = walk + spawnTicks;
            const useful = Math.min(CREEP_LIFE_TIME - walk, b.decay - Game.time - spawnTicks - walk);
            const perPair = parts.attack * ATTACK_POWER * useful;
            let staying = 0;
            for (let i = 0; i < t.attackers.length; i++) if (t.attackers[i].spawning || t.attackers[i].ticksToLive > lead) staying++;
            const pairs = perPair > 0 ? Math.min(b.n, staying + Math.ceil(est.left / perPair)) : 0;
            if (pairs > 0) {
                // In turn, the healer first: it is the one that needs the extensions full, and an
                // attacker without it only waits at the bank.
                want('bankHealer', pairs, t.healers.length <= t.attackers.length ? 516 : 514, lead, { bodyKey: 'bankHealer' });
                want('bankAttacker', pairs, 515, lead, { bodyKey: 'bankAttacker' });
            }
        }
        // Haulers: on their way when the bank has as long to live as they need to get there
        // (the attackers leave its last hits until they are).
        const carry = haulerCarry(st.cap);
        const count = Math.ceil((b.hits > 0 ? b.power : (b.left || 0)) / carry);
        const haulLead = walk + Math.ceil(count / st.activeSpawns.length) * spawnTicks + CFG.haulerSlack;
        if (count > 0 && (b.haul || est.t <= haulLead || b.hits <= holdHits(b, parts.attack) * 2)) {
            if (!b.haul) util.log('Power bank ' + name + ': ' + b.hits + ' hits left, ' + count + ' hauler(s) set off from ' + b.from);
            b.haul = 1;
            b.haulers = count;
            want('bankHauler', count, 517, 0, { bodyKey: 'courier' });
        }
    }
}

/* ------------------------------------------------------------------ */
/* Bank roles (registered in roles.js; h = { recycle, homeState })      */
/* ------------------------------------------------------------------ */

function bankPos(name, b) {
    return new RoomPosition(b.x, b.y, name);
}

/** Step back from where the bank stood, so that haulers reach the power. */
function standClear(creep, pos) {
    util.markIdle(creep);
    if (creep.pos.getRangeTo(pos) < 4) {
        const dir = util.stepAwayFrom(creep, pos);
        if (dir) creep.move(dir);
    }
}

function bankAttacker(creep, m, h) {
    const b = bank(m.bank);
    if (!b || !b.from) {
        h.recycle(creep);
        return;
    }
    const pos = bankPos(m.bank, b);
    if (creep.room.name !== m.bank) {
        util.travel(creep, pos, { range: 1, reusePath: 30, safe: true });
        return;
    }
    const target = Game.getObjectById(b.id);
    if (!target) {
        standClear(creep, pos);
        return;
    }
    if (!creep.pos.isNearTo(target)) {
        util.travel(creep, target, { range: 1 });
        return;
    }
    util.park(creep);
    util.settle(creep);
    // Half of every hit comes back: only beside a healer, and only while that one keeps up.
    const attack = creep.getActiveBodyparts(ATTACK);
    const back = attack * ATTACK_POWER * POWER_BANK_HIT_BACK;
    if (creep.hits - back < creep.hitsMax * 0.6) return;
    // The last hits wait for the haulers (power on the floor is lost by the tick), unless
    // this creep or the bank has little time left.
    if (target.hits <= holdHits(b, attack) && creep.ticksToLive > 150 && target.ticksToDecay > 200 && !haulersThere(m.bank, b)) return;
    const near = creep.pos.findInRange(FIND_MY_CREEPS, 1);
    for (let i = 0; i < near.length; i++) {
        if (near[i].memory.role !== 'bankHealer' || near[i].spawning || !near[i].getActiveBodyparts(HEAL)) continue;
        creep.attack(target);
        return;
    }
}

/**
 * The attacker a healer stands by: its own while that lives, else the one with the fewest
 * healers. Two healers that came to share one attacker (the others were not born yet)
 * part again as soon as another attacker has nobody.
 */
function pickMate(creep, m) {
    const t = team(m.bank);
    const count = {};
    for (let i = 0; i < t.healers.length; i++) {
        const k = t.healers[i].memory.mate;
        if (k) count[k] = (count[k] || 0) + 1;
    }
    let mate = m.mate ? Game.creeps[m.mate] : null;
    if (mate && mate.memory.bank !== m.bank) mate = null;
    if (mate && count[mate.name] > 1) {
        let alone = null;
        for (let i = 0; i < t.attackers.length && !alone; i++) if (!t.attackers[i].spawning && !count[t.attackers[i].name]) alone = t.attackers[i];
        // One of the sharers goes: the one whose name sorts last.
        let last = true;
        for (let i = 0; i < t.healers.length; i++) {
            const h = t.healers[i];
            if (h !== creep && h.memory.mate === mate.name && h.name > creep.name) last = false;
        }
        if (alone && last) {
            m.mate = alone.name;
            return alone;
        }
    }
    if (mate) return mate;
    let best = null;
    let bestN = Infinity;
    for (let i = 0; i < t.attackers.length; i++) {
        const a = t.attackers[i];
        if (a.spawning) continue;
        const n = count[a.name] || 0;
        if (n < bestN) {
            bestN = n;
            best = a;
        }
    }
    m.mate = best ? best.name : undefined;
    return best;
}

/** A tile beside the attacker that is not beside the bank (those are for attackers), the nearest one. */
function healSpot(creep, mate, pos) {
    let best = null;
    let bestD = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = mate.pos.x + dx;
            const y = mate.pos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48 || util.isWall(mate.pos.roomName, x, y)) continue;
            if (Math.max(Math.abs(x - pos.x), Math.abs(y - pos.y)) <= 1) continue;
            const there = mate.room.lookForAt(LOOK_CREEPS, x, y);
            if (there.length && there[0] !== creep) continue;
            const d = creep.pos.getRangeTo(x, y);
            if (d < bestD) {
                bestD = d;
                best = new RoomPosition(x, y, mate.pos.roomName);
            }
        }
    }
    return best;
}

function bankHealer(creep, m, h) {
    const b = bank(m.bank);
    if (!b || !b.from) {
        if (creep.hits < creep.hitsMax) creep.heal(creep);
        h.recycle(creep);
        return;
    }
    const pos = bankPos(m.bank, b);
    const mate = pickMate(creep, m);
    // Mend whoever needs it most within reach; the attacker at the bank every tick, hurt or not
    // (its hit and the bank's answer land in the same tick as the heal).
    let patient = null;
    let worst = 1;
    const near = creep.pos.findInRange(FIND_MY_CREEPS, 3);
    for (let i = 0; i < near.length; i++) {
        const c = near[i];
        const f = c.hits / c.hitsMax;
        if (f < worst) {
            worst = f;
            patient = c;
        }
    }
    const working = mate && b.hits > 0 && mate.room.name === m.bank && mate.pos.getRangeTo(pos) <= 1 && creep.pos.isNearTo(mate);
    if (working && (!patient || !creep.pos.isNearTo(patient) || patient.hits / patient.hitsMax > 0.5)) patient = mate;
    if (patient) {
        if (creep.pos.isNearTo(patient)) creep.heal(patient);
        else creep.rangedHeal(patient);
    }
    if (creep.room.name !== m.bank) {
        // Walk with the attacker when it is close, else straight to the bank.
        if (mate && mate.room.name === creep.room.name && !creep.pos.inRangeTo(mate, 2) && mate.room.name !== m.bank) util.travel(creep, mate, { range: 1 });
        else util.travel(creep, pos, { range: 3, reusePath: 30, safe: true });
        return;
    }
    if (b.hits <= 0 || !Game.getObjectById(b.id)) {
        standClear(creep, pos);
        return;
    }
    if (mate && mate.room.name === m.bank) {
        if (mate.pos.getRangeTo(pos) <= 1) {
            // In place once beside the attacker and off the bank's own tiles.
            if (creep.pos.isNearTo(mate) && creep.pos.getRangeTo(pos) > 1) {
                util.park(creep);
                util.settle(creep);
                return;
            }
            const spot = healSpot(creep, mate, pos);
            if (spot) util.travel(creep, spot, { range: 0 });
            else if (!creep.pos.isNearTo(mate)) util.travel(creep, mate, { range: 1 });
            else util.settle(creep);
        } else if (!creep.pos.inRangeTo(mate, 1)) {
            util.travel(creep, mate, { range: 1 });
        }
        return;
    }
    util.markIdle(creep);
    if (!creep.pos.inRangeTo(pos, 4)) util.travel(creep, pos, { range: 3 });
}

function bankHauler(creep, m, h) {
    const st = h.homeState(creep);
    if (!st) {
        h.recycle(creep);
        return;
    }
    const b = bank(m.bank);
    const load = creep.store.getUsedCapacity();
    if (load === 0) m.full = undefined;
    if (m.full || (!b && load > 0)) {
        // Home with it: the terminal when the hub is elsewhere (it is shipped on), else the storage.
        if (creep.room.name !== st.name) {
            util.travel(creep, st.storage || st.terminal || st.anchor, { reusePath: 30, safe: true });
            return;
        }
        let type = null;
        for (const r in creep.store) if (creep.store[r] > 0) type = r;
        // No store with any room left: beside the storage, where the chemist finds it.
        const dest = industry.destination(st, type, null);
        if (!dest) {
            const by = st.storage || st.terminal || st.anchor;
            if (creep.pos.inRangeTo(by, 2)) creep.drop(type);
            else util.travel(creep, by, { range: 2 });
            return;
        }
        if (!creep.pos.isNearTo(dest)) util.travel(creep, dest);
        else creep.transfer(dest, type);
        return;
    }
    if (!b || !b.from) {
        h.recycle(creep);
        return;
    }
    const pos = bankPos(m.bank, b);
    if (creep.room.name !== m.bank) {
        util.travel(creep, pos, { range: 4, reusePath: 30, safe: true });
        return;
    }
    const list = loot(creep.room, b);
    if (!list.length) {
        if (load > 0 && (b.hits <= 0 || !Game.getObjectById(b.id))) {
            m.full = 1;
            return;
        }
        // Not broken yet: wait a few tiles off, out of the fighters' way.
        util.markIdle(creep);
        const d = creep.pos.getRangeTo(pos);
        if (d > 5) util.travel(creep, pos, { range: 4 });
        else if (d < 3) {
            const dir = util.stepAwayFrom(creep, pos);
            if (dir) creep.move(dir);
        }
        return;
    }
    const pile = list[0];
    if (!creep.pos.isNearTo(pile)) {
        util.travel(creep, pile, { range: 1 });
        return;
    }
    const res = pile.store ? creep.withdraw(pile, RESOURCE_POWER) : creep.pickup(pile);
    const amount = pile.store ? (pile.store[RESOURCE_POWER] || 0) : pile.amount;
    if (res === ERR_FULL || (res === OK && amount >= creep.store.getFreeCapacity())) m.full = 1;
    else if (res === OK && list.length === 1) m.full = 1;
}

/* ------------------------------------------------------------------ */
/* Power spawn                                                          */
/* ------------------------------------------------------------------ */

/** What is already loaded is burnt; industry.moves loads it only while the storage has energy to spare. */
function process(st) {
    const ps = st.powerSpawn;
    if (!ps || (ps.store[RESOURCE_POWER] || 0) < 1 || (ps.store[RESOURCE_ENERGY] || 0) < POWER_SPAWN_ENERGY_RATIO) return;
    ps.processPower();
}

/* ------------------------------------------------------------------ */
/* The operator                                                         */
/* ------------------------------------------------------------------ */

function gplFree() {
    if (!Game.gpl) return 0;
    let used = 0;
    for (const name in Game.powerCreeps) used += Game.powerCreeps[name].level + 1;
    return Game.gpl.level - used;
}

/** The next power to take: the first in operatorBuild the creep has not got yet and may take at its level. */
function nextPower(pc) {
    const seen = {};
    const order = CFG.operatorBuild || [];
    for (let i = 0; i < order.length; i++) {
        const p = order[i];
        const info = POWER_INFO[p];
        if (!info) continue;
        seen[p] = (seen[p] || 0) + 1;
        const have = pc.powers[p] ? pc.powers[p].level : 0;
        if (have >= seen[p]) continue;
        // Its next level (have + 1) has to be open at the creep's level.
        if (have < 5 && pc.level >= info.level[have]) return p;
    }
    return null;
}

/** Spend free GPL levels: create the operator, then one power at a time. */
function develop() {
    if (!CFG.operator || !Game.gpl || typeof PowerCreep === 'undefined' || Game.time % 50 !== 0) return;
    if (gplFree() <= 0) return;
    const pc = Game.powerCreeps[OPERATOR];
    if (!pc) {
        // An operator of another name (made by hand) is left alone, and gets no levels from here.
        const res = PowerCreep.create(OPERATOR, POWER_CLASS.OPERATOR);
        util.log('Power: GPL ' + Game.gpl.level + ', creating the operator ' + OPERATOR + ' (' + res + ')');
        return;
    }
    if (pc.level >= POWER_CREEP_MAX_LEVEL) return;
    const p = nextPower(pc);
    if (p == null) return;
    const had = pc.powers[p] ? pc.powers[p].level : 0;
    const res = pc.upgrade(p);
    util.log('Power: GPL ' + Game.gpl.level + ', ' + OPERATOR + ' takes ' + (POWER_NAME[p] || p) + ' ' + (had + 1) + ' (' + res + ')');
}

function hasPower(pc) {
    for (const p in pc.powers) if (pc.powers[p].level > 0) return true;
    return false;
}

function effect(target, power) {
    const list = target.effects;
    if (!list) return 0;
    for (let i = 0; i < list.length; i++) if (list[i].effect === power || list[i].power === power) return list[i].ticksRemaining || 0;
    return 0;
}

function ready(pc, power) {
    const p = pc.powers[power];
    return !!p && p.level > 0 && !p.cooldown;
}

function opsCost(pc, power) {
    const ops = POWER_INFO[power].ops;
    if (!ops) return 0;
    return Array.isArray(ops) ? ops[pc.powers[power].level - 1] : ops;
}

/** The power the operator uses next and on what: [power, target], or null. */
function pickJob(pc, st) {
    const has = p => ready(pc, p);
    const stale = (target, p) => effect(target, p) <= 20;
    const energy = storageEnergy(st);
    if (has(PWR_OPERATE_TOWER) && st.danger) {
        for (let i = 0; i < st.towers.length; i++) if (stale(st.towers[i], PWR_OPERATE_TOWER)) return [PWR_OPERATE_TOWER, st.towers[i]];
    }
    // Extensions straight from the storage: when the spawns have run them down.
    if (has(PWR_OPERATE_EXTENSION) && st.storage && energy >= 5000 && st.cap > 0 && st.energy < st.cap * 0.6) {
        return [PWR_OPERATE_EXTENSION, st.storage];
    }
    // Faster spawning while a war is being mustered.
    if (has(PWR_OPERATE_SPAWN) && Memory.war && Memory.war.muster) {
        for (let i = 0; i < st.activeSpawns.length; i++) {
            const s = st.activeSpawns[i];
            if (s.spawning && stale(s, PWR_OPERATE_SPAWN)) return [PWR_OPERATE_SPAWN, s];
        }
    }
    if (has(PWR_REGEN_SOURCE)) {
        for (let i = 0; i < st.sources.length; i++) if (stale(st.sources[i].source, PWR_REGEN_SOURCE)) return [PWR_REGEN_SOURCE, st.sources[i].source];
    }
    // Labs that are reacting right now.
    if (has(PWR_OPERATE_LAB) && st.mem.labs && st.mem.labs.mode === 'react' && st.mem.labs.job) {
        const want = util.roomHeap(st.name).labWant || {};
        for (let i = 0; i < st.labs.length; i++) {
            const lab = st.labs[i];
            const w = want[lab.id];
            if (w && w.run && stale(lab, PWR_OPERATE_LAB)) return [PWR_OPERATE_LAB, lab];
        }
    }
    if (has(PWR_OPERATE_POWER) && st.powerSpawn && industry.powerProcessing(st) && (st.storage.store[RESOURCE_POWER] || 0) >= 1000 &&
        stale(st.powerSpawn, PWR_OPERATE_POWER)) return [PWR_OPERATE_POWER, st.powerSpawn];
    if (has(PWR_OPERATE_STORAGE) && st.storage && st.storage.store.getFreeCapacity() < 100000 && stale(st.storage, PWR_OPERATE_STORAGE)) {
        return [PWR_OPERATE_STORAGE, st.storage];
    }
    if (has(PWR_OPERATE_CONTROLLER) && st.rcl === 8 && energy >= 300000 && stale(st.ctrl, PWR_OPERATE_CONTROLLER)) return [PWR_OPERATE_CONTROLLER, st.ctrl];
    return null;
}

function operate(pc) {
    const m = pc.memory;
    const hub = industry.hubState();
    // Its room: the one with the power spawn (the hub).
    if (!pc.ticksToLive) {
        // Without a power yet (level 0) it has nothing to do in the world.
        if (!hub || !hub.powerSpawn || Game.time % 10 !== 0 || !hasPower(pc)) return;
        if (pc.spawnCooldownTime && pc.spawnCooldownTime > Date.now()) return;
        const res = pc.spawn(hub.powerSpawn);
        if (res === OK) {
            m.home = hub.name;
            util.log('Power: ' + pc.name + ' spawned in ' + hub.name);
        }
        return;
    }
    const room = Game.rooms[m.home] || (hub && hub.room);
    const st = room && room.controller && room.controller.my ? roomState.get(room) : null;
    if (!st) return;
    if (pc.room.name !== st.name) {
        util.travel(pc, st.storage || st.anchor, { range: 3 });
        return;
    }
    // Its life is renewed for nothing at the power spawn.
    if (pc.ticksToLive < CFG.operatorRenew && st.powerSpawn) {
        if (pc.pos.isNearTo(st.powerSpawn)) pc.renew(st.powerSpawn);
        else util.travel(pc, st.powerSpawn, { range: 1 });
        return;
    }
    if (!st.ctrl.isPowerEnabled) {
        if (pc.pos.isNearTo(st.ctrl)) pc.enableRoom(st.ctrl);
        else util.travel(pc, st.ctrl, { range: 1 });
        return;
    }
    const ops = pc.store[RESOURCE_OPS] || 0;
    const cap = pc.store.getCapacity();
    const job = pickJob(pc, st);
    if (job) {
        const power = job[0];
        const target = job[1];
        const cost = opsCost(pc, power);
        if (ops < cost) {
            // Short of ops: from the storage when it has them, else wait for the next ones made.
            const stock = st.storage ? (st.storage.store[RESOURCE_OPS] || 0) : 0;
            if (stock > 0 && pc.store.getFreeCapacity() > 0) {
                if (pc.pos.isNearTo(st.storage)) pc.withdraw(st.storage, RESOURCE_OPS, Math.min(stock, pc.store.getFreeCapacity(), Math.max(cost - ops, cap / 2)));
                else util.travel(pc, st.storage, { range: 1 });
                return;
            }
        } else if (!pc.pos.inRangeTo(target, POWER_INFO[power].range || 3)) {
            util.travel(pc, target, { range: POWER_INFO[power].range || 3 });
            if (ready(pc, PWR_GENERATE_OPS)) pc.usePower(PWR_GENERATE_OPS);
            return;
        } else {
            const res = pc.usePower(power, target);
            if (res === OK) return;
            // Not now (a stronger effect on it, no room in the store ...): look again later.
            m.skip = Game.time;
        }
    }
    if (ready(pc, PWR_GENERATE_OPS)) pc.usePower(PWR_GENERATE_OPS);
    // More ops than it needs at hand go to the storage (the terminal network and the market take them from there).
    if (st.storage && ops > cap * 0.8) {
        if (pc.pos.isNearTo(st.storage)) pc.transfer(st.storage, RESOURCE_OPS, Math.floor(ops - cap * 0.4));
        else util.travel(pc, st.storage, { range: 1 });
        return;
    }
    // Wait beside the storage: everything it works on is near.
    util.markIdle(pc);
    const spot = st.storage ? st.storage.pos : st.idle;
    if (!pc.pos.inRangeTo(spot, 2)) util.travel(pc, spot, { range: 2 });
}

/* ------------------------------------------------------------------ */
/* Per tick                                                             */
/* ------------------------------------------------------------------ */

function run() {
    if (!CFG.enabled) return;
    const states = util.ownedRooms().map(r => roomState.get(r));
    watch(states);
    for (let i = 0; i < states.length; i++) if (states[i].powerSpawn) process(states[i]);
    develop();
    if (!Game.powerCreeps) return;
    for (const name in Game.powerCreeps) {
        const pc = Game.powerCreeps[name];
        if (pc.className !== POWER_CLASS.OPERATOR || pc.deleteTime) continue;
        // Spawned on another shard: not ours to run from here.
        if (pc.shard && Game.shard && pc.shard !== Game.shard.name) continue;
        try {
            operate(pc);
        } catch (e) {
            util.error('operator ' + name + ': ' + (e && e.stack ? e.stack : e));
        }
    }
}

/** One line for the console summary: GPL and what is going on with banks. */
function status() {
    if (!CFG.enabled) return '';
    const all = (Memory.empire && Memory.empire.banks) || {};
    const raids = [];
    for (const name in all) if (all[name].from) raids.push(name + ':' + Math.ceil(all[name].hits / 1000) + 'k');
    const gpl = Game.gpl && (Game.gpl.level || Game.gpl.progress) ? ' gpl=' + Game.gpl.level + '+' + Math.floor(100 * Game.gpl.progress / (Game.gpl.progressTotal || 1)) + '%' : '';
    return gpl + (raids.length ? ' banks=' + raids.join(',') : '');
}

module.exports = {
    run, plan, see, bank, wantsObserver, wantsSpawn, status, teamParts,
    roles: { bankAttacker, bankHealer, bankHauler },
};
