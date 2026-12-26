"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const frozenFacts = {quote:{source:"vendor",price:10},history:{source:"vendor",count:80}};
let providerModule;
try {
  providerModule = require("../lib/ai-provider");
} catch {}
const result = {
  summary: "根据来源快照观察",
  recommendation: "OBSERVE",
  confidence: 55,
  bullCase: ["价格有支撑"],
  bearCase: ["盘后数据不适合执行"],
  invalidation: ["下一交易日重新验证"],
  citations: ["quote", "history"],
};
async function upstream(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
test("AI provider parses a real HTTP responses envelope without exposing credentials", async () => {
  assert.ok(providerModule, "AI Provider module must exist");
  let received;
  const secret = "test-private-key-never-return";
  const api = await upstream(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    received = {
      auth: req.headers.authorization,
      path: req.url,
      body: JSON.parse(text),
    };
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        id: "resp_test",
        model: "test-model",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: JSON.stringify(result) }],
          },
        ],
        usage: { input_tokens: 30, output_tokens: 70, total_tokens: 100 },
      }),
    );
  });
  try {
    const client = providerModule.createAiProvider({
      config: {
        enabled: true,
        baseUrl: api.url,
        apiKey: secret,
        model: "test-model",
        protocol: "responses",
      },
    });
    assert.equal(client.status().verified, false);
    const response = await client.analyze(
      { quote: { source: "test" }, history: { asOf: "2026-11-17" } },
      "检查风险",
    );
    assert.equal(response.analysis.recommendation, "OBSERVE");
    assert.equal(client.status().verified, true);
    assert.equal(received.path, "/v1/responses");
    assert.equal(received.auth, "Bearer " + secret);
    assert.equal(received.body.store, false);
    assert.equal(JSON.stringify(client.status()).includes(secret), false);
    assert.equal(JSON.stringify(response).includes(secret), false);
  } finally {
    await api.close();
  }
});
test("upstream rate limit is explicit, is not retried, and cannot produce a fabricated analysis", async () => {
  assert.ok(providerModule, "AI Provider module must exist");
  let requests = 0;
  const api = await upstream((req, res) => {
    requests++;
    res.statusCode = 429;
    res.setHeader("Retry-After", "60");
    res.end(JSON.stringify({ error: { message: "provider rate limited" } }));
  });
  try {
    const client = providerModule.createAiProvider({
      config: {
        enabled: true,
        baseUrl: api.url,
        apiKey: "private",
        model: "test-model",
        protocol: "responses",
      },
    });
    await assert.rejects(
      () => client.analyze(frozenFacts, "question"),
      (error) => error.code === "AI_RATE_LIMITED",
    );
    await assert.rejects(
      () => client.analyze(frozenFacts, "question"),
      (error) => error.code === "AI_RATE_LIMITED",
    );
    assert.equal(requests, 1);
    assert.equal(client.status().verified, false);
    assert.equal(client.status().lastError.code, "AI_RATE_LIMITED");
  } finally {
    await api.close();
  }
});
test("HTTP-date Retry-After is respected without early retries", async () => {
  const at = 1900000000000;
  let count = 0;
  const server = await upstream((req, res) => {
    count++;
    res.statusCode = 429;
    res.setHeader("Retry-After", new Date(at + 300000).toUTCString());
    res.end("{}");
  });
  try {
    const client = providerModule.createAiProvider({
      now: () => at,
      config: {
        enabled: true,
        baseUrl: server.url,
        apiKey: "private",
        model: "test-model",
        protocol: "responses",
      },
    });
    await assert.rejects(
      () => client.analyze(frozenFacts, "q"),
      (error) => error.code === "AI_RATE_LIMITED",
    );
    assert.equal(client.status().retryAt, at + 300000);
    await assert.rejects(
      () => client.analyze(frozenFacts, "q"),
      (error) => error.code === "AI_RATE_LIMITED",
    );
    assert.equal(count, 1);
  } finally {
    await server.close();
  }
});
test("unconfigured AI refuses generation and never falls back to mock content", async () => {
  assert.ok(providerModule, "AI Provider module must exist");
  let requests = 0;
  const client = providerModule.createAiProvider({
    config: { enabled: false },
    fetch: () => {
      requests++;
    },
  });
  await assert.rejects(
    () => client.analyze({}, "q"),
    (error) => error.code === "AI_NOT_CONFIGURED",
  );
  assert.equal(requests, 0);
});
test("billing and generation provenance are explicitly unknown unless actually reported", async () => {
  let extra = {};
  const client = providerModule.createAiProvider({
    now: () => 1900000000000,
    config: { enabled: true, baseUrl: 'https://fixture.invalid', apiKey:'fixture-key', model:'requested' },
    fetch: async () => Response.json({choices:[{message:{content:JSON.stringify(result)}}],...extra}),
  });
  const first = await client.analyze(frozenFacts,'test');
  assert.equal(first.usage,null);assert.equal(first.cost,null);assert.equal(first.reportedModel,null);
  assert.equal(first.generatedAtSource,'local-completion');
  extra = {model:'vendor-model',created:1800000000,usage:{completion_tokens:0,prompt_tokens:30,cost:0.003,currency:'USD'}};
  const second = await client.analyze(frozenFacts,'test');
  assert.deepEqual(second.usage,{inputTokens:30,outputTokens:0,totalTokens:null});
  assert.deepEqual(second.cost,{amount:0.003,currency:'USD'});
  assert.equal(second.reportedModel,'vendor-model');assert.equal(second.generatedAt,1800000000000);
  assert.equal(second.generatedAtSource,'provider');
});
test("malformed or execution-shaped model output is rejected rather than executed", async () => {
  assert.ok(providerModule, "AI Provider module must exist");
  const api = await upstream((req, res) =>
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                ...result,
                confirmationToken: "not-allowed",
                order: { side: "BUY" },
              }),
            },
          },
        ],
      }),
    ),
  );
  try {
    const client = providerModule.createAiProvider({
      config: {
        enabled: true,
        baseUrl: api.url,
        apiKey: "private",
        model: "test-model",
        protocol: "chat-completions",
      },
    });
    await assert.rejects(
      () => client.analyze(frozenFacts, "q"),
      (error) => error.code === "AI_INVALID_RESPONSE",
    );
    assert.equal(client.status().verified, false);
  } finally {
    await api.close();
  }
});
test("the actual request spells out its frozen citation catalog; a vendor name or absent source cannot become evidence", async () => {
  let calls=0, reference="vendor", message;
  const client=providerModule.createAiProvider({
    config:{enabled:true,baseUrl:"https://fixture.invalid",apiKey:"fixture-key",model:"requested"},
    fetch:async (_url,opts)=>{
      calls++;
      message=JSON.parse(opts.body).messages;
      return Response.json({choices:[{message:{content:JSON.stringify({...result,citations:[reference]})}}]});
    },
  });
  await assert.rejects(client.analyze({}, "empty"), {code:"AI_CONTEXT_UNAVAILABLE"});
  assert.equal(calls,0);
  const quoteOnly={quote:frozenFacts.quote,history:null};
  for (reference of ["vendor","facts.quote","history","QUOTE"]) {
    await assert.rejects(client.analyze(quoteOnly, "only this snapshot"),
      {code:"AI_INVALID_RESPONSE",validationReason:"citation_not_in_snapshot"});
  }
  assert.equal(calls,4);
  assert.equal(client.status().verified,false);
  assert.deepEqual(JSON.parse(message[1].content).citationCatalog,["quote"]);
  assert.match(message[0].content,/"citations":\["quote"\]/);
  reference="quote";
  assert.deepEqual((await client.analyze(quoteOnly,"research")).analysis.citations,["quote"]);
  assert.equal(calls,5);
});
test("recursive JSON sanitization masks both configured secrets and credential settings", () => {
  assert.ok(providerModule, "AI Provider module must exist");
  const redact = providerModule.createSecretRedactor(["local-secret-value"]);
  const safe = redact({
    settings: { brainApiKey: "private", finnhubApiKey: "another" },
    nested: ["upstream echoed local-secret-value"],
    csrfToken: "session-proof",
  });
  assert.equal(safe.settings.brainApiKey, "[REDACTED]");
  assert.equal(safe.settings.finnhubApiKey, "[REDACTED]");
  assert.equal(safe.nested[0].includes("local-secret-value"), false);
  assert.equal(safe.csrfToken, "session-proof");
});
test("compatibility settings preserve an existing credential when a redacted placeholder is submitted", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../legacy-server.js"),
    "utf8",
  );
  const block = source.match(
    /function mergeOpenClawSettingsInput[\s\S]*?(?=function getOpenClawTdxBlockPathCandidates)/,
  )?.[0];
  assert.ok(block);
  const merge = vm.runInNewContext(block + ";mergeOpenClawSettingsInput");
  assert.equal(
    merge({ brainApiKey: "mock-input" }, { brainApiKey: "[REDACTED]" })
      .brainApiKey,
    "mock-input",
  );
});

