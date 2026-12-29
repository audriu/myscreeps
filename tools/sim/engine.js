/* Minimal Screeps world simulator: enough API surface and mechanics to run the
 * colony script against real room snapshots. Not an exact engine. */
const fs = require('fs');
const path = require('path');
const C = require('./constants');

const metaPath = path.join(__dirname, 'data', 'time.json');
const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath)) : {};
const ME = meta.user || '5fc126391cb8a60b1b51942b';
const MY_NAME = meta.username || 'Dzioba';
let nextId = 1;
const newId = () => 'sim' + (nextId++);

const W = {
    time: 0,
    rooms: {},
    objects: {},
    creeps: {},
    spawns: {},
    sites: {},
    gcl: 20,
    cpuLimit: 200,
    bucket: 10000,
    tickStart: 0n,
    logs: [],
    notifications: [],
    attackMails: {},   // the game's "under attack" mails: line -> hits it stands for
    pixels: 0,
    power: 0,          // power processed so far (Game.gpl)
    powerCreeps: {},   // name -> PowerCreep, spawned or not
    observed: {},      // room -> tick an observer looked at it
    fog: false,        // --fog: only rooms with our creeps, our controller or an observer's eye are in Game.rooms
    cut: {},           // --cut=ROOM: rooms without a chain of terminal nodes (they trade only with the rooms they border)
    credits: 0, orders: {}, deals: [],
    pcCooldownMs: 0,   // real time a dead power creep waits before it can be spawned again (the game: 8 hours)
    stats: { spawned: 0, died: 0, built: {}, destroyed: 0 },
};

function roomCoords(name) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    return { wx: m[1], x: +m[2], wy: m[3], y: +m[4] };
}
function worldXY(name) {
    const c = roomCoords(name);
    return { x: c.wx === 'W' ? -c.x - 1 : c.x, y: c.wy === 'S' ? -c.y - 1 : c.y };
}
function roomNameFromWorld(x, y) {
    return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
}

/* ---------------- Store ---------------- */
function makeStore(capFn, init, perResource) {
    const store = Object.create(storeProto);
    Object.defineProperty(store, '_cap', { value: capFn, enumerable: false });
    // Labs: energy and one mineral type, each with its own capacity.
    Object.defineProperty(store, '_per', { value: !!perResource, enumerable: false });
    if (init) for (const k in init) if (init[k] > 0) store[k] = init[k];
    return store;
}
const storeProto = {};
Object.defineProperties(storeProto, {
    getCapacity: { value(res) { return this._cap(res); } },
    getUsedCapacity: { value(res) {
        if (res) return this[res] || 0;
        let n = 0;
        for (const k in this) if (typeof this[k] === 'number') n += this[k];
        return n;
    } },
    getFreeCapacity: { value(res) {
        if (this._per) {
            if (res && res !== 'energy') for (const k in this) if (k !== 'energy' && k !== res && this[k] > 0) return 0;
            return this.getCapacity(res) - (this[res || 'energy'] || 0);
        }
        return this.getCapacity(res) - this.getUsedCapacity();
    } },
});

/* ---------------- Terrain ---------------- */
class Terrain {
    constructor(str) { this.str = str; }
    get(x, y) {
        if (x < 0 || x > 49 || y < 0 || y > 49) return C.TERRAIN_MASK_WALL;
        const v = +this.str[y * 50 + x];
        if (v & 1) return C.TERRAIN_MASK_WALL;
        if (v & 2) return C.TERRAIN_MASK_SWAMP;
        return 0;
    }
}

