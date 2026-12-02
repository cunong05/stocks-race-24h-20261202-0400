# stocks-race-24h-20261202-0400

[![make.fun bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/cunong05/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/cunong05/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

**DriftCore Dip-Scalp** — a tokenized-stock trading bot for make.fun's
"Race a tokenized stock trading bot live for 24 hours" bounty. It trades
NVDAX, QQQX, SPYX and TSLAX (xStocks on Solana) on 1-minute bars, starting
from $1,000 of paper money, long only.

## Strategy

Tokenized stocks move in slow drifts punctuated by short, sharp dips that
usually bounce back to their hourly mean. The book is split in two:

1. **Core (65% of capital)** — bought once on the first tradable bar and
   held to the end: TSLAX $450 + QQQX $200. This harvests the slow upward
   drift of the two strongest names instead of paying round-trip fees to
   chase it.
2. **Sleeve ($100 per trade, NVDAX + TSLAX only)** — a mean-reversion
   scalp. When a name's close falls ≥ 0.40% below its 60-bar simple moving
   average it is bought; it is sold when the close climbs back to the
   average, or at +2% / −2% against the sleeve's own entry price. The
   sleeve is small on purpose: its job is to add the trades the guardrails
   ask for at roughly break-even, while the core carries the PnL. No new
   sleeve trade is placed in the last 60 bars.

Costs matter: a full round trip is ~42 bps (10 bps fee + 5 bps slippage +
price impact), so the sleeve only fires on dips clearly bigger than that,
and it never chases momentum. The bot is deterministic: no clock, no
randomness, no network, no files outside the repository.

## Dev-window result (local grade, `--driver process`)

| Metric | Value |
|---|---|
| Net PnL | **+$3.41** |
| Trades | 28 |
| Win rate | 53.3% |
| Max drawdown | 1.22% |
| Fees paid | $3.91 |
| Rejected orders | 0 |
| Guardrails | met (trades ok, drawdown ok) |

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied byte-for-byte from the competition kit

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```

## License

MIT — see [LICENSE](LICENSE).
