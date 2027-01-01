/**
 * Body plans scaled to an energy budget. Every plan returns TOUGH in front and the
 * other parts mixed with MOVE (assemble).
 */
const config = require('config');
const util = require('util');

/**
 * Lay out a body. Damage empties a body from its first part on (and healing fills it back
 * from the last), so the order decides what a creep loses first:
 * - TOUGH goes in front, where it takes the hits (a boosted TOUGH only cuts damage on the
 *   parts it is: anywhere else the boost is wasted until the parts before it are gone);
 * - the other parts follow in the order WORK, CARRY, ATTACK, RANGED_ATTACK, CLAIM, HEAL
 *   (HEAL near the back, so a creep keeps mending itself), with the MOVE parts spread
 *   evenly between them and the last part a MOVE. A creep under fire loses its working
 *   parts and its MOVE parts together: it keeps walking and fighting at a falling rate
 *   instead of standing still with its weapons intact or running with none left.
 * config.mixBody false: blocks of each part, TOUGH first and MOVE last.
 */
function assemble(counts) {
    const body = [];
    for (let n = counts[TOUGH] || 0; n > 0; n--) body.push(TOUGH);
    const order = [WORK, CARRY, ATTACK, RANGED_ATTACK, CLAIM, HEAL];
    const rest = [];
    for (let i = 0; i < order.length; i++) {
        for (let n = counts[order[i]] || 0; n > 0; n--) rest.push(order[i]);
    }
    const moves = counts[MOVE] || 0;
    if (config.mixBody === false || !rest.length) {
        for (let i = 0; i < rest.length; i++) body.push(rest[i]);
        for (let n = moves; n > 0; n--) body.push(MOVE);
        return body;
    }
    let placed = 0;
    for (let i = 0; i < rest.length; i++) {
        body.push(rest[i]);
        const due = Math.floor((i + 1) * moves / rest.length);
        for (; placed < due; placed++) body.push(MOVE);
    }
    return body;
}

/** Generalist: [WORK, CARRY, MOVE] units, spare energy goes to extra CARRY/MOVE. */
function worker(energy) {
    const budget = Math.max(200, energy);
    let units = util.clamp(Math.floor(budget / 200), 1, 12);
    const counts = { work: units, carry: units, move: units };
    if (budget - units * 200 >= 100 && units < 12) {
        counts.carry++;
        counts.move++;
    }
    return assemble(counts);
}

/** Static miner. 5 WORK drains a source; CARRY lets it feed a link / repair its container. */
function miner(energy) {
    if (energy >= 800) return assemble({ work: 6, carry: 1, move: 3 });
    if (energy >= 650) return assemble({ work: 5, carry: 1, move: 2 });
    if (energy >= 550) return assemble({ work: 5, move: 1 });
    if (energy >= 450) return assemble({ work: 4, move: 1 });
    if (energy >= 350) return assemble({ work: 3, move: 1 });
    if (energy >= 250) return assemble({ work: 2, move: 1 });
    return assemble({ work: 1, move: 1 });
}

/** Hauler. 2 CARRY : 1 MOVE on roads, 1 : 1 without. */
function hauler(energy, roads) {
    if (roads) {
        const units = util.clamp(Math.floor(Math.max(150, energy) / 150), 1, 16);
        return assemble({ carry: units * 2, move: units });
    }
    const units = util.clamp(Math.floor(Math.max(100, energy) / 100), 1, 25);
    return assemble({ carry: units, move: units });
}

/** Upgrader: WORK heavy, enough CARRY to buffer, half-speed MOVE (walks once). */
function upgrader(energy, maxWork) {
    maxWork = maxWork || 20;
    for (let w = maxWork; w >= 1; w--) {
        const c = Math.max(1, Math.ceil(w / 4));
        let m = Math.ceil((w + c) / 2);
        if (100 * w + 50 * c + 50 * m <= energy && w + c + m <= 50) return assemble({ work: w, carry: c, move: m });
        m = Math.max(1, Math.ceil((w + c) / 3));
        if (100 * w + 50 * c + 50 * m <= energy && w + c + m <= 50) return assemble({ work: w, carry: c, move: m });
    }
    return assemble({ work: 1, carry: 1, move: 1 });
}

/** Melee defender with a little TOUGH. */
function defender(energy) {
    const units = util.clamp(Math.floor(Math.max(130, energy) / 130), 1, 15);
    const tough = util.clamp(Math.floor((energy - units * 130) / 10), 0, 5);
    return assemble({ tough, attack: units, move: units });
}

/** Ranged defender (used when the room has energy to spare). */
function ranger(energy) {
    const units = util.clamp(Math.floor(Math.max(200, energy) / 200), 1, 12);
    return assemble({ ranged_attack: units, move: units });
}

/**
 * Fighter: `part`/MOVE pairs with a share of TOUGH/MOVE pairs (config.war.tough) in front,
 * the most pairs the energy buys (max 50 parts); energy still left buys more TOUGH/MOVE.
 * One MOVE per other part: a TOUGH without its MOVE halves the pace on plains and makes a
 * swamp tile take four times as long, so the soldier arrives late or not at all.
 */
