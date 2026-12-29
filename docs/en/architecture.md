# Architecture and integration

[Handbook](README.md) · [Study protocols](research.md) · [Configuration and tests](operations.md)

## Two independent ways to read a result

**Static explorer.** [build-fusion.js](../../dashboard/scripts/build-fusion.js) assembles HTML, CSS, four scripts and a JSON archive. [fusion-archive.js](../../dashboard/lib/fusion-archive.js) validates the public cross-study report and indexes each window by period, pool size and start date. The static page omits the local account client. It has no connection to a live ledger. The offline content security policy restricts executable code to the built-in script hashes and disallows network connections. Regenerate it rather than editing inline JavaScript.

**Local desk.** [server.js](../../dashboard/server.js) binds the HTTP service to loopback and wires an isolated data root, session protection, market adapters, SQLite stores, research jobs, risk checks and paper accounts. The preview entry points [research](../../dashboard/scripts/preview-fusion.js) and [paper](../../dashboard/scripts/preview-autopilot.js) select distinct state directories. A read-only preview still creates runtime databases. Do not mistake an empty TCP port or a second browser window for an independent ledger.

| Concern | Source | Extension rule |
| --- | --- | --- |
| Presentation | [Browser assets](../../dashboard/public) and [archive state](../../dashboard/public/js/fusion/model.js) | Keep missing data, selection, date and denominator explicit. Do not change returns in the view. |
| Strategy | [Quantitative inputs](../../dashboard/lib/profit-quant.js), [layers](../../dashboard/lib/profit-layer-signals.js), [cross study](../../dashboard/lib/profit-cross.js) | Compute signals only from information available at the declared cutoff. |
| Risk and fills | [Book](../../dashboard/lib/net-edge-book.js), [execution costs](../../dashboard/lib/net-edge-cost.js), [clock](../../dashboard/lib/net-edge-path.js) | Keep signal generation separate from acceptance, order state, later execution and settlement. |
| Evidence | [FIFO attribution](../../dashboard/lib/profit-lots.js), [V7 audit](../../dashboard/lib/net-edge-audit.js), [AI audit](../../dashboard/lib/net-edge-ai.js) | Preserve original evidence and report gaps; a prediction is not a fill. |
| Jobs | [Worker runtime](../../dashboard/lib/bridge-runtime.js) and [job store](../../dashboard/lib/bridge-job-store.js) | Bound queues, preserve request IDs and avoid duplicate execution. |

## Read the local API

Open the **local** 3188 preview, not the public demo. The following read-only example runs in the browser console of that same local page. It prints no cookies or tokens.

```js
const response = await fetch('/api/health');
const { data } = await response.json();
console.table({
  mode: data.dataMode,
  readOnly: data.fusionPolicy.readOnly,
  scheduled: data.fusionPolicy.backgroundScheduling,
  bridgeReady: data.bridge.started
});
```

Expect `demo`, `true` and `false` respectively; the Bridge can warm up asynchronously. Other session-protected reads include `/api/fusion/summary`, `/api/bridge/status`, `/api/ai/status`, `/api/v5/autopilot` and `/api/v6/profit`. These are internal interfaces of the current version, not a public hosted API.

The browser first loads an application page to establish a per-preview session. The local UI bootstraps its CSRF value through `GET /api/decision/session` with a same-origin referrer. Mutations use the active session, an allowed Origin, `X-CSRF-Token` and an operation-specific `Idempotency-Key`. A valid session does not override read-only policy. Do not copy secrets into examples. For integration tests use a disposable directory, `port: 0` and explicit mock providers, as in [the HTTP tests](../../dashboard/test/fusion-release.test.js).

## Python, MCP and the Bridge

The default Bridge configuration in the Node server specifies two workers, a queue bound of 40 and a 20-second ready timeout. These are configuration values, not throughput guarantees. Each child runs `python -m apac_mcp.bridge_worker`. The [worker](../../src/apac_mcp/bridge_worker.py) exchanges framed JSON lines on standard pipes. Keep diagnostics out of protocol stdout. The standalone MCP entry points below use their own tool protocol; they are not the worker's wire format.

| Entry point after editable installation | Examples |
| --- | --- |
| `market-data-mcp` | `get_quote`, `get_market_snapshot`, `get_fx`, `get_sector_snapshot` |
| `news-filings-mcp` | `get_headlines`, `get_company_news`, `get_filings` |
| `report-mcp` | `compose_apac_close_report`, `score_report_quality`, `render_email_package` |
| `ops-mcp` | `get_system_health` |

Point your MCP client to the entry point in `.venv/Scripts` on Windows or `.venv/bin` on Unix. Use the repository as the working directory with `APAC_MCP_PROVIDER=mock` and `PYTHON_DOTENV_DISABLED=1` first. See [Python metadata](../../pyproject.toml) and [smoke checks](../../src/apac_mcp/smoke.py). Avoid adding provider keys to a checked-in client configuration.

## Evaluate a formula locally

Run this CommonJS example from the project root using Node. It builds an artificial rising series; the dates are labels, not an exchange calendar.

```js
const { evaluateTdxFormula } = require('./dashboard/lib/tdx-runtime');
const bars = Array.from({ length: 50 }, (_, i) => ({
  date: new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10),
  open: 10 + i, high: 11 + i, low: 9 + i, close: 10 + i, volume: 1000
}));
const result = evaluateTdxFormula('XG:C>MA(C,5);', bars);
if (!result.ok) throw new Error(result.error);
console.log(result.latestSignal, result.latestOutputs.XG); // true 1
```

[The parser](../../dashboard/lib/tdx-language.js) understands assignments (`:=`), outputs (`:`), conditions, comments and common regional symbol formats such as `SH600744`, `0700.HK`, `7203.T` and `005930.KS`. [The evaluator](../../dashboard/lib/tdx-runtime.js) requires at least 40 normalized bars. Inspect `warnings` and the full signal series. It does not implement every proprietary TDX function or file type. A current fundamental or sector snapshot applied to historical bars is not point-in-time evidence. Avoid look-ahead by excluding such fields unless you have date-correct data.

## Design a new comparison

Keep the reference book frozen. Change one factor at a time, replay both books on identical sessions and cost assumptions, and save input and algorithm digests. Cover at least a missing opening quote, a risk exit, an unchanged holding, a partial fill and a zero-trade round. Assert cash plus holdings against NAV, and FIFO net against settled P&L. If a new module affects V7 calculations, update the algorithm file inventory in [net-edge-report.js](../../dashboard/lib/net-edge-report.js) and version the protocol. Add synthetic fixtures only. Run [the regression checklist](operations.md#contributing) before proposing a change.
