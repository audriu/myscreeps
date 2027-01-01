/* Runner: node run.js <scriptDir> <rooms,comma> <ticks> [--core=ROOM] [--give=ROOM:res=N,...] [--rcl=ROOM:N] [--hub=ROOM] [--focus=ROOM] [--armory=ROOM:X,Y[:TICK]] [--boost] [--quiet] [--map] [--trace=N] [--invade=ROOM:TICK[:big|:dis]] [--raid=ROOM:TICK:OWNER:BODIES[:X,Y[:GX,GY]]] [--safe=ROOM[:N]] [--unowned=ROOM] [--reserved=ROOM[:TICKS[:RATE]]] [--lost=ROOM] [--gcl=N] [--pixels=N] [--gclraise=TICK] [--release=ROOM:TICK] [--hostile=ROOM] [--war=TARGET:TICK] [--nomuster] [--go] [--cheap] [--unclaim[=N]] [--status=N] [--spawndiag] [--mem=TICK:path=JSON] [--memfile=FILE] [--dump=path] [--bank=ROOM:X,Y:POWER[:TICK[:DECAY]]] [--fog] [--power=N] [--cfg=path=JSON] [--data=DIR] [--cpu=USED[/LIMIT]] [--series=N]
 * Room data comes from tools/sim/data (see fetch.js). */
const fs = require('fs');
const path = require('path');
const E = require('./engine');
const { W } = E;

const args = process.argv.slice(2);
const scriptDir = path.resolve(args[0]);
const rooms = args[1].split(',');
const ticks = +args[2] || 500;
const quiet = args.includes('--quiet');
const showMap = args.includes('--map');
const traceArg = args.find(a => a.startsWith('--trace='));
const traceEvery = traceArg ? +traceArg.split('=')[1] : 0;
const invadeArg = args.find(a => a.startsWith('--invade='));   // --invade=ROOM:TICK[:big|:dis]
const unownedArg = args.find(a => a.startsWith('--unowned=')); // --unowned=ROOM
// --raid=ROOM:TICK:OWNER:BODIES[:X,Y[:GX,GY]]: creeps of another player (OWNER Invader: NPC invaders) walk into a room at TICK, next
// to X,Y when given. With no creep of ours to walk to they go for the nearest spawn, or for the tile GX,GY, and break the rampart
// in the way. BODIES: creeps joined by +, each a body in order like 5T,20A.UH,25M (T tough, A attack, R ranged_attack, H heal,
// W work, M move, C carry, X claim; a boost after the dot), or one of the sets below. Repeat the flag for several raids.
const RAIDS = {
    pair: '5T,20A,25M+5T,20H,25M',                                             // W47N31, 2026-12-17: an attacker and its healer, no boosts
    invaders: '16T,25M,3R,4W,2A+25M,25H',                                      // W46N27, 2026-12-01: an NPC invader and its healer
    boosted: '16T.GO,25M,3R.KO,4W.ZH,2A.UH+25M,25H.LO+25M,25H.LO',             // W49N26, 2026-12-11: a boosted NPC invader, two boosted healers
    siege: '10T.XGHO2,30W.XZH2O,10M.XZHO2+10T.XGHO2,30W.XZH2O,10M.XZHO2+10T.XGHO2,30H.XLHO2,10M.XZHO2+10T.XGHO2,30H.XLHO2,10M.XZHO2',   // two boosted dismantlers, two boosted healers
};
const raidArgs = args.filter(a => a.startsWith('--raid=')).map(a => {
    const p = a.slice(7).split(':');
    if (p.length < 4) throw new Error('--raid=ROOM:TICK:OWNER:BODIES[:X,Y[:GX,GY]]');
    const xy = v => (v ? { x: +v.split(',')[0], y: +v.split(',')[1] } : null);
    return { room: p[0], tick: +p[1], owner: p[2], bodies: (RAIDS[p[3]] || p[3]).split('+').map(E.parseBody), at: xy(p[4]), goal: xy(p[5]) };
});
const reservedArg = args.find(a => a.startsWith('--reserved=')); // --reserved=ROOM[:TICKS[:RATE]] (another player's reservation, kept up by RATE CLAIM parts)
const lostArg = args.find(a => a.startsWith('--lost='));       // --lost=ROOM (controller lost, buildings remain)
const spawnDiag = args.includes('--spawndiag');
const hostileArg = args.find(a => a.startsWith('--hostile=')); // --hostile=ROOM (another player's room with a guard)
const warArg = args.find(a => a.startsWith('--war='));         // --war=TARGET:TICK (muster from tick 1, target set at TICK)
const cheapArg = args.find(a => a === '--cheap' || a.startsWith('--cheap=')); // --cheap (low-energy muster from tick 1)
const statusArg = args.find(a => a.startsWith('--status=')); // --status=N (print warStatus() every N ticks, like the console)
const gclArg = args.find(a => a.startsWith('--gcl='));         // --gcl=N (Game.gcl.level)
const gclRaiseArg = args.find(a => a.startsWith('--gclraise=')); // --gclraise=TICK (GCL level +1 at that tick)
const releaseArg = args.find(a => a.startsWith('--release=')); // --release=ROOM:TICK (sets Memory.empire.release at that tick)
const seriesArg = args.find(a => a.startsWith('--series='));   // --series=N (every N ticks one line of totals: points, boosted WORK at the controllers, what the empire holds of the upgrade boost)
const resetArg = args.find(a => a.startsWith('--reset='));     // --reset=N (every N ticks the script starts anew, as the game does to it every now and then: only Memory is left)
const cpuArg = args.find(a => a.startsWith('--cpu='));         // --cpu=USED[/LIMIT] (Game.cpu.getUsed() is USED on every tick instead of the wall clock; LIMIT: Game.cpu.limit)
const dataArg = args.find(a => a.startsWith('--data='));       // --data=DIR (another snapshot set: rooms/, terrain/, time.json)
const memFileArg = args.find(a => a.startsWith('--memfile=')); // --memfile=FILE (JSON merged into Memory on the second tick)
const dataDir = dataArg ? path.resolve(dataArg.split('=')[1]) : path.resolve(__dirname, 'data');
const meta = fs.existsSync(path.join(dataDir, 'time.json')) ? JSON.parse(fs.readFileSync(path.join(dataDir, 'time.json'))) : { time: 78296030 };
const startTime = meta.time;

