const { spawn } = require("child_process");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const PORT = process.env.FINAL_GATE_PORT || "38081";
const BASE = process.env.FINAL_GATE_BASE_URL || `http://127.0.0.1:${PORT}`;
const USE_EXISTING = String(process.env.FINAL_GATE_USE_EXISTING || "").trim() === "1";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(method, pathname, body, { timeoutMs = 120000, expect = "json" } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${BASE}${pathname}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const payload = expect === "text"
      ? await response.text()
      : await response.json();
    if (!response.ok) {
      const message = expect === "text"
        ? (payload || response.statusText || "request failed")
        : (payload?.error || payload?.message || response.statusText || "request failed");
      throw new Error(`${method} ${pathname} -> ${response.status}: ${message}`);
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForReady(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await request("GET", "/api/openclaw/status?fast=1", null, { timeoutMs: 8000 });
      if (status?.ok) return;
    } catch {}
    try {
      const settings = await request("GET", "/api/openclaw/settings", null, { timeoutMs: 5000 });
      if (settings?.ok) return;
    } catch {}
    await sleep(600);
  }
  throw new Error(`Dashboard server did not become ready on ${BASE}`);
}

async function waitForExit(processRef, timeoutMs = 2000) {
  if (!processRef || processRef.exitCode != null) return true;
  const exited = await Promise.race([
    new Promise((resolve) => processRef.once("exit", () => resolve(true))),
    sleep(timeoutMs).then(() => false)
  ]);
  return Boolean(exited);
}

async function terminateServer(server) {
  if (!server || server.exitCode != null) return;
  if (process.platform === "win32") {
    try {
      if (server.pid) {
        const killer = spawn("taskkill", ["/pid", String(server.pid), "/t", "/f"], {
          stdio: ["ignore", "ignore", "ignore"],
          windowsHide: true
        });
        await Promise.race([
          new Promise((resolve) => killer.once("close", () => resolve(true))),
          sleep(2500)
        ]);
      }
    } catch {}
    await waitForExit(server, 1500);
    return;
  }
  try {
    server.kill("SIGTERM");
  } catch {}
  const exited = await waitForExit(server, 1500);
  if (!exited) {
    try {
      server.kill("SIGKILL");
    } catch {}
    await waitForExit(server, 1000);
  }
}

function recordPass(results, key, summary, details = {}) {
  results.push({ key, ok: true, summary, details });
}

function recordFail(results, key, error) {
  results.push({ key, ok: false, error: String(error?.message || error) });
}

function firstSnapshotDate(snapshotPayload, kind, mode) {
  const item = (snapshotPayload?.entries || []).find((row) => row.kind === kind && row.mode === mode);
  return item?.date || null;
}

async function runCheck(results, key, summaryBuilder, fn) {
  try {
    const data = await fn();
    recordPass(results, key, summaryBuilder(data), data);
    return data;
  } catch (error) {
    recordFail(results, key, error);
    return null;
  }
}