test('Astra check is not inference; only an exact, complete Responses result verifies the provider', async()=>{
  const config={enabled:true,apiKey:require('node:crypto').randomUUID(),baseUrl:'https://responses.example.invalid/v1',protocol:'responses',model:'your-responses-model'};
  const good={model:config.model,status:'completed',output:[{type:'message',role:'assistant',status:'completed',
    content:[{type:'output_text',text:JSON.stringify(result)}]}]};
  let reply=good;
  const calls=[];
  const ai=providerModule.createAiProvider({config,fetch:async(url,o)=>{
    calls.push({url,o});
    return Response.json(o.method==='GET'?{data:[{id:config.model}]}:reply);
  }});
  const listed=await ai.listModels();
  assert.equal(listed.verified,false);
  assert.ok(listed.availableModels.includes(config.model));
  const submit=()=>ai.analyze(frozenFacts,'核对来源');
  assert.equal((await submit()).reportedModel,config.model);
  assert.ok(ai.status().verified);
  assert.equal(calls[1].url,config.baseUrl+'/responses');
  assert.equal(JSON.parse(calls[1].o.body).store,false);
  for (const mismatch of [null,'different-fixture-model','other']) {
    reply={...good,model:mismatch};
    await assert.rejects(submit(),e=>e.code==='AI_MODEL_MISMATCH');
    assert.equal(ai.status().verified,false);
  }
  reply={...good,status:'incomplete'};
  await assert.rejects(submit(),e=>e.code==='AI_INVALID_RESPONSE');
  assert.equal(calls.length,6);
  assert.ok(!JSON.stringify(ai.status()).includes(config.apiKey));
});

