/**
 * Colony AI entry point.
 *
 * Per tick: migrate/normalise memory -> per-room (defense, links, spawning,
 * planning) -> creeps -> empire decisions -> bookkeeping.
 * Every stage is isolated so one room's exception never stalls the others.
 */
const config = require('config');
const util = require('util');
const adopt = require('adopt');
const roomState = require('roomState');
const defense = require('defense');
const logistics = require('logistics');
const spawner = require('spawner');
const planner = require('planner');
const roles = require('roles');
const empire = require('empire');
const war = require('war');
const remote = require('remote');
const industry = require('industry');
const power = require('power');
const keeper = require('keeper');
const market = require('market');
const colony = require('colony');
const praise = require('praise');
const cycle = require('cycle');

// A shard of colonies has settings of its own (config.away). The modules hold on to the parts of config, so they are changed in place.
let overlaid = false;
function overlay(to, from) {
    for (const k in from) {
        if (from[k] && typeof from[k] === 'object' && !Array.isArray(from[k]) && to[k] && typeof to[k] === 'object') overlay(to[k], from[k]);
        else to[k] = from[k];
    }
}
function awaySettings() {
    if (overlaid || !config.away || !colony.away()) return;
    overlaid = true;
    overlay(config, config.away);
    util.log('Colonies of another shard: config.away is in force');
}

// Console commands (globals survive until the next code reload, so set them on every load).
global.warStatus = () => war.report();
global.warState = global.warStatus;

function guard(label, fn) {
    try {
        fn();
    } catch (e) {
        util.error(label + ': ' + (e && e.stack ? e.stack : e));
    }
}

function cleanup() {
    for (const name in Memory.creeps) {
        if (!Game.creeps[name]) {
            delete Memory.creeps[name];
            util.forgetCreep(name);
        }
    }
    if (Game.time % 1000 === 0) {
        for (const name in Memory.rooms) {
            if (!util.isOwned(name)) delete Memory.rooms[name];
        }
    }
}

function runRoom(room) {
    const st = roomState.get(room);
    guard(room.name + ' defense', () => defense.run(room, st));
    guard(room.name + ' links', () => logistics.runLinks(st));
    guard(room.name + ' industry', () => industry.run(st));
    guard(room.name + ' spawner', () => spawner.run(room, st));
    guard(room.name + ' planner', () => planner.run(room, st));
    if (config.visuals) {
        const creeps = roomState.creepIndex().byHome[room.name] || {};
        let n = 0;
        for (const role in creeps) n += creeps[role].length;
        const ctrl = room.controller;
        const pct = ctrl.progressTotal ? Math.floor(100 * ctrl.progress / ctrl.progressTotal) : 100;
        room.visual.text(
            'RCL' + ctrl.level + ' ' + pct + '% | ' + (st.bootstrap ? 'bootstrap' : 'economy') +
            ' | creeps ' + n + ' | energy ' + st.energy + '/' + st.cap +
            (st.storage ? ' | store ' + Math.floor((st.storage.store[RESOURCE_ENERGY] || 0) / 1000) + 'k' : '') +
            (st.downgrade ? ' | DOWNGRADE ' + ctrl.ticksToDowngrade : ''),
            1, 1.5, { align: 'left', font: 0.7, opacity: 0.7 });
    }
}

function summary(owned) {
    const index = roomState.creepIndex();
    const h = util.heap;
    const avg = h.cpuAvg != null ? h.cpuAvg.toFixed(1) : '?';
    util.log('rooms=' + owned.length + '/' + Game.gcl.level + ' creeps=' + index.total +
        ' cpu~' + avg + '/' + Game.cpu.limit + ' bucket=' + Game.cpu.bucket +
        (Memory.empire && Memory.empire.claim ? ' claim=' + Memory.empire.claim.target +
            (Memory.empire.claim.next && Memory.empire.claim.next.length ? '+' + Memory.empire.claim.next.length : '') : '') +
        (Memory.empire && Memory.empire.wants ? ' empireWants=' + Memory.empire.wants.length : '') +
        (remote.count() ? ' remotes=' + remote.count() : '') +
        (industry.hubName() ? ' hub=' + industry.hubName() : '') + industry.status() + power.status() + keeper.status() + market.status() +
        (Memory.war && (Memory.war.muster || Memory.war.target) ? ' war=' + (Memory.war.target || 'muster') + '/' + war.soldiers().length : ''));
    if (Game.time % (config.logEvery * 5) === 0) {
        for (let i = 0; i < owned.length; i++) {
            const st = roomState.get(owned[i]);
            const roles = [];
            for (const role in st.creeps) roles.push(role + ':' + st.creeps[role].length);
            util.log('  ' + st.name + ' RCL' + st.rcl + ' ' + st.energy + '/' + st.cap +
                (st.storage ? ' store=' + (st.storage.store[RESOURCE_ENERGY] || 0) : '') +
                ' sites=' + st.sites.length + ' downgrade=' + st.ctrl.ticksToDowngrade +
                ' [' + roles.join(' ') + ']' + (st.hostiles.length ? ' HOSTILES=' + st.hostiles.length : ''));
        }
    }
}

module.exports.loop = function () {
    guard('away', awaySettings);
    guard('adopt', () => adopt.run());
    guard('cleanup', cleanup);
    roles.prepare();
    guard('war', () => war.run());
    guard('remote', () => remote.run());
    guard('praise', () => praise.run());
    guard('cycle', () => cycle.run());

    const owned = util.ownedRooms();
    for (let i = 0; i < owned.length; i++) {
        const room = owned[i];
        guard(room.name, () => runRoom(room));
    }

    const gap = praise.gap();
    const gaps = cycle.gap();
    for (const name in Game.creeps) {
        const creep = Game.creeps[name];
        // The tick between unclaim and claim: the room's creeps stand still.
        if (gap && creep.memory.role !== 'praiseClaimer' && (creep.memory.home === gap || creep.room.name === gap)) continue;
        if (gaps && creep.memory.role !== 'cycleClaimer' && (cycle.gap(creep.memory.home) || cycle.gap(creep.room.name))) continue;
        try {
            roles.run(creep);
        } catch (e) {
            util.error(creep.name + ' (' + creep.memory.role + '): ' + (e && e.stack ? e.stack : e));
        }
    }

    guard('traces', () => util.traces());
    guard('power', () => power.run());
    guard('colony', () => colony.run());
    guard('empire', () => empire.run());
    if (Game.time % 5 === 0) guard('observe', () => empire.observe());

    const used = Game.cpu.getUsed();
    const h = util.heap;
    h.cpuAvg = h.cpuAvg == null ? used : h.cpuAvg * 0.98 + used * 0.02;
    h.uptime = (h.uptime || 0) + 1;
    if (config.pixels && Game.cpu.generatePixel && Game.cpu.bucket >= 10000 &&
        h.uptime > 2000 && h.cpuAvg < Game.cpu.limit * 0.6) {
        if (Game.cpu.generatePixel() === OK) util.log('Generated a pixel');
    }
    if (Game.time % config.logEvery === 0) guard('summary', () => summary(owned));
};
