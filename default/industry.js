/**
 * Minerals, labs, the factory and the terminal network.
 *
 * One room is the hub (Memory.empire.hub, picked automatically): everything
 * that is not energy flows there through the terminals, its labs run the
 * reactions and hold the boosts, its factory turns batteries into energy.
 *
 * This module decides; creeps carry. moves() lists what has to be carried
 * inside a room (from, to, resource, amount): idle haulers do the simple
 * ones, a `chemist` is spawned where labs, a factory or a big pile need one.
 */
const config = require('config');
const util = require('util');
const roomState = require('roomState');
const logistics = require('logistics');

const CFG = config.industry;
const NUKE = config.nuker;

// Product -> its two reagents.
const RECIPE = {};
for (const a in REACTIONS) for (const b in REACTIONS[a]) RECIPE[REACTIONS[a][b]] = [a, b];

// A store with less room than this counts as full: a load would not fit.
const ROOM_FOR_LOAD = 1000;

// What a boost has to do for each body part to count.
const EFFECT = { [ATTACK]: 'attack', [RANGED_ATTACK]: 'rangedAttack', [HEAL]: 'heal', [TOUGH]: 'damage', [MOVE]: 'fatigue', [WORK]: 'upgradeController' };

function nonEnergy(store) {
    let n = 0;
    for (const r in store) if (r !== RESOURCE_ENERGY && store[r] > 0) n += store[r];
    return n;
}

function amount(s, r) {
    return s && s.store ? (s.store[r] || 0) : 0;
}

/** What our storage and terminal in this room hold of a resource. */
function stock(st, r) {
    return amount(st.storage, r) + amount(st.terminal, r);
}

/** Everything in the room that could feed its labs: storage, terminal, labs and stores other players left. */
function avail(st, r) {
    let n = stock(st, r);
    for (let i = 0; i < st.labs.length; i++) n += st.labs[i].store[r] || 0;
    for (let i = 0; i < st.lootOther.length; i++) n += st.lootOther[i].store[r] || 0;
    return n;
}

/** A store in the room to take a resource from: storage, terminal, then leftovers. */
function source(st, r) {
    if (amount(st.storage, r) > 0) return st.storage;
    if (amount(st.terminal, r) > 0) return st.terminal;
    for (let i = 0; i < st.lootOther.length; i++) if ((st.lootOther[i].store[r] || 0) > 0) return st.lootOther[i];
    return null;
}

function hubName() {
    const e = Memory.empire;
    return e && e.hub && util.isOwned(e.hub) ? e.hub : null;
}

function isHub(name) {
    return hubName() === name;
}

/** Room state of the hub, or null. */
function hubState() {
    const name = hubName();
    return name ? roomState.get(Game.rooms[name]) : null;
}

/** What this room's nuker still lacks of a resource (energy or G); 0 without a nuker. */
function nukerNeed(st, r) {
    const n = NUKE.enabled ? st.nuker : null;
    if (!n || (r !== RESOURCE_ENERGY && r !== RESOURCE_GHODIUM)) return 0;
    return Math.max(0, n.store.getFreeCapacity(r) || 0);
}

/**
 * Ghodium the other rooms' nukers still lack beyond what those rooms hold
 * themselves (room name -> amount): the hub sends it. Counted in plan().
 */
function nukerOrders() {
    return util.heap.nukerG || {};
}

function nukerOrdersTotal() {
    const o = nukerOrders();
    let n = 0;
    for (const k in o) n += o[k];
    return n;
}

/**
 * Of a resource in this room, what is kept for nukers (the labs leave it alone,
 * the terminal does not ship it): the room's own nuker's lack of G, in the hub
 * also what it still has to send to the other nukers.
 */
function reserved(st, r) {
    if (r !== RESOURCE_GHODIUM) return 0;
    return nukerNeed(st, r) + (isHub(st.name) ? nukerOrdersTotal() : 0);
}

/** Would the hub take more of this resource (it holds less than its cap)? Never true in the hub itself. */
function shippable(st, r) {
    const hub = hubState();
    if (!hub || hub.name === st.name || !hub.terminal) return false;
    // Ghodium for the room's own nuker stays.
    if (stock(st, r) <= nukerNeed(st, r)) return false;
    if (!hubOpen(hub)) return false;
    return stock(hub, r) < (r === RESOURCE_BATTERY ? CFG.batteryCap : CFG.hubCap);
}

// Leeway around config.industry.hubMax, so that shipments in and out do not chase each other.
const HUB_SLACK = 20000;

/** Does the hub's storage still take things that are not energy (it holds less than hubMax of them)? */
function hubOpen(hub) {
    return !!hub && !!hub.storage && nonEnergy(hub.storage.store) < CFG.hubMax - HUB_SLACK;
}

/**
 * The hub's storage holds more than hubMax of things that are not energy: the resource
 * that goes back out next, or null. The largest pile of a base mineral or a first-tier
 * compound; boosts of the higher tiers, the upgrade boost, ghodium, power and ops stay.
 */
function spillResource(hub) {
    if (!hub || !hub.storage || !hub.terminal || nonEnergy(hub.storage.store) <= CFG.hubMax + HUB_SLACK) return null;
    const rh = util.roomHeap(hub.name);
    if (rh.spill && Game.time - rh.spill.t < 50 && (hub.storage.store[rh.spill.r] || 0) + (hub.terminal.store[rh.spill.r] || 0) >= TERMINAL_MIN_SEND) return rh.spill.r;
    let best = null;
    let bestN = 0;
    for (const r in hub.storage.store) {
        if (r === RESOURCE_ENERGY || r.length > 2 || r === RESOURCE_GHODIUM || RECIPE[r] && BOOSTS[WORK][r] && BOOSTS[WORK][r].upgradeController) continue;
        if (r === RESOURCE_POWER || r === RESOURCE_OPS) continue;
        const n = hub.storage.store[r] - reserved(hub, r);
        if (n > bestN) {
            bestN = n;
            best = r;
        }
    }
    rh.spill = best ? { t: Game.time, r: best } : null;
    return best;
}

/** The biggest storage another player left in this room: where leftovers are gathered while we have no store of our own. */
function warehouse(st) {
    // It refused a deposit before (roles.finishMove): not for a long while again.
    if (st.mem.noDeposit && Game.time - st.mem.noDeposit < 50000) return null;
    let best = null;
    for (let i = 0; i < st.loot.length; i++) {
        const s = st.loot[i];
        if (s.structureType === STRUCTURE_STORAGE && (!best || s.store.getFreeCapacity() > best.store.getFreeCapacity())) best = s;
    }
    return best;
}

/** Do the stores other players left here hold at least 1000 of something that is not energy? */
function hasLeftovers(st) {
    let n = 0;
    for (let i = 0; i < st.loot.length; i++) n += nonEnergy(st.loot[i].store);
    return n >= 1000;
}

/**
 * The owned room porters carry this room's leftovers to: only while the room has
 * no storage or terminal of its own (their stores take no deposits, so nothing can
 * be gathered here). The nearest room within porterRange with our terminal (it ships
 * on to the hub) and room in storage; the hub wins a tie.
 */