function fighter(energy, part, cost) {
    const share = util.clamp(config.war.tough || 0, 0, 0.9);
    let pairs = 1;
    let tough = 0;
    for (let n = 25; n >= 1; n--) {
        const t = Math.round(n * share);
        if ((n - t) * cost + t * 60 <= energy) {
            pairs = n;
            tough = t;
            break;
        }
    }
    const main = Math.max(1, pairs - tough);
    tough += spareTough(energy, main * cost + tough * 60, (main + tough) * 2, 25);
    return assemble({ tough, [part]: main, move: main + tough });
}

/** TOUGH/MOVE pairs (60 each) that the energy left over buys, within 50 parts and at most max. */
function spareTough(energy, used, parts, max) {
    return util.clamp(Math.floor((energy - used) / 60), 0, Math.min(max, Math.floor((50 - parts) / 2)));
}

/** Melee soldier: ATTACK/MOVE and TOUGH/MOVE pairs. */
function soldier(energy) {
    return fighter(energy, ATTACK, 130);
}

/** Ranged soldier: RANGED_ATTACK/MOVE and TOUGH/MOVE pairs. */
function marksman(energy) {
    return fighter(energy, RANGED_ATTACK, 200);
}

/** Healer: HEAL/MOVE pairs, leftover energy buys TOUGH/MOVE pairs (max 50 parts). */
function healer(energy) {
    const units = util.clamp(Math.floor(Math.max(300, energy) / 300), 1, 25);
    const tough = spareTough(energy, units * 300, units * 2, 6);
    return assemble({ tough, heal: units, move: units + tough });
}

/** Through a portal to another shard: a tile a tick on any ground, a CLAIM creep lives 600 ticks. */
function emigrantClaimer(energy) {
    return energy >= 850 ? assemble({ claim: 1, move: 5 }) : null;
}

/** The first workers of a colony: as fast loaded as empty. */
function pioneer(energy) {
    const n = util.clamp(Math.floor(energy / 250), 2, 12);
    return assemble({ work: n, carry: n, move: 2 * n });
}

/** Carries a load through a portal: a tile a tick on plain ground, full too. */
function mule(energy) {
    const n = util.clamp(Math.floor(energy / 100), 5, 25);
    return assemble({ carry: n, move: n });
}

function claimer(energy) {
    // (A colony two hops from the portal is up to 530 tiles away and a claimer lives 600 ticks: swamp must not slow it.)
    if (energy >= 800) return assemble({ claim: 1, move: energy >= 850 ? 5 : 4 });
    if (energy >= 700) return assemble({ claim: 1, move: 2 });
    return assemble({ claim: 1, move: 1 });
}

/** Claimer against somebody else's reservation: CLAIM+MOVE pairs, as many as the budget pays for. */
function lockbreaker(energy) {
    const n = util.clamp(Math.floor(energy / (BODYPART_COST[CLAIM] + BODYPART_COST[MOVE])), 1, 25);
    return assemble({ claim: n, move: n });
}

function scout() {
    return [MOVE];
}

/** Long-distance hauler (plains between rooms): 1 CARRY : 1 MOVE. */
function courier(energy) {
    const units = util.clamp(Math.floor(Math.max(100, energy) / 100), 1, 25);
    return assemble({ carry: units, move: units });
}

/** Miner for a source in another room: walks there once, carries enough to build and mend its container. */
function remoteMiner(energy) {
    if (energy >= 900) return assemble({ work: 6, carry: 1, move: 5 });
    if (energy >= 750) return assemble({ work: 5, carry: 1, move: 4 });
    if (energy >= 450) return assemble({ work: 3, carry: 1, move: 2 });
    return assemble({ work: 2, carry: 1, move: 1 });
}

/** CLAIM/MOVE pairs for reserving (or un-reserving) a controller. */
function reserver(energy) {
    const units = util.clamp(Math.floor(energy / 650), 1, 8);
    return assemble({ claim: units, move: units });
}

/**
 * Guard for a remote room: melee with some ranged and one or two HEAL parts,
 * a MOVE for every part. Enough for small invaders and for invader cores.
 */
function guard(energy) {
    let left = Math.min(energy, 3200);
    const heal = left >= 1500 ? 2 : (left >= 800 ? 1 : 0);
    left -= heal * 300;
    const ranged = util.clamp(Math.floor(left * 0.25 / 200), 0, 4);
    left -= ranged * 200;
    const attack = util.clamp(Math.floor(left / 130), 1, 25 - heal - ranged);
    return assemble({ attack, ranged_attack: ranged, heal, move: attack + ranged + heal });
}

/** Mineral miner: stands on a container, so no CARRY; 2 WORK per MOVE. */
function mineralMiner(energy) {
    const units = util.clamp(Math.floor(Math.max(250, energy) / 250), 1, 16);
    return assemble({ work: units * 2, move: units });
}