test('an Astra host or model alone can never opt into the generic analysis transport',async()=>{
  const { ASTRA }=require('../lib/astra-responses');
  let calls=0;
  for(const change of [{baseUrl:'https://untrusted.invalid/v1'},{model:'different-fixture-model'},
    {protocol:'chat-completions'},{baseUrl:ASTRA.baseUrl+'/'},{baseUrl:ASTRA.baseUrl+'/../v1'}]){
    const config={...ASTRA,...change,apiKey:require('node:crypto').randomUUID()};
    const provider=providerModule.createAiProvider({config,fetch:async()=>{calls++;return Response.json({});}});
    assert.equal(provider.status().configured,false);
    await assert.rejects(provider.analyze(frozenFacts,'观察'),e=>e.code==='AI_NOT_CONFIGURED');
    await assert.rejects(provider.listModels(),e=>e.code==='AI_NOT_CONFIGURED');
  }
  assert.equal(calls,0);
});

test('model membership is checked across the complete directory, before limiting the UI preview',async()=>{
  const {ASTRA}=require('../lib/astra-responses');
  const data=Array.from({length:100},(_,i)=>({id:'other-'+i}));
  const client=providerModule.createAiProvider({config:{...ASTRA,apiKey:require('node:crypto').randomUUID()},
    fetch:async()=>Response.json({data})});
  assert.equal(client.status().configuredModelListed,null);
  data.push({id:ASTRA.model});
  const status=await client.listModels();
  assert.equal(status.availableModels.length,100);
  assert.equal(status.configuredModelListed,true);
  assert.equal(status.verified,false);
  data.pop();
  assert.equal((await client.listModels()).configuredModelListed,false);
});