/* ---------------- RoomPosition ---------------- */
function toPos(t) {
    if (t == null) return null;
    if (t instanceof RoomPosition) return t;
    if (t.pos) return t.pos;
    return null;
}
class RoomPosition {
    constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
    getRangeTo(a, b) {
        let p;
        if (typeof a === 'number') p = { x: a, y: b, roomName: this.roomName };
        else p = toPos(a);
        if (!p || p.roomName !== this.roomName) return Infinity;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
    inRangeTo(a, b, c) {
        if (typeof a === 'number') return this.getRangeTo(a, b) <= c;
        return this.getRangeTo(a) <= b;
    }
    isNearTo(a, b) { return typeof a === 'number' ? this.getRangeTo(a, b) <= 1 : this.getRangeTo(a) <= 1; }
    isEqualTo(a, b) {
        if (typeof a === 'number') return this.x === a && this.y === b;
        const p = toPos(a);
        return !!p && p.x === this.x && p.y === this.y && p.roomName === this.roomName;
    }
    lookFor(look) {
        const room = W.rooms[this.roomName];
        if (!room) return [];
        return room.lookForAt(look, this.x, this.y);
    }
    findInRange(what, range, opts) {
        const list = Array.isArray(what) ? what : W.rooms[this.roomName].find(what, opts);
        return list.filter(o => this.getRangeTo(o) <= range && (!opts || !opts.filter || Array.isArray(what) ? true : true));
    }
    findClosestByRange(what, opts) {
        let list = Array.isArray(what) ? what : W.rooms[this.roomName].find(what, opts);
        if (Array.isArray(what) && opts && opts.filter) list = list.filter(opts.filter);
        let best = null; let bestD = Infinity;
        for (const o of list) { const d = this.getRangeTo(o); if (d < bestD) { bestD = d; best = o; } }
        return best;
    }
    findClosestByPath(what, opts) { return this.findClosestByRange(what, opts); }
    getDirectionTo(a, b) {
        const p = typeof a === 'number' ? { x: a, y: b } : toPos(a);
        const dx = Math.sign(p.x - this.x); const dy = Math.sign(p.y - this.y);
        const map = { '0,-1': 1, '1,-1': 2, '1,0': 3, '1,1': 4, '0,1': 5, '-1,1': 6, '-1,0': 7, '-1,-1': 8 };
        return map[dx + ',' + dy] || 0;
    }
    toString() { return '[room ' + this.roomName + ' pos ' + this.x + ',' + this.y + ']'; }
}

/* ---------------- Objects ---------------- */
class RoomObject {
    constructor(x, y, roomName) { this.pos = new RoomPosition(x, y, roomName); this.id = newId(); }
    get room() { return W.rooms[this.pos.roomName]; }
}
class Source extends RoomObject {
    constructor(x, y, r, energy, cap) { super(x, y, r); this.energy = energy; this.energyCapacity = cap || 3000; this.ticksToRegeneration = undefined; }
}
class Mineral extends RoomObject {
    constructor(x, y, r, o) { super(x, y, r); o = o || {}; this.mineralType = o.mineralType || 'H'; this.mineralAmount = o.mineralAmount != null ? o.mineralAmount : 10000; this.density = o.density || 2; this.ticksToRegeneration = undefined; }
}
class Resource extends RoomObject {
    constructor(x, y, r, amount, type) { super(x, y, r); this.resourceType = type || 'energy'; this.amount = amount; }
}
class Tombstone extends RoomObject {
    constructor(x, y, r, store, ttl) { super(x, y, r); this.store = makeStore(() => Infinity, store); this.ticksToDecay = ttl; this.creep = null; }
}
class Ruin extends RoomObject {
    constructor(x, y, r, store, type) {
        super(x, y, r); this.store = makeStore(() => Infinity, store);
        this.ticksToDecay = (type && C.RUIN_DECAY_STRUCTURES[type]) || 500;
        this.structure = { structureType: type };
    }
}
class ConstructionSite extends RoomObject {
    constructor(x, y, r, type) {
        super(x, y, r); this.structureType = type; this.progress = 0; this.progressTotal = C.CONSTRUCTION_COST[type] || 1000;
        this.my = true; this.owner = { username: MY_NAME };
    }
    remove() {
        // Ours, or anybody's in a room we own.
        const rc = W.rooms[this.pos.roomName].controller;
        if (!this.my && !(rc && rc.my)) return C.ERR_NOT_OWNER;
        if (!this.my) W.logs.push('remove() ' + this.structureType + ' site of ' + this.owner.username + ' in ' + this.pos.roomName + ' at ' + W.time);
        removeSite(this); return C.OK;
    }
}

const HITS = { invaderCore: 100000, keeperLair: 1, spawn: 5000, extension: 1000, road: 5000, constructedWall: 300000000, rampart: 300000000, link: 1000, storage: 10000, tower: 3000, terminal: 3000, container: 250000, extractor: 500, lab: 500, observer: 500, nuker: 1000, factory: 1000, powerSpawn: 5000, powerBank: 2000000 };
const CAPACITY = {
    spawn: () => 300, extension: s => C.EXTENSION_ENERGY_CAPACITY[s.room.controller ? s.room.controller.level : 0] || 50,
    tower: () => 1000, link: () => 800, storage: s => 1000000 + effectOf(s, C.PWR_OPERATE_STORAGE), terminal: () => 300000, container: () => 2000,
    lab: (s, res) => (res && res !== 'energy' ? C.LAB_MINERAL_CAPACITY : C.LAB_ENERGY_CAPACITY), factory: () => C.FACTORY_CAPACITY,
    nuker: (s, res) => (!res || res === 'energy' ? C.NUKER_ENERGY_CAPACITY : res === 'G' ? C.NUKER_GHODIUM_CAPACITY : 0),
    powerSpawn: (s, res) => (!res || res === 'energy' ? C.POWER_SPAWN_ENERGY_CAPACITY : res === 'power' ? C.POWER_SPAWN_POWER_CAPACITY : 0),
    powerBank: () => Infinity,
};
class Structure extends RoomObject {
    constructor(x, y, r, type, opts) {
        super(x, y, r); opts = opts || {};
        this.structureType = type;
        this.hitsMax = opts.hitsMax || HITS[type] || 1000;
        this.hits = opts.hits != null ? opts.hits : this.hitsMax;
        // opts.owner: another player's structure (a leftover in our room, an invader core, an enemy base).
        this.owner = opts.neutral ? undefined : { username: opts.owner || MY_NAME };
        this.my = !opts.neutral && !opts.owner;
        if (CAPACITY[type]) this.store = makeStore(res => CAPACITY[type](this, res), opts.store, type === 'lab' || type === 'nuker' || type === 'powerSpawn');
        if (type === 'link') this.cooldown = 0;
        if (type === 'terminal' || type === 'lab' || type === 'extractor' || type === 'factory') this.cooldown = 0;
        if (type === 'invaderCore') this.level = opts.level || 0;
        if (type === 'spawn') { this.name = opts.name; this.spawning = null; }
        if (type === 'rampart') this.isPublic = false;
        if (type === 'powerBank') this.ticksToDecay = opts.ticksToDecay || C.POWER_BANK_DECAY;
        if (type === 'factory') this.level = opts.level || undefined;
    }
    /** A power bank's load (StructurePowerBank.power). */
    get power() { return this.structureType === 'powerBank' ? (this.store.power || 0) : undefined; }
    // power spawn
    processPower() {
        if (this.structureType !== 'powerSpawn' || !this.my) return C.ERR_INVALID_TARGET;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        const n = 1 + effectOf(this, C.PWR_OPERATE_POWER);
        const have = Math.min(n, this.store.power || 0);
        if (have < 1 || (this.store.energy || 0) < have * C.POWER_SPAWN_ENERGY_RATIO) return C.ERR_NOT_ENOUGH_RESOURCES;
        if (this._acted === W.time) return C.ERR_BUSY;
        this._acted = W.time;
        this.store.power -= have; if (!this.store.power) delete this.store.power;
        this.store.energy -= have * C.POWER_SPAWN_ENERGY_RATIO;
        const before = gplLevel();
        W.power += have; W.stats.powerProcessed = (W.stats.powerProcessed || 0) + have;
        if (gplLevel() > before) W.logs.push('GPL ' + gplLevel() + ' at tick ' + W.time);
        return C.OK;
    }
    // observer
    observeRoom(name) {
        if (this.structureType !== 'observer' || !this.my) return C.ERR_INVALID_TARGET;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (typeof name !== 'string' || !/^[WE]\d+[NS]\d+$/.test(name)) return C.ERR_INVALID_ARGS;
        const a = worldXY(this.pos.roomName), b = worldXY(name);
        if (Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) > C.OBSERVER_RANGE && !effectOf(this, C.PWR_OPERATE_OBSERVER, true)) return C.ERR_NOT_IN_RANGE;
        W.observed[name] = W.time + 1; W.stats.observed = (W.stats.observed || 0) + 1;
        return C.OK;
    }
    get mineralType() {
        if (this.structureType !== 'lab') return undefined;
        for (const k in this.store) if (k !== 'energy' && this.store[k] > 0) return k;
        return undefined;
    }
    isActive() {
        const room = this.room; if (!room || !room.controller) return false;
        if (!this.my) return !!(this.owner && room.controller.owner && room.controller.owner.username === this.owner.username);
        const row = C.CONTROLLER_STRUCTURES[this.structureType];
        if (!row) return true;
        const cap = row[room.controller.level] || 0;
        const list = room.structures.filter(s => s.structureType === this.structureType && s.my);
        if (list.length <= cap) return true;
        if (this._off != null && this._offLevel == null) this._offLevel = room.controller.level;
        if (this._off != null && room.controller.level === this._offLevel) return !this._off;
        // newest first (matches what the live snapshot shows)
        const sorted = list.slice().sort((a, b) => (a.id < b.id ? 1 : -1));
        return sorted.indexOf(this) < cap;
    }
    destroy() {
        // Ours, or anything standing in a room we own.
        if (!this.my && !(this.room.controller && this.room.controller.my)) return C.ERR_NOT_OWNER;
        if (this.room.find(C.FIND_HOSTILE_CREEPS).length) return C.ERR_BUSY;
        W.logs.push('destroy() ' + this.structureType + (this.my ? '' : ' of ' + (this.owner ? this.owner.username : 'nobody')) + ' in ' + this.pos.roomName + ' at ' + W.time);
        destroyStructure(this, true); return C.OK;
    }
    notifyWhenAttacked(enabled) { if (!this.my) return C.ERR_NOT_OWNER; if (typeof enabled !== 'boolean') return C.ERR_INVALID_ARGS; this._notify = enabled; return C.OK; }
    // spawn
    spawnCreep(body, name, opts) {
        if (this.structureType !== 'spawn') return C.ERR_INVALID_TARGET;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (this.spawning) return C.ERR_BUSY;
        if (W.creeps[name]) return C.ERR_NAME_EXISTS;
        if (!body || !body.length || body.length > 50) return C.ERR_INVALID_ARGS;
        let cost = 0; for (const p of body) { if (!(p in C.BODYPART_COST)) return C.ERR_INVALID_ARGS; cost += C.BODYPART_COST[p]; }
        const room = this.room;
        if (room.energyAvailable < cost) return C.ERR_NOT_ENOUGH_ENERGY;
        // deduct: spawns then extensions (active only)
        let left = cost;
        const pool = room.structures.filter(s => (s.structureType === 'spawn' || s.structureType === 'extension') && s.my && s.isActive());
        for (const s of pool) { const take = Math.min(left, s.store.energy || 0); s.store.energy = (s.store.energy || 0) - take; left -= take; if (!left) break; }
        if (opts && opts.memory) { Memory.creeps = Memory.creeps || {}; Memory.creeps[name] = JSON.parse(JSON.stringify(opts.memory)); }
        const creep = new Creep(this.pos.x, this.pos.y, this.pos.roomName, name, body.map(t => ({ type: t, hits: 100 })));
        creep.spawning = true; creep.ticksToLive = undefined;
        W.creeps[name] = creep; W.objects[creep.id] = creep;
        const need = Math.ceil(body.length * 3 * (effectOf(this, C.PWR_OPERATE_SPAWN) || 1));
        this.spawning = { name, needTime: need, remainingTime: need, directions: opts && opts.directions, creep };
        W.stats.spawned++;
        return C.OK;
    }
    recycleCreep(creep) {
        if (!this.pos.isNearTo(creep)) return C.ERR_NOT_IN_RANGE;
        killCreep(creep, true); return C.OK;
    }
    renewCreep() { return C.ERR_BUSY; }
    // tower
    // Like the game: 600 damage, 400 healing and 800 repair up to range 5, falling to a quarter at range 20.
    attack(t) {
        return this._towerAct(t, () => {
            if (t.hits == null) return;
            const dmg = Math.floor(towerPower(C.TOWER_POWER_ATTACK, this.pos.getRangeTo(t)) * (effectOf(this, C.PWR_OPERATE_TOWER) || 1));
            if (t._takeDamage) t._takeDamage(dmg); else t.hits -= dmg;
            logEvent(this.pos.roomName, { event: C.EVENT_ATTACK, objectId: this.id, data: { targetId: t.id, damage: dmg, attackType: C.EVENT_ATTACK_TYPE_RANGED } });
        });
    }
    heal(t) { return this._towerAct(t, () => { t.hits = Math.min(t.hitsMax, t.hits + towerPower(C.TOWER_POWER_HEAL, this.pos.getRangeTo(t))); W.stats.towerHeals = (W.stats.towerHeals || 0) + 1; }); }
    repair(t) { return this._towerAct(t, () => { t.hits = Math.min(t.hitsMax, t.hits + towerPower(C.TOWER_POWER_REPAIR, this.pos.getRangeTo(t))); W.stats.towerRepairs = (W.stats.towerRepairs || 0) + 1; }); }
    _towerAct(t, fn) {
        if (this.structureType !== 'tower') return C.ERR_INVALID_TARGET;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if ((this.store.energy || 0) < 10) return C.ERR_NOT_ENOUGH_ENERGY;
        if (!t || !t.pos || t.pos.roomName !== this.pos.roomName) return C.ERR_INVALID_TARGET;
        if (this._acted === W.time) return C.ERR_BUSY;
        this._acted = W.time; this.store.energy -= 10; fn(); return C.OK;
    }
    // link
    transferEnergy(target, amount) {
        if (this.structureType !== 'link') return C.ERR_INVALID_TARGET;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (this.cooldown > 0) return C.ERR_TIRED;
        amount = amount || this.store.energy || 0;
        if ((this.store.energy || 0) < amount) return C.ERR_NOT_ENOUGH_RESOURCES;
        if (target.store.getFreeCapacity('energy') < amount) return C.ERR_FULL;
        this.store.energy -= amount; target.store.energy = (target.store.energy || 0) + Math.floor(amount * 0.97);
        this.cooldown = this.pos.getRangeTo(target); return C.OK;
    }
    // terminal
    send(res, amount, dest) {
        if (this.structureType !== 'terminal') return C.ERR_INVALID_TARGET;
        if (!this.my) return C.ERR_NOT_OWNER;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (this.cooldown > 0) return C.ERR_TIRED;
        if (!C.RESOURCES_ALL.includes(res) || !(amount >= C.TERMINAL_MIN_SEND)) return C.ERR_INVALID_ARGS;
        if (!terminalLink(this.pos.roomName, dest)) { W.stats.sendsNoPath = (W.stats.sendsNoPath || 0) + 1; return C.ERR_NO_PATH; }
        const feeOf = n => Math.ceil(Game.market.calcTransactionCost(n, this.pos.roomName, dest) * (effectOf(this, C.PWR_OPERATE_TERMINAL) || 1));
        let fee = feeOf(amount);
        const needEnergy = fee + (res === 'energy' ? amount : 0);
        if ((this.store[res] || 0) < amount || (this.store.energy || 0) < needEnergy) return C.ERR_NOT_ENOUGH_RESOURCES;
        const room = W.rooms[dest]; const t = room && room.structures.find(s => s.structureType === 'terminal' && s.owner && room.controller && room.controller.owner && s.owner.username === room.controller.owner.username);
        // Like the game: the call is accepted, but only what fits into the other terminal
        // goes, for the fee of that much (nothing at all, and no cooldown, when that one is full).
        if (t) {
            const fits = Math.min(amount, Math.max(0, t.store.getFreeCapacity()));
            if (!(fits > 0)) { W.stats.sendsFull = (W.stats.sendsFull || 0) + 1; return C.OK; }
            if (fits < amount) { amount = fits; fee = feeOf(amount); W.stats.sendsCut = (W.stats.sendsCut || 0) + 1; }
        }
        this.store[res] -= amount; this.store.energy = (this.store.energy || 0) - fee;
        if (!this.store[res]) delete this.store[res];
        if (t) t.store[res] = (t.store[res] || 0) + amount;
        W.stats.sent = W.stats.sent || {}; W.stats.sent[res] = (W.stats.sent[res] || 0) + amount; W.stats.sendFees = (W.stats.sendFees || 0) + fee;
        this.cooldown = C.TERMINAL_COOLDOWN; return C.OK;
    }
    // lab
    runReaction(a, b) {
        if (this.structureType !== 'lab' || !this.my) return C.ERR_INVALID_TARGET;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (this.cooldown > 0) return C.ERR_TIRED;
        if (!a || !b || a.structureType !== 'lab' || b.structureType !== 'lab' || a === this || b === this) return C.ERR_INVALID_TARGET;
        if (this.pos.getRangeTo(a) > 2 || this.pos.getRangeTo(b) > 2) return C.ERR_NOT_IN_RANGE;
        const ta = a.mineralType, tb = b.mineralType;
        // PWR_OPERATE_LAB on the lab that reacts: 2 to 10 units more a run, of each reagent too.
        const amount = C.LAB_REACTION_AMOUNT + effectOf(this, C.PWR_OPERATE_LAB);
        if (!ta || !tb || a.store[ta] < amount || b.store[tb] < amount) return C.ERR_NOT_ENOUGH_RESOURCES;
        const product = C.REACTIONS[ta] && C.REACTIONS[ta][tb];
        if (!product || (this.mineralType && this.mineralType !== product)) return C.ERR_INVALID_ARGS;
        if ((this.store[product] || 0) + amount > C.LAB_MINERAL_CAPACITY) return C.ERR_FULL;
        a.store[ta] -= amount; b.store[tb] -= amount;
        this.store[product] = (this.store[product] || 0) + amount;
        this.cooldown = C.REACTION_TIME[product];
        W.stats.reactions = W.stats.reactions || {}; W.stats.reactions[product] = (W.stats.reactions[product] || 0) + amount;
        const by = W.stats.reactionsBy = W.stats.reactionsBy || {};
        const mine = by[this.room.name] = by[this.room.name] || {};
        mine[product] = (mine[product] || 0) + amount;
        return C.OK;
    }
    // Like the game: the first pair of reagents (either order) that fits what the two labs
    // hold already; lab1 takes the first of the pair, lab2 the second.
    reverseReaction(lab1, lab2) {
        if (this.structureType !== 'lab' || !this.my) return C.ERR_NOT_OWNER;
        if (this.cooldown > 0) return C.ERR_TIRED;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        for (const l of [lab1, lab2]) if (!l || l.structureType !== 'lab' || l === this) return C.ERR_INVALID_TARGET;
        if (this.pos.getRangeTo(lab1) > 2 || this.pos.getRangeTo(lab2) > 2) return C.ERR_NOT_IN_RANGE;
        if (lab1 === lab2) return C.ERR_INVALID_ARGS;
        const amount = C.LAB_REACTION_AMOUNT + effectOf(this, C.PWR_OPERATE_LAB);
        const m = this.mineralType;
        if (!m || this.store[m] < amount) return C.ERR_NOT_ENOUGH_RESOURCES;
        let v = null;
        for (const r1 in C.REACTIONS) for (const r2 in C.REACTIONS[r1]) {
            if (!v && C.REACTIONS[r1][r2] === m && (!lab1.mineralType || lab1.mineralType === r1) && (!lab2.mineralType || lab2.mineralType === r2)) v = [r1, r2];
        }
        if (!v) return C.ERR_INVALID_ARGS;
        if ((lab1.store[v[0]] || 0) + amount > C.LAB_MINERAL_CAPACITY || (lab2.store[v[1]] || 0) + amount > C.LAB_MINERAL_CAPACITY) return C.ERR_FULL;
        this.store[m] -= amount;
        lab1.store[v[0]] = (lab1.store[v[0]] || 0) + amount;
        lab2.store[v[1]] = (lab2.store[v[1]] || 0) + amount;
        this.cooldown = C.REACTION_TIME[m];
        W.stats.reversed = W.stats.reversed || {}; W.stats.reversed[m] = (W.stats.reversed[m] || 0) + amount;
        return C.OK;
    }
    boostCreep(creep, count) {
        if (this.structureType !== 'lab' || !this.my) return C.ERR_INVALID_TARGET;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (!creep || !creep.body || creep.spawning) return C.ERR_INVALID_TARGET;
        if (!this.pos.isNearTo(creep)) return C.ERR_NOT_IN_RANGE;
        const type = this.mineralType;
        if (!type || this.store[type] < C.LAB_BOOST_MINERAL || (this.store.energy || 0) < C.LAB_BOOST_ENERGY) return C.ERR_NOT_ENOUGH_RESOURCES;
        let parts = creep.body.filter(p => !p.boost && C.BOOSTS[p.type] && C.BOOSTS[p.type][type]);
        if (!parts.length) return C.ERR_NOT_FOUND;
        if (count) parts = parts.slice(0, count);
        for (const p of parts) {
            if (this.store[type] < C.LAB_BOOST_MINERAL || (this.store.energy || 0) < C.LAB_BOOST_ENERGY) break;
            p.boost = type; this.store[type] -= C.LAB_BOOST_MINERAL; this.store.energy -= C.LAB_BOOST_ENERGY;
            W.stats.boosted = W.stats.boosted || {}; W.stats.boosted[type] = (W.stats.boosted[type] || 0) + 1;
        }
        return C.OK;
    }
    // Like the game: the checks of StructureLab.unboostCreep in its order, and an intent that is
    // carried out at the end of the tick (applyUnboosts), one per lab.
    unboostCreep(creep) {
        if (this.structureType !== 'lab') return C.ERR_INVALID_TARGET;
        if (!creep || !(creep instanceof Creep) || creep._pc || W.objects[creep.id] !== creep) return C.ERR_INVALID_TARGET;
        if (!this.my || !creep.my) return C.ERR_NOT_OWNER;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (this.cooldown > 0) return C.ERR_TIRED;
        if (!creep.body.some(p => p.boost)) return C.ERR_NOT_FOUND;
        if (!this.pos.isNearTo(creep)) return C.ERR_NOT_IN_RANGE;
        W.unboosts = W.unboosts || {}; W.unboosts[this.id] = { lab: this, creep };
        return C.OK;
    }
    // factory
    produce(res) {
        if (this.structureType !== 'factory' || !this.my) return C.ERR_INVALID_TARGET;
        if (!this.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (this.cooldown > 0) return C.ERR_TIRED;
        const recipe = C.COMMODITIES[res]; if (!recipe) return C.ERR_INVALID_ARGS;
        for (const k in recipe.components) if ((this.store[k] || 0) < recipe.components[k]) return C.ERR_NOT_ENOUGH_RESOURCES;
        if (this.store.getFreeCapacity() < recipe.amount) return C.ERR_FULL;
        for (const k in recipe.components) this.store[k] -= recipe.components[k];
        this.store[res] = (this.store[res] || 0) + recipe.amount; this.cooldown = recipe.cooldown;
        W.stats.produced = W.stats.produced || {}; W.stats.produced[res] = (W.stats.produced[res] || 0) + recipe.amount;
        return C.OK;
    }
}
class Controller extends RoomObject {
    constructor(x, y, r, o) {
        super(x, y, r); this.structureType = 'controller';
        this.level = o.level || 0; this.progress = o.progress || 0;
        this.my = o.user === ME; this.owner = o.user ? { username: o.user === ME ? MY_NAME : (o.username || 'other') } : undefined;
        this.ticksToDowngrade = o.downgradeTime ? Math.max(1, o.downgradeTime - W.time) : C.CONTROLLER_DOWNGRADE[this.level];
        this.safeModeAvailable = o.safeModeAvailable || 0; this.safeMode = undefined;
        this.safeModeCooldown = o.safeModeCooldown && o.safeModeCooldown > W.time ? o.safeModeCooldown - W.time : undefined;
        this.sign = o.sign ? { text: o.sign.text, username: MY_NAME } : undefined;
        this.reservation = o.reservation && o.reservation.endTime > W.time
            ? { username: o.reservation.user === ME ? MY_NAME : (o.reservation.username || 'other'), ticksToEnd: o.reservation.endTime - W.time } : undefined;
        this.hits = undefined; this.isPowerEnabled = !!o.isPowerEnabled;
        this.upgradeBlocked = o.upgradeBlocked && o.upgradeBlocked > W.time ? o.upgradeBlocked - W.time : undefined;
        if (o.safeMode && o.safeMode > W.time) this.safeMode = o.safeMode - W.time;
    }
    get progressTotal() { return C.CONTROLLER_LEVELS[this.level]; }
    unclaim() { if (!this.my) return C.ERR_NOT_OWNER; this.my = false; this.owner = undefined; this.level = 0; this.progress = 0; W.logs.push('UNCLAIMED ' + this.pos.roomName); return C.OK; }
    /** Like the engine: a charge, no cooldown or attack block, a controller not half-way down, and no other room of ours in safe mode. */
    activateSafeMode() {
        if (!this.my) return C.ERR_NOT_OWNER;
        if (!this.safeModeAvailable) return C.ERR_NOT_ENOUGH_RESOURCES;
        if (this.safeModeCooldown || this.upgradeBlocked > 0 ||
            this.ticksToDowngrade < C.CONTROLLER_DOWNGRADE[this.level] / 2 - C.CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD) return C.ERR_TIRED;
        for (const rn in W.rooms) { const c = W.rooms[rn].controller; if (c && c.my && c.safeMode) return C.ERR_BUSY; }
        this.safeModeAvailable--; this.safeMode = C.SAFE_MODE_DURATION; this.safeModeCooldown = C.SAFE_MODE_COOLDOWN;
        W.stats.safeModes = (W.stats.safeModes || 0) + 1;
        W.logs.push('SAFE MODE in ' + this.pos.roomName + ' at tick ' + W.time);
        return C.OK;
    }
}

class Creep extends RoomObject {
    constructor(x, y, r, name, body) {
        super(x, y, r); this.name = name; this.body = body; this.my = true; this.owner = { username: MY_NAME };
        this.hitsMax = body.length * 100; this.hits = this.hitsMax; this.fatigue = 0; this.spawning = false; this.ticksToLive = 1500;
        // Like the engine: 50 per live CARRY part, a boosted one (KH, KH2O, XKH2O) holds 2, 3 or 4 times that.
        // (Worked out once a tick: the script asks for it all the time.)
        this.store = makeStore(() => {
            if (this._capAt !== W.time) { this._capAt = W.time; this._cap = this._power('carry', 'capacity') * C.CARRY_CAPACITY; }
            return this._cap;
        }, {});
        this._acts = {}; this._moveIntent = null;
    }
    get memory() { Memory.creeps = Memory.creeps || {}; return Memory.creeps[this.name] || (Memory.creeps[this.name] = {}); }
    set memory(v) { Memory.creeps[this.name] = v; }
    get hits() { return this._hits; }
    /** Like the engine: damage empties the body from its first part on, healing fills it back from the last. */
    set hits(v) {
        this._hits = v;
        let left = Math.max(0, v);
        for (let i = this.body.length - 1; i >= 0; i--) { const h = Math.min(100, left); this.body[i].hits = h; left -= h; }
    }
    getActiveBodyparts(type) { return this.body.filter(p => p.type === type && p.hits > 0).length; }
    /** Like the engine: ours only, not while spawning, a boolean and nothing else. The mail itself: attackMail(). */
    notifyWhenAttacked(enabled) {
        if (!this.my) return C.ERR_NOT_OWNER;
        if (this.spawning) return C.ERR_BUSY;
        if (typeof enabled !== 'boolean') return C.ERR_INVALID_ARGS;
        if (enabled !== (this._notify !== false)) W.stats.notifyIntents = (W.stats.notifyIntents || 0) + 1;
        this._notify = enabled; return C.OK;
    }
    /** Damage like the engine: it empties the body from the front, and a boosted TOUGH part takes only its share (GO 0.7, GHO2 0.5, XGHO2 0.3). Returns the hits lost. */
    _takeDamage(dmg) {
        let left = dmg; let lost = 0;
        for (const p of this.body) {
            if (left <= 0) break;
            if (p.hits <= 0) continue;
            const b = p.type === 'tough' && p.boost && C.BOOSTS.tough[p.boost];
            const f = b && b.damage ? b.damage : 1;
            const take = Math.min(p.hits, left * f);
            lost += take; left -= take / f;
        }
        lost += Math.max(0, left);
        this.hits -= lost;
        return lost;
    }
    /** Live parts of a type, boosted ones counted by their multiplier for `effect`. */
    _power(type, effect) {
        let n = 0;
        for (const p of this.body) {
            if (p.type !== type || p.hits <= 0) continue;
            const b = p.boost && C.BOOSTS[type] && C.BOOSTS[type][p.boost];
            n += b && b[effect] ? b[effect] : 1;
        }
        return n;
    }
    /** What boosted WORK parts add to an action on top of `power` per part, like the engine: the strongest `count` parts count. */
    _bonus(effect, power, count) {
        const extra = [];
        for (const p of this.body) {
            const b = p.type === 'work' && p.hits > 0 && p.boost && C.BOOSTS.work[p.boost];
            if (b && b[effect] > 0) extra.push((b[effect] - 1) * power);
        }
        return extra.sort((a, b) => b - a).slice(0, count).reduce((a, b) => a + b, 0);
    }
    say() { return C.OK; }
    suicide() { killCreep(this, false); return C.OK; }
    _group(g) { if (this.spawning) return C.ERR_BUSY; if (this._acts[g] === W.time) return C.ERR_BUSY; this._acts[g] = W.time; return C.OK; }
    harvest(src) {
        if (!this.getActiveBodyparts('work')) return C.ERR_NO_BODYPART;
        if (src instanceof Mineral) return this._harvestMineral(src);
        if (!src || !(src instanceof Source)) return C.ERR_INVALID_TARGET;
        // A room owned or reserved by someone else cannot be harvested.
        const rc = this.room.controller;
        if (rc && ((rc.owner && !rc.my) || (rc.reservation && rc.reservation.username !== MY_NAME))) return C.ERR_NOT_OWNER;
        if (!this.pos.isNearTo(src)) return C.ERR_NOT_IN_RANGE;
        if (src.energy <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
        const g = this._group('work'); if (g !== C.OK) return g;
        const amount = Math.min(src.energy, this.getActiveBodyparts('work') * 2);
        src.energy -= amount; if (src.ticksToRegeneration == null) src.ticksToRegeneration = 300;
        const free = this.store.getFreeCapacity('energy');
        const into = Math.min(free, amount);
        if (into > 0) this.store.energy = (this.store.energy || 0) + into;
        const spill = amount - into;
        if (spill > 0) dropResource(this.pos, 'energy', spill);
        W.stats.harvested = (W.stats.harvested || 0) + amount;
        if (!rc || !rc.my) { W.stats.remote = W.stats.remote || {}; W.stats.remote[this.pos.roomName] = (W.stats.remote[this.pos.roomName] || 0) + amount; }
        return C.OK;
    }
    _harvestMineral(m) {
        if (!this.pos.isNearTo(m)) return C.ERR_NOT_IN_RANGE;
        const ex = this.room.structures.find(s => s.structureType === 'extractor' && s.pos.x === m.pos.x && s.pos.y === m.pos.y);
        if (!ex) return C.ERR_NOT_FOUND;
        // The extractor of a keeper room belongs to nobody: anyone may use it.
        if (ex.owner && !ex.my) return C.ERR_NOT_OWNER;
        if (ex.my && !ex.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (ex.cooldown > 0) return C.ERR_TIRED;
        if (m.mineralAmount <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
        const g = this._group('work'); if (g !== C.OK) return g;
        const amount = Math.min(m.mineralAmount, this.getActiveBodyparts('work') * C.HARVEST_MINERAL_POWER);
        m.mineralAmount -= amount; if (m.mineralAmount <= 0) m.ticksToRegeneration = C.MINERAL_REGEN_TIME;
        ex.cooldown = C.EXTRACTOR_COOLDOWN;
        const into = Math.min(this.store.getFreeCapacity(m.mineralType), amount);
        if (into > 0) this.store[m.mineralType] = (this.store[m.mineralType] || 0) + into;
        if (amount - into > 0) dropResource(this.pos, m.mineralType, amount - into);
        W.stats.mined = W.stats.mined || {}; W.stats.mined[m.mineralType] = (W.stats.mined[m.mineralType] || 0) + amount;
        return C.OK;
    }
    transfer(target, res, amount) {
        if (!target || !target.store) return C.ERR_INVALID_TARGET;
        if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
        // A store another player left in a room we own takes nothing in (live: nothing reached
        // MadDokMike's storage in W46N27 in two weeks), though it can be emptied.
        if (target.structureType && target.owner && !target.my && !target.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        const have = this.store[res] || 0; if (!have) return C.ERR_NOT_ENOUGH_RESOURCES;
        const g = this._group('carry'); if (g !== C.OK) return g;
        const free = target.store.getFreeCapacity(res);
        if (free <= 0) return C.ERR_FULL;
        const n = Math.min(have, free, amount || Infinity);
        this.store[res] -= n; if (!this.store[res]) delete this.store[res];
        // Energy a role brings into a storage or terminal (what a mine's haulers carry home).
        if (res === 'energy' && (target.structureType === 'storage' || target.structureType === 'terminal') && Memory.creeps && Memory.creeps[this.name]) {
            const role = Memory.creeps[this.name].role || '?';
            W.stats.banked = W.stats.banked || {}; W.stats.banked[role] = (W.stats.banked[role] || 0) + n;
        }
        // A load put into a lab: remembered for `labBounces` (withdraw).
        if (target.structureType === 'lab' && res !== 'energy') target._put = { res, t: W.time };
        target.store[res] = (target.store[res] || 0) + n; return C.OK;
    }
    withdraw(target, res, amount) {
        if (!target || !target.store) return C.ERR_INVALID_TARGET;
        if (target.structureType === 'nuker' || target.structureType === 'invaderCore' || target.structureType === 'powerBank') return C.ERR_INVALID_TARGET;
        if (!this.pos.isNearTo(target)) return C.ERR_NOT_IN_RANGE;
        // Somebody else's rampart on top locks the store.
        if (target.structureType && this.room.structures.some(s => s.structureType === 'rampart' && s.owner && !s.my && !s.isPublic && s.pos.x === target.pos.x && s.pos.y === target.pos.y)) return C.ERR_NOT_OWNER;
        const have = target.store[res] || 0; if (!have) return C.ERR_NOT_ENOUGH_RESOURCES;
        const free = this.store.getFreeCapacity(res); if (free <= 0) return C.ERR_FULL;
        const g = this._group('carry'); if (g !== C.OK) return g;
        const n = Math.min(have, free, amount || Infinity);
        // Taken out of a lab within three ticks of a creep putting it in: a load carried in and out again (by room).
        if (target.structureType === 'lab' && target._put && target._put.res === res && W.time - target._put.t <= 3) {
            const b = W.stats.labBounces = W.stats.labBounces || {}; b[target.room.name] = (b[target.room.name] || 0) + 1;
        }
        target.store[res] -= n; if (!target.store[res]) delete target.store[res];
        this.store[res] = (this.store[res] || 0) + n; return C.OK;
    }
    pickup(r) {
        if (!(r instanceof Resource)) return C.ERR_INVALID_TARGET;
        if (!this.pos.isNearTo(r)) return C.ERR_NOT_IN_RANGE;
        const free = this.store.getFreeCapacity(r.resourceType); if (free <= 0) return C.ERR_FULL;
        // An intent of its own: the game carries out a pickup and a withdraw (or transfer) of the same tick.
        const g = this._group('pickup'); if (g !== C.OK) return g;
        const n = Math.min(free, r.amount); r.amount -= n; this.store[r.resourceType] = (this.store[r.resourceType] || 0) + n;
        if (r.amount <= 0) removeResource(r); return C.OK;
    }
    drop(res, amount) { const g = this._group('carry'); if (g !== C.OK) return g; const n = Math.min(this.store[res] || 0, amount || Infinity); this.store[res] -= n; if (!this.store[res]) delete this.store[res]; dropResource(this.pos, res, n); return C.OK; }
    build(site) {
        if (!(site instanceof ConstructionSite) || site._done) return C.ERR_INVALID_TARGET;
        if (!this.pos.inRangeTo(site, 3)) return C.ERR_NOT_IN_RANGE;
        const work = this.getActiveBodyparts('work'); if (!work) return C.ERR_NO_BODYPART;
        const e = this.store.energy || 0; if (!e) return C.ERR_NOT_ENOUGH_RESOURCES;
        const g = this._group('work'); if (g !== C.OK) return g;
        const left = site.progressTotal - site.progress;
        const n = Math.min(work * 5, e, left);
        // Boosted WORK parts (LH, LH2O, XLH2O) add progress for the same energy.
        this.store.energy -= n; site.progress += Math.min(left, Math.floor(n + this._bonus('build', 5, n))); W.stats.buildEnergy = (W.stats.buildEnergy || 0) + n;
        if (site.progress >= site.progressTotal) completeSite(site);
        return C.OK;
    }
    repair(s) {
        if (!s || s.hits == null) return C.ERR_INVALID_TARGET;
        if (!this.pos.inRangeTo(s, 3)) return C.ERR_NOT_IN_RANGE;
        const work = this.getActiveBodyparts('work'); if (!work) return C.ERR_NO_BODYPART;
        const e = this.store.energy || 0; if (!e) return C.ERR_NOT_ENOUGH_RESOURCES;
        const g = this._group('work'); if (g !== C.OK) return g;
        const n = Math.min(work, e); this.store.energy -= n; W.stats.repairEnergy = (W.stats.repairEnergy || 0) + n;
        // Boosted WORK parts mend more for the same energy.
        s.hits = Math.min(s.hitsMax, s.hits + n * 100 + Math.floor(this._bonus('repair', 100, n))); return C.OK;
    }
    upgradeController(ctrl) {
        if (!(ctrl instanceof Controller) || !ctrl.my) return C.ERR_INVALID_TARGET;
        if (!this.pos.inRangeTo(ctrl, 3)) return C.ERR_NOT_IN_RANGE;
        const work = this.getActiveBodyparts('work'); if (!work) return C.ERR_NO_BODYPART;
        const e = this.store.energy || 0; if (!e) return C.ERR_NOT_ENOUGH_RESOURCES;
        const g = this._group('work'); if (g !== C.OK) return g;
        let n = Math.min(work, e);
        if (ctrl.level === 8) { ctrl._up = ctrl._up || {}; const used = ctrl._up[W.time] || 0; n = Math.min(n, 15 + effectOf(ctrl, C.PWR_OPERATE_CONTROLLER) - used); if (n <= 0) return C.ERR_FULL; ctrl._up[W.time] = used + n; }
        // Boosted WORK parts add more progress for the same energy.
        const points = Math.floor(n * this._power('work', 'upgradeController') / work);
        this.store.energy -= n; ctrl.progress += points; W.stats.upgraded = (W.stats.upgraded || 0) + points; W.stats.upgradeEnergy = (W.stats.upgradeEnergy || 0) + n;
        const ub = W.stats.upgradedBy = W.stats.upgradedBy || {}; ub[ctrl.pos.roomName] = (ub[ctrl.pos.roomName] || 0) + points;
        ctrl.ticksToDowngrade = Math.min(C.CONTROLLER_DOWNGRADE[ctrl.level], ctrl.ticksToDowngrade + 100);
        if (ctrl.level < 8 && ctrl.progress >= ctrl.progressTotal) { ctrl.progress -= ctrl.progressTotal; ctrl.level++; ctrl.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[ctrl.level]; W.logs.push(ctrl.pos.roomName + ' reached RCL' + ctrl.level + ' at tick ' + W.time); }
        return C.OK;
    }
    signController(ctrl, text) { if (!this.pos.isNearTo(ctrl)) return C.ERR_NOT_IN_RANGE; ctrl.sign = { text, username: MY_NAME }; return C.OK; }
    attackController(ctrl) {
        if (!this.pos.isNearTo(ctrl)) return C.ERR_NOT_IN_RANGE;
        const n = this.getActiveBodyparts('claim'); if (!n) return C.ERR_NO_BODYPART;
        if (ctrl.my || (!ctrl.owner && !ctrl.reservation)) return C.ERR_INVALID_TARGET;
        if (ctrl.upgradeBlocked || ctrl.safeMode) return C.ERR_TIRED;
        // An owned controller is blocked for 1000 ticks afterwards (same-tick hits all land, the block
        // starts next tick); a reservation just loses a tick per CLAIM part, every tick.
        if (ctrl.owner) { ctrl.ticksToDowngrade -= C.CONTROLLER_CLAIM_DOWNGRADE * n; ctrl._blockNext = C.CONTROLLER_ATTACK_BLOCKED_UPGRADE; }
        else { ctrl.reservation.ticksToEnd -= n; if (ctrl.reservation.ticksToEnd <= 0) ctrl.reservation = undefined; return C.OK; }
        W.stats.controllerAttacks = (W.stats.controllerAttacks || 0) + 1;
        W.logs.push('CONTROLLER ATTACK ' + ctrl.pos.roomName + ' x' + n + ' at ' + W.time + ' (downgrade ' + ctrl.ticksToDowngrade + ')');
        return C.OK;
    }
    claimController(ctrl) {
        if (!ctrl || !(ctrl instanceof Controller)) return C.ERR_INVALID_TARGET;
        if (!this.pos.isNearTo(ctrl)) return C.ERR_NOT_IN_RANGE; if (!this.getActiveBodyparts('claim')) return C.ERR_NO_BODYPART;
        // Owned, or locked by somebody else's reservation: not a controller that can be claimed.
        if (ctrl.owner || (ctrl.reservation && ctrl.reservation.username !== MY_NAME)) return C.ERR_INVALID_TARGET;
        // Like the game: no more rooms than the GCL level (a claimer already on its way when the
        // last slot was taken used to claim one more here).
        if (Object.keys(W.rooms).filter(n => W.rooms[n].controller && W.rooms[n].controller.my).length >= W.gcl) return C.ERR_GCL_NOT_ENOUGH;
        ctrl.reservation = undefined; ctrl.my = true; ctrl.level = 1; ctrl.owner = { username: MY_NAME }; ctrl.ticksToDowngrade = 20000;
        W.logs.push('CLAIMED ' + ctrl.pos.roomName + ' at ' + W.time + ' by ' + this.name);
        return C.OK;
    }
    reserveController(ctrl) {
        if (!ctrl || !(ctrl instanceof Controller)) return C.ERR_INVALID_TARGET;
        if (!this.pos.isNearTo(ctrl)) return C.ERR_NOT_IN_RANGE;
        const n = this.getActiveBodyparts('claim'); if (!n) return C.ERR_NO_BODYPART;
        if (ctrl.owner || (ctrl.reservation && ctrl.reservation.username !== MY_NAME)) return C.ERR_INVALID_TARGET;
        if (!ctrl.reservation) ctrl.reservation = { username: MY_NAME, ticksToEnd: 1 };
        ctrl.reservation.ticksToEnd = Math.min(C.CONTROLLER_RESERVE_MAX, ctrl.reservation.ticksToEnd + n * C.CONTROLLER_RESERVE);
        return C.OK;
    }
    attack(t) { if (!t || t.hits == null) return C.ERR_INVALID_TARGET; if (!this.pos.isNearTo(t)) return C.ERR_NOT_IN_RANGE; const g = this._group('work'); if (g !== C.OK) return g; strike(this, t, 30 * this._power('attack', 'attack')); return C.OK; }
    rangedAttack(t) { if (!t || t.hits == null) return C.ERR_INVALID_TARGET; if (!this.pos.inRangeTo(t, 3)) return C.ERR_NOT_IN_RANGE; if (this._acts.ranged === W.time) return C.ERR_BUSY; this._acts.ranged = W.time; strike(this, t, 10 * this._power('ranged_attack', 'rangedAttack')); return C.OK; }
    /** Every hostile creep and owned hostile structure within 3 tiles: 10, 4 and 1 per part at range 1, 2 and 3. */
    rangedMassAttack() {
        if (this._acts.ranged === W.time) return C.ERR_BUSY; this._acts.ranged = W.time;
        const power = this._power('ranged_attack', 'rangedMassAttack'); if (!power) return C.ERR_NO_BODYPART;
        const room = this.room; const hit = new Set();
        for (const o of room.creeps.filter(c => !c.my && !c.spawning).concat(room.structures.filter(s => s.owner && !s.my && s.hits != null))) {
            const d = this.pos.getRangeTo(o); if (d > 3) continue;
            const t = coverOf(o) || o; if (hit.has(t)) continue; hit.add(t);
            strike(this, t, power * (d <= 1 ? 10 : d === 2 ? 4 : 1), true);
        }
        return C.OK;
    }
    heal(t) { if (!this.pos.isNearTo(t)) return C.ERR_NOT_IN_RANGE; this._acts.work = W.time; healLater(this, t, 12 * this._power('heal', 'heal')); return C.OK; }
    rangedHeal(t) { if (!this.pos.inRangeTo(t, 3)) return C.ERR_NOT_IN_RANGE; healLater(this, t, 4 * this._power('heal', 'rangedHeal')); return C.OK; }
    move(dir) {
        if (this.spawning) return C.ERR_BUSY;
        if (this.fatigue > 0) return C.ERR_TIRED;
        const d = { 1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1] }[dir];
        if (!d) return C.ERR_INVALID_ARGS;
        this._moveIntent = { x: this.pos.x + d[0], y: this.pos.y + d[1] }; return C.OK;
    }
    moveTo(a, b, c) {
        let target, opts;
        if (typeof a === 'number') { target = new RoomPosition(a, b, this.pos.roomName); opts = c || {}; }
        else { target = toPos(a); opts = b || {}; }
        if (!target) return C.ERR_INVALID_TARGET;
        if (this.spawning) return C.ERR_BUSY;
        const range = opts.range || 0;
        if (target.roomName === this.pos.roomName && this.pos.inRangeTo(target, range)) return C.OK;
        if (this.fatigue > 0) return C.ERR_TIRED;
        W.stats.moveToCalls = (W.stats.moveToCalls || 0) + 1;
        // Like the game: one search to the target, across rooms when it lies in another one (16 rooms at
        // most, opts.maxOps); when the search gives up, the creep walks to the tile nearest the target.
        // The path is kept for reusePath ticks from the search (creep.memory._move in the game) and
        // not looked for again in between, even when it has run out short of the target: then the
        // answer is ERR_NO_PATH until the time is up. A creep pushed off its path searches again.
        const cross = target.roomName !== this.pos.roomName;
        const key = target.x + ',' + target.y + ',' + target.roomName;
        const reuse = opts.reusePath != null ? opts.reusePath : 5;
        let cached = this._path;
        if (cached && (cached.key !== key || W.time > cached.time + reuse || cached.room !== this.pos.roomName)) cached = this._path = null;
        if (cached) {
            const idx = cached.path.findIndex(p => p.x === this.pos.x && p.y === this.pos.y);
            if (idx !== -1) { cached.path.splice(0, idx + 1); cached.at = { x: this.pos.x, y: this.pos.y }; }
            if (!cached.path.length) return this.pos.isNearTo(target) ? C.OK : C.ERR_NO_PATH;
            if (cached.at.x === this.pos.x && cached.at.y === this.pos.y) {
                this._moveIntent = { x: cached.path[0].x, y: cached.path[0].y, fromPath: true };
                return C.OK;
            }
        }
        const res = PathFinder.search(this.pos, { pos: target, range: cross ? Math.max(1, range) : range }, {
            roomCallback: (name) => {
                const room = W.rooms[name]; if (!room) return false;
                let m = roomMatrix(room, opts.ignoreCreeps !== false ? null : this);
                if (opts.costCallback) { m = m.clone(); const r = opts.costCallback(name, m); if (r instanceof CostMatrix) m = r; }
                return m;
            },
            plainCost: opts.plainCost || 2, swampCost: opts.swampCost || 10,
            maxOps: opts.maxOps || (cross ? 20000 : 2000), maxRooms: cross ? (opts.maxRooms || 16) : 1,
        });
        W.stats.pathSearches = (W.stats.pathSearches || 0) + 1;
        // Only the part inside this room is kept.
        const path = [];
        for (const p of res.path) { if (p.roomName !== this.pos.roomName) break; path.push(p); }
        this._path = { key, path, time: W.time, room: this.pos.roomName, at: { x: this.pos.x, y: this.pos.y }, incomplete: res.incomplete };
        if (!path.length) return C.ERR_NO_PATH;
        this._moveIntent = { x: path[0].x, y: path[0].y, fromPath: true };
        return C.OK;
    }
}

/* ---------------- Power ---------------- */
function gplLevel() { return Math.floor(Math.pow(W.power / C.POWER_LEVEL_MULTIPLY, 1 / C.POWER_LEVEL_POW)); }
function gplInfo() {
    const level = gplLevel();
    const base = Math.pow(level, C.POWER_LEVEL_POW) * C.POWER_LEVEL_MULTIPLY;
    return { level, progress: W.power - base, progressTotal: Math.pow(level + 1, C.POWER_LEVEL_POW) * C.POWER_LEVEL_MULTIPLY - base };
}
/** What an active power effect on this object is worth (its `effect` value at that level), 0 without one; `flag`: just whether it is on. */
function effectOf(o, power, flag) {
    const e = o && o.effects && o.effects.find(x => x.power === power && x.ticksRemaining > 0);
    if (!e) return 0;
    if (flag) return 1;
    const info = C.POWER_INFO[power];
    return info.effect ? info.effect[e.level - 1] : 1;
}
function tickEffects(o) {
    for (const e of o.effects) e.ticksRemaining--;
    o.effects = o.effects.filter(e => e.ticksRemaining > 0);
    if (!o.effects.length) o.effects = undefined;
}
function ctrl0(room) { return room.controller; }
function usedPowerLevels() { let n = 0; for (const k in W.powerCreeps) n += W.powerCreeps[k].level + 1; return n; }

/**
 * A power creep (operator). It belongs to the account (Game.powerCreeps) whether spawned or
 * not; spawned, it stands in a room like a creep without a body: it moves without fatigue
 * and carries 100 units per level.
 * Like the game's, it is not a Creep for the script: while the script runs (W.inScript) it
 * has no body, fatigue or spawning, no getActiveBodyparts and none of a creep's actions, so
 * code that treats it as a creep fails here as it would live.
 */
const NO_BODY = [];
const CREEP_ONLY = ['attack', 'attackController', 'build', 'claimController', 'dismantle', 'generateSafeMode', 'getActiveBodyparts',
    'harvest', 'heal', 'pull', 'rangedAttack', 'rangedHeal', 'rangedMassAttack', 'repair', 'reserveController', 'signController', 'upgradeController'];
class PowerCreep extends Creep {
    constructor(name, className) {
        super(0, 0, 'none', name, []);
        this._pc = true; this._key = '\u0000pc:' + name; this.className = className; this.level = 0; this.powers = {};
        this.pos = undefined; this.ticksToLive = undefined; this.spawnCooldownTime = undefined; this.shard = undefined;
        this.hitsMax = 1000; this._hits = 1000;
        this.store = makeStore(() => 100 * (this.level + 1), {});
    }
    get hits() { return this._hits; }
    set hits(v) { this._hits = v; }
    get room() { return this.pos ? W.rooms[this.pos.roomName] : undefined; }
    get memory() { Memory.powerCreeps = Memory.powerCreeps || {}; return Memory.powerCreeps[this.name] || (Memory.powerCreeps[this.name] = {}); }
    set memory(v) { Memory.powerCreeps = Memory.powerCreeps || {}; Memory.powerCreeps[this.name] = v; }
    get body() { return W.inScript ? undefined : NO_BODY; }
    set body(v) { }
    get fatigue() { return W.inScript ? undefined : 0; }
    set fatigue(v) { }
    get spawning() { return W.inScript ? undefined : false; }
    set spawning(v) { }
    _takeDamage(dmg) { this._hits -= dmg; return dmg; }
    _need() { return this.pos ? C.OK : C.ERR_BUSY; }
    move(d) { return this._need() || super.move(d); }
    moveTo(a, b, c) { return this._need() || super.moveTo(a, b, c); }
    transfer(a, b, c) { return this._need() || super.transfer(a, b, c); }
    withdraw(a, b, c) { return this._need() || super.withdraw(a, b, c); }
    pickup(a) { return this._need() || super.pickup(a); }
    drop(a, b) { return this._need() || super.drop(a, b); }
    suicide() { if (!this.pos) return C.ERR_BUSY; killCreep(this, false); return C.OK; }
    static create(name, className) {
        if (!name || W.powerCreeps[name]) return C.ERR_NAME_EXISTS;
        if (className !== C.POWER_CLASS.OPERATOR) return C.ERR_INVALID_ARGS;
        if (gplLevel() - usedPowerLevels() <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
        const pc = new PowerCreep(name, className);
        W.powerCreeps[name] = pc; W.objects[pc.id] = pc;
        W.logs.push('power creep ' + name + ' created at tick ' + W.time);
        return C.OK;
    }
    upgrade(power) {
        const info = C.POWER_INFO[power];
        if (!info || info.className !== this.className) return C.ERR_INVALID_ARGS;
        if (gplLevel() - usedPowerLevels() <= 0) return C.ERR_NOT_ENOUGH_RESOURCES;
        if (this.level >= C.POWER_CREEP_MAX_LEVEL) return C.ERR_FULL;
        const cur = this.powers[power] ? this.powers[power].level : 0;
        if (cur >= 5 || this.level < info.level[cur]) return C.ERR_FULL;
        this.level++; this.powers[power] = { level: cur + 1, cooldown: this.powers[power] ? this.powers[power].cooldown : 0 };
        this.hitsMax = 1000 * (this.level + 1); if (!this.pos) this._hits = this.hitsMax;
        W.logs.push('power creep ' + this.name + ' level ' + this.level + ': power ' + power + ' -> ' + (cur + 1) + ' at tick ' + W.time);
        return C.OK;
    }
    spawn(ps) {
        if (!ps || ps.structureType !== 'powerSpawn' || !ps.my) return C.ERR_INVALID_TARGET;
        if (!ps.isActive()) return C.ERR_RCL_NOT_ENOUGH;
        if (this.pos) return C.ERR_BUSY;
        if (this.spawnCooldownTime && this.spawnCooldownTime > Date.now()) return C.ERR_TIRED;
        this.pos = new RoomPosition(ps.pos.x, ps.pos.y, ps.pos.roomName);
        this.ticksToLive = C.POWER_CREEP_LIFE_TIME; this._hits = this.hitsMax; this.spawnCooldownTime = undefined; this.shard = 'sim';
        ps.room.creeps.push(this); W.creeps[this._key] = this;
        W.logs.push('power creep ' + this.name + ' spawned in ' + ps.pos.roomName + ' at tick ' + W.time);
        return C.OK;
    }
    renew(t) {
        if (!this.pos) return C.ERR_BUSY;
        if (!t || (t.structureType !== 'powerSpawn' && t.structureType !== 'powerBank')) return C.ERR_INVALID_TARGET;
        if (!this.pos.isNearTo(t)) return C.ERR_NOT_IN_RANGE;
        this.ticksToLive = C.POWER_CREEP_LIFE_TIME; W.stats.pcRenewed = (W.stats.pcRenewed || 0) + 1; return C.OK;
    }
    enableRoom(ctrl) {
        if (!this.pos) return C.ERR_BUSY;
        if (!(ctrl instanceof Controller)) return C.ERR_INVALID_TARGET;
        if (!this.pos.isNearTo(ctrl)) return C.ERR_NOT_IN_RANGE;
        ctrl.isPowerEnabled = true; W.logs.push('power enabled in ' + ctrl.pos.roomName + ' at tick ' + W.time); return C.OK;
    }
    usePower(power, target) {
        if (!this.pos) return C.ERR_BUSY;
        const info = C.POWER_INFO[power]; const mine = this.powers[power];
        if (!info) return C.ERR_INVALID_ARGS;
        if (!mine || !mine.level) return C.ERR_NO_BODYPART;
        const rc = this.room.controller;
        if (rc && !rc.isPowerEnabled) return C.ERR_INVALID_ARGS;
        if (mine.cooldown > 0) return C.ERR_TIRED;
        if (this._acts.power === W.time) return C.ERR_BUSY;
        const lvl = mine.level; const eff = info.effect ? info.effect[lvl - 1] : 1;
        const ops = Array.isArray(info.ops) ? info.ops[lvl - 1] : (info.ops || 0);
        if (info.range) {
            if (!target || !target.pos) return C.ERR_INVALID_TARGET;
            if (!this.pos.inRangeTo(target, info.range)) return C.ERR_NOT_IN_RANGE;
        }
        if ((this.store.ops || 0) < ops) return C.ERR_NOT_ENOUGH_RESOURCES;
        const want = {
            [C.PWR_OPERATE_SPAWN]: 'spawn', [C.PWR_OPERATE_TOWER]: 'tower', [C.PWR_OPERATE_STORAGE]: 'storage', [C.PWR_OPERATE_LAB]: 'lab',
            [C.PWR_OPERATE_OBSERVER]: 'observer', [C.PWR_OPERATE_TERMINAL]: 'terminal', [C.PWR_OPERATE_POWER]: 'powerSpawn',
            [C.PWR_OPERATE_CONTROLLER]: 'controller', [C.PWR_OPERATE_FACTORY]: 'factory',
        }[power];
        if (want && (!target || target.structureType !== want)) return C.ERR_INVALID_TARGET;
        if (power === C.PWR_REGEN_SOURCE && !(target instanceof Source)) return C.ERR_INVALID_TARGET;
        if (power === C.PWR_OPERATE_EXTENSION && !(target && ['storage', 'terminal', 'container'].includes(target.structureType))) return C.ERR_INVALID_TARGET;
        // A stronger effect of the same power already on the target.
        const on = target && target.effects && target.effects.find(e => e.power === power);
        if (on && on.level > lvl) return C.ERR_FULL;
        if (power === C.PWR_OPERATE_FACTORY && target.level && target.level !== lvl) return C.ERR_INVALID_TARGET;
        if (power === C.PWR_GENERATE_OPS) {
            const n = Math.min(eff, this.store.getFreeCapacity('ops'));
            if (n > 0) this.store.ops = (this.store.ops || 0) + n;
            if (eff - n > 0) dropResource(this.pos, 'ops', eff - n);
            W.stats.ops = (W.stats.ops || 0) + eff;
        } else if (power === C.PWR_OPERATE_EXTENSION) {
            const room = this.room;
            const ext = room.structures.filter(s => s.structureType === 'extension' && s.my && s.isActive());
            let cap = 0; for (const e of ext) cap += e.store.getCapacity('energy');
            let left = Math.min(target.store.energy || 0, Math.floor(cap * eff));
            ext.sort((a, b) => a.pos.getRangeTo(target) - b.pos.getRangeTo(target));
            let sent = 0;
            for (const e of ext) { const n = Math.min(left, e.store.getFreeCapacity('energy')); if (n <= 0) continue; e.store.energy = (e.store.energy || 0) + n; left -= n; sent += n; if (left <= 0) break; }
            target.store.energy -= sent; W.stats.extensionFill = (W.stats.extensionFill || 0) + sent;
        } else {
            const dur = Array.isArray(info.duration) ? info.duration[lvl - 1] : info.duration;
            if (dur) {
                target.effects = (target.effects || []).filter(e => e.power !== power);
                target.effects.push({ power, effect: power, level: lvl, ticksRemaining: dur });
            }
            if (power === C.PWR_OPERATE_FACTORY) target.level = lvl;
        }
        if (ops) { this.store.ops -= ops; if (!this.store.ops) delete this.store.ops; }
        mine.cooldown = info.cooldown; this._acts.power = W.time;
        W.stats.powers = W.stats.powers || {}; W.stats.powers[power] = (W.stats.powers[power] || 0) + 1;
        return C.OK;
    }
}
for (const k of CREEP_ONLY) {
    const inner = k === 'getActiveBodyparts' ? () => 0 : Creep.prototype[k];
    Object.defineProperty(PowerCreep.prototype, k, { configurable: true, get() { return W.inScript ? undefined : inner; } });
}

/* ---------------- Room ---------------- */
class Room {
    constructor(name, terrain) {
        this.name = name; this.terrain = terrain;
        this.structures = []; this.creeps = []; this.sites = []; this.resources = []; this.tombstones = []; this.ruins = [];
        this.sources = []; this.minerals = []; this.controller = null;
        this.visual = { text() { }, circle() { }, line() { }, rect() { } };
    }
    get memory() { Memory.rooms = Memory.rooms || {}; return Memory.rooms[this.name] || (Memory.rooms[this.name] = {}); }
    get storage() { return this.structures.find(s => s.structureType === 'storage'); }
    get terminal() { return this.structures.find(s => s.structureType === 'terminal'); }
    get energyAvailable() { let n = 0; for (const s of this.structures) if ((s.structureType === 'spawn' || s.structureType === 'extension') && s.my && s.isActive()) n += s.store.energy || 0; return n; }
    get energyCapacityAvailable() { let n = 0; for (const s of this.structures) if ((s.structureType === 'spawn' || s.structureType === 'extension') && s.my && s.isActive()) n += s.store.getCapacity('energy'); return n; }
    getTerrain() { return this.terrain; }
    getEventLog() { return (W.events && W.events[this.name]) || []; }
    find(type, opts) {
        let list;
        switch (type) {
            case C.FIND_SOURCES: list = this.sources; break;
            case C.FIND_SOURCES_ACTIVE: list = this.sources.filter(s => s.energy > 0); break;
            case C.FIND_MINERALS: list = this.minerals; break;
            case C.FIND_STRUCTURES: list = this.structures.concat(this.controller ? [this.controller] : []); break;
            case C.FIND_MY_STRUCTURES: list = this.structures.filter(s => s.my).concat(this.controller && this.controller.my ? [this.controller] : []); break;
            case C.FIND_HOSTILE_STRUCTURES: list = this.structures.filter(s => s.owner && !s.my); break;
            case C.FIND_MY_SPAWNS: list = this.structures.filter(s => s.structureType === 'spawn' && s.my); break;
            case C.FIND_CREEPS: list = this.creeps.filter(c => !c._pc); break;
            case C.FIND_MY_CREEPS: list = this.creeps.filter(c => c.my && !c._pc); break;
            case C.FIND_HOSTILE_CREEPS: list = this.creeps.filter(c => !c.my && !c._pc); break;
            case C.FIND_POWER_CREEPS: case C.FIND_MY_POWER_CREEPS: list = this.creeps.filter(c => c._pc); break;
            case C.FIND_HOSTILE_POWER_CREEPS: list = []; break;
            case C.FIND_CONSTRUCTION_SITES: list = this.sites; break;
            case C.FIND_MY_CONSTRUCTION_SITES: list = this.sites.filter(s => s.my); break;
            case C.FIND_HOSTILE_CONSTRUCTION_SITES: list = this.sites.filter(s => !s.my); break;
            case C.FIND_DROPPED_RESOURCES: list = this.resources; break;
            case C.FIND_TOMBSTONES: list = this.tombstones; break;
            case C.FIND_RUINS: list = this.ruins; break;
            case C.FIND_FLAGS: case C.FIND_NUKES: case C.FIND_HOSTILE_SPAWNS: case C.FIND_DEPOSITS: list = []; break;
            default: throw new Error('find type not supported: ' + type);
        }
        W.stats.finds = (W.stats.finds || 0) + 1;
        list = list.slice();
        if (opts && opts.filter) list = list.filter(opts.filter);
        return list;
    }
    lookForAt(look, x, y) {
        const at = o => o.pos.x === x && o.pos.y === y;
        switch (look) {
            case C.LOOK_STRUCTURES: return this.structures.filter(at).concat(this.controller && at(this.controller) ? [this.controller] : []);
            case C.LOOK_CONSTRUCTION_SITES: return this.sites.filter(at);
            case C.LOOK_CREEPS: return this.creeps.filter(c => at(c) && !c._pc);
            case 'powerCreep': return this.creeps.filter(c => at(c) && c._pc);
            case C.LOOK_RUINS: return this.ruins.filter(at);
            case C.LOOK_TOMBSTONES: return this.tombstones.filter(at);
            case C.LOOK_RESOURCES: case C.LOOK_ENERGY: return this.resources.filter(at);
            case C.LOOK_SOURCES: return this.sources.filter(at);
            case C.LOOK_MINERALS: return this.minerals.filter(at);
            case C.LOOK_TERRAIN: return [this.terrain.get(x, y) === 1 ? 'wall' : this.terrain.get(x, y) === 2 ? 'swamp' : 'plain'];
            default: return [];
        }
    }
    createConstructionSite(x, y, type) {
        // (pos, type) like the game allows.
        if (x && typeof x === 'object') { const p = toPos(x); type = y; x = p.x; y = p.y; }
        if (!(x >= 0 && x <= 49 && y >= 0 && y <= 49)) return C.ERR_INVALID_ARGS;
        if (!C.CONSTRUCTION_COST[type]) return C.ERR_INVALID_ARGS;
        // Nothing can be built in a room somebody else owns or reserves.
        const rc0 = this.controller;
        if (rc0 && ((rc0.owner && !rc0.my) || (rc0.reservation && rc0.reservation.username !== MY_NAME))) return C.ERR_NOT_OWNER;
        if (Object.keys(W.sites).length >= 100) return C.ERR_FULL;
        if (this.terrain.get(x, y) === 1 && type !== 'extractor') return C.ERR_INVALID_TARGET;
        const here = this.lookForAt(C.LOOK_STRUCTURES, x, y);
        if (type !== 'rampart' && here.some(s => s.structureType !== 'rampart' && s.structureType !== 'road')) return C.ERR_INVALID_TARGET;
        if (type === 'road' && here.some(s => s.structureType === 'road')) return C.ERR_INVALID_TARGET;
        if (type === 'rampart' && here.some(s => s.structureType === 'rampart')) return C.ERR_INVALID_TARGET;
        // roads do not block construction in the real game
        if (this.sites.some(s => s.pos.x === x && s.pos.y === y)) return C.ERR_INVALID_TARGET;
        if (C.OBSTACLE_OBJECT_TYPES.includes(type) && this.creeps.some(c => c.pos.x === x && c.pos.y === y)) return C.ERR_INVALID_TARGET;
        const row = C.CONTROLLER_STRUCTURES[type];
        const level = this.controller ? this.controller.level : 0;
        if (row) {
            const cap = row[level] || 0;
            const n = this.structures.filter(s => s.structureType === type).length + this.sites.filter(s => s.structureType === type).length;
            if (n >= cap) return C.ERR_RCL_NOT_ENOUGH;
        }
        if (this.sources.some(s => s.pos.x === x && s.pos.y === y) || this.minerals.some(m => m.pos.x === x && m.pos.y === y) && type !== 'extractor') return C.ERR_INVALID_TARGET;
        if (this.controller && this.controller.pos.x === x && this.controller.pos.y === y) return C.ERR_INVALID_TARGET;
        
        const site = new ConstructionSite(x, y, this.name, type);
        this.sites.push(site); W.sites[site.id] = site; W.objects[site.id] = site;
        W.stats.sitesCreated = (W.stats.sitesCreated || 0) + 1;
        return C.OK;
    }
}

/* ---------------- helpers ---------------- */
/** Somebody else's rampart standing over this object: hits land on the rampart instead. */
function coverOf(o) {
    if (!o || !o.pos || o.structureType === 'rampart') return null;
    const room = W.rooms[o.pos.roomName]; if (!room) return null;
    return room.structures.find(s => s.structureType === 'rampart' && s.owner && !s.my && s.pos.x === o.pos.x && s.pos.y === o.pos.y) || null;
}
/**
 * The game's mail "Your creep NAME in room ROOM is under attack!" (engine: intents/_damage.js and
 * utils.sendAttackingNotification): every hit by another player's creep or tower on something of ours
 * that has not switched it off with notifyWhenAttacked(false). Invaders and Source Keepers never send
 * one. The game puts equal lines together and counts them; so does this (W.attackMails).
 */
function attackMail(target, by) {
    if (!target || !target.pos || target._notify === false || target._pc) return;
    // Whose it is: its owner, or for what has none (a road, a container, a wall) the owner of the room.
    const ctrl = W.rooms[target.pos.roomName] && W.rooms[target.pos.roomName].controller;
    if (!(target.owner ? target.my : ctrl && ctrl.my)) return;
    if (!by || by === 'Invader' || by === 'Source Keeper') return;
    const label = target instanceof Creep ? 'creep ' + target.name : target.structureType === 'spawn' ? 'spawn ' + target.name : target.structureType + ' #' + target.id;
    const line = 'Your ' + label + ' in room ' + target.pos.roomName + ' is under attack!';
    W.attackMails[line] = (W.attackMails[line] || 0) + 1;
}
/** One of our creeps hits something: damage goes to the covering rampart when there is one; counted per kind of target. */
function strike(creep, t, dmg, direct) {
    if (!(dmg > 0)) return;
    const target = direct ? t : (coverOf(t) || t);
    // (A creep loses its parts from the front, and boosted TOUGH takes only its share.)
    if (target instanceof Creep && !target._pc) target._takeDamage(dmg); else target.hits -= dmg;
    // A power bank returns half of every hit to the creep that dealt it.
    if (target.structureType === 'powerBank' && creep instanceof Creep) {
        creep._takeDamage(dmg * C.POWER_BANK_HIT_BACK);
        W.stats.hitBack = (W.stats.hitBack || 0) + dmg * C.POWER_BANK_HIT_BACK;
    }
    if (creep.my) {
        const kind = target.structureType || (target instanceof Creep ? 'creep' : 'other');
        W.stats.hit = W.stats.hit || {}; W.stats.hit[kind] = (W.stats.hit[kind] || 0) + dmg;
    }
}
function dropResource(pos, type, amount) {
    const room = W.rooms[pos.roomName];
    const cont = room.structures.find(s => s.structureType === 'container' && s.pos.x === pos.x && s.pos.y === pos.y);
    if (cont) { const free = cont.store.getFreeCapacity(type); const n = Math.max(0, Math.min(free, amount)); if (n) cont.store[type] = (cont.store[type] || 0) + n; amount -= n; }
    if (amount <= 0) return;
    let r = room.resources.find(r => r.pos.x === pos.x && r.pos.y === pos.y && r.resourceType === type);
    if (r) r.amount += amount; else { r = new Resource(pos.x, pos.y, pos.roomName, amount, type); room.resources.push(r); W.objects[r.id] = r; }
}
function storeCopy(store) { const out = {}; if (store) for (const k in store) if (store[k] > 0) out[k] = store[k]; return out; }
/**
 * What a dead creep leaves in its tombstone: its load, and for the life it had left a fifth of
 * its body's energy and of its boosts (CREEP_CORPSE_RATE; nothing when it died of old age).
 */
function corpse(creep) {
    const out = storeCopy(creep.store);
    const life = creep.body.some(p => p.type === 'claim') ? C.CREEP_CLAIM_LIFE_TIME : C.CREEP_LIFE_TIME;
    const rate = C.CREEP_CORPSE_RATE * Math.max(0, creep.ticksToLive || 0) / life;
    if (!(rate > 0)) return out;
    const left = { energy: 0 };
    for (const p of creep.body) {
        if (p.boost) { left[p.boost] = (left[p.boost] || 0) + C.LAB_BOOST_MINERAL * rate; left.energy += C.LAB_BOOST_ENERGY * rate; }
        left.energy += Math.min(C.CREEP_PART_MAX_ENERGY, C.BODYPART_COST[p.type] * rate);
    }
    for (const k in left) { const n = Math.floor(left[k]); if (n > 0) out[k] = (out[k] || 0) + n; }
    return out;
}
/** Ticks of reactions that make a compound from base minerals (the engine's calcTotalReactionsTime): GH2O 60, XGH2O 140, GH 25. */
const reagentsOf = {};
for (const a in C.REACTIONS) for (const b in C.REACTIONS[a]) reagentsOf[C.REACTIONS[a][b]] = [a, b];
function totalReactionTime(r) {
    return C.REACTION_TIME[r] ? C.REACTION_TIME[r] + totalReactionTime(reagentsOf[r][0]) + totalReactionTime(reagentsOf[r][1]) : 0;
}
/**
 * The unboosts asked for this tick, like the engine's processor: the lab must still be free of cooldown and
 * the creep alive, ours and next to it. Every boost comes off, 15 of the compound per part (half of what the
 * boost took; none of the energy) lie on the creep's tile, in a container when one stands there, and the lab
 * cools down for the time it takes to make that much from base minerals: per part the compound's total
 * reaction time times 15 / 5 (GH2O: 180 ticks, so 2,700 for an upgrader of 15 WORK).
 */
function applyUnboosts() {
    const list = W.unboosts; W.unboosts = null;
    for (const id in (list || {})) {
        const { lab, creep } = list[id];
        if (W.objects[lab.id] !== lab || lab.cooldown > 0) continue;
        if (W.creeps[creep.name] !== creep || !creep.my || creep.spawning) continue;
        if (!lab.isActive() || creep.pos.roomName !== lab.pos.roomName || !lab.pos.isNearTo(creep)) continue;
        const parts = {};
        for (const p of creep.body) if (p.boost) { parts[p.boost] = (parts[p.boost] || 0) + 1; p.boost = undefined; }
        let cooldown = 0;
        for (const r of C.RESOURCES_ALL) {
            if (!parts[r]) continue;
            const back = parts[r] * C.LAB_UNBOOST_MINERAL;
            dropResource(creep.pos, r, back);
            cooldown += parts[r] * totalReactionTime(r) * C.LAB_UNBOOST_MINERAL / C.LAB_REACTION_AMOUNT;
            const st = W.stats;
            st.unboosted = st.unboosted || {}; st.unboosted[r] = (st.unboosted[r] || 0) + parts[r];
            st.unboostBack = st.unboostBack || {}; st.unboostBack[r] = (st.unboostBack[r] || 0) + back;
        }
        // (A creep whose CARRY boosts came off holds no more than its parts carry now: the rest falls.)
        creep._capAt = null;
        let over = creep.store.getUsedCapacity() - creep._power('carry', 'capacity') * C.CARRY_CAPACITY;
        for (const k of Object.keys(creep.store)) { if (over <= 0) break; const n = Math.min(over, creep.store[k]); creep.store[k] -= n; if (!creep.store[k]) delete creep.store[k]; dropResource(creep.pos, k, n); over -= n; }
        if (cooldown > 0) { lab.cooldown = cooldown; W.stats.unboostCooldown = (W.stats.unboostCooldown || 0) + cooldown; }
        W.stats.unboosts = (W.stats.unboosts || 0) + 1;
    }
}
function removeResource(r) { const room = W.rooms[r.pos.roomName]; room.resources = room.resources.filter(x => x !== r); delete W.objects[r.id]; }
function removeSite(site) { const room = W.rooms[site.pos.roomName]; room.sites = room.sites.filter(s => s !== site); delete W.sites[site.id]; delete W.objects[site.id]; }
function completeSite(site) {
    site._done = true;
    removeSite(site);
    const room = W.rooms[site.pos.roomName];
    const neutral = ['road', 'container', 'constructedWall'].includes(site.structureType);
    const opts = { neutral };
    if (site.structureType === 'rampart') opts.nextDecay = W.time + 100;
    if (site.structureType === 'rampart' || site.structureType === 'constructedWall') { opts.hits = 1; opts.hitsMax = site.structureType === 'rampart' ? (C.RAMPART_HITS_MAX[room.controller.level] || 300000) : 300000000; }
    if (site.structureType === 'spawn') { let n = 1; while (W.spawns['Spawn' + n]) n++; opts.name = 'Spawn' + n; }
    const s = new Structure(site.pos.x, site.pos.y, site.pos.roomName, site.structureType, opts);
    if (opts.nextDecay) s.nextDecay = opts.nextDecay;
    room.structures.push(s); W.objects[s.id] = s; if (s.structureType === 'spawn') W.spawns[s.name] = s;
    W.stats.built[site.structureType] = (W.stats.built[site.structureType] || 0) + 1;
}
function destroyStructure(s, ruin) {
    const room = W.rooms[s.pos.roomName];
    room.structures = room.structures.filter(x => x !== s); delete W.objects[s.id];
    if (s.structureType === 'spawn') delete W.spawns[s.name];
    W.stats.destroyed++;
    const left = storeCopy(s.store);
    if (ruin && Object.keys(left).length) { const r = new Ruin(s.pos.x, s.pos.y, s.pos.roomName, left, s.structureType); room.ruins.push(r); W.objects[r.id] = r; }
}
function killCreep(creep, recycled) {
    const room = W.rooms[creep.pos.roomName];
    room.creeps = room.creeps.filter(c => c !== creep);
    if (creep._pc) {
        // Not dead for good: back in the account, to be spawned again after the cooldown.
        const left = storeCopy(creep.store);
        if (Object.keys(left).length) { const t = new Tombstone(creep.pos.x, creep.pos.y, creep.pos.roomName, left, 500); room.tombstones.push(t); W.objects[t.id] = t; }
        for (const k in left) delete creep.store[k];
        delete W.creeps[creep._key]; creep.pos = undefined; creep.ticksToLive = undefined; creep.shard = undefined;
        creep.spawnCooldownTime = Date.now() + W.pcCooldownMs;
        W.logs.push('power creep ' + creep.name + ' died at tick ' + W.time);
        return;
    }
    delete W.creeps[creep.name]; delete W.objects[creep.id];
    if (!creep.spawning) {
        const left = recycled ? storeCopy(creep.store) : corpse(creep);
        if (Object.keys(left).length || !recycled) { const t = new Tombstone(creep.pos.x, creep.pos.y, creep.pos.roomName, left, creep.body.length * 5); room.tombstones.push(t); W.objects[t.id] = t; }
    }
    W.stats.died++;
}
function blockingAt(room, x, y, ignoreCreep) {
    if (room.terrain.get(x, y) === 1) return true;
    for (const s of room.structures) if (s.pos.x === x && s.pos.y === y && (C.OBSTACLE_OBJECT_TYPES.includes(s.structureType) || s.structureType === 'keeperLair' || (s.structureType === 'rampart' && s.owner && !s.my && !s.isPublic))) return true;
    for (const s of room.sites) if (s.pos.x === x && s.pos.y === y && C.OBSTACLE_OBJECT_TYPES.includes(s.structureType) && s.my) { /* sites do not block in real game */ }
    if (room.controller && room.controller.pos.x === x && room.controller.pos.y === y) return true;
    for (const s of room.sources) if (s.pos.x === x && s.pos.y === y) return true;
    for (const m of room.minerals) if (m.pos.x === x && m.pos.y === y) return true;
    return false;
}
function roomMatrix(room, creepAware) {
    const key = creepAware ? 'mc' : 'm';
    if (room._mx && room._mx[key] && room._mx[key].t === W.time) return room._mx[key].m;
    const m = new CostMatrix();
    for (let y = 0; y < 50; y++) for (let x = 0; x < 50; x++) {
        if (blockingAt(room, x, y)) m.set(x, y, 255);
    }
    for (const s of room.structures) if (s.structureType === 'road' && !blockingAt(room, s.pos.x, s.pos.y)) m.set(s.pos.x, s.pos.y, 1);
    if (creepAware) for (const c of room.creeps) if (!c.spawning && c !== creepAware) m.set(c.pos.x, c.pos.y, 255);
    room._mx = room._mx || {}; room._mx[key] = { t: W.time, m };
    return m;
}
/* ---------------- PathFinder ---------------- */
class CostMatrix {
    constructor() { this._bits = new Uint8Array(2500); }
    set(x, y, v) { this._bits[y * 50 + x] = v; }
    get(x, y) { return this._bits[y * 50 + x]; }
    clone() { const m = new CostMatrix(); m._bits = new Uint8Array(this._bits); return m; }
}
/**
 * A* over world coordinates, like the game's PathFinder: it crosses room edges
 * (straight only, never along an edge), opens at most opts.maxRooms rooms (16)
 * and gives up after opts.maxOps expansions, returning the way to the tile
 * nearest the goal with incomplete = true. Rooms that are not loaded, and rooms
 * the roomCallback returns false for, are closed and do not count.
 */
function search(origin, goalsIn, opts) {
    opts = opts || {};
    const plain = opts.plainCost || 1, swamp = opts.swampCost || 5;
    const maxOps = opts.maxOps || 2000;
    const maxRooms = Math.min(16, opts.maxRooms || 16);
    const weight = opts.heuristicWeight || 1.2;
    const base = name => { const w = worldXY(name); return { x: w.x * 50, y: -w.y * 50 }; };
    const goals = (Array.isArray(goalsIn) ? goalsIn : [goalsIn]).map(g => {
        const pos = g.pos || g; const b = base(pos.roomName);
        return { x: b.x + pos.x, y: b.y + pos.y, range: g.pos ? (g.range || 0) : 0 };
    });
    const table = {}; const list = [];
    const open = name => {
        if (name in table) return table[name];
        const room = W.rooms[name];
        if (!room || list.length >= maxRooms) return (table[name] = null);
        let matrix = null;
        if (opts.roomCallback) { const r = opts.roomCallback(name); if (r === false) return (table[name] = null); if (r instanceof CostMatrix) matrix = r; }
        const e = { i: list.length, name, room, matrix, base: base(name), g: new Float64Array(2500).fill(Infinity), closed: new Uint8Array(2500), came: new Int32Array(2500).fill(-1) };
        list.push(e);
        return (table[name] = e);
    };
    const cost = (e, x, y) => {
        const v = e.matrix ? e.matrix.get(x, y) : 0;
        if (v === 255) return 255;
        if (v > 0) return v;
        const t = e.room.terrain.get(x, y);
        if (t === 1) return 255;
        return t === 2 ? swamp : plain;
    };
    const goalDist = (e, x, y) => { let d = Infinity; for (const g of goals) d = Math.min(d, Math.max(Math.abs(g.x - e.base.x - x), Math.abs(g.y - e.base.y - y)) - g.range); return Math.max(0, d); };
    const first = open(origin.roomName);
    if (!first) return { path: [], incomplete: true, ops: 0, cost: 0 };
    const start = origin.y * 50 + origin.x;
    first.g[start] = 0;
    const heap = [[weight * goalDist(first, origin.x, origin.y), start]];
    const push = (item) => { heap.push(item); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { let l = 2 * i + 1, r = l + 1, m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    let ops = 0, found = -1, bestNode = start, bestH = goalDist(first, origin.x, origin.y);
    while (heap.length) {
        const [, cur] = pop();
        const e = list[Math.floor(cur / 2500)]; const k = cur % 2500;
        if (e.closed[k]) continue; e.closed[k] = 1; ops++;
        const cx = k % 50, cy = (k - cx) / 50;
        const h = goalDist(e, cx, cy);
        if (h < bestH) { bestH = h; bestNode = cur; }
        if (h === 0) { found = cur; break; }
        if (ops > maxOps) break;
        const edge = cx === 0 || cx === 49 || cy === 0 || cy === 49;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            let nx = cx + dx, ny = cy + dy, ne = e;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) {
                if (dx && dy) continue;                       // an edge is crossed straight
                const w = worldXY(e.name);
                ne = open(roomNameFromWorld(w.x + dx, w.y - dy));
                if (!ne) continue;
                nx = (nx + 50) % 50; ny = (ny + 50) % 50;
            } else if (edge && (nx === 0 || nx === 49 || ny === 0 || ny === 49)) continue;   // no walking along an edge
            const c = cost(ne, nx, ny); if (c === 255) continue;
            const nk = ny * 50 + nx; if (ne.closed[nk]) continue;
            const g = e.g[k] + c;
            if (g < ne.g[nk]) { ne.g[nk] = g; ne.came[nk] = cur; push([g + weight * goalDist(ne, nx, ny), ne.i * 2500 + nk]); }
        }
    }
    const end = found >= 0 ? found : bestNode;
    const path = [];
    let n = end;
    while (n !== start && n >= 0) { const e = list[Math.floor(n / 2500)]; const k = n % 2500; path.push(new RoomPosition(k % 50, Math.floor(k / 50), e.name)); n = e.came[k]; }
    path.reverse();
    const ee = list[Math.floor(end / 2500)];
    return { path, incomplete: found < 0, ops, cost: ee.g[end % 2500] };
}
const PathFinder = { search, CostMatrix };

/* ---------------- loading ---------------- */
function loadRoom(name, dir) {
    const terrainJson = JSON.parse(fs.readFileSync(path.join(dir, 'terrain', name + '.json')));
    const room = new Room(name, new Terrain(terrainJson.terrain[0].terrain));
    W.rooms[name] = room;
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'rooms', name + '.json')));
    const spawnsByName = {};
    const users = data.users || {};
    const uname = id => (users[id] && users[id].username) || 'other';
    const foreign = [];
    for (const o of data.objects) {
        let obj = null;
        switch (o.type) {
            case 'source': obj = new Source(o.x, o.y, name, o.energy, o.energyCapacity); room.sources.push(obj); break;
            case 'mineral': obj = new Mineral(o.x, o.y, name, o); room.minerals.push(obj); break;
            case 'controller': {
                const c = Object.assign({}, o, { username: uname(o.user) });
                if (o.reservation) c.reservation = Object.assign({}, o.reservation, { username: uname(o.reservation.user) });
                obj = new Controller(o.x, o.y, name, c); room.controller = obj; break;
            }
            case 'energy': { const rt = o.resourceType || 'energy'; obj = new Resource(o.x, o.y, name, o[rt] || o.energy || 0, rt); room.resources.push(obj); break; }
            case 'tombstone': obj = new Tombstone(o.x, o.y, name, o.store || {}, 50); room.tombstones.push(obj); break;
            case 'ruin': obj = new Ruin(o.x, o.y, name, o.store || {}); room.ruins.push(obj); break;
            case 'constructionSite':
                obj = new ConstructionSite(o.x, o.y, name, o.structureType); obj.progress = o.progress || 0; room.sites.push(obj);
                // Another player's site: in the room (it takes the tile and counts against the RCL allowance), not in Game.constructionSites.
                if (o.user !== ME) { obj.my = false; obj.owner = { username: uname(o.user) }; } else W.sites[obj.id] = obj;
                break;
            case 'creep': {
                // Somebody else's creep: kept aside, it only joins the room when its owner holds the controller (see below).
                if (o.user !== ME) { if (o.ageTime && o.body && !o.spawning) foreign.push(o); break; }
                obj = new Creep(o.x, o.y, name, o.name, o.body.map(b => ({ type: b.type, hits: b.hits, boost: b.boost })));
                for (const k in (o.store || {})) if (o.store[k] > 0) obj.store[k] = o.store[k];
                obj.hits = o.hits;
                if (o.ageTime) obj.ticksToLive = o.ageTime - W.time; else { obj.spawning = true; obj.ticksToLive = undefined; }
                room.creeps.push(obj); W.creeps[o.name] = obj;
                break;
            }
            case 'spawn': case 'extension': case 'tower': case 'storage': case 'terminal': case 'link': case 'lab': case 'extractor': case 'observer': case 'nuker': case 'factory': case 'powerSpawn':
            case 'container': case 'road': case 'rampart': case 'constructedWall': case 'invaderCore': case 'keeperLair': case 'powerBank': {
                const neutral = ['container', 'road', 'constructedWall', 'powerBank'].includes(o.type) || (o.type === 'extractor' && !o.user);
                // Another player's structure: a leftover in a room of ours, an invader core, a keeper lair.
                const foreign = !neutral && o.user !== ME;
                obj = new Structure(o.x, o.y, name, o.type, { neutral, owner: foreign ? uname(o.user) : null, hits: o.hits, hitsMax: o.hitsMax, name: o.name, store: o.store, level: o.level,
                    ticksToDecay: o.type === 'powerBank' && o.decayTime ? Math.max(1, o.decayTime - W.time) : undefined });
                if (o.off != null) { obj._off = !!o.off; obj._offLevel = null; }
                // What a lab, terminal or factory still had to cool down when the snapshot was taken.
                if (obj.cooldown === 0 && o.cooldownTime > W.time) obj.cooldown = o.cooldownTime - W.time;
                if (o.type === 'rampart') obj.isPublic = !!o.isPublic;
                if (o.type === 'keeperLair') { obj.hits = undefined; obj.hitsMax = undefined; if (o.nextSpawnTime) obj._next = o.nextSpawnTime; }
                room.structures.push(obj);
                if (o.type === 'spawn' && !foreign) { W.spawns[o.name] = obj; spawnsByName[o.name] = { obj, data: o }; }
                break;
            }
            default: break;
        }
        if (obj) { if (o._id) obj.id = o._id; W.objects[obj.id] = obj; }
    }
    // attach spawning creeps to spawns (stuck ones get remainingTime 0)
    for (const n in spawnsByName) {
        const { obj, data } = spawnsByName[n];
        if (data.spawning && W.creeps[data.spawning.name]) {
            const creep = W.creeps[data.spawning.name];
            creep.spawning = true;
            obj.spawning = { name: creep.name, needTime: data.spawning.needTime, remainingTime: 0, directions: null, creep };
        }
    }
    room.creeps = room.creeps.filter(c => !c.spawning || Object.values(spawnsByName).some(s => s.obj.spawning && s.obj.spawning.name === c.name));
    for (const n in W.creeps) if (W.creeps[n].spawning && !Object.values(W.spawns).some(s => s.spawning && s.spawning.name === n)) { delete W.creeps[n]; }
    // An enemy base: the creeps of the player who owns the controller stand where the snapshot has them and
    // defend the room (runEnemies). Other players' creeps anywhere else are still left out.
    const ctrl = room.controller;
    // A keeper room: its keepers stand where the snapshot has them (runKeepers).
    for (const o of foreign) if (uname(o.user) === 'Source Keeper') addKeeper(room, o.x, o.y, o.body, o.hits, o.ageTime - W.time, o._id);
    // ... and NPC invaders in a room that is not ours (runNpcs).
    if (!(ctrl && ctrl.my)) for (const o of foreign) if (uname(o.user) === 'Invader') {
        const c = new Creep(o.x, o.y, name, o.name, o.body.map(b => ({ type: b.type, hits: b.hits, boost: b.boost })));
        c.my = false; c.owner = { username: 'Invader' }; c.hits = o.hits; c.ticksToLive = o.ageTime - W.time; c.fatigue = o.fatigue || 0;
        if (o._id) c.id = o._id;
        room.creeps.push(c); W.objects[c.id] = c; (W.hostiles = W.hostiles || []).push(c);
    }
    if (ctrl && ctrl.owner && !ctrl.my) {
        for (const o of foreign) {
            if (uname(o.user) !== ctrl.owner.username) continue;
            const c = new Creep(o.x, o.y, name, o.name, o.body.map(b => ({ type: b.type, hits: b.hits, boost: b.boost })));
            c.my = false; c.owner = { username: ctrl.owner.username }; c.hits = o.hits; c.ticksToLive = o.ageTime - W.time;
            for (const k in (o.store || {})) if (o.store[k] > 0) c.store[k] = o.store[k];
            if (o._id) c.id = o._id;
            room.creeps.push(c); W.objects[c.id] = c; W.enemies = W.enemies || []; W.enemies.push(c);
        }
        // What the walls and ramparts had when the snapshot was taken: the level their menders keep them at.
        for (const st of room.structures) if (st.structureType === 'rampart' || st.structureType === 'constructedWall') st._hits0 = st.hits;
    }
    return room;
}

/* ---------------- tick processing ---------------- */
/** Healing lands after all the damage of the tick, as in the engine: a creep at full hits that heals itself takes that much less. */
/** One heal a creep a tick: a second call replaces the first (the game keeps the last intent of a kind; both landing healed a killer twice as fast as it does live). */
function healLater(by, t, n) { (W.heals = W.heals || new Map()).set(by, [t, n]); }
function applyHeals() {
    for (const [t, n] of (W.heals || new Map()).values()) t.hits = Math.min(t.hitsMax, t.hits + n);
    W.heals = new Map();
}
function endTick() {
    runMarket();
    runInvaders();
    runKeepers();
    runEnemies();
    applyHeals();
    // Events of this tick (tower shots during the script, what the raiders did after it): the script reads
    // them next tick through Room.getEventLog().
    W.events = W.eventsNext || {}; W.eventsNext = {};
    // combat damage: anything shot to zero disappears
    for (const rn in W.rooms) {
        const room = W.rooms[rn];
        for (const s of room.structures.slice()) if (s.hits != null && s.hits <= 0) { destroyStructure(s, s.structureType === 'powerBank'); W.logs.push(s.structureType + ' destroyed in ' + rn + ' at tick ' + W.time); }
        for (const c of room.creeps.slice()) if (c.my && c.hits <= 0) { killCreep(c, false); W.logs.push(c.name + ' killed in ' + rn + ' at tick ' + W.time); }
    }
    applyUnboosts();
    // moves: resolved simultaneously so creeps can follow and swap like the real engine
    const pending = [];
    const occupant = {};
    for (const name in W.creeps) {
        const c = W.creeps[name];
        if (c.spawning) continue;
        occupant[c.pos.roomName + ':' + c.pos.x + ':' + c.pos.y] = c;
    }
    // Creeps of other players stand in the way (they have moved already this tick).
    for (const c of (W.enemies || []).concat(W.hostiles || [], W.keepers || [])) occupant[c.pos.roomName + ':' + c.pos.x + ':' + c.pos.y] = c;
    for (const name in W.creeps) {
        const c = W.creeps[name];
        if (!c._moveIntent || c.spawning) { c._moveIntent = null; continue; }
        const room = c.room; const { x, y } = c._moveIntent; c._moveIntent = null;
        if (x < 0 || x > 49 || y < 0 || y > 49) continue;
        if (Math.max(Math.abs(x - c.pos.x), Math.abs(y - c.pos.y)) !== 1) { c._path = null; continue; }
        if (blockingAt(room, x, y)) { c._path = null; continue; }
        pending.push({ c, room, x, y, key: room.name + ':' + x + ':' + y, state: 'pending' });
    }
    const claimed = {};
    const byCreep = new Map(); for (const p of pending) byCreep.set(p.c, p);
    for (;;) {
        let progress = false;
        for (const p of pending) {
            if (p.state !== 'pending') continue;
            if (claimed[p.key]) { p.state = 'rejected'; progress = true; continue; }
            const occ = occupant[p.key];
            if (!occ || occ === p.c) { p.state = 'ok'; claimed[p.key] = true; progress = true; continue; }
            const op = byCreep.get(occ);
            if (!op || op.state === 'rejected') { p.state = 'rejected'; progress = true; continue; }
            if (op.state === 'ok') { p.state = 'ok'; claimed[p.key] = true; progress = true; continue; }
        }
        if (progress) continue;
        // What is left waits on itself: a ring of creeps changing places (two swapping, or more in a
        // circle), with others queued behind it. The ring moves; one creep per tile, the rest stay.
        const first = pending.find(p => p.state === 'pending');
        if (!first) break;
        const seen = []; let cur = first;
        while (!seen.includes(cur)) { seen.push(cur); cur = byCreep.get(occupant[cur.key]); }
        for (const p of seen.slice(seen.indexOf(cur))) { p.state = 'ok'; claimed[p.key] = true; }
    }
    for (const p of pending) {
        const c = p.c; const room = p.room; const x = p.x; const y = p.y;
        if (p.state !== 'ok') { W.stats.blockedMoves = (W.stats.blockedMoves || 0) + 1; continue; }
        const t = room.terrain.get(x, y);
        const road = room.structures.some(s => s.structureType === 'road' && s.pos.x === x && s.pos.y === y);
        // Like the engine: every part but MOVE weighs, and of the CARRY parts only as many as the load fills (from the last one on; a boosted part holds more).
        let load = c.store.getUsedCapacity(); let weight = 0;
        for (let i = c.body.length - 1; i >= 0; i--) {
            const part = c.body[i];
            if (part.type === 'move') continue;
            if (part.type !== 'carry') { weight++; continue; }
            if (load <= 0 || part.hits <= 0) continue;
            const b = part.boost && C.BOOSTS.carry[part.boost];
            load -= C.CARRY_CAPACITY * (b && b.capacity ? b.capacity : 1); weight++;
        }
        c.fatigue += weight * (road ? 1 : t === 2 ? 10 : 2);
        c.pos = new RoomPosition(x, y, room.name);
        // room transition
        if (x === 0 || x === 49 || y === 0 || y === 49) {
            const w = worldXY(room.name); let nx = w.x, ny = w.y, px = x, py = y;
            if (x === 0) { nx--; px = 49; } else if (x === 49) { nx++; px = 0; } else if (y === 0) { ny++; py = 49; } else { ny--; py = 0; }
            const dest = W.rooms[roomNameFromWorld(nx, ny)];
            if (dest) { room.creeps = room.creeps.filter(o => o !== c); dest.creeps.push(c); c.pos = new RoomPosition(px, py, dest.name); c._path = null; }
        }
        c._moved = W.time;
        W.stats.moves = (W.stats.moves || 0) + 1;
    }
    // Like the engine: a creep left standing on an exit tile is thrown back to the other room.
    for (const name in W.creeps) {
        const c = W.creeps[name];
        if (c.spawning || c._moved === W.time) continue;
        const x = c.pos.x, y = c.pos.y;
        if (x !== 0 && x !== 49 && y !== 0 && y !== 49) continue;
        const w = worldXY(c.pos.roomName); let nx = w.x, ny = w.y, px = x, py = y;
        if (x === 0) { nx--; px = 49; } else if (x === 49) { nx++; px = 0; } else if (y === 0) { ny++; py = 49; } else { ny--; py = 0; }
        const dest = W.rooms[roomNameFromWorld(nx, ny)];
        const from = W.rooms[c.pos.roomName];
        if (!dest || !from) continue;
        from.creeps = from.creeps.filter(o => o !== c); dest.creeps.push(c); c.pos = new RoomPosition(px, py, dest.name); c._path = null;
    }
    for (const name in W.creeps) {
        const c = W.creeps[name];
        if (c.spawning) continue;
        c.fatigue = Math.max(0, c.fatigue - 2 * c.getActiveBodyparts('move'));
        if (c._pc) for (const k in c.powers) if (c.powers[k].cooldown > 0) c.powers[k].cooldown--;
        c.ticksToLive--;
        if (c.ticksToLive <= 0) killCreep(c, false);
    }
    for (const rn in W.rooms) {
        const room = W.rooms[rn];
        for (const s of room.structures) {
            if (s.structureType === 'spawn' && s.spawning) {
                const sp = s.spawning;
                if (sp.remainingTime > 0) sp.remainingTime--;
                if (sp.remainingTime <= 0) {
                    const dirs = sp.directions && sp.directions.length ? sp.directions : [1, 2, 3, 4, 5, 6, 7, 8];
                    const d = { 1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1] };
                    let placed = false;
                    for (const dir of dirs) {
                        const x = s.pos.x + d[dir][0], y = s.pos.y + d[dir][1];
                        if (blockingAt(room, x, y)) continue;
                        if (room.creeps.some(o => o.pos.x === x && o.pos.y === y && !o.spawning)) continue;
                        const creep = sp.creep || W.creeps[sp.name];
                        if (!creep) break;
                        creep.pos = new RoomPosition(x, y, rn); creep.spawning = false;
                        creep.ticksToLive = creep.body.some(p => p.type === 'claim') ? 600 : 1500;
                        if (!room.creeps.includes(creep)) room.creeps.push(creep);
                        placed = true; break;
                    }
                    if (placed) s.spawning = null; else W.stats.spawnBlockedTicks = (W.stats.spawnBlockedTicks || 0) + 1;
                }
            }
            if (s.structureType === 'spawn' && s.my && s.isActive() && !s.spawning && (s.store.energy || 0) < 300 && room.energyAvailable < 300) s.store.energy = (s.store.energy || 0) + 1;
            if (s.structureType === 'link' && s.cooldown > 0) s.cooldown--;
            if (s.effects) tickEffects(s);
            if (s.structureType === 'powerBank' && --s.ticksToDecay <= 0) { W.logs.push('power bank decayed in ' + rn + ' at tick ' + W.time); s.hits = 0; s._gone = true; }
            if ((s.structureType === 'terminal' || s.structureType === 'lab' || s.structureType === 'extractor' || s.structureType === 'factory') && s.cooldown > 0) s.cooldown--;
            // A lesser invader core keeps the controller reserved and wears down anyone else's reservation.
            if (s.structureType === 'invaderCore' && room.controller && !room.controller.owner) {
                const rc = room.controller;
                if (rc.reservation && rc.reservation.username !== 'Invader') { rc.reservation.ticksToEnd -= 3; if (rc.reservation.ticksToEnd <= 0) rc.reservation = undefined; }
                else { if (!rc.reservation) rc.reservation = { username: 'Invader', ticksToEnd: 1 }; rc.reservation.ticksToEnd = Math.min(C.CONTROLLER_RESERVE_MAX, rc.reservation.ticksToEnd + 3); }
            }
            if (s.structureType === 'rampart' && (s.nextDecay != null ? W.time >= s.nextDecay : W.time % C.RAMPART_DECAY_TIME === 0)) { if (s.nextDecay != null) s.nextDecay = W.time + C.RAMPART_DECAY_TIME; s.hits -= C.RAMPART_DECAY_AMOUNT; if (s.hits <= 0) { W.logs.push('rampart decayed in ' + rn + ' at ' + s.pos.x + ',' + s.pos.y + ' tick ' + W.time); destroyStructure(s, false); } }
            if (s.structureType === 'container' && W.time % 100 === 0) { s.hits -= 5000; if (s.hits <= 0) destroyStructure(s, false); }
            if (s.structureType === 'road' && W.time % 1000 === 0) { s.hits -= 100; if (s.hits <= 0) destroyStructure(s, false); }
        }
        room.structures.filter(s => s._gone).forEach(s => destroyStructure(s, false));
        if (ctrl0(room) && ctrl0(room).effects) tickEffects(ctrl0(room));
        for (const src of room.sources) {
            // PWR_REGEN_SOURCE: 50 to 250 energy every 15 ticks while it lasts.
            if (src.effects) {
                const e = src.effects.find(x => x.power === C.PWR_REGEN_SOURCE);
                if (e && (e.ticksRemaining % C.POWER_INFO[C.PWR_REGEN_SOURCE].period) === 0 && src.energy < src.energyCapacity) {
                    const n = Math.min(src.energyCapacity - src.energy, C.POWER_INFO[C.PWR_REGEN_SOURCE].effect[e.level - 1]);
                    src.energy += n; W.stats.regenerated = (W.stats.regenerated || 0) + n;
                }
                tickEffects(src);
            }
            if (src.energy < src.energyCapacity) {
                if (src.ticksToRegeneration == null) src.ticksToRegeneration = 300;
                src.ticksToRegeneration--;
                if (src.ticksToRegeneration <= 0) {
                    // 3000 in an owned or reserved room, 1500 in a neutral one, 4000 next to keeper lairs.
                    const rc = room.controller;
                    src.energyCapacity = !rc ? C.SOURCE_ENERGY_KEEPER_CAPACITY : (rc.owner || rc.reservation ? C.SOURCE_ENERGY_CAPACITY : C.SOURCE_ENERGY_NEUTRAL_CAPACITY);
                    src.energy = src.energyCapacity; src.ticksToRegeneration = undefined;
                }
            }
        }
        for (const m of room.minerals) {
            if (m.ticksToRegeneration == null) continue;
            if (--m.ticksToRegeneration <= 0) { m.mineralAmount = { 1: 15000, 2: 35000, 3: 70000, 4: 100000 }[m.density] || 35000; m.ticksToRegeneration = undefined; }
        }
        for (const r of room.resources.slice()) { const lost = Math.min(r.amount, Math.ceil(r.amount / 1000)); if (r.resourceType !== 'energy') { W.stats.decayed = W.stats.decayed || {}; W.stats.decayed[r.resourceType] = (W.stats.decayed[r.resourceType] || 0) + lost; } else { W.stats.rotted = W.stats.rotted || {}; W.stats.rotted[room.name] = (W.stats.rotted[room.name] || 0) + lost; } r.amount -= lost; if (r.amount <= 0) removeResource(r); }
        for (const t of room.tombstones.slice()) { t.ticksToDecay--; if (t.ticksToDecay <= 0) { for (const k in t.store) if (t.store[k] > 0) dropResource(t.pos, k, t.store[k]); room.tombstones = room.tombstones.filter(x => x !== t); delete W.objects[t.id]; } }
        for (const t of room.ruins.slice()) { t.ticksToDecay--; if (t.ticksToDecay <= 0) { for (const k in t.store) if (t.store[k] > 0) dropResource(t.pos, k, t.store[k]); room.ruins = room.ruins.filter(x => x !== t); delete W.objects[t.id]; } }
        const ctrl = room.controller;
        if (ctrl && ctrl._holder && !ctrl.owner) holderTick(room, ctrl, ctrl._holder);
        if (ctrl && ctrl.reservation) { ctrl.reservation.ticksToEnd--; if (ctrl.reservation.ticksToEnd <= 0) ctrl.reservation = undefined; }
        if (ctrl && ctrl.upgradeBlocked) { ctrl.upgradeBlocked--; if (ctrl.upgradeBlocked <= 0) ctrl.upgradeBlocked = undefined; }
        if (ctrl && ctrl._blockNext) { ctrl.upgradeBlocked = ctrl._blockNext; ctrl._blockNext = 0; }
        if (ctrl && !ctrl.my && ctrl.owner) {
            // Another player's controller: no upgrades simulated, it only runs down (and drops levels).
            if (ctrl.safeMode) { ctrl.safeMode--; if (ctrl.safeMode <= 0) ctrl.safeMode = undefined; }
            ctrl.ticksToDowngrade--;
            if (ctrl.ticksToDowngrade <= 0) {
                W.logs.push(rn + ' (theirs) DOWNGRADED from RCL' + ctrl.level + ' at tick ' + W.time);
                ctrl.level--;
                if (ctrl.level <= 0) { ctrl.owner = undefined; ctrl.level = 0; W.logs.push(rn + ' NEUTRAL at ' + W.time); }
                else ctrl.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[ctrl.level] / 2;
            }
        }
        if (ctrl && ctrl.my) {
            ctrl.ticksToDowngrade--;
            if (ctrl.safeMode) { ctrl.safeMode--; if (ctrl.safeMode <= 0) ctrl.safeMode = undefined; }
            if (ctrl.safeModeCooldown) { ctrl.safeModeCooldown--; if (ctrl.safeModeCooldown <= 0) ctrl.safeModeCooldown = undefined; }
            if (ctrl.ticksToDowngrade <= 0) {
                W.logs.push(rn + ' DOWNGRADED from RCL' + ctrl.level + ' at tick ' + W.time);
                ctrl.level--; ctrl.progress = 0;
                if (ctrl.level <= 0) { ctrl.my = false; ctrl.owner = undefined; ctrl.level = 0; }
                else ctrl.ticksToDowngrade = C.CONTROLLER_DOWNGRADE[ctrl.level];
            }
        }
    }
}

/* ---------------- raiders ---------------- */
// Creeps of another player, or NPC invaders, in a room that is not theirs (--invade, --raid, the guard of
// --hostile): W.hostiles. No opponent AI, only what such creeps do to a base. In a room of ours they go for
// the nearest creep of ours they can walk to; when there is none (all behind the wall) for the nearest
// spawn, breaking the rampart that stands in the way. Our ramparts stop them, as in the game. Healers follow
// the fighters and heal. A hit on something under a rampart lands on the rampart, hits empty our creeps'
// bodies from the front, and every hit goes into the room's event log the way the engine writes it.
function logEvent(roomName, ev) { W.eventsNext = W.eventsNext || {}; (W.eventsNext[roomName] = W.eventsNext[roomName] || []).push(ev); }
const PART_LETTERS = { T: 'tough', A: 'attack', R: 'ranged_attack', H: 'heal', W: 'work', M: 'move', C: 'carry', X: 'claim' };
/** '16T.GO,25M,3R.KO' (or part names in full): a body in that order, boosts after the dot. */
function parseBody(spec) {
    const body = [];
    for (const item of spec.split(',')) {
        const m = /^(\d+)([A-Za-z_]+)(?:\.(\w+))?$/.exec(item.trim());
        const type = m && (PART_LETTERS[m[2]] || (C.BODYPART_COST[m[2]] != null ? m[2] : null));
        if (!type) throw new Error('bad body part "' + item + '" (5T,20A.UH,25M; T tough, A attack, R ranged_attack, H heal, W work, M move, C carry, X claim)');
        for (let i = 0; i < +m[1]; i++) body.push(m[3] ? { type, hits: 100, boost: m[3] } : { type, hits: 100 });
    }
    return body;
}
/** A free tile for a hostile creep: next to `at` when given, otherwise the first one along the top or the left edge. */
function raidTile(room, at) {
    const free = (x, y) => x >= 0 && x <= 49 && y >= 0 && y <= 49 && room.terrain.get(x, y) !== 1 && !blockingAt(room, x, y) &&
        !room.creeps.some(o => o.pos.x === x && o.pos.y === y) &&
        !room.structures.some(o => o.structureType === 'rampart' && o.my && o.pos.x === x && o.pos.y === y);
    if (at) {
        for (let r = 0; r <= 6; r++) for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) === r && free(at.x + dx, at.y + dy)) return { x: at.x + dx, y: at.y + dy };
        }
        return null;
    }
    for (let x = 1; x < 49; x++) if (free(x, 1)) return { x, y: 1 };
    for (let y = 1; y < 49; y++) if (free(1, y)) return { x: 1, y };
    return null;
}
/** A hostile creep enters a room: an NPC invader, or with `owner` a creep of that player. `parts`: part names or { type, boost }. */
function spawnInvader(roomName, parts, owner, at) {
    const room = W.rooms[roomName];
    const pos = raidTile(room, at);
    if (!pos) return null;
    const body = (parts || ['tough', 'tough', 'attack', 'attack', 'attack', 'move', 'move', 'move']).map(t => (typeof t === 'string' ? { type: t, hits: 100 } : { type: t.type, hits: 100, boost: t.boost }));
    const npc = !owner || owner === 'Invader';
    const c = new Creep(pos.x, pos.y, roomName, (npc ? 'Invader_' : 'raider_') + (nextId++), body);
    c.my = false; c.owner = { username: npc ? 'Invader' : owner }; c.ticksToLive = 1500;
    room.creeps.push(c); W.objects[c.id] = c; W.hostiles = W.hostiles || []; W.hostiles.push(c);
    W.logs.push((npc ? 'invader' : 'raider of ' + owner) + ' entered ' + roomName + ' at tick ' + W.time);
    return c;
}
/** What a creep's live parts can do in a tick (boosts counted). */
function raidPower(c) {
    return { attack: C.ATTACK_POWER * c._power('attack', 'attack'), ranged: C.RANGED_ATTACK_POWER * c._power('ranged_attack', 'rangedAttack'),
        dismantle: C.DISMANTLE_POWER * c._power('work', 'dismantle'), heal: c._power('heal', 'heal') };
}
/** Where a hostile creep can walk in a room of ours: not through our ramparts (`through`: at that cost, to find the one in the way). */
function raidMatrix(room, self, through) {
    const m = roomMatrix(room, null).clone();
    for (const s of room.structures) if (s.structureType === 'rampart' && s.my && m.get(s.pos.x, s.pos.y) !== 255) m.set(s.pos.x, s.pos.y, through || 255);
    // Creeps are in the way, except their own healers: one of those changes places with the fighter that comes.
    const mate = o => !!self && !o.my && !!o._pow && !(o._pow.attack || o._pow.ranged || o._pow.dismantle);
    for (const o of room.creeps) if (o !== self && !o.spawning && !(through && o.my)) m.set(o.pos.x, o.pos.y, mate(o) ? 4 : 255);
    return m;
}
/**
 * NPC invaders in a room that is not ours (a remote, a keeper room), by the engine's code
 * (processor/intents/creeps/invaders: findAttack.js, healer.js, flee.js, shootAtWill.js). All of them decide on
 * what stood there when the tick began, then their shots and heals land and they step.
 * A shooter without ATTACK parts keeps three tiles off, goes to a healer below half its hits, and shoots the
 * creep of ours with the fewest hits in reach. A healer heals the one that has lost most (12 a part beside it,
 * 4 up to three tiles away), goes to the nearest hurt one, flees to four tiles when nobody is hurt or when it is
 * below half its own hits. Swamp holds them like any creep (their bodies have a MOVE a part). They and the
 * keepers leave each other alone.
 */