/** Chemist: carries between storage, terminal, labs, factory and power spawn, a few tiles at a time. */
function chemist(energy) {
    const units = util.clamp(Math.floor(Math.max(150, energy) / 150), 1, 16);
    return assemble({ carry: units * 2, move: units });
}

/**
 * Power bank team (power.js). The healer: HEAL/MOVE pairs, as many as the energy buys (25).
 * The attacker: ATTACK/MOVE pairs, as many as that healer can keep alive (the bank returns
 * 15 damage for every ATTACK part, a HEAL part mends 12), sized from the same energy.
 */
function bankHealer(energy) {
    const units = util.clamp(Math.floor(energy / 300), 1, 25);
    return assemble({ heal: units, move: units });
}

function bankAttacker(energy) {
    const heal = util.clamp(Math.floor(energy / 300), 1, 25);
    const units = util.clamp(Math.floor(heal * HEAL_POWER / (ATTACK_POWER * POWER_BANK_HIT_BACK)), 1, 25);
    return assemble({ attack: units, move: units });
}

/**
 * Keeper killer: ranged and heal, 18 or 19 RANGED_ATTACK, 6 HEAL and a MOVE each (5400 or
 * 5600). It kills a keeper (5000 hits) in under 30 ticks from three tiles off, where the keeper
 * reaches it with 100 a tick and its 72 of healing a tick make up most of that. Less is no
 * killer at all: nothing is spawned below 5400.
 */
function keeperKiller(energy) {
    if (energy < 5400) return [];
    const ranged = energy >= 5600 ? 19 : 18;
    return assemble({ ranged_attack: ranged, heal: 6, move: ranged + 6 });
}

/** Keeper miner: 2 WORK per MOVE as the mineral miner, and 4 CARRY to hand each harvest over. */
function keeperMiner(energy) {
    const units = util.clamp(Math.floor((Math.max(550, energy) - 300) / 250), 1, 14);
    return assemble({ work: units * 2, carry: 4, move: units + 2 });
}

function keeperHauler(energy) {
    return courier(Math.min(energy, config.keeper.haulerEnergy));
}

/**
 * Miner of a keeper room's source: more WORK than empties its 4000 in 300 ticks (7), for the
 * ticks a keeper keeps it away, 2 CARRY to build and mend its container, and a MOVE each:
 * it has to be off before the lair makes the next keeper, over swamp too.
 */
function keeperSrcMiner(energy) {
    const work = util.clamp(Math.floor((energy - 200) / 150), 1, config.keeper.srcWork);
    return assemble({ work, carry: 2, move: work + 2 });
}

/** Carries a keeper room's energy home: no roads there, a MOVE for each CARRY. */
function keeperEnergyHauler(energy) {
    return courier(Math.min(energy, config.keeper.srcHaulerEnergy));
}

/** Hauler for a road (lines.js): 2 WORK to mend it, two CARRY a MOVE; 1500 a load at 2500 energy. */
function roadHauler(energy) {
    const n = util.clamp(Math.floor((energy - 250) / 150), 1, 15);
    return assemble({ work: 2, carry: 2 * n, move: n + 1 });
}

/** The same while the road is being built: a MOVE for every other part. */
function pavingHauler(energy) {
    const n = util.clamp(Math.floor((energy - 300) / 100), 1, 23);
    return assemble({ work: 2, carry: n, move: n + 2 });
}

/** Upgrader of the cycling room (praise.js): stands at a container, walks there once. */
function praiser(energy) {
    const work = Math.min(config.praise.upgraderWork, Math.floor((energy - 500) / 100));
    return assemble({ work, carry: 5, move: Math.min(5, 45 - work + 5) });
}

/** The same from a neighbour room: more MOVE, it walks a hundred tiles. */
function praiserFar(energy) {
    const work = Math.min(config.praise.farWork, Math.floor((energy - 1000) / 100));
    return assemble({ work, carry: 5, move: Math.min(15, Math.ceil(work / 2)) });
}

/** Carrier of the cycling room: 1600 a load, on roads. */
function praiseCarrier(energy) {
    const n = Math.min(16, Math.floor(energy / 150));
    return assemble({ carry: n * 2, move: n });
}

/** The mover between the storage and the terminal of the cycling room: 800 a tick from one tile. */
function praiseMover(energy) {
    return assemble({ carry: Math.min(16, Math.floor((energy - 100) / 50)), move: 2 });
}

module.exports = {
    praiser, praiserFar, praiseCarrier, praiseMover, roadHauler, pavingHauler,
    keeperKiller, keeperMiner, keeperHauler, keeperSrcMiner, keeperEnergyHauler,
    bankHealer,
    bankAttacker,
    mineralMiner,
    chemist,
    remoteMiner,
    reserver,
    guard,
    worker,
    miner,
    hauler,
    upgrader,
    defender,
    ranger,
    soldier,
    marksman,
    healer,
    claimer,
    emigrantClaimer,
    pioneer,
    mule,
    lockbreaker,
    scout,
    courier,
};
