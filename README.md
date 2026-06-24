# Echo Crypto Trader

> Multi-pair autonomous trading Cloudflare Worker for ECHO Prime (v2.0.0).
> Grid + momentum + swarm-brain strategy across BTC/ETH/SOL/DOGE/LINK/AVAX-USDC,
> authenticated to Coinbase CDP, driven by a 2-minute cron.

Private to Echo Prime Technologies. **Trading is operator-gated** — deploying or
unpausing this Worker executes real orders and must only be done with explicit
authorization.

## How it works

- **Strategy:** grid + momentum, coordinated by a swarm-brain signal.
- **Pairs:** BTC-USDC, ETH-USDC, SOL-USDC, DOGE-USDC, LINK-USDC, AVAX-USDC.
- **Auth:** Coinbase CDP JWT (EdDSA / Ed25519, via `jose`).
- **Schedule:** a Cron Trigger scans all pairs, analyzes, and trades every ~2 minutes.
- **State:** Cloudflare **D1** (trades, P&L, cycle history) + **KV** (config, cooldowns).

## HTTP API

Hono app. Auth via `X-Echo-API-Key`.

| Method | Route | Purpose |
|---|---|---|
| `GET`  | `/` , `/health` | Service info / liveness |
| `GET`  | `/status` | Trader status + last cycle |
| `GET`  | `/balances` | Account balances |
| `GET`  | `/market` | Current market snapshot |
| `GET`  | `/trades` | Trade history |
| `GET`  | `/pnl` | Profit & loss |
| `GET`  | `/config` · `POST /config/update` | Read / update trading config |
| `GET`  | `/pairs` | Configured trading pairs |
| `POST` | `/trade/cycle` | Run one full scan/analyze/trade cycle |
| `POST` | `/trade/buy` · `/trade/sell` | Manual order |
| `POST` | `/trade/pause` · `/trade/resume` | Halt / resume autonomous trading |

## Develop

```bash
npm install
npm run dev      # wrangler dev (local Worker; uses test/sandbox bindings)
npm run deploy   # wrangler deploy  — LIVE; executes real trades
```

Secrets (Coinbase CDP key, Echo API key) and the D1/KV bindings are declared in
`wrangler.toml` / the Cloudflare dashboard — never commit them. Start paused and
verify `/status` and `/balances` before resuming.

## License

Proprietary — © Echo Prime Technologies. All rights reserved.
