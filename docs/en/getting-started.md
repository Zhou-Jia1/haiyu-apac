# Getting started

[Handbook](README.md) · [Research](research.md) · [Operations](operations.md)

## No install: explore a fixed run

[Launch the public demo](https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/). Alternatively download the [standalone HTML](https://github.com/Zhou-Jia1/haiyu-apac/releases/download/v6.4.1/Haiyu-APAC-6.4.1-offline.html) or open `dashboard/public/fusion-offline.html` from a source checkout. Use a browser, not GitHub's source-code viewer. The offline file includes its own data, scripts and styles. It works without a running backend. The public site is a copy of that archive, not a connection to somebody's trading machine.

| Chinese UI | Meaning | Action |
| --- | --- | --- |
| 收益总览 | Returns overview | Select a bar to inspect net P&L, drawdown and costs. Red is positive and green is negative here; check the sign. |
| 研究终端 | Research terminal | Open the list of windows. Choose the period and 原池 12 / 扩展池 24 (original / extended universe). |
| 全部 / 亏损 / 缺口 | All / losses / gaps | Filter the list. The aggregate metrics do **not** change with this filter. |
| 净收益 / 较原版 | Net return / difference vs original | A percentage-point delta is not a relative return. |
| 决策与成交 | Decisions and fills | Open the drawer and compare the four strategy variants. |
| 买卖配对 | Matched lots | Scroll to the bottom and select a symbol; scroll horizontally for fees and planning dates. |
| 基准对照 / 口径说明 | Benchmarks / definitions | Check which windows share complete evidence. |

Try [window 08](https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/#desk?view=terminal&size=24&filter=loss&start=2019-03-21&detail=1&group=X), switch between the four variants and select `00941`. Use Escape to close the details. Ctrl+K (Cmd+K on Mac) searches dates, windows or symbols; use the arrow keys and Enter. Browser Back restores the previous state. [Window 13](https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/#desk?view=terminal&size=24&filter=gap&start=2020-07-16) demonstrates why a missing price must not be treated as zero.

## Windows x64 without a developer environment

1. Download [the Windows ZIP](https://github.com/Zhou-Jia1/haiyu-apac/releases/download/v6.4.1/Haiyu-APAC-6.4.1-windows-x64.zip) and [SHA256SUMS.txt](https://github.com/Zhou-Jia1/haiyu-apac/releases/download/v6.4.1/SHA256SUMS.txt) from the same release. [Verify the checksum](operations.md#verify-a-download).
2. Extract **all files** into a writable folder. Do not run a shortcut inside Explorer's ZIP preview. Keep the runtime folders together.
3. Double-click `Start-Haiyu.cmd` for the [read-only preview](http://127.0.0.1:3188/#desk?view=overview) or `Start-Paper.cmd` for the [paper account](http://127.0.0.1:3191/autopilot.html). Local data is independent for each mode.
4. Keep the command window open; stop the process with Ctrl+C. If the browser does not open, use the URL printed in the terminal. No administrator access, installer, sign-in or service registration is required.

This is a portable build, not a signed installer. The automatic GitHub source archives do not include runtimes. Do not disable Windows security checks to run unfamiliar files.

## From source

Use Node.js 22.x (22.14 or newer within that line), npm and Python 3.12. The Python package declares a minimum of 3.11. Installation needs package registry access. No `.env` is needed. Start in an empty parent directory:

```sh
git clone https://github.com/Zhou-Jia1/haiyu-apac.git
cd haiyu-apac
```

**Windows PowerShell**

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e .
cd dashboard
npm ci
npm start
```

If the Python launcher is unavailable and you use uv, substitute `uv venv --python 3.12 .venv` and `uv pip install --python .venv/Scripts/python.exe -e .` for the first two commands.

**Linux or macOS**

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -e .
cd dashboard
npm ci
npm start
```

Use an editable Python installation so repository-relative configuration and tools resolve correctly. Node first checks `PYTHON_EXE`, then the repository's `.venv` and finally `python`. After changing Node versions run `npm ci` again to match the native SQLite ABI. Windows is the hosted test platform; the portable build and Windows credential profiles are not cross-platform.

## Your first paper replay

From `dashboard`, run `npm run paper:demo` or use the Windows paper shortcut. Open [the paper desk](http://127.0.0.1:3191/autopilot.html).

1. Choose **首次设置账户** (first account), review the simulated capital and risk settings, and choose **保存模拟账户** (save). A saved account is not an active mandate. Leave scheduling and model permissions off.
2. Choose **收益验证** (profit verification) then **运行历史回放** (run historical replay). Compare the rows, their status and settlement dates. **未验证** means unverified. **无可验证决策** means no auditable model decision. A missing result is never a break-even result.
3. Use **导出 JSON** (export) to inspect a result privately. Do not add exported records to the repository. See [how the books differ](research.md).

[![An isolated replay with an absent AI row](../screenshots/profit.png)](../screenshots/profit.png)

The account and research preview are separate origins and data directories. The demo does not automatically send requests to a provider. A running server is required to change accounts; the public HTML cannot do that. See [troubleshooting](operations.md#troubleshooting) for blocked ports, stale sessions and data locations.
