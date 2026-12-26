'use strict';

const crypto = require('crypto');

const VALID_MODES = new Set(['cn', 'hk', 'jp', 'kr', 'fusion']);
const STATUS_BY_CODE = {
  INVALID_ARGUMENT: 400,
  CONFIRMATION_REQUIRED: 409,
  CONFIRMATION_EXPIRED: 409,
  IDEMPOTENCY_CONFLICT: 409,
  VERSION_CONFLICT: 409,
  QUOTE_STALE: 422,
  QUOTE_UNTRUSTED: 422,
  FX_RATE_MISSING: 422,
  FX_RATE_STALE: 422,
  FEE_MODEL_UNAVAILABLE: 422,
  CASH_NOT_ENOUGH: 409,
  POSITION_NOT_ENOUGH: 409,
  BINDING_MISMATCH: 422,
  DECISION_BINDING_UNAVAILABLE: 503,
  ACCOUNT_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  DATA_INTEGRITY_ERROR: 500
};

function routeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  if (!VALID_MODES.has(mode)) throw routeError('INVALID_ARGUMENT', 'mode must be cn, hk, jp, kr, or fusion');
  return mode;
}

function parseProviderTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000);
  }
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^\d{10,13}$/.test(raw)) {
    const numeric = Number(raw);
    return raw.length <= 10 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function etagFor(summary) {
  return `W/"${summary.accountEntityId}:${summary.version}"`;
}

function parseIfMatch(value) {
  const match = String(value || '').trim().match(/^(?:W\/)?"([^"\s]+):(\d+)"$/);
  if (!match) return null;
  return { accountId: match[1], version: Number(match[2]) };
}

function sendError(res, error, meta = {}) {
  const code = String(error?.code || 'INTERNAL_ERROR');
  const requestId = crypto.randomUUID();
  const status = STATUS_BY_CODE[code] || 500;
  if (status >= 500) console.error(`[paper:${requestId}]`, error?.stack || error);
  return res.status(status).json({
    ok: false,
    error: {
      code,
      message: status >= 500 ? 'paper trading internal error' : String(error?.message || 'paper trading failed').slice(0, 500),
      retryable: false,
      requestId,
      ...(meta.outcomeUnknown ? {
        outcomeUnknown: true,
        clientOrderId: meta.clientOrderId || null,
        reconcilePath: meta.clientOrderId && meta.mode
          ? `/api/paper/orders/by-client-id/${encodeURIComponent(meta.clientOrderId)}?mode=${encodeURIComponent(meta.mode)}`
          : null
      } : {})
    }
  });
}

function defaultInstrument(mode) {
  const market = mode === 'fusion' ? 'CN' : mode.toUpperCase();
  return {
    market,
    tradeCurrency: { CN: 'CNY', HK: 'HKD', JP: 'JPY', KR: 'KRW' }[market] || 'CNY',
    lotSize: { CN: 100, HK: 100, JP: 100, KR: 1 }[market] || 1,
    tickSize: { CN: 0.01, HK: 0.001, JP: 1, KR: 1 }[market] || 0.001,
    ruleSource: 'research-default-v1'
  };
}

const MARKET_BY_MODE = Object.freeze({ cn: 'CN', hk: 'HK', jp: 'JP', kr: 'KR' });
const CURRENCY_BY_MARKET = Object.freeze({ CN: 'CNY', HK: 'HKD', JP: 'JPY', KR: 'KRW' });

function inferMarketFromSymbol(value) {
  const symbol = String(value || '').trim().toUpperCase();
  if (!symbol) return null;
  if (/\.HK$/.test(symbol)) return 'HK';
  if (/\.T$/.test(symbol)) return 'JP';
  if (/\.(?:KS|KQ)$/.test(symbol)) return 'KR';
  if (/\.(?:SS|SZ|SH)$/.test(symbol) || /^(?:SH|SZ)[:.]?\d{6}$/.test(symbol)) return 'CN';
  return null;
}

