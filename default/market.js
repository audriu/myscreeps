/**
 * Market (Game.market).
 *
 * Selling is automatic: base minerals and first-tier compounds the empire holds beyond a
 * kept stock (config.market.stock) go to the best buy order within reach, or into a sell
 * order of ours. Nothing is sold below a floor taken from the 14-day price history, and
 * nothing without one (Memory.empire.market.min sets a price by hand).
 *
 * Buying happens only for what the console lists, each with a price cap:
 *   Memory.empire.market.buy = { energy: { price: 12 }, XGH2O: { price: 300, stock: 20000 } }
 *
 * Credits: the balance never goes below Memory.empire.market.keep, which starts as what the
 * account held when this first ran (less config.market.seed, so the first order fees can be
 * paid). Orders the player placed by hand are never touched: the script only manages the
 * ones it created (Memory.empire.market.mine).
 *
 * A few resources are looked at per empire pass; Game.market.getAllOrders is asked by
 * resource, which is cheap.
 *
 * Growth (config.market.growth; Memory.empire.market.growth = false stops it): credits and
 * pixels are turned into GCL. The account's pixels are sold to the best bids; every room
 * below RCL8 with a storage and a terminal gets a buy order of energy at the top of the market
 * (the seller pays for the way), and its upgraders take on what arrives; the upgrade boosts
 * are bought for the lab rooms while a point of progress costs less through them than
 * through bought energy.
 */
const config = require('config');
const util = require('util');
const industry = require('industry');
const praise = require('praise');
const logistics = require('logistics');

const CFG = config.market;
const BASE = [RESOURCE_HYDROGEN, RESOURCE_OXYGEN, RESOURCE_UTRIUM, RESOURCE_LEMERGIUM, RESOURCE_KEANIUM, RESOURCE_ZYNTHIUM, RESOURCE_CATALYST];
const MIN_LOT = TERMINAL_MIN_SEND;

function mem() {
    const e = Memory.empire;
    if (!e.market || typeof e.market !== 'object') e.market = {};
    return e.market;
}

function heap() {
    return util.heap.market || (util.heap.market = { ref: {}, i: 0, notes: {} });
}

function round3(n) {
    return Math.round(n * 1000) / 1000;
}

/** Our orders on the market, the player's own among them (Game.market.orders, once a tick). */
function ours() {
    return util.cache('marketOrders', () => Game.market.orders || {});
}

/** One line per subject at most every 2000 ticks: why something is not traded. */
function note(key, msg) {
    const n = heap().notes;
    if (n[key] && Game.time - n[key] < 2000) return;
    n[key] = Game.time;
    util.log('Market: ' + msg);
}

/** Sold without being asked: a base mineral or a first-tier boost, less config.market.never. */
function sellable(r) {
    if (CFG.never.indexOf(r) >= 0) return false;
    // (What config.market.stocks names is sold above that much: power, which the hub burns slowly.)
    if (CFG.stocks && CFG.stocks[r] != null) return true;
    if (BASE.indexOf(r) >= 0) return true;
    if (r.length !== 2) return false;
    for (const part in BOOSTS) if (BOOSTS[part][r]) return true;
    return false;
}

/** How much of a resource the empire keeps: the console's word first, then the default for what is sold at all. */
function kept(r) {
    const s = mem().stock;
    if (s && s[r] != null && +s[r] >= 0) return +s[r];
    if (CFG.stocks && CFG.stocks[r] != null && CFG.never.indexOf(r) < 0) return CFG.stocks[r];
    if (r === industry.shopGood()) return 0;
    return sellable(r) ? CFG.stock : Infinity;
}

/**
 * What a resource usually trades at: the volume-weighted average of the last days of
 * Game.market.getHistory (days priced at more than three times the median are left out),
 * or null when too little changed hands to say. Kept for historyTtl ticks.
 */
function reference(r) {
    const h = heap();
    const hit = h.ref[r];
    if (hit && Game.time - hit.t < CFG.historyTtl) return hit.v;
    let v = null;
    const hist = Game.market.getHistory(r);
    if (Array.isArray(hist) && hist.length) {
        const days = hist.filter(d => d && d.volume > 0 && d.avgPrice > 0)
            .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)).slice(-CFG.historyDays);
        const prices = days.map(d => d.avgPrice).sort((a, b) => a - b);
        const median = prices.length ? prices[prices.length >> 1] : 0;
        let vol = 0;
        let sum = 0;
        for (let i = 0; i < days.length; i++) {
            if (days[i].avgPrice > median * 3) continue;
            vol += days[i].volume;
            sum += days[i].volume * days[i].avgPrice;
        }
        if (vol >= CFG.minVolume) v = { price: sum / vol, volume: vol };
    }
    h.ref[r] = { t: Game.time, v };
    return v;
}

/**
 * Share of a shipment its way between two rooms costs in energy, as the game itself counts it
 * (since 2026-12 the distance no longer wraps around the edges of the world, so a room on the
 * far side is a long way off again).
 */
function feeShare(a, b) {
    const hit = heap().fee || (heap().fee = { n: 0, at: {} });
    const key = a + '>' + b;
    if (hit.at[key] === undefined) {
        if (hit.n++ > 5000) {
            hit.at = {};
            hit.n = 0;
        }
        hit.at[key] = Game.market.calcTransactionCost(1000, a, b) / 1000;
    }
    return hit.at[key];
}

/**
 * Is a deal too far away: its way costs more than maxFee of the amount in energy, unless that
 * energy is worth less than maxFeeValue of the price (power at 2500 a unit is worth carrying
 * across the map for half a unit of energy; zynthium at 30 is not).
 */
function tooFar(share, price, energyPrice) {
    return share > CFG.maxFee && share * energyPrice > price * (CFG.maxFeeValue || 0);
}

function stockOf(st, r) {
    return ((st.storage && st.storage.store[r]) || 0) + ((st.terminal && st.terminal.store[r]) || 0);
}

/* ------------------------------------------------------------------ */
/* What is for sale, and where                                          */
/* ------------------------------------------------------------------ */

/**
 * What each room may sell: room -> { resource: units }. The empire's surplus over the kept
 * stock, taken from the rooms that hold the most (the hub last: it keeps what the labs
 * use); the perRoom largest lots of a room only, so its terminal is not filled with samples.
 * Also sets what industry.js keeps waiting in each terminal (util.heap.marketOut).
 */