E.installGlobals();
W.time = startTime;
for (const r of rooms) E.loadRoom(r, dataDir);
if (unownedArg) E.makeUnowned(unownedArg.split('=')[1]);
if (reservedArg) { const p = reservedArg.split('=')[1].split(':'); E.makeReserved(p[0], +p[1] || 0, +p[2] || 0); }
if (lostArg) E.makeLost(lostArg.split('=')[1]);
if (hostileArg) E.makeHostile(hostileArg.split('=')[1]);
if (gclArg) W.gcl = +gclArg.split('=')[1];
if (cpuArg) { const [used, limit] = cpuArg.split('=')[1].split('/'); W.cpuFixed = +used; if (limit) W.cpuLimit = +limit; }
// --pixels=N: the account holds N pixels (Game.resources.pixel).
const pixelsArg = args.find(a => a.startsWith('--pixels='));
if (pixelsArg) W.pixels = +pixelsArg.split('=')[1];
// --safe=ROOM[:N]: that controller starts with no safe mode running and no cooldown, and with N charges when given
// (a snapshot keeps what the room had: a room in safe mode stays in it, and no other room can start one meanwhile).
for (const a of args.filter(a => a.startsWith('--safe='))) {
    const [room, n] = a.slice(7).split(':'); const c = W.rooms[room].controller;
    c.safeMode = undefined; c.safeModeCooldown = undefined; if (n != null) c.safeModeAvailable = +n;
}
// --core=ROOM: a lesser invader core that keeps the controller reserved.
for (const a of args.filter(a => a.startsWith('--core='))) E.addCore(a.split('=')[1]);
// --rcl=ROOM:N: set the controller level (to try what the planner does at RCL7/8).
for (const a of args.filter(a => a.startsWith('--rcl='))) { const [room, n] = a.split('=')[1].split(':'); const c = W.rooms[room].controller; c.level = +n; c.progress = 0; c.ticksToDowngrade = E.C.CONTROLLER_DOWNGRADE[+n]; }
// --give=ROOM:energy=300000,G=5000: put resources into our storage there (the terminal when there is no storage).
for (const a of args.filter(a => a.startsWith('--give='))) {
    const spec = a.slice(7); const room = W.rooms[spec.slice(0, spec.indexOf(':'))];
    const dest = room.structures.find(s => s.structureType === 'storage' && s.my) || room.structures.find(s => s.structureType === 'terminal' && s.my);
    if (!dest) throw new Error('--give: no storage or terminal of ours in ' + room.name);
    for (const kv of spec.slice(spec.indexOf(':') + 1).split(',')) { const [k, v] = kv.split('='); dest.store[k] = (dest.store[k] || 0) + +v; }
}
// --market[=CREDITS]: a market with other players' orders around made-up reference prices (see the README);
// --price=RES:PRICE changes one of them (0: nobody trades it); --order=buy|sell:RES:PRICE:AMOUNT:ROOM adds an order.
const marketArg = args.find(a => a === '--market' || a.startsWith('--market='));
if (marketArg) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(rooms[0]);
    const near = m[1] + Math.round(+m[2] / 10) * 10 + m[3] + Math.round(+m[4] / 10) * 10;
    const far = (m[1] === 'W' ? 'E' : 'W') + '0' + m[3] + Math.round(+m[4] / 10) * 10;
    E.enableMarket(marketArg.includes('=') ? +marketArg.split('=')[1] : 0, near, far);
    for (const a of args.filter(a => a.startsWith('--price='))) { const [res, price] = a.slice(8).split(':'); W.market.ref[res] = +price; }
}
const orderArgs = args.filter(a => a.startsWith('--order=')).map(a => { const [type, res, price, amount, room] = a.slice(8).split(':'); return { type, res, price: +price, amount: +amount, room }; });
// --fog: Game.rooms holds only rooms with our creeps or structures in them, or an observer looking (the game's fog of war).
if (args.includes('--fog')) W.fog = true;
// --cut=ROOM[,ROOM]: no chain of terminal nodes reaches these rooms; their terminals trade only with the rooms they border.
for (const a of args.filter(a => a.startsWith('--cut='))) for (const rn of a.slice(6).split(',')) W.cut[rn] = true;
// --power=N: power the account has processed already (N = 4000 is Global Power Level 2).
const powerArg = args.find(a => a.startsWith('--power='));
if (powerArg) W.power = +powerArg.split('=')[1];
// --bank=ROOM:X,Y:POWER[:TICK[:DECAY]]: a power bank appears in that room at TICK (1), DECAY ticks to live (5000).
const bankArgs = args.filter(a => a.startsWith('--bank=')).map(a => { const [room, xy, power, tick, decay] = a.slice(7).split(':'); const [x, y] = xy.split(',').map(Number); return { room, x, y, power: +power, tick: +tick || 1, decay: +decay || 0 }; });
const hubArg = args.find(a => a.startsWith('--hub='));         // --hub=ROOM (Memory.empire.hub from tick 1)
const focusArg = args.find(a => a.startsWith('--focus='));     // --focus=ROOM (Memory.empire.focus from tick 1)
const armoryArg = args.find(a => a.startsWith('--armory='));   // --armory=ROOM:X,Y[:TICK] (Memory.rooms[ROOM].armory from tick 1, deleted at TICK)

