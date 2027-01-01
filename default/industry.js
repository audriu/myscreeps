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

/** What the room's chemists are carrying of a resource. */
function inHand(st, r) {
    const list = st.creeps.chemist || [];
    let n = 0;
    for (let i = 0; i < list.length; i++) n += list[i].store[r] || 0;
    return n;
}

/** Does the crew of the cycling room stand all round the terminal? Only its mover gets at it then. */
function walled(st) {
    return require('praise').walled(st.name);
}

/** The boost the crew's labs hold: the strongest there is more than one dose of, else the one there is most of. */
function crewBoost(st) {
    const list = ['XGH2O', 'GH2O', 'GH'];
    let best = null;
    let most = 299;
    // (What is in a lab already stays there as long as it is a dose: planLabs. This is for the labs that are empty.)
    for (let i = 0; i < list.length; i++) if (stock(st, list[i]) + inHand(st, list[i]) >= 1200) return list[i];
    for (let i = 0; i < list.length; i++) {
        const n = avail(st, list[i]) + inHand(st, list[i]);
        if (n > most) {
            most = n;
            best = list[i];
        }
    }
    return best;
}

/** A store in the room to take a resource from: storage, terminal, then leftovers. */
function source(st, r) {
    if (amount(st.storage, r) > 0) return st.storage;
    if (amount(st.terminal, r) > 0 && !walled(st)) return st.terminal;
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

/**
 * A room that runs labs of its own: one of Memory.empire.labRooms (pickLabRooms keeps
 * config.industry.labRooms of them on that list) or the room of the upgrade focus; not the
 * hub, level 6 or more, with a storage and a terminal of ours. Its labs make the upgrade
 * boost for its own upgraders; what they need comes by terminal (supplyLabs).
 */
function labRoom(st) {
    if (!CFG.enabled || !(CFG.roomLabs > 0) || st.rcl < 6 || !st.terminal || !st.storageActive || st.bootstrap || isHub(st.name)) return false;
    const e = Memory.empire;
    return (!!e && Array.isArray(e.labRooms) && e.labRooms.indexOf(st.name) >= 0) || logistics.isFocus(st.name);
}

/** A room that makes no boost but has one lab to put it on its upgraders with (config.industry.net.boostRooms). */
function boostRoom(st) {
    return netOn() && NET.boostRooms && st.rcl >= 6 && !!st.terminal && st.storageActive && !st.bootstrap && !isHub(st.name) && !labRoom(st);
}

/**
 * A room that makes no boost but has one lab to put it on its upgraders with (config.industry.oneLab): six labs
 * cost 300,000 energy, and those of the lab rooms work a third of the time.
 */
function oneLab(st) {
    return !!CFG.oneLab && CFG.enabled && st.rcl >= 6 && !!st.terminal && st.storageActive && !st.bootstrap && !isHub(st.name) && !labRoom(st);
}

/**
 * A colony that has no terminal yet but may have a lab: one (50,000 energy) puts the boost on its upgraders that carriers
 * bring from home (colony.js), where six labs and the terminal to feed them cost 400,000 and come a level later.
 */
function earlyLab(st) {
    return !!CFG.earlyLab && CFG.enabled && st.rcl >= 6 && st.storageActive && !st.bootstrap && !isHub(st.name) && !labRoom(st) && !!require('colony').sender();
}

/** Labs this room should have: the hub all its level allows, a lab room config.industry.roomLabs. */
function labsWanted(st) {
    const max = CONTROLLER_STRUCTURES[STRUCTURE_LAB][st.rcl] || 0;
    if (isHub(st.name)) return max;
    return labRoom(st) ? Math.min(max, CFG.roomLabs) : boostRoom(st) || oneLab(st) || earlyLab(st) ? 1 : 0;
}

/** What the labs away from the hub make: Memory.empire.roomGoals, else config. */
function roomGoals(st) {
    const e = Memory.empire;
    const goals = e && Array.isArray(e.roomGoals) ? e.roomGoals : CFG.roomGoals;
    if (!st || isHub(st.name)) return goals;
    const short = boostShort() && (CFG.cheapCrew || !require('praise').crewRoom(st.name));
    const all = short ? CFG.cheapGoals : crewMore() ? goals.concat([{ res: 'GH', keep: CFG.crewKeep }]) : goals;
    // With that met the labs go on for the rooms that are short of boost: what is not kept here (labKeep) goes out by terminal.
    return CFG.idleKeep && !netRoom(st) ? all.concat([{ res: short ? 'GH' : 'GH2O', keep: CFG.idleKeep }]) : all;
}

/** Do the lab rooms make GH ahead for the crew of the cycling room (config.praise.crewStock)? */
function crewMore() {
    return !!(config.praise.crewByDose && config.praise.crewStock && require('praise').lacksBoost());
}

/**
 * Is the upgrade boost short (config.industry.cheapBoost)? More than half of the colonies' labs stand near empty, or more than
 * cheapBare of our upgraders' WORK parts are without. Then the lab rooms stop at GH: half as many points again for the time of the labs.
 */
function boostShort() {
    if (!CFG.cheapBoost) return false;
    const h = util.heap;
    if (h.boostShortAt && Game.time - h.boostShortAt < 200) return h.boostShortOn;
    h.boostShortAt = Game.time;
    let all = 0;
    let bare = 0;
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (c.spawning || (c.memory.role !== 'upgrader' && !(CFG.cheapCrew && c.memory.role === 'praiser'))) continue;
        for (let i = 0; i < c.body.length; i++) {
            if (c.body[i].type !== WORK) continue;
            all++;
            if (!c.body[i].boost) bare++;
        }
    }
    const t = h.stockTotals || {};
    const held = (t.GH || 0) + (t.GH2O || 0) + (t.XGH2O || 0);
    const on = (require('colony').lacking() || bare > all * CFG.cheapBare * (h.boostShortOn ? 0.5 : 1)) &&
        (!CFG.cheapStock || held < CFG.cheapStock * (h.boostShortOn ? 1.5 : 1));
    if (on !== !!h.boostShortOn) util.log('Boost is ' + (on ? 'short: the lab rooms make GH' : 'there for all: the lab rooms make GH2O') + ' (' + bare + ' of ' + all + ' WORK without)');
    h.boostShortOn = on;
    return on;
}

const UPGRADE_BOOSTS = Object.keys(BOOSTS[WORK]).filter(r => BOOSTS[WORK][r].upgradeController)
    .sort((a, b) => BOOSTS[WORK][b].upgradeController - BOOSTS[WORK][a].upgradeController);

/** The upgrade boosts and the ghodium they are made of: the hub keeps only `supply` of them back from the lab rooms. */
const UPGRADE_STUFF = { [RESOURCE_GHODIUM]: true };
for (let i = 0; i < UPGRADE_BOOSTS.length; i++) UPGRADE_STUFF[UPGRADE_BOOSTS[i]] = true;

/** What the hub makes before anything else: Memory.empire.upgradeGoals, else config. */
function upgradeGoals() {
    const e = Memory.empire;
    return e && Array.isArray(e.upgradeGoals) ? e.upgradeGoals : (CFG.upgradeGoals || []);
}

/** Is `r` one of the products of the lab rooms (roomGoals)? */
function roomProduct(r) {
    const goals = roomGoals();
    for (let i = 0; i < goals.length; i++) if (goals[i] && goals[i].res === r) return true;
    return r === 'GH' && (boostShort() || crewMore());
}

/**
 * What the room of the upgrade focus boosts its haulers and workers with (focus.roleBoosts,
 * see roleLabs): the tiers of the carry and of the build boost, strongest first.
 */
const ROLE_BOOSTS = [[CARRY, 'capacity'], [WORK, 'build']].map(p => Object.keys(BOOSTS[p[0]])
    .filter(r => BOOSTS[p[0]][r][p[1]]).sort((a, b) => BOOSTS[p[0]][b][p[1]] - BOOSTS[p[0]][a][p[1]]));
const ROLE_BOOST = {};
for (let k = 0; k < ROLE_BOOSTS.length; k++) for (let i = 0; i < ROLE_BOOSTS[k].length; i++) ROLE_BOOST[ROLE_BOOSTS[k][i]] = true;

/**
 * Everything a lab room handles for its goals: the goals, what they are made from all the
 * way down to the base minerals, and the upgrade boosts (whichever of them reaches the room
 * is used). resource -> true.
 */
function labTree() {
    const goals = roomGoals();
    const key = goals.map(g => (g && g.res) || '').join(',');
    const cache = util.heap.labTree;
    if (cache && cache.key === key) return cache.set;
    const set = {};
    const walk = r => {
        if (set[r]) return;
        set[r] = true;
        if (RECIPE[r]) {
            walk(RECIPE[r][0]);
            walk(RECIPE[r][1]);
        }
    };
    for (let i = 0; i < goals.length; i++) if (goals[i] && goals[i].res) walk(goals[i].res);
    for (let i = 0; i < UPGRADE_BOOSTS.length; i++) set[UPGRADE_BOOSTS[i]] = true;
    util.heap.labTree = { key, set };
    return set;
}

/** Is it a compound of two base minerals that the lab rooms break up (config.industry.reverse, unbind)? */
function breakable(r) {
    return !!CFG.unbind && Array.isArray(CFG.reverse) && CFG.reverse.indexOf(r) >= 0 && !RECIPE[RECIPE[r][0]] && !RECIPE[RECIPE[r][1]];
}

/** Of a resource in a lab room, what stays there for its labs: the terminal does not ship it. */
function labKeep(st, r) {
    // What goes to colonies on another shard from here (colony.js) is not shared out again.
    if (require('colony').sends(st, r)) return config.colony.boostSend;
    const crew = UPGRADE_BOOSTS.indexOf(r) >= 0 && !netOn() ? require('praise').boostKeep(st.name) : 0;
    if (crew) return crew;
    if (netRoom(st) && !logistics.isFocus(st.name)) return netKeep(st, r);
    if (st.labs.length && oneLab(st)) return UPGRADE_BOOSTS.indexOf(r) >= 0 ? CFG.supply * 2 : 0;
    if (!st.labs.length || !labRoom(st)) return 0;
    // The room of the upgrade focus burns boosts by the thousand: it sends none of them back.
    if (logistics.isFocus(st.name)) return labTree()[r] || ROLE_BOOST[r] ? Infinity : 0;
    // At RCL 8 one upgrader of 15 WORK takes 450 a life: the rest of the upgrade boost its
    // labs make goes out to the others.
    if (st.rcl >= 8 && UPGRADE_BOOSTS.indexOf(r) >= 0 && roomProduct(r)) {
        // (Seven rooms sat on 24,000 units, 3,000 to 3,600 each, while two thirds of the crew upgraded without.)
        if (CFG.boostStay && require('praise').crewWaits()) return CFG.boostStay;
        return r === 'GH' && crewMore() && !boostShort() ? CFG.supply : CFG.supplyLow;
    }
    return labTree()[r] || (st.labs.length >= 3 && breakable(r)) ? CFG.supply * 2 : 0;
}

