# AGENT.md — steady-lantern-perps-week

Entry for make.fun `predicted-perps-week-01`: a live crypto perpetuals paper
bot on predicted.gg, scored by annualized MPPM(gamma = 10) over UTC day splits.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`. Offline, no secrets.
- `PREDICTED.json` — bind-by-receipt file (handle, resting bind order, signed receipt).
- `node/bot.mjs` — the live bot. Env: `CT_API_KEY` (required), `RACE_COMMIT8`
  (order tag prefix), `PREDICTED_API_URL`, `BOT_STATE_FILE`, `DRY_RUN=1`, `ONCE=1`.
- `node/sim.mjs` — offline checks and synthetic walk-forward; run before any change.
- `node/bind.mjs` — regenerates `PREDICTED.json` for a fresh agent.

## Rules the bot must keep

- Crypto perpetuals only (`<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"`);
  the only spot order ever sent is the never-filling bind order.
- Every race order tagged `mf1.<commit8>.<n>` with a monotonic counter in state.
- Gross exposure <= 50% of equity, per symbol <= 20%, single orders under the
  venue's 25%-of-equity cap. No leverage beyond position size; liquidation is fatal.
- Flat by 2027-01-02T22:30Z (deadline 2027-01-02T23:48Z).
- Never commit API keys, claim codes, or wallet files; state and logs live
  outside the repository.
- Once orders carry a commit8 tag, the repository is frozen: do not push new
  commits, or the tag stops matching the submitted commit.
- Operations: the bot polls every 5 minutes and logs one tick line per poll
  (equity, positions, fills seen). A wrapper restarts it on crash until after
  the deadline; a silent log for over 15 minutes means the process or the
  machine died, not that the market is quiet — perps trade around the clock.