// module loader mimicking Screeps' flat require()
const cache = {};
function req(name) {
    name = name.replace(/^\.\//, '');
    if (cache[name]) return cache[name].exports;
    const file = path.join(scriptDir, name + '.js');
    const src = fs.readFileSync(file, 'utf8');
    const mod = { exports: {} };
    cache[name] = mod;
    const fn = new Function('module', 'exports', 'require', 'console', src + '\n//# sourceURL=' + name + '.js');
    fn(mod, mod.exports, req, consoleProxy);
    return mod.exports;
}
const consoleLines = [];
// (console.logUnsafe is the game's console.log of before 2026-01: it renders markup, console.log shows it as text.)
const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const consoleProxy = { log: (...a) => { const s = a.join(' ').replace(/<[^>]+>/g, ''); consoleLines.push(s); if (!quiet) console.log('   ' + s); } };
consoleProxy.logUnsafe = (...a) => consoleProxy.log(unescape(a.join(' ').replace(/<[^>]+>/g, '')));

global.Memory = {};
let memoryJson = '{}';
// --cfg=power.afterNuker=false: a setting of the script's config.js for this run (repeat the flag for several).
// What the script itself puts into `global` (util.js keeps its heap there) goes at a restart too, as in the game.
const ownGlobals = new Set();
const watched = fn => {
    const had = new Set(Object.getOwnPropertyNames(global));
    try { return fn(); } finally { for (const k of Object.getOwnPropertyNames(global)) if (!had.has(k)) ownGlobals.add(k); }
};
const loadScript = () => {
    for (const name in cache) delete cache[name];
    for (const k of ownGlobals) delete global[k];
    for (const a of args.filter(a => a.startsWith('--cfg='))) {
        const spec = a.slice(6); const keys = spec.slice(0, spec.indexOf('=')).split('.'); const last = keys.pop();
        let o = req('config'); for (const k of keys) o = o[k];
        if (!o || !(last in o)) throw new Error('--cfg: config.js has no ' + spec.slice(0, spec.indexOf('=')));
        o[last] = JSON.parse(spec.slice(spec.indexOf('=') + 1));
    }
    return req('main');
};
let main = watched(loadScript);
const resetEvery = resetArg ? +resetArg.split('=')[1] : 0;
const cpuSamples = [];
let errors = 0;

function rampartSummary(room) {
    const h = room.structures.filter(s => s.structureType === 'rampart').map(s => s.hits).sort((a, b) => a - b);
    if (!h.length) return 0;
    return `${h.length}(min=${h[0]} mid=${h[h.length >> 1]} max=${h[h.length - 1]})`;
}

function other(store) { const out = {}; if (store) for (const k in store) if (k !== 'energy' && store[k] > 0) out[k] = store[k]; return out; }
function industry(room) {
    const parts = [];
    const stor = room.structures.find(s => s.structureType === 'storage' && s.my);
    const term = room.structures.find(s => s.structureType === 'terminal' && s.my);
    if (stor && Object.keys(other(stor.store)).length) parts.push('stock=' + JSON.stringify(other(stor.store)));
    if (term) parts.push('terminal=' + JSON.stringify(Object.assign({ energy: term.store.energy || 0 }, other(term.store))));
    const labs = room.structures.filter(s => s.structureType === 'lab' && s.my);
    if (labs.length) parts.push('labs=[' + labs.map(l => (l.mineralType ? l.mineralType + ':' + l.store[l.mineralType] : '-') + '/' + (l.store.energy || 0)).join(' ') + ']');
    const fac = room.structures.find(s => s.structureType === 'factory' && s.my);
    if (fac) parts.push('factory=' + JSON.stringify(Object.assign({}, fac.store)));
    const ps = room.structures.find(s => s.structureType === 'powerSpawn' && s.my);
    if (ps) parts.push('powerSpawn=' + (ps.store.power || 0) + 'p/' + (ps.store.energy || 0) + 'e');
    if (room.structures.some(s => s.structureType === 'observer' && s.my)) parts.push('observer');
    const nk = room.structures.find(s => s.structureType === 'nuker' && s.my);
    if (nk) parts.push('nuker=' + (nk.store.energy || 0) + 'e/' + (nk.store.G || 0) + 'G');
    const left = room.structures.filter(s => s.owner && !s.my && s.store && Object.keys(other(s.store)).length + (s.store.energy > 0 ? 1 : 0) > 0);
    if (left.length) parts.push('leftovers=[' + left.map(s => s.structureType + ':' + Object.values(Object.assign({}, s.store)).reduce((a, b) => a + b, 0)).join(' ') + ']');
    const mc = room.minerals[0]; const ex = room.structures.find(s => s.structureType === 'extractor');
    if (mc && ex) parts.push('mineral=' + mc.mineralType + ':' + mc.mineralAmount);
    return parts.length ? ' ' + parts.join(' ') : '';
}

function snapshot(tag) {
    for (const rn of rooms) {
        const room = W.rooms[rn];
        const ctrl = room.controller;
        const byRole = {};
        for (const c of room.creeps) { if (c.spawning) continue; const r = c._pc ? 'powerCreep' : ((Memory.creeps || {})[c.name] || {}).role || '?'; byRole[r] = (byRole[r] || 0) + 1; }
        // Transit rooms (highways, unclaimed rooms): who is standing in them, and what a remote mine looks like.
        if (!ctrl || (!ctrl.my && !ctrl.owner)) {
            const core = room.structures.some(s => s.structureType === 'invaderCore');
            const pb = room.structures.find(s => s.structureType === 'powerBank');
            const lying = room.resources.filter(r => r.resourceType === 'power').reduce((a, r) => a + r.amount, 0) + room.ruins.reduce((a, r) => a + (r.store.power || 0), 0);
            if (pb || lying) console.log(`[${tag}] ${rn} bank=${pb ? pb.store.power + 'p hits=' + pb.hits + ' decay=' + pb.ticksToDecay : 'broken'} lying=${lying} inRoom=${JSON.stringify(byRole)}`);
            if (Object.keys(byRole).length || (ctrl && ctrl.reservation) || core) console.log(`[${tag}] ${rn} transit inRoom=${JSON.stringify(byRole)}` + (ctrl ? ` reserved=${ctrl.reservation ? ctrl.reservation.username + ':' + ctrl.reservation.ticksToEnd : '-'}` : '') + (core ? ' CORE' : '') + (ctrl ? ` sign=${ctrl.sign ? ctrl.sign.text : '-'}` : '') + ` sources=${room.sources.map(s => s.energy + '/' + s.energyCapacity).join(',')} containers=${room.structures.filter(s => s.structureType === 'container').map(c => c.store.energy || 0).join(',')} sites=${room.sites.length} dropped=${room.resources.reduce((a, r) => a + r.amount, 0)} mined=${(W.stats.remote || {})[rn] || 0}`);
            continue;
        }
        const all = Object.values(W.creeps).filter(c => ((Memory.creeps || {})[c.name] || {}).home === rn);
        const spawns = room.structures.filter(s => s.structureType === 'spawn');
        const stor = room.storage;
        if (!ctrl.my) {
            const towers = room.structures.filter(s => s.structureType === 'tower' && !s.my);
            console.log(`[${tag}] ${rn} HOSTILE structures=${room.structures.filter(s => s.owner && !s.my).length} leftovers=${JSON.stringify(room.structures.filter(s => !s.my && !s.owner && s.hits != null).reduce((a, s) => (a[s.structureType] = (a[s.structureType] || 0) + 1, a), {}))} creeps=${room.creeps.filter(c => !c.my).length} ours=${room.creeps.filter(c => c.my).length} inRoom=${JSON.stringify(byRole)} ramparts=${rampartSummary(room)} towers=[${towers.map(t => t.store.energy || 0).join(',')}]` + (room.controller ? ` sign=${room.controller.sign ? room.controller.sign.text : '-'}` : ''));
            continue;
        }
        console.log(`[${tag}] ${rn} RCL${ctrl.level} prog=${ctrl.progress}/${ctrl.progressTotal || '-'} down=${ctrl.ticksToDowngrade} energy=${room.energyAvailable}/${room.energyCapacityAvailable} store=${stor ? stor.store.energy || 0 : '-'} creeps(home)=${all.length} inRoom=${JSON.stringify(byRole)} sites=${room.sites.length}${room.sites.length ? '(' + room.sites.map(s => s.structureType + ':' + s.progress + '/' + s.progressTotal).join(',') + ')' : ''} spawning=[${spawns.map(s => s.name + ':' + (s.spawning ? s.spawning.name + '/' + s.spawning.remainingTime : '-')).join(' ')}] containers=${room.structures.filter(s => s.structureType === 'container').map(c => c.store.energy || 0).join(',')} dropped=${room.resources.reduce((a, r) => a + r.amount, 0)} ramparts=${rampartSummary(room)}${room.creeps.some(c => !c.my) ? ' hostiles=' + room.creeps.filter(c => !c.my).length : ''} safe=${ctrl.safeMode ? 'ON:' + ctrl.safeMode : ctrl.safeModeCooldown ? 'cooldown:' + ctrl.safeModeCooldown : 'ready'}/${ctrl.safeModeAvailable} sign=${ctrl.sign ? ctrl.sign.text : '-'}${industry(room)}`);
    }
}

// --series=N: the totals two runs are compared by, every N ticks (cumulative, so any stretch is a difference of two lines):
// points and the energy they took, the upgraders' WORK parts and how many carry a boost, boosts given and taken back,
// and what the empire holds of the upgrade boosts and of what they are made of (stores, labs, creeps, tombstones, the floor).
const SERIES = ['G', 'GH', 'GH2O', 'XGH2O', 'OH', 'ZK', 'UL'];
function series(tick) {
    let work = 0, boostedWork = 0, upgraders = 0;
    const hold = {}; for (const r of SERIES) hold[r] = 0;
    const add = store => { if (store) for (const r of SERIES) hold[r] += store[r] || 0; };
    for (const n in W.creeps) {
        const c = W.creeps[n]; if (!c.my) continue;
        add(c.store);
        if (((Memory.creeps || {})[n] || {}).role !== 'upgrader' || c.spawning) continue;
        upgraders++;
        for (const p of c.body) if (p.type === 'work') { work++; if (p.boost) boostedWork++; }
    }
    for (const rn in W.rooms) {
        const room = W.rooms[rn];
        for (const s of room.structures) if (s.my && s.store) add(s.store);
        for (const t of room.tombstones) add(t.store);
        for (const r of room.resources) if (hold[r.resourceType] != null) hold[r.resourceType] += r.amount;
    }
    // Room by room, for the rooms with labs: upgraders' WORK parts that carry a boost / all of them, the
    // upgrade boost the room holds (stores and labs), labs cooling down for longer than a reaction takes (an unboost).
    const byRoom = [];
    for (const rn in W.rooms) {
        const room = W.rooms[rn];
        const labs = room.structures.filter(s => s.structureType === 'lab' && s.my);
        if (!labs.length) continue;
        let w = 0, b = 0, boost = 0;
        for (const n in W.creeps) {
            const c = W.creeps[n]; const m = (Memory.creeps || {})[n] || {};
            if (!c.my || c.spawning || m.role !== 'upgrader' || m.home !== rn) continue;
            for (const p of c.body) if (p.type === 'work') { w++; if (p.boost) b++; }
        }
        for (const s of room.structures) if (s.my && s.store) boost += (s.store.GH || 0) + (s.store.GH2O || 0) + (s.store.XGH2O || 0);
        byRoom.push(`${rn}=${b}/${w}:${boost}:${labs.filter(l => l.cooldown > 200).length}`);
    }
    if (byRoom.length) console.log(`[labs] ${tick} ${byRoom.join(' ')}`);
    const st = W.stats; const sum = o => Object.values(o || {}).reduce((a, b) => a + b, 0);
    console.log(`[series] ${tick} upgraded=${st.upgraded || 0} upgradeEnergy=${st.upgradeEnergy || 0} upgraders=${upgraders} work=${work} boostedWork=${boostedWork} boosted=${sum(st.boosted)} unboosted=${sum(st.unboosted)} back=${sum(st.unboostBack)} reactions=${JSON.stringify(st.reactions || {})} hold=${JSON.stringify(hold)}`);
}

snapshot('start');
if (seriesArg) series(0);
for (let i = 0; i < ticks; i++) {
    W.time++;
    global.Game = E.makeGame();
    global.Memory = JSON.parse(memoryJson);
    W.tickStart = process.hrtime.bigint();
    for (const b of bankArgs) if (i + 1 === b.tick) E.addBank(b.room, b.x, b.y, b.power, b.decay);
    if (i === 0 && W.market) for (const o of orderArgs) E.addOrder(o.type, o.res, o.price, o.amount, o.room);
    if (invadeArg) { const [, spec] = invadeArg.split('='); const [room, tick, big] = spec.split(':'); if (i + 1 === +tick) { const dis = big === 'dis'; E.spawnInvader(room, dis ? Array(25).fill('work').concat(Array(25).fill('move')) : big ? ['tough','tough','tough','tough','attack','attack','attack','attack','attack','attack','heal','heal','move','move','move','move','move','move','move','move'] : null); if (big && !dis) E.spawnInvader(room, null); if (dis) for (let n = 0; n < 2; n++) E.spawnInvader(room, Array(25).fill('work').concat(Array(25).fill('move'))); } }
    for (const r of raidArgs) if (i + 1 === r.tick) {
        for (const body of r.bodies) { const c = E.spawnInvader(r.room, body, r.owner, r.at); if (c && r.goal) c._goal = r.goal; }
        // A run starts with an empty Memory and the planner plans nothing while hostiles are in the room.
        const ctrl = W.rooms[r.room].controller; const plan = Memory.rooms && Memory.rooms[r.room] && Memory.rooms[r.room].plan;
        if (ctrl && ctrl.my && ctrl.level >= 4 && !(plan && plan.wall && plan.wall.length)) W.logs.push('RAID on ' + r.room + ', which has no perimeter in its plan: to the script a room without a wall (if it has one live, raid later or use --memfile)');
    }
    if (gclRaiseArg && i + 1 === +gclRaiseArg.split('=')[1]) W.gcl++;
    if (warArg) { const [room, tick] = warArg.split('=')[1].split(':'); if (i === 0) Memory.war = { muster: !args.includes('--nomuster') }; if (i + 1 === +tick) { Memory.war = Memory.war || {}; Memory.war.target = room; if (args.includes('--go')) Memory.war.go = W.time; } }
    // The first tick migrates Memory (Memory.empire is dropped): what the console would set goes in on the second.
    if (hubArg && i === 1) { Memory.empire = Memory.empire || {}; Memory.empire.hub = hubArg.split('=')[1]; }
    if (focusArg && i === 1) { Memory.empire = Memory.empire || {}; Memory.empire.focus = focusArg.split('=')[1]; }
    // --memfile=FILE: a JSON file merged into Memory on the second tick, e.g. the rooms' plans as they are live
    // ({"rooms":{"W49N26":{"plan":{...}}}}, from tools/mem.js): a run otherwise starts with an empty Memory.
    if (memFileArg && i === 1) {
        const merge = (to, from) => { for (const k in from) { if (from[k] && typeof from[k] === 'object' && !Array.isArray(from[k]) && to[k] && typeof to[k] === 'object') merge(to[k], from[k]); else to[k] = from[k]; } };
        merge(Memory, JSON.parse(fs.readFileSync(path.resolve(memFileArg.slice(10)), 'utf8')));
    }
    // --mem=TICK:path.to.key=JSON (as typed in the console, e.g. --mem=2:war.rally='"W45N29"'); JSON null deletes it.
    for (const a of args.filter(a => a.startsWith('--mem='))) {
        const spec = a.slice(6); const at = spec.indexOf(':'); const eq = spec.indexOf('=', at);
        if (i + 1 !== +spec.slice(0, at)) continue;
        const keys = spec.slice(at + 1, eq).split('.'); const val = JSON.parse(spec.slice(eq + 1));
        let o = Memory; for (const k of keys.slice(0, -1)) o = o[k] = (o[k] && typeof o[k] === 'object') ? o[k] : {};
        if (val === null) delete o[keys[keys.length - 1]]; else o[keys[keys.length - 1]] = val;
    }
    if (armoryArg) {
        const [room, xy, until] = armoryArg.split('=')[1].split(':'); const [x, y] = xy.split(',').map(Number);
        if (i === 1) { Memory.rooms = Memory.rooms || {}; (Memory.rooms[room] = Memory.rooms[room] || {}).armory = { x, y }; }
        if (until && i + 1 === +until && Memory.rooms && Memory.rooms[room]) delete Memory.rooms[room].armory;
    }
    if (args.includes('--boost') && i === 0) { Memory.war = Memory.war || {}; Memory.war.boost = true; }
    if (cheapArg && i === 0) { Memory.war = Memory.war || {}; if (!args.includes('--nomuster')) Memory.war.muster = true; Memory.war.cheap = cheapArg.includes('=') ? +cheapArg.split('=')[1] : true; }
    const unclaimArg = args.find(a => a === '--unclaim' || a.startsWith('--unclaim='));
    if (unclaimArg && i === 0) { Memory.war = Memory.war || {}; Memory.war.unclaim = unclaimArg.includes('=') ? +unclaimArg.split('=')[1] : true; }
    if (releaseArg) { const [room, tick] = releaseArg.split('=')[1].split(':'); if (i + 1 === +tick) { Memory.empire = Memory.empire || {}; Memory.empire.release = room; } }
    if (spawnDiag && (i + 1) % 25 === 0) {
        for (const sn in W.spawns) { const sp = W.spawns[sn]; if (sp.spawning && sp.spawning.remainingTime === 0) {
            const room = sp.room; const near = room.creeps.filter(c => !c.spawning && sp.pos.isNearTo(c)).map(c => { const m = (Memory.creeps || {})[c.name] || {}; return `${c.name}@${c.pos.x},${c.pos.y}[${m.role}/${m.task || ''}/${m.tk || ''}/fat${c.fatigue}]`; });
            const exits = (Memory.rooms[room.name] && Memory.rooms[room.name].plan && Memory.rooms[room.name].plan.exits || {})[sp.id];
            console.log(`   DIAG ${W.time} ${sn} blocked; exits=${JSON.stringify(exits)} near=${near.join(' ')}`); } }
    }
    if (resetEvery && i && i % resetEvery === 0) main = watched(loadScript);
    W.inScript = true;
    try { resetEvery ? watched(() => main.loop()) : main.loop(); } catch (e) { errors++; console.log('!! loop exception at ' + W.time + ': ' + (e.stack || e)); if (errors > 20) break; }
    W.inScript = false;
    // Ticks a room's labs were set to sleep through more than 200 ticks ahead (Memory.rooms[ROOM].labs.wake) with a
    // run of reactions still on: no reaction takes longer than 160, so that is a run waiting for something else.
    if (Memory.rooms) for (const rn of rooms) {
        const lm = Memory.rooms[rn] && Memory.rooms[rn].labs;
        if (lm && lm.job && lm.job.left > 0 && lm.wake - W.time > 200) { const a = W.stats.labsAsleep = W.stats.labsAsleep || {}; a[rn] = (a[rn] || 0) + 1; }
    }
    const used = Number(process.hrtime.bigint() - W.tickStart) / 1e6;
    cpuSamples.push(used);
    const spent = W.cpuFixed != null ? W.cpuFixed : used;
    W.bucket = Math.min(10000, W.bucket + Math.max(-W.bucket, W.cpuLimit - spent));
    if (statusArg && (i + 1) % +statusArg.split('=')[1] === 0) { try { console.log(global.warStatus()); } catch (e) { errors++; console.log('!! warStatus exception at ' + W.time + ': ' + (e.stack || e)); } }
    try { memoryJson = JSON.stringify(Memory); } catch (e) { console.log('!! Memory not serialisable: ' + e); break; }
    if (traceEvery && (i + 1) % traceEvery === 0) {
        for (const n in W.creeps) {
            const c = W.creeps[n]; const m = (Memory.creeps || {})[n] || {};
            console.log(`   T${W.time} ${(c._pc ? 'power:' + c.name : n).padEnd(30)} ${c._pc ? c.className : m.role || '?'} @${c.pos.roomName}:${c.pos.x},${c.pos.y} e=${c.store.energy || 0}/${c.store.getCapacity()} fat=${c.fatigue} ttl=${c.ticksToLive} work=${m.working} task=${m.task || ''} tk=${m.tk || ''} t=${m.t ? (W.objects[m.t] ? (W.objects[m.t].structureType || W.objects[m.t].constructor.name) + '@' + W.objects[m.t].pos.x + ',' + W.objects[m.t].pos.y : 'gone') : ''} spawning=${c.spawning} mv=${c._moveIntent ? c._moveIntent.x + ',' + c._moveIntent.y : '-'}`);
        }
    }
    E.endTick();
    if (seriesArg && (i + 1) % +seriesArg.split('=')[1] === 0) series(i + 1);
    if (!quiet && (i + 1) % Math.max(100, Math.floor(ticks / 10)) === 0) snapshot('t+' + (i + 1));
}
snapshot('end');
if (W.power || Object.keys(W.powerCreeps).length) console.log('power: gpl=' + JSON.stringify(E.gplInfo()) + ' creeps=' + Object.values(W.powerCreeps).map(p => `${p.name} L${p.level} ${JSON.stringify(Object.fromEntries(Object.entries(p.powers).map(([k, v]) => [k, v.level])))} ${p.pos ? '@' + p.pos.roomName + ':' + p.pos.x + ',' + p.pos.y + ' ttl=' + p.ticksToLive + ' ops=' + (p.store.ops || 0) : 'unspawned'}`).join('; '));
if (W.market) console.log('market: credits=' + Math.round(W.credits) + ' pixels=' + W.pixels + ' orders=' + (Object.values(W.orders).map(o => `${o.type} ${o.resourceType} ${o.remainingAmount}/${o.totalAmount}@${o.price} ${o.roomName}`).join(', ') || 'none'));
// --dump=path.to.key: print that part of Memory at the end (repeat the flag for several).
for (const a of args.filter(a => a.startsWith('--dump='))) {
    let o = JSON.parse(memoryJson); for (const k of a.slice(7).split('.')) o = o == null ? o : o[k];
    console.log('Memory.' + a.slice(7) + ' = ' + JSON.stringify(o));
}
const avg = cpuSamples.reduce((a, b) => a + b, 0) / cpuSamples.length;
const max = cpuSamples.reduce((a, b) => Math.max(a, b), 0);   // not Math.max(...): more than some 120,000 arguments overflow the stack
console.log(`\nsim: ticks=${ticks} errors=${errors} avgMs=${avg.toFixed(2)} maxMs=${max.toFixed(1)} memoryBytes=${memoryJson.length} stats=${JSON.stringify(W.stats)}`);
console.log('events: ' + W.logs.join(' | '));
if (W.notifications.length) console.log('notifications: ' + W.notifications.join(' | '));
// The game's own "under attack" mails (hits by other players on what has not switched them off), equal lines put together.
{ const m = Object.keys(W.attackMails); if (m.length) console.log('attack mails: ' + m.length + ' (' + m.reduce((a, k) => a + W.attackMails[k], 0) + ' hits): ' + m.slice(0, 12).join(' | ') + (m.length > 12 ? ' | ...' : '')); }
const errLines = consoleLines.filter(l => /error|exception|failed|TypeError|ReferenceError/i.test(l));
if (errLines.length) { console.log('\nconsole errors (' + errLines.length + '):'); const seen = {}; for (const l of errLines) { const k = l.replace(/^\[\d+\] /, '').slice(0, 160); if (seen[k]) continue; seen[k] = 1; console.log('  ' + l.slice(0, 400)); } }
if (showMap) {
    for (const rn of rooms) {
        const room = W.rooms[rn];
        const grid = [];
        for (let y = 0; y < 50; y++) { grid.push([]); for (let x = 0; x < 50; x++) grid[y].push(room.terrain.get(x, y) === 1 ? '#' : room.terrain.get(x, y) === 2 ? '~' : '.'); }
        const sym = { spawn: 'S', extension: 'e', tower: 'T', storage: 'K', terminal: 'M', container: 'c', road: '-', link: 'L', rampart: 'r', constructedWall: 'W', lab: 'b', extractor: 'x', factory: 'F', invaderCore: 'I' };
        for (const s of room.structures) if (s.structureType !== 'rampart') grid[s.pos.y][s.pos.x] = sym[s.structureType] || '?';
        for (const s of room.sites) grid[s.pos.y][s.pos.x] = (sym[s.structureType] || '?').toLowerCase() === (sym[s.structureType] || '?') ? '+' : '*';
        for (const s of room.sources) grid[s.pos.y][s.pos.x] = '$';
        for (const m of room.minerals) grid[m.pos.y][m.pos.x] = 'm';
        if (room.controller) grid[room.controller.pos.y][room.controller.pos.x] = 'C';
        for (const c of room.creeps) if (!c.spawning) grid[c.pos.y][c.pos.x] = 'o';
        console.log('\n' + rn + ' map (S spawn, e ext, T tower, K storage, M terminal, c container, L link, - road, + site, * site(big), $ source, C controller, o creep):');
        console.log(grid.map((row, y) => String(y).padStart(2) + ' ' + row.join('')).join('\n'));
    }
}