/**
 * Energy in this room's terminal that a nuker may have: all but config.nuker.fundKeep, which
 * pays for what the terminal sends. (Haulers leave a terminal's 40k alone, so it lies idle.)
 */
function terminalSpare(st) {
    return st.terminal ? Math.max(0, (st.terminal.store[RESOURCE_ENERGY] || 0) - NUKE.fundKeep) : 0;
}

/**
 * What a room can pay for a nuker with: the energy in its storage and in its terminal
 * (but for fundKeep). W46N29 had 64k and 136k on 2026-12-07 and waited for 150k in the
 * storage alone, which its income never brought.
 */
function nukerFunds(st) {
    return amount(st.storage, RESOURCE_ENERGY) + terminalSpare(st);
}

/** The construction site of this room's nuker while it is being built. */
function nukerSite(st) {
    for (let i = 0; i < st.sites.length; i++) if (st.sites[i].structureType === STRUCTURE_NUKER) return st.sites[i];
    return null;
}

/**
 * Does this room build and load a nuker: every room at RCL8 with config.nuker.rooms 'all',
 * otherwise the hub and a room that has one already. A nuker costs 400k energy and 5000 G
 * that its controller and the upgrade boost of the rooms below 8 would otherwise get.
 */
function nukerRoom(st) {
    if (!NUKE.enabled) return false;
    return NUKE.rooms === 'all' || isHub(st.name) || !!st.nuker;
}

/**
 * What this room's nuker still lacks of a resource (energy or G); 0 without a nuker.
 * One that is being built lacks all its ghodium already: it is kept, made and sent
 * while the workers build, so it is there when the nuker stands.
 */
function nukerNeed(st, r) {
    if (!nukerRoom(st) || (r !== RESOURCE_ENERGY && r !== RESOURCE_GHODIUM)) return 0;
    const n = st.nuker;
    if (!n) return r === RESOURCE_GHODIUM && nukerSite(st) ? NUKER_GHODIUM_CAPACITY : 0;
    return Math.max(0, n.store.getFreeCapacity(r) || 0);
}

/** Energy this room's nuker still waits for beyond what the room can load into it now. */
function nukerLack(st) {
    const need = nukerNeed(st, RESOURCE_ENERGY);
    if (need <= 0) return 0;
    return Math.max(0, need - terminalSpare(st) - Math.max(0, amount(st.storage, RESOURCE_ENERGY) - NUKE.fillAbove));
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
    if (netOn() && NET_SET[r]) return false;
    // Ghodium for the room's own nuker stays, and what its labs work with.
    if (stock(st, r) <= nukerNeed(st, r) + labKeep(st, r)) return false;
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
    if (stor && walled(st)) return (!from || stor.id !== from.id) && stor.store.getFreeCapacity(r) >= 1 ? stor : null;
    const termRoom = term && nonEnergy(term.store) < CFG.terminalMax;
    if (termRoom && !isHub(st.name) && (shippable(st, r) || !stor)) list.push(term);
    // What the labs of the network make waits in the terminal for the room that asks for it.
    else if (termRoom && stor && netOn() && NET_SET[r]) list.push(term);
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

/**
 * What the labs make: in the hub ghodium and the upgrade boost first (upgradeGoals), then
 * war boosts at the armory, else Memory.empire.labGoals, else config; in any other room the
 * upgrade boost (roomGoals).
 */
function labGoals(st) {
    if (!isHub(st.name)) return roomGoals(st);
    const a = armory(st);
    const goals = upgradeGoals().concat(crewMore() ? [{ res: 'GH', keep: CFG.hubCap }] : [], a ? (a.goals || CFG.armoryGoals)
        : (Memory.empire && Array.isArray(Memory.empire.labGoals)) ? Memory.empire.labGoals : CFG.goals);
    // Nukers that lack ghodium: it is made first.
    const g = reserved(st, RESOURCE_GHODIUM);
    return g > 0 ? [{ res: RESOURCE_GHODIUM, keep: g }].concat(goals) : goals;
}

/**
 * The strongest boost for a body part that the room has at least 300 of.
 * `key`: what it has to do, when that is not the part's usual effect (EFFECT).
 * What a chemist is carrying counts: with 300 to 699 in the room it took 400 of them for the
 * lab, the room then "held" under 300, the next plan (planLabs, every 10 ticks) had no lab for
 * the boost, and the load went in and came out again a tick later, round after round (W49N26
 * on 2026-12-29: 549 GH2O in the storage and no upgrader boosted for 1,850 ticks; 70 such loads
 * in 14 rooms in 3,000 ticks).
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
        if (strength > bestV && avail(st, r) + inHand(st, r) >= 300) {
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

/**
 * A compound of config.industry.reverse that the room holds and that breaks into `r` (and
 * its partner): a reverse job (`rev`: the labs in range of the two reagent labs break it,
 * the reagent labs collect what comes out), or null. Never one on `path`, the compounds the
 * reaction is on the way to making. The first of the list that the room has enough of.
 */
function unlock(st, r, path) {
    const list = CFG.reverse;
    if (!Array.isArray(list)) return null;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        const rc = RECIPE[c];
        if (!rc || path[c] || (rc[0] !== r && rc[1] !== r)) continue;
        // Three batches at once: the reagent labs take 3000 each, and every new job costs
        // the chemist a round of loading.
        const n = Math.min(avail(st, c) - reserved(st, c), CFG.labBatch * 3);
        // What can also be made from its reagents (ghodium out of GO) is broken up a batch at a
        // time: 345 GO held the hub's ten labs for the round of loading a run of 3000 takes.
        if (n >= (RECIPE[r] ? CFG.labBatch : CFG.labMin)) return { p: c, a: rc[0], b: rc[1], left: n - n % LAB_REACTION_AMOUNT, rev: true };
    }
    return null;
}

/**
 * Units of `r` made in one run: what the labs that react turn out in config.industry.labRun
 * ticks, labBatch at least and a lab's fill (3000) at most. Every change of job costs the
 * chemist a round of the labs in which nothing reacts: on 2026-12-23 the hub's ten labs made
 * ghodium in runs of 1000 (125 ticks of reacting) and stood still for 760 of 1500 ticks while
 * they were emptied and loaded. A lab room's three labs take 1000 ticks over 1000 GH2O: there
 * a run stays at labBatch.
 */
function batch(st, r) {
    const lm = st.mem.labs;
    const labs = Math.max(1, ((lm && lm.n) || st.labs.length) - 2);
    const run = Math.floor(labs * LAB_REACTION_AMOUNT * (CFG.labRun || 0) / (REACTION_TIME[r] || 10));
    return Math.min(LAB_MINERAL_CAPACITY, Math.max(CFG.labBatch, run));
}

/**
 * A reaction that can run now on the way to `r`: r itself, a compound broken up that gives
 * r (GO for ghodium: one step instead of three, and no zynthium), or the same for the
 * reagent that is missing. A base mineral comes only out of a compound (unlock).
 */
function resolve(st, r, depth, path) {
    path = path || {};
    const rc = RECIPE[r];
    if (!rc) return depth > 0 ? unlock(st, r, path) : null;
    if (depth > 4) return null;
    // Ghodium kept for nukers is no reagent.
    const a = avail(st, rc[0]) - reserved(st, rc[0]);
    const b = avail(st, rc[1]) - reserved(st, rc[1]);
    if (a >= CFG.labMin && b >= CFG.labMin) {
        const n = Math.min(a, b, batch(st, r));
        return { p: r, a: rc[0], b: rc[1], left: n - n % LAB_REACTION_AMOUNT };
    }
    const on = Object.assign({}, path, { [r]: true });
    return unlock(st, r, on) || (a < CFG.labMin && resolve(st, rc[0], depth + 1, on)) ||
        (b < CFG.labMin && resolve(st, rc[1], depth + 1, on)) || null;
}

/**
 * Next reaction: the first goal the room is short of and can work toward (`g`: its place
 * in labGoals). `before`: only goals ahead of that place.
 */
function pickJob(st, before) {
    const goals = labGoals(st);
    const end = before === undefined ? goals.length : Math.min(before, goals.length);
    for (let i = 0; i < end; i++) {
        const g = goals[i];
        if (!g || !RECIPE[g.res]) continue;
        const crew = (crewMore() ? g.res === 'GH' : UPGRADE_BOOSTS.indexOf(g.res) >= 0) && require('praise').lacksBoost();
        if (avail(st, g.res) >= (crew ? Math.max(g.keep, CFG.crewKeep) : g.keep)) continue;
        if (UPGRADE_BOOSTS.indexOf(g.res) >= 0 && ((util.heap.stockTotals || {})[g.res] || 0) >= CFG.boostMax) continue;
        const job = resolve(st, g.res, 0);
        if (job) {
            job.g = i;
            return job;
        }
    }
    return null;
}

/** How many of the hub's labGoals come first (nukers' ghodium, upgradeGoals): their jobs cut in on any other. */
function firstGoals(st) {
    return (reserved(st, RESOURCE_GHODIUM) > 0 ? 1 : 0) + upgradeGoals().length;
}

/* ------------------------------------------------------------------ */
/* The lab network (config.industry.net)                                */
/* ------------------------------------------------------------------ */

const NET = CFG.net || {};
// What the network's rooms make and hand on from room to room (never sent to the hub first).
const NET_SET = {};
for (let i = 0; i < (NET.goals || []).length; i++) NET_SET[NET.goals[i].res] = true;
// What the hub keeps some of in its terminal, ready to go out: all of that, the base minerals and what is broken up for them.
const STAGED = Object.assign({}, NET_SET);
for (let i = 0; i < (NET.baseList || []).length; i++) STAGED[NET.baseList[i]] = true;
for (let i = 0; i < (CFG.reverse || []).length; i++) STAGED[CFG.reverse[i]] = true;

function netOn() {
    return !!(CFG.enabled && NET.enabled && CFG.roomLabs > 0 && hubName());
}