function outlet(st) {
    if (!CFG.enabled || st.storageActive || st.terminal || !hasLeftovers(st)) return null;
    const rh = util.roomHeap(st.name);
    if (rh.outlet && Game.time - rh.outlet.t < 100) return rh.outlet.v;
    const hub = hubName();
    let best = null;
    let bestD = Infinity;
    const rooms = util.ownedRooms();
    for (let i = 0; i < rooms.length; i++) {
        const o = roomState.get(rooms[i]);
        if (o.name === st.name || !o.terminal || !o.storageActive || o.storage.store.getFreeCapacity() < 50000) continue;
        const route = Game.map.findRoute(st.name, o.name);
        if (route === ERR_NO_PATH || route.length > CFG.porterRange) continue;
        const d = route.length - (o.name === hub ? 0.5 : 0);
        if (d < bestD) {
            bestD = d;
            best = o.name;
        }
    }
    rh.outlet = { t: Game.time, v: best };
    return best;
}

// Stores nobody can empty.
const NO_WITHDRAW = { [STRUCTURE_NUKER]: true, [STRUCTURE_POWER_BANK]: true, [STRUCTURE_INVADER_CORE]: true };

/** What a store holds that is worth a porter's trip: all but energy, and energy only in a big pile (salvageEnergyMin). */
function worth(store) {
    const e = store[RESOURCE_ENERGY] || 0;
    return nonEnergy(store) + (e >= CFG.salvageEnergyMin ? e : 0);
}

/** Of that, the compounds a lab can boost with. */
function boostWorth(store) {
    let n = 0;
    for (const r in store) if (store[r] > 0 && isBoost(r)) n += store[r];
    return n;
}

function isBoost(r) {
    for (const part in BOOSTS) if (BOOSTS[part][r]) return true;
    return false;
}

/**
 * Stores anyone may empty in a room we do not own: structures of nobody or of
 * other players that no rampart (other than a public one) covers, ruins and
 * tombstones.
 */
function foreignLoot(room) {
    return util.cache(room.name + '|salvage', () => {
        const all = room.find(FIND_STRUCTURES);
        const sealed = {};
        for (let i = 0; i < all.length; i++) {
            const s = all[i];
            if (s.structureType === STRUCTURE_RAMPART && !s.my && !s.isPublic) sealed[s.pos.x * 50 + s.pos.y] = true;
        }
        const out = [];
        const add = s => {
            if (s.store && !s.my && !NO_WITHDRAW[s.structureType] && !sealed[s.pos.x * 50 + s.pos.y] && worth(s.store) > 0) out.push(s);
        };
        for (let i = 0; i < all.length; i++) add(all[i]);
        const ruins = room.find(FIND_RUINS);
        for (let i = 0; i < ruins.length; i++) add(ruins[i]);
        const graves = room.find(FIND_TOMBSTONES);
        for (let i = 0; i < graves.length; i++) add(graves[i]);
        return out;
    });
}

/**
 * What lies to be salvaged in a room we do not own (for the intel): totals in
 * structures only, as ruins and tombstones are gone before a porter arrives.
 */
function salvageIn(room) {
    let n = 0;
    let b = 0;
    const list = foreignLoot(room);
    for (let i = 0; i < list.length; i++) {
        if (!list[i].structureType) continue;
        n += worth(list[i].store);
        b += boostWorth(list[i].store);
    }
    return { n, b };
}

/** What a porter loads next in this room: the most valuable leftover first. { s, r } or null. */
function porterLoad(room) {
    const owned = room.controller && room.controller.my;
    const list = owned ? roomState.get(room).lootOther : foreignLoot(room);
    let best = null;
    let bestRank = Infinity;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        for (const r in s.store) {
            if (!(s.store[r] > 0)) continue;
            if (r === RESOURCE_ENERGY && (owned || s.store[r] < CFG.salvageEnergyMin)) continue;
            const rank = porterRank(r);
            if (rank < bestRank) {
                bestRank = rank;
                best = { s, r };
            }
        }
    }
    return best;
}

/** Boosts first (strongest tier first), then batteries, then the rest, energy last. */
function porterRank(r) {
    if (r === RESOURCE_ENERGY) return 30;
    if (r === RESOURCE_BATTERY) return 10;
    if (isBoost(r)) return 5 - r.length;
    return 20 - r.length;
}

/** Porters for every room whose leftovers have to leave it: spawned by the outlet room. */
function planPorters(wants, states) {
    const load = {};
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        const to = outlet(st);
        if (!to || st.hostiles.length) continue;
        const toSt = roomState.get(Game.rooms[to]);
        const spawnIn = toSt.activeSpawns.length ? to : st.name;
        load[spawnIn] = (load[spawnIn] || 0) + CFG.porters;
        wants.push({
            role: 'porter',
            spawnIn,
            home: to,
            count: CFG.porters,
            // Above upgraders: a poor outlet room would otherwise never get to them.
            priority: 520,
            match: { from: st.name },
            memory: { from: st.name },
            bodyKey: 'courier',
        });
    }
    planSalvage(wants, states, load);
}

/**
 * Can porters empty this room we do not own? Nobody holds or reserves it (a player
 * who still does is at war with us, not gone), no keepers, no invader core, no armed
 * players, and enough lies there (salvageMin). The reservation a destroyed invader
 * core leaves behind (up to 5000 ticks) stops nobody.
 */
function salvageable(name, intel) {
    if (!intel || util.isOwned(name) || util.isAvoided(name)) return false;
    if (intel.owner || intel.keeper || intel.core || intel.armed) return false;
    if (intel.reserved && intel.reserved !== util.myName() && intel.reserved !== 'Invader') return false;
    return (intel.loot || 0) >= CFG.salvageMin;
}

/** Rooms of ours that send porters out: terminal, storage with room, a spawn, no fight. */
function salvageBases(states) {
    return states.filter(s => s.terminal && s.storageActive && s.activeSpawns.length && !s.hostiles.length &&
        s.storage.store.getFreeCapacity() >= 50000);
}

/** Rooms by road from `name` to a room, cached for a while (a route search is costly). */
function roadLength(name, to) {
    const h = util.heap.roads || (util.heap.roads = {});
    const key = name + '>' + to;
    const hit = h[key];
    if (hit && Game.time - hit.t < 5000) return hit.n;
    // The way porters walk: around other players' rooms with towers.
    const route = util.roomRoute(name, to, null, true);
    const n = route ? route.length : Infinity;
    h[key] = { t: Game.time, n };
    return n;
}

/**
 * Leftovers in rooms we do not own (Memory.empire.intel[room].loot, seen by scouts,
 * remote creeps and porters): the richest rooms first, boosts counting most, up to
 * salvageRooms at a time, each emptied by porters from the nearest base within
 * salvageRange rooms by road that keeps no more than `porters` of them.
 */
function planSalvage(wants, states, load) {
    const e = Memory.empire;
    if (!CFG.enabled || !CFG.salvage || !e || !e.intel) return;
    const bases = salvageBases(states);
    if (!bases.length) return;
    const list = [];
    for (const name in e.intel) {
        const intel = e.intel[name];
        if (!salvageable(name, intel) || Game.time - intel.t > CFG.salvageStale) continue;
        list.push({ name, score: intel.loot + 4 * (intel.lootB || 0) });
    }
    list.sort((a, b) => b.score - a.score);
    let rooms = 0;
    for (let i = 0; i < list.length && rooms < CFG.salvageRooms; i++) {
        const c = list[i];
        let from = null;
        let bestD = Infinity;
        for (let j = 0; j < bases.length; j++) {
            const b = bases[j].name;
            if ((load[b] || 0) >= CFG.porters || util.roomDistance(b, c.name) > CFG.salvageRange) continue;
            const d = roadLength(c.name, b);
            if (d <= CFG.salvageRange && d < bestD) {
                bestD = d;
                from = b;
            }
        }
        if (!from) continue;
        const count = Math.min(CFG.porters - (load[from] || 0), Math.ceil(e.intel[c.name].loot / 10000));
        load[from] = (load[from] || 0) + count;
        rooms++;
        wants.push({
            role: 'porter',
            spawnIn: from,
            home: from,
            count,
            priority: 520,
            match: { from: c.name },
            memory: { from: c.name },
            bodyKey: 'courier',
        });
    }
}