function allocate(states) {
    const alloc = {};
    const m = mem();
    const totals = util.heap.stockTotals;
    // Where an order of ours stands, the room and the resource keep their turn: an order that
    // is withdrawn half sold has paid its fee for nothing.
    const held = {};
    const all = ours();
    for (const id in m.mine) {
        const o = all[id];
        if (o && o.type === ORDER_SELL) held[o.roomName + ' ' + o.resourceType] = 1;
    }
    if (m.pending) for (let i = 0; i < m.pending.length; i++) if (m.pending[i].y === ORDER_SELL) held[m.pending[i].room + ' ' + m.pending[i].r] = 1;
    if (totals && CFG.sell && m.sell !== false) {
        const hub = industry.hubName();
        for (const r in totals) {
            let left = totals[r] - kept(r);
            if (!(left >= MIN_LOT)) continue;
            const holders = [];
            for (let i = 0; i < states.length; i++) {
                const st = states[i];
                if (!st.terminal || !st.terminal.my) continue;
                const n = stockOf(st, r) - industry.nukerNeed(st, r);
                if (n >= MIN_LOT) holders.push({ name: st.name, n, held: held[st.name + ' ' + r] || 0 });
            }
            holders.sort((a, b) => b.held - a.held || (a.name === hub ? 1 : 0) - (b.name === hub ? 1 : 0) || b.n - a.n);
            for (let i = 0; i < holders.length && left >= MIN_LOT; i++) {
                const n = Math.min(holders[i].n, left);
                (alloc[holders[i].name] || (alloc[holders[i].name] = {}))[r] = n;
                left -= n;
            }
        }
    }
    const out = {};
    for (const name in alloc) {
        const lots = alloc[name];
        const top = Object.keys(lots).sort((a, b) => (held[name + ' ' + b] || 0) - (held[name + ' ' + a] || 0) || lots[b] - lots[a]).slice(0, CFG.perRoom);
        out[name] = {};
        alloc[name] = {};
        for (let i = 0; i < top.length; i++) {
            alloc[name][top[i]] = lots[top[i]];
            out[name][top[i]] = Math.min(lots[top[i]], CFG.batch * 2);
        }
    }
    util.heap.marketOut = out;
    return alloc;
}

/** The rooms that may sell a resource: [{ st, n (may sell), have (in the terminal), ready }], the most first. */
function sellers(r, alloc, byName) {
    const list = [];
    for (const name in alloc) {
        const n = alloc[name][r];
        const st = byName[name];
        if (!n || !st || !st.terminal) continue;
        const term = st.terminal;
        const have = Math.min(n, term.store[r] || 0);
        list.push({ st, n, have, ready: have >= MIN_LOT && !term.cooldown && !logistics.terminalUsed(term) });
    }
    return list.sort((a, b) => b.n - a.n);
}

/* ------------------------------------------------------------------ */
/* Our own orders                                                       */
/* ------------------------------------------------------------------ */

/**
 * The order of this kind the script created for a resource, or null. A filled one is not it:
 * the game keeps it among ours, inactive with 0 left, until it is cancelled, and in its place
 * no new order was ever made (Z bought once, 10,000, then nothing for 170,000 ticks).
 */
function ownOrder(type, r) {
    const mine = mem().mine || {};
    const all = ours();
    for (const id in mine) {
        const o = all[id];
        if (!o || o.type !== type || o.resourceType !== r) continue;
        if (o.remainingAmount > 0) return o;
        Game.market.cancelOrder(id);
        delete mine[id];
    }
    return null;
}

function pendingOrder(type, r) {
    const p = mem().pending;
    if (p) for (let i = 0; i < p.length; i++) if (p[i].y === type && p[i].r === r) return true;
    return false;
}

/** Orders created in an earlier tick show up in Game.market.orders: remember their ids; forget the ones that are gone. */
function adopt() {
    const m = mem();
    const all = ours();
    const mine = m.mine || (m.mine = {});
    for (const id in mine) if (!all[id]) delete mine[id];
    if (!m.pending || !m.pending.length) return;
    for (let i = m.pending.length - 1; i >= 0; i--) {
        const p = m.pending[i];
        let found = false;
        for (const id in all) {
            const o = all[id];
            if (mine[id] || o.type !== p.y || o.resourceType !== p.r || o.roomName !== p.room) continue;
            if (o.created != null && o.created < p.t - 1) continue;
            mine[id] = 1;
            found = true;
            break;
        }
        // Not there after two passes: it was filled at once, or never placed.
        if (found || Game.time - p.t > 40) m.pending.splice(i, 1);
    }
}

function create(type, r, price, n, roomName) {
    const res = Game.market.createOrder({ type, resourceType: r, price, totalAmount: n, roomName });
    if (res !== OK) {
        note('create:' + r, 'order for ' + r + ' in ' + roomName + ' not placed (' + res + ')');
        return false;
    }
    const m = mem();
    (m.pending || (m.pending = [])).push({ y: type, r, room: roomName, t: Game.time });
    util.log('Market: ' + (type === ORDER_SELL ? 'offering ' : 'asking for ') + n + ' ' + r + ' at ' + price + ' in ' + roomName +
        ' (fee ' + Math.ceil(price * n * MARKET_FEE) + ' Cr)');
    return true;
}

function withdraw(order, why) {
    if (Game.market.cancelOrder(order.id) !== OK) return;
    delete mem().mine[order.id];
    util.log('Market: order to ' + order.type + ' ' + order.resourceType + ' in ' + order.roomName + ' withdrawn, ' + order.remainingAmount + ' left (' + why + ')');
}

/**
 * Credits the script may spend now: the balance above the kept amount, less what its open
 * buy orders still have to pay. `buying`: less the seed as well, which stays for the fees
 * of sell orders, so that buying can never stop the selling that pays for it.
 */
function spendable(buying) {
    const m = mem();
    let n = Game.market.credits - (m.keep || 0) - (buying ? CFG.seed : 0);
    const all = ours();
    for (const id in m.mine) {
        const o = all[id];
        if (o && o.type === ORDER_BUY) n -= o.remainingAmount * o.price;
    }
    return n;
}

/* ------------------------------------------------------------------ */
/* Selling                                                              */
/* ------------------------------------------------------------------ */

