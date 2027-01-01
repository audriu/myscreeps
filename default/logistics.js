/**
 * Links inside a room, terminal energy balancing between rooms and the
 * upgrade focus: one room pushed to RCL 8 with the energy of all the others.
 */
const config = require('config');
const util = require('util');

const FOCUS = config.focus;

function runLinks(st) {
    if (!st.links.length) return;
    const ctrlLink = st.ctrlLink;
    const storageLink = st.storageLink;
    const min = config.links.minSend;

    const sendTo = (from, to) => {
        if (!from || !to || from.cooldown > 0) return false;
        const amount = Math.min((from.store[RESOURCE_ENERGY] || 0), to.store.getFreeCapacity(RESOURCE_ENERGY));
        if (amount < min) return false;
        return from.transferEnergy(to, amount) === OK;
    };

    // In the focus room every link works for the controller: haulers fill the source links
    // too (roles.js), and what they hold waits for the controller link instead of going back.
    const relay = !!ctrlLink && pushed(st.name);
    for (let i = 0; i < st.sourceLinks.length; i++) {
        const link = st.sourceLinks[i];
        if ((link.store[RESOURCE_ENERGY] || 0) < min) continue;
        if (ctrlLink && (ctrlLink.store[RESOURCE_ENERGY] || 0) < LINK_CAPACITY - min && sendTo(link, ctrlLink)) continue;
        if (relay) continue;
        if (storageLink && sendTo(link, storageLink)) continue;
    }
    // Storage link feeds the controller when no source link does.
    if (storageLink && ctrlLink && (ctrlLink.store[RESOURCE_ENERGY] || 0) < LINK_CAPACITY / 2 && (storageLink.store[RESOURCE_ENERGY] || 0) >= min) {
        sendTo(storageLink, ctrlLink);
    }
}

/** Move energy from rich terminals to poor rooms. Runs rarely. */
function balanceTerminals(states) {
    const cfg = config.terminal;
    const donors = [];
    const receivers = [];
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (!st.terminal || !st.storage) continue;
        const storageEnergy = (st.storage.store[RESOURCE_ENERGY] || 0);
        const terminalEnergy = (st.terminal.store[RESOURCE_ENERGY] || 0);
        // The focus room and the cycling room keep what they have: they give nothing away.
        if (require('praise').isPraise(st.name)) continue;
        if (isFocus(st.name)) {
            if (storageEnergy < cfg.receiverStorage && st.terminal.store.getFreeCapacity() >= cfg.amount * 2) receivers.push(st);
            continue;
        }
        if (storageEnergy > cfg.donorStorage && terminalEnergy >= cfg.amount + 2000 && !st.terminal.cooldown && !terminalUsed(st.terminal)) donors.push(st);
        // (A terminal with no room takes nothing: the shipment would be cut down to what fits.)
        else if (storageEnergy < cfg.receiverStorage && st.terminal.store.getFreeCapacity() >= cfg.amount * 2) receivers.push(st);
    }
    if (!donors.length || !receivers.length) return;
    const used = {};
    for (let i = 0; i < donors.length; i++) {
        const d = donors[i];
        let best = null;
        let bestDist = Infinity;
        for (let j = 0; j < receivers.length; j++) {
            const r = receivers[j];
            if (used[r.name] || !util.linked(d.name, r.name)) continue;
            const dist = util.roomDistance(d.name, r.name);
            if (dist < bestDist) {
                bestDist = dist;
                best = r;
            }
        }
        if (!best) return;
        const amount = cfg.amount;
        const fee = Game.market.calcTransactionCost(amount, d.name, best.name);
        if ((d.terminal.store[RESOURCE_ENERGY] || 0) < amount + fee) continue;
        if (d.terminal.send(RESOURCE_ENERGY, amount, best.name, 'balance') === OK) {
            useTerminal(d.terminal);
            used[best.name] = true;
            util.log(d.name + ' -> ' + best.name + ': sent ' + amount + ' energy (fee ' + fee + ')');
        }
    }
}

/* ------------------------------------------------------------------ */
/* Upgrade focus                                                        */
/* ------------------------------------------------------------------ */

/**
 * A terminal sends once a tick: a second send() overwrites the first. Whoever
 * sends from one marks it, and the others leave it alone until the next tick.
 */
function useTerminal(term) {
    util.cache('terminalsUsed', () => ({}))[term.id] = true;
}

function terminalUsed(term) {
    return !!util.cache('terminalsUsed', () => ({}))[term.id];
}

