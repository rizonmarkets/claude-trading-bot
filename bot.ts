// A small market-taking bot for Rizon (https://rizon.markets/?ref=gh-claude-trading-bot), live, in real USDC. It watches
// who is pushing Binance's Bitcoin perpetual, the price Rizon settles Bitcoin on, and when buyers (or sellers) push
// unusually hard, it takes up (or down) on Rizon's 15-second book. You pay your size; if the price ends past the
// strike, you get 2× back; if not, nothing. No fees. $1 a trade to start.
//   bun bot.ts    checks your account, has your wallet sign for the bot's trading key (once a week), then trades
//   Ctrl-C        stops: cancels any order of its own still in the book, and prints the totals
import { API, KEY, WS, call, cancel, connect, quit, readySession, registerSession, sessionLeft, take } from './rizon.ts';

// ---- the settings worth changing first (or set them in .env) -------------------------------------------------------
const MARKET = process.env.MARKET ?? 'BTC-15s'; // BTC-15s, BTC-1m or BTC-5m (any live market works: GOLD-1m, TSLA-5m...)
const SIZE = Number(process.env.SIZE ?? 1); // dollars a trade: $1 is the smallest
const THRESHOLD = Number(process.env.THRESHOLD ?? 3); // how lopsided the flow must be to trade, in multiples of its usual size
const WINDOW_MS = Number(process.env.WINDOW_MS ?? 5_000); // the flow is summed over this long
const MAX_LOSS = Number(process.env.MAX_LOSS ?? 10); // dollars: the session stops once it has lost this much

const TICK_MS = 250; // the signal is worked out 4 times a second
const USUAL_MS = 5 * 60_000; // what's usual: the last 5 minutes
const WARMUP_MS = 60_000; // no trades until it has a minute of flow
const STALE_MS = 3_000; // a feed silent this long pauses trading
const TRADES_PER_MINUTE = 30; // Rizon's limit on live
const BAND_SIGMAS = 3; // live takes strikes within 3 sigma of the price
const ORDER_PREFIX = 'ctb-'; // the clientId of every order this bot sends, so it knows its own

interface Market { id: string; underlying: string; strikeStep: number; sigma: number; status: string }
interface Position { id: string; side: 'up' | 'down'; strike: number; size: number; spot: number; expiresAt: number; settlePrice: number | null; result: 'win' | 'loss' | 'push' | null; pnl: number | null }
interface Order { id: string; clientId: string | null; status: string }

const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
const money = (x: number) => `${x < 0 ? '-' : '+'}$${Math.abs(x).toFixed(2)}`;

// ---- the market ----------------------------------------------------------------------------------------------------
let market!: Market;
async function loadMarket(): Promise<Market | undefined> {
  const r = await call<{ markets: Market[] }>('GET', `${API}/markets`);
  const m = r.body.markets?.find((x) => x.id.toLowerCase() === MARKET.toLowerCase());
  if (m) market = m; // its sigma moves with the market: read again every 30 s
  return m;
}
await connect(SIZE);
if (!(await loadMarket())) quit(`${MARKET} isn't a live market. See them at ${API}/markets`);
await readySession();
// Binance's perpetual it settles on: BTCUSDT for BTC-USD, XAUUSDT for gold (XAU-USD), TSLAUSDT for Tesla...
const SYMBOL = market.underlying.replace('-USD', 'USDT').toLowerCase();

// ---- the signal: order-flow imbalance (Cont, Kukanov & Stoikov, 2014) ----------------------------------------------
// Rizon settles Bitcoin on the midpoint of Binance's BTCUSDT perpetual, so the bot watches who is pushing that book.
// Every message from Binance adds to the flow, in BTC:
//   a trade:              + its size if the buyer took the ask, − if the seller hit the bid (aggTrade)
//   the top of the book:  + size joining the best bid or leaving the best ask, − the reverse (bookTicker)
// A trade also takes size off the top of the book, so it counts in both: it's the firmer sign.
// z is the flow over the last WINDOW_MS divided by its usual size (its root mean square over the last 5 minutes), so a
// busy market needs more flow than a quiet one. z ≥ THRESHOLD: buyers are pushing, so buy up. z ≤ −THRESHOLD: sell
// down. Then it waits WINDOW_MS, so one push makes one trade.
// Rizon holds each taker order 500 ms before it trades, and the contract settles 15 s after the fill: the push has to
// last. Whether it does is the first thing to measure.
let flow = 0; // since the last tick
const recent: number[] = []; // each tick's flow, over the last WINDOW_MS
const history: number[] = []; // the windowed flow at each tick, over the last USUAL_MS
let z = 0;
let top: { b: number; B: number; a: number; A: number } | null = null;
let topAt = 0;

function onTrade(t: { q: string; m: boolean }): void {
  flow += t.m ? -Number(t.q) : Number(t.q); // m: the buyer was the maker, so the seller took
}

