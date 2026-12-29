# Research handbook

[Handbook](README.md) · [Explorer](https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/) · [Source map](architecture.md)

## Reproduce the shipped experiment

The initial seed, calendar, universe, drift and intentional missing observations are in [community-samples.js](../../dashboard/scripts/community-samples.js). Synthetic OHLC prices and volume go through the strategy engines, not a chart of hard-coded returns. The price path is **not** a reconstruction of a real security. The dates name scenarios, not unseen test periods for a new model.

From `dashboard` in a clean checkout after `npm ci`:

```sh
npm run samples
git diff --exit-code --quiet -- ../examples/synthetic public
node ../examples/reconcile.js
```

The first command overwrites the public examples and generated HTML. It does not download quotes or use a model. A clean comparison exits with status 0; if something differs, examine the change before replacing a fixture. The four JSON files in [examples/synthetic](../../examples/synthetic) have `synthetic: true`.

| Report | Question | Compare |
| --- | --- | --- |
| `history.json` | Can the replay reproduce its baseline? | Path, orders and settlement |
| `cadence.json` | What changes if the portfolio rebalances less often? | Daily vs five-session reviews; keep risk checks separate |
| `layers.json` | Which change matters? | Add predictive ranking, market state, weighting and volatility sizing in sequence |
| `cross.json` | Was the difference selection or timing? | B original, S selection only, T timing only, X both, C equal weight, D market proxy |

The explorer presents two pools (12 and 24 stocks), each with 17 earlier, 6 holdout and 9 diagnostic windows. The 64 windows are **not** a compounded account curve, nor 64 independent samples of the real market. Each starts with HKD 100,000. The displayed design allows 60 trading sessions and a further five for settlement, with an 8% objective and a 10% loss trigger. Trigger NAV and settled NAV can differ. A plan is not a fill. Delaying a buy or sale five sessions is a counterfactual, not an executable improvement chosen in advance.

Use the same denominator. A valid paired strategy window need not be complete for every passive benchmark. The default view has 16 of 17 windows usable for its main comparison, but only 15 of 17 for the common benchmark comparison. A missing quote can invalidate a comparison; do not forward-fill a missing open, substitute a close or turn an unavailable return into zero.

## Reconcile the example

Open the [matched lots](https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/#desk?view=terminal&size=24&filter=loss&start=2019-03-21&detail=1&group=X) and the [runnable example](../../examples/reconcile.js). In this report, each FIFO slice has a quantity, planning dates, actual simulated fill dates and open prices. For `00941` the plan dates are April 12 and April 23, while the open-price fills occur on April 15 and April 24. The order of events matters.

```text
slice net = (sellOpen − buyOpen) × qty − fees − slippage
window    = sum of all closed slice nets, before display rounding
           −32.77 price P&L − 202.34 costs = −235.11 HKD
```

Ten fills produce five slices in this example. Partial exits can split one fill across several slices. The total for `00941` is −295.85 HKD, not the portfolio's loss. Retain full precision until the display boundary. Use the settled portfolio ledger for reconciliation; the sum of closed lots is insufficient when positions remain open.

The **local profit lab** is a different experiment. Its books are A (model-adjusted when there is admissible evidence), B (quantitative control), C (equal weight) and D (market proxy). The local replay can show B while A is absent. Do not reinterpret X in the archive as A or treat a local rule as a model receipt.

## V7: carried-capital study

The [runner](../../dashboard/scripts/net-edge.js) accepts a V7 market snapshot, not a cross-study output, arbitrary CSV or paper ledger. Run from `dashboard`:

```sh
npm run profit:edge -- --help
node --test test/net-edge-release.test.js
```

The first command only prints usage. The second exercises the offline release path with fixtures. If you have permission to use the external market feed, the first command **below** requests public daily data over the network. The second repeats the study offline with the saved inputs.

```sh
npm run profit:edge -- --public --snapshot output/market.json --out output/study-first
npm run profit:edge -- --input output/market.json --out output/study-replay
```

Use new output names; files are not silently replaced. Expect `net-edge-2026-12-15.json` (full evidence) and `net-edge.md` (summary) in each result folder. The date is part of the protocol filename, not a freshness indicator. Preserve input and algorithm digests, not just a return percentage. Do not commit the output. The public adapter requests data sequentially; errors such as HTTP 429 stop collection without substituting quotes. Provider retention and revisions can change coverage.

**Input contract.** [net-edge-data.js](../../dashboard/lib/net-edge-data.js) checks the registered trading calendar, symbol universe, market proxy, per-symbol OHLCV bars, source metadata and digest. Duplicate, quarantined or out-of-calendar records are material to evidence quality. Snapshot integrity is not proof of economic validity. This study permits fractional shares and excludes dividends. It is not a broker or exchange simulator.

**Clock and books.** Allow 120 warm-up sessions. Each round spans 30 calendar days to the first eligible session on or after expiry, with a two-session reserve when scheduling. The next round carries each book's own settled balance forward. Compare N (retain quantities for still-selected names) with B (regular quant sizing), C (equal weight) and D (`02800`). N and B use the same L4 signals. They check risk daily and review ordinary targets every five sessions. Active thresholds are +10% and −5%; forced exits take precedence over retention. C and D are passive comparisons through expiry. Triggering an exit does not guarantee a fill at the trigger NAV. Orders use later trustworthy opens; incomplete liquidation is not a settled result.

**Friction.** The units and fixed research assumptions are in [net-edge-report.js](../../dashboard/lib/net-edge-report.js) and [net-edge-cost.js](../../dashboard/lib/net-edge-cost.js), not a current tariff schedule. The model uses 5 bp adverse slippage per side, 3 bp commission with a HKD 3 minimum and a HKD 5 platform charge, plus specified duties and levies. The stress run doubles slippage, commission and the platform charge, not every statutory assumption. Slippage already changes the execution price in this engine; do not subtract its reported value twice.

**Verdict.** Inspect `missing` separately from `failed` in [the diagnostic](../../dashboard/lib/net-edge-study.js). It requires at least 60 jointly settled rounds and at least 12 traded rounds in each active book, coverage across three segments, five starting offsets and usable stress cases. N must be profitable, beat B/C/D, and not draw down more than B. It must be positive in each segment, at least four of the five starts, the higher-cost run and a retrained run without the top positive contributor. The offset runs can overlap. This is a historical screen, not an estimate of future returns.

## Keep model evidence separate

The optional `--ai-db` flag is for an existing, supported **local snapshot**, not a running database. Never submit your ledger, raw model messages or provider receipts to GitHub. [net-edge-ai.js](../../dashboard/lib/net-edge-ai.js) audits recorded activity separately from the historical run. Distinguish an attempted request, an accepted decision, an order, a fill and a settled result. Missing cost receipts or a missing paired control prevent a defensible increment. The historical backtest does not invent decisions to fill these gaps.

`profit:history`, `profit:cadence`, `profit:layers` and `profit:cross` are separate research commands, not shortcuts to the offline generator. They can contact external feeds. Private reference reports are not included; an unavailable baseline comparison is not a successful replication.
