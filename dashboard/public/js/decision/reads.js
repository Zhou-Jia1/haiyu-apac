(() => {
  "use strict";

  // Opening a workspace must not sync providers, value a paper account, or scan the queue.
  // Live and demo data are never interchangeable, even for the same ticker.
  async function quote(item, dataMode, api) {
    const query = new URLSearchParams({mode:item.mode, symbol:item.symbol});
    const matches = value => value?.mode === item.mode && value?.symbol === item.symbol &&
      (!item.currency || item.currency === value.currency);
    if (dataMode === "demo") {
      const sample = await api("/api/research/quote?" + query);
      if (!matches(sample) || sample.quality !== "DEMO")
        throw Error("演示行情与当前标的或数据模式不一致。");
      return sample;
    }
    if (dataMode !== "live") throw Error("无法确认行情模式。");
    const data = await api("/api/market-data/detail?" + query);
    if (!matches(data.instrument) || data.dataMode !== "live")
      throw Error("本机快照与当前标的或数据模式不一致。");
    const saved = data.quote;
    return {...data.instrument, price:saved?.price ?? null, quality:saved?.freshness || "UNAVAILABLE",
      capturedAt:saved?.capturedAt, source:saved?.source, changePct:null, history:data.history};
  }

  function queueFor(mode, event) {
    if (!Array.isArray(event?.items))
      return {unavailable:true, items:[], counts:{open:"—", p0:"—", snoozed:"—"}};
    const items = event.items.filter(item => item && (mode === "fusion" || item.mode === mode) &&
      !["RESOLVED","SUPERSEDED"].includes(item.status));
    return {items, asOf:event.serverTime, counts:{
      open:items.filter(item => item.status === "OPEN").length,
      p0:items.filter(item => item.priority === 0).length,
      snoozed:items.filter(item => item.status === "SNOOZED").length,
    }};
  }

  const reads = Object.freeze({quote, queueFor});
  if (typeof module !== "undefined" && module.exports) module.exports = reads;
  if (typeof window !== "undefined") window.DecisionReads = reads;
})();