/**
 * The room all spare energy goes into (Memory.empire.focus, set from the
 * console) until its controller is level 8, or null. It has to be ours and
 * have a terminal, or nothing could be sent there.
 */
function focusName() {
    return util.cache('focus', () => {
        const name = Memory.empire && Memory.empire.focus;
        if (!FOCUS.enabled || !name || typeof name !== 'string') return null;
        const room = Game.rooms[name];
        const ctrl = room && room.controller;
        if (!ctrl || !ctrl.my || ctrl.level >= 8 || ctrl.level < 6 || !room.terminal || !room.terminal.my) return null;
        return name;
    });
}

/** The focus room, or one that is pushed up again with its stock (cycle.js). */
function pushed(name) {
    return isFocus(name) || require('cycle').pushing(name);
}

function isFocus(name) {
    return focusName() === name;
}

/**
 * Does this room give its surplus to the focus room: a storage and a terminal
 * of its own, a spawn, a controller that is not running down and an economy
 * that does not have to be restarted.
 */
function isDonor(st) {
    const name = focusName();
    if (!name || st.name === name) return false;
    if (!st.terminal || !st.storageActive || !st.activeSpawns.length) return false;
    return !st.bootstrap && !st.downgrade;
}

/**
 * A room at level 8 whose nuker comes before the upgrade focus (config.nuker.beforeFocus):
 * it is saving for one, building it or loading it (industry.nukerPending), and gives
 * nothing meanwhile, from its storage or from its terminal.
 */
function nukerFirst(st) {
    return config.nuker.enabled && config.nuker.beforeFocus && st.rcl === 8 && require('industry').nukerPending(st);
}

/**
 * Storage energy of a donor above what it keeps for itself. Nothing while armed hostiles are
 * in the room, and nothing while its nuker comes first (nukerFirst). A room at RCL8 that
 * shares its surplus (sharer) gives what it holds above config.terminal.shareAbove.
 */
function donorSurplus(st) {
    if (!isDonor(st)) return shareSurplus(st);
    if (st.danger || nukerFirst(st)) return 0;
    return (st.storage.store[RESOURCE_ENERGY] || 0) - FOCUS.donorKeep;
}

/**
 * Energy haulers keep in this room's terminal while the focus is on: the
 * load waiting to be sent in a donor, a floor in the focus room (the rest is
 * upgraded away), the load waiting to be shared in a room that gives its surplus
 * away (sharer), the fee in a room that got some lately. null in a room none of
 * that concerns.
 */
function focusKeep(st) {
    if (isFocus(st.name)) return FOCUS.terminalFloor;
    if (isDonor(st)) return FOCUS.donorLoad;
    if (sharer(st)) return config.terminal.shareLoad;
    // A room that energy was shared with spends it: its terminal keeps only the fee.
    if (received(st.name) > 0) return config.industry.feeEnergy;
    return null;
}

/* ------------------------------------------------------------------ */
/* Energy a room cannot use                                             */
/* ------------------------------------------------------------------ */

/** Storage energy a room keeps before it shares the rest: shareAbove at RCL8, shareRich below. */
function shareFloor(st) {
    return st.rcl >= 8 ? config.terminal.shareAbove : config.terminal.shareRich;
}

/**
 * Does this room give poorer rooms what its storage holds above shareFloor: it holds more
 * energy than its upgraders can use. At RCL8 the controller takes 15 a tick and the rest would
 * only pile up; below 8 the upgraders are at their most (24 WORK) from a storage of 150k on.
 * It needs a storage and a terminal of its own. Not the hub (its labs, terminal fees, nuker
 * and power spawn live on its energy), and not while an upgrade focus is on: then every
 * room's surplus goes to the focus room.
 */
function sharer(st) {
    if (require('praise').isPraise(st.name)) return false;
    if (!config.terminal.share || !st.terminal || !st.terminal.my || !st.storageActive || st.bootstrap) return false;
    if (st.rcl < 8 && (st.storage.store[RESOURCE_ENERGY] || 0) <= config.terminal.shareRich) return false;
    if (require('industry').isHub(st.name)) return false;
    return !focusName();
}

/**
 * Storage energy of a sharer above what it keeps (negative below that); 0 for any other room,
 * under attack, or while it saves for its nuker (config.nuker.rooms).
 */
function shareSurplus(st) {
    if (!sharer(st) || st.danger || require('industry').nukerPending(st)) return 0;
    return (st.storage.store[RESOURCE_ENERGY] || 0) - shareFloor(st);
}