/** A room whose labs work for the network: a lab room or the hub (not while its labs hold war boosts). */
function netRoom(st) {
    if (!netOn() || st.labs.length < 3 || !st.terminal) return false;
    if (isHub(st.name)) return !(Memory.war && Memory.war.boost);
    return labRoom(st);
}

/** Units of `r` a run or an order takes. */
function takes(j, r) {
    if (!j) return 0;
    const n = j.left != null ? j.left : j.n;
    if (!(n > 0)) return 0;
    return (j.rev ? j.p === r : j.a === r || j.b === r) ? n : 0;
}

function inLabs(st, r) {
    let n = 0;
    for (let i = 0; i < st.labs.length; i++) n += st.labs[i].store[r] || 0;
    return n;
}

/** The upgrade boost a room keeps for its own upgraders: of the strongest it holds. */
function netBoostKeep(st, r) {
    if (UPGRADE_BOOSTS.indexOf(r) < 0 || !st.labs.length || logistics.isDonor(st) && st.rcl < 8) return 0;
    const crew = require('praise').boostKeep(st.name);
    for (let i = 0; i < UPGRADE_BOOSTS.length; i++) {
        if (avail(st, UPGRADE_BOOSTS[i]) < 300) continue;
        return UPGRADE_BOOSTS[i] === r ? crew || (st.rcl === 8 ? NET.boostTo8 : NET.boostTo) : 0;
    }
    return 0;
}

/** Of `r`, what the room's run, its next order and its upgraders need from its stores. */
function netKeep(st, r) {
    const lm = st.mem.labs;
    const labs = inLabs(st, r);
    if (NET.chain && !isHub(st.name)) {
        // Its base minerals and what it has made of them stay; the upgrade boost beyond its own needs goes out.
        if (NET.baseList.indexOf(r) !== -1) return Math.max(0, chainStock(r) - labs);
        if (NET_SET[r] && r !== 'GH2O' && r !== 'GH') return Infinity;
        if (r === 'GH' && covered()) return Infinity;
    }
    return Math.max(0, takes(lm && lm.job, r) + takes(lm && lm.order, r) + netBoostKeep(st, r) - labs);
}

function netSpare(st, r) {
    return stock(st, r) - reserved(st, r) - (netOn() && st.labs.length && (labRoom(st) || isHub(st.name) || boostRoom(st)) ? netKeep(st, r) : 0);
}

/** Ticks the run that is on still takes. */
function runTicks(st) {
    const lm = st.mem.labs;
    if (!lm || !lm.job || !(lm.job.left > 0)) return 0;
    const out = Math.max(1, st.labs.length - (st.labs.length >= 4 ? 3 : 2));
    return Math.ceil(lm.job.left / (out * LAB_REACTION_AMOUNT)) * (REACTION_TIME[lm.job.p] || 10);
}

/**
 * Every 20 ticks: each room of the network whose run ends within net.ahead ticks gets the next
 * one (Memory.rooms[r].labs.order): the product the empire is shortest of (net.goals, what is in
 * the making counted) that its reagents are there for, or a compound of config.industry.reverse
 * that is broken up for a base mineral there is less than net.base of. The reagents travel while
 * the labs are still at the run before.
 */
/** Base minerals a room of the network runs its chain on, and how much of each it keeps (net.chain). */
function chainStock(r) {
    return r === RESOURCE_HYDROGEN ? NET.chainBase * 2 : NET.chainBase;
}

/**
 * The boost the hub makes for sale (config.industry.net.shop), or null: what one of them brings buys the base minerals of
 * two to five GH2O, and minerals are what the labs of the empire stand still for.
 */
function shopGood() {
    const s = NET.shop;
    if (!netOn() || !NET.chain || !s || !s.res || (Memory.empire && Memory.empire.shop === false)) return null;
    return s.res;
}

/** Is there boost enough for everybody (then GH is made into GH2O, before that it goes on the upgraders as it is)? */
function covered() {
    const t = util.heap.stockTotals || {};
    return (t.GH || 0) + (t.GH2O || 0) + (t.XGH2O || 0) >= NET.cover;
}

/**
 * The next run of a room that makes the upgrade boost from base minerals on its own (net.chain):
 * the furthest step it has the reagents for, the pieces of the next one otherwise. No step waits for
 * another room; only base minerals travel, and those are ordered long before they are needed.
 */
function chainJob(st) {
    const has = r => avail(st, r) + inHand(st, r) - (r === 'GH' || r === 'GH2O' ? netBoostKeep(st, r) : 0);
    const run = NET.chainRun;
    const make = (p, n) => {
        const rc = RECIPE[p];
        const k = Math.min(n, has(rc[0]), has(rc[1]));
        return k >= NET.chainMin ? { p, a: rc[0], b: rc[1], left: k - k % LAB_REACTION_AMOUNT } : null;
    };
    const good = isHub(st.name) ? shopGood() : null;
    const rich = covered() || !!good;
    let j = null;
    if (good && avail(st, good) < NET.shop.keep) j = make(good, run);
    if (!j && rich) j = make('GH2O', 3000);
    if (!j && has('GH') < run * 2) j = make('GH', run);
    if (!j && rich && has('OH') < run && has('GH') >= NET.chainMin) j = make('OH', run);
    if (!j && has('G') < run) j = make('G', run);
    if (!j) {
        const first = has('ZK') <= has('UL') ? ['ZK', 'UL'] : ['UL', 'ZK'];
        for (let i = 0; i < 2 && !j; i++) if (has(first[i]) < run) j = make(first[i], run);
    }
    if (!j && has('OH') < run * 2) j = make('OH', run);
    if (j) return j;
    // Nothing to make: a compound is broken up for the base mineral the empire is shortest of.
    const t = util.heap.stockTotals || {};
    let bestV = 1;
    for (let i = 0; i < NET.baseList.length; i++) {
        const b = NET.baseList[i];
        const v = (t[b] || 0) / NET.base;
        if (v >= bestV) continue;
        for (let k = 0; k < CFG.reverse.length; k++) {
            const x = CFG.reverse[k];
            const rc = RECIPE[x];
            if (!rc || NET_SET[x] || (rc[0] !== b && rc[1] !== b) || has(x) < NET.min) continue;
            const n = Math.min(NET.run, has(x));
            j = { p: x, a: rc[0], b: rc[1], left: n - n % LAB_REACTION_AMOUNT, rev: true };
            bestV = v;
        }
    }
    return j;
}

function netPlan(states) {
    const rooms = states.filter(netRoom);
    if (!rooms.length) return;
    if (NET.chain) {
        // Base minerals each room is short of (labs.base), sent by netSupply.
        for (let i = 0; i < rooms.length; i++) {
            const st = rooms[i];
            const lm = st.mem.labs;
            if (!lm) continue;
            delete lm.order;
            lm.base = {};
            if (isHub(st.name)) continue;
            for (let k = 0; k < NET.baseList.length; k++) {
                const r = NET.baseList[k];
                const want = chainStock(r);
                const have = avail(st, r) + inHand(st, r);
                if (have < want * 0.6) lm.base[r] = want - have;
            }
        }
        return;
    }
    const phys = {};
    const proj = Object.assign({}, util.heap.stockTotals);
    const all = {};
    for (const r in proj) all[r] = true;
    for (let i = 0; i < states.length; i++) {
        if (!states[i].terminal || !states[i].storageActive) continue;
        for (const r in all) {
            const n = netSpare(states[i], r);
            if (n >= TERMINAL_MIN_SEND) phys[r] = (phys[r] || 0) + n;
        }
    }
    const book = j => {
        const n = j.left != null ? j.left : j.n;
        if (!(n > 0)) return;
        const k = j.rev ? -1 : 1;
        proj[j.p] = (proj[j.p] || 0) + k * n;
        proj[j.a] = (proj[j.a] || 0) - k * n;
        proj[j.b] = (proj[j.b] || 0) - k * n;
    };
    for (let i = 0; i < rooms.length; i++) {
        const lm = rooms[i].mem.labs;
        if (lm && lm.job) book(lm.job);
        if (lm && lm.order) {
            book(lm.order);
            const o = lm.order;
            const list = o.rev ? [o.p] : [o.a, o.b];
            for (let k = 0; k < list.length; k++) phys[list[k]] = (phys[list[k]] || 0) - orderLack(rooms[i], o, list[k]);
        }
    }
    for (let i = 0; i < rooms.length; i++) {
        const st = rooms[i];
        const lm = st.mem.labs;
        if (!lm || !lm.a || !lm.b || lm.order || runTicks(st) > NET.ahead) continue;
        const o = netPick(phys, proj);
        if (!o) break;
        o.t = Game.time;
        lm.order = o;
        book(o);
        if (o.rev) phys[o.p] -= o.n;
        else {
            phys[o.a] -= o.n;
            phys[o.b] -= o.n;
        }
    }
}

/** Units of a reagent an order still waits for (what is in the room for it already counted). */
function orderLack(st, o, r) {
    return Math.max(0, o.n - Math.max(0, avail(st, r) + inHand(st, r) - takes(st.mem.labs.job, r) - netBoostKeep(st, r)));
}

function netPick(phys, proj) {
    let best = null;
    let bestV = 1;
    for (let i = 0; i < NET.goals.length; i++) {
        const g = NET.goals[i];
        const rc = RECIPE[g.res];
        if (!rc) continue;
        const v = Math.max(0, proj[g.res] || 0) / g.keep;
        if (v >= bestV) continue;
        const n = Math.min(NET.run, phys[rc[0]] || 0, phys[rc[1]] || 0);
        if (n < NET.min) continue;
        best = { p: g.res, a: rc[0], b: rc[1], n: n - n % LAB_REACTION_AMOUNT };
        bestV = v;
    }
    const base = NET.baseList;
    for (let i = 0; i < base.length; i++) {
        const v = Math.max(0, proj[base[i]] || 0) / NET.base;
        if (v >= bestV) continue;
        let c = null;
        for (let j = 0; j < CFG.reverse.length; j++) {
            const x = CFG.reverse[j];
            const rc = RECIPE[x];
            if (!rc || NET_SET[x] || (rc[0] !== base[i] && rc[1] !== base[i])) continue;
            if ((phys[x] || 0) >= NET.min && (!c || phys[x] > phys[c])) c = x;
        }
        if (!c) continue;
        const n = Math.min(NET.run, phys[c]);
        best = { p: c, a: RECIPE[c][0], b: RECIPE[c][1], n: n - n % LAB_REACTION_AMOUNT, rev: true };
        bestV = v;
    }
    return best;
}