function sell(r, alloc, byName) {
    const m = mem();
    const ref = reference(r);
    const min = m.min && +m.min[r] > 0 ? +m.min[r] : 0;
    if (!ref && !min) {
        note('ref:' + r, r + ' is not sold: too little of it was traded lately to know its price (Memory.empire.market.min.' + r + ' = PRICE sells it anyway)');
        return;
    }
    // The least we take for a unit, after the fee or the energy for the way.
    const floor = Math.max(min, ref ? ref.price * CFG.sellAt : 0);
    const rooms = sellers(r, alloc, byName);
    const own = ownOrder(ORDER_SELL, r);
    // With an order of ours open, a buy order is only worth taking when it pays more than that would.
    const dealFloor = own ? Math.max(floor, own.price * (1 - MARKET_FEE)) : floor;
    if (!rooms.length) {
        // Nothing of it is for sale any more (used, or the kept stock was raised): the order goes.
        if (own) withdraw(own, 'nothing to spare any more');
        return;
    }
    const all = ours();
    // 1. A buy order near enough that still pays the floor once the energy for the way is counted.
    const energy = reference(RESOURCE_ENERGY);
    if (energy && rooms.some(s => s.ready)) {
        const bids = Game.market.getAllOrders({ type: ORDER_BUY, resourceType: r });
        let best = null;
        for (let i = 0; i < bids.length; i++) {
            const o = bids[i];
            if (!o.roomName || !(o.amount >= MIN_LOT) || all[o.id] || o.price < dealFloor) continue;
            for (let j = 0; j < rooms.length; j++) {
                if (!rooms[j].ready) continue;
                const share = feeShare(rooms[j].st.name, o.roomName);
                if (tooFar(share, o.price, energy.price)) continue;
                const net = o.price - share * energy.price;
                // (Is there a chain of terminal nodes to that room: asked for a better deal only.)
                if (net >= dealFloor && (!best || net > best.net) && util.linked(rooms[j].st.name, o.roomName)) best = { o, s: rooms[j], share, net };
            }
        }
        if (best) {
            const term = best.s.st.terminal;
            let n = Math.min(best.o.amount, best.s.have, CFG.batch);
            const spare = (term.store[RESOURCE_ENERGY] || 0) - CFG.energyFloor;
            if (n * best.share > spare) n = Math.floor(spare / best.share);
            if (n >= MIN_LOT) {
                const res = Game.market.deal(best.o.id, n, best.s.st.name);
                if (res === OK) {
                    logistics.useTerminal(term);
                    util.log('Market: sold ' + n + ' ' + r + ' at ' + best.o.price + ' from ' + best.s.st.name + ' to ' + best.o.roomName +
                        ' (' + Math.ceil(n * best.share) + ' energy for the way, usual price ' + (ref ? round3(ref.price) : '?') + ')');
                    return;
                }
                note('deal:' + r, 'deal for ' + r + ' from ' + best.s.st.name + ' failed (' + res + ')');
            }
        }
    }
    // 2. A sell order of ours: the buyer pays for the way, we pay the 5% fee.
    const asks = Game.market.getAllOrders({ type: ORDER_SELL, resourceType: r });
    let low = Infinity;
    for (let i = 0; i < asks.length; i++) {
        const o = asks[i];
        if (!all[o.id] && o.amount >= CFG.bookMin && o.price < low) low = o.price;
    }
    // Just under the cheapest offer of the others; the floor has to be left after the fee.
    const usual = ref ? ref.price : min;
    const price = round3(Math.max(floor / (1 - MARKET_FEE), Math.min(low < Infinity ? low - 0.001 : usual * CFG.askAt, usual * CFG.askMax)));
    const spend = spendable();
    if (own) {
        const s = rooms.find(x => x.st.name === own.roomName);
        const can = s ? s.n : 0;
        if (can < MIN_LOT) {
            // That room has nothing left to sell (shipped away, or another room holds the surplus now).
            withdraw(own, 'nothing to spare there any more');
            return;
        }
        if (price < own.price * 0.99 || price > own.price * 1.05) {
            const cost = price > own.price ? (price - own.price) * own.remainingAmount * MARKET_FEE : 0;
            if (cost <= spend && Game.market.changeOrderPrice(own.id, price) === OK) {
                util.log('Market: ' + r + ' in ' + own.roomName + ' now offered at ' + price + ' (was ' + own.price + ')');
            }
            return;
        }
        const add = Math.min(can, CFG.orderSize) - own.remainingAmount;
        if (own.remainingAmount < CFG.batch && add >= CFG.orderMin && own.price * add * MARKET_FEE <= spend) {
            if (Game.market.extendOrder(own.id, add) === OK) util.log('Market: ' + add + ' more ' + r + ' offered in ' + own.roomName + ' at ' + own.price);
        }
        return;
    }
    if (pendingOrder(ORDER_SELL, r) || rooms[0].n < CFG.orderMin) return;
    let n = Math.min(rooms[0].n, CFG.orderSize);
    if (price * n * MARKET_FEE > spend) n = Math.floor(spend / (price * MARKET_FEE));
    if (n < CFG.orderMin) {
        note('fee', m.keep > 0
            ? 'no credits for the fee of a sell order above Memory.empire.market.keep (' + Math.floor(m.keep) + '); lower it to let ' + r + ' and the like be offered'
            : 'no credits yet for the fee of a sell order; ' + r + ' and the like wait for a buy order that pays enough');
        return;
    }
    create(ORDER_SELL, r, price, n, rooms[0].st.name);
}

/* ------------------------------------------------------------------ */
/* Buying (only what Memory.empire.market.buy lists)                    */
/* ------------------------------------------------------------------ */

/** Where a bought resource goes and how much is still wanted: { st, need } or null. */
function buyTarget(r, entry, states) {
    if (r === RESOURCE_ENERGY) {
        // The upgrade focus burns energy fastest: it gets it when there is one. Otherwise
        // the room with the least in stock. Either way only while that is less than the mark.
        const mark = +entry.stock > 0 ? +entry.stock : CFG.energyStock;
        const focus = logistics.focusName();
        let best = null;
        let bestE = Infinity;
        for (let i = 0; i < states.length; i++) {
            const st = states[i];
            if (!st.terminal || !st.terminal.my || !st.storageActive || st.terminal.store.getFreeCapacity() < CFG.energyOrder * 1.5) continue;
            if (focus && st.name !== focus) continue;
            const e = stockOf(st, RESOURCE_ENERGY);
            if (e < bestE) {
                bestE = e;
                best = st;
            }
        }
        return best && bestE < mark ? { st: best, need: mark - bestE } : null;
    }
    const hub = industry.hubState();
    const totals = util.heap.stockTotals;
    if (!hub || !hub.terminal || !totals || !(+entry.stock > 0)) return null;
    if (hub.terminal.store.getFreeCapacity() < CFG.batch * 2) return null;
    // With plenty of credits it is bought even while we hold it bound in compounds: breaking those takes lab time.
    return { st: hub, need: +entry.stock - (totals[r] || 0) - (entry.exact || spendable(true) >= GROW.rich ? 0 : industry.bound()[r] || 0) };
}