/**
 * Where a resource that is not energy goes inside this room. Away from the
 * hub: the terminal while the hub still takes it (it is shipped from there),
 * else storage. In the hub: storage. A full storage: the terminal, whatever
 * it holds already (the alternative is the floor, where it decays). Without a
 * store of our own: a storage somebody left behind, so the other leftovers
 * can be emptied and removed.
 */
function destination(st, r, from) {
    const stor = st.storageActive ? st.storage : null;
    const term = st.terminal;
    const list = [];
    const termRoom = term && nonEnergy(term.store) < CFG.terminalMax;
    if (termRoom && !isHub(st.name) && (shippable(st, r) || !stor)) list.push(term);
    if (stor) {
        list.push(stor);
        if (term) list.push(term);
    } else if (termRoom) list.push(term);
    else if (!term) list.push(warehouse(st));
    // The first with room for a whole load; failing that, the first with any room at all.
    for (let need = ROOM_FOR_LOAD; need > 0; need = need > 1 ? 1 : 0) {
        for (let i = 0; i < list.length; i++) {
            const d = list[i];
            if (d && (!from || d.id !== from.id) && d.store.getFreeCapacity(r) >= need) return d;
        }
    }
    return null;
}

/* ------------------------------------------------------------------ */
/* Labs                                                                 */
/* ------------------------------------------------------------------ */

/**
 * The armory of the hub (Memory.rooms[hub].armory = { x, y }), or null: all its
 * labs stand together at that spot (the planner moves them there) and make war
 * boosts. Soldiers from other rooms are boosted there, by the way in, instead
 * of deep in the base. Ignored in any other room.
 */
function armory(st) {
    const a = st.mem.armory;
    if (!a || typeof a !== 'object' || !isHub(st.name)) return null;
    const x = Math.round(+a.x);
    const y = Math.round(+a.y);
    if (!(x >= 3 && x <= 46 && y >= 3 && y <= 46)) return null;
    return { x, y, key: x + ',' + y, goals: Array.isArray(a.goals) ? a.goals : null };
}

/**
 * While the armory takes the labs over: the one lab outside it that goes next,
 * or null. One at a time, and only once every lab the room may have stands,
 * so the slot it frees goes to the next one at the armory and the rest keep
 * working; reagent labs and full ones last. Kept in Memory.rooms[room].labs.out
 * until it is gone: the chemist empties it, then the planner removes it.
 */
function leaving(st) {
    const a = armory(st);
    const plan = st.mem.plan;
    const lm = st.mem.labs;
    if (!a || !plan || !plan.labs || plan.labsFor !== a.key) {
        if (lm) delete lm.out;
        return null;
    }
    const tiles = {};
    for (let i = 0; i < plan.labs.length; i++) tiles[plan.labs[i]] = true;
    const off = st.labs.filter(l => !tiles[l.pos.y * 50 + l.pos.x]);
    if (!off.length) {
        if (lm) delete lm.out;
        return null;
    }
    for (let i = 0; i < off.length; i++) if (lm && off[i].id === lm.out) return off[i];
    if (st.labs.length < (CONTROLLER_STRUCTURES[STRUCTURE_LAB][st.rcl] || 0)) return null;
    const rank = l => (lm && (l.id === lm.a || l.id === lm.b) ? 2 : 0) + (l.mineralType ? 1 : 0);
    off.sort((p, q) => rank(p) - rank(q) || (p.id < q.id ? -1 : 1));
    (st.mem.labs || (st.mem.labs = {})).out = off[0].id;
    return off[0];
}

/**
 * The labs, the ones with the most tiles a creep can stand on beside them first
 * (access: neighbours that are not a natural wall or a structure in the way),
 * then by id so the order holds from tick to tick. Kept in the room heap while
 * the labs stay the same.
 */
function boostOrder(st, labs) {
    const rh = util.roomHeap(st.name);
    const key = labs.map(l => l.id).join(',');
    if (!rh.boostOrder || rh.boostOrder.key !== key || Game.time - rh.boostOrder.t > 1000) {
        const access = {};
        for (let i = 0; i < labs.length; i++) {
            const p = labs[i].pos;
            let n = 0;
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const x = p.x + dx;
                    const y = p.y + dy;
                    if ((!dx && !dy) || x < 1 || x > 48 || y < 1 || y > 48 || util.isWall(st.name, x, y)) continue;
                    if (st.room.lookForAt(LOOK_STRUCTURES, x, y).some(s => util.isBlockingStructure(s))) continue;
                    n++;
                }
            }
            access[labs[i].id] = n;
        }
        const ids = labs.map(l => l.id).sort((a, b) => access[b] - access[a] || (a < b ? -1 : 1));
        rh.boostOrder = { key, t: Game.time, ids, access };
    }
    const bo = rh.boostOrder;
    return bo.ids.map(id => ({ lab: Game.getObjectById(id), access: bo.access[id] })).filter(o => o.lab);
}

/** What the labs make: war boosts at the armory, else Memory.empire.labGoals, else config. */
function labGoals(st) {
    const a = armory(st);
    const goals = a ? (a.goals || CFG.armoryGoals)
        : (Memory.empire && Array.isArray(Memory.empire.labGoals)) ? Memory.empire.labGoals : CFG.goals;
    // Nukers that lack ghodium: it is made first.
    const g = reserved(st, RESOURCE_GHODIUM);
    return g > 0 ? [{ res: RESOURCE_GHODIUM, keep: g }].concat(goals) : goals;
}

/**
 * The strongest boost for a body part that the room has at least 300 of.
 * `key`: what it has to do, when that is not the part's usual effect (EFFECT).
 */
function bestBoost(st, type, taken, key) {
    const table = BOOSTS[type];
    key = key || EFFECT[type];
    let best = null;
    let bestV = 0;
    for (const r in table) {
        const v = table[r][key];
        if (v == null || (taken && taken[r])) continue;
        // TOUGH: the smaller the damage share the better.
        const strength = key === 'damage' ? 1 / v : v;
        if (strength > bestV && avail(st, r) >= 300) {
            bestV = strength;
            best = r;
        }
    }
    return best;
}

/**
 * Labs of the hub that keep war boosts loaded in peacetime (lab id -> compound), so
 * soldiers can be boosted the moment Memory.war.boost comes on: one lab per part in
 * config.industry.readyBoosts, the strongest tier in stock, in the labs easiest to reach
 * (the ones war mode puts the same boosts in). Five labs are kept for the reactions
 * (two reagent labs, the upgrade-boost lab and two to react into), so it starts at six.
 */