function runNpcs(list) {
    const D = (a, b) => Math.max(Math.abs(a.pos.x - b.pos.x), Math.abs(a.pos.y - b.pos.y));
    const byRoom = {};
    for (const c of list) (byRoom[c.pos.roomName] = byRoom[c.pos.roomName] || []).push(c);
    for (const rn in byRoom) {
        const room = W.rooms[rn]; const pack = byRoom[rn];
        const was = o => (o._was != null ? o._was : o.hits);
        const live = (c, type) => (c._pow0 ? c._pow0[type] : 0) > 0;
        const ours = room.creeps.filter(o => o.my && !o.spawning);
        const matrix = creeps => { const m = roomMatrix(room, null).clone(); if (creeps) for (const o of room.creeps) if (!o.spawning) m.set(o.pos.x, o.pos.y, 255); return m; };
        const open = matrix(false); let full = null;
        const crowded = () => full || (full = matrix(true));
        const nearest = (c, goals, ignoreCreeps) => {
            goals = goals.filter(o => o !== c); if (!goals.length) return null;
            const near = goals.find(o => D(c, o) <= 1); if (near) return { target: near, step: null };
            const res = search(c.pos, goals.map(o => ({ pos: o.pos, range: 1 })), { roomCallback: () => (ignoreCreeps ? open : crowded()), maxRooms: 1, maxOps: 4000 });
            if (res.incomplete || !res.path.length) return null;
            const end = res.path[res.path.length - 1];
            const target = goals.find(o => Math.max(Math.abs(o.pos.x - end.x), Math.abs(o.pos.y - end.y)) <= 1);
            return { target, step: res.path[0] };
        };
        const flee = (c, range) => {
            const from = ours.filter(o => D(c, o) < range); if (!from.length) return null;
            const goals = []; const m = crowded();
            for (let x = Math.max(1, c.pos.x - 8); x <= Math.min(48, c.pos.x + 8); x++) for (let y = Math.max(1, c.pos.y - 8); y <= Math.min(48, c.pos.y + 8); y++) {
                if (m.get(x, y) === 255 || room.terrain.get(x, y) === 1) continue;
                if (from.every(o => Math.max(Math.abs(o.pos.x - x), Math.abs(o.pos.y - y)) >= range)) goals.push({ pos: new RoomPosition(x, y, rn), range: 0 });
            }
            if (!goals.length) return null;
            const res = search(c.pos, goals, { roomCallback: () => m, maxRooms: 1, maxOps: 2000 });
            return res.path[0] || null;
        };
        for (const c of pack) c._pow0 = c._pow;
        const acts = [];
        for (const c of pack) {
            const act = { c }; acts.push(act);
            if (c.body.some(p => p.type === 'heal')) {
                const inReach = pack.filter(o => D(o, c) <= 3).sort((a, b) => (b.hitsMax - was(b)) - (a.hitsMax - was(a)));
                if (inReach.length && live(c, 'heal')) act.heal = [inReach[0], D(c, inReach[0]) <= 1 ? C.HEAL_POWER : C.RANGED_HEAL_POWER];
                if (was(c) < c.hitsMax / 2) {
                    act.step = flee(c, 4);
                    if (!act.step) { const t = nearest(c, pack.filter(o => live(o, 'heal'))); act.step = t && t.step; }
                    continue;
                }
                let t = pack.some(o => o === c && was(o) < o.hitsMax) ? { target: c, step: null } : nearest(c, pack.filter(o => was(o) < o.hitsMax));
                if (!t) {
                    act.step = flee(c, 4);
                    if (act.step) continue;
                    t = nearest(c, pack.filter(o => !live(o, 'heal')));
                    if (!t && !pack.some(o => o !== c && !live(o, 'heal'))) act.dies = true;
                }
                // (Beside its target it steps after it, into the tile that leaves.)
                if (t && t.target !== c) act.step = t.step || t.target.pos;
                continue;
            }
            const melee = live(c, 'attack');
            if (live(c, 'ranged')) {
                const inReach = ours.filter(o => D(o, c) <= 3);
                if (inReach.length) act.shot = inReach.reduce((a, o) => (was(o) < was(a) ? o : a));
                if (!melee) { act.step = flee(c, 3); if (act.step) continue; }
            }
            if (was(c) < c.hitsMax / 2 && !melee) { const t = nearest(c, pack.filter(o => live(o, 'heal'))); if (t) { act.step = t.step || t.target.pos; continue; } }
            if (melee) act.hit = ours.find(o => D(o, c) <= 1);
            const t = nearest(c, ours, true);
            if (t && (melee || D(c, t.target) > 3)) act.step = t.step;
        }
        const strikeAt = (c, victim, dmg, type) => {
            victim._takeDamage(dmg);
            logEvent(rn, { event: C.EVENT_ATTACK, objectId: c.id, data: { targetId: victim.id, damage: dmg, attackType: type } });
            W.stats.raidHits = W.stats.raidHits || {}; W.stats.raidHits.creep = (W.stats.raidHits.creep || 0) + dmg;
        };
        for (const a of acts) {
            if (a.shot) strikeAt(a.c, a.shot, a.c._pow0.ranged, C.EVENT_ATTACK_TYPE_RANGED);
            if (a.hit) {
                strikeAt(a.c, a.hit, a.c._pow0.attack, C.EVENT_ATTACK_TYPE_MELEE);
                const back = C.ATTACK_POWER * a.hit._power('attack', 'attack'); if (back > 0) a.c._takeDamage(back);
            }
        }
        // (After all the damage of the tick, as in the engine: what is healed first is not lost.)
        for (const a of acts) if (a.heal) a.heal[0].hits = Math.min(a.heal[0].hitsMax, a.heal[0].hits + a.heal[1] * a.c._pow0.heal);
        for (const a of acts) if (a.dies) a.c.hits = 0;
        // Steps: into a free tile, or one its own side leaves this tick.
        const movers = acts.filter(a => a.step && !(a.c.fatigue > 0));
        for (let again = true; again;) {
            again = false;
            for (const a of movers.slice()) {
                const there = room.creeps.find(o => o !== a.c && !o.spawning && o.pos.x === a.step.x && o.pos.y === a.step.y);
                const swap = there && movers.find(b => b.c === there && b.step.x === a.c.pos.x && b.step.y === a.c.pos.y);
                if ((there && !swap) || blockingAt(room, a.step.x, a.step.y) || a.step.x < 0 || a.step.x > 49 || a.step.y < 0 || a.step.y > 49) continue;
                for (const b of swap ? [a, swap] : [a]) {
                    const swamp = room.terrain.get(b.step.x, b.step.y) === 2;
                    b.c.pos = new RoomPosition(b.step.x, b.step.y, rn);
                    b.c.fatigue = (b.c.fatigue || 0) + b.c.body.filter(p => p.type !== 'move').length * (swamp ? 10 : 2);
                    movers.splice(movers.indexOf(b), 1);
                }
                again = true;
            }
        }
        for (const c of pack) c.fatigue = Math.max(0, (c.fatigue || 0) - 2 * c.getActiveBodyparts('move'));
    }
}
function runInvaders() {
    if (!W.hostiles) return;
    for (const c of W.hostiles) { c.ticksToLive--; if (!c._pow) c._pow = raidPower(c); }
    const npc = c => { const ctrl = W.rooms[c.pos.roomName].controller; return c.owner.username === 'Invader' && !(ctrl && ctrl.my); };
    const npcs = W.hostiles.filter(npc);
    runNpcs(npcs);
    const acted = new Set();
    for (const c of W.hostiles) {
        if (npcs.includes(c)) continue;
        const room = W.rooms[c.pos.roomName]; const ctrl = room.controller;
        // Safe mode: nothing they do lands.
        if (ctrl && ctrl.my && ctrl.safeMode) { acted.add(c); continue; }
        const pow = c._pow;   // the parts that were alive when the tick began, as in the game
        const reach = pow.attack || pow.dismantle ? 1 : 3;
        // Healers: whoever of theirs in reach has lost most (12 a part next to it, 4 up to three tiles away).
        if (pow.heal) {
            let best = null;
            for (const f of W.hostiles) {
                if (f.pos.roomName !== c.pos.roomName || c.pos.getRangeTo(f) > 3 || f.hits >= f.hitsMax) continue;
                if (!best || f.hitsMax - f.hits > best.hitsMax - best.hits) best = f;
            }
            if (best) best.hits = Math.min(best.hitsMax, best.hits + (c.pos.getRangeTo(best) <= 1 ? C.HEAL_POWER : C.RANGED_HEAL_POWER) * pow.heal);
        }
        if (!pow.attack && !pow.ranged && !pow.dismantle) continue;
        const ours = room.creeps.filter(o => o.my && !o.spawning && !o._pc && o.hits > 0);
        const mineStructs = room.structures.filter(o => o.my && o.hits > 0);
        const cover = o => (o.structureType === 'rampart' ? null : mineStructs.find(s => s.structureType === 'rampart' && s.pos.x === o.pos.x && s.pos.y === o.pos.y));
        let held = false;   // a hit hand to hand keeps the creep where it stands; a shot on the way does not
        const hit = (victim, dmg, type) => {
            const t = cover(victim) || victim;
            if (t._takeDamage) t._takeDamage(dmg); else t.hits -= dmg;
            logEvent(room.name, { event: C.EVENT_ATTACK, objectId: c.id, data: { targetId: t.id, damage: dmg, attackType: type } });
            attackMail(t, c.owner && c.owner.username);
            const kind = t.structureType || 'creep';
            W.stats.raidHits = W.stats.raidHits || {}; W.stats.raidHits[kind] = (W.stats.raidHits[kind] || 0) + dmg;
            // A creep hit hand to hand hits back with its ATTACK parts.
            if (type === C.EVENT_ATTACK_TYPE_MELEE && t instanceof Creep && !t._pc) {
                const back = C.ATTACK_POWER * t._power('attack', 'attack');
                if (back > 0) { c._takeDamage(back); logEvent(room.name, { event: C.EVENT_ATTACK, objectId: t.id, data: { targetId: c.id, damage: back, attackType: C.EVENT_ATTACK_TYPE_HIT_BACK } }); }
            }
            if (type !== C.EVENT_ATTACK_TYPE_RANGED || reach === 3) held = true;
        };
        // The way in when no creep of ours can be walked to: straight toward the nearest spawn, as if our ramparts
        // were not there (the invaders' moveTo with ignoreDestructibleStructures), hitting the one in the way.
        let gate = null;
        let step = null;
        if (ctrl && ctrl.my) {
            // Only those that can hurt a creep go after one: WORK parts take buildings down.
            const goals = pow.attack || pow.ranged ? ours.map(o => ({ pos: o.pos, range: reach })) : [];
            const res = goals.length ? search(c.pos, goals, { roomCallback: () => raidMatrix(room, c), plainCost: 2, swampCost: 10, maxRooms: 1, maxOps: 4000 }) : null;
            if (res && !res.incomplete) step = res.path[0] || null;
            else {
                let goal = null;
                for (const o of mineStructs) if (o.structureType === 'spawn' && (!goal || c.pos.getRangeTo(o) < c.pos.getRangeTo(goal))) goal = o;
                if (!goal) for (const o of mineStructs) if (o.structureType !== 'rampart' && (!goal || c.pos.getRangeTo(o) < c.pos.getRangeTo(goal))) goal = o;
                // --raid ...:GX,GY: the tile they were sent to instead (a rampart of ours: the gate they break).
                if (c._goal) goal = { pos: new RoomPosition(c._goal.x, c._goal.y, room.name) };
                if (goal) {
                    const way = search(c.pos, { pos: goal.pos, range: c._goal ? 0 : 1 }, { roomCallback: () => raidMatrix(room, c, 2), plainCost: 2, swampCost: 10, maxRooms: 1, maxOps: 6000 });
                    for (const n of way.path) {
                        const r = mineStructs.find(o => o.structureType === 'rampart' && o.pos.x === n.x && o.pos.y === n.y);
                        if (r) { gate = r; break; }
                    }
                    const n = way.path[0];
                    if (n && !(gate && gate.pos.x === n.x && gate.pos.y === n.y)) step = n;
                    // Shooters stop where they can reach the gate.
                    if (gate && !pow.attack && !pow.dismantle && c.pos.getRangeTo(gate) <= 3) step = null;
                }
            }
        } else {
            // A room that is not ours (a remote, the guard of an enemy room): the nearest creep of ours.
            let goal = null;
            for (const o of ours) if (!goal || c.pos.getRangeTo(o) < c.pos.getRangeTo(goal)) goal = o;
            if (goal) {
                const res = search(c.pos, { pos: goal.pos, range: 1 }, { roomCallback: () => roomMatrix(room, null), plainCost: 2, swampCost: 10, maxRooms: 1 });
                step = res.path[0] || null;
            }
        }
        const weakest = list => list.reduce((a, o) => (!a || o.hits < a.hits ? o : a), null);
        // Hand to hand: a creep of ours first, then a building, then the gate. WORK parts only take structures down.
        const nearCreep = pow.attack ? weakest(ours.filter(o => c.pos.isNearTo(o))) : null;
        const nearBuilding = weakest(mineStructs.filter(o => o.structureType !== 'rampart' && c.pos.isNearTo(o)));
        const nearGate = gate && c.pos.isNearTo(gate) ? gate : null;
        let melee = nearCreep || nearBuilding || nearGate;
        if (melee === nearCreep && nearCreep) hit(nearCreep, pow.attack, C.EVENT_ATTACK_TYPE_MELEE);
        else if (melee && (pow.attack || pow.dismantle)) {
            if (pow.dismantle > pow.attack) hit(melee, pow.dismantle, C.EVENT_ATTACK_TYPE_DISMANTLE);
            else hit(melee, pow.attack, C.EVENT_ATTACK_TYPE_MELEE);
        }
        if (pow.ranged) {
            const shot = weakest(ours.filter(o => c.pos.getRangeTo(o) <= 3)) || weakest(mineStructs.filter(o => o.structureType !== 'rampart' && c.pos.getRangeTo(o) <= 3)) ||
                (gate && c.pos.getRangeTo(gate) <= 3 ? gate : null);
            if (shot) hit(shot, pow.ranged, C.EVENT_ATTACK_TYPE_RANGED);
        }
        if (!held && step) {
            const there = room.creeps.find(o => o.pos.x === step.x && o.pos.y === step.y);
            const swap = there && !there.my && there._pow && !(there._pow.attack || there._pow.ranged || there._pow.dismantle);
            if (swap) there.pos = new RoomPosition(c.pos.x, c.pos.y, room.name);
            if (!there || swap) c.pos = new RoomPosition(step.x, step.y, room.name);
        }
    }
    // Healers keep next to the nearest fighter of theirs.
    for (const c of W.hostiles) {
        if (npcs.includes(c) || acted.has(c) || !c._pow.heal || c._pow.attack || c._pow.ranged || c._pow.dismantle) continue;
        const room = W.rooms[c.pos.roomName];
        let lead = null;
        for (const f of W.hostiles) {
            if (f === c || f.pos.roomName !== c.pos.roomName || !(f._pow.attack || f._pow.ranged || f._pow.dismantle)) continue;
            if (!lead || c.pos.getRangeTo(f) < c.pos.getRangeTo(lead)) lead = f;
        }
        if (!lead || c.pos.isNearTo(lead)) continue;
        const res = search(c.pos, { pos: lead.pos, range: 1 }, { roomCallback: () => (room.controller && room.controller.my ? raidMatrix(room, c) : roomMatrix(room, null)), plainCost: 2, swampCost: 10, maxRooms: 1, maxOps: 2000 });
        const n = res.path[0];
        if (n && !room.creeps.some(o => o.pos.x === n.x && o.pos.y === n.y)) c.pos = new RoomPosition(n.x, n.y, room.name);
    }
    // The dead go (a heal in the same tick can still save one, as in the game); the rest start the next tick with the parts they have left.
    for (const c of W.hostiles.slice()) {
        if (c.ticksToLive <= 0) c.hits = 0;
        if (c.hits <= 0) {
            const room = W.rooms[c.pos.roomName];
            room.creeps = room.creeps.filter(o => o !== c); delete W.objects[c.id]; W.hostiles = W.hostiles.filter(o => o !== c);
            { const t = new Tombstone(c.pos.x, c.pos.y, room.name, corpse(c), c.body.length * 5); room.tombstones.push(t); W.objects[t.id] = t; }
            W.stats.raidersKilled = (W.stats.raidersKilled || 0) + 1;
            W.logs.push((c.owner.username === 'Invader' ? 'invader' : 'raider of ' + c.owner.username) + ' died at tick ' + W.time);
            continue;
        }
        c._pow = raidPower(c);
    }
    // What everybody had when the next tick begins: NPC invaders decide on that (runNpcs).
    for (const rn of new Set(W.hostiles.map(c => c.pos.roomName))) for (const o of W.rooms[rn].creeps) o._was = o.hits;
}
/* ---------------- source keepers ---------------- */
// Like the game's: a keeper (5000 hits; 10 ATTACK, 10 RANGED_ATTACK, 17 TOUGH, 13 MOVE) walks from its lair to the
// source or mineral nearest to it and stays there. Each tick it hits the weakest creep of ours next to it (300) and
// shoots the weakest one up to three tiles away (100); it never chases. When it is gone (killed, or its 1500 ticks
// over) its lair makes a new one 300 ticks later (lair.ticksToSpawn counts down meanwhile).
const KEEPER_BODY = [].concat(Array(17).fill('tough'), Array(13).fill('move'), Array(10).fill('attack'), Array(10).fill('ranged_attack'));
function addKeeper(room, x, y, body, hits, ttl, id) {
    const c = new Creep(x, y, room.name, 'Keeper' + (nextId++), (body || KEEPER_BODY.map(t => ({ type: t }))).map(b => ({ type: b.type || b, hits: 100 })));
    c.my = false; c.owner = { username: 'Source Keeper' }; c.ticksToLive = ttl || 1500;
    if (hits != null) c.hits = hits;
    if (id) c.id = id;
    room.creeps.push(c); W.objects[c.id] = c; (W.keepers = W.keepers || []).push(c);
    return c;
}
function runKeepers() {
    const lairs = [];
    for (const rn in W.rooms) for (const s of W.rooms[rn].structures) if (s.structureType === 'keeperLair') lairs.push(s);
    if (!lairs.length) return;
    W.keepers = W.keepers || [];
    for (const c of W.keepers.slice()) {
        c.ticksToLive--;
        if (c.ticksToLive > 0 && c.hits > 0) continue;
        const room = W.rooms[c.pos.roomName];
        room.creeps = room.creeps.filter(o => o !== c); delete W.objects[c.id]; W.keepers = W.keepers.filter(o => o !== c);
        if (c.hits <= 0) {
            W.stats.keepersKilled = (W.stats.keepersKilled || 0) + 1; W.logs.push('keeper killed in ' + room.name + ' at ' + c.pos.x + ',' + c.pos.y + ' tick ' + W.time);
            // (Some 600 energy when it had most of its life left, as in the game.)
            const left = corpse(c);
            if (Object.keys(left).length) { const t = new Tombstone(c.pos.x, c.pos.y, room.name, left, c.body.length * 5); room.tombstones.push(t); W.objects[t.id] = t; }
        }
    }
    for (const lair of lairs) {
        const room = lair.room;
        // A lair's keeper: the one in the room nearest to it, within reach of its source.
        const mine = W.keepers.find(k => k.pos.roomName === room.name && k.pos.getRangeTo(lair) <= 6 &&
            !lairs.some(l => l !== lair && l.room === room && l.pos.getRangeTo(k) < lair.pos.getRangeTo(k)));
        if (mine) { lair._next = undefined; lair.ticksToSpawn = undefined; continue; }
        if (lair._next == null) lair._next = W.time + 300;
        if (W.time >= lair._next) {
            lair._next = undefined; lair.ticksToSpawn = undefined;
            addKeeper(room, lair.pos.x, lair.pos.y);
            W.logs.push('keeper spawned in ' + room.name + ' at ' + lair.pos.x + ',' + lair.pos.y + ' tick ' + W.time);
        } else lair.ticksToSpawn = lair._next - W.time;
    }
    for (const c of W.keepers) {
        const room = W.rooms[c.pos.roomName];
        if (!c._home) {
            let best = null;
            for (const o of room.sources.concat(room.minerals)) if (c.pos.getRangeTo(o) <= 6 && (!best || c.pos.getRangeTo(o) < c.pos.getRangeTo(best))) best = o;
            c._home = best ? { x: best.pos.x, y: best.pos.y } : { x: c.pos.x, y: c.pos.y };
        }
        const ours = room.creeps.filter(o => o.my && !o.spawning && o.hits > 0);
        const weakest = list => list.reduce((a, o) => (!a || o.hits < a.hits ? o : a), null);
        const pow = raidPower(c);
        const near = weakest(ours.filter(o => c.pos.isNearTo(o)));
        if (near && pow.attack) {
            near._takeDamage(pow.attack);
            // Hit back by the ATTACK parts of the creep it hits.
            const back = C.ATTACK_POWER * near._power('attack', 'attack');
            if (back > 0) c._takeDamage(back);
        }
        const shot = weakest(ours.filter(o => c.pos.getRangeTo(o) <= 3));
        if (shot && pow.ranged) shot._takeDamage(pow.ranged);
        if (c.fatigue > 0) { c.fatigue = Math.max(0, c.fatigue - 2 * c.getActiveBodyparts('move')); continue; }
        const home = new RoomPosition(c._home.x, c._home.y, room.name);
        if (c.pos.isNearTo(home)) continue;
        const res = search(c.pos, { pos: home, range: 1 }, { roomCallback: () => roomMatrix(room, null), plainCost: 2, swampCost: 10, maxRooms: 1, maxOps: 2000 });
        const n = res.path[0];
        if (n && !room.creeps.some(o => o.pos.x === n.x && o.pos.y === n.y)) {
            c.pos = new RoomPosition(n.x, n.y, room.name);
            // Its 37 parts that are not MOVE weigh on its 13 MOVE: a step every third tick on plain ground.
            c.fatigue = 2 * c.body.filter(p => p.type !== 'move').length * (room.terrain.get(n.x, n.y) === 2 ? 5 : 1);
        }
    }
}
/* ---------------- enemy rooms ---------------- */
// A room another player owns, loaded with that player's creeps (W.enemies). It is no opponent AI, only what
// a walled base does to attackers: its towers fire at our creeps (600 damage up to range 5, falling to 150
// at range 20, 10 energy a shot, one target until it is dead) and get 20 energy a tick while the room has a
// hauler and stored energy; armed creeps come up behind their own walls and shoot or hit what gets in reach; up to
// two workers mend the walls and ramparts we damage, back to what they had in the snapshot. They never
// step on a tile our creeps can walk to. Nobody harvests, upgrades or spawns.
function towerPower(base, range) { return Math.floor(range <= 5 ? base : range >= 20 ? base / 4 : base - base * 0.75 * (range - 5) / 15); }
/** Tiles our creeps in this room can walk to without breaking anything (creeps ignored). */
function ourReach(room, mine) {
    const m = roomMatrix(room, null);
    const seen = new Uint8Array(2500); const queue = [];
    for (const c of mine) { const i = c.pos.y * 50 + c.pos.x; if (!seen[i]) { seen[i] = 1; queue.push(i); } }
    for (let q = 0; q < queue.length; q++) {
        const x = queue[q] % 50, y = (queue[q] - x) / 50;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            const nx = x + dx, ny = y + dy; if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const i = ny * 50 + nx; if (seen[i] || m.get(nx, ny) === 255) continue;
            seen[i] = 1; queue.push(i);
        }
    }
    return seen;
}
/** Where an enemy creep may walk this tick: its own ramparts are open, our side of the walls and every creep are not. */
function enemyGrid(room, mine) {
    if (room._eg && room._eg.t === W.time) return room._eg.m;
    const m = new CostMatrix();
    for (let y = 0; y < 50; y++) for (let x = 0; x < 50; x++) if (room.terrain.get(x, y) === 1) m.set(x, y, 255);
    for (const s of room.structures) if (s.structureType === 'road' && m.get(s.pos.x, s.pos.y) !== 255) m.set(s.pos.x, s.pos.y, 1);
    for (const s of room.structures) if (C.OBSTACLE_OBJECT_TYPES.includes(s.structureType) || (s.structureType === 'rampart' && s.my)) m.set(s.pos.x, s.pos.y, 255);
    for (const o of room.sources.concat(room.minerals, room.controller ? [room.controller] : [])) m.set(o.pos.x, o.pos.y, 255);
    const reach = ourReach(room, mine);
    for (let i = 0; i < 2500; i++) if (reach[i]) m._bits[i] = 255;
    for (const c of room.creeps) m.set(c.pos.x, c.pos.y, 255);
    room._eg = { t: W.time, m };
    return m;
}
/** One step toward a place; false when there is no way to get within range of it. */
function enemyStep(c, room, mine, pos, range) {
    const m = enemyGrid(room, mine);
    const res = search(c.pos, { pos, range }, { roomCallback: () => m, plainCost: 2, swampCost: 10, maxRooms: 1, maxOps: 2000 });
    if (res.path.length) { const n = res.path[0]; c.pos = new RoomPosition(n.x, n.y, room.name); m.set(n.x, n.y, 255); }
    return !res.incomplete;
}
function runEnemies() {
    if (!W.enemies || !W.enemies.length) return;
    const parts = (c, type) => c.body.filter(p => p.type === type && p.hits > 0).length;
    for (const c of W.enemies.slice()) {
        if (--c.ticksToLive <= 0) c.hits = 0;
        if (c.hits > 0) continue;
        const room = W.rooms[c.pos.roomName];
        room.creeps = room.creeps.filter(o => o !== c); delete W.objects[c.id]; W.enemies = W.enemies.filter(o => o !== c);
        const t = new Tombstone(c.pos.x, c.pos.y, room.name, corpse(c), c.body.length * 5); room.tombstones.push(t); W.objects[t.id] = t;
        W.stats.enemyKilled = (W.stats.enemyKilled || 0) + 1;
        W.logs.push('enemy ' + c.name + ' died in ' + room.name + ' at tick ' + W.time);
    }
    const byRoom = {};
    for (const c of W.enemies) (byRoom[c.pos.roomName] = byRoom[c.pos.roomName] || []).push(c);
    for (const rn in W.rooms) {
        const room = W.rooms[rn]; const ctrl = room.controller;
        if (!ctrl || !ctrl.owner || ctrl.my || ctrl.safeMode) continue;
        const theirs = byRoom[rn] || [];
        const mine = room.creeps.filter(o => o.my && !o.spawning);
        const hurt = (victim, dmg) => { const lost = victim._takeDamage(dmg); W.stats.enemyDamage = (W.stats.enemyDamage || 0) + lost; attackMail(victim, ctrl.owner.username); };
        // Towers: refilled by the haulers out of the storage, one target each until it is dead.
        const towers = room.structures.filter(s => s.structureType === 'tower' && !s.my && s.isActive());
        const haulers = theirs.filter(c => parts(c, 'carry') && !parts(c, 'work') && !parts(c, 'attack') && !parts(c, 'ranged_attack')).length;
        const stock = room.structures.find(s => s.structureType === 'storage' && !s.my && s.owner && (s.store.energy || 0) > 0);
        if (haulers && stock && towers.length) {
            const low = towers.slice().sort((a, b) => (a.store.energy || 0) - (b.store.energy || 0))[0];
            const n = Math.min(20, 1000 - (low.store.energy || 0), stock.store.energy);
            if (n > 0) { low.store.energy = (low.store.energy || 0) + n; stock.store.energy -= n; }
        }
        for (const tw of towers) {
            if (!mine.length || (tw.store.energy || 0) < 10) continue;
            let t = tw._focus && W.objects[tw._focus];
            if (!t || !t.my || t.hits <= 0 || t.pos.roomName !== rn) {
                t = null;
                for (const o of mine) { if (o.hits <= 0) continue; if (!t || tw.pos.getRangeTo(o) < tw.pos.getRangeTo(t) || (tw.pos.getRangeTo(o) === tw.pos.getRangeTo(t) && o.hits < t.hits)) t = o; }
            }
            if (!t) continue;
            tw._focus = t.id; tw.store.energy -= 10;
            hurt(t, towerPower(600, tw.pos.getRangeTo(t)));
            W.stats.towerShots = (W.stats.towerShots || 0) + 1;
        }
        // Armed creeps: shoot or hit what is in reach, otherwise close in from behind the walls.
        for (const c of theirs) {
            const ra = parts(c, 'ranged_attack'), at = parts(c, 'attack');
            if (!ra && !at) continue;
            let victim = null;
            for (const o of mine) { if (o.hits <= 0) continue; const d = c.pos.getRangeTo(o); if (d > (ra ? 3 : 1)) continue; if (!victim || o.hits < victim.hits) victim = o; }
            if (victim) { const d = c.pos.getRangeTo(victim); hurt(victim, (ra ? 10 * ra : 0) + (at && d <= 1 ? 30 * at : 0)); continue; }
            let near = null;
            for (const o of mine) if (!near || c.pos.getRangeTo(o) < c.pos.getRangeTo(near)) near = o;
            if (near) enemyStep(c, room, mine, near.pos, ra ? 3 : 1);
        }
        // Menders: mobile workers, those named after walls or repairs first, two at most.
        const menders = theirs.filter(c => parts(c, 'work') && parts(c, 'carry') && parts(c, 'move') >= parts(c, 'work'))
            .sort((a, b) => (/wall|repair|mason|fort/i.test(b.name) ? 1 : 0) - (/wall|repair|mason|fort/i.test(a.name) ? 1 : 0)).slice(0, 2);
        if (!menders.length) continue;
        const damaged = room.structures.filter(s => s._hits0 != null && s.hits > 0 && s.hits < s._hits0 && !(s._skip > W.time));
        if (!damaged.length) continue;
        for (const c of menders) {
            if (!(c.store.energy > 0)) {
                if (!stock) continue;
                if (c.pos.isNearTo(stock)) { const n = Math.min(c.store.getCapacity(), stock.store.energy); c.store.energy = n; stock.store.energy -= n; }
                else enemyStep(c, room, mine, stock.pos, 1);
                continue;
            }
            let t = c._mend && W.objects[c._mend];
            if (!t || !(t.hits > 0) || !(t.hits < t._hits0) || t._skip > W.time) { t = null; for (const s of damaged) if (!t || s._hits0 - s.hits > t._hits0 - t.hits) t = s; }
            if (!t) continue;
            c._mend = t.id;
            if (c.pos.inRangeTo(t, 3)) {
                const n = Math.min(parts(c, 'work'), c.store.energy);
                c.store.energy -= n; t.hits = Math.min(t._hits0, t.hits + n * 100);
                W.stats.enemyRepair = (W.stats.enemyRepair || 0) + n * 100;
            } else if (!enemyStep(c, room, mine, t.pos, 3)) { t._skip = W.time + 100; c._mend = null; }
        }
    }
}
/** Strip ownership from a loaded room: controller neutral, owned structures gone (as after a loss). */
function makeUnowned(roomName) {
    const room = W.rooms[roomName];
    room.controller.my = false; room.controller.owner = undefined; room.controller.level = 0; room.controller.progress = 0; room.controller.sign = undefined;
    for (const s of room.structures.slice()) if (s.my) destroyStructure(s, false);
    for (const c of room.creeps.slice()) killCreep(c, true);
    room.sites = []; for (const id in W.sites) if (W.sites[id].pos.roomName === roomName) delete W.sites[id];
}
/**
 * Another player's reservation on a neutral room: `ticks` left (0 keeps the snapshot's) and, with `rate`,
 * a reserver of `rate` CLAIM parts standing at the controller. It adds its parts every tick and wins every
 * race for a freed controller (the worst case: in the game the user whose intents the server reads first
 * wins). Killed, it is back 300 ticks later on a free tile next to the controller, if there is one.
 */