/** Does an upgrader of this room need its boost now or within the time a lab takes to be loaded? */
function boostDue(st) {
    const list = st.creeps.upgrader || [];
    if (!list.length) return true;
    if (require('praise').boostKeep(st.name)) return true;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c.spawning || c.ticksToLive < NET.boostAhead) return true;
        if (!c.memory.boosted && c.ticksToLive > 1000) return true;
        if (NET.boostLate && c.ticksToLive > CFG.boostAgainTtl + 100 && openWork(c) >= 5 && UPGRADE_BOOSTS.some(r => avail(st, r) + inLabs(st, r) >= 300)) return true;
    }
    return false;
}

/** WORK parts of a creep that carry no boost. */
function openWork(c) {
    let n = 0;
    for (let i = 0; i < c.body.length; i++) if (c.body[i].type === WORK && !c.body[i].boost) n++;
    return n;
}

/** The run that starts now: the room's order once its reagents are there (or what has come of them after net.patience ticks). */
function netJob(st, lm) {
    if (NET.chain) return chainJob(st);
    const o = lm.order;
    if (!o) return null;
    const has = r => avail(st, r) + inHand(st, r) - netBoostKeep(st, r);
    const got = o.rev ? has(o.p) : Math.min(has(o.a), has(o.b));
    const age = Game.time - o.t;
    if (got < o.n * 0.95 && !(age > NET.patience && got >= NET.min / 2)) {
        if (age > NET.drop) delete lm.order;
        return null;
    }
    delete lm.order;
    const n = Math.min(o.n, got);
    const job = { p: o.p, a: o.a, b: o.b, left: n - n % LAB_REACTION_AMOUNT };
    if (o.rev) job.rev = true;
    return job;
}

