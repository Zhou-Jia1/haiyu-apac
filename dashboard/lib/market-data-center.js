'use strict';
const { performance } = require('node:perf_hooks');
const { resolveStock } = require('./market-data-source');

// Fixed public messages: never persist or return raw provider/SQLite errors.
const errors = Object.freeze({
  INVALID_ARGUMENT: [400, '请检查市场、证券代码及筛选参数。'],
  INVALID_INSTRUMENT: [422, '行情源未找到该股票；请核对市场和代码。'],
  INSTRUMENT_NOT_FOUND: [404, '该股票不在本地目录中，请先验证并加入。'],
  IDENTITY_MISMATCH: [502, '行情源返回的证券、品种或币种不符，已拒绝更新。'],
  QUOTE_UNTRUSTED: [502, '报价价格或原始时间无效，已保留原快照。'],
  INVALID_QUOTE: [502, '报价校验未通过，已保留原快照。'],
  HISTORY_INVALID: [502, '日线批次校验失败，已保留原快照。'],
  INVALID_HISTORY: [502, '日线批次校验失败，已保留原快照。'],
  OUTDATED_QUOTE: [409, '返回的报价早于已保存记录或同一时间价格冲突，未覆盖。'],
  RATE_LIMITED: [429, '行情源限流，请稍后手动重试。'],
  CENTER_BUSY: [429, '数据中心同步繁忙，请稍后手动重试。'],
  PROVIDER_TIMEOUT: [504, '行情源请求超时，请稍后手动重试。'],
  PROVIDER_UNAVAILABLE: [502, '行情源暂不可用，请检查网络后手动重试。'],
  IDEMPOTENCY_CONFLICT: [409, '此操作标识已用于其他请求，请重新发起操作。'],
  DATA_MODE_MISMATCH: [409, '研究库模式不匹配，已拒绝读写。'],
  STORAGE_ERROR: [503, '研究库无法读写，请检查数据目录权限和磁盘空间。'],
  CENTER_DISABLED: [404, '数据中心已关闭，原行情入口仍可使用。'],
  CENTER_CLOSING: [503, '系统正在关闭，不再接受同步请求。'],
});
function responseFor(code) {
  if (!Object.hasOwn(errors, code)) code = 'STORAGE_ERROR';
  const [status,message] = errors[code];
  return {status, body:{ok:false,error:{code,message}}};
}
function fail(code) { throw Object.assign(new Error(responseFor(code).body.error.message),{code}); }
function identify(mode,symbol) {
  if (typeof mode !== 'string' || typeof symbol !== 'string' || !symbol || symbol.length > 32) fail('INVALID_ARGUMENT');
  return resolveStock(mode,symbol);
}
function createMarketDataCenter({store, market, now = Date.now, atomic, dataMode}) {
  const flights = new Map(), keys = new Map();
  const metrics = { upstreamRequests:0, coalescedRequests:0, upstreamWaitMs:0 };
  let closing = false;
  const status = () => ({enabled:true,dataMode,metrics:{...metrics,inFlight:flights.size}});
  function detail(mode,symbol) {
    const result = store.detail(identify(mode,symbol).id);
    if (!result) fail('INSTRUMENT_NOT_FOUND');
    return result;
  }
  // The receipt represents the write outcome, not a frozen copy of every bar.
  // On replay present today's local view, without performing the write again.
  function present(receipt) {
    if (!receipt.body.ok) return receipt;
    return {status:receipt.status,body:{ok:true,data:store.detail(receipt.body.instrumentId)}};
  }
  function saveReceipts(work, receipt) {
    for (const [key,fingerprint] of work.keys) store.remember(key,fingerprint,receipt);
    return receipt;
  }
  async function execute(work) {
    const {instrument, kind} = work;
    const start = performance.now();
    if (dataMode === 'live') metrics.upstreamRequests++;
    let payload, sourceError;
    try {
      payload = kind === 'quote' ? await market.researchQuote(instrument) : await market.researchHistory(instrument);
    } catch (error) {
      // The shared provider gate can refuse local admission after the
      // per-store check. No transport was dispatched; do not poison today's
      // idempotency key or mark previously verified prices as failed.
      if (error?.code === 'CENTER_BUSY' || error?.code === 'CENTER_CLOSING') {
        if (dataMode === 'live') metrics.upstreamRequests--;
        return responseFor(error.code);
      }
      sourceError = responseFor(Object.hasOwn(errors,error?.code) ? error.code : 'PROVIDER_UNAVAILABLE');
    } finally { if (dataMode === 'live') metrics.upstreamWaitMs += Math.round(performance.now() - start); }
    const at = now();
    const failure = receipt => {
      try {
        return atomic(() => {
          store.recordFailure(instrument,kind,receipt.body.error,at);
          return saveReceipts(work,receipt);
        });
      } catch {
        const unavailable = responseFor('STORAGE_ERROR');
        // Recording the short receipt may itself have failed. A writable
        // attempts table can still tell readers that today's sync failed.
        try { store.recordFailure(instrument,kind,unavailable.body.error,at); } catch { /* disk unavailable */ }
        return unavailable;
      }
    };
    if (sourceError) return failure(sourceError);
    try {
      return atomic(() => {
        if (kind === 'quote') store.saveQuote(instrument,payload,at,{allowInsert:work.allowInsert});
        else store.saveHistory(instrument,payload,at);
        return saveReceipts(work,{status:200,body:{ok:true,instrumentId:instrument.id}});
      });
    } catch (error) {
      const receipt = responseFor(error?.code);
      return failure(receipt);
    }
  }
  async function mutate(action, input, key) {
    if (closing) fail('CENTER_CLOSING');
    const instrument = identify(input.mode,input.symbol);
    const kind = action === 'verify' ? 'quote' : input.kind;
    if (!['quote','history'].includes(kind)) fail('INVALID_ARGUMENT');
    const fingerprint = JSON.stringify([dataMode,action,instrument.id,kind]);
    const saved = store.replay(key,fingerprint);
    if (saved) return present(saved);
    const existing = keys.get(key);
    if (existing && existing.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT');
    if (existing) return present(await existing.work.promise);
    if (action !== 'verify' && !store.detail(instrument.id)) fail('INSTRUMENT_NOT_FOUND');
    const flightId = JSON.stringify([instrument.id,kind]);
    let work = flights.get(flightId);
    if ((!work && flights.size >= 2) || keys.size >= 128) fail('CENTER_BUSY');
    if (work) metrics.coalescedRequests++;
    else {
      work = {instrument,kind,keys:new Map(),allowInsert:false};
      flights.set(flightId,work);
      work.promise = Promise.resolve().then(() => execute(work)).finally(() => {
        flights.delete(flightId);
        for (const id of work.keys.keys()) keys.delete(id);
      });
    }
    if (action === 'verify') work.allowInsert = true;
    work.keys.set(key,fingerprint);
    keys.set(key,{work,fingerprint});
    return present(await work.promise);
  }
  async function drain() {
    closing = true;
    await Promise.allSettled([...flights.values()].map(work => work.promise));
  }
  return {list:store.list, detail, mutate, status, drain};
}
module.exports = {createMarketDataCenter,responseFor};
