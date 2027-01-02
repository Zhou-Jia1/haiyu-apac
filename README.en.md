# Haiyu APAC

[简体中文](README.md) · **[Launch the demo](https://sionmodis.github.io/haiyu-apac/)** · **[Windows x64 ZIP](https://github.com/sionmodis/haiyu-apac/releases/download/v6.5.0/Haiyu-APAC-6.5.0-windows-x64.zip)** · [Release & checksums](https://github.com/sionmodis/haiyu-apac/releases/tag/v6.5.0) · [Developer handbook](docs/en/README.md)

[![Community checks](https://github.com/sionmodis/haiyu-apac/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sionmodis/haiyu-apac/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/sionmodis/haiyu-apac)](https://github.com/sionmodis/haiyu-apac/releases/tag/v6.5.0)
[![ISC license](https://img.shields.io/badge/license-ISC-365580.svg)](LICENSE)

**Trace a portfolio return back to the fills that produced it.** Haiyu is a local-first research and paper-trading workbench for Asia-Pacific equities. Compare signal ranking and timing on the same data, check execution against later opens, and reconcile the ledger after fees and slippage.

**[Sold higher, still lost HKD 11.51. Why?](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&period=earlier&size=24&filter=loss&start=2019-03-21&detail=1&group=X&code=00001&flip=1)** In this synthetic trade, `00001` gained HKD 33.53 before HKD 45.04 in fees and slippage. Export just this match with 筛选 CSV or audit all six books with 整窗 JSON. [Review guide](docs/en/research.md#review-trades-and-export-the-evidence)

[![The actual synthetic Hong Kong portfolio explorer showing independent windows, drawdown, trading costs and selected-window P&L](docs/screenshots/overview.png)](https://sionmodis.github.io/haiyu-apac/)

The web UI is in Simplified Chinese. The [English walkthrough](docs/en/getting-started.md) maps the controls, and the links below open the relevant views directly. No login, provider key or brokerage account is required. **All screenshots and demo prices are synthetic**, not historical investment results or evidence of AI performance.

## Follow a loss from signal to settlement

1. Open the [24-stock pool, losses only](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&size=24&filter=loss&start=2019-03-21). Window 08 starts on 2019-03-21. Price moves account for a loss of HKD 32.77; another HKD 202.34 comes from fees and slippage.
2. Open [decisions and fills](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&size=24&filter=loss&start=2019-03-21&detail=1&group=X). Scroll down to the FIFO table, then select `00941`. The plan is dated April 12; the simulated entry is April 15. A single position lost more than the whole portfolio because other positions offset it.
3. Compare [a window with missing prices](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&size=24&filter=gap&start=2020-07-16). A dash means a comparison is unavailable, not a flat return.

[![Recorded walkthrough of the synthetic archive: select a loss, compare strategies, inspect FIFO fills, then review a data gap](docs/screenshots/walkthrough.gif)](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&size=24&filter=loss&start=2019-03-21&detail=1&group=X)

Reconcile the example using only Node.js 22.14+ from the repository root:

```sh
node examples/reconcile.js
```

The [script](examples/reconcile.js) checks all five FIFO matches against ten fills and reconciles the settled P&L of **−HKD 235.11**. It reads a fixed report; it does not fetch data or invoke a model.

## Pick your environment

| Goal | Start here | What runs |
| --- | --- | --- |
| Try the explorer | [Online](https://sionmodis.github.io/haiyu-apac/) or [download the single HTML file](https://github.com/sionmodis/haiyu-apac/releases/download/v6.5.0/Haiyu-APAC-6.5.0-offline.html) | 64 precomputed windows; no backend or account writes |
| Use a Windows PC | Extract the [portable x64 package](https://github.com/sionmodis/haiyu-apac/releases/download/v6.5.0/Haiyu-APAC-6.5.0-windows-x64.zip) completely | `Start-Haiyu.cmd` for read-only research; `Start-Paper.cmd` for a separate, writable paper ledger |
| Develop or reproduce studies | [Install from source](docs/en/getting-started.md) | Node.js, SQLite, Python MCP servers, optional local data and model adapters |

In a fresh source checkout with Python 3.12 and Node.js 22.x, on macOS or Linux:

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -e .
cd dashboard
npm ci
npm start
```

Open [the local explorer](http://127.0.0.1:3188/#desk?view=overview). Use `npm run paper:demo` from `dashboard` for [paper accounts](http://127.0.0.1:3191/autopilot.html) and [replay](http://127.0.0.1:3191/profit.html). Stop each foreground process with Ctrl+C. Both preview modes disable paid inference and scheduled jobs.

| Paper account, before consent | Replay, with no AI evidence |
| --- | --- |
| [![Local simulated account, automatic access off](docs/screenshots/paper.png)](docs/screenshots/paper.png) | [![Four-book replay with missing model evidence shown as unavailable](docs/screenshots/profit.png)](docs/screenshots/profit.png) |

## For quant developers

- [Study design, data coverage and cost models](docs/en/research.md) — independent windows vs carried capital, four-way attribution and the V7 net-edge study.
- [Architecture & API examples](docs/en/architecture.md) — Node services, Python Bridge, MCP tools, formula evaluation, data and model interfaces.
- [Development and operations](docs/en/operations.md) — tests, packaging, privacy, configuration, troubleshooting and contributions.
- [License](LICENSE) · [Third-party components](THIRD_PARTY.md) · [Security reporting](docs/en/operations.md#reporting-a-security-issue)

Version 6.5.0 is the workbench release. V7 identifies a research module, not an AI model. The software does not submit broker orders. A profit threshold is an exit rule, never a promise.
