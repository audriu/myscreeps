/* Print a path of the live Memory. Usage: node tools/mem.js [path] [shard] [--raw]
 * path: dotted, e.g. empire.hub or rooms.W1N1 (default: the top-level keys with their sizes)
 * --raw: one line of JSON instead of an indented one
 * The auth token is read from SCREEPS_TOKEN or ~/.screeps_token (never kept in the repository).
 * The API allows 1440 Memory reads a day: ask for the path you need, not the whole tree. */
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
const raw = process.argv.includes('--raw');
const memPath = args[0] || '';
const shard = args[1] || 'shard1';

function token() {
    if (process.env.SCREEPS_TOKEN) return process.env.SCREEPS_TOKEN.trim();
    try {
        return fs.readFileSync(path.join(os.homedir(), '.screeps_token'), 'utf8').trim();
    } catch (e) {
        console.error('no token: set SCREEPS_TOKEN or put one in ~/.screeps_token');
        process.exit(1);
    }
}

function get(url) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'myscreeps-sim', 'X-Token': token() } }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode + ': ' + d.slice(0, 200)));
                try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('bad response from ' + url)); }
            });
        }).on('error', reject);
    });
}

(async () => {
    const res = await get('https://screeps.com/api/user/memory?shard=' + shard +
        (memPath ? '&path=' + encodeURIComponent(memPath) : ''));
    if (res.error) throw new Error(res.error);
    let data = res.data;
    if (typeof data === 'string' && data.startsWith('gz:')) {
        data = JSON.parse(zlib.gunzipSync(Buffer.from(data.slice(3), 'base64')).toString());
    }
    if (data === undefined) return console.log('undefined');
    if (!memPath && data && typeof data === 'object') {
        for (const k of Object.keys(data)) console.log(k + '\t' + JSON.stringify(data[k]).length);
        return;
    }
    console.log(raw ? JSON.stringify(data) : JSON.stringify(data, null, 2));
})().catch(e => { console.error(e.message); process.exit(1); });