function readyLabs(st, labs, lm) {
    const out = {};
    const list = CFG.readyBoosts;
    if (!Array.isArray(list) || !list.length || !isHub(st.name)) return out;
    const room = labs.length - 5;
    if (room <= 0) return out;
    const taken = {};
    const picked = [];
    for (let t = 0; t < list.length && picked.length < room; t++) {
        const r = bestBoost(st, list[t], taken);
        if (!r) continue;
        taken[r] = true;
        picked.push(r);
    }
    const order = boostOrder(st, labs).filter(o => o.lab.id !== lm.a && o.lab.id !== lm.b);
    for (let i = 0; i < picked.length && i < order.length; i++) out[order[i].lab.id] = picked[i];
    return out;
}

/** The two labs every other lab can react from (range 2 of both). */
function pickInputs(labs, lm) {
    let best = null;
    for (let i = 0; i < labs.length; i++) {
        for (let j = i + 1; j < labs.length; j++) {
            if (!labs[i].pos.inRangeTo(labs[j], 2)) continue;
            let n = 0;
            for (let k = 0; k < labs.length; k++) {
                if (k !== i && k !== j && labs[k].pos.inRangeTo(labs[i], 2) && labs[k].pos.inRangeTo(labs[j], 2)) n++;
            }
            if (!best || n > best.n) best = { n, a: labs[i].id, b: labs[j].id };
        }
    }
    if (best && best.n > 0) {
        lm.a = best.a;
        lm.b = best.b;
    } else {
        delete lm.a;
        delete lm.b;
    }
    lm.n = labs.length;
}

/** A reaction that can run now on the way to `r`: r itself, or the reagent that is missing. */
function resolve(st, r, depth) {
    const rc = RECIPE[r];
    if (!rc || depth > 4) return null;
    // Ghodium kept for nukers is no reagent.
    const a = avail(st, rc[0]) - reserved(st, rc[0]);
    const b = avail(st, rc[1]) - reserved(st, rc[1]);
    if (a >= CFG.labMin && b >= CFG.labMin) {
        const n = Math.min(a, b, CFG.labBatch);
        return { p: r, a: rc[0], b: rc[1], left: n - n % LAB_REACTION_AMOUNT };
    }
    return (a < CFG.labMin && resolve(st, rc[0], depth + 1)) || (b < CFG.labMin && resolve(st, rc[1], depth + 1)) || null;
}

/** Next reaction: the first goal the room is short of and can work toward. */
function pickJob(st) {
    const goals = labGoals(st);
    for (let i = 0; i < goals.length; i++) {
        const g = goals[i];
        if (!g || !RECIPE[g.res] || avail(st, g.res) >= g.keep) continue;
        const job = resolve(st, g.res, 0);
        if (job) return job;
    }
    return null;
}

/**
 * What each lab should hold (kept in the room heap as labWant):
 *  - Memory.war.boost on: one war boost per lab, the strongest tier in stock;
 *  - otherwise the current reaction: two reagent labs, the rest collect the
 *    product; a lab that is not needed keeps the upgrade boost ready. In the hub
 *    some labs keep war boosts loaded all the time (readyLabs).
 * A lab that leaves for the armory (leaving) gets nothing, so it is emptied.
 */
function planLabs(st) {
    const lm = st.mem.labs || (st.mem.labs = {});
    const out = leaving(st);
    const labs = out ? st.labs.filter(l => l !== out) : st.labs;
    if (lm.n !== labs.length || !Game.getObjectById(lm.a) || !Game.getObjectById(lm.b) ||
        (out && (out.id === lm.a || out.id === lm.b))) pickInputs(labs, lm);
    // Emptied: the planner removes it now rather than on its next round.
    if (out && !out.mineralType && st.mem.plan) st.mem.plan.dirty = true;
    const want = {};
    const war = !!(Memory.war && Memory.war.boost);
    lm.mode = war ? 'boost' : 'react';
    const A = Game.getObjectById(lm.a);
    const B = Game.getObjectById(lm.b);
    if (war) {
        lm.job = null;
        const taken = {};
        const picked = [];
        for (let t = 0; t < CFG.warBoosts.length; t++) {
            const r = bestBoost(st, CFG.warBoosts[t], taken);
            if (!r) continue;
            taken[r] = true;
            picked.push({ r, type: CFG.warBoosts[t] });
        }
        // The labs easiest to get to first: each boost in one of them, then the labs
        // left over (but not the ones a creep reaches from three tiles or fewer, the
        // middle of the armory) take a second load of the boosts used most
        // (config.industry.warBoostsTwice), so a squad empties no lab half way.
        const order = boostOrder(st, labs);
        const twice = (CFG.warBoostsTwice || []).map(type => picked.find(p => p.type === type)).filter(p => p);
        for (let i = 0; i < order.length; i++) {
            let p = picked[i];
            if (!p) {
                if (order[i].access <= 3) break;
                p = twice[i - picked.length];
            }
            if (!p) break;
            want[order[i].lab.id] = { r: p.r, fill: LAB_MINERAL_CAPACITY, low: LAB_MINERAL_CAPACITY * 2 / 3, energy: LAB_ENERGY_CAPACITY, eLow: LAB_ENERGY_CAPACITY * 2 / 3 };
        }
    } else {
        let job = A && B ? lm.job : null;
        // Done, or a reagent ran out half way.
        if (job && (job.left <= 0 || avail(st, job.a) < LAB_REACTION_AMOUNT || avail(st, job.b) < LAB_REACTION_AMOUNT)) job = null;
        if (!job && A && B) {
            job = pickJob(st);
            if (job) util.log(st.name + ': labs make ' + job.left + ' ' + job.p + ' from ' + job.a + ' + ' + job.b);
        }
        lm.job = job;
        const ready = readyLabs(st, labs, lm);
        const up = bestBoost(st, WORK, null);
        const makesBoost = !!(job && BOOSTS[WORK][job.p] && BOOSTS[WORK][job.p].upgradeController);
        // A lab to keep the upgrade boost in: one that is not reacting (with four or more labs one is set aside).
        let spare = null;
        for (let i = labs.length - 1; i >= 0 && !spare; i--) {
            const lab = labs[i];
            if (lab.id === lm.a || lab.id === lm.b || ready[lab.id]) continue;
            const reacts = job && A && B && lab.pos.inRangeTo(A, 2) && lab.pos.inRangeTo(B, 2);
            if (!reacts || (labs.length >= 4 && !makesBoost)) spare = lab.id;
        }
        const held = roleLabs(st, labs.filter(l => !ready[l.id]), lm, job, spare, A, B);
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (ready[lab.id]) {
                // Same load as in war (planLabs above), so nothing is moved when the war starts.
                want[lab.id] = { r: ready[lab.id], fill: LAB_MINERAL_CAPACITY, low: LAB_MINERAL_CAPACITY * 2 / 3, energy: LAB_ENERGY_CAPACITY, eLow: LAB_ENERGY_CAPACITY * 2 / 3 };
            } else if (job && (lab.id === lm.a || lab.id === lm.b)) {
                want[lab.id] = { r: lab.id === lm.a ? job.a : job.b, fill: Math.min(job.left, 1500), low: Math.min(job.left, 300) };
            } else if (lab.id === spare) {
                // The focus room boosts 29 WORK at a time (870 units, 580 energy): a fuller lab.
                if (up) {
                    want[lab.id] = logistics.isFocus(st.name) ? { r: up, fill: 2400, low: 900, energy: 2000 }
                        : { r: up, fill: 900, low: 300, energy: 1000 };
                }
            } else if (held[lab.id]) {
                // 32 CARRY take 960 units and 640 energy.
                want[lab.id] = { r: held[lab.id], fill: 2400, low: 1000, energy: 2000 };
            } else if (job && lab.pos.inRangeTo(A, 2) && lab.pos.inRangeTo(B, 2)) {
                want[lab.id] = { r: job.p, out: 1500, keep: makesBoost ? 600 : 0, energy: makesBoost ? 1000 : 0 };
            }
        }
    }
    util.roomHeap(st.name).labWant = want;
}

