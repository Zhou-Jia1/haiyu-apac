'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCALE = 1_000_000;
const FX_SCALE = 1_000_000_000;
const BPS_SCALE = 10_000;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function tradingError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.retryable = false;
  return error;
}

function toE6(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw tradingError('INVALID_ARGUMENT', `${field} must be a finite non-negative number`);
  const scaled = Math.round(number * SCALE);
  if (!Number.isSafeInteger(scaled)) throw tradingError('INVALID_ARGUMENT', `${field} is too large`);
  return scaled;
}

function fromE6(value) {
  return Number((Number(value || 0) / SCALE).toFixed(6));
}

function fromE9(value) {
  return Number((Number(value || 0) / FX_SCALE).toFixed(9));
}

function toE9(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw tradingError('INVALID_ARGUMENT', `${field} must be a finite positive number`);
  const scaled = Math.round(number * FX_SCALE);
  if (!Number.isSafeInteger(scaled)) throw tradingError('INVALID_ARGUMENT', `${field} is too large`);
  return scaled;
}

function divRound(numerator, denominator) {
  const denominatorBig = BigInt(denominator);
  return (BigInt(numerator) + denominatorBig / 2n) / denominatorBig;
}

function divCeil(numerator, denominator) {
  const denominatorBig = BigInt(denominator);
  return (BigInt(numerator) + denominatorBig - 1n) / denominatorBig;
}

function currencyCode(value, field = 'currency') {
  const currency = String(value || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw tradingError('INVALID_ARGUMENT', `invalid ${field}`);
  return currency;
}

function safeIntegerFromBigInt(value, field) {
  if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
    throw tradingError('INVALID_ARGUMENT', `${field} exceeds safe integer storage`);
  }
  return Number(value);
}

function storedInteger(value, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw tradingError('DATA_INTEGRITY_ERROR', `${field} is not a safe integer`);
  return number;
}

function requestHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function createPaperTrading(options = {}) {
  const dbPath = path.resolve(options.dbPath || path.join(process.cwd(), 'data', 'paper_trading.db'));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxQuoteAgeMs = Math.max(1000, Number(options.maxQuoteAgeMs || 5000));
  const maxFxAgeMs = Math.max(maxQuoteAgeMs, Number(options.maxFxAgeMs || 60000));
  const confirmationTtlMs = Math.max(5000, Number(options.confirmationTtlMs || 30000));
  const confirmationRetentionMs = Math.max(60000, Number(options.confirmationRetentionMs || 24 * 60 * 60 * 1000));
  const decisionParticipant = options.decisionParticipant && typeof options.decisionParticipant === 'object'
    ? options.decisionParticipant
    : null;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = options.db ?? new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS paper_accounts (
      id TEXT PRIMARY KEY,
      alias TEXT NOT NULL,
      base_currency TEXT NOT NULL,
      initial_cash_e6 INTEGER NOT NULL CHECK(initial_cash_e6 >= 0),
      cash_e6 INTEGER NOT NULL CHECK(cash_e6 >= 0),
      version INTEGER NOT NULL DEFAULT 0,
      valuation_version INTEGER NOT NULL DEFAULT 0,
      fee_model_version TEXT NOT NULL DEFAULT 'research-zero-v0',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS paper_account_aliases (
      alias TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES paper_accounts(id)
    );
    CREATE TABLE IF NOT EXISTS paper_orders (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES paper_accounts(id),
      client_order_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      market TEXT NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('BUY','SELL')),
      shares INTEGER NOT NULL CHECK(shares > 0),
      price_e6 INTEGER NOT NULL CHECK(price_e6 > 0),
      amount_e6 INTEGER NOT NULL CHECK(amount_e6 > 0),
      trade_currency TEXT NOT NULL DEFAULT 'CNY',
      reference_price_e6 INTEGER,
      execution_price_e6 INTEGER,
      gross_e6 INTEGER,
      fee_e6 INTEGER NOT NULL DEFAULT 0,
      slippage_e6 INTEGER NOT NULL DEFAULT 0,
      net_cash_e6 INTEGER,
      base_amount_e6 INTEGER,
      quote_id TEXT,
      fx_quote_id TEXT,
      fee_model_version TEXT,
      account_version INTEGER,
      request_id TEXT,
      quote_source TEXT,
      quote_captured_at INTEGER NOT NULL,
      execution_origin TEXT NOT NULL DEFAULT 'MANUAL' CHECK(execution_origin IN ('MANUAL','DECISION')),
      decision_intent_sha256 TEXT,
      status TEXT NOT NULL CHECK(status IN ('FILLED','REJECTED','CANCELLED')),
      note TEXT,
      created_at INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      UNIQUE(account_id, client_order_id)
    );
    CREATE INDEX IF NOT EXISTS ix_paper_orders_account_status_created
      ON paper_orders(account_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS ix_paper_orders_account_created
      ON paper_orders(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS paper_fills (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES paper_orders(id),
      sequence_no INTEGER NOT NULL,
      shares INTEGER NOT NULL,
      price_e6 INTEGER NOT NULL,
      fee_e6 INTEGER NOT NULL DEFAULT 0,
      reference_price_e6 INTEGER,
      slippage_e6 INTEGER NOT NULL DEFAULT 0,
      trade_currency TEXT,
      fx_rate_e9 INTEGER,
      filled_at INTEGER NOT NULL,
      UNIQUE(order_id, sequence_no)
    );
    CREATE TABLE IF NOT EXISTS paper_positions (
      account_id TEXT NOT NULL REFERENCES paper_accounts(id),
      market TEXT NOT NULL,
      symbol TEXT NOT NULL,
      shares INTEGER NOT NULL CHECK(shares >= 0),
      avg_cost_e6 INTEGER NOT NULL CHECK(avg_cost_e6 >= 0),
      realized_pnl_e6 INTEGER NOT NULL DEFAULT 0,
      trade_currency TEXT NOT NULL DEFAULT 'CNY',
      cost_basis_e6 INTEGER NOT NULL DEFAULT 0,
      cost_basis_base_e6 INTEGER NOT NULL DEFAULT 0,
      realized_pnl_base_e6 INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(account_id, market, symbol)
    );
    CREATE TABLE IF NOT EXISTS paper_ledger (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES paper_accounts(id),
      entry_type TEXT NOT NULL,
      amount_e6 INTEGER NOT NULL,
      balance_after_e6 INTEGER NOT NULL,
      ref_type TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(account_id, ref_type, ref_id, entry_type)
    );
    CREATE TABLE IF NOT EXISTS paper_confirmations (
      token_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES paper_accounts(id),
      client_order_id TEXT NOT NULL,
      request_json TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('PREVIEWED','CONFIRMED','EXPIRED')),
      expires_at INTEGER NOT NULL,
      account_version INTEGER,
      quote_id TEXT,
      fx_quote_id TEXT,
      fee_model_version TEXT,
      cost_snapshot_json TEXT,
      execution_origin TEXT NOT NULL DEFAULT 'MANUAL' CHECK(execution_origin IN ('MANUAL','DECISION')),
      decision_intent_sha256 TEXT,
      order_id TEXT REFERENCES paper_orders(id),
      created_at INTEGER NOT NULL,
      confirmed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS ix_paper_confirmations_status_expiry
      ON paper_confirmations(status, expires_at);
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL,
      checksum TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paper_cash_balances (
      account_id TEXT NOT NULL REFERENCES paper_accounts(id),
      currency TEXT NOT NULL,
      available_e6 INTEGER NOT NULL CHECK(available_e6 >= 0),
      version INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(account_id,currency)
    );
    CREATE TABLE IF NOT EXISTS paper_instruments (
      market TEXT NOT NULL,
      symbol TEXT NOT NULL,
      trade_currency TEXT NOT NULL,
      lot_size INTEGER NOT NULL CHECK(lot_size > 0),
      tick_size_e6 INTEGER NOT NULL CHECK(tick_size_e6 > 0),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(market,symbol)
    );
    CREATE TABLE IF NOT EXISTS paper_market_quotes (
      id TEXT PRIMARY KEY,
      market TEXT NOT NULL,
      symbol TEXT NOT NULL,
      price_e6 INTEGER NOT NULL CHECK(price_e6 > 0),
      currency TEXT NOT NULL,
      source TEXT NOT NULL,
      provider_symbol TEXT,
      captured_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_paper_market_quotes_symbol_time
      ON paper_market_quotes(market,symbol,captured_at DESC);
    CREATE TABLE IF NOT EXISTS paper_fx_quotes (
      id TEXT PRIMARY KEY,
      from_currency TEXT NOT NULL,
      to_currency TEXT NOT NULL,
      rate_e9 INTEGER NOT NULL CHECK(rate_e9 > 0),
      source TEXT NOT NULL,
      captured_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_paper_fx_quotes_pair_time
      ON paper_fx_quotes(from_currency,to_currency,captured_at DESC);
    CREATE TABLE IF NOT EXISTS paper_fee_components (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES paper_orders(id),
      fee_type TEXT NOT NULL,
      amount_e6 INTEGER NOT NULL CHECK(amount_e6 >= 0),
      currency TEXT NOT NULL,
      rule_version TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_paper_fee_components_order
      ON paper_fee_components(order_id);
    CREATE TABLE IF NOT EXISTS paper_valuation_snapshots (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES paper_accounts(id),
      account_version INTEGER NOT NULL,
      valuation_version INTEGER NOT NULL,
      base_currency TEXT NOT NULL,
      cash_e6 INTEGER NOT NULL,
      market_value_e6 INTEGER NOT NULL,
      equity_e6 INTEGER NOT NULL,
      realized_pnl_e6 INTEGER NOT NULL,
      unrealized_pnl_e6 INTEGER NOT NULL,
      coverage_pct REAL NOT NULL,
      status TEXT NOT NULL,
      quoted_at INTEGER,
      bucket_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(account_id,bucket_at)
    );
    CREATE INDEX IF NOT EXISTS ix_paper_valuation_snapshots_account_time
      ON paper_valuation_snapshots(account_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS paper_position_marks (
      snapshot_id TEXT NOT NULL REFERENCES paper_valuation_snapshots(id) ON DELETE CASCADE,
      market TEXT NOT NULL,
      symbol TEXT NOT NULL,
      price_e6 INTEGER NOT NULL,
      currency TEXT NOT NULL,
      fx_rate_e9 INTEGER NOT NULL,
      market_value_e6 INTEGER NOT NULL,
      unrealized_pnl_e6 INTEGER NOT NULL,
      quote_source TEXT,
      quote_status TEXT NOT NULL,
      PRIMARY KEY(snapshot_id,market,symbol)
    );
    CREATE TABLE IF NOT EXISTS paper_account_resets (
      reset_id TEXT PRIMARY KEY,
      alias TEXT NOT NULL,
      previous_account_id TEXT,
      new_account_id TEXT NOT NULL REFERENCES paper_accounts(id),
      request_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  const migrationChecksum = requestHash('paper-ledger-v3:2026-08-12');
  const hasColumn = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all()
    .some((entry) => entry.name === column);
  const addColumn = (table, definition) => {
    const column = definition.trim().split(/\s+/)[0];
    if (!hasColumn(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  };
  // Time: O(t*c), where t is the fixed table count and c the small column count. Space: O(c).
  const migrateV3 = db.transaction(() => {
    const applied = db.prepare('SELECT checksum FROM schema_migrations WHERE version=?').get('003-paper-ledger-v3');
    if (applied) {
      if (applied.checksum !== migrationChecksum) throw tradingError('DATA_INTEGRITY_ERROR', 'paper schema migration checksum mismatch');
      return;
    }
    addColumn('paper_accounts', "valuation_version INTEGER NOT NULL DEFAULT 0");
    addColumn('paper_accounts', "fee_model_version TEXT NOT NULL DEFAULT 'research-zero-v0'");
    for (const definition of [
      "trade_currency TEXT NOT NULL DEFAULT 'CNY'", 'reference_price_e6 INTEGER', 'execution_price_e6 INTEGER',
      'gross_e6 INTEGER', 'fee_e6 INTEGER NOT NULL DEFAULT 0', 'slippage_e6 INTEGER NOT NULL DEFAULT 0',
      'net_cash_e6 INTEGER', 'base_amount_e6 INTEGER', 'quote_id TEXT', 'fx_quote_id TEXT',
      'fee_model_version TEXT', 'account_version INTEGER', 'request_id TEXT'
    ]) addColumn('paper_orders', definition);
    for (const definition of [
      "trade_currency TEXT NOT NULL DEFAULT 'CNY'", 'cost_basis_e6 INTEGER NOT NULL DEFAULT 0',
      'cost_basis_base_e6 INTEGER NOT NULL DEFAULT 0', 'realized_pnl_base_e6 INTEGER NOT NULL DEFAULT 0'
    ]) addColumn('paper_positions', definition);
    for (const definition of [
      'account_version INTEGER', 'quote_id TEXT', 'fx_quote_id TEXT', 'fee_model_version TEXT', 'cost_snapshot_json TEXT'
    ]) addColumn('paper_confirmations', definition);
    const migratedAt = now();
    db.prepare(`
      INSERT OR IGNORE INTO paper_cash_balances(account_id,currency,available_e6,updated_at)
      SELECT id,base_currency,cash_e6,? FROM paper_accounts
    `).run(migratedAt);
    db.prepare(`
      UPDATE paper_orders SET
        trade_currency=COALESCE((SELECT base_currency FROM paper_accounts a WHERE a.id=paper_orders.account_id),'CNY'),
        reference_price_e6=price_e6,execution_price_e6=price_e6,gross_e6=amount_e6,
        net_cash_e6=amount_e6,base_amount_e6=amount_e6,fee_model_version='legacy-zero-cost'
      WHERE reference_price_e6 IS NULL
    `).run();
    db.prepare(`
      UPDATE paper_positions SET
        trade_currency=COALESCE((SELECT base_currency FROM paper_accounts a WHERE a.id=paper_positions.account_id),'CNY')
      WHERE shares>=0
    `).run();
    db.prepare(`UPDATE paper_confirmations SET status='EXPIRED' WHERE status='PREVIEWED'`).run();
    db.prepare(`
      UPDATE paper_positions SET cost_basis_e6=avg_cost_e6*shares,
        cost_basis_base_e6=avg_cost_e6*shares,realized_pnl_base_e6=realized_pnl_e6
      WHERE cost_basis_e6=0 AND shares>0
    `).run();
    db.prepare('INSERT INTO schema_migrations(version,applied_at,checksum) VALUES(?,?,?)')
      .run('003-paper-ledger-v3', migratedAt, migrationChecksum);
  });
  migrateV3.immediate();

  const fillAuditChecksum = requestHash('paper-fill-audit-v4:2026-08-12');
  const migrateV4 = db.transaction(() => {
    const applied = db.prepare('SELECT checksum FROM schema_migrations WHERE version=?').get('004-paper-fill-audit');
    if (applied) {
      if (applied.checksum !== fillAuditChecksum) throw tradingError('DATA_INTEGRITY_ERROR', 'paper fill migration checksum mismatch');
      return;
    }
    for (const definition of [
      'reference_price_e6 INTEGER', 'slippage_e6 INTEGER NOT NULL DEFAULT 0',
      'trade_currency TEXT', 'fx_rate_e9 INTEGER'
    ]) addColumn('paper_fills', definition);
    db.prepare(`
      UPDATE paper_fills SET
        reference_price_e6=COALESCE(reference_price_e6,(SELECT reference_price_e6 FROM paper_orders o WHERE o.id=paper_fills.order_id),price_e6),
        trade_currency=COALESCE(trade_currency,(SELECT trade_currency FROM paper_orders o WHERE o.id=paper_fills.order_id),'CNY')
      WHERE reference_price_e6 IS NULL OR trade_currency IS NULL
    `).run();
    db.prepare('INSERT INTO schema_migrations(version,applied_at,checksum) VALUES(?,?,?)')
      .run('004-paper-fill-audit', now(), fillAuditChecksum);
  });
  migrateV4.immediate();

  const decisionBindingChecksum = requestHash('paper-decision-binding-v5:2026-08-13');
  const migrateV5 = db.transaction(() => {
    const applied = db.prepare('SELECT checksum FROM schema_migrations WHERE version=?').get('005-paper-decision-binding');
    if (applied) {
      if (applied.checksum !== decisionBindingChecksum) throw tradingError('DATA_INTEGRITY_ERROR', 'paper decision binding migration checksum mismatch');
      return;
    }
    for (const table of ['paper_orders', 'paper_confirmations']) {
      addColumn(table, "execution_origin TEXT NOT NULL DEFAULT 'MANUAL'");
      addColumn(table, 'decision_intent_sha256 TEXT');
    }
    db.prepare(`UPDATE paper_orders SET execution_origin='MANUAL' WHERE execution_origin IS NULL OR execution_origin=''`).run();
    db.prepare(`UPDATE paper_confirmations SET execution_origin='MANUAL' WHERE execution_origin IS NULL OR execution_origin=''`).run();
    db.prepare('INSERT INTO schema_migrations(version,applied_at,checksum) VALUES(?,?,?)')
      .run('005-paper-decision-binding', now(), decisionBindingChecksum);
  });
  migrateV5.immediate();

  const resolveAccount = db.prepare(`
    SELECT a.* FROM paper_account_aliases x
    JOIN paper_accounts a ON a.id=x.account_id WHERE x.alias=?
  `);

  const ensureAccountTransaction = db.transaction((alias, initialCashE6, currency) => {
    const existing = resolveAccount.get(alias);
    if (existing) return existing;
    const at = now();
    const id = `${alias}@${at}_${crypto.randomBytes(3).toString('hex')}`;
    db.prepare(`
      INSERT INTO paper_accounts(id,alias,base_currency,initial_cash_e6,cash_e6,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)
    `).run(id, alias, currency, initialCashE6, initialCashE6, at, at);
    db.prepare('INSERT INTO paper_account_aliases(alias,account_id) VALUES(?,?)').run(alias, id);
    db.prepare(`
      INSERT INTO paper_cash_balances(account_id,currency,available_e6,updated_at)
      VALUES(?,?,?,?)
    `).run(id, currency, initialCashE6, at);
    return resolveAccount.get(alias);
  });

  function ensureAccount(input = {}) {
    const alias = String(input.accountId || '').trim();
    if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(alias)) throw tradingError('INVALID_ARGUMENT', 'invalid accountId');
    const currency = currencyCode(input.currency || 'CNY');
    const initialCashE6 = toE6(input.initialCash ?? 100000, 'initialCash');
    if (initialCashE6 <= 0) throw tradingError('INVALID_ARGUMENT', 'initialCash must be positive');
    return ensureAccountTransaction.immediate(alias, initialCashE6, currency);
  }

  function validateQuote(quote = {}, market, symbol, tradeCurrency) {
    const priceE6 = toE6(quote.price, 'quote.price');
    if (priceE6 <= 0) throw tradingError('INVALID_ARGUMENT', 'quote.price must be positive');
    const capturedAt = Number(quote.capturedAt);
    const age = now() - capturedAt;
    if (!Number.isFinite(capturedAt) || age < -1000 || age > maxQuoteAgeMs) {
      throw tradingError('QUOTE_STALE', `quote age exceeds ${maxQuoteAgeMs}ms`);
    }
    return {
      id: crypto.randomUUID(),
      market,
      symbol,
      priceE6,
      currency: currencyCode(quote.currency || tradeCurrency, 'quote.currency'),
      capturedAt,
      expiresAt: capturedAt + maxQuoteAgeMs,
      source: String(quote.source || 'unknown').trim().slice(0, 80) || 'unknown',
      providerSymbol: String(quote.providerSymbol || symbol).trim().slice(0, 80) || symbol,
      status: 'FRESH'
    };
  }

  function validateFxQuote(input, tradeCurrency, baseCurrency) {
    if (tradeCurrency === baseCurrency) {
      return {
        id: null,
        fromCurrency: tradeCurrency,
        toCurrency: baseCurrency,
        rateE9: FX_SCALE,
        capturedAt: now(),
        expiresAt: now() + maxQuoteAgeMs,
        source: 'identity'
      };
    }
    if (!input.fxQuote && !input.fx) {
      throw tradingError('FX_RATE_MISSING', `FX quote is required for ${tradeCurrency}/${baseCurrency}`);
    }
    const fx = input.fxQuote || input.fx || {};
    const fromCurrency = currencyCode(fx.from || fx.fromCurrency || tradeCurrency, 'fx.from');
    const toCurrency = currencyCode(fx.to || fx.toCurrency || baseCurrency, 'fx.to');
    if (fromCurrency !== tradeCurrency || toCurrency !== baseCurrency) {
      throw tradingError('FX_RATE_MISSING', `FX quote must convert ${tradeCurrency} to ${baseCurrency}`);
    }
    const capturedAt = Number(fx.capturedAt);
    const age = now() - capturedAt;
    if (!Number.isFinite(capturedAt) || age < -1000) throw tradingError('INVALID_ARGUMENT', 'invalid fx.capturedAt');
    if (age > maxFxAgeMs) throw tradingError('FX_RATE_STALE', `FX quote age exceeds ${maxFxAgeMs}ms`);
    return {
      id: crypto.randomUUID(),
      fromCurrency,
      toCurrency,
      rateE9: toE9(fx.rate, 'fx.rate'),
      capturedAt,
      expiresAt: capturedAt + maxFxAgeMs,
      source: String(fx.source || 'unknown').trim().slice(0, 80) || 'unknown'
    };
  }

  function marketSlippageBps(input, market) {
    if (input.slippageBps !== undefined) {
      const bps = Number(input.slippageBps);
      if (!Number.isFinite(bps) || bps < 0 || bps > 500) throw tradingError('INVALID_ARGUMENT', 'slippageBps must be between 0 and 500');
      return Math.round(bps);
    }
    const model = String(input.slippageModel || 'market-default-v1');
    if (model === 'research-zero-v0') return 0;
    if (model !== 'market-default-v1' && model !== 'market-default') {
      throw tradingError('INVALID_ARGUMENT', 'unknown slippage model');
    }
    return { CN: 5, HK: 8, JP: 6, KR: 7 }[market] ?? 8;
  }

  function feeForOrder(input, market, side, grossE6, currency) {
    const modelVersion = String(input.feeModelVersion || `${market.toLowerCase()}-research-v1`).trim();
    if (modelVersion === 'research-zero-v0') return { modelVersion, feeE6: 0, components: [] };
    if (modelVersion !== `${market.toLowerCase()}-research-v1`) {
      throw tradingError('FEE_MODEL_UNAVAILABLE', `unsupported fee model ${modelVersion}`);
    }
    const gross = BigInt(grossE6);
    const component = (type, bps, minimumE6 = 0) => ({
      type,
      amountE6: Math.max(minimumE6, safeIntegerFromBigInt(divCeil(gross * BigInt(bps), BPS_SCALE), `${type} fee`)),
      currency
    });
    const components = [];
    if (market === 'CN') {
      components.push(component('COMMISSION', 3, 5 * SCALE));
      if (side === 'SELL') components.push(component('STAMP_DUTY', 5));
    } else if (market === 'HK') {
      components.push(component('COMMISSION', 3, 3 * SCALE), component('EXCHANGE_LEVY_APPROX', 6));
      if (side === 'SELL') components.push(component('STAMP_DUTY_APPROX', 10));
    } else if (market === 'JP') {
      components.push(component('COMMISSION_APPROX', 5));
    } else if (market === 'KR') {
      components.push(component('COMMISSION_APPROX', 8));
    } else {
      components.push(component('COMMISSION_APPROX', 5));
    }
    return {
      modelVersion,
      feeE6: safeIntegerFromBigInt(
        components.reduce((sum, item) => sum + BigInt(item.amountE6),0n),
        'total fee'
      ),
      components
    };
  }

  function frozenOrderHash(order) {
    return requestHash({
      executionOrigin: order.executionOrigin,
      decisionIntentSha256: order.decisionIntentSha256,
      decisionContext: order.decisionContext,
      accountId: order.accountId,
      accountVersion: order.accountVersion,
      baseCurrency: order.baseCurrency,
      clientOrderId: order.clientOrderId,
      market: order.market,
      symbol: order.symbol,
      side: order.side,
      shares: order.shares,
      lotSize: order.lotSize,
      tickSizeE6: order.tickSizeE6,
      tradeCurrency: order.tradeCurrency,
      referencePriceE6: order.referencePriceE6,
      executionPriceE6: order.executionPriceE6,
      grossE6: order.grossE6,
      feeE6: order.feeE6,
      feeComponents: order.feeComponents,
      slippageBps: order.slippageBps,
      slippageE6: order.slippageE6,
      slippageModel: order.slippageModel,
      netCashE6: order.netCashE6,
      baseAmountE6: order.baseAmountE6,
      quoteId: order.quoteId,
      fxRateE9: order.fxQuote.rateE9,
      quoteCapturedAt: order.quoteCapturedAt,
      quoteSource: order.quoteSource,
      quoteProviderSymbol: order.quote.providerSymbol,
      quoteCurrency: order.quote.currency,
      quoteExpiresAt: order.quote.expiresAt,
      fxQuoteId: order.fxQuoteId,
      fxFromCurrency: order.fxQuote.fromCurrency,
      fxToCurrency: order.fxQuote.toCurrency,
      fxCapturedAt: order.fxQuote.id ? order.fxQuote.capturedAt : null,
      fxSource: order.fxQuote.source,
      fxExpiresAt: order.fxQuote.id ? order.fxQuote.expiresAt : null,
      feeModelVersion: order.feeModelVersion,
      settlementPolicy: order.settlementPolicy,
      note: order.note
    });
  }

  function economicIntentHash(order) {
    return requestHash({
      accountId: order.accountId,
      accountVersion: order.accountVersion,
      baseCurrency: order.baseCurrency,
      market: order.market,
      symbol: order.symbol,
      side: order.side,
      shares: order.shares,
      lotSize: order.lotSize,
      tickSizeE6: order.tickSizeE6,
      tradeCurrency: order.tradeCurrency,
      referencePriceE6: order.referencePriceE6,
      executionPriceE6: order.executionPriceE6,
      grossE6: order.grossE6,
      feeE6: order.feeE6,
      feeComponents: order.feeComponents,
      slippageBps: order.slippageBps,
      slippageE6: order.slippageE6,
      slippageModel: order.slippageModel,
      netCashE6: order.netCashE6,
      baseAmountE6: order.baseAmountE6,
      quote: {
        priceE6: order.quote.priceE6,
        currency: order.quote.currency,
        source: order.quote.source,
        providerSymbol: order.quote.providerSymbol,
        capturedAt: order.quote.capturedAt,
        expiresAt: order.quote.expiresAt
      },
      fx: {
        fromCurrency: order.fxQuote.fromCurrency,
        toCurrency: order.fxQuote.toCurrency,
        rateE9: order.fxQuote.rateE9,
        source: order.fxQuote.source,
        capturedAt: order.fxQuote.id ? order.fxQuote.capturedAt : null,
        expiresAt: order.fxQuote.id ? order.fxQuote.expiresAt : null
      },
      feeModelVersion: order.feeModelVersion,
      settlementPolicy: order.settlementPolicy
    });
  }

  function normalizeDecisionContext(input, economicHash) {
    if (!input || typeof input !== 'object') throw tradingError('BINDING_MISMATCH', 'decision context is required');
    const requiredId = (field) => {
      const value = String(input[field] || '').trim();
      if (!/^[a-zA-Z0-9:_-]{8,128}$/.test(value)) throw tradingError('BINDING_MISMATCH', `invalid decision ${field}`);
      return value;
    };
    const strategyVersionId = input.strategyVersionId == null ? null : requiredId('strategyVersionId');
    const actionRole = String(input.actionRole || '').trim().toUpperCase();
    if (!['ENTRY', 'ADD', 'REDUCE', 'EXIT'].includes(actionRole)) throw tradingError('BINDING_MISMATCH', 'invalid decision actionRole');
    const intentSha256 = String(input.intentSha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(intentSha256) || intentSha256 !== economicHash) {
      throw tradingError('BINDING_MISMATCH', 'decision intent does not match the frozen order');
    }
    return {
      executionId: requiredId('executionId'),
      planId: requiredId('planId'),
      planRevisionId: requiredId('planRevisionId'),
      strategyVersionId,
      riskPreflightId: requiredId('riskPreflightId'),
      actionRole,
      intentSha256
    };
  }

  function normalizeOrder(input = {}, meta = {}) {
    const account = ensureAccount(input);
    const side = String(input.side || '').trim().toUpperCase();
    if (!['BUY', 'SELL'].includes(side)) throw tradingError('INVALID_ARGUMENT', 'side must be BUY or SELL');
    const market = String(input.market || '').trim().toUpperCase();
    const symbol = String(input.symbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{2,8}$/.test(market)) throw tradingError('INVALID_ARGUMENT', 'invalid market');
    if (!/^[A-Z0-9._:-]{1,32}$/.test(symbol)) throw tradingError('INVALID_ARGUMENT', 'invalid symbol');
    const clientOrderId = String(input.clientOrderId || '').trim();
    if (clientOrderId.length < 8 || clientOrderId.length > 128 || !/^[\x21-\x7E]+$/.test(clientOrderId)) {
      throw tradingError('INVALID_ARGUMENT', 'clientOrderId must be 8-128 visible ASCII characters');
    }
    const tradeCurrency = currencyCode(input.tradeCurrency || input.quote?.currency || account.base_currency, 'tradeCurrency');
    const quote = validateQuote(input.quote, market, symbol, tradeCurrency);
    if (quote.currency !== tradeCurrency) throw tradingError('INVALID_ARGUMENT', 'quote currency does not match trade currency');
    const fxQuote = validateFxQuote(input, tradeCurrency, account.base_currency);
    const lotSize = Math.max(1, Math.floor(Number(input.lotSize || 1)));
    if (!Number.isSafeInteger(lotSize) || lotSize > 1_000_000_000) throw tradingError('INVALID_ARGUMENT', 'invalid lotSize');
    const tickSizeE6 = toE6(input.tickSize ?? 0.001, 'tickSize');
    if (tickSizeE6 <= 0) throw tradingError('INVALID_ARGUMENT', 'tickSize must be positive');
    const slippageBps = marketSlippageBps(input, market);
    const rawSlippagePerShare = divCeil(BigInt(quote.priceE6) * BigInt(slippageBps), BPS_SCALE);
    const roundedSlippage = divCeil(rawSlippagePerShare, tickSizeE6) * BigInt(tickSizeE6);
    const executionPriceBig = side === 'BUY'
      ? BigInt(quote.priceE6) + roundedSlippage
      : BigInt(quote.priceE6) - roundedSlippage;
    if (executionPriceBig <= 0n) throw tradingError('INVALID_ARGUMENT', 'slippage produces a non-positive execution price');
    const executionPriceE6 = safeIntegerFromBigInt(executionPriceBig, 'execution price');
    let shares = Math.floor(Number(input.shares || 0));
    const budgetBaseE6 = side === 'BUY' && input.budget !== undefined
      ? toE6(input.budget, 'budget')
      : null;
    const calculateCosts = (candidateShares) => {
      const candidateGrossE6 = safeIntegerFromBigInt(
        BigInt(candidateShares) * BigInt(executionPriceE6),
        'order amount'
      );
      const candidateFees = feeForOrder(input, market, side, candidateGrossE6, tradeCurrency);
      if (side === 'SELL' && candidateFees.feeE6 >= candidateGrossE6) {
        throw tradingError('INVALID_ARGUMENT', 'fees exceed sell proceeds');
      }
      const candidateNetCashE6 = side === 'BUY'
        ? candidateGrossE6 + candidateFees.feeE6
        : candidateGrossE6 - candidateFees.feeE6;
      const candidateBaseAmountE6 = safeIntegerFromBigInt(
        side === 'BUY'
          ? divCeil(BigInt(candidateNetCashE6) * BigInt(fxQuote.rateE9), FX_SCALE)
          : divRound(BigInt(candidateNetCashE6) * BigInt(fxQuote.rateE9), FX_SCALE),
        'base cash amount'
      );
      return {
        grossE6: candidateGrossE6,
        fees: candidateFees,
        netCashE6: candidateNetCashE6,
        baseAmountE6: candidateBaseAmountE6
      };
    };
    if (side === 'BUY' && shares <= 0) {
      if (!budgetBaseE6 || budgetBaseE6 <= 0) throw tradingError('INVALID_ARGUMENT', 'budget must be positive');
      const tradeBudgetE6 = safeIntegerFromBigInt(
        BigInt(budgetBaseE6) * BigInt(FX_SCALE) / BigInt(fxQuote.rateE9),
        'trade budget'
      );
      let low = 0;
      let high = Math.min(Math.floor(1_000_000_000 / lotSize), Math.floor(tradeBudgetE6 / executionPriceE6 / lotSize));
      // Time: O(log L), where L is the affordable lot count; Space: O(1).
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const candidateShares = middle * lotSize;
        if (calculateCosts(candidateShares).baseAmountE6 <= budgetBaseE6) low = middle;
        else high = middle - 1;
      }
      shares = low * lotSize;
    }
    if (!Number.isSafeInteger(shares) || shares <= 0 || shares > 1_000_000_000) {
      throw tradingError('INVALID_ARGUMENT', 'shares must be a positive safe integer');
    }
    const costs = calculateCosts(shares);
    const grossE6 = costs.grossE6;
    const slippageE6 = safeIntegerFromBigInt(
      BigInt(shares) * (BigInt(executionPriceE6) >= BigInt(quote.priceE6)
        ? BigInt(executionPriceE6) - BigInt(quote.priceE6)
        : BigInt(quote.priceE6) - BigInt(executionPriceE6)),
      'order slippage'
    );
    const { fees, netCashE6, baseAmountE6 } = costs;
    if (budgetBaseE6 !== null && baseAmountE6 > budgetBaseE6) {
      throw tradingError('INVALID_ARGUMENT', 'order cash impact exceeds budget');
    }
    const normalized = {
      executionOrigin: meta.executionOrigin === 'DECISION' ? 'DECISION' : 'MANUAL',
      decisionIntentSha256: null,
      decisionContext: null,
      accountAlias: account.alias,
      accountId: account.id,
      accountVersion: account.version,
      baseCurrency: account.base_currency,
      clientOrderId,
      market,
      symbol,
      side,
      shares,
      lotSize,
      tickSizeE6,
      tradeCurrency,
      priceE6: executionPriceE6,
      referencePriceE6: quote.priceE6,
      executionPriceE6,
      amountE6: grossE6,
      grossE6,
      feeE6: fees.feeE6,
      feeComponents: fees.components,
      slippageBps,
      slippageE6,
      netCashE6,
      baseAmountE6,
      feeModelVersion: fees.modelVersion,
      slippageModel: String(input.slippageModel || 'market-default-v1'),
      settlementPolicy: String(input.settlementPolicy || 'BASE_AUTO_CONVERT'),
      quoteId: quote.id,
      quoteSource: quote.source,
      quoteCapturedAt: quote.capturedAt,
      quote,
      fxQuoteId: fxQuote.id,
      fxQuote,
      requestId: String(input.requestId || crypto.randomUUID()).slice(0, 128),
      note: String(input.note || '').trim().slice(0, 500) || null
    };
    if (normalized.settlementPolicy !== 'BASE_AUTO_CONVERT') {
      throw tradingError('INVALID_ARGUMENT', 'only BASE_AUTO_CONVERT settlement is currently supported');
    }
    normalized.economicIntentSha256 = economicIntentHash(normalized);
    if (normalized.executionOrigin === 'DECISION') {
      normalized.decisionIntentSha256 = normalized.economicIntentSha256;
      if (meta.decisionContext) {
        normalized.decisionContext = normalizeDecisionContext(meta.decisionContext, normalized.economicIntentSha256);
      } else if (!meta.decisionPreparation || typeof meta.decisionPreparation !== 'object') {
        throw tradingError('BINDING_MISMATCH', 'decision context or atomic preview preparation is required');
      }
    }
    normalized.requestHash = frozenOrderHash(normalized);
    return normalized;
  }

  function publicOrderPreview(order) {
    return {
      accountId: order.accountAlias,
      accountEntityId: order.accountId,
      clientOrderId: order.clientOrderId,
      market: order.market,
      symbol: order.symbol,
      side: order.side,
      shares: order.shares,
      lotSize: order.lotSize,
      tickSize: fromE6(order.tickSizeE6),
      price: fromE6(order.priceE6),
      amount: fromE6(order.amountE6),
      referencePrice: fromE6(order.referencePriceE6),
      executionPrice: fromE6(order.executionPriceE6),
      grossAmount: fromE6(order.grossE6),
      fees: fromE6(order.feeE6),
      feeComponents: order.feeComponents.map((item) => ({ type: item.type, amount: fromE6(item.amountE6), currency: item.currency })),
      slippage: fromE6(order.slippageE6),
      netCashImpact: fromE6(order.netCashE6),
      baseAmount: fromE6(order.baseAmountE6),
      baseCurrency: order.baseCurrency,
      tradeCurrency: order.tradeCurrency,
      feeModelVersion: order.feeModelVersion,
      accountVersion: order.accountVersion,
      quoteSource: order.quoteSource,
      quoteCapturedAt: order.quoteCapturedAt,
      quoteId: order.quoteId,
      executionOrigin: order.executionOrigin,
      economicIntentSha256: order.economicIntentSha256,
      fx: {
        from: order.fxQuote.fromCurrency,
        to: order.fxQuote.toCurrency,
        rate: fromE9(order.fxQuote.rateE9),
        capturedAt: order.fxQuote.capturedAt,
        source: order.fxQuote.source
      }
    };
  }

  function estimateOrder(input = {}) {
    const order = normalizeOrder(input);
    const fxRate = BigInt(order.fxQuote.rateE9);
    return {
      order: publicOrderPreview(order),
      riskInput: {
        accountEntityId: order.accountId,
        accountVersion: order.accountVersion,
        side: order.side,
        market: order.market,
        symbol: order.symbol,
        shares: order.shares,
        tradeCurrency: order.tradeCurrency,
        executionPriceE6: order.executionPriceE6,
        fxRateE9: order.fxQuote.rateE9,
        baseCashImpactE6: order.baseAmountE6,
        baseExposureE6: safeIntegerFromBigInt(divCeil(BigInt(order.grossE6) * fxRate, FX_SCALE), 'base exposure'),
        baseFeeE6: safeIntegerFromBigInt(divCeil(BigInt(order.feeE6) * fxRate, FX_SCALE), 'base fee'),
        baseSlippageE6: safeIntegerFromBigInt(divCeil(BigInt(order.slippageE6) * fxRate, FX_SCALE), 'base slippage'),
        economicIntentSha256: order.economicIntentSha256,
        quote: {
          price: fromE6(order.quote.priceE6),
          currency: order.quote.currency,
          source: order.quote.source,
          providerSymbol: order.quote.providerSymbol,
          capturedAt: order.quote.capturedAt
        },
        fxQuote: {
          from: order.fxQuote.fromCurrency,
          to: order.fxQuote.toCurrency,
          rate: fromE9(order.fxQuote.rateE9),
          source: order.fxQuote.source,
          capturedAt: order.fxQuote.capturedAt
        }
      }
    };
  }

  function createPreview(input = {}, meta = {}) {
    const order = normalizeOrder(input, meta);
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = requestHash(token);
    const createdAt = now();
    const expiresAt = now() + confirmationTtlMs;
    const writePreview = db.transaction(() => {
      let preparedDecision = null;
      if (order.executionOrigin === 'DECISION' && meta.decisionPreparation) {
        if (!decisionParticipant || typeof decisionParticipant.preparePreview !== 'function') {
          throw tradingError('DECISION_BINDING_UNAVAILABLE', 'decision preview participant is unavailable');
        }
        preparedDecision = decisionParticipant.preparePreview({
          db,order,preparation:meta.decisionPreparation,expiresAt,at:createdAt
        });
        order.decisionContext = normalizeDecisionContext(preparedDecision.context, order.economicIntentSha256);
        order.requestHash = frozenOrderHash(order);
      }
      db.prepare(`
        UPDATE paper_confirmations SET status='EXPIRED'
        WHERE status='PREVIEWED' AND expires_at < ?
      `).run(createdAt);
      db.prepare(`
        DELETE FROM paper_confirmations
        WHERE status IN ('CONFIRMED','EXPIRED') AND expires_at < ?
      `).run(createdAt - confirmationRetentionMs);
      db.prepare(`
        INSERT INTO paper_market_quotes(
          id,market,symbol,price_e6,currency,source,provider_symbol,captured_at,expires_at,status
        ) VALUES(?,?,?,?,?,?,?,?,?,?)
      `).run(
        order.quote.id,order.market,order.symbol,order.quote.priceE6,order.quote.currency,
        order.quote.source,order.quote.providerSymbol,order.quote.capturedAt,order.quote.expiresAt,order.quote.status
      );
      if (order.fxQuote.id) db.prepare(`
        INSERT INTO paper_fx_quotes(
          id,from_currency,to_currency,rate_e9,source,captured_at,expires_at
        ) VALUES(?,?,?,?,?,?,?)
      `).run(
        order.fxQuote.id,order.fxQuote.fromCurrency,order.fxQuote.toCurrency,order.fxQuote.rateE9,
        order.fxQuote.source,order.fxQuote.capturedAt,order.fxQuote.expiresAt
      );
      db.prepare(`
        INSERT INTO paper_instruments(market,symbol,trade_currency,lot_size,tick_size_e6,updated_at)
        VALUES(?,?,?,?,?,?)
        ON CONFLICT(market,symbol) DO UPDATE SET
          trade_currency=excluded.trade_currency,lot_size=excluded.lot_size,
          tick_size_e6=excluded.tick_size_e6,updated_at=excluded.updated_at
      `).run(order.market,order.symbol,order.tradeCurrency,order.lotSize,order.tickSizeE6,createdAt);
      db.prepare(`
        INSERT INTO paper_confirmations(
          token_hash,account_id,client_order_id,request_json,request_hash,
          status,expires_at,created_at,account_version,quote_id,fx_quote_id,
          fee_model_version,cost_snapshot_json,execution_origin,decision_intent_sha256
        ) VALUES(?,?,?,?,?,'PREVIEWED',?,?,?,?,?,?,?,?,?)
      `).run(
        tokenHash, order.accountId, order.clientOrderId, JSON.stringify(order),
        order.requestHash, expiresAt, createdAt, order.accountVersion, order.quoteId,
        order.fxQuoteId, order.feeModelVersion, JSON.stringify({
          referencePriceE6: order.referencePriceE6,
          executionPriceE6: order.executionPriceE6,
          grossE6: order.grossE6,
          feeE6: order.feeE6,
          slippageE6: order.slippageE6,
          netCashE6: order.netCashE6,
          baseAmountE6: order.baseAmountE6
        }), order.executionOrigin, order.decisionIntentSha256
      );
      if (order.executionOrigin === 'DECISION') {
        if (!decisionParticipant || typeof decisionParticipant.bindPreview !== 'function') {
          throw tradingError('DECISION_BINDING_UNAVAILABLE', 'decision binding participant is unavailable');
        }
        decisionParticipant.bindPreview({
          db,tokenHash,order,context:order.decisionContext,expiresAt,at:createdAt,
          preparation:preparedDecision || meta.decisionPreparation || null
        });
      }
    });
    writePreview.immediate();
    return {
      confirmationToken: token,
      expiresAt,
      order: publicOrderPreview(order)
    };
  }

  function previewOrder(input = {}) {
    return createPreview(input, { executionOrigin: 'MANUAL' });
  }

  function previewDecisionOrder(input = {}) {
    return createPreview(input, {
      executionOrigin:'DECISION',
      decisionContext:input.decisionContext,
      decisionPreparation:input.decisionPreparation
    });
  }

  function parseOrder(row, idempotencyReplayed = false) {
    return {
      id: row.id,
      accountId: row.account_alias || row.account_id,
      accountEntityId: row.account_id,
      clientOrderId: row.client_order_id,
      market: row.market,
      symbol: row.symbol,
      side: row.side,
      shares: row.shares,
      price: fromE6(row.price_e6),
      amount: fromE6(row.amount_e6),
      referencePrice: fromE6(row.reference_price_e6 ?? row.price_e6),
      executionPrice: fromE6(row.execution_price_e6 ?? row.price_e6),
      grossAmount: fromE6(row.gross_e6 ?? row.amount_e6),
      fees: fromE6(row.fee_e6),
      slippage: fromE6(row.slippage_e6),
      netCashImpact: fromE6(row.net_cash_e6 ?? row.amount_e6),
      baseAmount: fromE6(row.base_amount_e6 ?? row.amount_e6),
      tradeCurrency: row.trade_currency,
      quoteId: row.quote_id,
      fxQuoteId: row.fx_quote_id,
      feeModelVersion: row.fee_model_version,
      accountVersion: row.account_version,
      requestId: row.request_id,
      quoteSource: row.quote_source,
      quoteCapturedAt: row.quote_captured_at,
      executionOrigin: row.execution_origin || 'MANUAL',
      decisionIntentSha256: row.decision_intent_sha256 || null,
      status: row.status,
      note: row.note,
      createdAt: row.created_at,
      version: row.version,
      idempotencyReplayed
    };
  }

  // Time: O(log n) indexed DB operations, application Space: O(1).
  // All account mutations share one IMMEDIATE transaction.
  const confirmTransaction = db.transaction((tokenHash, expectedAccountVersion, requiredOrigin, target) => {
    const confirmation = db.prepare(`
      SELECT * FROM paper_confirmations WHERE token_hash=?
    `).get(tokenHash);
    if (!confirmation) throw tradingError('CONFIRMATION_REQUIRED', 'confirmation token is invalid or unknown');
    if (String(confirmation.execution_origin || 'MANUAL') !== requiredOrigin) {
      throw tradingError('BINDING_MISMATCH', 'confirmation token cannot be used through this execution path');
    }
    if (target) {
      if (typeof decisionParticipant?.verifyConfirmationTarget !== 'function') {
        throw tradingError('DECISION_BINDING_UNAVAILABLE', 'decision confirmation target verifier is unavailable');
      }
      decisionParticipant.verifyConfirmationTarget({ db, tokenHash, confirmation, ...target });
    }
    const at = now();
    const workflowCommandId = target?.workflowCommandId;
    if (confirmation.status === 'CONFIRMED') {
      const replay = db.prepare(`
        SELECT o.*,a.alias AS account_alias FROM paper_orders o
        JOIN paper_accounts a ON a.id=o.account_id WHERE o.id=?
      `).get(confirmation.order_id);
      if (!replay) throw tradingError('DATA_INTEGRITY_ERROR', 'confirmed order is missing');
      if (requiredOrigin === 'DECISION') {
        if (!decisionParticipant || typeof decisionParticipant.verifyReplay !== 'function') {
          throw tradingError('DECISION_BINDING_UNAVAILABLE', 'decision replay verifier is unavailable');
        }
        decisionParticipant.verifyReplay({ db, tokenHash, confirmation, order: replay, workflowCommandId, at });
      }
      return parseOrder(replay, true);
    }
    if (confirmation.status === 'EXPIRED' || confirmation.expires_at < at) {
      if (confirmation.status === 'PREVIEWED') {
        db.prepare(`UPDATE paper_confirmations SET status='EXPIRED' WHERE token_hash=? AND status='PREVIEWED'`)
          .run(tokenHash);
      }
      return { expired: true };
    }
    let order;
    try {
      order = JSON.parse(confirmation.request_json);
    } catch {
      throw tradingError('DATA_INTEGRITY_ERROR', 'confirmation payload is invalid');
    }
    const expectedCostSnapshot = JSON.stringify({
      referencePriceE6: order.referencePriceE6,
      executionPriceE6: order.executionPriceE6,
      grossE6: order.grossE6,
      feeE6: order.feeE6,
      slippageE6: order.slippageE6,
      netCashE6: order.netCashE6,
      baseAmountE6: order.baseAmountE6
    });
    if (
      confirmation.account_version !== order.accountVersion
      || confirmation.quote_id !== order.quoteId
      || (confirmation.fx_quote_id || null) !== (order.fxQuoteId || null)
      || confirmation.fee_model_version !== order.feeModelVersion
      || String(confirmation.execution_origin || 'MANUAL') !== order.executionOrigin
      || (confirmation.decision_intent_sha256 || null) !== (order.decisionIntentSha256 || null)
      || confirmation.request_hash !== order.requestHash
      || confirmation.cost_snapshot_json !== expectedCostSnapshot
      || frozenOrderHash(order) !== order.requestHash
    ) throw tradingError('DATA_INTEGRITY_ERROR', 'confirmation bindings do not match the frozen order');
    const existing = db.prepare(`
      SELECT o.*,a.alias AS account_alias FROM paper_orders o
      JOIN paper_accounts a ON a.id=o.account_id
      WHERE o.account_id=? AND o.client_order_id=?
    `).get(order.accountId, order.clientOrderId);
    if (existing) {
      const sameIntent = existing.market === order.market
        && existing.symbol === order.symbol
        && existing.side === order.side
        && existing.shares === order.shares
        && String(existing.trade_currency || '') === order.tradeCurrency
        && String(existing.execution_origin || 'MANUAL') === order.executionOrigin
        && (existing.decision_intent_sha256 || null) === (order.decisionIntentSha256 || null)
        && String(existing.note || '') === String(order.note || '');
      if (!sameIntent) throw tradingError('IDEMPOTENCY_CONFLICT', 'clientOrderId was used with different order data');
      const confirmationChanged = db.prepare(`
        UPDATE paper_confirmations SET status='CONFIRMED',order_id=?,confirmed_at=?
        WHERE token_hash=? AND status='PREVIEWED'
      `).run(existing.id, at, tokenHash);
      if (confirmationChanged.changes !== 1) throw tradingError('VERSION_CONFLICT', 'paper confirmation status changed');
      if (requiredOrigin === 'DECISION') {
        if (!decisionParticipant || typeof decisionParticipant.verifyReplay !== 'function') {
          throw tradingError('DECISION_BINDING_UNAVAILABLE', 'decision replay verifier is unavailable');
        }
        decisionParticipant.verifyReplay({ db, tokenHash, confirmation: { ...confirmation, order_id: existing.id }, order: existing, workflowCommandId, at });
      }
      return parseOrder(existing, true);
    }
    if (now() > order.quote.expiresAt) throw tradingError('QUOTE_STALE', 'quote expired before confirmation');
    if (order.fxQuote.id && now() > order.fxQuote.expiresAt) throw tradingError('FX_RATE_STALE', 'FX quote expired before confirmation');
    const account = db.prepare('SELECT * FROM paper_accounts WHERE id=?').get(order.accountId);
    if (!account || account.archived_at) throw tradingError('ACCOUNT_NOT_FOUND', 'active account not found');
    if (account.version !== order.accountVersion) throw tradingError('VERSION_CONFLICT', 'paper account changed after preview');
    if (expectedAccountVersion !== null && expectedAccountVersion !== undefined && account.version !== expectedAccountVersion) {
      throw tradingError('VERSION_CONFLICT', 'expected account version does not match');
    }
    if (requiredOrigin === 'DECISION') {
      if (!decisionParticipant || typeof decisionParticipant.beforeConfirm !== 'function') {
        throw tradingError('DECISION_BINDING_UNAVAILABLE', 'decision confirmation participant is unavailable');
      }
      decisionParticipant.beforeConfirm({ db, tokenHash, confirmation, order, context: order.decisionContext, at });
    }
    const frozenQuote = db.prepare('SELECT * FROM paper_market_quotes WHERE id=?').get(order.quoteId);
    if (!frozenQuote || frozenQuote.price_e6 !== order.referencePriceE6 || frozenQuote.captured_at !== order.quoteCapturedAt) {
      throw tradingError('DATA_INTEGRITY_ERROR', 'frozen market quote is missing or changed');
    }
    if (order.fxQuoteId) {
      const frozenFx = db.prepare('SELECT * FROM paper_fx_quotes WHERE id=?').get(order.fxQuoteId);
      if (!frozenFx || frozenFx.rate_e9 !== order.fxQuote.rateE9 || frozenFx.captured_at !== order.fxQuote.capturedAt) {
        throw tradingError('DATA_INTEGRITY_ERROR', 'frozen FX quote is missing or changed');
      }
    }
    const position = db.prepare(`
      SELECT * FROM paper_positions WHERE account_id=? AND market=? AND symbol=?
    `).get(order.accountId, order.market, order.symbol);
    if (position?.shares > 0 && position.trade_currency !== order.tradeCurrency) {
      throw tradingError('DATA_INTEGRITY_ERROR', 'position trade currency does not match the order');
    }
    const cashBalance = db.prepare(`
      SELECT * FROM paper_cash_balances WHERE account_id=? AND currency=?
    `).get(order.accountId, account.base_currency);
    if (!cashBalance) throw tradingError('DATA_INTEGRITY_ERROR', 'base currency cash balance is missing');
    const accountCash = BigInt(storedInteger(cashBalance.available_e6, 'account cash'));
    let nextCash = accountCash;
    let nextShares = BigInt(storedInteger(position?.shares || 0, 'position shares'));
    let nextCost = BigInt(storedInteger(position?.avg_cost_e6 || 0, 'position average cost'));
    let realizedPnl = BigInt(storedInteger(position?.realized_pnl_e6 || 0, 'realized pnl'));
    let realizedPnlBase = BigInt(storedInteger(position?.realized_pnl_base_e6 || 0, 'base realized pnl'));
    let costBasis = BigInt(storedInteger(
      position?.cost_basis_e6 || ((position?.avg_cost_e6 || 0) * (position?.shares || 0)),
      'position cost basis'
    ));
    let costBasisBase = BigInt(storedInteger(
      position?.cost_basis_base_e6 || position?.cost_basis_e6 || ((position?.avg_cost_e6 || 0) * (position?.shares || 0)),
      'base position cost basis'
    ));
    const tradeCashAmount = BigInt(order.netCashE6);
    const baseCashAmount = BigInt(order.baseAmountE6);
    const orderShares = BigInt(order.shares);
    let ledgerAmount;
    if (order.side === 'BUY') {
      if (baseCashAmount > nextCash) throw tradingError('CASH_NOT_ENOUGH', 'paper account cash is not enough');
      nextCash -= baseCashAmount;
      nextShares += orderShares;
      costBasis += tradeCashAmount;
      costBasisBase += baseCashAmount;
      nextCost = divRound(costBasis, nextShares);
      ledgerAmount = -baseCashAmount;
    } else {
      if (!position || orderShares > nextShares) throw tradingError('POSITION_NOT_ENOUGH', 'paper position is not enough');
      const previousShares = nextShares;
      const releasedCost = divRound(costBasis * orderShares, previousShares);
      const releasedBaseCost = divRound(costBasisBase * orderShares, previousShares);
      nextShares -= orderShares;
      nextCash += baseCashAmount;
      realizedPnl += tradeCashAmount - releasedCost;
      realizedPnlBase += baseCashAmount - releasedBaseCost;
      costBasis -= releasedCost;
      costBasisBase -= releasedBaseCost;
      nextCost = nextShares > 0n ? divRound(costBasis, nextShares) : 0n;
      if (nextShares === 0n) {
        costBasis = 0n;
        costBasisBase = 0n;
      }
      ledgerAmount = baseCashAmount;
    }
    const nextCashNumber = safeIntegerFromBigInt(nextCash, 'cash balance');
    const nextSharesNumber = safeIntegerFromBigInt(nextShares, 'position shares');
    const nextCostNumber = safeIntegerFromBigInt(nextCost, 'position average cost');
    const realizedPnlNumber = safeIntegerFromBigInt(realizedPnl, 'realized pnl');
    const realizedPnlBaseNumber = safeIntegerFromBigInt(realizedPnlBase, 'base realized pnl');
    const costBasisNumber = safeIntegerFromBigInt(costBasis, 'position cost basis');
    const costBasisBaseNumber = safeIntegerFromBigInt(costBasisBase, 'base position cost basis');
    const ledgerAmountNumber = safeIntegerFromBigInt(ledgerAmount, 'ledger amount');
    const orderId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO paper_orders(
        id,account_id,client_order_id,request_hash,market,symbol,side,shares,
        price_e6,amount_e6,trade_currency,reference_price_e6,execution_price_e6,
        gross_e6,fee_e6,slippage_e6,net_cash_e6,base_amount_e6,quote_id,fx_quote_id,
        fee_model_version,account_version,request_id,quote_source,quote_captured_at,
        execution_origin,decision_intent_sha256,status,note,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'FILLED',?,?)
    `).run(
      orderId, order.accountId, order.clientOrderId, order.requestHash, order.market,
      order.symbol, order.side, order.shares, order.priceE6, order.amountE6,
      order.tradeCurrency, order.referencePriceE6, order.executionPriceE6, order.grossE6,
      order.feeE6, order.slippageE6, order.netCashE6, order.baseAmountE6, order.quoteId,
      order.fxQuoteId, order.feeModelVersion, order.accountVersion, order.requestId,
      order.quoteSource, order.quoteCapturedAt, order.executionOrigin, order.decisionIntentSha256,
      order.note, at
    );
    db.prepare(`
      INSERT INTO paper_fills(
        id,order_id,sequence_no,shares,price_e6,fee_e6,reference_price_e6,
        slippage_e6,trade_currency,fx_rate_e9,filled_at
      ) VALUES(?,?,1,?,?,?,?,?,?,?,?)
    `).run(
      crypto.randomUUID(), orderId, order.shares, order.executionPriceE6, order.feeE6,
      order.referencePriceE6, order.slippageE6, order.tradeCurrency, order.fxQuote.rateE9, at
    );
    for (const fee of order.feeComponents) db.prepare(`
      INSERT INTO paper_fee_components(id,order_id,fee_type,amount_e6,currency,rule_version)
      VALUES(?,?,?,?,?,?)
    `).run(crypto.randomUUID(), orderId, fee.type, fee.amountE6, fee.currency, order.feeModelVersion);
    if (position) {
      const positionChanged = db.prepare(`
        UPDATE paper_positions SET shares=?,avg_cost_e6=?,realized_pnl_e6=?,trade_currency=?,
          cost_basis_e6=?,cost_basis_base_e6=?,realized_pnl_base_e6=?,version=version+1,updated_at=?
        WHERE account_id=? AND market=? AND symbol=? AND version=?
      `).run(
        nextSharesNumber, nextCostNumber, realizedPnlNumber, order.tradeCurrency, costBasisNumber,
        costBasisBaseNumber, realizedPnlBaseNumber, at, order.accountId, order.market, order.symbol, position.version
      );
      if (positionChanged.changes !== 1) throw tradingError('VERSION_CONFLICT', 'paper position version changed');
    } else {
      db.prepare(`
        INSERT INTO paper_positions(
          account_id,market,symbol,shares,avg_cost_e6,realized_pnl_e6,trade_currency,
          cost_basis_e6,cost_basis_base_e6,realized_pnl_base_e6,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        order.accountId,order.market,order.symbol,nextSharesNumber,nextCostNumber,realizedPnlNumber,
        order.tradeCurrency,costBasisNumber,costBasisBaseNumber,realizedPnlBaseNumber,at
      );
    }
    const cashChanged = db.prepare(`
      UPDATE paper_cash_balances SET available_e6=?,version=version+1,updated_at=?
      WHERE account_id=? AND currency=? AND version=?
    `).run(nextCashNumber,at,account.id,account.base_currency,cashBalance.version);
    if (!cashChanged.changes) throw tradingError('VERSION_CONFLICT', 'paper cash balance version changed');
    const changed = db.prepare(`
      UPDATE paper_accounts SET cash_e6=?,version=version+1,updated_at=?
      WHERE id=? AND version=? AND archived_at IS NULL
    `).run(nextCashNumber, at, account.id, account.version);
    if (!changed.changes) throw tradingError('VERSION_CONFLICT', 'paper account version changed');
    db.prepare(`
      INSERT INTO paper_ledger(id,account_id,entry_type,amount_e6,balance_after_e6,ref_type,ref_id,created_at)
      VALUES(?,?,?,?,?,'order',?,?)
    `).run(crypto.randomUUID(), order.accountId, order.side, ledgerAmountNumber, nextCashNumber, orderId, at);
    const confirmationChanged = db.prepare(`
      UPDATE paper_confirmations SET status='CONFIRMED',order_id=?,confirmed_at=?
      WHERE token_hash=? AND status='PREVIEWED'
    `).run(orderId, at, tokenHash);
    if (confirmationChanged.changes !== 1) throw tradingError('VERSION_CONFLICT', 'paper confirmation status changed');
    if (requiredOrigin === 'DECISION') {
      if (typeof decisionParticipant.afterConfirm !== 'function') {
        throw tradingError('DECISION_BINDING_UNAVAILABLE', 'decision order binder is unavailable');
      }
      decisionParticipant.afterConfirm({
        db,
        tokenHash,
        workflowCommandId,
        confirmation: { ...confirmation, order_id: orderId },
        order,
        context: order.decisionContext,
        orderId,
        previousShares: Number(position?.shares || 0),
        nextShares: nextSharesNumber,
        accountVersionAfter: account.version + 1,
        at
      });
    }
    return parseOrder(db.prepare(`
      SELECT o.*,a.alias AS account_alias FROM paper_orders o
      JOIN paper_accounts a ON a.id=o.account_id WHERE o.id=?
    `).get(orderId));
  });

  function confirmWithOrigin(confirmationInput, requiredOrigin) {
    const confirmationToken = typeof confirmationInput === 'object'
      ? confirmationInput?.confirmationToken
      : confirmationInput;
    const expectedAccountVersion = typeof confirmationInput === 'object' && confirmationInput?.expectedAccountVersion !== undefined
      ? Number(confirmationInput.expectedAccountVersion)
      : null;
    if (expectedAccountVersion !== null && (!Number.isSafeInteger(expectedAccountVersion) || expectedAccountVersion < 0)) {
      throw tradingError('INVALID_ARGUMENT', 'expectedAccountVersion must be a non-negative safe integer');
    }
    const token = String(confirmationToken || '').trim();
    if (!token || token.length > 256) throw tradingError('CONFIRMATION_REQUIRED', 'confirmation token is invalid');
    const target = requiredOrigin === 'DECISION' &&
      (confirmationInput?.expectedExecutionId !== undefined || confirmationInput?.workflowCommandId !== undefined)
      ? { expectedExecutionId: confirmationInput.expectedExecutionId, workflowCommandId: confirmationInput.workflowCommandId }
      : null;
    const result = confirmTransaction.immediate(requestHash(token), expectedAccountVersion, requiredOrigin, target);
    if (result?.expired) throw tradingError('CONFIRMATION_EXPIRED', 'confirmation token expired');
    return result;
  }

  function confirmOrder(confirmationInput) {
    return confirmWithOrigin(confirmationInput, 'MANUAL');
  }

  function confirmDecisionOrder(confirmationInput) {
    return confirmWithOrigin(confirmationInput, 'DECISION');
  }

  function executeOrder(input = {}) {
    const preview = previewOrder(input);
    return confirmOrder(preview.confirmationToken);
  }

  function getSummary(accountAlias) {
    const account = resolveAccount.get(String(accountAlias || '').trim());
    if (!account) return null;
    const positions = db.prepare(`
      SELECT market,symbol,shares,avg_cost_e6,realized_pnl_e6,trade_currency,
        cost_basis_e6,cost_basis_base_e6,realized_pnl_base_e6,version,updated_at
      FROM paper_positions WHERE account_id=? AND shares>0 ORDER BY market,symbol
    `).all(account.id).map((row) => ({
      market: row.market,
      symbol: row.symbol,
      shares: row.shares,
      tradeCurrency: row.trade_currency,
      avgCost: fromE6(row.avg_cost_e6),
      costBasis: fromE6(row.cost_basis_e6),
      costBasisBase: fromE6(row.cost_basis_base_e6),
      realizedPnl: fromE6(row.realized_pnl_e6),
      realizedPnlBase: fromE6(row.realized_pnl_base_e6),
      version: row.version,
      updatedAt: row.updated_at
    }));
    const balances = db.prepare(`
      SELECT currency,available_e6,version,updated_at FROM paper_cash_balances
      WHERE account_id=? ORDER BY currency
    `).all(account.id).map((row) => ({
      currency: row.currency,
      available: fromE6(row.available_e6),
      version: row.version,
      updatedAt: row.updated_at
    }));
    const orders = db.prepare(`
      SELECT o.*,a.alias AS account_alias FROM paper_orders o
      JOIN paper_accounts a ON a.id=o.account_id
      WHERE o.account_id=? ORDER BY o.created_at DESC LIMIT 20
    `).all(account.id).map((row) => parseOrder(row));
    const latestValuation = db.prepare(`
      SELECT * FROM paper_valuation_snapshots
      WHERE account_id=? AND account_version=? ORDER BY created_at DESC LIMIT 1
    `).get(account.id,account.version);
    return {
      accountId: account.alias,
      accountEntityId: account.id,
      baseCurrency: account.base_currency,
      initialCash: fromE6(account.initial_cash_e6),
      cash: fromE6(account.cash_e6),
      version: account.version,
      valuationVersion: account.valuation_version,
      balances,
      positions,
      orders,
      valuation: latestValuation ? {
        snapshotId: latestValuation.id,
        accountVersion: latestValuation.account_version,
        valuationVersion: latestValuation.valuation_version,
        baseCurrency: latestValuation.base_currency,
        cash: fromE6(latestValuation.cash_e6),
        marketValue: fromE6(latestValuation.market_value_e6),
        equity: fromE6(latestValuation.equity_e6),
        realizedPnl: fromE6(latestValuation.realized_pnl_e6),
        unrealizedPnl: fromE6(latestValuation.unrealized_pnl_e6),
        coveragePct: latestValuation.coverage_pct,
        status: latestValuation.status,
        quotedAt: latestValuation.quoted_at,
        createdAt: latestValuation.created_at
      } : null
    };
  }

  function getOrderByClientId(accountAlias, clientOrderId) {
    const alias = String(accountAlias || '').trim();
    const id = String(clientOrderId || '').trim();
    if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(alias)) throw tradingError('INVALID_ARGUMENT', 'invalid accountId');
    if (id.length < 8 || id.length > 128 || !/^[\x21-\x7E]+$/.test(id)) {
      throw tradingError('INVALID_ARGUMENT', 'invalid clientOrderId');
    }
    const row = db.prepare(`
      SELECT o.*,a.alias AS account_alias FROM paper_orders o
      JOIN paper_accounts a ON a.id=o.account_id
      WHERE a.alias=? AND o.client_order_id=?
      ORDER BY o.created_at DESC LIMIT 1
    `).get(alias,id);
    return row ? parseOrder(row,true) : null;
  }

  function collectionValues(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') return Object.entries(value).map(([key, item]) => {
      const [marketOrFrom, symbolOrTo] = key.split(':');
      return { market: marketOrFrom, symbol: symbolOrTo, from: marketOrFrom, to: symbolOrTo, ...(item || {}) };
    });
    return [];
  }

  function findMarkQuote(quotes, market, symbol) {
    return quotes.find((quote) =>
      String(quote.market || '').toUpperCase() === market
      && String(quote.symbol || '').toUpperCase() === symbol
    );
  }

  function findMarkFx(fxQuotes, fromCurrency, toCurrency, quoteAgeLimitMs) {
    if (fromCurrency === toCurrency) return { rateE9: FX_SCALE, capturedAt: now(), source: 'identity', fresh: true };
    const fx = fxQuotes.find((quote) =>
      String(quote.from || quote.fromCurrency || '').toUpperCase() === fromCurrency
      && String(quote.to || quote.toCurrency || '').toUpperCase() === toCurrency
    );
    if (!fx) return null;
    const capturedAt = Number(fx.capturedAt);
    if (!Number.isFinite(capturedAt) || now() - capturedAt < -1000) return null;
    let rateE9;
    try { rateE9 = toE9(fx.rate, 'fx.rate'); } catch { return null; }
    return {
      rateE9,
      capturedAt,
      source: String(fx.source || 'unknown').slice(0,80),
      fresh: now() - capturedAt <= quoteAgeLimitMs
    };
  }

  const persistValuationTransaction = db.transaction((account, valuation, bucketAt) => {
    const latest = db.prepare('SELECT version,valuation_version FROM paper_accounts WHERE id=? AND archived_at IS NULL').get(account.id);
    if (!latest || latest.version !== account.version) throw tradingError('VERSION_CONFLICT', 'account changed during valuation');
    const valuationVersion = latest.valuation_version + 1;
    const existing = db.prepare(`
      SELECT id FROM paper_valuation_snapshots WHERE account_id=? AND bucket_at=?
    `).get(account.id,bucketAt);
    const snapshotId = existing?.id || crypto.randomUUID();
    if (existing) {
      db.prepare('DELETE FROM paper_position_marks WHERE snapshot_id=?').run(snapshotId);
      db.prepare(`
        UPDATE paper_valuation_snapshots SET account_version=?,valuation_version=?,base_currency=?,
          cash_e6=?,market_value_e6=?,equity_e6=?,realized_pnl_e6=?,unrealized_pnl_e6=?,
          coverage_pct=?,status=?,quoted_at=?,created_at=? WHERE id=?
      `).run(
        account.version,valuationVersion,account.base_currency,valuation.cashE6,valuation.marketValueE6,
        valuation.equityE6,valuation.realizedPnlE6,valuation.unrealizedPnlE6,valuation.coveragePct,
        valuation.status,valuation.quotedAt,now(),snapshotId
      );
    } else {
      db.prepare(`
        INSERT INTO paper_valuation_snapshots(
          id,account_id,account_version,valuation_version,base_currency,cash_e6,market_value_e6,
          equity_e6,realized_pnl_e6,unrealized_pnl_e6,coverage_pct,status,quoted_at,bucket_at,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        snapshotId,account.id,account.version,valuationVersion,account.base_currency,valuation.cashE6,
        valuation.marketValueE6,valuation.equityE6,valuation.realizedPnlE6,valuation.unrealizedPnlE6,
        valuation.coveragePct,valuation.status,valuation.quotedAt,bucketAt,now()
      );
    }
    for (const mark of valuation.marks) db.prepare(`
      INSERT INTO paper_position_marks(
        snapshot_id,market,symbol,price_e6,currency,fx_rate_e9,market_value_e6,
        unrealized_pnl_e6,quote_source,quote_status
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(
      snapshotId,mark.market,mark.symbol,mark.priceE6,mark.currency,mark.fxRateE9,
      mark.marketValueE6,mark.unrealizedPnlE6,mark.quoteSource,mark.quoteStatus
    );
    db.prepare('UPDATE paper_accounts SET valuation_version=?,updated_at=? WHERE id=?')
      .run(valuationVersion,now(),account.id);
    return { snapshotId, valuationVersion };
  });

  // Time: O(p * (q + f)); Space: O(p). Provider I/O must be completed before this call.
  function valueAccount(accountAlias, options = {}) {
    const account = resolveAccount.get(String(accountAlias || '').trim());
    if (!account) return null;
    const quotes = collectionValues(options.quotes);
    const fxQuotes = collectionValues(options.fxQuotes);
    const requestedQuoteAge = Number(options.maxQuoteAgeMs ?? maxQuoteAgeMs);
    if (!Number.isFinite(requestedQuoteAge) || requestedQuoteAge < 1000 || requestedQuoteAge > 24 * 60 * 60 * 1000) {
      throw tradingError('INVALID_ARGUMENT', 'maxQuoteAgeMs must be between 1000 and 86400000');
    }
    const requestedFxAge = Number(options.maxFxAgeMs ?? maxFxAgeMs);
    if (!Number.isFinite(requestedFxAge) || requestedFxAge < requestedQuoteAge || requestedFxAge > 24 * 60 * 60 * 1000) {
      throw tradingError('INVALID_ARGUMENT', 'maxFxAgeMs must be between maxQuoteAgeMs and 86400000');
    }
    const positions = db.prepare(`
      SELECT * FROM paper_positions WHERE account_id=? AND shares>0 ORDER BY market,symbol
    `).all(account.id);
    const realizedRow = db.prepare(`
      SELECT COALESCE(SUM(realized_pnl_base_e6),0) AS amount FROM paper_positions WHERE account_id=?
    `).get(account.id);
    const cashRow = db.prepare(`
      SELECT available_e6 FROM paper_cash_balances WHERE account_id=? AND currency=?
    `).get(account.id,account.base_currency);
    if (!cashRow) throw tradingError('DATA_INTEGRITY_ERROR', 'base currency cash balance is missing');
    const marks = [];
    const missingSymbols = [];
    let freshCount = 0;
    let pricedCount = 0;
    let marketValue = 0n;
    let unrealizedPnl = 0n;
    let quotedAt = null;
    for (const position of positions) {
      const supplied = findMarkQuote(quotes,position.market,position.symbol);
      const capturedAt = Number(supplied?.capturedAt);
      let priceE6;
      try { priceE6 = supplied ? toE6(supplied.price,'quote.price') : 0; } catch { priceE6 = 0; }
      const quoteCurrency = supplied ? String(supplied.currency || position.trade_currency).toUpperCase() : '';
      const quoteUsable = priceE6 > 0 && Number.isFinite(capturedAt) && now() - capturedAt >= -1000
        && quoteCurrency === position.trade_currency;
      const fx = quoteUsable ? findMarkFx(fxQuotes,position.trade_currency,account.base_currency,requestedFxAge) : null;
      if (!quoteUsable || !fx) {
        missingSymbols.push({ market: position.market, symbol: position.symbol, reason: !quoteUsable ? 'QUOTE_MISSING' : 'FX_RATE_MISSING' });
        continue;
      }
      const quoteFresh = now() - capturedAt <= requestedQuoteAge;
      const fresh = quoteFresh && fx.fresh;
      const tradeValue = BigInt(position.shares) * BigInt(priceE6);
      const baseValue = divRound(tradeValue * BigInt(fx.rateE9),FX_SCALE);
      const markPnl = baseValue - BigInt(storedInteger(position.cost_basis_base_e6,'position base cost'));
      marketValue += baseValue;
      unrealizedPnl += markPnl;
      pricedCount += 1;
      if (fresh) freshCount += 1;
      quotedAt = quotedAt === null ? capturedAt : Math.min(quotedAt,capturedAt);
      marks.push({
        market: position.market,
        symbol: position.symbol,
        shares: position.shares,
        currency: position.trade_currency,
        priceE6,
        fxRateE9: fx.rateE9,
        marketValueE6: safeIntegerFromBigInt(baseValue,'position market value'),
        unrealizedPnlE6: safeIntegerFromBigInt(markPnl,'position unrealized pnl'),
        quoteSource: String(supplied.source || 'unknown').slice(0,80),
        quoteCapturedAt: capturedAt,
        quoteStatus: fresh ? 'FRESH' : 'STALE'
      });
    }
    const positionCount = positions.length;
    const status = positionCount === 0 || freshCount === positionCount
      ? 'FRESH'
      : (pricedCount === positionCount && freshCount < positionCount ? 'STALE' : 'PARTIAL');
    const coveragePct = positionCount ? Number(((pricedCount / positionCount) * 100).toFixed(2)) : 100;
    const cashE6 = storedInteger(cashRow.available_e6,'cash balance');
    const marketValueE6 = safeIntegerFromBigInt(marketValue,'market value');
    const unrealizedPnlE6 = safeIntegerFromBigInt(unrealizedPnl,'unrealized pnl');
    const realizedPnlE6 = storedInteger(realizedRow.amount,'realized pnl');
    const equityE6 = safeIntegerFromBigInt(BigInt(cashE6) + marketValue,'account equity');
    const valuation = {
      accountId: account.alias,
      accountEntityId: account.id,
      accountVersion: account.version,
      valuationVersion: account.valuation_version,
      baseCurrency: account.base_currency,
      cashE6,
      marketValueE6,
      equityE6,
      realizedPnlE6,
      unrealizedPnlE6,
      cash: fromE6(cashE6),
      marketValue: fromE6(marketValueE6),
      equity: fromE6(equityE6),
      realizedPnl: fromE6(realizedPnlE6),
      unrealizedPnl: fromE6(unrealizedPnlE6),
      coveragePct,
      status,
      quotedAt,
      missingSymbols,
      marks,
      positions: marks.map((mark) => ({
        market: mark.market,
        symbol: mark.symbol,
        shares: mark.shares,
        markPrice: fromE6(mark.priceE6),
        marketValue: fromE6(mark.marketValueE6),
        unrealizedPnl: fromE6(mark.unrealizedPnlE6),
        currency: mark.currency,
        quoteStatus: mark.quoteStatus,
        quoteCapturedAt: mark.quoteCapturedAt
      }))
    };
    if (options.persist) {
      const bucketMs = Math.max(1000,Number(options.bucketMs || 60_000));
      const persisted = persistValuationTransaction.immediate(account,valuation,Math.floor(now() / bucketMs) * bucketMs);
      valuation.snapshotId = persisted.snapshotId;
      valuation.valuationVersion = persisted.valuationVersion;
    }
    return valuation;
  }

  const resetTransaction = db.transaction((alias, initialCashE6, currency, expectedAccountId, expectedVersion, resetId, resetHash) => {
    if (resetId) {
      const replay = db.prepare('SELECT * FROM paper_account_resets WHERE reset_id=?').get(resetId);
      if (replay) {
        if (replay.request_hash !== resetHash) throw tradingError('IDEMPOTENCY_CONFLICT', 'resetId was used with different reset data');
        const currentAlias = resolveAccount.get(alias);
        if (!currentAlias || currentAlias.id !== replay.new_account_id) {
          throw tradingError('VERSION_CONFLICT', 'reset was already applied but the alias has moved again');
        }
        return { ...getSummary(alias), idempotencyReplayed: true };
      }
    }
    const current = resolveAccount.get(alias);
    const at = now();
    if (expectedAccountId && current?.id !== expectedAccountId) throw tradingError('VERSION_CONFLICT', 'expected account id does not match');
    if (expectedVersion !== null && expectedVersion !== undefined && current?.version !== expectedVersion) {
      throw tradingError('VERSION_CONFLICT', 'expected account version does not match');
    }
    if (current) {
      const archived = db.prepare(`
        UPDATE paper_accounts SET archived_at=?,updated_at=? WHERE id=? AND version=? AND archived_at IS NULL
      `).run(at,at,current.id,current.version);
      if (!archived.changes) throw tradingError('VERSION_CONFLICT', 'paper account changed during reset');
      db.prepare(`
        UPDATE paper_confirmations SET status='EXPIRED'
        WHERE account_id=? AND status='PREVIEWED'
      `).run(current.id);
    }
    const id = `${alias}@${at}_${crypto.randomBytes(3).toString('hex')}`;
    db.prepare(`
      INSERT INTO paper_accounts(id,alias,base_currency,initial_cash_e6,cash_e6,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)
    `).run(id, alias, currency, initialCashE6, initialCashE6, at, at);
    db.prepare(`
      INSERT INTO paper_cash_balances(account_id,currency,available_e6,updated_at)
      VALUES(?,?,?,?)
    `).run(id,currency,initialCashE6,at);
    db.prepare(`
      INSERT INTO paper_account_aliases(alias,account_id) VALUES(?,?)
      ON CONFLICT(alias) DO UPDATE SET account_id=excluded.account_id
    `).run(alias, id);
    if (resetId) db.prepare(`
      INSERT INTO paper_account_resets(reset_id,alias,previous_account_id,new_account_id,request_hash,created_at)
      VALUES(?,?,?,?,?,?)
    `).run(resetId,alias,current?.id || null,id,resetHash,at);
    return { ...getSummary(alias), idempotencyReplayed: false };
  });

  function resetAccount(input = {}) {
    const alias = String(input.accountId || '').trim();
    if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(alias)) throw tradingError('INVALID_ARGUMENT', 'invalid accountId');
    const initialCashE6 = toE6(input.initialCash ?? 100000, 'initialCash');
    if (initialCashE6 <= 0) throw tradingError('INVALID_ARGUMENT', 'initialCash must be positive');
    const currency = currencyCode(input.currency || 'CNY');
    const expectedAccountId = input.expectedAccountId ? String(input.expectedAccountId).trim() : null;
    const expectedVersion = input.expectedVersion ?? input.expectedAccountVersion ?? null;
    if (expectedVersion !== null && (!Number.isSafeInteger(Number(expectedVersion)) || Number(expectedVersion) < 0)) {
      throw tradingError('INVALID_ARGUMENT', 'expectedVersion must be a non-negative safe integer');
    }
    const resetId = input.resetId ? String(input.resetId).trim() : null;
    if (resetId && (resetId.length < 8 || resetId.length > 128 || !/^[\x21-\x7E]+$/.test(resetId))) {
      throw tradingError('INVALID_ARGUMENT', 'resetId must be 8-128 visible ASCII characters');
    }
    const resetHash = requestHash({ alias, initialCashE6, currency, expectedAccountId, expectedVersion: expectedVersion === null ? null : Number(expectedVersion) });
    return resetTransaction.immediate(
      alias,initialCashE6,currency,expectedAccountId,
      expectedVersion === null ? null : Number(expectedVersion),resetId,resetHash
    );
  }

  function getAccount(accountAlias, options = {}) {
    const summary = getSummary(accountAlias);
    if (!summary) return null;
    if (options.quotes || options.fxQuotes) summary.valuation = valueAccount(accountAlias,options);
    return summary;
  }

  function close() {
    db.close();
  }

  return {
    dbPath,
    ensureAccount,
    estimateOrder,
    previewOrder,
    previewDecisionOrder,
    confirmOrder,
    confirmDecisionOrder,
    executeOrder,
    getSummary,
    getAccount,
    getOrderByClientId,
    valueAccount,
    markToMarket: valueAccount,
    resetAccount,
    close
  };
}

module.exports = {
  SCALE,
  FX_SCALE,
  createPaperTrading,
  fromE6,
  toE6
};