/** Energy shared with this room within the last shareWindow ticks (Memory.rooms[r].got: [[tick, amount], ...]). */
function received(name) {
    const got = Memory.rooms[name] && Memory.rooms[name].got;
    if (!got || !got.length) return 0;
    const since = Game.time - config.terminal.shareWindow;
    let n = 0;
    for (let i = 0; i < got.length; i++) if (got[i][0] >= since) n += got[i][1];
    return n;
}

/** WORK parts of upgrading that the shared energy pays for: one per energy a tick of the window. */
function inflowWork(name) {
    return Math.round(received(name) / config.terminal.shareWindow);
}

function noteReceived(name, n) {
    const m = Memory.rooms[name] || (Memory.rooms[name] = {});
    const since = Game.time - config.terminal.shareWindow;
    m.got = (m.got || []).filter(e => e[0] >= since);
    m.got.push([Game.time, n]);
}

/**
 * Empire pass: every sharer's terminal sends what it holds above its fee to a room below 8
 * within shareRange rooms that has a terminal and less than shareTo in its storage: the one
 * that holds and got least (the nearest of equals), so the energy spreads over the rooms
 * near it. A lab room counts shareLab less: its upgraders are boosted, and the same energy
 * makes 1.8 times the progress there. Its upgraders take the shipments on (inflowWork), its
 * haulers take them out of the terminal down to the fee (focusKeep).
 */
function shareEnergy(states) {
    const cfg = config.terminal;
    // (While energy is being sold for minerals the surplus is for the market: market.sellFirst.)
    if (!cfg.share || (util.heap.sellFirst || 0) > Game.time) return;
    const industry = require('industry');
    const praise = require('praise');
    const first = states.find(t => praise.wantsEnergy(t) && !t.danger);
    const takers = first ? [first] : states.filter(t => t.rcl < 8 && !praise.isPraise(t.name) && t.terminal && t.terminal.my && t.storageActive && !t.danger && !t.bootstrap &&
        (t.storage.store[RESOURCE_ENERGY] || 0) < cfg.shareTo && t.terminal.store.getFreeCapacity() >= cfg.amount + 10000);
    if (!takers.length) return;
    const log = util.heap.shareLog || (util.heap.shareLog = {});
    for (let i = 0; i < states.length; i++) {
        const g = states[i];
        if (first === g || !sharer(g) || g.danger || g.terminal.cooldown || terminalUsed(g.terminal)) continue;
        // The fee for whatever else the terminal ships stays in it.
        const spare = (g.terminal.store[RESOURCE_ENERGY] || 0) - config.industry.feeEnergy;
        if (spare < FOCUS.minSend) continue;
        let best = null;
        let bestScore = Infinity;
        // A room that piles energy up sends it further: a fifth of it for the way is less than all of it lying there.
        const reach = (g.storage.store[RESOURCE_ENERGY] || 0) > cfg.shareFarAbove ? cfg.shareFar : cfg.shareRange;
        for (let j = 0; j < takers.length; j++) {
            const t = takers[j];
            const d = util.roomDistance(g.name, t.name);
            if ((d > reach && t !== first) || !util.linked(g.name, t.name)) continue;
            const score = (t.storage.store[RESOURCE_ENERGY] || 0) + received(t.name) + d * 1000 - (industry.labRoom(t) ? cfg.shareLab : 0);
            if (score < bestScore) {
                bestScore = score;
                best = t;
            }
        }
        if (!best) continue;
        const rate = Game.market.calcTransactionCost(1000, g.name, best.name) / 1000;
        const n = Math.min(cfg.amount, Math.floor(spare / (1 + rate)));
        if (n < FOCUS.minSend) continue;
        if (g.terminal.send(RESOURCE_ENERGY, n, best.name, 'share') === OK) {
            useTerminal(g.terminal);
            noteReceived(best.name, n);
            if (best === first) praise.mem().in = (praise.mem().in || 0) + n;
            const key = g.name + '>' + best.name;
            log[key] = (log[key] || 0) + n;
        }
    }
    if (Game.time % 500 < 20 && Object.keys(log).length) {
        util.log('Shared (surplus energy): ' + Object.keys(log).map(k => k + ' ' + log[k]).join(', '));
        util.heap.shareLog = null;
    }
}