/**
 * Labs of the focus room that hold a boost for its other creeps (lab id -> compound):
 * what haulers and the chemist carry with (always), and what workers build and mend
 * with (only while the labs have nothing to react, so no reaction is slowed down).
 * Labs that cannot react come first, then the first of the others, so the choice
 * does not move when a reaction starts or ends. Needs five labs: with fewer they
 * all work on the upgrade boost.
 */
function roleLabs(st, labs, lm, job, spare, A, B) {
    const held = {};
    if (!config.focus.roleBoosts || labs.length < 5 || !logistics.isFocus(st.name)) return held;
    const wanted = [];
    const carry = bestBoost(st, CARRY, null, 'capacity');
    if (carry) wanted.push(carry);
    const build = job ? null : bestBoost(st, WORK, null, 'build');
    if (build) wanted.push(build);
    const reacts = lab => !!(A && B && lab.pos.inRangeTo(A, 2) && lab.pos.inRangeTo(B, 2));
    const free = labs.filter(lab => lab.id !== lm.a && lab.id !== lm.b && lab.id !== spare);
    const order = free.filter(lab => !reacts(lab)).concat(free.filter(reacts));
    for (let i = 0; i < order.length && i < wanted.length; i++) held[order[i].id] = wanted[i];
    return held;
}

function react(st) {
    const lm = st.mem.labs;
    if (!lm || lm.mode !== 'react' || !lm.job || lm.job.left <= 0 || lm.wake > Game.time) return;
    const job = lm.job;
    const A = Game.getObjectById(lm.a);
    const B = Game.getObjectById(lm.b);
    if (!A || !B) return;
    let a = A.store[job.a] || 0;
    let b = B.store[job.b] || 0;
    if (a < LAB_REACTION_AMOUNT || b < LAB_REACTION_AMOUNT) return;
    const want = util.roomHeap(st.name).labWant || {};
    let cooling = 0;
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        const w = want[lab.id];
        if (!w || !w.out || w.r !== job.p) continue;
        if (lab.cooldown) {
            cooling = cooling ? Math.min(cooling, lab.cooldown) : lab.cooldown;
            continue;
        }
        if (lab.mineralType && lab.mineralType !== job.p) continue;
        if ((lab.store[job.p] || 0) + LAB_REACTION_AMOUNT > LAB_MINERAL_CAPACITY) continue;
        if (a < LAB_REACTION_AMOUNT || b < LAB_REACTION_AMOUNT || job.left <= 0) break;
        if (lab.runReaction(A, B) === OK) {
            job.left -= LAB_REACTION_AMOUNT;
            a -= LAB_REACTION_AMOUNT;
            b -= LAB_REACTION_AMOUNT;
            cooling = cooling ? Math.min(cooling, REACTION_TIME[job.p]) : REACTION_TIME[job.p];
        }
    }
    // Nothing to do until the first lab has cooled down.
    lm.wake = Game.time + (cooling || 5);
}

/**
 * A lab that can boost one of this creep's unboosted parts with what the
 * plan put there. 'wait' when such a lab is planned but not loaded yet,
 * null when the room has nothing for this creep. `effects`: what the creep is
 * boosted for (['upgradeController'], ['capacity'], ...), so that an upgrader
 * does not take the builders' boost for its WORK parts; without it any boost
 * that fits a part counts (soldiers: the labs then hold war boosts only).
 */
function boostLab(creep, st, effects) {
    const want = util.roomHeap(st.name).labWant;
    if (!want) return null;
    let best = null;
    let bestD = Infinity;
    let pending = false;
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        const w = want[lab.id];
        if (!w || !w.r || !w.energy) continue;
        let type = null;
        for (const t in BOOSTS) if (BOOSTS[t][w.r]) type = t;
        if (!type) continue;
        if (effects && !effects.some(k => BOOSTS[type][w.r][k] != null)) continue;
        let open = false;
        for (let j = 0; j < creep.body.length; j++) if (creep.body[j].type === type && !creep.body[j].boost) open = true;
        if (!open) continue;
        if ((lab.store[w.r] || 0) < LAB_BOOST_MINERAL || (lab.store[RESOURCE_ENERGY] || 0) < LAB_BOOST_ENERGY) {
            if (avail(st, w.r) >= LAB_BOOST_MINERAL) pending = true;
            continue;
        }
        const d = creep.pos.roomName === lab.pos.roomName ? creep.pos.getRangeTo(lab) : 100;
        if (d < bestD) {
            bestD = d;
            best = lab;
        }
    }
    return best || (pending ? 'wait' : null);
}

/* ------------------------------------------------------------------ */
/* Carrying inside a room                                               */
/* ------------------------------------------------------------------ */

/** Resources of a store, the ones worth most first (compounds before base minerals, batteries last). */
function byWorth(store) {
    const out = [];
    for (const r in store) if (r !== RESOURCE_ENERGY && store[r] > 0) out.push(r);
    out.sort((a, b) => (a === RESOURCE_BATTERY ? 0 : a.length) - (b === RESOURCE_BATTERY ? 0 : b.length)).reverse();
    return out;
}

/** Where spare energy inside the room is put: the storage, or the terminal when the storage is full. */
function energySink(st) {
    if (st.storage && st.storage.store.getFreeCapacity() >= ROOM_FOR_LOAD) return st.storage;
    if (st.terminal && st.terminal.store.getFreeCapacity() >= ROOM_FOR_LOAD) return st.terminal;
    return st.storage || st.terminal || null;
}

function labMoves(st, add) {
    const want = util.roomHeap(st.name).labWant;
    if (!want) return;
    const energy = st.storage ? (st.storage.store[RESOURCE_ENERGY] || 0) : 0;
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        const w = want[lab.id] || {};
        const have = lab.mineralType;
        if (have && have !== w.r) {
            add(lab, destination(st, have, lab), have, lab.store[have], 1);
            continue;
        }
        if (w.r) {
            const n = lab.store[w.r] || 0;
            if (w.out) {
                if (n >= w.out) add(lab, destination(st, w.r, lab), w.r, n - (w.keep || 0), 1);
            } else if (n < w.low) {
                const s = source(st, w.r);
                if (s) add(s, lab, w.r, Math.min(w.fill - n, s.store[w.r]), 1);
            }
        }
        const e = lab.store[RESOURCE_ENERGY] || 0;
        if (w.energy && e < (w.eLow || w.energy / 2) && energy > 1000) add(st.storage, lab, RESOURCE_ENERGY, w.energy - e, 1);
    }
}

