/* Download room snapshots and terrain for an account's rooms from the public
 * Screeps API into tools/sim/data/. Usage: node fetch.js <username> [shard] [--neighbours] [--memory] [--out=DIR]
 * --neighbours also saves every room next to one of ours (remote mining).
 * --memory also saves the live Memory as memory.json (for --memfile: a run then starts where the game is,
 *   with its lab rooms, remotes and creep roles) and the rooms it names: the remotes, the rooms on the way
 *   to them and the keeper mines. It needs the auth token (SCREEPS_TOKEN or ~/.screeps_token, never kept
 *   in the repository) and is one of the 1440 Memory reads a day.
 * --out=DIR saves into DIR instead of tools/sim/data (run.js --data=DIR). */
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const username = process.argv[2];
const neighbours = process.argv.includes('--neighbours');
const withMemory = process.argv.includes('--memory');
const outArg = process.argv.find(a => a.startsWith('--out='));
const shard = process.argv.slice(3).find(a => !a.startsWith('--')) || 'shard1';
if (!username) {
    console.error('usage: node fetch.js <username> [shard] [--neighbours] [--memory] [--out=DIR]');
    process.exit(1);
}
const dataDir = outArg ? path.resolve(outArg.slice(6)) : path.join(__dirname, 'data');
fs.mkdirSync(path.join(dataDir, 'rooms'), { recursive: true });
fs.mkdirSync(path.join(dataDir, 'terrain'), { recursive: true });

function token() {
    if (process.env.SCREEPS_TOKEN) return process.env.SCREEPS_TOKEN.trim();
    try {
        return fs.readFileSync(path.join(os.homedir(), '.screeps_token'), 'utf8').trim();
    } catch (e) {
        throw new Error('--memory needs the auth token: set SCREEPS_TOKEN or put one in ~/.screeps_token');
    }
}

function once(url, auth) {
    return new Promise((resolve, reject) => {
        const headers = { 'User-Agent': 'myscreeps-sim' };
        if (auth) headers['X-Token'] = token();
        https.get(url, { headers }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => {
                if (res.statusCode === 429) return resolve(null);
                try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('bad response from ' + url)); }
            });
        }).on('error', reject);
    });
}

/** One request; told to slow down (429), it waits and asks again. */
async function get(url, auth) {
    for (let i = 0; i < 6; i++) {
        const res = await once(url, auth);
        if (res) return res;
        await new Promise(r => setTimeout(r, 4000));
    }
    throw new Error('too many requests: ' + url);
}

/** The whole live Memory (one read). */
async function memory() {
    const res = await get('https://screeps.com/api/user/memory?shard=' + shard, true);
    if (res.error) throw new Error(res.error);
    let data = res.data;
    if (typeof data === 'string' && data.startsWith('gz:')) data = JSON.parse(zlib.gunzipSync(Buffer.from(data.slice(3), 'base64')).toString());
    return data || {};
}

(async () => {
    const user = await get('https://screeps.com/api/user/find?username=' + encodeURIComponent(username));
    if (!user.user) throw new Error('user not found');
    const rooms = await get('https://screeps.com/api/user/rooms?id=' + user.user._id);
    const list = (rooms.shards && rooms.shards[shard]) || [];
    console.log(username + ' owns ' + list.length + ' room(s) on ' + shard + ': ' + list.join(' '));
    // The game time and the Memory first: the owned rooms follow within a tick or two.
    const time = await get('https://screeps.com/api/game/time?shard=' + shard);
    const mem = withMemory ? await memory() : null;
    const done = {};
    for (const r of list) {
        const objects = await get('https://screeps.com/api/game/room-objects?room=' + r + '&shard=' + shard);
        fs.writeFileSync(path.join(dataDir, 'rooms', r + '.json'), JSON.stringify(objects));
        const terrain = await get('https://screeps.com/api/game/room-terrain?room=' + r + '&shard=' + shard + '&encoded=1');
        fs.writeFileSync(path.join(dataDir, 'terrain', r + '.json'), JSON.stringify(terrain));
        done[r] = true;
        console.log('saved ' + r);
    }
    if (neighbours) {
        const near = {};
        for (const r of list) {
            const m = /^([WE])(\d+)([NS])(\d+)$/.exec(r);
            const x = +m[2], y = +m[4];
            for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                if (x + dx < 0 || y + dy < 0) continue;
                const n = m[1] + (x + dx) + m[3] + (y + dy);
                if (list.indexOf(n) === -1) near[n] = true;
            }
        }
        for (const r of Object.keys(near)) {
            const objects = await get('https://screeps.com/api/game/room-objects?room=' + r + '&shard=' + shard);
            if (!objects.objects) continue;
            fs.writeFileSync(path.join(dataDir, 'rooms', r + '.json'), JSON.stringify(objects));
            const terrain = await get('https://screeps.com/api/game/room-terrain?room=' + r + '&shard=' + shard + '&encoded=1');
            fs.writeFileSync(path.join(dataDir, 'terrain', r + '.json'), JSON.stringify(terrain));
            done[r] = true;
            console.log('saved neighbour ' + r);
        }
    }
    if (mem) {
        // The rooms the script works in besides its own: remotes, the rooms on the way to them, keeper mines.
        const named = {};
        const remotes = (mem.empire && mem.empire.remotes) || {};
        for (const r in remotes) {
            named[r] = true;
            if (remotes[r] && remotes[r].via) named[remotes[r].via] = true;
        }
        for (const r in ((mem.empire && mem.empire.keeperMines) || {})) named[r] = true;
        for (const r of Object.keys(named)) {
            if (done[r]) continue;
            const objects = await get('https://screeps.com/api/game/room-objects?room=' + r + '&shard=' + shard);
            if (!objects.objects) continue;
            fs.writeFileSync(path.join(dataDir, 'rooms', r + '.json'), JSON.stringify(objects));
            const terrain = await get('https://screeps.com/api/game/room-terrain?room=' + r + '&shard=' + shard + '&encoded=1');
            fs.writeFileSync(path.join(dataDir, 'terrain', r + '.json'), JSON.stringify(terrain));
            console.log('saved ' + r + ' (named in Memory)');
        }
        fs.writeFileSync(path.join(dataDir, 'memory.json'), JSON.stringify(mem));
        console.log('saved memory.json (' + JSON.stringify(mem).length + ' bytes: ' + Object.keys(mem).join(', ') + ')');
    }
    fs.writeFileSync(path.join(dataDir, 'time.json'), JSON.stringify({ time: time.time, user: user.user._id, username }));
    console.log('done; game time ' + time.time);
})().catch(e => {
    console.error(e.message || e);
    process.exit(1);
});