/** The reagents of the orders travel: from the nearest room whose terminal holds them, else they are put into the terminal of the one with the most. */
function netSupply(states, stage, log) {
    if (!netOn()) return;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        const lm = st.mem.labs;
        const o = lm && lm.order;
        const base = NET.chain && lm && lm.base;
        if ((!o && !base) || !netRoom(st) || st.terminal.store.getFreeCapacity() < 20000) continue;
        const list = base ? Object.keys(base).sort((a, b) => avail(st, a) - avail(st, b)) : o.rev ? [o.p] : [o.a, o.b];
        for (let k = 0; k < list.length; k++) {
            const r = list[k];
            let need = base ? base[r] : orderLack(st, o, r);
            if (need < TERMINAL_MIN_SEND) continue;
            const givers = states.filter(d => d !== st && d.terminal && d.storageActive && util.linked(d.name, st.name) && netSpare(d, r) >= TERMINAL_MIN_SEND);
            givers.sort((a, b) => util.roomDistance(a.name, st.name) - util.roomDistance(b.name, st.name));
            for (let j = 0; j < givers.length && need >= TERMINAL_MIN_SEND; j++) {
                const d = givers[j];
                if (d.terminal.cooldown || logistics.terminalUsed(d.terminal)) continue;
                let n = Math.min(need, d.terminal.store[r] || 0, netSpare(d, r), CFG.batch);
                if (n < Math.min(need, 500)) continue;
                const energy = d.terminal.store[RESOURCE_ENERGY] || 0;
                const cost = Game.market.calcTransactionCost(n, d.name, st.name);
                if (cost > energy) n = Math.floor(n * energy / cost);
                if (n < TERMINAL_MIN_SEND || d.terminal.send(r, n, st.name) !== OK) continue;
                logistics.useTerminal(d.terminal);
                const key = d.name + '>' + st.name + ' ' + r;
                log[key] = (log[key] || 0) + n;
                need -= n;
                if (base) base[r] = need;
            }
            if (need < TERMINAL_MIN_SEND) continue;
            // Put ready where the most of it lies in a storage.
            givers.sort((a, b) => amount(b.storage, r) - amount(a.storage, r));
            for (let j = 0; j < givers.length && need >= TERMINAL_MIN_SEND; j++) {
                const d = givers[j];
                const s = stage[d.name] || (stage[d.name] = {});
                const n = Math.min(need, netSpare(d, r) - (s[r] || 0));
                if (n < TERMINAL_MIN_SEND) continue;
                s[r] = (s[r] || 0) + n;
                need -= n;
            }
        }
    }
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
    // War boosts are the hub's business: the labs of the other rooms go on with theirs.
    const war = !!(Memory.war && Memory.war.boost) && isHub(st.name);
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
        // Done, or a reagent (the compound that is broken up) ran out half way. What a chemist
        // has in its hands has not run out: the hub's carried all the ZK there was (675) to the
        // labs forty tiles off, the job was dropped on the way and the ZK carried back.
        const left = r => avail(st, r) + inHand(st, r);
        // (Fewer than five units in a lab react with nothing: W47N24's six labs stood still for good over 2 and 4 units of ZH.)
        const crumbs = r => labs.reduce((n, l) => n + (l.mineralType === r ? l.store[r] % LAB_REACTION_AMOUNT : 0), 0);
        if (job && (job.left <= 0 || (job.rev ? left(job.p) - crumbs(job.p) < LAB_REACTION_AMOUNT
            : left(job.a) < LAB_REACTION_AMOUNT || left(job.b) < LAB_REACTION_AMOUNT))) job = null;
        // In the hub ghodium and the upgrade boost cut in on anything else (an XGHO2 job of
        // 150 ticks a run would hold the labs for thousands of ticks): the other job is dropped
        // and its reagents go back to the storage.
        const net = netRoom(st);
        if (job && A && B && !net && isHub(st.name) && !(job.g < firstGoals(st))) {
            const first = pickJob(st, firstGoals(st));
            if (first) job = null;
        }
        const few = labs.length < 6 && walled(st);
        if (few) job = null;
        if (!job && A && B && !few) {
            job = net ? netJob(st, lm) : pickJob(st);
            if (job) util.log(st.name + ': labs ' + (job.rev ? 'break ' + job.left + ' ' + job.p + ' into ' + job.a + ' + ' + job.b
                : 'make ' + job.left + ' ' + job.p + ' from ' + job.a + ' + ' + job.b));
        }
        // Either way round works in the game: the reagent labs keep what they hold already. Looked
        // at on every plan, as a compound broken up into two empty labs puts its reagents in the
        // order the game picks (GO: O into the first lab); otherwise the chemist carries them
        // back out as the wrong ones, ten units at a time, and never gets to anything else.
        if (job && A && B && (A.mineralType === job.b || B.mineralType === job.a)) {
            const t = job.a;
            job.a = job.b;
            job.b = t;
        }
        lm.job = job;
        const ready = readyLabs(st, labs, lm);
        // A room that gives to the upgrade focus hardly upgrades: its boost goes there (supplyLabs).
        // At RCL 8 the controller takes 15 energy a tick and no more: the boost is the only
        // thing that adds to it there (27 points a tick with GH2O, 40 for every unit of it
        // against some 30 in a room below 8, whose upgraders stand idle part of the time).
        const shut = require('praise').boostLabs(st.name) > 0;
        const up = logistics.isDonor(st) ? null : shut ? crewBoost(st) : bestBoost(st, WORK, null);
        // (With the network on the lab that keeps the boost stays set aside while a weaker one is made.)
        const makesBoost = !!(job && BOOSTS[WORK][job.p] && BOOSTS[WORK][job.p].upgradeController) &&
            (!net || !up || BOOSTS[WORK][job.p].upgradeController >= BOOSTS[WORK][up].upgradeController);
        // While the crew of the cycling room lacks boost the labs that make it are emptied for it: one lab boosts the room's own upgrader.
        const freed = makesBoost && config.praise.crewByDose && labs.length >= 5 && !require('praise').isPraise(st.name) && require('praise').lacksBoost();
        // A lab to keep the upgrade boost in: one that is not reacting (with four or more labs one is set aside).
        let spare = null;
        for (let i = labs.length - 1; i >= 0 && !spare; i--) {
            const lab = labs[i];
            if (lab.id === lm.a || lab.id === lm.b || ready[lab.id]) continue;
            const reacts = job && A && B && lab.pos.inRangeTo(A, 2) && lab.pos.inRangeTo(B, 2);
            if (!reacts || (labs.length >= 4 && (!makesBoost || freed) && (!net || boostDue(st))) ||
                (net && up && labs.length >= (NET.spareAt || 4) && labs.length < 4 && !makesBoost && boostDue(st))) spare = lab.id;
        }
        const held = roleLabs(st, labs.filter(l => !ready[l.id]), lm, job, spare, A, B);
        // The crew of the cycling room takes 1200 units each, one after the other: more labs hold it.
        const crewLabs = up ? require('praise').boostLabs(st.name) : 0;
        const loaded = {};
        for (let i = labs.length - 1, k = 0; i >= 0 && k < crewLabs; i--) {
            if ((!few && (labs[i].id === lm.a || labs[i].id === lm.b)) || ready[labs[i].id] || held[labs[i].id]) continue;
            loaded[labs[i].id] = true;
            k++;
        }
        // A compound being broken up is shared out among the labs that break it.
        let fill = 0;
        if (job && job.rev) {
            const n = labs.filter(l => l.id !== lm.a && l.id !== lm.b && !ready[l.id] && l.id !== spare && !held[l.id] &&
                l.pos.inRangeTo(A, 2) && l.pos.inRangeTo(B, 2)).length;
            fill = Math.min(500, Math.max(100, Math.ceil(job.left / Math.max(1, n) / LAB_REACTION_AMOUNT) * LAB_REACTION_AMOUNT));
        }
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (ready[lab.id]) {
                // Same load as in war (planLabs above), so nothing is moved when the war starts.
                want[lab.id] = { r: ready[lab.id], fill: LAB_MINERAL_CAPACITY, low: LAB_MINERAL_CAPACITY * 2 / 3, energy: LAB_ENERGY_CAPACITY, eLow: LAB_ENERGY_CAPACITY * 2 / 3 };
            } else if (job && (lab.id === lm.a || lab.id === lm.b)) {
                const r = lab.id === lm.a ? job.a : job.b;
                // A reagent lab is kept well filled: eight labs take 8 a tick out of it, and the
                // chemist has other errands (300 left were 37 ticks to come back in).
                // (`job`: no more than the run still needs, counted when the load is fetched.)
                want[lab.id] = job.rev ? { r, out: 1500 }
                    : { r, fill: Math.min(job.left, LAB_MINERAL_CAPACITY), low: Math.min(job.left, CFG.reagentLow), job: true };
            } else if (loaded[lab.id]) {
                // (A lab that holds a dose of something else keeps it until it is used up.)
                const own = shut && ['XGH2O', 'GH2O', 'GH'].indexOf(lab.mineralType) !== -1 && lab.store[lab.mineralType] >= (require('praise').isPraise(st.name) && st.rcl >= 7 ? 1200 : 900) ? lab.mineralType : up;
                want[lab.id] = { r: own, fill: LAB_MINERAL_CAPACITY, low: 2000, energy: LAB_ENERGY_CAPACITY, eLow: 1400, crew: true };
            } else if (lab.id === spare) {
                // The focus room boosts 29 WORK at a time (870 units, 580 energy): a fuller lab.
                // Elsewhere one upgrader of 20 WORK (600 units, 400 energy) finds a full load.
                if (up) {
                    want[lab.id] = logistics.isFocus(st.name) ? { r: up, fill: 2400, low: 900, energy: 2000 }
                        : { r: up, fill: 1200, low: 600, energy: 800, eLow: 400 };
                }
            } else if (held[lab.id]) {
                // 32 CARRY take 960 units and 640 energy.
                want[lab.id] = { r: held[lab.id], fill: 2400, low: 1000, energy: 2000 };
            } else if (job && lab.pos.inRangeTo(A, 2) && lab.pos.inRangeTo(B, 2)) {
                // `run`: the lab that reacts (or breaks the compound up), which the operator powers.
                want[lab.id] = job.rev ? { r: job.p, fill, low: fill / 5, run: true }
                    : freed ? { r: job.p, out: 500, keep: 0, energy: 0, run: true }
                    : { r: job.p, out: 1500, keep: makesBoost ? 600 : 0, energy: makesBoost ? 1000 : 0, run: true };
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

/**
 * Is this lab's cooldown one the run waits for (react, reverse: they sleep until the first lab
 * has cooled down)? Only one that a reaction of the run could have left. A lab that took a
 * boost off (unboostCreep) cools for thousands of ticks, and the labs slept that long when on
 * the tick this was decided no other lab could react yet (W49N25 on 2026-12-29: G and H loaded,
 * the three other labs still holding the GH2O of the run before, the fourth 1,757 ticks from
 * cool; nothing reacted until then, with 803 GH2O in the storage that no lab offered).
 */
function napFor(lab, job) {
    return lab.cooldown <= (REACTION_TIME[job.p] || 5);
}

let longestReaction = 0;

function react(st) {
    const lm = st.mem.labs;
    if (!lm || lm.mode !== 'react' || !lm.job || lm.job.left <= 0) return;
    // No sleep is longer than a reaction takes (napFor). One that is was set before that rule,
    // for a lab that had taken a boost off: the room does not sleep it out.
    if (!longestReaction) for (const r in REACTION_TIME) longestReaction = Math.max(longestReaction, REACTION_TIME[r]);
    if (lm.wake > Game.time + longestReaction) lm.wake = 0;
    if (lm.wake > Game.time) return;
    const job = lm.job;
    const A = Game.getObjectById(lm.a);
    const B = Game.getObjectById(lm.b);
    if (!A || !B) return;
    if (job.rev) {
        reverse(st, lm, job, A, B);
        return;
    }
    let a = A.store[job.a] || 0;
    let b = B.store[job.b] || 0;
    if (a < LAB_REACTION_AMOUNT || b < LAB_REACTION_AMOUNT) return;
    const want = util.roomHeap(st.name).labWant || {};
    let cooling = 0;
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        const w = want[lab.id];
        if (!w || !w.run || w.r !== job.p) continue;
        if (lab.cooldown) {
            if (napFor(lab, job)) cooling = cooling ? Math.min(cooling, lab.cooldown) : lab.cooldown;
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
 * A reverse job: every lab that holds the compound breaks a batch of it into the two reagent
 * labs (either one may take either reagent), while both have room for it.
 */
function reverse(st, lm, job, A, B) {
    const want = util.roomHeap(st.name).labWant || {};
    const room = lab => {
        const m = lab.mineralType;
        if (!m) return LAB_MINERAL_CAPACITY;
        return m === job.a || m === job.b ? LAB_MINERAL_CAPACITY - (lab.store[m] || 0) : 0;
    };
    let ra = room(A);
    let rb = room(B);
    let cooling = 0;
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        const w = want[lab.id];
        if (!w || !w.run || w.r !== job.p || lab.mineralType !== job.p) continue;
        if (lab.cooldown) {
            if (napFor(lab, job)) cooling = cooling ? Math.min(cooling, lab.cooldown) : lab.cooldown;
            continue;
        }
        if ((lab.store[job.p] || 0) < LAB_REACTION_AMOUNT) continue;
        if (ra < LAB_REACTION_AMOUNT || rb < LAB_REACTION_AMOUNT || job.left <= 0) break;
        if (lab.reverseReaction(A, B) === OK) {
            job.left -= LAB_REACTION_AMOUNT;
            ra -= LAB_REACTION_AMOUNT;
            rb -= LAB_REACTION_AMOUNT;
            cooling = cooling ? Math.min(cooling, REACTION_TIME[job.p]) : REACTION_TIME[job.p];
        }
    }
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

/**
 * A lab that takes this creep's boosts off (unboostCreep), or null when none can spare the time.
 * Half of what the boosts took falls out; the lab then cools down for as long as making that
 * much takes (GH2O: 180 ticks a part), and a cooling lab neither reacts nor takes boosts off.
 * It still boosts, and a reaction still draws its reagents from it. So the cooldown goes where
 * it costs nothing: the two reagent labs first (they never react), then any other lab the plan
 * does not react in (the one that keeps the boost ready, loaded war labs, a lab out of reach
 * of the reagent labs), then (config.industry.unboostLabs 'idle') a lab that reacts, while the
 * room has nothing to react. The lab is kept for the creep while it asks (two upgraders of a
 * room often end together). `eta`: ticks until the creep is there; a cooldown that is over by
 * then is no obstacle.
 */
function unboostLab(creep, st, eta) {
    if (!CFG.unboost) return null;
    const lm = st.mem.labs;
    const want = util.roomHeap(st.name).labWant;
    if (!lm || !want) return null;
    const rh = util.roomHeap(st.name);
    const held = rh.unboost || (rh.unboost = {});
    const out = leaving(st);
    const A = Game.getObjectById(lm.a);
    const B = Game.getObjectById(lm.b);
    const any = CFG.unboostLabs === 'any';
    const idle = any || CFG.unboostLabs === 'idle';
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        if (lab === out || (lab.cooldown || 0) > (eta || 0)) continue;
        const h = held[lab.id];
        if (h && h.n !== creep.name && Game.time - h.t <= 2 && Game.creeps[h.n]) continue;
        const w = want[lab.id];
        let tier;
        if (lab.id === lm.a || lab.id === lm.b) tier = 0;
        else if ((w && !w.run) || !(A && B && lab.pos.inRangeTo(A, 2) && lab.pos.inRangeTo(B, 2))) tier = 1;
        else if (idle && !lm.job && lm.mode === 'react') tier = 2;
        else if (any) tier = 3;
        else continue;
        const d = creep.pos.roomName === lab.pos.roomName ? creep.pos.getRangeTo(lab) : 100;
        // (The lab it was given before, as long as that is still as good as any.)
        const score = tier * 1000 + d - (h && h.n === creep.name ? 0.5 : 0);
        if (score < bestScore) {
            bestScore = score;
            best = lab;
        }
    }
    for (const id in held) if (held[id].n === creep.name || Game.time - held[id].t > 2) delete held[id];
    if (best) held[best.id] = { n: creep.name, t: Game.time };
    return best;
}

/** A creep's boosts were taken off: logged, and counted for the summary line (status). */
function unboosted(creep, st) {
    let parts = 0;
    for (let i = 0; i < creep.body.length; i++) if (creep.body[i].boost) parts++;
    const e = Memory.empire || (Memory.empire = {});
    const u = e.unboosted || (e.unboosted = { creeps: 0, parts: 0 });
    u.creeps++;
    u.parts += parts;
    util.log(st.name + ': ' + creep.name + ' gives the boost of ' + parts + ' parts back (' + parts * LAB_UNBOOST_MINERAL + ' units)');
}

/** For the summary line: creeps that gave their boost back so far, and the units that came out of them. */
function status() {
    const u = Memory.empire && Memory.empire.unboosted;
    return u && u.creeps ? ' unboosted=' + u.creeps + '/' + u.parts * LAB_UNBOOST_MINERAL : '';
}

/**
 * Where a creep puts a boost it got back from a lab: the nearest lab the plan boosts with that
 * compound, with room for the load (the next upgrader takes it from there), else where the
 * room keeps the compound (terminal or storage).
 */
function boostStore(creep, st, r, n) {
    const want = util.roomHeap(st.name).labWant || {};
    let best = null;
    let bestD = Infinity;
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        const w = want[lab.id];
        if (!w || w.r !== r || !w.energy || (lab.mineralType && lab.mineralType !== r)) continue;
        if (LAB_MINERAL_CAPACITY - (lab.store[r] || 0) < n) continue;
        const d = creep.pos.getRangeTo(lab);
        if (d < bestD) {
            bestD = d;
            best = lab;
        }
    }
    return best || destination(st, r, null);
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
    // Energy for the boosts: the storage while it holds some to spare, else the terminal
    // (a poor room's storage is empty most of the time, and a boost costs 20 a part).
    const eFrom = amount(st.storage, RESOURCE_ENERGY) > 1000 ? st.storage
        : amount(st.terminal, RESOURCE_ENERGY) > 1000 ? st.terminal
            : amount(st.storage, RESOURCE_ENERGY) >= 300 ? st.storage : null;
    // A lab that is to be filled with what other labs still hold from the run before (ZK made
    // in eight labs, then the reagent of the next run): it comes straight across, a step or
    // two, not by way of the storage and back. resource -> { lab, room }.
    // A reagent lab takes what the run still needs and no more: the plan is up to ten ticks
    // old, and 70 units too many stayed behind in the lab at the end of every run, in the way
    // of the next reagent until the chemist had carried them off.
    const lm = st.mem.labs;
    const left = lm && lm.job && !lm.job.rev ? lm.job.left : 0;
    const fillOf = w => (w.job ? Math.min(w.fill, left) : w.fill);
    const takers = {};
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        const w = want[lab.id];
        if (!w || !w.r || !w.fill || w.out) continue;
        // (A lab that still holds something else is emptied first: `wait`, what is meant for it stays where it is.)
        const wait = !!lab.mineralType && lab.mineralType !== w.r;
        const room = fillOf(w) - (lab.store[w.r] || 0);
        if (room > 0 && !takers[w.r]) takers[w.r] = { lab, room, got: 0, wait };
    }
    for (let i = 0; i < st.labs.length; i++) {
        const lab = st.labs[i];
        const w = want[lab.id] || {};
        const have = lab.mineralType;
        if (have && have !== w.r) {
            const to = takers[have];
            const n = to ? Math.min(lab.store[have], to.room - to.got) : 0;
            if (n > 0) {
                if (!to.wait) add(lab, to.lab, have, n, 1);
                to.got += n;
            } else add(lab, destination(st, have, lab), have, lab.store[have], 1);
            continue;
        }
        if (w.r) {
            const n = lab.store[w.r] || 0;
            const fill = fillOf(w);
            if (w.out) {
                if (n >= w.out) add(lab, destination(st, w.r, lab), w.r, n - (w.keep || 0), 1);
            } else if (n < Math.min(w.low, fill) && !(takers[w.r] && takers[w.r].lab === lab && takers[w.r].got > 0)) {
                const s = source(st, w.r);
                if (s) add(s, lab, w.r, Math.min(fill - n, s.store[w.r]), 1, config.praise.crewFed && w.crew);
            }
        }
        const e = lab.store[RESOURCE_ENERGY] || 0;
        // (A lab with the crew's boost and no energy boosts nobody: that job comes first.)
        if (w.energy && e < (w.eLow || w.energy / 2) && eFrom) add(eFrom, lab, RESOURCE_ENERGY, Math.min(w.energy - e, eFrom.store[RESOURCE_ENERGY]), 1, config.praise.crewFed && w.crew && e < 800);
    }
}