function build(st, list) {
    const add = (from, to, r, n, k) => {
        if (from && to && n > 0) list.push({ f: from.id, t: to.id, r, n, k: k || 0 });
    };
    const hub = isHub(st.name);
    // Minerals and compounds lying on the floor (a creep died with them, a load nobody took)
    // come before everything else: a pile loses a thousandth of itself every tick.
    for (let i = 0; i < st.droppedOther.length; i++) {
        const pile = st.droppedOther[i];
        add(pile, destination(st, pile.resourceType, null), pile.resourceType, pile.amount);
    }
    // The power spawn (chemists): energy from the storage, power from the stock. It burns 50
    // energy a tick, so it comes before the labs: one load when it is half empty, and the
    // chemist is back at its other work.
    const ps = st.powerSpawn;
    if (ps && powerProcessing(st)) {
        const p = ps.store[RESOURCE_POWER] || 0;
        const e = ps.store[RESOURCE_ENERGY] || 0;
        if (e < POWER_SPAWN_ENERGY_CAPACITY / 2 && p + stock(st, RESOURCE_POWER) > 0) add(st.storage, ps, RESOURCE_ENERGY, POWER_SPAWN_ENERGY_CAPACITY - e, 1);
        const s = p < POWER_SPAWN_POWER_CAPACITY / 4 ? source(st, RESOURCE_POWER) : null;
        if (s) add(s, ps, RESOURCE_POWER, Math.min(POWER_SPAWN_POWER_CAPACITY - p, s.store[RESOURCE_POWER]), 1);
    }
    if (hub && st.labs.length) labMoves(st, add);

    // Factory: batteries in, energy out.
    const fac = st.factory;
    if (fac) {
        if ((fac.store[RESOURCE_BATTERY] || 0) < 100) {
            const s = source(st, RESOURCE_BATTERY);
            if (s) add(s, fac, RESOURCE_BATTERY, Math.min(1000, s.store[RESOURCE_BATTERY]), 1);
        }
        // Its energy goes to the storage. With the storage full, to the terminal while that
        // holds less than its reserve (the focus room burns it from there, so there always);
        // otherwise it stays in the factory, which then stops opening batteries.
        if ((fac.store[RESOURCE_ENERGY] || 0) >= 1000) {
            const stor = st.storage && st.storage.store.getFreeCapacity() >= ROOM_FOR_LOAD ? st.storage : null;
            const term = st.terminal;
            const viaTerminal = !stor && term && term.store.getFreeCapacity() >= 20000 &&
                (logistics.isFocus(st.name) || (term.store[RESOURCE_ENERGY] || 0) < config.terminal.keep);
            add(fac, stor || (viaTerminal ? term : null), RESOURCE_ENERGY, fac.store[RESOURCE_ENERGY], 1);
        }
    }

    // The nuker: ghodium (haulers too), energy from what the storage holds above fillAbove
    // (chemists), not while a tower needs energy or hostiles are in the room.
    const nk = NUKE.enabled ? st.nuker : null;
    if (nk) {
        const g = nukerNeed(st, RESOURCE_GHODIUM);
        const s = g > 0 ? source(st, RESOURCE_GHODIUM) : null;
        if (s) add(s, nk, RESOURCE_GHODIUM, Math.min(g, s.store[RESOURCE_GHODIUM]));
        const e = nukerNeed(st, RESOURCE_ENERGY);
        const spare = st.storage ? (st.storage.store[RESOURCE_ENERGY] || 0) - NUKE.fillAbove : 0;
        if (e > 0 && spare > 0 && !st.danger && !st.towersNeedy.length) add(st.storage, nk, RESOURCE_ENERGY, Math.min(e, spare), 1);
    }

    // The mineral miner's container.
    const box = st.mineralContainer;
    if (box) {
        for (const r in box.store) {
            if (r !== RESOURCE_ENERGY && box.store[r] >= 400) add(box, destination(st, r, box), r, box.store[r]);
        }
    }

    // What other players left behind, tombstones and ruins (porters carry it out instead
    // when the room has no store of its own).
    const out = outlet(st);
    for (let i = 0; i < st.lootOther.length && !out; i++) {
        const s = st.lootOther[i];
        const types = byWorth(s.store);
        // Into our own stores the most valuable first; into another player's storage the
        // cheapest first, so a refused deposit costs a load of base minerals at worst.
        if (!st.storageActive && !st.terminal) types.reverse();
        for (let j = 0; j < types.length; j++) {
            const to = destination(st, types[j], s);
            if (to) {
                add(s, to, types[j], s.store[types[j]]);
                break;
            }
        }
    }

    // Between storage and terminal: out to the terminal what the hub still takes, back what it
    // does not (while the storage has room for a load: a full one takes nothing).
    const term = st.terminal;
    const stor = st.storageActive ? st.storage : null;
    const free = stor ? stor.store.getFreeCapacity() : 0;
    const sale = (util.heap.marketOut && util.heap.marketOut[st.name]) || {};
    if (term && stor) {
        if (hub) {
            // Ghodium for the other rooms' nukers waits in the terminal.
            const send = Math.min(nukerOrdersTotal(), CFG.batch);
            const gTerm = term.store[RESOURCE_GHODIUM] || 0;
            if (send > gTerm && amount(stor, RESOURCE_GHODIUM) > 0) {
                add(stor, term, RESOURCE_GHODIUM, Math.min(send - gTerm, amount(stor, RESOURCE_GHODIUM)));
            }
            // What the storage holds beyond hubMax goes back out (spill): a batch waits in the terminal.
            const out = spillResource(st);
            if (out && (term.store[out] || 0) < CFG.batch && amount(stor, out) > 0 && term.store.getFreeCapacity() >= CFG.batch) {
                add(stor, term, out, Math.min(CFG.batch - (term.store[out] || 0), amount(stor, out)));
            }
            // Into the storage only while it holds less than hubMax of such things: the rest waits in the terminal.
            const open = hubOpen(st);
            for (const r in term.store) {
                const n = term.store[r] - (r === RESOURCE_GHODIUM ? send : 0) - (sale[r] || 0);
                if (r !== RESOURCE_ENERGY && r !== out && n > 0 && open && free >= ROOM_FOR_LOAD) add(term, stor, r, Math.min(n, free));
            }
        } else {
            let room = CFG.terminalMax - nonEnergy(term.store);
            for (const r in stor.store) {
                if (r === RESOURCE_ENERGY || !(stor.store[r] > 0) || room <= 0 || sale[r] || !shippable(st, r)) continue;
                // Too little to ever be sent: leave it where it is.
                if (stor.store[r] + (term.store[r] || 0) < TERMINAL_MIN_SEND) continue;
                const n = Math.min(stor.store[r], room, CFG.batch * 2);
                add(stor, term, r, n);
                room -= n;
            }
            for (const r in term.store) {
                if (r === RESOURCE_ENERGY || !(term.store[r] > 0) || free < ROOM_FOR_LOAD || shippable(st, r)) continue;
                // The nuker's ghodium goes straight from the terminal (its own move above); what is for sale stays.
                const n = term.store[r] - (r === RESOURCE_GHODIUM ? nukerNeed(st, r) : 0) - (sale[r] || 0);
                if (n > 0) add(term, stor, r, Math.min(n, free));
            }
        }
        // For sale (market.js): that much of it waits in the terminal.
        for (const r in sale) {
            const n = sale[r] - (term.store[r] || 0);
            if (n >= TERMINAL_MIN_SEND && amount(stor, r) > 0 && term.store.getFreeCapacity() >= n + 10000) add(stor, term, r, Math.min(n, amount(stor, r)));
        }
    }
}

/**
 * May this room's power spawn be loaded now (power.js burns what is in it): the storage
 * holds energy to spare (config.power.processAbove), nobody is attacking, no war is being
 * mustered, and the room's nuker is built and loaded (config.power.afterNuker).
 */