function makeReserved(roomName, ticks, rate) {
    const ctrl = W.rooms[roomName].controller;
    if (ticks || !ctrl.reservation || ctrl.reservation.username === MY_NAME) ctrl.reservation = { username: 'other', ticksToEnd: ticks || 1000 };
    ctrl._holder = { username: ctrl.reservation.username, rate: rate || 0, creep: null, back: W.time };
}
function holderTick(room, ctrl, h) {
    if (h.creep && (h.creep.hits <= 0 || --h.creep.ticksToLive <= 0)) {
        room.creeps = room.creeps.filter(o => o !== h.creep); delete W.objects[h.creep.id];
        W.logs.push('RESERVER of ' + h.username + ' died in ' + room.name + ' at ' + W.time);
        h.creep = null; h.back = W.time + 300;
    }
    if (!h.creep && h.rate && W.time >= h.back) {
        let pos = null;
        for (let dx = -1; dx <= 1 && !pos; dx++) for (let dy = -1; dy <= 1 && !pos; dy++) {
            const x = ctrl.pos.x + dx, y = ctrl.pos.y + dy;
            if ((dx || dy) && room.terrain.get(x, y) !== 1 && !blockingAt(room, x, y) && !room.creeps.some(o => o.pos.x === x && o.pos.y === y)) pos = { x, y };
        }
        if (pos) {
            const body = [];
            for (let i = 0; i < h.rate; i++) body.push({ type: 'claim', hits: 100 });
            for (let i = 0; i < h.rate; i++) body.push({ type: 'move', hits: 100 });
            const c = new Creep(pos.x, pos.y, room.name, 'reserver_' + (nextId++), body);
            c.my = false; c.owner = { username: h.username }; c.ticksToLive = 600;
            room.creeps.push(c); W.objects[c.id] = c; h.creep = c;
        }
    }
    if (!h.creep) return;
    if (ctrl.reservation && ctrl.reservation.username === h.username) ctrl.reservation.ticksToEnd = Math.min(C.CONTROLLER_RESERVE_MAX, ctrl.reservation.ticksToEnd + h.rate);
    else if (!ctrl.reservation) {
        ctrl.reservation = { username: h.username, ticksToEnd: h.rate + 1 };
        if (!W.stats.retaken) W.logs.push('RESERVED AGAIN ' + room.name + ' by ' + h.username + ' at ' + W.time);
        W.stats.retaken = (W.stats.retaken || 0) + 1;
    }
}
/** Hand a loaded room to another player: controller and structures hostile, a guard creep inside. */
function makeHostile(roomName) {
    const room = W.rooms[roomName];
    room.controller.my = false; room.controller.owner = { username: 'other' }; room.controller.sign = undefined;
    for (const c of room.creeps.slice()) killCreep(c, true);
    for (const s of room.structures) if (s.my) { s.my = false; s.owner = { username: 'other' }; if (s.structureType === 'spawn') delete W.spawns[s.name]; }
    room.sites = []; for (const id in W.sites) if (W.sites[id].pos.roomName === roomName) delete W.sites[id];
    spawnInvader(roomName, ['tough', 'tough', 'attack', 'attack', 'attack', 'attack', 'move', 'move', 'move', 'move', 'move', 'move']);
}
/** Lose a room the way a downgrade does: controller neutral, creeps dead, our structures still standing (inactive). */
function makeLost(roomName) {
    const room = W.rooms[roomName];
    room.controller.my = false; room.controller.owner = undefined; room.controller.level = 0; room.controller.progress = 0; room.controller.sign = undefined;
    for (const c of room.creeps.slice()) killCreep(c, true);
}
/** --fog: is this room in Game.rooms this tick (one of our creeps or structures in it, or an observer looking)? */
function visible(room) {
    if (!W.fog) return true;
    if (room.controller && room.controller.my) return true;
    if (W.observed[room.name] === W.time) return true;
    return room.creeps.some(c => c.my) || room.structures.some(s => s.my);
}
function makeGame() {
    const rooms = {}; for (const n in W.rooms) if (visible(W.rooms[n])) rooms[n] = W.rooms[n];
    const creeps = {}; for (const n in W.creeps) if (!W.creeps[n]._pc) creeps[n] = W.creeps[n];
    return {
        time: W.time,
        rooms,
        creeps,
        powerCreeps: Object.assign({}, W.powerCreeps),
        gpl: gplInfo(),
        spawns: Object.assign({}, W.spawns),
        constructionSites: Object.assign({}, W.sites),
        structures: {},
        gcl: { level: W.gcl, progress: 0, progressTotal: 1 },
        // Account-bound resources: the pixels (generated, --pixels=N, less what was sold).
        resources: { pixel: W.pixels },
        cpu: {
            limit: W.cpuLimit, bucket: W.bucket, tickLimit: 500,
            // (--cpu=USED: the same figure at any time of the tick, so that two runs do the same whatever else the machine is doing.)
            getUsed() { return W.cpuFixed != null ? W.cpuFixed : Number(process.hrtime.bigint() - W.tickStart) / 1e6; },
            generatePixel() { if (W.bucket < 10000) return C.ERR_NOT_ENOUGH_RESOURCES; W.bucket -= 10000; W.pixels++; return C.OK; },
        },
        getObjectById(id) { const o = W.objects[id]; if (!o) return null; if (W.fog && o.pos && W.rooms[o.pos.roomName] && !visible(W.rooms[o.pos.roomName])) return null; return o; },
        map: {
            // Map visuals draw nothing here; lines and polylines are counted (stats.mapLines,
            // stats.mapPaths), e.g. the war traces.
            visual: {
                line() { W.stats.mapLines = (W.stats.mapLines || 0) + 1; },
                poly() { W.stats.mapPaths = (W.stats.mapPaths || 0) + 1; },
                circle() { }, text() { }, rect() { },
            },
            describeExits(name) {
                const room = W.rooms[name]; const out = {}; const w = worldXY(name);
                const edge = (dir, check) => { if (check()) out[dir] = roomNameFromWorld(w.x + (dir === 3 ? 1 : dir === 7 ? -1 : 0), w.y + (dir === 1 ? 1 : dir === 5 ? -1 : 0)); };
                if (!room) { out[1] = roomNameFromWorld(w.x, w.y + 1); out[3] = roomNameFromWorld(w.x + 1, w.y); out[5] = roomNameFromWorld(w.x, w.y - 1); out[7] = roomNameFromWorld(w.x - 1, w.y); return out; }
                edge(1, () => { for (let x = 0; x < 50; x++) if (room.terrain.get(x, 0) !== 1) return true; return false; });
                edge(5, () => { for (let x = 0; x < 50; x++) if (room.terrain.get(x, 49) !== 1) return true; return false; });
                edge(7, () => { for (let y = 0; y < 50; y++) if (room.terrain.get(0, y) !== 1) return true; return false; });
                edge(3, () => { for (let y = 0; y < 50; y++) if (room.terrain.get(49, y) !== 1) return true; return false; });
                return out;
            },
            findRoute(from, to, opts) {
                // Cheapest route over room exits by routeCallback cost (default 1, Infinity closes a room);
                // unloaded rooms count as open plains.
                if (from === to) return [];
                const cb = opts && opts.routeCallback;
                const dist = { [from]: 0 }; const prev = {}; const done = {}; const queue = [from];
                while (queue.length) {
                    let bi = 0; for (let i = 1; i < queue.length; i++) if (dist[queue[i]] < dist[queue[bi]]) bi = i;
                    const cur = queue.splice(bi, 1)[0];
                    if (done[cur]) continue; done[cur] = true;
                    if (cur === to) { const out = []; let x = cur; while (prev[x]) { out.unshift({ exit: prev[x].exit, room: x }); x = prev[x].room; } return out; }
                    if (Object.keys(done).length > 400) return C.ERR_NO_PATH;
                    const exits = this.describeExits(cur);
                    for (const dir in exits) {
                        const n = exits[dir];
                        if (done[n]) continue;
                        let c = cb ? cb(n, cur) : 1; if (c === undefined) c = 1;
                        if (c === Infinity) continue;
                        if (!(n in dist) || dist[cur] + c < dist[n]) { dist[n] = dist[cur] + c; prev[n] = { room: cur, exit: +dir }; queue.push(n); }
                    }
                }
                return C.ERR_NO_PATH;
            },
            getRoomLinearDistance(a, b) { const p = worldXY(a), q = worldXY(b); return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y)); },
            hasTerminalConnection(a, b) { return terminalLink(a, b); },
            getRoomStatus() { return { status: 'normal', timestamp: null }; },
            getRoomTerrain(name) { return W.rooms[name] ? W.rooms[name].terrain : new Terrain('0'.repeat(2500)); },
        },
        market: makeMarket(),
        notify(msg) { W.notifications.push(msg); },
        shard: { name: 'sim' },
    };
}