function onTop(d: { b: string; B: string; a: string; A: string }): void {
  const cur = { b: +d.b, B: +d.B, a: +d.a, A: +d.A };
  if (top && Date.now() - topAt < STALE_MS) {
    // (across a gap in the feed, the change isn't flow)
    if (cur.b >= top.b) flow += cur.B; // the bid held or stepped up: what's on it is buying...
    if (cur.b <= top.b) flow -= top.B; // ...net of what was there before
    if (cur.a <= top.a) flow -= cur.A; // the ask held or stepped down: what's on it is selling...
    if (cur.a >= top.a) flow += top.A; // ...net of what was there before
  }
  top = cur;
  topAt = Date.now();
}

function tick(): void {
  recent.push(flow);
  flow = 0;
  if (recent.length > WINDOW_MS / TICK_MS) recent.shift();
  const windowed = recent.reduce((s, x) => s + x, 0);
  history.push(windowed);
  if (history.length > USUAL_MS / TICK_MS) history.shift();
  const usual = Math.sqrt(history.reduce((s, x) => s + x * x, 0) / history.length);
  z = usual > 0 ? windowed / usual : 0;
  const why = pausedBecause();
  if (why !== paused) log(why ? `paused: ${why}` : 'trading');
  paused = why;
  if (!why && Math.abs(z) >= THRESHOLD) void trade(z > 0 ? 'up' : 'down');
}

// ---- trading -------------------------------------------------------------------------------------------------------
let spot: number | null = null; // Rizon's price
let rizonLive = false;
let book: { bids: { strike: number }[]; asks: { strike: number }[] } = { bids: [], asks: [] };
let paused: string | null = null;
let renewing = false;
let busy = false; // an order on its way
let lastTrade = 0;
let waitUntil = 0;
const sent: number[] = []; // when each order went out, over the last minute

function pausedBecause(): string | null {
  const now = Date.now();
  if (history.length * TICK_MS < WARMUP_MS) return 'measuring the usual flow (a minute)';
  if (now - binanceTop.at > STALE_MS || now - binanceTrades.at > STALE_MS) return "Binance's feed is stale";
  if (!rizonLive || now - rizon.at > STALE_MS) return "Rizon's price is stale";
  if (market.status !== 'open') return `${market.id} is ${market.status}`;
  if (renewing || sessionLeft() < 600) {
    void renew();
    return 'waiting for your wallet to sign a new session key';
  }
  if (pnl - openSize() - SIZE < -MAX_LOSS) return `another trade could take the session past -$${MAX_LOSS}: waiting for open positions`;
  return null;
}

async function trade(side: 'up' | 'down'): Promise<void> {
  const now = Date.now();
  while (sent.length && now - sent[0] > 60_000) sent.shift();
  if (busy || stopping || now - lastTrade < WINDOW_MS || now < waitUntil || sent.length >= TRADES_PER_MINUTE) return;
  // the touch (the best ask to buy up, the best bid to sell down), and one strike past it: the furthest it will take
  const touch = side === 'up' ? book.asks[0]?.strike : book.bids[0]?.strike;
  if (touch === undefined || spot === null) return;
  const step = market.strikeStep;
  const strike = Math.round((side === 'up' ? touch + step : touch - step) * 100) / 100;
  if (Math.abs(strike - spot) > Math.max(BAND_SIGMAS * market.sigma, 10 * step)) return; // too far from the price
  busy = true;
  lastTrade = now;
  sent.push(now);
  log(`z ${z.toFixed(1)}: ${side} $${SIZE} on ${market.id}, up to ${strike} (price ${spot})`);
  const r = await take({ market: market.id, side, size: SIZE, strike, clientId: `${ORDER_PREFIX}${now}` });
  busy = false;
  if (r.body.order) onOrder({ ...r.body.order, clientId: `${ORDER_PREFIX}${now}` });
  if (r.status === 201) return; // what it bought arrives as a position event
  const error = r.body.error ?? `no answer (${r.status})`;
  log(`not filled: ${error}`);
  if (r.status === 429) waitUntil = Date.now() + (r.body.retryAfter ?? 1) * 1_000;
  else if (r.status === 401 || r.status === 403) void stop(`Rizon refused the key: it needs the live scope`);
  else if (error === 'insufficient balance') void stop('not enough USDC on Rizon for another trade');
  else if (/trading key/.test(error)) void renew();
}

async function renew(): Promise<void> {
  if (renewing) return;
  renewing = true;
  try {
    await registerSession();
  } finally {
    renewing = false;
  }
}

// ---- fills, PnL and the loss limit, from Rizon's position events ---------------------------------------------------
// It counts every live trade on the account from the moment it starts (yours in the app too), not the ones before.
const before = new Set<string>(); // positions open when it started
const open = new Map<string, Position>();
const settled = new Set<string>();
let started = false;
let fills = 0;
let wins = 0;
let losses = 0;
let pushes = 0;
let pnl = 0;
const resting = new Set<string>(); // its own orders in the book (an ioc order never stays there, but one you add may)
const openSize = () => [...open.values()].reduce((s, p) => s + p.size, 0);