function build(st, list) {
    const add = (from, to, r, n, k, first) => {
        if (from && to && n > 0) list[first ? 'unshift' : 'push']({ f: from.id, t: to.id, r, n, k: k || 0 });
    };
    const hub = isHub(st.name);
    if (hub && netOn() && st.terminal && st.storageActive && st.terminal.store.getFreeCapacity() >= 20000) {
        const asked = (util.heap.supplyOut && util.heap.supplyOut[st.name]) || {};
        for (const r in STAGED) {
            const n = Math.max(asked[r] || 0, NET.stage) - (st.terminal.store[r] || 0);
            const has = amount(st.storage, r);
            if (has > 0 && (n >= 1000 || (asked[r] && n >= TERMINAL_MIN_SEND))) add(st.storage, st.terminal, r, Math.min(n, has));
        }
    }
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
    if (st.labs.length) labMoves(st, add);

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

    // The nuker: ghodium (haulers too), energy from what the terminal holds above fundKeep
    // (that is where the other rooms' energy arrives, fundNukers) and from what the storage
    // holds above fillAbove (chemists), not while a tower needs energy or hostiles are in the room.
    const nk = NUKE.enabled ? st.nuker : null;
    if (nk) {
        const g = nukerNeed(st, RESOURCE_GHODIUM);
        const s = g > 0 ? source(st, RESOURCE_GHODIUM) : null;
        if (s) add(s, nk, RESOURCE_GHODIUM, Math.min(g, s.store[RESOURCE_GHODIUM]));
        const e = nukerNeed(st, RESOURCE_ENERGY);
        if (e > 0 && !st.danger && !st.towersNeedy.length) {
            const fromTerminal = Math.min(e, terminalSpare(st));
            const fromStorage = Math.min(e - fromTerminal, amount(st.storage, RESOURCE_ENERGY) - NUKE.fillAbove);
            if (fromTerminal > 0) add(st.terminal, nk, RESOURCE_ENERGY, fromTerminal, 1);
            if (fromStorage > 0) add(st.storage, nk, RESOURCE_ENERGY, fromStorage, 1);
        }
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
    // What waits in the terminal: for sale (market.js), and for the labs of other rooms (supplyLabs).
    const sale = Object.assign({}, util.heap.marketOut && util.heap.marketOut[st.name]);
    const lent = (util.heap.supplyOut && util.heap.supplyOut[st.name]) || {};
    for (const r in lent) sale[r] = (sale[r] || 0) + lent[r];
    if (term && stor && !walled(st)) {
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
                if (netOn() && NET_SET[r]) continue;
                const n = term.store[r] - (r === RESOURCE_GHODIUM ? send : 0) - (sale[r] || 0) - (netOn() && STAGED[r] ? NET.stage + 2000 : 0);
                if (r !== RESOURCE_ENERGY && r !== out && n > 0 && open && free >= ROOM_FOR_LOAD) add(term, stor, r, Math.min(n, free));
            }
        } else {
            let room = CFG.terminalMax - nonEnergy(term.store);
            for (const r in stor.store) {
                if (r === RESOURCE_ENERGY || !(stor.store[r] > 0) || room <= 0 || sale[r] || !shippable(st, r)) continue;
                // Too little to ever be sent: leave it where it is.
                if (stor.store[r] + (term.store[r] || 0) < TERMINAL_MIN_SEND) continue;
                // What the room's labs work with stays behind.
                const keep = labKeep(st, r);
                const n = Math.min(stor.store[r], room, CFG.batch * 2, keep ? stock(st, r) - keep - (term.store[r] || 0) : Infinity);
                if (n <= 0) continue;
                add(stor, term, r, n);
                room -= n;
            }
            for (const r in term.store) {
                if (r === RESOURCE_ENERGY || !(term.store[r] > 0) || free < ROOM_FOR_LOAD || shippable(st, r) || (netOn() && NET_SET[r])) continue;
                // A reagent that came in by terminal for the labs: the chemist takes it from there.
                if (labKeep(st, r) > 0 && stock(st, r) <= labKeep(st, r)) continue;
                // The nuker's ghodium goes straight from the terminal (its own move above); what is for sale stays.
                const n = term.store[r] - (r === RESOURCE_GHODIUM ? nukerNeed(st, r) : 0) - (sale[r] || 0);
                if (n > 0) add(term, stor, r, Math.min(n, free));
            }
        }
        // For sale or for another room's labs: that much of it waits in the terminal.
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
    if (!nukerRoom(st) || st.rcl < 8 || !st.storage) return false;
    if (st.nuker) return nukerNeed(st, RESOURCE_ENERGY) > 0;
    // Not built: the room is saving up for it or building it. With the energy there and no
    // site for 500 ticks, the planner found no place for one, and nothing waits for that.
    const rh = util.roomHeap(st.name);
    if (nukerFunds(st) < NUKE.buildEnergy || nukerSite(st)) {
        rh.nukerSince = 0;
        return true;
    }
    if (!rh.nukerSince) rh.nukerSince = Game.time;
    return Game.time - rh.nukerSince < 500;
}

/** What has to be carried inside this room right now: [{ f, t, r, n, k }] (k = 1: lab or factory work, chemists only). */
function moves(st) {
    const rh = util.roomHeap(st.name);
    // A list from before a load was last taken up or put down is out of date (touched): it
    // sent the chemist to a lab it had just filled with a second load of the same, which it
    // carried back out at the end of the run (live, 2026-12-23: 2000 of each reagent
    // delivered for every 1000 made).
    if (rh.moves && (rh.moves.t === Game.time || (Game.time - rh.moves.t < 5 && !(rh.movesTouched >= rh.moves.t)))) return rh.moves.list;
    const list = [];
    if (CFG.enabled && (st.terminal || st.lootOther.length || st.droppedOther.length || st.mineralContainer || st.factory || st.labs.length || st.nuker || st.powerSpawn)) build(st, list);
    rh.moves = { t: Game.time, list };
    return list;
}

/** A creep took up or put down a load of a move in this room: the list is made anew on the next tick. */
function touched(st) {
    util.roomHeap(st.name).movesTouched = Game.time;
}

/** Are this room's labs in the middle of a run of reactions? */
function labRun(st) {
    const lm = st.mem && st.mem.labs;
    return !!(lm && lm.mode === 'react' && lm.job && lm.job.left > 0 && st.labs.length >= 3);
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
    // A run of the labs that is on: nothing to carry until it ends, and then all of it at
    // once. The hub's chemist died of old age in the middle of 3000 UL on 2026-12-23, the
    // next one was asked for when the run ended, and ten labs stood for 430 ticks.
    if (!v && labRun(st)) v = 1;
    if (netRoom(st)) v = Math.max(v, NET.chemist);
    // Between two runs nothing reacts until the chemist has emptied the labs and loaded the next reagents: half the trips with twice the load.
    if (v && CFG.bigChemist && st.labs.length >= CFG.bigChemist) v = Math.max(v, 2);
    // The hub's labs (ten of them, at the armory far from the storage) break up 3000 GO a run
    // and give the lab rooms their ghodium: a chemist of 400 a load spent thousands of ticks
    // on one round of emptying and loading them in the simulator.
    if (v && isHub(st.name) && st.labs.length >= 6) v = 3;
    // A power spawn at work burns 50 energy a tick, a nuker takes 300k: a chemist of twice
    // the size carries that and still has most of its time for the labs.
    if (st.powerSpawn && powerProcessing(st) && (st.powerSpawn.store[RESOURCE_POWER] || 0) + stock(st, RESOURCE_POWER) > 0) v = 3;
    if (NUKE.enabled && st.nuker && st.storage && nukerNeed(st, RESOURCE_ENERGY) >= 20000 &&
        terminalSpare(st) + Math.max(0, (st.storage.store[RESOURCE_ENERGY] || 0) - NUKE.fillAbove) >= 20000) v = 3;
    rh.chem = { t: Game.time, v };
    return v;
}