/* ------------------------------------------------------------------ */
/* Market                                                               */
/* ------------------------------------------------------------------ */

// Made-up reference prices (credits a unit) for the scenario market: what things "usually" trade at.
const MARKET_PRICES = { energy: 10, power: 150, ops: 5, battery: 60, H: 30, O: 20, U: 15, L: 15, K: 15, Z: 15, X: 60, G: 150, OH: 60, ZK: 40, UL: 40, pixel: 40000 };
function refPrice(res) {
    const m = W.market;
    if (m.ref[res] != null) return m.ref[res];
    if (C.INTERSHARD_RESOURCES.includes(res)) return null;
    if (!C.RESOURCES_ALL.includes(res) || !/^[A-Z0-9]+$/.test(res)) return null;
    // Compounds: first tier 40, second 120, third 300.
    return res.length <= 2 ? 40 : res[0] === 'X' ? 300 : 120;
}
function marketDist(a, b) { const p = worldXY(a), q = worldXY(b); return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y)); }
/**
 * Game.map.hasTerminalConnection: rooms that share a border always trade; any others need a
 * chain of active terminal nodes, which every room has here but the ones of --cut.
 */
function terminalLink(a, b) {
    if (!a || !b || a === b) return true;
    const p = worldXY(a), q = worldXY(b);
    if (Math.abs(p.x - q.x) + Math.abs(p.y - q.y) === 1) return true;
    return !W.cut[a] && !W.cut[b];
}
function myTerminal(roomName) {
    const room = W.rooms[roomName];
    return room && room.controller && room.controller.my ? room.structures.find(x => x.structureType === 'terminal' && x.my) || null : null;
}
/**
 * --market: credits, and other players' orders for every resource with a reference price: a
 * buy order a little below it and a sell order a little above it at the nearest crossroads
 * (the NPC terminal), and a better-priced pair too far away to be worth the energy.
 */