function buy(r, entry, states) {
    const m = mem();
    const max = entry && +entry.price;
    const own = ownOrder(ORDER_BUY, r);
    if (!(max > 0)) {
        if (own) withdraw(own, 'no longer on the list');
        return;
    }
    const all = ours();
    const ref = reference(r);
    // A cap far below what the thing trades at buys nothing and only holds credits back
    // (spendable counts every open bid): XGH2O was bid at 3065 while it traded at 5300 and up.
    if (ref && max < ref.price * CFG.bidFloor) {
        if (own) withdraw(own, 'our cap of ' + max + ' is far below the usual ' + ref.price);
        return;
    }
    const target = buyTarget(r, entry, states);
    const need = target ? target.need : 0;
    // What we bid: just over the best bid of the others, never over the cap.
    const bids = Game.market.getAllOrders({ type: ORDER_BUY, resourceType: r });
    // A bid far below what the thing trades at is nobody's price: on 2026-12-23 ours for GH
    // stood at 0.002, a hair over somebody's 0.001, and would never have bought any.
    const least = (ref ? ref.price : max) * CFG.bidFloor;
    let high = 0;
    for (let i = 0; i < bids.length; i++) {
        const o = bids[i];
        if (!all[o.id] && o.amount >= CFG.bookMin && o.price > high && o.price < max && o.price >= least) high = o.price;
    }
    const price = round3(Math.min(max, high > 0 ? high + 0.001 : (ref ? ref.price * CFG.bidAt : max * 0.8)));
    const lot = r === RESOURCE_ENERGY ? CFG.energyOrder : (+entry.lot > 0 ? +entry.lot : CFG.orderSize);
    if (own) {
        // Enough of it by now, or no credits left for it: the order goes.
        const owed = own.remainingAmount * own.price;
        // (An order of the mineral mix that stands has its fee paid: it goes only when there is an order's worth too much.)
        const done = entry.slack ? need < -entry.slack : need < MIN_LOT;
        if (done || Game.market.credits - (m.keep || 0) < owed * 0.5) {
            withdraw(own, done ? 'enough in stock' : 'credits below what is kept');
            return;
        }
        // An order far bigger than its lot holds back credits everything else could use
        // (spendable counts every open bid in full): it is placed again at the size of today.
        if (own.remainingAmount > lot * 1.5) {
            withdraw(own, 'more than a lot of ' + lot);
            return;
        }
        if (price < own.price * 0.99 || price > own.price * 1.01) {
            const cost = price > own.price ? (price - own.price) * own.remainingAmount * (1 + MARKET_FEE) : 0;
            if (cost <= spendable(true) && Game.market.changeOrderPrice(own.id, price) === OK) {
                util.log('Market: bid for ' + r + ' in ' + own.roomName + ' now ' + price + ' (was ' + own.price + ')');
            }
        }
        return;
    }
    if (need < MIN_LOT || pendingOrder(ORDER_BUY, r)) return;
    const spend = spendable(true) - (entry.spare ? inputReserve() : 0);
    const term = target.st.terminal;
    // 1. A sell order that costs no more than the cap and about the usual price, the way included.
    const energy = reference(RESOURCE_ENERGY);
    if (!term.cooldown && !logistics.terminalUsed(term) && (energy || r === RESOURCE_ENERGY)) {
        const asks = Game.market.getAllOrders({ type: ORDER_SELL, resourceType: r });
        const limit = ref ? Math.min(max, ref.price * CFG.takeAt) : max;
        let best = null;
        for (let i = 0; i < asks.length; i++) {
            const o = asks[i];
            if (!o.roomName || !(o.amount >= MIN_LOT) || all[o.id] || o.price > limit) continue;
            const share = feeShare(target.st.name, o.roomName);
            if (r === RESOURCE_ENERGY ? share > CFG.maxFee : tooFar(share, o.price, energy.price)) continue;
            // Bought energy pays for its own way: less of it arrives.
            const cost = r === RESOURCE_ENERGY ? o.price / (1 - share) : o.price + share * energy.price;
            if (cost <= limit && (!best || cost < best.cost) && util.linked(target.st.name, o.roomName)) best = { o, share, cost };
        }
        if (best) {
            let n = Math.min(best.o.amount, need, r === RESOURCE_ENERGY ? lot : CFG.batch, Math.floor(spend / best.o.price));
            const spare = (term.store[RESOURCE_ENERGY] || 0) - CFG.energyFloor;
            if (n * best.share > spare) n = Math.floor(spare / best.share);
            if (n >= MIN_LOT) {
                const res = Game.market.deal(best.o.id, n, target.st.name);
                if (res === OK) {
                    logistics.useTerminal(term);
                    util.log('Market: bought ' + n + ' ' + r + ' at ' + best.o.price + ' for ' + target.st.name + ' from ' + best.o.roomName +
                        ' (' + Math.ceil(n * best.share) + ' energy for the way)');
                    return;
                }
                note('deal:' + r, 'deal for ' + r + ' into ' + target.st.name + ' failed (' + res + ')');
            }
        }
    }
    // 2. A buy order of ours: the seller pays for the way.
    let n = Math.min(need, lot);
    // (Less than an order's worth still to buy: it waits until more is used up.)
    const least1 = entry.min || CFG.orderMin;
    if (n < least1) return;
    const each = price * (1 + MARKET_FEE);
    if (n * each > spend) n = Math.floor(spend / each);
    if (n < least1) {
        note('credits:' + r, r + ' is not bought: ' + Math.floor(Math.max(0, spend)) + ' Cr to spend above Memory.empire.market.keep (' + Math.floor(m.keep || 0) +
            ') and the ' + CFG.seed + ' held back for order fees');
        return 'poor';
    }
    create(ORDER_BUY, r, price, n, target.st.name);
}

/* ------------------------------------------------------------------ */
/* Bookkeeping                                                          */
/* ------------------------------------------------------------------ */

