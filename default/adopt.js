/**
 * One-time migration from older branches plus per-creep memory normalisation.
 */
const config = require('config');
const util = require('util');

const ROLE_MAP = {
    ant: 'worker',
    builder: 'worker',
    pioneer: 'worker',
    harvester: 'worker',
    repairer: 'worker',
    fighter: 'defender',
    colonist: 'claimer',
};

function migrateMemory() {
    if (Memory.version === config.version) return;
    util.warn('Migrating memory to script version ' + config.version);
    delete Memory.empire;
    delete Memory.flags;
    delete Memory.diena;
    Memory.rooms = {};
    Memory.creeps = Memory.creeps || {};
    for (const name in Memory.creeps) {
        const m = Memory.creeps[name];
        delete m._move;
        delete m.working;
        delete m.t;
        delete m.tk;
        delete m.task;
        delete m.v;
    }
    Memory.version = config.version;
}

function roleFromName(name) {
    const m = /^([a-zA-Z]+)[-_]/.exec(name);
    return m ? m[1] : null;
}

function normalizeCreep(creep) {
    const m = creep.memory;
    // Came through a portal: no memory, its name says what it is and for which room.
    if (!m.role && require('colony').arrive(creep, m)) return;
    if (m.colony && m.v === config.version && m.role && !util.isOwned(m.home)) return;
    // Re-home creeps whose room was lost (controller downgraded away).
    if (m.v === config.version && m.role && m.home && util.isOwned(m.home)) return;
    let role = m.role || roleFromName(creep.name) || 'worker';
    if (ROLE_MAP[role]) role = ROLE_MAP[role];
    const known = ['miner', 'hauler', 'upgrader', 'worker', 'courier', 'defender', 'claimer', 'scout', 'soldier', 'unclaimer',
        'remoteMiner', 'remoteHauler', 'reserver', 'guard', 'escort', 'mineralMiner', 'chemist', 'porter', 'emigrant', 'mule', 'fuel'];
    if (known.indexOf(role) === -1) role = 'worker';

    let home = null;
    if (m.home && util.isOwned(m.home)) home = m.home;
    else if (m.targetRoom && util.isOwned(m.targetRoom)) home = m.targetRoom;
    else if (creep.room.controller && creep.room.controller.my) home = creep.room.name;
    else {
        const near = util.nearestOwnedRoom(creep.room.name);
        home = near ? near.name : creep.room.name;
    }

    if (role === 'claimer' && !m.targetRoom) role = 'scout';
    if (role === 'miner' && m.sourceId) {
        const src = Game.getObjectById(m.sourceId);
        if (!src || src.pos.roomName !== home) delete m.sourceId;
    }
    if (role === 'worker' || role === 'hauler') {
        if (!util.countParts(creep, CARRY)) role = 'scout';
    }
    // A soldier that lost its memory: its kind from its body.
    if (role === 'soldier' && !m.kind) {
        const heal = util.countParts(creep, HEAL);
        const ranged = util.countParts(creep, RANGED_ATTACK);
        m.kind = heal > ranged + util.countParts(creep, ATTACK) ? 'healer' : ranged > util.countParts(creep, ATTACK) ? 'ranged' : 'melee';
    }
    m.role = role;
    m.home = home;
    m.v = config.version;
    delete m.working;
    delete m.t;
    delete m.tk;
    delete m.task;
}

function run() {
    migrateMemory();
    for (const name in Game.creeps) normalizeCreep(Game.creeps[name]);
}

module.exports = { run };