function powerProcessing(st) {
    const P = config.power;
    if (!P.enabled || !st.powerSpawn || !st.storage || st.danger || st.towersNeedy.length) return false;
    // A war being mustered needs the energy for soldiers; Memory.empire.noBurn keeps it for anything else.
    if ((Memory.war && Memory.war.muster) || (Memory.empire && Memory.empire.noBurn)) return false;
    if (P.afterNuker && nukerPending(st)) return false;
    return (st.storage.store[RESOURCE_ENERGY] || 0) >= P.processAbove;
}

/**
 * Has this room a nuker still to build or to load with energy? With config.power.afterNuker
 * that comes before its power spawn. (The ghodium is another matter: it costs no energy.)
 */
function nukerPending(st) {
    if (!NUKE.enabled || st.rcl < 8 || !st.storage) return false;
    if (st.nuker) return nukerNeed(st, RESOURCE_ENERGY) > 0;
    // Not built: the room is saving up for it or building it. With the energy there and no
    // site for 500 ticks, the planner found no place for one, and nothing waits for that.
    const rh = util.roomHeap(st.name);
    let waiting = (st.storage.store[RESOURCE_ENERGY] || 0) < NUKE.buildEnergy;
    for (let i = 0; i < st.sites.length && !waiting; i++) if (st.sites[i].structureType === STRUCTURE_NUKER) waiting = true;
    if (waiting) {
        rh.nukerSince = 0;
        return true;
    }
    if (!rh.nukerSince) rh.nukerSince = Game.time;
    return Game.time - rh.nukerSince < 500;
}

/** What has to be carried inside this room right now: [{ f, t, r, n, k }] (k = 1: lab or factory work, chemists only). */
function moves(st) {
    const rh = util.roomHeap(st.name);
    if (rh.moves && Game.time - rh.moves.t < 5) return rh.moves.list;
    const list = [];
    if (CFG.enabled && (st.terminal || st.lootOther.length || st.droppedOther.length || st.mineralContainer || st.factory || st.labs.length || st.nuker || st.powerSpawn)) build(st, list);
    rh.moves = { t: Game.time, list };
    return list;
}

/**
 * Does this room need a chemist: lab or factory work, or a pile too big for
 * idle haulers. 0: no; 1: yes; 2: a big one (tens of thousands to move); 3: the
 * biggest (a power spawn at work).
 */
function chemistWanted(st) {
    const rh = util.roomHeap(st.name);
    if (rh.chem && Game.time - rh.chem.t < 25) return rh.chem.v;
    const list = moves(st);
    let v = 0;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        if (list[i].k) v = 1;
        n += list[i].n;
    }
    if (n >= CFG.chemistAt) v = 1;
    if (n >= CFG.chemistAt * 10) v = 2;
    // A power spawn at work burns 50 energy a tick, a nuker takes 300k: a chemist of twice
    // the size carries that and still has most of its time for the labs.
    if (st.powerSpawn && powerProcessing(st) && (st.powerSpawn.store[RESOURCE_POWER] || 0) + stock(st, RESOURCE_POWER) > 0) v = 3;
    if (NUKE.enabled && st.nuker && st.storage && nukerNeed(st, RESOURCE_ENERGY) >= 20000 &&
        (st.storage.store[RESOURCE_ENERGY] || 0) - NUKE.fillAbove >= 20000) v = 3;
    rh.chem = { t: Game.time, v };
    return v;
}

/** Energy the terminal should hold to pay for shipping what sits in it. */
function terminalFee(st) {
    if (!CFG.enabled || !st.terminal || isHub(st.name)) return 0;
    const store = st.terminal.store;
    // Only for something that can actually go out (a terminal sends 100 at least).
    for (const r in store) if (r !== RESOURCE_ENERGY && store[r] >= TERMINAL_MIN_SEND) return CFG.feeEnergy;
    return 0;
}

/* ------------------------------------------------------------------ */
/* Minerals                                                             */
/* ------------------------------------------------------------------ */

/**
 * Is this room's mineral worth mining now: the empire holds less than the
 * cap, the room less than its own, and the storage has the energy to keep a
 * miner (no extractor is built for a room that could not use it).
 */
function wantsMineral(st) {
    if (!CFG.enabled || !st.mineral || !st.storage || st.bootstrap) return false;
    if ((st.storage.store[RESOURCE_ENERGY] || 0) < CFG.minEnergy) return false;
    const totals = util.heap.stockTotals;
    if (!totals) return false;
    const r = st.mineral.mineralType;
    // A mineral the market pays well for is mined beyond the cap, for sale (market.js).
    const cap = Math.max(CFG.mineralCap, (util.heap.marketPays && util.heap.marketPays[r]) || 0);
    return (totals[r] || 0) < cap && stock(st, r) < CFG.roomStock;
}

/* ------------------------------------------------------------------ */
/* Per tick, per room                                                   */
/* ------------------------------------------------------------------ */

function run(st) {
    if (!CFG.enabled) return;
    const fac = st.factory;
    if (fac && !fac.cooldown && (fac.store[RESOURCE_BATTERY] || 0) >= 50 && fac.store.getFreeCapacity() >= 500) {
        fac.produce(RESOURCE_ENERGY);
    }
    if (!st.labs.length || !isHub(st.name)) return;
    if (Game.time % 10 === 0 || !util.roomHeap(st.name).labWant) planLabs(st);
    react(st);
}

/* ------------------------------------------------------------------ */
/* Empire pass                                                          */
/* ------------------------------------------------------------------ */

/** Everything a room holds that is not energy (ours and leftovers). */
function holdings(st) {
    let n = nonEnergy(st.storage ? st.storage.store : null) + nonEnergy(st.terminal ? st.terminal.store : null);
    for (let i = 0; i < st.lootOther.length; i++) n += nonEnergy(st.lootOther[i].store);
    return n;
}

/**
 * The hub: an owned room with our terminal and storage. Highest RCL first,
 * then the most central one that is close to where the stock lies. Kept in
 * Memory.empire.hub once picked (set it from the console to move it).
 */
function pickHub(states) {
    const e = Memory.empire;
    if (e.hub && util.isOwned(e.hub)) return e.hub;
    let rich = null;
    let richN = 0;
    for (let i = 0; i < states.length; i++) {
        const n = holdings(states[i]);
        if (n > richN) {
            richN = n;
            rich = states[i].name;
        }
    }
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (!st.terminal || !st.storageActive || !st.activeSpawns.length) continue;
        let d = 0;
        for (let j = 0; j < states.length; j++) d += util.roomDistance(st.name, states[j].name);
        const score = st.rcl * 100 + 20 * st.ctrl.progress / (st.ctrl.progressTotal || st.ctrl.progress || 1) -
            10 * d / states.length - (rich ? 15 * util.roomDistance(st.name, rich) : 0);
        if (score > bestScore) {
            bestScore = score;
            best = st.name;
        }
    }
    if (best && e.hub !== best) {
        e.hub = best;
        util.log('Hub: ' + best + ' collects minerals and compounds, runs the labs and the factory (Memory.empire.hub)');
    }
    return best;
}