function inferMarketFromExchange(value) {
  const exchange = String(value || '').trim().toUpperCase();
  if (!exchange) return null;
  if (/^(?:HK|HKG|HKEX|HKQ)$/.test(exchange) || /HONG\s*KONG/.test(exchange)) return 'HK';
  if (/^(?:JP|JPX|TYO|TSE|OSA)$/.test(exchange) || /TOKYO|OSAKA/.test(exchange)) return 'JP';
  if (/^(?:KR|KSC|KOE|KOSPI|KOSDAQ|KRX)$/.test(exchange) || /KOREA|SEOUL/.test(exchange)) return 'KR';
  if (/^(?:CN|SSE|SZSE|SHH|SHZ)$/.test(exchange) || /SHANGHAI|SHENZHEN/.test(exchange)) return 'CN';
  return null;
}

function canonicalSymbol(value, market) {
  let symbol = String(value || '').trim().toUpperCase();
  if (market === 'CN') symbol = symbol.replace(/^(?:SH|SZ)[:.]?/, '').replace(/\.(?:SS|SZ|SH)$/, '');
  if (market === 'HK') symbol = symbol.replace(/\.HK$/, '');
  if (market === 'JP') symbol = symbol.replace(/\.T$/, '');
  if (market === 'KR') symbol = symbol.replace(/\.(?:KS|KQ)$/, '');
  return /^\d+$/.test(symbol) ? String(BigInt(symbol)) : symbol;
}

function assertSymbolMatchesMode(mode, symbol) {
  const requestedMarket = MARKET_BY_MODE[mode] || null;
  const explicitMarket = inferMarketFromSymbol(symbol);
  if (requestedMarket && explicitMarket && requestedMarket !== explicitMarket) {
    throw routeError('QUOTE_UNTRUSTED', `symbol belongs to ${explicitMarket}, not ${requestedMarket}`);
  }
}

function assertTrustedQuote({ mode, symbol, quote, instrument }) {
  const providerCurrency = String(quote?.currency || '').trim().toUpperCase();
  const providerSymbol = String(quote?.providerSymbol ?? quote?.provider_symbol ?? '').trim().toUpperCase();
  const declaredMarket = String(quote?.market || '').trim().toUpperCase();
  const symbolMarket = inferMarketFromSymbol(providerSymbol);
  const exchangeMarket = inferMarketFromExchange(quote?.exchange);
  const providerMarket = /^(?:CN|HK|JP|KR)$/.test(declaredMarket)
    ? declaredMarket
    : (symbolMarket || exchangeMarket);
  const evidence = [providerMarket, symbolMarket, exchangeMarket].filter(Boolean);
  if (!providerCurrency || !providerSymbol || !providerMarket) {
    throw routeError('QUOTE_UNTRUSTED', 'quote provider metadata is incomplete');
  }
  if (new Set(evidence).size > 1) {
    throw routeError('QUOTE_UNTRUSTED', 'quote provider market metadata is inconsistent');
  }
  if (providerMarket !== instrument.market || providerCurrency !== instrument.tradeCurrency) {
    throw routeError('QUOTE_UNTRUSTED', 'quote market or currency does not match the instrument');
  }
  if (CURRENCY_BY_MARKET[providerMarket] !== providerCurrency) {
    throw routeError('QUOTE_UNTRUSTED', 'quote currency does not match the provider market');
  }
  if (canonicalSymbol(symbol, providerMarket) !== canonicalSymbol(providerSymbol, providerMarket)) {
    throw routeError('QUOTE_UNTRUSTED', 'quote provider returned a different symbol');
  }
  assertSymbolMatchesMode(mode, symbol);
  return { providerCurrency, providerSymbol, providerMarket };
}

function normalizeInstrument(mode, symbol, quote, instrumentProvider) {
  const supplied = typeof instrumentProvider === 'function'
    ? instrumentProvider(mode, symbol, quote)
    : defaultInstrument(mode);
  const instrument = supplied && typeof supplied === 'object'
    ? { ...defaultInstrument(mode), ...supplied }
    : { ...defaultInstrument(mode), lotSize: Number(supplied || defaultInstrument(mode).lotSize) };
  instrument.market = String(instrument.market || '').trim().toUpperCase();
  instrument.tradeCurrency = String(instrument.tradeCurrency || '').trim().toUpperCase();
  if (!/^(CN|HK|JP|KR)$/.test(instrument.market)) throw routeError('INVALID_ARGUMENT', 'instrument market is unsupported');
  if (!/^[A-Z]{3}$/.test(instrument.tradeCurrency)) throw routeError('INVALID_ARGUMENT', 'instrument currency is invalid');
  return instrument;
}