/** Trades since the last look (Game.market transactions that carry an order): totals in Memory, fills of our orders in the log. */
function account() {
    const m = mem();
    const last = m.tx || 0;
    let top = last;
    const fills = {};
    const read = (list, sold) => {
        if (!Array.isArray(list)) return;
        for (let i = 0; i < list.length; i++) {
            const t = list[i];
            if (!t || !t.order || !(t.time > last)) continue;
            if (t.time > top) top = t.time;
            const value = t.amount * t.order.price;
            const book = sold ? (m.sold || (m.sold = {})) : (m.bought || (m.bought = {}));
            book[t.resourceType] = (book[t.resourceType] || 0) + t.amount;
            // Bought energy is upgraded away: the room's upgraders take it on (logistics.inflowWork)
            // and its haulers carry it out of the terminal.
            if (!sold && t.resourceType === RESOURCE_ENERGY && t.to) logistics.noteReceived(t.to, t.amount);
            if (sold) m.earned = Math.round(((m.earned || 0) + value) * 1000) / 1000;
            else m.spent = Math.round(((m.spent || 0) + value) * 1000) / 1000;
            // Somebody took an order of ours (our own deals are logged when they are made).
            if (t.order.type === (sold ? ORDER_SELL : ORDER_BUY)) {
                const key = (sold ? 'sold ' : 'bought ') + t.resourceType + ' at ' + t.order.price + ' in ' + (sold ? t.from : t.to);
                fills[key] = (fills[key] || 0) + t.amount;
            }
        }
    };
    read(Game.market.outgoingTransactions, true);
    read(Game.market.incomingTransactions, false);
    m.tx = top;
    const lines = [];
    for (const key in fills) lines.push(fills[key] + ' ' + key.slice(key.indexOf(' ') + 1) + (key[0] === 's' ? ' sold' : ' bought'));
    if (lines.length) util.log('Market: orders filled: ' + lines.join(', ') + '; ' + Math.floor(Game.market.credits) + ' Cr');
}

/**
 * Base minerals worth mining for sale: they trade at mineAt times the price of energy or
 * more. industry.wantsMineral then mines them up to mineAhead beyond the kept stock.
 */
function mining(selling) {
    const pays = {};
    const energy = selling ? reference(RESOURCE_ENERGY) : null;
    if (energy) {
        for (let i = 0; i < BASE.length; i++) {
            const r = BASE[i];
            const k = kept(r);
            const ref = k < Infinity ? reference(r) : null;
            if (ref && ref.price >= CFG.mineAt * energy.price) pays[r] = k + CFG.mineAhead;
        }
    }
    util.heap.marketPays = pays;
}

/* ------------------------------------------------------------------ */
/* Growth: credits and pixels into GCL                                  */
/* ------------------------------------------------------------------ */

const GROW = CFG.growth || {};
const UPGRADE_BOOSTS = Object.keys(BOOSTS[WORK]).filter(r => BOOSTS[WORK][r].upgradeController);

function growing(part) {
    return !!(GROW.enabled && mem().growth !== false && GROW[part]);
}

function pixelsHeld() {
    return (Game.resources && Game.resources[PIXEL]) || 0;
}

/**
 * The account's pixels go to the best bids, never below pixelAt of their usual price (nor
 * pixelMin, nor Memory.empire.market.min.pixel). Pixels are bound to the account: a deal
 * needs no terminal and no energy. Memory.empire.market.keepPixels keeps some back.
 */
function sellPixels() {
    const m = mem();
    const keep = m.keepPixels != null && +m.keepPixels >= 0 ? +m.keepPixels : (GROW.pixelKeep || 0);
    let left = pixelsHeld() - keep;
    if (left < 1) return;
    const ref = reference(PIXEL);
    const floor = Math.max(GROW.pixelMin || 0, m.min && +m.min[PIXEL] > 0 ? +m.min[PIXEL] : 0, ref ? ref.price * GROW.pixelAt : 0);
    const all = ours();
    const bids = Game.market.getAllOrders({ type: ORDER_BUY, resourceType: PIXEL })
        .filter(o => !all[o.id] && o.amount >= 1 && o.price >= floor)
        .sort((a, b) => b.price - a.price);
    if (!bids.length) {
        note('pixels', left + ' pixels wait: no bid of ' + Math.round(floor) + ' Cr or more');
        return;
    }
    let sold = 0;
    let worth = 0;
    for (let i = 0; i < bids.length && i < GROW.pixelDeals && left >= 1; i++) {
        const n = Math.min(bids[i].amount, left);
        const res = Game.market.deal(bids[i].id, n);
        if (res !== OK) {
            note('pixelDeal', 'pixel deal failed (' + res + ')');
            continue;
        }
        left -= n;
        sold += n;
        worth += n * bids[i].price;
    }
    if (sold) {
        util.log('Market: sold ' + sold + ' pixels for ' + Math.round(worth) + ' Cr (' + Math.round(worth / sold) + ' each, usual ' +
            (ref ? Math.round(ref.price) : '?') + '); ' + left + ' left');
    }
}

/**
 * Rooms that burn bought energy: below RCL8 (a controller at 8 takes 15 a tick), a storage
 * and a terminal of their own, not starting out. name -> { st, want }: what it may still be
 * sent, up to energyTo in storage and terminal and while its terminal keeps 20k free.
 */
function energyTakers(states) {
    const out = {};
    for (let i = 0; i < states.length; i++) {
        const st = states[i];
        const cycling = praise.wantsEnergy(st);
        if ((st.rcl >= 8 && !cycling) || !st.terminal || !st.terminal.my || !st.storageActive || st.bootstrap) continue;
        const free = st.terminal.store.getFreeCapacity() - 20000;
        out[st.name] = { st, free, want: Math.min((cycling ? config.praise.fillTo : GROW.energyTo) - stockOf(st, RESOURCE_ENERGY), free) };
    }
    return out;
}

const MADE_OF = {};
for (const a in REACTIONS) for (const b in REACTIONS[a]) MADE_OF[REACTIONS[a][b]] = [a, b];

/** Base minerals in a unit of a compound: { Z: 1, H: 2, ... }. */
function partsOf(r, out, n) {
    out = out || {};
    const rc = MADE_OF[r];
    if (!rc) out[r] = (out[r] || 0) + (n || 1);
    else {
        partsOf(rc[0], out, n);
        partsOf(rc[1], out, n);
    }
    return out;
}

/** How deep the minerals are to be stocked, in ticks of mix.rate: with many credits deeper. */
function mixDepth() {
    return mixRich() ? GROW.mix.rich : GROW.mix.ticks;
}

/**
 * Plenty of credits? With growth.steady the credits held are counted, open bids included, and the answer changes late:
 * counted without the bids an order took away its own reason, was withdrawn 20 ticks later as `enough in stock` and placed
 * again, its fee gone each time (1,100 orders in 76,000 ticks of ten colonies, most of 164M credits of fees).
 */
function mixRich() {
    if (!GROW.steady) return spendable(true) >= GROW.rich;
    const h = util.heap;
    h.mixRich = Game.market.credits - (mem().keep || 0) >= GROW.rich * (h.mixRich ? 0.4 : 1.2);
    return h.mixRich;
}

/**
 * How many ticks the empire's raw minerals last at mix.rate of the boost a tick, the shortest first (with few
 * credits half of what is bound in compounds the labs can break counts too): [{ r, use, ticks }]. What is
 * half made does not count: some 20 rooms have to have their share of each mineral, or their labs stand still.
 */