/** Terminals send what is not energy to the hub; a room without storage of its own sends the rest anywhere it fits. */
function ship(states, hub) {
    const sent = {};
    // One log line per 100 ticks, summed up.
    const log = util.heap.shipLog || (util.heap.shipLog = {});
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        const term = st.terminal;
        if (!term || term.cooldown || st === hub || logistics.terminalUsed(term)) continue;
        const energy = term.store[RESOURCE_ENERGY] || 0;
        if (energy < 100) continue;
        // No storage of ours but leftovers to empty: everything has to go so theirs can be replaced.
        const evacuate = !st.storage && st.lootOther.length > 0;
        const types = byWorth(term.store);
        for (let j = 0; j < types.length; j++) {
            const r = types[j];
            // Ghodium the room's own nuker still lacks is not shipped.
            const have = term.store[r] - nukerNeed(st, r === RESOURCE_GHODIUM ? r : null);
            if (have < TERMINAL_MIN_SEND) continue;
            let dest = null;
            let room = 0;
            if (hub && hub.terminal && hub.terminal.store.getFreeCapacity() > 30000 && hubOpen(hub)) {
                room = (r === RESOURCE_BATTERY ? CFG.batteryCap : CFG.hubCap) - stock(hub, r) - (sent[r] || 0);
                if (room > 0) dest = hub;
            }
            if (!dest && evacuate) {
                for (let k = 0; k < states.length; k++) {
                    const o = states[k];
                    if (o === st || o === hub || !o.terminal || !o.storageActive || o.terminal.store.getFreeCapacity() < 30000) continue;
                    if (o.storage.store.getFreeCapacity() > 200000 && (!dest || o.storage.store.getFreeCapacity() > dest.storage.store.getFreeCapacity())) dest = o;
                }
                room = CFG.batch;
            }
            if (!dest) continue;
            let n = Math.min(have, CFG.batch, room);
            const cost = Game.market.calcTransactionCost(n, st.name, dest.name);
            if (cost > energy) n = Math.floor(n * energy / cost);
            if (n < TERMINAL_MIN_SEND) continue;
            if (term.send(r, n, dest.name) === OK) {
                logistics.useTerminal(term);
                if (dest === hub) sent[r] = (sent[r] || 0) + n;
                const key = st.name + '>' + dest.name + ' ' + r;
                log[key] = (log[key] || 0) + n;
            }
            break;
        }
    }
    if (Game.time % 100 < 20) {
        const lines = [];
        for (const key in log) lines.push(key + ' ' + log[key]);
        if (lines.length) util.log('Shipped: ' + lines.join(', '));
        util.heap.shipLog = {};
    }
}

/** Every 20 ticks: the hub, what the empire holds in total, and the shipments. */
function plan(states) {
    if (!CFG.enabled) return;
    const totals = {};
    const count = store => {
        if (store) for (const r in store) if (r !== RESOURCE_ENERGY && store[r] > 0) totals[r] = (totals[r] || 0) + store[r];
    };
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        count(st.storage && st.storage.store);
        count(st.terminal && st.terminal.store);
        for (let j = 0; j < st.lootOther.length; j++) count(st.lootOther[j].store);
        for (let j = 0; j < st.labs.length; j++) count(st.labs[j].store);
        if (st.factory) count(st.factory.store);
    }
    util.heap.stockTotals = totals;
    const name = pickHub(states);
    let hub = null;
    for (let i = 0; i < states.length; i++) if (states[i].name === name) hub = states[i];
    ship(states, hub);
    armNukers(states, hub);
    spill(states, hub);
}

/**
 * The hub's storage is over its mark (config.industry.hubMax): a batch of its largest pile
 * goes to the owned room with the most room in its storage (the nearest among those with
 * plenty), which keeps it until the hub takes shipments again.
 */
function spill(states, hub) {
    const r = spillResource(hub);
    const term = hub && hub.terminal;
    if (!r || !term || term.cooldown || logistics.terminalUsed(term)) return;
    const have = term.store[r] || 0;
    if (have < TERMINAL_MIN_SEND) return;
    let dest = null;
    let best = -Infinity;
    for (let i = 0; i < states.length; i++) {
        const o = states[i];
        if (o === hub || !o.terminal || !o.storageActive || o.terminal.store.getFreeCapacity() < 30000) continue;
        const free = o.storage.store.getFreeCapacity();
        if (free < 200000) continue;
        // Plenty of room counts the same everywhere; then the cheapest to reach.
        const score = Math.min(free, 500000) / 100000 - util.roomDistance(hub.name, o.name);
        if (score > best) {
            best = score;
            dest = o;
        }
    }
    if (!dest) return;
    let n = Math.min(have, CFG.batch);
    const energy = term.store[RESOURCE_ENERGY] || 0;
    const cost = Game.market.calcTransactionCost(n, hub.name, dest.name);
    if (cost > energy) n = Math.floor(n * energy / cost);
    if (n < TERMINAL_MIN_SEND) return;
    if (term.send(r, n, dest.name) === OK) {
        logistics.useTerminal(term);
        const log = util.heap.shipLog || (util.heap.shipLog = {});
        const key = hub.name + '>' + dest.name + ' ' + r + ' (hub storage full)';
        log[key] = (log[key] || 0) + n;
    }
}

/**
 * Nukers: what ghodium each room still has to get (nukerG), the hub's terminal
 * sending it, and one log line when a nuker is fully loaded.
 */
function armNukers(states, hub) {
    const orders = {};
    if (NUKE.enabled) {
        for (let i = 0; i < states.length; i++) {
            const st = states[i];
            if (!st.nuker) {
                delete st.mem.nukerArmed;
                continue;
            }
            const armed = !nukerNeed(st, RESOURCE_ENERGY) && !nukerNeed(st, RESOURCE_GHODIUM);
            if (armed && !st.mem.nukerArmed) {
                const msg = st.name + ': nuker armed (300k energy, 5000 G), ' +
                    (st.nuker.cooldown ? 'cooldown ' + st.nuker.cooldown : 'ready to launch') + ' (id ' + st.nuker.id + ')';
                util.log(msg);
                Game.notify(msg);
            }
            if (armed) st.mem.nukerArmed = 1;
            else delete st.mem.nukerArmed;
            if (st === hub || !st.terminal) continue;
            const lack = nukerNeed(st, RESOURCE_GHODIUM) - stock(st, RESOURCE_GHODIUM);
            // A terminal sends 100 at least: a smaller lack is rounded up (the rest goes back later).
            if (lack > 0) orders[st.name] = Math.max(lack, TERMINAL_MIN_SEND);
        }
    }
    util.heap.nukerG = orders;
    const term = hub && hub.terminal;
    if (!term || term.cooldown || logistics.terminalUsed(term)) return;
    const energy = term.store[RESOURCE_ENERGY] || 0;
    for (const to in orders) {
        const n = Math.min(orders[to], term.store[RESOURCE_GHODIUM] || 0, CFG.batch);
        if (n < TERMINAL_MIN_SEND || Game.market.calcTransactionCost(n, hub.name, to) > energy) continue;
        if (term.send(RESOURCE_GHODIUM, n, to, 'nuker') === OK) {
            logistics.useTerminal(term);
            orders[to] -= n;
            util.log('Nuker: ' + hub.name + ' sent ' + n + ' G to ' + to);
        }
        break;
    }
}

/** Is a factory worth building: batteries somewhere in the empire. */
function wantsFactory() {
    const totals = util.heap.stockTotals;
    return !!(CFG.enabled && totals && (totals[RESOURCE_BATTERY] || 0) >= CFG.factoryMin);
}

module.exports = {
    run, plan, moves, destination, energySink, chemistWanted, terminalFee, wantsMineral, wantsFactory,
    hubName, isHub, hubState, boostLab, nukerNeed, nonEnergy, warehouse, outlet, porterLoad, planPorters, salvageIn, salvageBases,
    armory, leaving, powerProcessing, nukerPending,
};