function enableMarket(credits, near, far) {
    W.credits = credits;
    W.market = { ref: Object.assign({}, MARKET_PRICES), book: [], txIn: [], txOut: [], seq: 0, dealTick: -1, dealCount: 0, near, far, seeded: false };
}
function addOrder(type, res, price, amount, roomName) {
    const o = { id: 'ord' + (++W.market.seq), created: W.time, type, resourceType: res, roomName, amount, remainingAmount: amount, price };
    W.market.book.push(o);
    return o;
}
function seedMarket() {
    const m = W.market;
    m.seeded = true;
    for (const res of C.RESOURCES_ALL) {
        const p = refPrice(res);
        if (p == null || m.ref[res] === 0) continue;
        addOrder('buy', res, +(p * 0.92).toFixed(3), 30000, m.near);
        addOrder('sell', res, +(p * 1.1).toFixed(3), 30000, m.near);
        addOrder('buy', res, +(p * 1.04).toFixed(3), 30000, m.far);
        addOrder('sell', res, +(p * 0.97).toFixed(3), 30000, m.far);
    }
    // Pixels are bound to the account: their orders have no room, a deal needs no terminal.
    const px = m.ref.pixel;
    if (px) {
        addOrder('buy', 'pixel', +(px * 1.05).toFixed(3), 1000, undefined);
        addOrder('buy', 'pixel', +(px * 0.98).toFixed(3), 20000, undefined);
        addOrder('buy', 'pixel', +(px * 0.6).toFixed(3), 50000, undefined);
        addOrder('sell', 'pixel', +(px * 1.15).toFixed(3), 5000, undefined);
    }
}
function ourOrderView(o) {
    const term = myTerminal(o.roomName);
    let amount = 0;
    if (term) amount = o.type === 'sell' ? Math.min(o.remainingAmount, term.store[o.resourceType] || 0) : Math.min(o.remainingAmount, Math.floor(W.credits / o.price));
    return { id: o.id, created: o.created, active: amount > 0, type: o.type, resourceType: o.resourceType, roomName: o.roomName, amount, remainingAmount: o.remainingAmount, totalAmount: o.totalAmount, price: o.price };
}
function makeMarket() {
    const cost = (amount, a, b) => Math.ceil(amount * (1 - Math.exp(-marketDist(a, b) / 30)));
    if (!W.market) return { calcTransactionCost: cost };
    const m = W.market;
    if (!m.seeded) seedMarket();
    const mine = {};
    for (const id in W.orders) if (W.orders[id].created < W.time) mine[id] = ourOrderView(W.orders[id]);
    const fee = n => { if (W.credits < n) return false; W.credits -= n; W.stats.marketFees = (W.stats.marketFees || 0) + n; return true; };
    const tx = (list, res, amount, from, to, order) => { list.unshift({ transactionId: 'tx' + (++m.seq), time: W.time, sender: { username: 'x' }, recipient: { username: 'y' }, resourceType: res, amount, from, to, order }); if (list.length > 100) list.length = 100; };
    return {
        credits: W.credits,
        orders: mine,
        incomingTransactions: m.txIn.filter(t => t.time < W.time),
        outgoingTransactions: m.txOut.filter(t => t.time < W.time),
        calcTransactionCost: cost,
        getAllOrders(filter) {
            // Like the game's: everybody's orders, our own active ones among them.
            let all = m.book.filter(o => o.amount > 0).map(o => Object.assign({}, o));
            for (const id in mine) if (mine[id].active) { const o = Object.assign({}, mine[id]); delete o.active; delete o.totalAmount; all.push(o); }
            if (typeof filter === 'function') all = all.filter(filter);
            else if (filter) all = all.filter(o => Object.keys(filter).every(k => o[k] === filter[k]));
            return all;
        },
        getOrderById(id) { const o = m.book.find(x => x.id === id); return o ? Object.assign({}, o) : mine[id] || null; },
        getHistory(res) {
            const out = [];
            const list = res ? [res] : C.RESOURCES_ALL.concat(['pixel']);
            for (const r of list) {
                const p = refPrice(r);
                if (p == null || m.ref[r] === 0) continue;
                // 14 days around the reference price, the same for every run.
                for (let d = 14; d >= 1; d--) out.push({ resourceType: r, date: '2026-11-' + String(30 - d).padStart(2, '0'), transactions: 20, volume: 50000, avgPrice: +(p * (1 + ((d % 5) - 2) * 0.01)).toFixed(3), stddevPrice: +(p * 0.1).toFixed(3) });
            }
            return out;
        },
        deal(id, amount, roomName) {
            const o = m.book.find(x => x.id === id);
            if (!o || !(amount > 0) || amount > o.amount) return C.ERR_INVALID_ARGS;
            if (m.dealTick !== W.time) { m.dealTick = W.time; m.dealCount = 0; }
            if (C.INTERSHARD_RESOURCES.includes(o.resourceType)) {
                // Account-bound: no terminal, no energy for the way.
                if (m.dealCount >= 10) return C.ERR_FULL;
                if (o.resourceType !== 'pixel') return C.ERR_INVALID_ARGS;
                if (o.type === 'buy') {
                    if (W.pixels < amount) return C.ERR_NOT_ENOUGH_RESOURCES;
                    W.pixels -= amount; W.credits += amount * o.price;
                    tx(m.txOut, o.resourceType, amount, undefined, undefined, { id: o.id, type: 'buy', price: o.price });
                } else {
                    if (W.credits < amount * o.price) return C.ERR_NOT_ENOUGH_RESOURCES;
                    W.pixels += amount; W.credits -= amount * o.price;
                    tx(m.txIn, o.resourceType, amount, undefined, undefined, { id: o.id, type: 'sell', price: o.price });
                }
                o.amount -= amount; o.remainingAmount -= amount; m.dealCount++;
                W.stats.pixelsSold = (W.stats.pixelsSold || 0) + (o.type === 'buy' ? amount : 0);
                return C.OK;
            }
            const term = myTerminal(roomName);
            if (!term) return C.ERR_NOT_OWNER;
            if (m.dealTick !== W.time) { m.dealTick = W.time; m.dealCount = 0; }
            if (m.dealCount >= 10) return C.ERR_FULL;
            if (term.cooldown > 0) return C.ERR_TIRED;
            if (!terminalLink(roomName, o.roomName)) { W.stats.dealsNoPath = (W.stats.dealsNoPath || 0) + 1; return C.ERR_NO_PATH; }
            const res = o.resourceType;
            const energy = cost(amount, roomName, o.roomName);
            if (o.type === 'buy') {
                // We sell: the goods and the energy for the way come out of our terminal.
                if ((term.store[res] || 0) < amount + (res === 'energy' ? energy : 0) || (term.store.energy || 0) < energy) return C.ERR_NOT_ENOUGH_RESOURCES;
                term.store[res] -= amount; if (!term.store[res]) delete term.store[res];
                term.store.energy = (term.store.energy || 0) - energy;
                W.credits += amount * o.price;
                tx(m.txOut, res, amount, roomName, o.roomName, { id: o.id, type: 'buy', price: o.price });
                W.stats.sold = W.stats.sold || {}; W.stats.sold[res] = (W.stats.sold[res] || 0) + amount;
            } else {
                if (W.credits < amount * o.price || (term.store.energy || 0) < energy) return C.ERR_NOT_ENOUGH_RESOURCES;
                W.credits -= amount * o.price;
                term.store.energy = (term.store.energy || 0) - energy;
                term.store[res] = (term.store[res] || 0) + amount;
                tx(m.txIn, res, amount, o.roomName, roomName, { id: o.id, type: 'sell', price: o.price });
                W.stats.bought = W.stats.bought || {}; W.stats.bought[res] = (W.stats.bought[res] || 0) + amount;
            }
            o.amount -= amount; o.remainingAmount -= amount;
            m.dealCount++; term.cooldown = C.TERMINAL_COOLDOWN;
            W.stats.dealEnergy = (W.stats.dealEnergy || 0) + energy;
            return C.OK;
        },
        createOrder(params) {
            const { type, resourceType, price, totalAmount, roomName } = params || {};
            if ((type !== 'sell' && type !== 'buy') || !C.RESOURCES_ALL.includes(resourceType) || !(price > 0) || !(totalAmount > 0)) return C.ERR_INVALID_ARGS;
            if (!myTerminal(roomName)) return C.ERR_NOT_OWNER;
            if (Object.keys(W.orders).length >= C.MARKET_MAX_ORDERS) return C.ERR_FULL;
            if (!fee(price * totalAmount * C.MARKET_FEE)) return C.ERR_NOT_ENOUGH_RESOURCES;
            const id = 'my' + (++m.seq);
            W.orders[id] = { id, created: W.time, type, resourceType, roomName, remainingAmount: totalAmount, totalAmount, price };
            W.stats.ordersCreated = (W.stats.ordersCreated || 0) + 1;
            return C.OK;
        },
        cancelOrder(id) { if (!W.orders[id]) return C.ERR_INVALID_ARGS; delete W.orders[id]; W.stats.ordersCancelled = (W.stats.ordersCancelled || 0) + 1; return C.OK; },
        changeOrderPrice(id, price) {
            const o = W.orders[id];
            if (!o || !(price > 0)) return C.ERR_INVALID_ARGS;
            if (price > o.price && !fee((price - o.price) * o.remainingAmount * C.MARKET_FEE)) return C.ERR_NOT_ENOUGH_RESOURCES;
            o.price = price; W.stats.ordersRepriced = (W.stats.ordersRepriced || 0) + 1;
            return C.OK;
        },
        extendOrder(id, add) {
            const o = W.orders[id];
            if (!o || !(add > 0)) return C.ERR_INVALID_ARGS;
            if (!fee(o.price * add * C.MARKET_FEE)) return C.ERR_NOT_ENOUGH_RESOURCES;
            o.remainingAmount += add; o.totalAmount += add; W.stats.ordersExtended = (W.stats.ordersExtended || 0) + 1;
            return C.OK;
        },
    };
}
/**
 * Other players at our orders: every fifth tick somebody takes 1500 units from a sell order of
 * ours that asks no more than 3% above the reference price, and delivers as much to a buy
 * order that bids no less than 3% below it. They pay the energy for the way.
 */