function mixList(buys) {
    const M = GROW.mix;
    if (!M || !MADE_OF[M.goal]) return [];
    const use = partsOf(M.goal);
    const totals = util.heap.stockTotals || {};
    const bound = mixRich() ? {} : industry.bound();
    const list = [];
    for (const r in use) {
        if (buys[r]) list.push({ r, use: use[r], ticks: ((totals[r] || 0) + M.bound * (bound[r] || 0)) / (use[r] * M.rate) });
    }
    return list.sort((a, b) => a.ticks - b.ticks);
}

/** Buys those minerals: the one that runs out first gets the credits, and while they do not reach for it nothing else takes them. */
function buyMix(list, buys, states) {
    const M = GROW.mix;
    const totals = util.heap.stockTotals || {};
    const depth = mixDepth();
    for (let i = 0; i < list.length; i++) {
        const q = list[i];
        const lack0 = Math.ceil((depth - q.ticks) * q.use * M.rate);
        const lack = GROW.steady ? lack0 : Math.max(0, lack0);
        const entry = Object.assign({}, buys[q.r], { stock: (totals[q.r] || 0) + lack, exact: true, min: M.lot, slack: GROW.steady ? CFG.orderSize : 0 });
        if (buy(q.r, entry, states) === 'poor') break;
    }
}

/**
 * Credits the minerals will still take until they are stocked as deep as mixDepth says, at the usual price and with
 * the fee; what our open bids for them hold is left out (spendable has taken it off already).
 */
function mixReserve(list, buys) {
    const depth = mixDepth();
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        const q = list[i];
        const ref = reference(q.r);
        const own = ownOrder(ORDER_BUY, q.r);
        const lack = (depth - q.ticks) * q.use * GROW.mix.rate - (own ? own.remainingAmount : 0);
        if (ref && lack > 0) n += lack * Math.min(+buys[q.r].price || ref.price, ref.price) * (1 + MARKET_FEE);
    }
    return n;
}

/**
 * Credits free for whatever comes before energy: our open energy bids count as free, since they go when something
 * better needs the credits. Counted as gone (until 2027-01-01) 19M Cr of energy bids made an account of 27M Cr look
 * broke, and it sold energy at 160 to a room 15 rooms off while it bought energy at 173.
 */
function beforeEnergy() {
    const m = mem();
    const all = ours();
    let n = spendable(true);
    for (const id in m.mine) {
        const o = all[id];
        if (o && o.type === ORDER_BUY && o.resourceType === RESOURCE_ENERGY) n += o.remainingAmount * o.price;
    }
    return n;
}

/**
 * A unit of energy in a controller is one point and a bit; the credits it sells for buy minerals for a boost
 * that is worth several. So while the credits are gone and a mineral on the shopping list is short, energy
 * is sold to the best bid, from the terminals that hold the most of it.
 */
/** Whether energy is worth more on the market than in a controller: minerals run short and the credits do not reach for them. */
function sellFirst(list) {
    const S = GROW.sellEnergy;
    const on = !!(S && list.length && beforeEnergy() < S.below && list[0].ticks <= GROW.mix.ticks * S.short);
    util.heap.sellFirst = on ? Game.time + 60 : 0;
    return on;
}

function sellEnergy(states, S) {
    S = S || GROW.sellEnergy;
    const ref = reference(RESOURCE_ENERGY);
    if (!ref) return false;
    const from = states.filter(st => st.terminal && st.terminal.my && !st.danger && !st.terminal.cooldown && !logistics.terminalUsed(st.terminal) &&
        (st.terminal.store[RESOURCE_ENERGY] || 0) >= S.floor + 2000 && stockOf(st, RESOURCE_ENERGY) >= S.keep)
        .sort((a, b) => stockOf(b, RESOURCE_ENERGY) - stockOf(a, RESOURCE_ENERGY)).slice(0, 6);
    if (!from.length) return false;
    const all = ours();
    const bids = Game.market.getAllOrders({ type: ORDER_BUY, resourceType: RESOURCE_ENERGY });
    let best = null;
    for (let i = 0; i < bids.length; i++) {
        const o = bids[i];
        if (!o.roomName || !(o.amount >= 1000) || all[o.id] || o.price < ref.price * S.at) continue;
        for (let j = 0; j < from.length; j++) {
            const net = o.price * (1 - feeShare(from[j].name, o.roomName) / (1 + feeShare(from[j].name, o.roomName)));
            if (net < ref.price * S.at || (best && net <= best.net) || !util.linked(from[j].name, o.roomName)) continue;
            best = { o, st: from[j], net };
        }
    }
    if (!best) return false;
    const share = feeShare(best.st.name, best.o.roomName);
    const n = Math.floor(Math.min(best.o.amount, S.lot, ((best.st.terminal.store[RESOURCE_ENERGY] || 0) - S.floor) / (1 + share)));
    if (n < 1000 || Game.market.deal(best.o.id, n, best.st.name) !== OK) return false;
    logistics.useTerminal(best.st.terminal);
    util.log('Market: sold ' + n + ' energy at ' + best.o.price + ' from ' + best.st.name + ' to ' + best.o.roomName + ' for minerals (' + Math.floor(Game.market.credits) + ' Cr)');
    return true;
}

/**
 * One buy order of energy per taker, a cent above the best bid of the others (never above
 * energyMax of the usual price): the seller pays for the way. Outbid: raised; well above
 * the others: lowered. A room under attack gets no new order; one at RCL8, without its
 * terminal or with a full terminal has its order withdrawn. The neediest rooms first.
 */
/**
 * Whether energy is bought now. With growth.energyAbove only with credits to spare: from `on` of them free (what
 * energy orders of ours hold counts as free, what the minerals of growth.mix will still take does not) until fewer
 * than `off` are.
 */
function buysEnergy(reserve) {
    if (!growing('energy')) return false;
    const A = GROW.energyAbove;
    if (!A) return true;
    const m = mem();
    const n = beforeEnergy() - reserve;
    if (n >= A.on) m.energyOn = true;
    else if (n < A.off) m.energyOn = false;
    return !!m.energyOn;
}

