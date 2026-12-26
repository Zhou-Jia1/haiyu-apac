"use strict";
const fs = require("fs");
const path = require("path");
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("vm");
const ROOT = path.resolve(__dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const html = fs.readFileSync(path.join(PUBLIC, "workbench.html"), "utf8");
const source = fs.readFileSync(path.join(PUBLIC, "js", "workbench.js"), "utf8");
const matches = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1]);
test("active workbench has twelve unique navigation targets and accessible page/dialog regions", () => {
  const ids = matches(html, /\bid="([^"]+)"/g);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(matches(html, /\bdata-tab="([^"]+)"/g), [
    "market",
    "macro",
    "flow",
    "watch",
    "now",
    "daily",
    "sim",
    "risk",
    "review",
    "lab",
    "evolution",
    "openclaw",
  ]);
  assert.match(html, /<nav[^>]+aria-label="主导航"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /<dialog id="planDialog"/);
  assert.match(source, /#modeSwitch \[data-mode\]/); // quote actions must not be mistaken for market switches
});
test("active workbench scripts compile and charts load locally in deterministic order", () => {
  assert.deepEqual(matches(html, /<script[^>]+src="([^"]+)"/g), [
    "/vendor/echarts.min.js",
    "/js/research-result.js",
    "/js/instrument-desk.js",
    "/js/market-data-center.js",
    "/js/shadow-desk.js",
    "/js/mandate-desk.js",
    "/js/decision/shell.js",
    "/js/decision/reads.js",
    "/js/workbench.js",
  ]);
  assert.doesNotMatch(html, /<script[^>]+src="https?:\/\//i);
  assert.ok(
    fs.statSync(
      path.join(ROOT, "node_modules", "echarts", "dist", "echarts.min.js"),
    ).size > 900000,
  );
  assert.doesNotThrow(() => new vm.Script(source));
  for (const file of ["instrument-desk.js", "research-result.js", "shadow-desk.js", "mandate-desk.js"])
    assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(PUBLIC, "js", file), "utf8")));
  assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(PUBLIC, "js", "market-data-center.js"), "utf8")));
  assert.equal(
    /w\.dataMode === "demo" \? "DEMO" : "FRESH"/.test(source),
    false,
    "live mode must not label stale source quotes fresh",
  );
});
test("independent mandate ledger is reachable without replacing a legacy destination", () => {
  assert.match(html, /href="#mandates" id="mandatesLink"/);
  assert.match(html, /href="#shadow" id="shadowLink"/);
  assert.match(html, /id="mandatesContent"[^>]+hidden/);
  const desk = fs.readFileSync(path.join(PUBLIC, "js", "mandate-desk.js"), "utf8");
  assert.match(desk, /\/api\/v5\/mandates/);
  assert.doesNotMatch(desk, /\/api\/(?:ai|paper|decision\/cockpit)|(?:session|local)Storage/);
});
test("cockpit uses command surface, explicit confirm, reconcile and memory-only capability", () => {
  for (const type of [
    "RUN_RISK_PREFLIGHT",
    "CREATE_PAPER_PREVIEW",
    "CONFIRM_EXECUTION",
    "RECONCILE",
    "RELEASE_AND_REPREFLIGHT",
  ])
    assert.ok(source.includes(type));
  assert.ok(source.includes("/api/decision/cockpit/commands"));
  assert.doesNotMatch(source, /\b(?:localStorage|sessionStorage|indexedDB)\b/);
  assert.doesNotMatch(
    source,
    /confirmationToken[^\n]*(?:innerHTML|setAttribute)/,
  );
  assert.match(source, /state.capability = null/);
  assert.match(source, /ensureRun\(null,\s*mode\)/);
});
test("optional workbench links are hidden until the server advertises their capability", () => {
  for (const [href, feature] of [
    ["/team-discuss.html", "team"], ["/knowledge-base.html", "knowledge"],
    ["/advanced-research.html", "legacy-research"], ["/autopilot.html", "autonomous-paper-v1"],
    ["#shadow", "shadow-desk-v1"], ["#mandates", "goal-mandate-v1"], ["#market-data", "market-data-center"],
  ]) {
    const tags = [...html.matchAll(/<a\s[^>]+>/g)].filter(([a]) => a.includes(`href="${href}"`));
    assert.ok(tags.length, href);
    for (const [tag] of tags) {
      assert.ok(tag.includes(`data-feature="${feature}"`), href);
      assert.match(tag, /\bhidden\b/);
    }
  }
});
test("compatibility pages keep discussion and decision history without offering retired writes", () => {
  const discussion = fs.readFileSync(path.join(PUBLIC, "team-discuss.html"), "utf8");
  const research = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8");
  const brain = fs.readFileSync(path.join(PUBLIC, "js/modules/openclaw.js"), "utf8");
  assert.ok(discussion.includes("/api/team/discussions") && discussion.includes("/api/team/discussion/"));
  assert.ok(!/发起新讨论|发送意见|执行决议|\/api\/team\/(?:discuss\b|human-input|execute)/.test(discussion));
  assert.ok(research.includes("/api/ai/chat/history") && brain.includes("renderBrainDecisionBox"));
  assert.ok(!/AiChat\.(?:send|clear)|OpenClaw\.(?:runBrain|testBrain|saveBrainAutopilot|runIdeaReview|saveSettings|connectLocal|testConnectivity)/.test(research + brain));
  assert.doesNotThrow(() => new vm.Script(brain));
  for (const page of [research, discussion]) {
    for (const [, script] of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new vm.Script(script));
  }
});
test("recovered research pages use local session protection and allowlist AI stance before rendering", () => {
  const discussion = fs.readFileSync(
    path.join(PUBLIC, "team-discuss.html"),
    "utf8",
  );
  const knowledge = fs.readFileSync(
    path.join(PUBLIC, "knowledge-base.html"),
    "utf8",
  );
  assert.match(discussion, /src="\/js\/local-session.js"/);
  assert.match(knowledge, /src="\/js\/local-session.js"/);
  const block = discussion.match(
    /const STANCE_CLASS_BY_LABEL[\s\S]*?(?=function parseKeyPoints)/,
  )?.[0];
  assert.ok(block);
  const helpers = vm.runInNewContext(
    `${block}; ({ parseStance, stanceClassFor })`,
    Object.create(null),
  );
  const attack = '"><img src=x onerror=alert(1)>';
  assert.equal(helpers.parseStance(JSON.stringify({ stance: attack }), ""), "");
  assert.equal(helpers.stanceClassFor(attack), "");
  assert.equal(
    helpers.parseStance(JSON.stringify({ stance: "看多" }), ""),
    "看多",
  );
  assert.match(discussion, /\$\{esc\(stance\)\}<\/span>/);
});
