// Rizon's live API: the checks before trading, the session key that signs the bot's orders, and the orders themselves.
// Live trading is real USDC in Rizon's vault on Arbitrum. Every order carries a signature (the vault's EIP-712
// Order) from a session key: a key this bot makes and keeps in .env, which your wallet lets trade for up to 7 days by
// signing once in your browser. It can place orders for you; it can't withdraw. The bot never sees your wallet's key.
import { keccak256, recoverTypedDataAddress, toBytes, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

const RIZON = 'https://rizon.markets';
export const API = `${RIZON}/live/api/v1`;
export const WS = 'wss://rizon.markets/live/api/v1/ws';
export const KEY = process.env.RIZON_API_KEY ?? '';
const link = (path = '/', more = '') => `${RIZON}${path}?ref=gh-claude-trading-bot${more}`;

/** How long a session key may trade: 7 days at most (less 10 minutes, in case this clock runs ahead). */
const SESSION_SECONDS = 7 * 86_400 - 600;
/** A saved session key with less than this left is replaced before trading starts. */
const RENEW_SECONDS = 86_400;
/** How long an order's signature lasts. The exchange wants at least 15 s; a taker order trades within a second. */
const ORDER_SECONDS = 60;
/** The page your wallet signs on: http://localhost:8217 (another port if that one's taken). */
const PAGE_PORT = 8217;

/** The vault's EIP-712 messages: the same as https://rizon.markets/docs.md?ref=gh-claude-trading-bot lists, field for field. */
const ORDER_TYPES = {
  Order: [
    { name: 'account', type: 'address' },
    { name: 'market', type: 'bytes32' },
    { name: 'side', type: 'uint8' },
    { name: 'limit', type: 'int64' },
    { name: 'size', type: 'uint64' },
    { name: 'nonce', type: 'uint64' },
    { name: 'deadline', type: 'uint64' },
  ],
} as const;
const SESSION_TYPES = {
  Session: [
    { name: 'account', type: 'address' },
    { name: 'key', type: 'address' },
    { name: 'expires', type: 'uint64' },
  ],
} as const;

/** GET /api/live: the chain and the vault. */
interface LiveInfo {
  chainId: number;
  chainName: string;
  rpcUrl: string;
  explorer: string;
  vault: Address;
  minSize: number;
}

/** GET /api/live/me: your account's place in live trading. */
interface LiveMe {
  founder: boolean;
  wallet: Address | null;
  access: 'none' | 'requested' | 'approved' | 'active' | 'denied';
  sessions: { key: Address; expires: number; status: string }[];
}

type Reply<T> = { status: number; body: T & { error?: string; retryAfter?: number } };

/** A call to Rizon with your API key. A refusal comes back as its status and error, never thrown. */
export async function call<T = unknown>(method: string, url: string, body?: unknown): Promise<Reply<T>> {
  try {
    const res = await fetch(url, {
      method,
      headers: { ...(KEY && { authorization: `Bearer ${KEY}` }), ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Reply<T>['body'] };
  } catch (e) {
    return { status: 0, body: { error: (e as Error).message } as Reply<T>['body'] };
  }
}

export function quit(message: string): never {
  console.log(`\n${message}\n`);
  process.exit(1);
}

let info: LiveInfo;
let wallet: Address;
let sessions: LiveMe['sessions'] = [];
let session: { account: PrivateKeyAccount; expires: number } | null = null;
let nonce = BigInt(Date.now()) * 1_000n;

/** Checks the account can trade live, `size` dollars a trade. If it can't, says what to do and exits. */
export async function connect(size: number): Promise<void> {
  if (!KEY) {
    quit(
      `This bot needs a Rizon API key with the live scope. Make one at ${link('/docs', '#keys')}\n` +
        `then put it in a file named .env in this folder:\n\n  RIZON_API_KEY=rz_...`,
    );
  }
  info = (await call<LiveInfo>('GET', `${RIZON}/api/live`)).body;
  if (!info.vault) quit(`Can't reach Rizon's live API (${RIZON}/api/live): try again in a minute.`);
  const me = await call<LiveMe>('GET', `${RIZON}/api/live/me`);
  if (me.status === 401) quit(`Rizon doesn't know that RIZON_API_KEY: make a key with the live scope at ${link('/docs', '#keys')}`);
  if (me.status !== 200) quit(`Rizon said: ${me.body.error ?? me.status}`);
  const m = me.body;
  if (!m.founder) quit(`Live trading needs early access: ${link('/', '&founder=open')}`);
  if (!m.wallet) quit(`Link your wallet first: open ${link()}, go to Live, and connect the wallet you'll deposit USDC from.`);
  if (m.access !== 'active') quit(`Live trading isn't on for this account yet (${m.access}): open Live at ${link()}, then try again in a minute.`);
  wallet = m.wallet;
  if (size < info.minSize) quit(`SIZE is $${size}: the smallest live order is $${info.minSize}.`);
  const balance = (await call<{ balance: number }>('GET', `${API}/me`)).body.balance ?? 0;
  if (balance < size) quit(`You have $${balance} on Rizon: deposit USDC in the app's Live tab (${link()}).`);
  console.log(`wallet ${wallet}, $${balance.toFixed(2)} on Rizon`);
  sessions = m.sessions;
}

/** The saved session key, if Rizon has it and it has more than a day left; if not, a new one, registered. */
export async function readySession(): Promise<void> {
  const saved = process.env.RIZON_SESSION_KEY as Hex | undefined;
  const account = saved ? privateKeyToAccount(saved) : null;
  const known = account && sessions.find((s) => s.key.toLowerCase() === account.address.toLowerCase());
  if (account && known && !['revoked', 'failed'].includes(known.status) && known.expires > Date.now() / 1000 + RENEW_SECONDS) {
    session = { account, expires: known.expires };
    console.log(`session key ${account.address} trades until ${new Date(known.expires * 1000).toLocaleString()}`);
  } else {
    await registerSession();
  }
}

/** Seconds the session key has left. */
export const sessionLeft = (): number => (session ? session.expires - Date.now() / 1000 : 0);

/**
 * A new session key, saved to .env as RIZON_SESSION_KEY, and registered: your wallet signs its `Session` on a
 * one-page site on this machine, and the bot sends that to Rizon. Waits until it's done.
 */
export async function registerSession(): Promise<void> {
  const key = generatePrivateKey();
  await saveEnv('RIZON_SESSION_KEY', key);
  const account = privateKeyToAccount(key);
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const domain = { name: 'Rizon', version: '1', chainId: info.chainId, verifyingContract: info.vault } as const;
  const message = { account: wallet, key: account.address, expires };
  // what the browser's wallet signs (eth_signTypedData_v4 wants the domain's type spelled out)
  const typed = {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      ...SESSION_TYPES,
    },
    primaryType: 'Session',
    domain,
    message,
  };
  const chain = {
    chainId: `0x${info.chainId.toString(16)}`,
    chainName: info.chainName,
    rpcUrls: [info.rpcUrl],
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    blockExplorerUrls: [info.explorer],
  };

  let done = () => {};
  const finished = new Promise<void>((resolve) => (done = resolve));
  const handler = async (req: Request): Promise<Response> => {
    if (session?.account === account) return new Response('Done already: you can close this page.');
    if (req.method !== 'POST') return new Response(page(typed, chain), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    const { signature } = (await req.json().catch(() => ({}))) as { signature?: Hex };
    if (!signature) return new Response('No signature came back from the wallet.', { status: 400 });
    // checked here first, so a wrong wallet or chain gets a plain answer
    const signer = await recoverTypedDataAddress({ domain, types: SESSION_TYPES, primaryType: 'Session', message: { ...message, expires: BigInt(expires) }, signature });
    if (signer.toLowerCase() !== wallet.toLowerCase()) return new Response(`That was signed by ${signer}: sign with ${wallet}, the wallet linked to your Rizon account.`, { status: 400 });
    const r = await call('POST', `${RIZON}/api/live/session`, { key: account.address, expires, signature });
    if (r.status !== 201) return new Response(`Rizon refused it: ${r.body.error ?? r.status}`, { status: 400 });
    session = { account, expires };
    done();
    return new Response('ok');
  };
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({ hostname: '127.0.0.1', port: PAGE_PORT, fetch: handler });
  } catch {
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
  }
  const url = `http://localhost:${server.port}`;
  console.log(`\nYour wallet needs to let this bot's key trade (once a week). Open ${url} in the browser\nwith the wallet linked to your Rizon account, and sign. Waiting...\n`);
  try {
    Bun.spawn([process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', url]);
  } catch {
    // no browser to open on this machine: the link above does it
  }
  await finished;
  setTimeout(() => server.stop(true), 1_000);
  console.log(`session key ${account.address} registered: it trades until ${new Date(expires * 1000).toLocaleString()}`);
}

/** The one page your wallet signs on. */
const page = (typed: { message: { account: Address; key: Address; expires: number } }, chain: object) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Let the bot trade</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#111}
button{font:inherit;padding:.6rem 1.2rem;border:0;border-radius:6px;background:#111;color:#fff;cursor:pointer}
code{font-size:.85em;word-break:break-all}</style></head><body>
<h1>Let the bot trade</h1>
<p>Sign once with the wallet linked to your Rizon account, <code>${typed.message.account}</code>, on ${info.chainName}.
That lets the bot's key, <code>${typed.message.key}</code>, place orders for you until
${new Date(typed.message.expires * 1000).toUTCString()}. It can't withdraw.</p>
<p><button id="sign">Sign with my wallet</button></p><p id="msg"></p>
<script>
const typed = ${JSON.stringify(typed)}, chain = ${JSON.stringify(chain)};
const say = (t) => (document.getElementById('msg').textContent = t);
document.getElementById('sign').onclick = async () => {
  try {
    const eth = window.ethereum;
    if (!eth) return say('No wallet found: open this page in the browser that has your wallet (MetaMask, Rabby, Coinbase Wallet).');
    const [from] = await eth.request({ method: 'eth_requestAccounts' });
    if (from.toLowerCase() !== typed.message.account.toLowerCase()) return say('Switch your wallet to ' + typed.message.account + ', the one linked to your Rizon account, and sign again.');
    try {
      await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chain.chainId }] });
    } catch (e) {
      if (e.code !== 4902) throw e;
      await eth.request({ method: 'wallet_addEthereumChain', params: [chain] });
    }
    const signature = await eth.request({ method: 'eth_signTypedData_v4', params: [from, JSON.stringify(typed)] });
    const r = await fetch('/', { method: 'POST', body: JSON.stringify({ signature }) });
    say(r.ok ? 'Done: the bot is trading. You can close this page.' : await r.text());
  } catch (e) {
    say(e.message || String(e));
  }
};
</script></body></html>`;

/** Sets NAME=value in .env, keeping the rest of it. */
async function saveEnv(name: string, value: string): Promise<void> {
  const file = Bun.file('.env');
  const text = (await file.exists()) ? await file.text() : '';
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, 'm');
  await Bun.write('.env', re.test(text) ? text.replace(re, line) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
}

/**
 * A taker order: buys (`up`) or sells (`down`) `size` dollars, at `strike` or better, now or never (ioc). Signed by the
 * session key. The exchange holds it 500 ms before it trades, so the reply takes at least that long.
 */
export async function take(o: { market: string; side: 'up' | 'down'; size: number; strike: number; clientId: string }) {
  if (!session) throw new Error('no session key');
  const n = ++nonce; // unique per order
  const deadline = Math.min(Math.floor(Date.now() / 1000) + ORDER_SECONDS, session.expires - 60);
  const signature = await session.account.signTypedData({
    domain: { name: 'Rizon', version: '1', chainId: info.chainId, verifyingContract: info.vault },
    types: ORDER_TYPES,
    primaryType: 'Order',
    message: {
      account: wallet, // the order is your wallet's: the session key signs for it
      market: keccak256(toBytes(o.market)),
      side: o.side === 'up' ? 0 : 1,
      limit: BigInt(Math.round(o.strike * 100)), // the furthest strike it takes, in cents
      size: BigInt(Math.round(o.size * 100)) * 10_000n, // USDC has 6 decimals
      nonce: n,
      deadline: BigInt(deadline),
    },
  });
  return call<{ order?: { id: string; status: string } }>('POST', `${API}/orders`, { ...o, tif: 'ioc', signed: { nonce: n.toString(), deadline, signature } });
}

/** Cancels orders by id (any no longer in the book are skipped). */
export const cancel = (ids: string[]) => call('POST', `${API}/orders/batch`, { cancel: ids });