function requireClientOrderId(req) {
  const value = String(req.headers['idempotency-key'] || req.body?.clientOrderId || '').trim();
  if (value.length < 8 || value.length > 128 || !/^[\x21-\x7E]+$/.test(value)) {
    throw routeError('INVALID_ARGUMENT', 'Idempotency-Key must be 8-128 visible ASCII characters');
  }
  return value;
}

// Time: O(1) provider calls; Space: O(1).
// This is the only route-level adapter allowed to turn provider data into a Paper order input.
async function buildTrustedPaperOrderInput(context = {}) {
  const {
    mode: rawMode,
    symbol: rawSymbol,
    side: rawSide,
    budget: rawBudget,
    shares: rawShares,
    clientOrderId: rawClientOrderId,
    note,
    paperTrading,
    quoteProvider,
    fxProvider,
    instrumentProvider,
    initialCashProvider
  } = context;
  if (!paperTrading || typeof quoteProvider !== 'function') {
    throw routeError('INVALID_ARGUMENT', 'paperTrading and quoteProvider are required');
  }
  const resolvedMode = normalizeMode(rawMode || 'fusion');
  const symbol = String(rawSymbol || '').trim().toUpperCase();
  const clientOrderId = String(rawClientOrderId || '').trim();
  const side = String(rawSide || '').trim().toUpperCase();
  const budget = Number(rawBudget || 0);
  const shares = Number(rawShares || 0);
  if (!/^[A-Z0-9._:-]{1,32}$/.test(symbol)) throw routeError('INVALID_ARGUMENT', 'invalid symbol');
  if (clientOrderId.length < 8 || clientOrderId.length > 128 || !/^[\x21-\x7E]+$/.test(clientOrderId)) {
    throw routeError('INVALID_ARGUMENT', 'clientOrderId must be 8-128 visible ASCII characters');
  }
  if (!['BUY', 'SELL'].includes(side)) throw routeError('INVALID_ARGUMENT', 'side must be BUY or SELL');
  if (!Number.isFinite(budget) || budget < 0 || budget > Number.MAX_SAFE_INTEGER / 1_000_000) {
    throw routeError('INVALID_ARGUMENT', 'budget is invalid');
  }
  if (!Number.isSafeInteger(shares) || shares < 0 || shares > 1_000_000_000) {
    throw routeError('INVALID_ARGUMENT', 'shares is invalid');
  }
  if (side === 'BUY' && (!(budget > 0) || !Number.isFinite(budget)) && shares <= 0) {
    throw routeError('INVALID_ARGUMENT', 'budget or shares must be positive');
  }
  if (side === 'SELL' && shares <= 0) throw routeError('INVALID_ARGUMENT', 'shares must be a positive integer');
  assertSymbolMatchesMode(resolvedMode, symbol);

  const quote = await quoteProvider(resolvedMode, symbol);
  const capturedAt = parseProviderTimestamp(quote?.capturedAt);
  if (!capturedAt || quote?.stale) throw routeError('QUOTE_STALE', 'quote is stale or missing a provider timestamp');
  const instrument = normalizeInstrument(resolvedMode, symbol, quote, instrumentProvider);
  const trustedQuote = assertTrustedQuote({ mode: resolvedMode, symbol, quote, instrument });
  const accountId = `market-hub:${resolvedMode}`;
  const existing = paperTrading.getSummary(accountId);
  const baseCurrency = existing?.baseCurrency || 'CNY';
  let fxQuote;
  if (instrument.tradeCurrency !== baseCurrency) {
    if (typeof fxProvider !== 'function') throw routeError('FX_RATE_MISSING', 'FX provider is unavailable');
    const fx = await fxProvider(instrument.tradeCurrency, baseCurrency);
    const providerFrom = String(fx?.from ?? fx?.fromCurrency ?? fx?.from_currency ?? '').toUpperCase();
    const providerTo = String(fx?.to ?? fx?.toCurrency ?? fx?.to_currency ?? '').toUpperCase();
    if (providerFrom !== instrument.tradeCurrency || providerTo !== baseCurrency) {
      throw routeError('FX_RATE_MISSING', 'FX provider returned the wrong currency pair');
    }
    const fxCapturedAt = parseProviderTimestamp(fx?.capturedAt ?? fx?.captured_at ?? fx?.timestamp);
    if (!fxCapturedAt) throw routeError('FX_RATE_MISSING', 'FX quote is missing a provider timestamp');
    fxQuote = {
      from: instrument.tradeCurrency,
      to: baseCurrency,
      rate: fx?.rate,
      capturedAt: fxCapturedAt,
      source: fx?.source || fx?.provider || 'bridge-fx'
    };
  }
  return {
    accountId,
    initialCash: typeof initialCashProvider === 'function' ? initialCashProvider(resolvedMode) : 100000,
    currency: baseCurrency,
    clientOrderId,
    market: instrument.market,
    symbol,
    side,
    budget: budget > 0 ? budget : undefined,
    shares,
    lotSize: instrument.lotSize,
    tickSize: instrument.tickSize,
    tradeCurrency: instrument.tradeCurrency,
    note,
    quote: {
      price: quote?.price,
      currency: trustedQuote.providerCurrency,
      source: quote?.provider || quote?.source || 'market-hub',
      providerSymbol: trustedQuote.providerSymbol,
      capturedAt
    },
    fxQuote
  };
}