function growEnergy(states, reserve) {
    const m = mem();
    const ref = reference(RESOURCE_ENERGY);
    if (!ref) {
        note('growEnergy', 'energy is not bought: too little of it was traded lately to know its price');
        return;
    }
    const all = ours();
    const mine = m.mine || (m.mine = {});
    const byRoom = {};
    for (const id in mine) {
        const o = all[id];
        if (!o || o.type !== ORDER_BUY || o.resourceType !== RESOURCE_ENERGY) continue;
        if (!(o.remainingAmount > 0) || byRoom[o.roomName]) {
            Game.market.cancelOrder(id);
            delete mine[id];
            continue;
        }
        byRoom[o.roomName] = o;
    }
    const bids = Game.market.getAllOrders({ type: ORDER_BUY, resourceType: RESOURCE_ENERGY });
    let high = 0;
    for (let i = 0; i < bids.length; i++) {
        const o = bids[i];
        if (!all[o.id] && o.amount >= CFG.bookMin && o.price > high) high = o.price;
    }
    const cap = ref.price * GROW.energyMax;
    const price = round3(Math.min(cap, high > 0 ? high + 0.01 : ref.price));
    const takers = energyTakers(states);
    let acts = 0;
    for (const name in byRoom) {
        const o = byRoom[name];
        const t = takers[name];
        if (!t || t.free < 0) {
            withdraw(o, !t ? 'the room takes no bought energy' : 'its terminal is full');
            continue;
        }
        if (acts >= GROW.perPass) continue;
        if ((o.price < high && o.price < price) || o.price > price * 1.02) {
            const cost = price > o.price ? (price - o.price) * o.remainingAmount * MARKET_FEE : 0;
            if (cost <= spendable(true) && Game.market.changeOrderPrice(o.id, price) === OK) acts++;
        }
    }
    // (What the ghodium inputs may still cost stays free: they make more of a credit than energy does.)
    let spend = spendable(true) - inputReserve() - (GROW.energyAbove ? GROW.energyAbove.off + reserve : 0);
    const list = Object.keys(takers).map(k => takers[k])
        .filter(t => !byRoom[t.st.name] && !pendingOrderIn(ORDER_BUY, RESOURCE_ENERGY, t.st.name) && !t.st.danger && t.want >= CFG.orderMin)
        .sort((a, b) => stockOf(a.st, RESOURCE_ENERGY) - stockOf(b.st, RESOURCE_ENERGY));
    for (let i = 0; i < list.length && acts < GROW.perPass; i++) {
        let n = Math.min(GROW.energyLot, list[i].want);
        const each = price * (1 + MARKET_FEE);
        if (n * each > spend) n = Math.floor(spend / each);
        if (n < CFG.orderMin) {
            note('growCredits', 'no credits left for more energy (' + Math.floor(Math.max(0, spend)) + ' Cr free of open orders)');
            break;
        }
        if (create(ORDER_BUY, RESOURCE_ENERGY, price, n, list[i].st.name)) {
            spend -= n * each;
            acts++;
        }
    }
    if (Game.time % 1000 < 20) {
        let open = 0;
        let owed = 0;
        for (const name in byRoom) {
            open += byRoom[name].remainingAmount;
            owed += byRoom[name].remainingAmount * byRoom[name].price;
        }
        util.log('Growth: ' + Object.keys(byRoom).length + ' energy orders at ' + price + ' (best other bid ' + high + ', usual ' + round3(ref.price) +
            ', cap ' + round3(cap) + '), ' + open + ' energy still to come for ' + Math.round(owed) + ' Cr; ' + Math.floor(Game.market.credits) + ' Cr' +
            (pixelsHeld() ? ', ' + pixelsHeld() + ' pixels' : ''));
    }
}

function pendingOrderIn(type, r, room) {
    const p = mem().pending;
    if (p) for (let i = 0; i < p.length; i++) if (p[i].y === type && p[i].r === r && p[i].room === room) return true;
    return false;
}

/** The base minerals the labs make the upgrade boost from (growth.list), each at listAt times its usual price at most; none whose price is not known. */
function listed() {
    const out = {};
    if (!GROW.list || !growing('minerals')) return out;
    for (const r in GROW.list) {
        const ref = reference(r);
        if (ref) out[r] = { price: round3(ref.price * GROW.listAt), stock: GROW.list[r] };
    }
    return out;
}

/**
 * What is bought: Memory.empire.market.buy, less energy while growth buys it room by room,
 * and with each upgrade boost added while growth buys those: at most the price at which the
 * points it adds cost what they would in bought energy. A WORK part boosted with LAB_BOOST_MINERAL
 * of it upgrades boostUse of its CREEP_LIFE_TIME ticks, each with `upgradeController - 1` more.
 */
function buyList() {
    const m = mem();
    const out = Object.assign(listed(), m.buy && typeof m.buy === 'object' ? m.buy : {});
    if (growing('energy')) delete out[RESOURCE_ENERGY];
    const worth = growing('boosts') ? boostWorth() : null;
    if (!worth) return out;
    // What the boosts are made of comes first: a point of it costs a half to a quarter of a
    // point bought as a finished boost. The boosts leave it its credits (`spare`).
    const more = inputs();
    for (const r in more) if (!out[r]) out[r] = more[r];
    for (let i = 0; i < UPGRADE_BOOSTS.length; i++) {
        const r = UPGRADE_BOOSTS[i];
        if (out[r] || r === industry.shopGood()) continue;
        out[r] = { price: round3(worth(r)), stock: GROW.boostStock, lot: GROW.boostLot, spare: true };
    }
    return out;
}

/** What a unit of an upgrade boost is worth: the energy its extra points would cost on the market (null without a price for energy). */
function boostWorth() {
    const energy = reference(RESOURCE_ENERGY);
    if (!energy) return null;
    const point = energy.price * (1 + MARKET_FEE);
    return r => point * CREEP_LIFE_TIME * GROW.boostUse * (BOOSTS[WORK][r].upgradeController - 1) / LAB_BOOST_MINERAL;
}

// What a GH2O takes: two H and an O besides its ghodium, which is Z, K, U and L (one of each).
const PER_BOOST = { H: 2, O: 1, Z: 1, K: 1, U: 1, L: 1 };

/**
 * What the labs' upgrade boosts are made of, bought for the hub: { resource: { price, stock,
 * lot, usual } }.
 * - ZK and UL (inputList), which make ghodium: they trade at a fraction of what that ghodium
 *   is worth as the weakest upgrade boost (780 against 2000 Cr on 2026-12-23, energy at 108),
 *   and our own Z, K, U and L last days at what the labs can turn over. Bought while the pair
 *   costs no more than inputAt of that worth, each up to inputMax of its usual price.
 * - H and O (chain), of which every GH2O takes two and one: while the empire holds less than
 *   a stock of them that leaves the hub something to pass on, and while the two H and the O
 *   cost no more than chainAt of what the GH2O is worth (780 + 209 against 3175 on
 *   2026-12-23, when every H room of ours was mined out and most lab rooms held none).
 */
