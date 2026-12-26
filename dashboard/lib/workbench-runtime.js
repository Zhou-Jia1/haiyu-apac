"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { once } = require("node:events");
const Database = require("better-sqlite3");

// This file contains no business data. Keep the transaction open: the OS
// releases the lock on process exit, without PID files or stale-lock deletion.
function takeOwnership(root) {
  fs.mkdirSync(root, { recursive: true });
  const lock = new Database(path.join(root, "workbench-runtime.db"), { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if (error.code !== "SQLITE_BUSY") throw error;
    throw Object.assign(new Error("该数据目录已有工作台运行，请先停止原实例。"), { code: "DATA_ROOT_BUSY" });
  }
}

function withWorkbenchRuntime(root, build) {
  const resources = [takeOwnership(root)];
  const stops = [];
  const handlers = new Set();
  let closing = false, stopped;
  function own(resource) {
    resources.push(resource);
    return resource;
  }
  // Express finishes a socket before its handler if the browser disconnects.
  // Track the actual promises, including writes after await; do not patch the
  // framework or rely on its private router stack.
  function tracked(handler) {
    return function dispatch(req, res, next) {
      if (closing) return res.status(503).json({ok:false,error:{code:"WORKBENCH_STOPPING"}});
      const result = handler(req, res, next);
      if (!result || typeof result.then !== "function") return result;
      const pending = Promise.resolve(result).finally(() => handlers.delete(pending));
      handlers.add(pending);
      return pending;
    };
  }
  function routes(listener) {
    const api = { use:listener.use.bind(listener), locals:listener.locals };
    for (const method of ["get","post","put","patch","delete"]) {
      api[method] = (path, ...callbacks) => listener[method](path, ...callbacks.map(tracked));
    }
    return api;
  }
  const scope = {
    own,
    routes,
    database: name => own(new Database(path.join(root, name))),
    onStop: stop => stops.push(stop),
    get closing() { return closing; },
  };
  function halt() {
    closing = true;
    // Signal every scheduler in the current turn, even if one throws.
    return Promise.allSettled(stops.reverse().map(async stop => stop()));
  }
  function release(errors) {
    for (const resource of resources.reverse()) {
      try { resource.close(); } catch (error) { errors.push(error); }
    }
  }
  async function shutdown(disconnected) {
    const results = await halt();
    await Promise.allSettled(handlers);
    await disconnected;
    const errors = results.filter(r => r.status === "rejected").map(r => r.reason);
    release(errors);
    if (errors.length) throw new AggregateError(errors, "工作台部分资源关闭失败");
  }
  try {
    const system = build(scope);
    return { ...system, close: disconnected => stopped ??= shutdown(disconnected) };
  } catch (error) {
    // Construction is synchronous. No admitted jobs yet; invalidate any
    // scheduled callbacks before the first microtask and allow instant retry.
    void halt();
    const errors = [];
    release(errors);
    if (errors.length) throw new AggregateError([error, ...errors], "工作台启动及清理失败", { cause: error });
    throw error;
  }
}

async function listenLocal(port, createSystem) {
  const server = http.createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  try {
    const system = createSystem({ port: server.address().port });
    server.on("request", system.app);
    const close = system.close;
    let stopped;
    function stop() {
      if (!stopped) {
        const disconnected = new Promise(resolve => server.close(resolve));
        stopped = close(disconnected);
      }
      return stopped;
    }
    return { ...system, server, close: stop, stop };
  } catch (error) {
    await new Promise(resolve => server.close(resolve));
    throw error;
  }
}

module.exports = { withWorkbenchRuntime, listenLocal };