// Time: O(p) provider requests with bounded fan-out; Space: O(p), where p is open positions.
async function collectValuationInputs({ summary, mode, quoteProvider, fxProvider }) {
  const quoteResults = await Promise.allSettled(summary.positions.map(async (position) => {
    const quote = await quoteProvider(mode, position.symbol);
    const capturedAt = parseProviderTimestamp(quote?.capturedAt);
    if (!capturedAt) throw routeError('QUOTE_STALE', `provider timestamp missing for ${position.symbol}`);
    const trusted = assertTrustedQuote({
      mode,
      symbol: position.symbol,
      quote,
      instrument: { market: position.market, tradeCurrency: position.tradeCurrency }
    });
    return {
      market: position.market,
      symbol: position.symbol,
      price: quote?.price,
      currency: trusted.providerCurrency,
      capturedAt,
      source: quote?.provider || quote?.source || 'market-hub'
    };
  }));
  const quotes = quoteResults.filter((item) => item.status === 'fulfilled').map((item) => item.value);
  const pairs = [...new Set(summary.positions
    .filter((position) => position.tradeCurrency && position.tradeCurrency !== summary.baseCurrency)
    .map((position) => `${position.tradeCurrency}:${summary.baseCurrency}`))];
  const fxResults = await Promise.allSettled(pairs.map(async (pair) => {
    if (typeof fxProvider !== 'function') throw routeError('FX_RATE_MISSING', `FX provider unavailable for ${pair}`);
    const [from, to] = pair.split(':');
    const fx = await fxProvider(from, to);
    const providerFrom = String(fx?.from ?? fx?.fromCurrency ?? fx?.from_currency ?? '').toUpperCase();
    const providerTo = String(fx?.to ?? fx?.toCurrency ?? fx?.to_currency ?? '').toUpperCase();
    if (providerFrom !== from || providerTo !== to) throw routeError('FX_RATE_MISSING', `FX provider pair mismatch for ${pair}`);
    const capturedAt = parseProviderTimestamp(fx?.capturedAt ?? fx?.captured_at ?? fx?.timestamp);
    if (!capturedAt) throw routeError('FX_RATE_MISSING', `provider timestamp missing for ${pair}`);
    return { from, to, rate: fx?.rate, capturedAt, source: fx?.source || fx?.provider || 'bridge-fx' };
  }));
  const fxQuotes = fxResults.filter((item) => item.status === 'fulfilled').map((item) => item.value);
  return { quotes, fxQuotes };
}