function inputs() {
    const out = {};
    const worth = growing('inputs') && growing('boosts') ? boostWorth() : null;
    if (!worth) return out;
    const tiers = UPGRADE_BOOSTS.slice().sort((a, b) => BOOSTS[WORK][a].upgradeController - BOOSTS[WORK][b].upgradeController);
    // (Lab rooms that make the boost from base minerals each need those, not ZK and UL.)
    const net = !!(config.industry.net && config.industry.net.enabled && config.industry.net.chain);
    const list = net ? [] : GROW.inputList || [];
    const refs = list.map(r => reference(r));
    if (list.length && refs.every(x => x)) {
        const sum = refs.reduce((n, x) => n + x.price, 0);
        const cap = worth(tiers[0]) * GROW.inputAt;
        const scale = Math.min(GROW.inputMax, cap / sum);
        for (let i = 0; i < list.length && sum <= cap; i++) {
            out[list[i]] = { price: round3(refs[i].price * scale), stock: GROW.inputStock, lot: GROW.inputLot, usual: refs[i].price };
        }
    }
    const chain = (net ? GROW.netChain : GROW.chain) || {};
    const also = Object.keys(chain).filter(r => PER_BOOST[r] && chain[r] > 0);
    const prices = also.map(r => reference(r));
    if (tiers[1] && also.length && prices.every(x => x)) {
        const all = also.reduce((n, r, i) => n + PER_BOOST[r] * prices[i].price, 0);
        if (all <= worth(tiers[1]) * (net ? GROW.netChainAt : GROW.chainAt)) {
            for (let i = 0; i < also.length; i++) {
                out[also[i]] = { price: round3(prices[i].price * GROW.inputMax), stock: chain[also[i]], lot: net ? GROW.netLot : GROW.inputLot, usual: prices[i].price };
            }
        }
    }
    return out;
}

/** Credits those inputs may still take (what the empire lacks of each, at its usual price): growEnergy leaves them. */
function inputReserve() {
    const totals = util.heap.stockTotals || {};
    const list = inputs();
    let n = 0;
    for (const r in list) n += Math.max(0, list[r].stock - (totals[r] || 0)) * list[r].usual * (1 + MARKET_FEE);
    return n;
}

/* ------------------------------------------------------------------ */
/* Empire pass                                                          */
/* ------------------------------------------------------------------ */

function run(states) {
    util.heap.marketOut = {};
    util.heap.marketPays = {};
    if (!CFG.enabled || !Game.market || typeof Game.market.getAllOrders !== 'function' || !Memory.empire) return;
    const m = mem();
    if (m.off) return;
    if (m.keep == null || !(+m.keep >= 0)) {
        m.keep = CFG.keepAll ? Math.max(0, Math.floor(Game.market.credits - CFG.seed)) : 0;
        m.tx = Game.time - 1;
        util.log('Market: trading starts; credits kept untouched: ' + m.keep + ' (Memory.empire.market.keep)');
    }
    if (m.tx == null) m.tx = Game.time - 1;
    adopt();
    account();
    const alloc = allocate(states);
    const selling = CFG.sell && m.sell !== false;
    mining(selling);
    const byName = {};
    for (let i = 0; i < states.length; i++) byName[states[i].name] = states[i];
    if (growing('pixels')) sellPixels();
    const mix = GROW.mix && (GROW.energyAbove || !growing('energy')) ? mixList(buyList()) : [];
    const reserve = mix.length ? mixReserve(mix, buyList()) : 0;
    const buying = buysEnergy(reserve);
    if (buying) growEnergy(states, reserve);
    else if (growing('energy')) {
        // (All of them at once: the work list below comes to one in a few hundred ticks, and each costs millions.)
        const open = ours();
        for (const id in m.mine) {
            const o = open[id];
            if (o && o.type === ORDER_BUY && o.resourceType === RESOURCE_ENERGY) withdraw(o, 'the credits are for the minerals first');
        }
    }
    if (mix.length) {
        // (Several deals a pass: one of 5,000 in 20 ticks is the pace of a single room.)
        if (sellFirst(mix)) for (let k = 0; k < GROW.sellEnergy.deals; k++) if (!sellEnergy(states)) break;
        buyMix(mix, buyList(), states);
    }
    const colony = require('colony');
    const out = states.filter(colony.exporting);
    if (out.length) for (let k = 0; k < config.colony.sell.deals; k++) if (!sellEnergy(out, config.colony.sell)) break;
    if (colony.sells()) for (let k = 0; k < config.colony.sell.deals; k++) if (!sellEnergy(states, config.colony.sell)) break;
    // The work list: everything that is for sale somewhere, then what is to be bought.
    const jobs = [];
    const seen = {};
    for (const name in alloc) {
        for (const r in alloc[name]) {
            if (seen[r]) continue;
            seen[r] = true;
            jobs.push({ r, sell: true });
        }
    }
    // Orders of ours for something that is no longer for sale are looked at too (and withdrawn).
    const all = ours();
    for (const id in m.mine) {
        const o = all[id];
        if (o && o.type === ORDER_SELL && !seen[o.resourceType]) {
            seen[o.resourceType] = true;
            jobs.push({ r: o.resourceType, sell: true });
        }
    }
    const buys = buyList();
    for (const r in buys) if (!mix.some(q => q.r === r)) jobs.push({ r, sell: false });
    // (Energy orders of growth are its own: growEnergy looks after them.)
    const growthEnergy = buying;
    for (const id in m.mine) {
        const o = all[id];
        if (o && o.type === ORDER_BUY && !buys[o.resourceType] && !(growthEnergy && o.resourceType === RESOURCE_ENERGY) && !mix.some(q => q.r === o.resourceType) &&
            !jobs.some(j => !j.sell && j.r === o.resourceType)) jobs.push({ r: o.resourceType, sell: false });
    }
    if (!jobs.length) return;
    jobs.sort((a, b) => (a.sell === b.sell ? (a.r < b.r ? -1 : a.r > b.r ? 1 : 0) : a.sell ? -1 : 1));
    const h = heap();
    for (let k = 0; k < CFG.perPass && k < jobs.length; k++) {
        const job = jobs[h.i++ % jobs.length];
        if (job.sell) sell(job.r, alloc, byName);
        else buy(job.r, buys[job.r], states);
    }
}

/** For the console summary: the credit balance once the script trades. */
function status() {
    const m = Memory.empire && Memory.empire.market;
    if (!m || m.keep == null || !Game.market) return '';
    const c = Game.market.credits;
    const px = pixelsHeld();
    return ' credits=' + (c >= 1e6 ? (c / 1e6).toFixed(2) + 'M' : c >= 1e4 ? Math.round(c / 1000) + 'k' : Math.floor(c)) + (px ? ' pixels=' + px : '');
}

module.exports = { run, status, sellable, kept, reference };