/** Energy the terminal should hold to pay for shipping what sits in it. */
function terminalFee(st) {
    if (!CFG.enabled || !st.terminal) return 0;
    // The hub sends too: reagents and boosts to the lab rooms, ghodium to the nukers, what its
    // storage has no room for, what it sells. Haulers only fill a terminal from a storage above
    // 100k, and the hub's nuker and power spawn keep its storage well below that: from
    // 2026-12-08 on its terminal stood at 0 energy with 8764 GH, 16568 H and 8929 O waiting
    // in it, and the six lab rooms boosted nobody.
    if (isHub(st.name)) return CFG.feeEnergy;
    if (!st.danger && require('colony').exporting(st)) return config.colony.exportLoad;
    if (st.rcl >= 6 && !st.danger && require('colony').sells()) return config.colony.sellLoad;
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
 * miner (no extractor is built for a room that could not use it), unless the
 * empire is short of that mineral.
 */
function wantsMineral(st) {
    if (!CFG.enabled || !st.mineral || !st.storage || st.bootstrap) return false;
    const totals = util.heap.stockTotals;
    if (!totals) return false;
    const r = st.mineral.mineralType;
    // A mineral miner costs about one energy a tick and spawns after the upgraders and workers,
    // so a poor room mines too (minEnergy 0 since 2026-12-20; a mineral the empire is short
    // of was mined in any room before that already). Only a room whose spawn waited for energy
    // for a miner or hauler lately (spawner.js) leaves it.
    const at = util.roomHeap(st.name).starvedAt;
    if (at != null && Game.time - at < CFG.shortCalm) return false;
    if ((totals[r] || 0) >= CFG.shortBelow && (st.storage.store[RESOURCE_ENERGY] || 0) < CFG.minEnergy) return false;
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
    // Labs: the hub's, and those of the lab rooms (config.industry.roomLabs).
    if (!st.labs.length || !(isHub(st.name) || CFG.roomLabs > 0)) return;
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
            if (netOn() && NET_SET[r]) continue;
            // Ghodium the room's own nuker still lacks is not shipped, nor what its labs work with.
            const nuke = nukerNeed(st, r === RESOURCE_GHODIUM ? r : null);
            const keep = labKeep(st, r);
            const have = Math.min(term.store[r] - nuke, keep ? stock(st, r) - nuke - keep : Infinity);
            if (have < TERMINAL_MIN_SEND) continue;
            let dest = null;
            let room = 0;
            if (hub && hub.terminal && hub.terminal.store.getFreeCapacity() > 30000 && hubOpen(hub) && util.linked(st.name, hub.name)) {
                room = (r === RESOURCE_BATTERY ? CFG.batteryCap : CFG.hubCap) - stock(hub, r) - (sent[r] || 0);
                if (room > 0) dest = hub;
            }
            if (!dest && evacuate) {
                for (let k = 0; k < states.length; k++) {
                    const o = states[k];
                    if (o === st || o === hub || !o.terminal || !o.storageActive || o.terminal.store.getFreeCapacity() < 30000) continue;
                    if (!util.linked(st.name, o.name)) continue;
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
    pickLabRooms(states);
    armNukers(states, hub);
    fundNukers(states);
    netPlan(states);
    supplyLabs(states, hub);
    ship(states, hub);
    spill(states, hub);
}

/* ------------------------------------------------------------------ */
/* Lab rooms: what their labs need comes by terminal                    */
/* ------------------------------------------------------------------ */

/** The planner looked for a place for labs in this room and found none (it looks again after 50000 ticks). */
function noLabPlace(st) {
    const plan = st.mem.plan;
    return !!plan && !plan.labs && !!plan.labsAt && Game.time - plan.labsAt < 50000;
}

/**
 * How fast each room upgrades, measured: the progress of its controller over windows of
 * config.industry.upgradeWindow ticks (Memory.rooms[name].upg = { t, p, l, rate }). A room
 * that gives to the upgrade focus keeps the rate it had before: it is told to hold back.
 */
function measureUpgrading(states) {
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        const c = st.room.controller;
        if (!c || c.level >= 8) continue;
        const m = st.mem.upg;
        if (!m || m.l !== c.level || c.progress < m.p || logistics.isDonor(st)) {
            st.mem.upg = { t: Game.time, p: c.progress, l: c.level };
            if (m && m.rate !== undefined) st.mem.upg.rate = m.rate;
        } else if (Game.time - m.t >= CFG.upgradeWindow) {
            m.rate = Math.round((c.progress - m.p) / (Game.time - m.t) * 10) / 10;
            m.t = Game.time;
            m.p = c.progress;
        }
    }
}

/**
 * Which rooms run labs of their own: the ones that upgrade most (measureUpgrading; a room
 * that has labs already first), up to config.industry.labRooms, and only labRoomsAtOnce of
 * them building their labs at a time. Kept in Memory.empire.labRooms: a room stays on the
 * list until it is taken off from the console or lost.
 */
function pickLabRooms(states) {
    const e = Memory.empire;
    if (!(CFG.roomLabs > 0)) return;
    measureUpgrading(states);
    const list = Array.isArray(e.labRooms) ? e.labRooms : (e.labRooms = []);
    for (let i = list.length - 1; i >= 0; i--) if (!util.isOwned(list[i])) list.splice(i, 1);
    // A few at a time: building labs takes a room's income for a day or more.
    let building = 0;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        const at = list.indexOf(st.name);
        if (at < 0 || !labRoom(st)) continue;
        // The planner found no place for labs there (planner.planLabs): another room gets the turn.
        if (!st.labs.length && noLabPlace(st)) {
            list.splice(at, 1);
            util.log('Labs: ' + st.name + ' has no place for labs near its storage and is no longer a lab room');
            continue;
        }
        const plan = st.mem.plan;
        const tiles = plan && plan.labs ? plan.labs.length : Infinity;
        if (st.labs.length < Math.min(labsWanted(st), tiles)) building++;
    }
    // A lab room at RCL 8 stays on the list but no longer counts: a room below 8 takes its turn.
    const below8 = list.filter(n => !Game.rooms[n] || !Game.rooms[n].controller || Game.rooms[n].controller.level < 8).length;
    if (below8 >= CFG.labRooms || !hubName() || building >= CFG.labRoomsAtOnce) return;
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (list.indexOf(st.name) >= 0 || isHub(st.name) || st.rcl >= 8 || !st.terminal || !st.storageActive || st.bootstrap || st.danger || st.downgrade) continue;
        // A level that allows fewer labs than a lab room is to have: its turn comes later.
        if ((CONTROLLER_STRUCTURES[STRUCTURE_LAB][st.rcl] || 0) < Math.min(CFG.labsFrom || CFG.roomLabs, CFG.roomLabs) || noLabPlace(st)) continue;
        // With the upgrade focus on, the energy of the other rooms goes to that room, not into labs.
        if (logistics.isDonor(st)) continue;
        // Not measured yet (the first window after the script starts, or a room new at its level).
        const rate = st.mem.upg ? st.mem.upg.rate : undefined;
        if (rate === undefined) continue;
        const score = st.labs.length * 1000 + rate + amount(st.storage, RESOURCE_ENERGY) / 100000;
        if (score > bestScore) {
            bestScore = score;
            best = st;
        }
    }
    if (!best) return;
    list.push(best.name);
    util.log('Labs: ' + best.name + ' (upgrading ' + best.mem.upg.rate + ' a tick) builds ' + CFG.roomLabs + ' labs, makes ' +
        roomGoals().map(g => g.res).join(', ') + ' and boosts its upgraders (Memory.empire.labRooms: ' + list.join(', ') + ')');
}

/**
 * Base minerals bound in compounds the labs can break up (config.industry.reverse), counting what the
 * empire holds of each above unbindKeep: resource -> amount. 417,000 H lay in ZH, UH, LH and KH on
 * 2026-12-31 while H was bought at 420 Cr.
 */
function bound() {
    return util.cache('boundMinerals', () => {
        const out = {};
        const totals = util.heap.stockTotals || {};
        const list = CFG.unbind && Array.isArray(CFG.reverse) ? CFG.reverse : [];
        for (let i = 0; i < list.length; i++) {
            const rc = RECIPE[list[i]];
            const n = (totals[list[i]] || 0) - CFG.unbindKeep;
            if (!rc || n <= 0) continue;
            for (let j = 0; j < 2; j++) if (!RECIPE[rc[j]]) out[rc[j]] = (out[rc[j]] || 0) + n;
        }
        return out;
    });
}

/**
 * The compound a lab room asks for in place of a base mineral it is short of: one that holds it and that it
 * has already or somebody can send, whose other half the room is shortest of. Null: the mineral itself.
 */
function binder(st, r, give) {
    if (!CFG.unbind || !Array.isArray(CFG.reverse) || st.labs.length < 3 || avail(st, r) >= CFG.supplyLow) return null;
    let best = null;
    let bestN = Infinity;
    for (let i = 0; i < CFG.reverse.length; i++) {
        const c = CFG.reverse[i];
        const rc = RECIPE[c];
        if (!rc || (rc[0] !== r && rc[1] !== r) || RECIPE[rc[0]] || RECIPE[rc[1]]) continue;
        if (avail(st, c) < CFG.labMin && !((util.heap.stockTotals || {})[c] > CFG.unbindKeep && give(c))) continue;
        const n = avail(st, rc[0] === r ? rc[1] : rc[0]);
        if (n < bestN) {
            bestN = n;
            best = c;
        }
    }
    return best;
}

/**
 * What a lab room should hold for its labs right now (resource -> true). With three labs or
 * more, for each goal it is short of: the two reagents, a compound standing in for its own
 * reagents while the room has some or somebody can send it (`give`), otherwise what that is
 * made from, down to the base minerals. And the strongest upgrade boost anybody can send:
 * a room with fewer labs makes none itself.
 */
function labNeeds(st, give) {
    const out = {};
    const walk = (r, depth) => {
        const rc = RECIPE[r];
        if (!rc || depth > 4) return;
        for (let i = 0; i < 2; i++) {
            const c = rc[i];
            if (!RECIPE[c]) out[(!give(c) && binder(st, c, give)) || c] = true;
            else if (avail(st, c) >= CFG.labMin || give(c)) out[c] = true;
            else walk(c, depth + 1);
        }
    };
    if (st.labs.length >= 3 && !netRoom(st)) {
        const goals = roomGoals(st);
        for (let i = 0; i < goals.length; i++) {
            const g = goals[i];
            const crew = config.praise.crewByDose && g && (crewMore() ? g.res === 'GH' : UPGRADE_BOOSTS.indexOf(g.res) >= 0) && require('praise').lacksBoost();
            if (g && RECIPE[g.res] && avail(st, g.res) < (crew ? Math.max(g.keep, CFG.crewKeep) : g.keep)) walk(g.res, 0);
        }
    }
    // What the colonies on another shard get from here (colony.js).
    if (require('colony').sends(st)) config.colony.boosts.forEach(r => { if (give(r)) out[r] = true; });
    // (Not for a room that gives to the upgrade focus: it keeps no boost loaded.)
    const crewed = require('praise').boostKeep(st.name) > 0;
    for (let i = 0; i < UPGRADE_BOOSTS.length && !logistics.isDonor(st); i++) {
        if (UPGRADE_BOOSTS[i] === shopGood() || !give(UPGRADE_BOOSTS[i])) continue;
        out[UPGRADE_BOOSTS[i]] = true;
        if (!crewed) break;
    }
    // The room of the upgrade focus boosts its haulers and workers as well (roleLabs).
    if (logistics.isFocus(st.name) && config.focus.roleBoosts && st.labs.length >= 5) {
        for (let k = 0; k < ROLE_BOOSTS.length; k++) {
            for (let i = 0; i < ROLE_BOOSTS[k].length; i++) {
                if (!give(ROLE_BOOSTS[k][i])) continue;
                out[ROLE_BOOSTS[k][i]] = true;
                break;
            }
        }
    }
    return out;
}