function onHello(positions: Position[], orders: Order[]): void {
  if (!started) positions.forEach((p) => before.add(p.id));
  started = true;
  // anything that settled while the socket was down
  const still = new Set(positions.map((p) => p.id));
  for (const id of open.keys()) if (!still.has(id)) void call<Position>('GET', `${API}/positions/${id}`).then((r) => r.status === 200 && onPosition(r.body));
  positions.forEach(onPosition);
  orders.forEach(onOrder);
}

function onPosition(p: Position): void {
  if (before.has(p.id) || settled.has(p.id)) return;
  if (!open.has(p.id)) {
    fills++;
    log(`filled: ${p.side} $${p.size} at ${p.strike} (price ${p.spot}), settles at ${new Date(p.expiresAt).toISOString().slice(11, 19)}`);
  }
  if (p.result === null) return void open.set(p.id, p);
  open.delete(p.id);
  settled.add(p.id);
  pnl += p.pnl ?? 0;
  if (p.result === 'win') wins++;
  else if (p.result === 'loss') losses++;
  else pushes++;
  log(`${p.result}: ${p.side} at ${p.strike}, settled at ${p.settlePrice ?? '-'}: ${money(p.pnl ?? 0)}, session ${money(pnl)}`);
  if (pnl <= -MAX_LOSS) void stop(`the session lost $${MAX_LOSS}`);
}

function onOrder(o: Order): void {
  if (!o.clientId?.startsWith(ORDER_PREFIX)) return; // not the bot's
  if (o.status === 'open') resting.add(o.id);
  else resting.delete(o.id);
}

const totals = () => `${fills} trades: ${wins} won, ${losses} lost, ${pushes} pushed, ${open.size} open. PnL ${money(pnl)}`;

let stopping = false;
async function stop(why: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`${why}: stopping`);
  if (resting.size) {
    await cancel([...resting]);
    log(`canceled its ${resting.size} order(s) in the book`);
  }
  log(`${totals()}${open.size ? ' (open positions settle on their own)' : ''}`);
  process.exit(0);
}
process.on('SIGINT', () => void stop('Ctrl-C'));

// ---- the feeds -----------------------------------------------------------------------------------------------------
/**
 * A WebSocket kept open: it sends `ping` every second (each feed answers it, so a quiet one still speaks), opens again
 * when it drops or goes silent for 10 s, and hands on every message. `at` is when it last heard anything.
 */
function feed(url: string, ping: object, onMessage: (m: any) => void, headers?: Record<string, string>): { at: number } {
  const state = { at: 0 };
  let wait = 1_000;
  const open = () => {
    const ws = new WebSocket(url, { headers });
    let heard = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - heard > 10_000) ws.close();
      else if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ping));
    }, 1_000);
    ws.onopen = () => (wait = 1_000);
    ws.onmessage = (e) => {
      heard = state.at = Date.now();
      onMessage(JSON.parse(String(e.data)));
    };
    ws.onclose = () => {
      clearInterval(timer);
      setTimeout(open, wait);
      wait = Math.min(wait * 2, 30_000);
    };
  };
  open();
  return state;
}

// Binance's public streams (no key). Asked for its own subscriptions, Binance answers on the same socket.
const BINANCE_PING = { method: 'LIST_SUBSCRIPTIONS', id: 1 };
const binanceTop = feed(`wss://fstream.binance.com/public/stream?streams=${SYMBOL}@bookTicker`, BINANCE_PING, (m) => m.data && onTop(m.data));
const binanceTrades = feed(`wss://fstream.binance.com/market/stream?streams=${SYMBOL}@aggTrade`, BINANCE_PING, (m) => m.data && onTrade(m.data));

// Rizon's live socket: its price, the book, and the account's own orders and positions (a ping gets an ack).
const rizon = feed(`${WS}?channels=price:${market.underlying},book:${market.id}`, { type: 'ping' }, ({ type, data }) => {
  if (type === 'hello') onHello(data.positions, data.orders);
  else if (type === 'price') {
    spot = data.price;
    rizonLive = data.live; // false: Binance is out of reach, and the price is a stand-in
  } else if (type === 'book' && data.market === market.id) book = data;
  else if (type === 'position') onPosition(data);
  else if (type === 'order') onOrder(data);
}, { authorization: `Bearer ${KEY}` });

setInterval(tick, TICK_MS);
setInterval(loadMarket, 30_000);
setInterval(() => log(`price ${spot ?? '-'}  z ${z.toFixed(1)}  ${totals()}${paused ? `  (paused: ${paused})` : ''}`), 10_000);
log(`trading ${market.id}: $${SIZE} a trade when |z| ≥ ${THRESHOLD} over ${WINDOW_MS / 1000} s; stops at -$${MAX_LOSS}`);
