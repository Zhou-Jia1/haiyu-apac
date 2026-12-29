# Operations, security and contributions

[Handbook](README.md) · [Installation](getting-started.md) · [Architecture](architecture.md)

## Verify a download

Use the [published release](https://github.com/Zhou-Jia1/haiyu-apac/releases/tag/v6.4.1), the named asset you want and [SHA256SUMS.txt](https://github.com/Zhou-Jia1/haiyu-apac/releases/download/v6.4.1/SHA256SUMS.txt) from the **same version**. The two additional GitHub-generated source archives are not in this manifest. In PowerShell, from the downloads directory:

```powershell
$asset = 'Haiyu-APAC-6.4.1-windows-x64.zip'
$line = @(Get-Content -LiteralPath .\SHA256SUMS.txt | Where-Object { $_.EndsWith("  $asset") })
if ($line.Count -ne 1) { throw 'Unexpected checksum manifest' }
$expected = $line[0].Split(' ')[0]
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $asset).Hash -ne $expected) { throw 'Hash mismatch' }
```

On Linux use `sha256sum -c --ignore-missing SHA256SUMS.txt` in a directory containing the matching downloads. On macOS compare `shasum -a 256` output to the matching line. A checksum checks the bytes against that manifest; it is not a code signature. Do not run a mismatched or untrusted file.

## Data locations and modes

| From `dashboard` | Port | Local state | Purpose |
| --- | --- | --- | --- |
| `npm start` | 3188 | `output/fusion-preview-3188/` | Read-only research, mock Bridge warm-up |
| `npm run paper:demo` | 3191 | `output/autopilot-preview-3191/` | Local paper accounts and controlled replay |
| `npm run fusion:live` | 3189 | `output/fusion-live-3189/` | Configured external feeds/model; no scheduled preview jobs |
| `npm run fusion:auto` | 3189 | Same private folder as above | Also enables checks for eligible, authorized paper mandates |

Only use one 3189 process. The first two commands deliberately clear provider and legacy account settings, disable background checks and ignore model credentials. Closing a tab does not stop the server. Stop before backing up the **entire** data directory including sidecars. Extract an upgrade to a new folder and retain the previous installation until data compatibility is established. Do not link folders between previews. Never redistribute a directory you have run.

`npm run start:workbench` is an advanced entry point, not an isolated demo. It can use existing local configuration and tasks. Inspect [server.js](../../dashboard/server.js) before using it. Its data root is normally `dashboard/data/<mode>` or `APAC_DATA_ROOT/<mode>`, and its display mode is selected by `APAC_DATA_MODE`. Do not expose a desktop session through public tunnels or use it as a multi-user server.

## Optional providers

Use a separate private checkout. [The template](../../.env.example) names settings; it contains no usable credentials. Source adapters do not all use the same configuration path.

- Python: `APAC_MCP_PROVIDER=mock` and `PYTHON_DOTENV_DISABLED=1` keep smoke tests offline. For an intentional external setup review [shared/config.py](../../src/apac_mcp/shared/config.py). It reads provider-specific variables such as `FINNHUB_API_KEY`, `ALPHA_VANTAGE_API_KEY` and `TUSHARE_TOKEN`; feed lists and symbol maps are configurable. `live` selects external inputs, not an exchange connection. Verify provider permissions, availability and timestamps.
- Fusion Responses: the public [adapter](../../dashboard/lib/astra-responses.js) pins an unusable placeholder URL and model ID. Set **only** your verified HTTPS endpoint and compatible model identifier in your private copy. In Windows PowerShell, from `dashboard`, use `.\scripts\set-opencode-go.ps1 -Provider astra` and enter your own key **at the hidden prompt**. The stored profile is tied to the current Windows user. Do not paste a secret into a command, patch, issue, CI log or chat.
- A changed private endpoint will intentionally fail the public guard. Never loosen it to export a configured copy. Use the isolated public checkout to contribute.
- External requests may incur fees. Review authorization, account state and scheduled tasks first. Revocation cannot undo a request already dispatched. No paid endpoint is required for the tests or demo. A model output is a proposal subject to validation and independent risk controls.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Archive shows source code | Save the HTML and open it in a modern browser, or use [the hosted copy](https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/). |
| Port in use | Locate your own foreground window. For a source preview use `node scripts/preview-fusion.js 3192` from `dashboard`. A changed port means a different preview directory. Do not terminate an unknown process. |
| Paper changes are rejected | Use 3191, not 3188. Reload the local page after restarting to obtain a fresh session. Do not copy cookies between ports. |
| No AI increment | An absent paired decision or missing costs are not zero. [Review the evidence rules](research.md#keep-model-evidence-separate). |
| SQLite native module fails | For source installs, match Node's architecture and ABI and run `npm ci`. For Windows ZIPs, recheck the hash and extraction, not the global Node installation. |
| Bridge not ready | Check the repository's editable Python install, `PYTHON_EXE` and the mock smoke command. The paper preview intentionally skips prewarming. |
| DPAPI profile cannot load | Check the Windows user, provider identity and PowerShell availability. Reconfigure privately with the hidden prompt, not a copied encrypted file. Do not publish diagnostic material. |

## Contributing

Start from a clean public checkout with development dependencies. From the root, in PowerShell:

```powershell
$env:APAC_MCP_PROVIDER = 'mock'
$env:PYTHON_DOTENV_DISABLED = '1'
.\.venv\Scripts\python.exe -m apac_mcp.smoke all
node examples/reconcile.js
cd dashboard
npm run samples
git diff --quiet -- ../examples/synthetic public
$env:APAC_AUTOPILOT_BROWSER = '1'
$env:APAC_BROWSER_EXE = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
node --test --test-concurrency=1
```

Adjust the browser path to your installation. `playwright-core` does not bundle the browser. `npm test` alone does not opt in to browser coverage. The [Windows workflow](../../.github/workflows/ci.yml) explicitly selects Edge and runs the suite serially.

Use small synthetic regression fixtures. Explain signal availability, fees, fill timing, data gaps and denominators. Review paths and bytes before staging specific files. Update [public-files.json](../../public-files.json) for intentional public additions/removals. Only approved screenshots from disposable demo data may be added; review every frame before updating exact digests in [check-community.js](../../dashboard/scripts/check-community.js). Do not broadly allow binaries.

Run `git diff --cached --check` and `npm run check:public` from `dashboard` with no unstaged source edits. The guard checks the public inventory, not the entire Git history or third-party packages. In a PR, document observed behavior, expected results, tests and skips. Include migration and rollback implications for changes to ledgers or authorization. See [packaging](../../packaging/windows/README.md) for the separate release process.

## Reporting a security issue

Never publish service keys, SQL databases, account data, provider responses, customer screenshots or exploit details in a public issue. Use GitHub's private vulnerability channel if enabled; otherwise request a private maintainer contact without posting details. Include the version, platform and a minimal sanitized reproduction. Revoke suspected exposed credentials at their issuer and rotate them before dealing with historical copies. [Chinese security policy](../../SECURITY.md).