/** Energy the focus room can spend on its controller: storage and terminal above the reserve. */
function focusStock(st) {
    return (st.storage ? st.storage.store[RESOURCE_ENERGY] || 0 : 0) +
        (st.terminal ? st.terminal.store[RESOURCE_ENERGY] || 0 : 0) - FOCUS.reserve;
}

/**
 * WORK parts the focus room should have upgrading: one for every `workStock`
 * energy in stock. A WORK part burns 1500 in a creep's life, so the stock
 * pays for most of it and what arrives meanwhile for the rest; when less
 * arrives the stock shrinks and the number comes down as creeps die.
 */
function focusWork(st) {
    return util.clamp(Math.floor(focusStock(st) / FOCUS.workStock), FOCUS.minWork, FOCUS.maxWork);
}

/** Start and end of a focus, logged once (Memory.empire.focusOn remembers which room). */
function announce(e, name) {
    if (name && e.focusOn !== name) {
        e.focusOn = name;
        util.log('Focus: ' + name + ' is upgraded to RCL 8 with the spare energy of every room with a terminal (delete Memory.empire.focus to stop)');
    }
    if (name || !e.focusOn) {
        if (!name && e.focus && Game.time % 1000 < 20) {
            util.warn('Memory.empire.focus = ' + JSON.stringify(e.focus) + ' ignored: needs an owned room of RCL 6 or 7 with a terminal');
        }
        return;
    }
    const room = Game.rooms[e.focusOn];
    if (room && room.controller && room.controller.my && room.controller.level >= 8) {
        const msg = 'Focus: ' + e.focusOn + ' reached RCL 8; every room upgrades for itself again';
        util.log(msg);
        Game.notify(msg);
        if (e.focus === e.focusOn) delete e.focus;
    } else {
        util.log('Focus on ' + e.focusOn + ' ended; every room upgrades for itself again');
    }
    delete e.focusOn;
}

/**
 * Empire pass: every donor terminal sends what it holds above the shipping
 * fee to the focus room, the nearest (cheapest) first, while the terminal
 * there has room left.
 */
function feedFocus(states) {
    const e = Memory.empire;
    if (!e) return;
    const name = focusName();
    announce(e, name);
    if (!name) return;
    let focus = null;
    for (let i = 0; i < states.length; i++) if (states[i].name === name) focus = states[i];
    if (!focus || !focus.terminal) return;
    const log = util.heap.focusLog || (util.heap.focusLog = { n: 0, fee: 0, rooms: {} });
    let room = focus.terminal.store.getFreeCapacity() - FOCUS.freeTerminal;
    const donors = states.filter(isDonor);
    donors.sort((a, b) => util.roomDistance(a.name, name) - util.roomDistance(b.name, name));
    for (let i = 0; i < donors.length && room >= FOCUS.minSend; i++) {
        const st = donors[i];
        const term = st.terminal;
        // A room under attack keeps what it has, and so does one whose nuker comes first.
        if (st.danger || term.cooldown || terminalUsed(term) || nukerFirst(st) || !util.linked(st.name, name)) continue;
        // The fee for whatever else the terminal ships stays in it.
        const spare = (term.store[RESOURCE_ENERGY] || 0) - config.industry.feeEnergy;
        if (spare < FOCUS.minSend) continue;
        const rate = Game.market.calcTransactionCost(1000, st.name, name) / 1000;
        const n = Math.min(Math.floor(spare / (1 + rate)), room);
        if (n < TERMINAL_MIN_SEND) continue;
        if (term.send(RESOURCE_ENERGY, n, name, 'focus') === OK) {
            useTerminal(term);
            room -= n;
            log.n += n;
            log.fee += Math.ceil(n * rate);
            log.rooms[st.name] = true;
        }
    }
    if (Game.time % 500 < 20) {
        const ctrl = focus.ctrl;
        util.log('Focus ' + name + ': RCL' + ctrl.level + ' ' + (100 * ctrl.progress / ctrl.progressTotal).toFixed(1) + '%, ' +
            focus.count('upgrader') + ' upgraders, ' + Math.floor(focusStock(focus) / 1000) + 'k energy to spend, ' +
            log.n + ' received from ' + Object.keys(log.rooms).length + ' of ' + donors.length + ' rooms (fees ' + log.fee + ')');
        util.heap.focusLog = null;
    }
}

module.exports = {
    runLinks, balanceTerminals, useTerminal, terminalUsed,
    focusName, pushed, isFocus, isDonor, donorSurplus, focusKeep, focusStock, focusWork, feedFocus,
    sharer, shareSurplus, inflowWork, noteReceived, shareEnergy,
};