function runMarket() {
    const m = W.market;
    if (!m || W.time % 5) return;
    for (const id in W.orders) {
        const o = W.orders[id];
        const ref = refPrice(o.resourceType);
        const term = myTerminal(o.roomName);
        if (!term || ref == null || o.created >= W.time) continue;
        if (o.type === 'sell' && o.price <= ref * 1.03) {
            const n = Math.min(1500, o.remainingAmount, term.store[o.resourceType] || 0);
            if (n > 0) {
                term.store[o.resourceType] -= n; if (!term.store[o.resourceType]) delete term.store[o.resourceType];
                W.credits += n * o.price; o.remainingAmount -= n;
                m.txOut.unshift({ transactionId: 'tx' + (++m.seq), time: W.time, sender: { username: 'x' }, recipient: { username: 'y' }, resourceType: o.resourceType, amount: n, from: o.roomName, to: m.near, order: { id, type: 'sell', price: o.price } });
                W.stats.sold = W.stats.sold || {}; W.stats.sold[o.resourceType] = (W.stats.sold[o.resourceType] || 0) + n;
            }
        } else if (o.type === 'buy' && o.price >= ref * 0.97) {
            const n = Math.min(1500, o.remainingAmount, Math.floor(W.credits / o.price));
            if (n > 0) {
                term.store[o.resourceType] = (term.store[o.resourceType] || 0) + n;
                W.credits -= n * o.price; o.remainingAmount -= n;
                m.txIn.unshift({ transactionId: 'tx' + (++m.seq), time: W.time, sender: { username: 'x' }, recipient: { username: 'y' }, resourceType: o.resourceType, amount: n, from: m.near, to: o.roomName, order: { id, type: 'buy', price: o.price } });
                W.stats.bought = W.stats.bought || {}; W.stats.bought[o.resourceType] = (W.stats.bought[o.resourceType] || 0) + n;
            }
        }
        // Like the game's: a filled order stays among ours, inactive with 0 left, until cancelled.
    }
    if (m.txIn.length > 100) m.txIn.length = 100;
    if (m.txOut.length > 100) m.txOut.length = 100;
}

