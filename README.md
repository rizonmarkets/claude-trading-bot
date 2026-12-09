# Claude trading bot

A starter trading bot for [Claude Code](https://claude.com/claude-code) and other coding agents that trades Bitcoin up or down on [Rizon](https://rizon.markets/?ref=gh-claude-trading-bot) with real USDC: zero fees, $1 minimum.

## Run it

```sh
git clone https://github.com/rizonmarkets/claude-trading-bot && cd claude-trading-bot
bun install
bun bot.ts
```

## What you need first

- Early access to live trading on Rizon: [get it here](https://rizon.markets/?ref=gh-claude-trading-bot&founder=open).
- USDC on Rizon: in the app's Live tab, link your wallet and deposit USDC from it.
- An API key with the `live` scope, from [rizon.markets/docs](https://rizon.markets/docs?ref=gh-claude-trading-bot#keys), in a file named `.env` in this folder: `RIZON_API_KEY=rz_…`
- [Bun](https://bun.sh).

On the first run the bot opens a page on `localhost`, where your wallet signs once (on Arbitrum) to let the bot's own key place orders for you for 7 days. That key stays in `.env`. It can trade but can't withdraw, and the bot never asks for your wallet's private key.

## What it does

- Watches who is pushing Binance's Bitcoin perpetual, the price Rizon settles Bitcoin on: trades at the bid or the ask, and size joining or leaving the top of the book.
- When that flow is unusually one-sided (3 times its usual size over 5 seconds), it takes $1 of up (buyers pushing) or down (sellers pushing) on Rizon's 15-second Bitcoin book.
- Each order fills at the best strike or one past it, at once or not at all. It prints each fill and result, and its PnL every 10 seconds.
- It pauses while a price feed is stale and stops for the session at a $10 loss. Ctrl-C cancels any order of its own still in the book; open positions settle on their own.

The settings worth changing first are at the top of `bot.ts`, or set them in `.env`: `MARKET` (`BTC-15s`, `BTC-1m`, `BTC-5m`), `SIZE`, `THRESHOLD`, `WINDOW_MS`, `MAX_LOSS`.

## It can lose money

It trades real money on a simple signal. Rizon holds every taker order for 500 ms before it trades, and the signal has to last the 15 seconds of the contract after that. Start at $1, and find out whether it works before you trade more.

## Build on it with your coding agent

`CLAUDE.md` and `AGENTS.md` tell an agent everything about Rizon's API. Open Claude Code, Codex, Cursor or Gemini CLI in this folder and ask for what you want:

```text
Add the BTC-1m and BTC-5m books. For each signal, log what a trade on each book would have made, and trade the book that's done best so far.
```

```text
Log every signal to a CSV: the time, z, the side, the strike, and how it settled. Every hour, print the hit rate with a 95% confidence interval and the PnL per $1 traded.
```

```text
Add a daily loss limit that holds across restarts: stop for the day once the account's live PnL since midnight UTC is below it.
```

## Rizon's MCP server

Rizon also has an MCP server for AI agents, listed on Glama:

[![Rizon MCP connector](https://glama.ai/mcp/connectors/markets.rizon/exchange/badges/score.svg)](https://glama.ai/mcp/connectors/markets.rizon/exchange)

## FAQ

**Is it real money?** Yes: USDC in Rizon's vault on Arbitrum. You can withdraw it to your wallet from the app.

**Does it trade on Polymarket or Kalshi?** No. It trades on Rizon only.

**Will it make money?** Only if it has an edge, and a simple signal may not. A coding agent writes code quickly; it doesn't hand you an edge. See [do trading bots work?](https://rizon.markets/learn/do-trading-bots-work?ref=gh-claude-trading-bot)

**Can I use Python?** Yes: ask your agent to port it. `CLAUDE.md` covers the API (REST and a WebSocket) and how orders are signed.

MIT licensed.
