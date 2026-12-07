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
    const relay = !!ctrlLink && isFocus(st.name);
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
        // The focus room keeps what it has: it gives nothing away.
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
            if (used[r.name]) continue;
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
 * in the room, and nothing while its nuker comes first (nukerFirst).
 */
function donorSurplus(st) {
    if (!isDonor(st) || st.danger || nukerFirst(st)) return 0;
    return (st.storage.store[RESOURCE_ENERGY] || 0) - FOCUS.donorKeep;
}

/**
 * Energy haulers keep in this room's terminal while the focus is on: the
 * load waiting to be sent in a donor, a floor in the focus room (the rest is
 * upgraded away). null in a room the focus does not concern.
 */
function focusKeep(st) {
    if (isFocus(st.name)) return FOCUS.terminalFloor;
    if (isDonor(st)) return FOCUS.donorLoad;
    return null;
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
        if (st.danger || term.cooldown || terminalUsed(term) || nukerFirst(st)) continue;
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
    focusName, isFocus, isDonor, donorSurplus, focusKeep, focusStock, focusWork, feedFocus,
};