function installGlobals() {
    for (const k in C) global[k] = C[k];
    global.RoomPosition = RoomPosition;
    global.PathFinder = PathFinder;
    global.Creep = Creep; global.Structure = Structure; global.Room = Room; global.Source = Source; global.Mineral = Mineral;
    global.StructureSpawn = Structure; global.ConstructionSite = ConstructionSite; global.Resource = Resource;
    global.PowerCreep = PowerCreep; global.Ruin = Ruin; global.Tombstone = Tombstone;
    // Room visuals of any room, as in the game; they draw nothing here, polylines are counted (stats.roomPaths).
    global.RoomVisual = class RoomVisual {
        constructor(roomName) { this.roomName = roomName; }
        poly() { W.stats.roomPaths = (W.stats.roomPaths || 0) + 1; return this; }
        line() { return this; } circle() { return this; } text() { return this; } rect() { return this; }
    };
    global._ = undefined;
}

/** Put a lesser invader core into a room: it reserves the controller, so nobody else can harvest there. */
function addCore(roomName) {
    const room = W.rooms[roomName]; const rc = room.controller;
    let pos = null;
    for (let d = 2; d < 8 && !pos; d++) for (let dx = -d; dx <= d && !pos; dx++) for (let dy = -d; dy <= d && !pos; dy++) {
        const x = rc.pos.x + dx, y = rc.pos.y + dy;
        if (x > 1 && x < 48 && y > 1 && y < 48 && !blockingAt(room, x, y)) pos = { x, y };
    }
    const s = new Structure(pos.x, pos.y, roomName, 'invaderCore', { owner: 'Invader', level: 0 });
    room.structures.push(s); W.objects[s.id] = s;
    rc.reservation = { username: 'Invader', ticksToEnd: 2500 };
    return s;
}

/** A power bank in a (highway) room: `power` units behind 2M hits, gone after `decay` ticks. */
function addBank(roomName, x, y, power, decay) {
    const room = W.rooms[roomName];
    if (!room) throw new Error('--bank: room ' + roomName + ' is not loaded');
    if (blockingAt(room, x, y)) throw new Error('--bank: ' + roomName + ' ' + x + ',' + y + ' is not free');
    const s = new Structure(x, y, roomName, 'powerBank', { neutral: true, store: { power }, ticksToDecay: decay || C.POWER_BANK_DECAY });
    room.structures.push(s); W.objects[s.id] = s;
    W.logs.push('power bank (' + power + ') in ' + roomName + ' at ' + x + ',' + y + ' tick ' + W.time);
    return s;
}

module.exports = { addBank, enableMarket, addOrder, refPrice, PowerCreep, gplInfo, addCore, W, C, loadRoom, endTick, makeGame, installGlobals, RoomPosition, Room, Structure, Creep, Resource, PathFinder, blockingAt, spawnInvader, parseBody, runInvaders, makeUnowned, makeReserved, makeLost, makeHostile };