function registerPaperTradingRoutes(app, context = {}) {
  const {
    paperTrading,
    quoteProvider,
    fxProvider,
    instrumentProvider,
    initialCashProvider
  } = context;
  if (!paperTrading || typeof quoteProvider !== 'function') {
    throw new Error('paper routes require paperTrading and quoteProvider');
  }

  app.post('/api/paper/orders/preview', async (req, res) => {
    try {
      const clientOrderId = requireClientOrderId(req);
      const orderInput = await buildTrustedPaperOrderInput({
        mode: req.body?.mode,
        symbol: req.body?.symbol,
        side: req.body?.side,
        budget: req.body?.budget,
        shares: req.body?.shares,
        clientOrderId,
        note: req.body?.note,
        paperTrading,
        quoteProvider,
        fxProvider,
        instrumentProvider,
        initialCashProvider
      });
      const preview = paperTrading.previewOrder(orderInput);
      return res.json({ ok: true, data: preview });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post('/api/paper/orders/confirm', (req, res) => {
    let committedOrder = null;
    try {
      const expectedAccountVersion = Number(req.body?.expectedAccountVersion);
      if (!Number.isSafeInteger(expectedAccountVersion) || expectedAccountVersion < 0) {
        throw routeError('INVALID_ARGUMENT', 'expectedAccountVersion is required');
      }
      const order = paperTrading.confirmOrder({
        confirmationToken: req.body?.confirmationToken,
        expectedAccountVersion
      });
      committedOrder = order;
      return res.json({ ok: true, data: { order } });
    } catch (error) {
      return sendError(res, error, {
        outcomeUnknown: !!committedOrder,
        clientOrderId: committedOrder?.clientOrderId,
        mode: String(committedOrder?.accountId || '').split(':').pop()
      });
    }
  });

  app.get('/api/paper/orders/by-client-id/:clientOrderId', (req, res) => {
    try {
      const mode = normalizeMode(req.query?.mode || 'fusion');
      const order = paperTrading.getOrderByClientId(`market-hub:${mode}`, req.params.clientOrderId);
      if (!order) throw routeError('ORDER_NOT_FOUND', 'paper order not found');
      return res.json({ ok: true, data: { order } });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.get('/api/paper/accounts/:mode', (req, res) => {
    try {
      const mode = normalizeMode(req.params.mode);
      const summary = paperTrading.getSummary(`market-hub:${mode}`);
      if (!summary) throw routeError('ACCOUNT_NOT_FOUND', 'paper account not found');
      res.setHeader('ETag', etagFor(summary));
      return res.json({ ok: true, data: { summary } });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post('/api/paper/accounts/:mode/valuations', async (req, res) => {
    try {
      const mode = normalizeMode(req.params.mode);
      const accountId = `market-hub:${mode}`;
      const summary = paperTrading.getSummary(accountId);
      if (!summary) throw routeError('ACCOUNT_NOT_FOUND', 'paper account not found');
      const inputs = await collectValuationInputs({ summary, mode, quoteProvider, fxProvider });
      const valuation = paperTrading.valueAccount(accountId, { ...inputs, persist: true });
      return res.json({ ok: true, data: { valuation } });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post('/api/paper/accounts/:mode/reset', (req, res) => {
    try {
      const mode = normalizeMode(req.params.mode);
      const accountId = `market-hub:${mode}`;
      const current = paperTrading.getSummary(accountId);
      if (!current) throw routeError('ACCOUNT_NOT_FOUND', 'paper account not found');
      const expected = parseIfMatch(req.headers['if-match']);
      if (!expected) throw routeError('VERSION_CONFLICT', 'If-Match must contain the account id and version');
      const resetId = String(req.headers['idempotency-key'] || '').trim();
      if (resetId.length < 8 || resetId.length > 128 || !/^[\x21-\x7E]+$/.test(resetId)) {
        throw routeError('INVALID_ARGUMENT', 'Idempotency-Key is required for reset');
      }
      const summary = paperTrading.resetAccount({
        accountId,
        initialCash: typeof initialCashProvider === 'function' ? initialCashProvider(mode) : 100000,
        currency: current?.baseCurrency || 'CNY',
        expectedAccountId: expected.accountId,
        expectedVersion: expected.version,
        resetId
      });
      res.setHeader('ETag', etagFor(summary));
      return res.json({ ok: true, data: { summary } });
    } catch (error) {
      return sendError(res, error);
    }
  });
}

module.exports = {
  buildTrustedPaperOrderInput,
  collectValuationInputs,
  normalizeMode,
  parseIfMatch,
  sendError,
  registerPaperTradingRoutes
};
