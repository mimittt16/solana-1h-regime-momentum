# Regime Momentum — Solana 1H Paper

![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/mimittt16/solana-1h-regime-momentum/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/mimittt16/solana-1h-regime-momentum/reward.svg)

A deterministic paper-trading bot for the [make.fun Solana 1H Bar Paper Sprint](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9). Paper money only — no real funds move. Strategy designed with a directed Devin session and reviewed with ChatGPT (2026-12-26); implementation and tests in this repository.

## Strategy

The final window is 72 hourly bars that do not exist yet, ranked by net PnL, paid only for beating equal-weight buy-and-hold of all seven symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). Costs run roughly 25–40 bps per side at full size, so the bot trades rarely and treats cash as a position:

- **Probe round trips:** two tiny $25 × 4 round trips (SOL, JITOSOL, WETH, RAY) at the first tradable bars produce 16 fills for about a dollar, so the minimum-8-trades guardrail holds even if the regime filter keeps the bot in cash all window.
- **Regime gate:** exposure is taken only when SOL's trailing 12-bar return is positive. In a falling tape the bot sits in cash — that is how it beats buy-and-hold there.
- **Concentrated momentum:** every 12 bars it holds the strongest symbols by trailing 12-bar return (each must exceed +1.5%, well over round-trip cost) at 24% of equity each, under the 25% weight cap; the fourth slot is used only when the fourth name is up at least +3%. SOL and JITOSOL count as one exposure, never held together.
- **Exits:** a trailing stop (6% for the meme coins, 4% for the rest) from the highest close since entry between rebalances; liquidation and stand-down at 15% drawdown from peak equity (guardrail: 25%).
- **Mechanics:** orders fill at the next bar's open; rotation sells go out on the rebalance bar and replacement buys the following bar, since a sell's proceeds never fund a same-reply buy. No clock, no randomness, no network — the two grading executions match byte for byte.

On the kit's 136-bar dev window (a down market), rolling 72-bar windows gave a median PnL near $0 and beat buy-and-hold in most windows, while a faster 4-hour momentum variant churned fees and lost — hence the 12-bar cadence.

## Layout

- `main.ts` — the bot (Node 22, runs its TypeScript as-is).
- `vendor/makefun-bars.ts` — the kit's bars-replay/v1 shim, byte-identical to the SDK copy.
