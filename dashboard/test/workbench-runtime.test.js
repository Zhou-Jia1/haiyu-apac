"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { spawnSync } = require("node:child_process");
const { createSystem, start } = require("../server");

function fixture(t) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apac-runtime-"));
  const instances = [];
  t.after(async () => {
    for (const instance of instances.reverse()) await instance.stop();
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 3 });
  });
  const options = { port: 0, dataRoot, dataMode: "demo", legacy: false, warmBridge: false,
    aiConfig: { enabled: false }, shadowAutoTick: false, mandateAutoTick: false, autopilotAutoTick: false };
  async function open(overrides) {
    const instance = await start({ ...options, ...overrides });
    instances.push(instance);
    return instance;
  }
  return { options, open };
}

async function session(instance) {
  const origin = "http://127.0.0.1:" + instance.server.address().port;
  const page = await fetch(origin + "/");
  await page.text();
  const headers = { origin, cookie: page.headers.get("set-cookie").split(";")[0] };
  const token = await (await fetch(origin + "/api/decision/session", { headers })).json();
  headers["x-csrf-token"] = token.data.csrfToken;
  return (url, method = "GET") => fetch(origin + url, { method, headers });
}

test("capabilities reflect mounted routes, retired commands never link to a disabled center", async t => {
  for (const marketDataEnabled of [false, true]) {
    const instance = await fixture(t).open({ marketDataEnabled, autopilotEnabled: true });
    const send = await session(instance);
    const features = (await (await send("/api/health")).json()).data.features;
    for (const name of ["team", "knowledge", "legacy-research"]) assert.ok(!features.includes(name));
    for (const page of ["advanced-research", "team-discuss", "knowledge-base"]) {
      const response = await send("/" + page + ".html");
      assert.equal(response.status, 410);
      assert.match(await response.text(), /未启用/);
    }
    for (const name of ["market-data-center", "autonomous-paper-v1"])
      assert.equal(features.includes(name), marketDataEnabled);
    const retired = await send("/api/team/discuss", "POST");
    assert.equal(retired.status, 410);
    assert.equal((await retired.json()).href, marketDataEnabled ? "/#market-data" : undefined);
    const stream = await send("/api/events");
    assert.equal(stream.status, 200);
    await instance.stop();
    assert.match(await stream.text(), /"queue"/);
  }
});

test("two embedded research workspaces open separate stores without publishing process paths", async t => {
  const original = [process.env.APAC_DATA_DIR, process.env.DASHBOARD_STORE_PATH, process.env.APAC_ROOT_DIR];
  const a = await fixture(t).open({ legacy: true });
  const b = await fixture(t).open({ legacy: true });
  for (const instance of [a,b]) {
    const send = await session(instance);
    const features = (await (await send("/api/health")).json()).data.features;
    for (const name of ["team", "knowledge", "legacy-research"]) assert.ok(features.includes(name));
    for (const [url, db] of [["/api/kb/overview","knowledge_base.db"], ["/api/team/discussions","team_discuss.db"]]) {
      assert.equal((await (await send(url)).json()).ok, true);
      assert.ok(fs.existsSync(path.join(instance.dataRoot, db)));
    }
  }
  assert.deepEqual([process.env.APAC_DATA_DIR, process.env.DASHBOARD_STORE_PATH, process.env.APAC_ROOT_DIR], original);
});

test("an occupied port fails before touching any business file", async t => {
  const { options, open } = fixture(t);
  const blocker = http.createServer().listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const port = blocker.address().port;
  try {
    await assert.rejects(open({ port }), { code: "EADDRINUSE" });
    assert.deepEqual(fs.readdirSync(options.dataRoot), []);
  } finally {
    await new Promise(resolve => blocker.close(resolve));
  }
  await open({ port });
});

test("failed second owners never recover the running owner's jobs", async t => {
  const { options, open } = fixture(t);
  const owner = await open();
  const { job } = owner.jobStore.createJob({ action: "headlines", input: { limit: 1 } });
  owner.jobStore.startJob(job.id, "isolated-fixture");
  const failed = await open().catch(error => error);
  assert.equal(owner.jobStore.getJob(job.id).status, "running");
  assert.equal(failed.code, "DATA_ROOT_BUSY");
  assert.throws(() => createSystem({ ...options, marketDataEnabled: false }), { code: "DATA_ROOT_BUSY" });
  const contender = spawnSync(process.execPath, ["-e", `
    const {createSystem} = require("./server");
    try {
      const system = createSystem({ ...JSON.parse(process.argv[1]), marketDataEnabled:false });
      system.close();
    } catch (e) { process.stdout.write(String(e.code)); }
  `, JSON.stringify(options)], {cwd:path.join(__dirname,".."), encoding:"utf8", timeout:10000, windowsHide:true});
  assert.equal(contender.status, 0);
  assert.equal(contender.stdout, "DATA_ROOT_BUSY");
  const other = await fixture(t).open();
  assert.equal(other.jobStore.getJob(job.id), null);
  assert.equal(owner.jobStore.getJob(job.id).status, "running");
});

test("failed SQLite schema initialization leaves the original file available for repair", async t => {
  const { options, open } = fixture(t);
  const db = path.join(options.dataRoot,"bridge_runtime.db");
  const bytes = Buffer.alloc(512,0x61);
  fs.writeFileSync(db,bytes);
  assert.throws(() => createSystem(options), {code:"SQLITE_NOTADB"});
  fs.renameSync(db, db + ".fixture");
  assert.deepEqual(fs.readFileSync(db + ".fixture"),bytes);
  await open();
});

test("late initialization failure releases the port, desk locks and owner synchronously", async t => {
  const { options, open } = fixture(t);
  const server = http.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const obstruction = path.join(options.dataRoot, "shadow_v1.db");
  fs.mkdirSync(obstruction);
  await assert.rejects(open({ port, shadowEnabled: true }), error => /^SQLITE_CANTOPEN(_ISDIR)?$/.test(error.code));
  fs.rmdirSync(obstruction);
  const recovered = await open({ port, shadowEnabled: true });
  assert.ok(recovered.server.listening);
});

test("concurrent stops share one promise and release ownership for a fresh instance", async t => {
  const { open } = fixture(t);
  const instance = await open();
  const port = instance.server.address().port;
  const stopped = instance.stop();
  assert.equal(instance.stop(), stopped);
  await stopped;
  assert.equal(instance.stop(), stopped);
  assert.ok((await open({ port })).server.listening);
});

test("drains retain ownership; a failed disposer cannot skip further cleanup", async t => {
  const { withWorkbenchRuntime } = require("../lib/workbench-runtime");
  const { options } = fixture(t);
  const calls = [];
  const gate = Promise.withResolvers();
  const instance = withWorkbenchRuntime(options.dataRoot, scope => {
    scope.own({close: () => calls.push("first")});
    scope.own({close() { calls.push("second"); throw new Error("fixture"); }});
    scope.onStop(() => gate.promise);
    scope.onStop(() => { throw new Error("stop fixture"); });
    return {};
  });
  const stopped = instance.close();
  assert.throws(() => createSystem(options), {code:"DATA_ROOT_BUSY"});
  assert.deepEqual(calls, []);
  gate.resolve();
  await assert.rejects(stopped, error => error instanceof AggregateError && error.errors.length === 2);
  assert.deepEqual(calls, ["second", "first"]);
  await createSystem(options).close();
});