async function run() {
  const stdoutLogs = [];
  const stderrLogs = [];
  let server = null;

  if (!USE_EXISTING) {
    server = spawn("node", ["dashboard/server.js"], {
      cwd: ROOT,
      env: { ...process.env, PORT },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    server.stdout.on("data", (chunk) => {
      stdoutLogs.push(String(chunk || ""));
      if (stdoutLogs.length > 120) stdoutLogs.shift();
    });
    server.stderr.on("data", (chunk) => {
      stderrLogs.push(String(chunk || ""));
      if (stderrLogs.length > 120) stderrLogs.shift();
    });
  }

  const results = [];
  try {
    await waitForReady();

    await runCheck(results, "openclaw-status", (j) => `provider=${j?.status?.provider || "-"} ops=${j?.status?.overall || "-"}`, () =>
      request("GET", "/api/openclaw/status", null, { timeoutMs: 60000 })
    );

    await runCheck(results, "watchlist", (j) => `watchlist=${Array.isArray(j?.watchlist) ? j.watchlist.length : 0}`, () =>
      request("GET", "/api/watchlist?mode=cn", null, { timeoutMs: 20000 })
    );

    for (const mode of ["fusion", "cn", "hk", "jp", "kr"]) {
      await runCheck(results, `market-overview-${mode}`, (j) => {
        const payload = j?.payload || {};
        return `cards=${Number(payload?.snapshot?.cards?.length || 0)} sectors=${Number(payload?.sectors?.length || 0)} news=${Number(payload?.news?.length || 0)} source=${payload?.source || "-"}`;
      }, () => request("GET", `/api/market-hub/overview?mode=${mode}`, null, { timeoutMs: 180000 }));
    }

    await runCheck(results, "daily-picks-cn", (j) =>
      `strong=${Number(j?.topStrong?.length || 0)} weak=${Number(j?.topWeak?.length || 0)}`, () =>
      request("GET", "/api/recommendations/daily?mode=cn", null, { timeoutMs: 60000 })
    );

    await runCheck(results, "now-picks-cn", (j) =>
      `focus=${j?.focus?.code || "-"} alerts=${Number(j?.alerts?.length || 0)}`, () =>
      request("GET", "/api/recommendations/now?mode=cn", null, { timeoutMs: 60000 })
    );

    await runCheck(results, "candidate-scan-cn", (j) =>
      `rows=${Number(j?.list?.length || 0)} filter=${j?.filter || "all"}`, () =>
      request("GET", "/api/market/candidates?mode=cn&limit=8", null, { timeoutMs: 60000 })
    );

    await runCheck(results, "review-cn", (j) =>
      `logs=${Number(j?.logs?.length || 0)} digest=${j?.digest?.overview?.hitRate || 0}%`, () =>
      request("GET", "/api/review?mode=cn", null, { timeoutMs: 60000 })
    );

    await runCheck(results, "risk-cn", (j) =>
      `warnings=${Number(j?.digest?.warnings?.length || 0)} holdings=${Number(j?.digest?.snapshot?.holdingsCount || 0)}`, () =>
      request("GET", "/api/risk?mode=cn", null, { timeoutMs: 60000 })
    );

    await runCheck(results, "sim-summary-cn", (j) =>
      `equity=${Number(j?.equity || 0)} positions=${Number(j?.positions?.length || 0)}`, () =>
      request("GET", "/api/sim/summary?mode=cn", null, { timeoutMs: 60000 })
    );

    await runCheck(results, "evolution-fusion", (j) =>
      `insights=${Number(j?.autoInsights?.length || 0)} improvements=${Number(j?.todayImprovements?.length || 0)}`, () =>
      request("GET", "/api/evolution?mode=fusion", null, { timeoutMs: 60000 })
    );

    await runCheck(results, "strategy-summary-cn", (j) =>
      `backtests=${Number(j?.strategyLab?.backtests?.length || 0)} deployment=${j?.strategyLab?.deploymentBoard?.stage || "-"}`, () =>
      request("GET", "/api/market-hub/strategy/summary?mode=cn", null, { timeoutMs: 180000 })
    );

    await runCheck(results, "tdx-parse", (j) =>
      `kind=${j?.kind || "-"} functions=${Number(j?.summary?.functions?.length || 0)}`, () =>
      request("POST", "/api/tdx/parse", {
        mode: "cn",
        text: "XG:CROSS(MA(C,5),MA(C,10));"
      }, { timeoutMs: 60000 })
    );

    await runCheck(results, "tdx-backtest", (j) =>
      `coverage=${Number(j?.asset?.coverageDays || 0)} verdict=${j?.backtest?.verdict || "-"} score=${Number(j?.backtest?.labScore || 0)}`, () =>
      request("POST", "/api/tdx/backtest", {
        mode: "cn",
        symbol: "600744",
        formula: "XG:CROSS(MA(C,5),MA(C,10));"
      }, { timeoutMs: 240000 })
    );

    await runCheck(results, "tdx-scan", (j) =>
      `matched=${Number(j?.scan?.matched?.length || 0)} universe=${Number(j?.scan?.universeSize || 0)}`, () =>
      request("POST", "/api/tdx/scan", {
        mode: "cn",
        symbol: "600744",
        name: "交付扫描",
        formula: "XG:CROSS(MA(C,5),MA(C,10));",
        scanLimit: 8,
        scanSource: "mode"
      }, { timeoutMs: 240000 })
    );

    const snapshots = await runCheck(results, "history-index", (j) =>
      `rows=${Number(j?.entries?.length || 0)}`, () =>
      request("GET", "/api/history/snapshots?kind=market-hub&mode=fusion&limit=5", null, { timeoutMs: 60000 })
    );

    const fusionReplayDate = firstSnapshotDate(snapshots, "market-hub", "fusion");
    if (fusionReplayDate) {
      await runCheck(results, "history-market-overview-fusion", (j) =>
        `asOf=${j?.payload?.replayContext?.asOfDate || "-"} cards=${Number(j?.payload?.snapshot?.cards?.length || 0)}`, () =>
        request("GET", `/api/market-hub/overview?mode=fusion&asOf=${fusionReplayDate}`, null, { timeoutMs: 180000 })
      );
    } else {
      recordFail(results, "history-market-overview-fusion", "no fusion market-hub snapshot found");
    }

    const simSnapshots = await runCheck(results, "history-sim-index", (j) =>
      `rows=${Number(j?.entries?.length || 0)}`, () =>
      request("GET", "/api/history/snapshots?kind=sim-summary&mode=cn&limit=5", null, { timeoutMs: 60000 })
    );

    const simReplayDate = firstSnapshotDate(simSnapshots, "sim-summary", "cn");
    if (simReplayDate) {
      await runCheck(results, "history-sim-summary-cn", (j) =>
        `asOf=${j?.replayContext?.asOfDate || "-"} equity=${Number(j?.equity || 0)}`, () =>
        request("GET", `/api/sim/summary?mode=cn&asOf=${simReplayDate}`, null, { timeoutMs: 60000 })
      );
      await runCheck(results, "history-risk-cn", (j) =>
        `asOf=${j?.replayContext?.asOfDate || j?.digest?.replayContext?.asOfDate || "-"} warnings=${Number(j?.digest?.warnings?.length || 0)}`, () =>
        request("GET", `/api/risk?mode=cn&asOf=${simReplayDate}`, null, { timeoutMs: 60000 })
      );
      await runCheck(results, "history-review-cn", (j) =>
        `asOf=${j?.replayContext?.asOfDate || "-"} logs=${Number(j?.logs?.length || 0)}`, () =>
        request("GET", `/api/review?mode=cn&asOf=${simReplayDate}`, null, { timeoutMs: 60000 })
      );
    } else {
      recordFail(results, "history-sim-summary-cn", "no cn sim-summary snapshot found");
      recordFail(results, "history-risk-cn", "no cn sim-summary snapshot found");
      recordFail(results, "history-review-cn", "no cn sim-summary snapshot found");
    }

    const failed = results.filter((item) => !item.ok);
    const passed = results.filter((item) => item.ok);
    const summary = {
      ok: failed.length === 0,
      baseUrl: BASE,
      mode: USE_EXISTING ? "existing-server" : "isolated-server",
      checks: results,
      totals: {
        passed: passed.length,
        failed: failed.length
      }
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (failed.length) process.exitCode = 1;
  } catch (error) {
    const failure = {
      ok: false,
      error: String(error?.message || error),
      baseUrl: BASE,
      mode: USE_EXISTING ? "existing-server" : "isolated-server",
      server_stdout_tail: stdoutLogs.join(""),
      server_stderr_tail: stderrLogs.join("")
    };
    process.stdout.write(`${JSON.stringify(failure, null, 2)}\n`);
    process.exitCode = 1;
  } finally {
    if (!USE_EXISTING) {
      await terminateServer(server);
    }
  }
}

run();