/**
 * Every 20 ticks: a lab room that holds less than supplyLow of something its labs need gets
 * it topped up to `supply` by terminal, from the hub (what that holds beyond supplyFloor) or
 * from any other room with at least `supply` to spare. What could not be sent yet because no
 * giver has it in its terminal is carried there for a later pass (util.heap.supplyOut, see
 * build). One shipment per terminal and pass; the rooms take turns at going first. While the
 * upgrade focus is on, what the other lab rooms make goes to the room of the focus.
 */
function supplyLabs(states, hub) {
    const stage = {};
    util.heap.supplyOut = stage;
    if (!(CFG.roomLabs > 0)) return;
    const rooms = states.filter(st => st.labs.length > 0 && (labRoom(st) || boostRoom(st) || oneLab(st)));
    if (!rooms.length) return;
    // Who can give what. For the room of the upgrade focus (`focus`) the lab rooms that give
    // to it keep none of what they make: that room burns it, they hardly upgrade.
    const made = {};
    const goals = roomGoals();
    for (let i = 0; i < goals.length; i++) if (goals[i] && goals[i].res) made[goals[i].res] = true;
    const all = (d, r, focus) => focus && made[r] && d !== hub && logistics.isDonor(d);
    // The hub keeps only `supply` of ghodium and the upgrade boosts: the lab rooms burn them.
    const net = netOn();
    const spare = (d, r, focus) => (net && !focus ? netSpare(d, r) : d === hub ? stock(d, r) - reserved(d, r) - (UPGRADE_STUFF[r] ? CFG.supply : CFG.supplyFloor)
        : stock(d, r) - nukerNeed(d, r) - (all(d, r, focus) ? 0 : labKeep(d, r)));
    const short = config.praise.crewByDose && require('praise').lacksBoost();
    const least = (d, r, focus) => (net && !focus ? 300 : d === hub || all(d, r, focus) ? TERMINAL_MIN_SEND : short && UPGRADE_BOOSTS.indexOf(r) >= 0 ? 300 : CFG.supply);
    const givers = {};
    const giversOf = (r, focus) => {
        const key = r + (focus ? '|f' : '');
        return givers[key] || (givers[key] = states.filter(d => d.terminal && d.storageActive && spare(d, r, focus) >= least(d, r, focus)));
    };
    const log = util.heap.shipLog || (util.heap.shipLog = {});
    const first = (util.heap.supplyTurn = ((util.heap.supplyTurn || 0) + 1) % rooms.length);
    // What is still asked for after this pass.
    const open = [];
    // The crew of the cycling room first: its climb waits for the boost with a full storage, the others go on without it.
    const turns = rooms.slice(first).concat(rooms.slice(0, first));
    const crewed = turns.filter(st => require('praise').boostKeep(st.name) > 0);
    const order = crewed.concat(turns.filter(st => crewed.indexOf(st) === -1));
    for (let k = 0; k < order.length; k++) {
        const st = order[k];
        // (The cycling room's terminal is all but full of energy: the crew's boost has to fit in all the same.)
        const praised = require('praise').isPraise(st.name);
        if (st.terminal.store.getFreeCapacity() < (praised ? 6000 : 20000)) continue;
        const focus = logistics.isFocus(st.name);
        const needs = labNeeds(st, r => giversOf(r, focus).some(d => d !== st && util.linked(d.name, st.name)));
        for (const r in needs) {
            let have = avail(st, r);
            // The room of the focus takes a boost by the thousand (29 WORK 870, 32 CARRY 960): more at a time.
            const much = (focus && (UPGRADE_BOOSTS.indexOf(r) >= 0 || ROLE_BOOST[r])) || require('colony').sends(st, r);
            const boost = net && !focus && UPGRADE_BOOSTS.indexOf(r) >= 0;
            const crew = UPGRADE_BOOSTS.indexOf(r) >= 0 ? require('praise').boostKeep(st.name) : 0;
            if (crew) have = UPGRADE_BOOSTS.reduce((n, q) => n + avail(st, q), 0);
            const low = crew ? crew * 0.95 : boost ? (st.rcl === 8 ? NET.boostLow8 : NET.boostLow) : CFG.supplyLow;
            const to = crew ? crew : boost ? (st.rcl === 8 ? NET.boostTo8 : NET.boostTo) : CFG.supply;
            if (have >= (much ? CFG.batch / 2 : low)) continue;
            let need = Math.min((much ? CFG.batch : to) - have, CFG.batch);
            // A giver that can send now: the one with the most of it in its terminal.
            let now = null;
            const list = giversOf(r, focus);
            for (let i = 0; i < list.length; i++) {
                const d = list[i];
                if (d === st || d.terminal.cooldown || logistics.terminalUsed(d.terminal) || !util.linked(d.name, st.name)) continue;
                const held = d.terminal.store[r] || 0;
                if (held >= TERMINAL_MIN_SEND && (!now || held > (now.terminal.store[r] || 0))) now = d;
            }
            if (now) {
                let n = Math.min(need, now.terminal.store[r], spare(now, r, focus));
                const energy = now.terminal.store[RESOURCE_ENERGY] || 0;
                const cost = Game.market.calcTransactionCost(n, now.name, st.name);
                if (cost > energy) n = Math.floor(n * energy / cost);
                if (n >= TERMINAL_MIN_SEND && now.terminal.send(r, n, st.name) === OK) {
                    logistics.useTerminal(now.terminal);
                    const key = now.name + '>' + st.name + ' ' + r;
                    log[key] = (log[key] || 0) + n;
                    need -= n;
                }
            }
            if (need >= TERMINAL_MIN_SEND) open.push({ st, r, need, focus });
        }
    }
    netSupply(states, stage, log);
    // The rest waits in the terminal of the giver with the most to spare, for the next passes.
    for (let j = 0; j < open.length; j++) {
        const q = open[j];
        const list = giversOf(q.r, q.focus);
        let best = null;
        let bestN = 0;
        for (let i = 0; i < list.length; i++) {
            const d = list[i];
            const n = d === q.st || !util.linked(d.name, q.st.name) ? 0 : spare(d, q.r, q.focus) - ((stage[d.name] && stage[d.name][q.r]) || 0);
            if (n > bestN) {
                bestN = n;
                best = d;
            }
        }
        if (!best) continue;
        const o = stage[best.name] || (stage[best.name] = {});
        o[q.r] = Math.min((o[q.r] || 0) + Math.min(q.need, bestN), CFG.batch * 2);
    }
}

/**
 * A nuker takes 300k of energy, more than a room at level 8 puts aside in weeks (W46N29
 * made about 5 a tick to spare). While one stands and lacks energy the other rooms send
 * what their terminals hold above config.nuker.fundKeep, the nearest first: energy that
 * lies there unused (haulers leave a terminal's reserve alone). The chemist carries it
 * from the terminal into the nuker. Not while an upgrade focus is on: then the terminals'
 * energy goes to that room.
 */
function fundNukers(states) {
    if (!NUKE.enabled || !NUKE.fund || logistics.focusName()) return;
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (!st.nuker || !st.terminal || st.danger) continue;
        let lack = nukerLack(st);
        // What arrives has to fit, with room left for everything else the terminal takes in.
        let room = st.terminal.store.getFreeCapacity() - 50000;
        if (lack < NUKE.fundMin || room < NUKE.fundMin) continue;
        const donors = states.filter(d => d !== st && d.terminal && d.storageActive && !d.danger && !d.terminal.cooldown && !require('praise').isPraise(d.name) &&
            !logistics.terminalUsed(d.terminal) && !nukerPending(d) && util.linked(d.name, st.name) &&
            (d.terminal.store[RESOURCE_ENERGY] || 0) - NUKE.fundKeep >= NUKE.fundMin);
        donors.sort((a, b) => util.roomDistance(a.name, st.name) - util.roomDistance(b.name, st.name));
        for (let j = 0; j < donors.length && lack >= NUKE.fundMin && room >= NUKE.fundMin; j++) {
            const d = donors[j];
            const spare = (d.terminal.store[RESOURCE_ENERGY] || 0) - NUKE.fundKeep;
            const rate = Game.market.calcTransactionCost(1000, d.name, st.name) / 1000;
            const n = Math.min(Math.floor(spare / (1 + rate)), lack, room);
            if (n < NUKE.fundMin) continue;
            if (d.terminal.send(RESOURCE_ENERGY, n, st.name, 'nuker') === OK) {
                logistics.useTerminal(d.terminal);
                lack -= n;
                room -= n;
                util.log('Nuker: ' + d.name + ' sent ' + n + ' energy to ' + st.name + ' (its nuker still lacks ' + nukerNeed(st, RESOURCE_ENERGY) + ')');
            }
        }
    }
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
        if (o === hub || !o.terminal || !o.storageActive || o.terminal.store.getFreeCapacity() < 30000 || !util.linked(hub.name, o.name)) continue;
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
            const armed = !!st.nuker && !nukerNeed(st, RESOURCE_ENERGY) && !nukerNeed(st, RESOURCE_GHODIUM);
            if (armed && !st.mem.nukerArmed) {
                const msg = st.name + ': nuker armed (300k energy, 5000 G), ' +
                    (st.nuker.cooldown ? 'cooldown ' + st.nuker.cooldown : 'ready to launch') + ' (id ' + st.nuker.id + ')';
                util.log(msg);
                Game.notify(msg);
            }
            if (armed) st.mem.nukerArmed = 1;
            else delete st.mem.nukerArmed;
            // (A nuker that is being built gets its ghodium sent already.)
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
        if (n < TERMINAL_MIN_SEND || !util.linked(hub.name, to) || Game.market.calcTransactionCost(n, hub.name, to) > energy) continue;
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
    shopGood,
    run, plan, moves, touched, destination, energySink, chemistWanted, labRun, terminalFee, wantsMineral, wantsFactory,
    bound, hubName, isHub, hubState, boostLab, unboostLab, boostStore, unboosted, status, nukerNeed, nonEnergy, warehouse, outlet, porterLoad, planPorters, salvageIn, salvageBases,
    armory, leaving, powerProcessing, nukerRoom, nukerPending, nukerFunds, labRoom, labsWanted,
};
