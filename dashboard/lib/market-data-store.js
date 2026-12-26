'use strict';

const { createHash } = require('node:crypto');
const { MARKETS, UNIVERSE } = require('./market-service');
const { resolveStock } = require('./market-data-source');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
const positive = n => Number.isFinite(n) && n > 0;
const timestamp = n => Number.isSafeInteger(n) && n > 0;
const plainText = (s, limit) => typeof s === 'string' && s.trim().length > 0 &&
  s.length <= limit && !/[\u0000-\u001f\u007f]/u.test(s);

function normalizedRows(bars) {
  const invalid = () => fail('INVALID_HISTORY', '日线批次无效，请重新核验来源');
  if (!Array.isArray(bars) || !bars.length || bars.length > 20_000) invalid();
  const byDate = new Map();
  for (const row of bars) {
    if (!row || typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) invalid();
    const date = new Date(row.date + 'T00:00:00Z');
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== row.date) invalid();
    const { open, high, low, close } = row;
    const volume = row.volume ?? null;
    if (![open, high, low, close].every(positive) || low > Math.min(open, close) || high < Math.max(open, close) ||
        (volume !== null && (!Number.isFinite(volume) || volume < 0))) invalid();
    const canonical = { date: row.date, open, high, low, close, volume };
    const previous = byDate.get(row.date);
    if (previous && ['open', 'high', 'low', 'close', 'volume'].some(k => previous[k] !== canonical[k])) invalid();
    byDate.set(row.date, canonical);
  }
  return [...byDate.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
}

function publicInstrument(row) {
  const { aliases_json, ...fields } = row;
  return { ...fields, aliases: JSON.parse(aliases_json) };
}

const schema = `
  CREATE TABLE IF NOT EXISTS md_database(data_mode TEXT NOT NULL CHECK(data_mode IN ('demo','live')),
    singleton INTEGER PRIMARY KEY CHECK(singleton=1));
  CREATE TABLE IF NOT EXISTS md_instruments(
    id TEXT PRIMARY KEY, mode TEXT NOT NULL, exchange TEXT NOT NULL, type TEXT NOT NULL CHECK(type='stock'),
    symbol TEXT NOT NULL, provider_symbol TEXT NOT NULL, currency TEXT NOT NULL, name TEXT NOT NULL,
    origin TEXT NOT NULL CHECK(origin IN ('seed','verified','demo')), aliases_json TEXT NOT NULL, search_text TEXT NOT NULL,
    UNIQUE(mode, exchange, type, symbol));
  CREATE INDEX IF NOT EXISTS md_catalog_order ON md_instruments(mode,symbol,exchange,id);
  CREATE TABLE IF NOT EXISTS md_quotes(
    instrument_id TEXT PRIMARY KEY REFERENCES md_instruments(id), price REAL NOT NULL CHECK(price>0),
    currency TEXT NOT NULL, source TEXT NOT NULL, captured_at INTEGER NOT NULL, received_at INTEGER NOT NULL,
    returned_provider_symbol TEXT);
  CREATE TABLE IF NOT EXISTS md_history(
    id TEXT PRIMARY KEY, instrument_id TEXT NOT NULL REFERENCES md_instruments(id), source TEXT NOT NULL,
    interval TEXT NOT NULL, price_basis TEXT NOT NULL, bars_json TEXT NOT NULL, received_at INTEGER NOT NULL,
    sync_order INTEGER NOT NULL UNIQUE, returned_provider_symbol TEXT);
  CREATE INDEX IF NOT EXISTS md_latest ON md_history(instrument_id,sync_order DESC);
  CREATE INDEX IF NOT EXISTS md_series ON md_history(instrument_id,source,interval,price_basis,sync_order DESC);
  CREATE TABLE IF NOT EXISTS md_attempts(
    instrument_id TEXT NOT NULL REFERENCES md_instruments(id), kind TEXT NOT NULL CHECK(kind IN ('quote','history')),
    ok INTEGER NOT NULL CHECK(ok IN (0,1)), at INTEGER NOT NULL, code TEXT, message TEXT, last_success_at INTEGER,
    PRIMARY KEY(instrument_id,kind));
  CREATE TABLE IF NOT EXISTS md_receipts(
    key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL);
`;
const fields = 'id,mode,exchange,type,symbol,provider_symbol AS providerSymbol,currency,name,origin,aliases_json';

// db is a dedicated, borrowed SQLite connection. Its owner chooses the file and closes it.
function createMarketDataStore({ db, dataMode, now = Date.now }) {
  if (dataMode !== 'demo' && dataMode !== 'live') fail('INVALID_ARGUMENT', '请选择真实或演示数据模式');
  function addInstrument(i, name, origin) {
    const aliases = new Set([i.symbol, i.providerSymbol, ...(i.aliases || [])]);
    if (i.mode === 'hk') {
      aliases.add(String(Number(i.symbol)));
      aliases.add(i.symbol + '.HK');
    }
    const lookup = [name, ...aliases].join('\n').toLowerCase();
    add.run(i.id, i.mode, i.exchange, 'stock', i.symbol, i.providerSymbol, i.currency, name, origin, JSON.stringify([...aliases]), lookup);
  }
  let add;
  db.pragma('foreign_keys = ON');
  db.transaction(() => {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND substr(name,1,7)!='sqlite_'").all();
    if (tables.length && !tables.some(t => t.name === 'md_database')) {
      fail('DATA_MODE_MISMATCH', '指定文件不是独立的行情数据库');
    }
    db.exec(schema);
    const saved = db.prepare('SELECT data_mode FROM md_database WHERE singleton=1').get();
    if (saved && saved.data_mode !== dataMode) fail('DATA_MODE_MISMATCH', '不能跨模式打开行情库');
    if (!saved) db.prepare('INSERT INTO md_database(singleton,data_mode) VALUES(1,?)').run(dataMode);
    if (!db.pragma('table_info(md_attempts)').some(c => c.name === 'last_success_at')) {
      // Early builds kept only the last attempt and first snapshot reception. Recover only
      // times still evidenced by either row, never infer a successful sync from a failure.
      db.exec(`ALTER TABLE md_attempts ADD COLUMN last_success_at INTEGER;
        UPDATE md_attempts SET last_success_at=CASE
          WHEN ok=1 THEN at
          WHEN kind='quote' THEN (SELECT received_at FROM md_quotes q WHERE q.instrument_id=md_attempts.instrument_id)
          ELSE (SELECT MAX(received_at) FROM md_history h WHERE h.instrument_id=md_attempts.instrument_id)
        END`);
    }
    // A requested symbol is not evidence of what the provider actually returned.
    for (const table of ['md_quotes', 'md_history']) {
      if (!db.pragma('table_info(' + table + ')').some(c => c.name === 'returned_provider_symbol')) {
        db.exec('ALTER TABLE ' + table + ' ADD COLUMN returned_provider_symbol TEXT');
      }
    }
    add = db.prepare(`INSERT INTO md_instruments(id,mode,exchange,type,symbol,provider_symbol,currency,name,origin,aliases_json,search_text)
                      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`);
    for (const sample of UNIVERSE) addInstrument(resolveStock(sample.mode, sample.symbol), sample.name, 'seed');
  }).immediate();

  const find = db.prepare('SELECT ' + fields + ' FROM md_instruments WHERE id=?');
  const quoteById = db.prepare(`SELECT price,currency,source,captured_at AS capturedAt,received_at AS receivedAt,
    returned_provider_symbol AS returnedProviderSymbol FROM md_quotes WHERE instrument_id=?`);
  const writeQuote = db.prepare(`INSERT INTO md_quotes(instrument_id,price,currency,source,captured_at,received_at,returned_provider_symbol)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(instrument_id) DO UPDATE SET price=excluded.price,currency=excluded.currency,
    source=excluded.source,captured_at=excluded.captured_at,received_at=excluded.received_at,returned_provider_symbol=excluded.returned_provider_symbol`);
  const latestHistory = db.prepare('SELECT * FROM md_history WHERE instrument_id=? ORDER BY sync_order DESC LIMIT 1');
  // A → B → A makes A current again without replacing its content or first reception time.
  const writeHistory = db.prepare(`INSERT INTO md_history(id,instrument_id,source,interval,price_basis,bars_json,received_at,returned_provider_symbol,sync_order)
    VALUES(?,?,?,?,?,?,?,?,(SELECT COALESCE(MAX(sync_order),0)+1 FROM md_history))
    ON CONFLICT(id) DO UPDATE SET sync_order=excluded.sync_order`);
  const prune = db.prepare(`DELETE FROM md_history WHERE id IN (SELECT id FROM md_history
    WHERE instrument_id=? AND source=? AND interval=? AND price_basis=? ORDER BY sync_order DESC LIMIT -1 OFFSET 2)`);
  const writeAttempt = db.prepare(`INSERT INTO md_attempts(instrument_id,kind,ok,at,code,message,last_success_at)
    VALUES(@id,@kind,@ok,@at,@code,@message,CASE WHEN @ok THEN @at END)
    ON CONFLICT(instrument_id,kind) DO UPDATE SET
      ok=CASE WHEN excluded.at>=at THEN excluded.ok ELSE ok END,
      code=CASE WHEN excluded.at>=at THEN excluded.code ELSE code END,
      message=CASE WHEN excluded.at>=at THEN excluded.message ELSE message END,
      at=MAX(at,excluded.at),
      last_success_at=COALESCE(MAX(last_success_at,excluded.last_success_at),last_success_at,excluded.last_success_at)`);
  const attemptsById = db.prepare('SELECT kind,ok,at,code,message,last_success_at AS lastSuccessAt FROM md_attempts WHERE instrument_id=?');
  const receiptByKey = db.prepare('SELECT fingerprint,status,body FROM md_receipts WHERE key=?');
  const writeReceipt = db.prepare('INSERT INTO md_receipts(key,fingerprint,status,body) VALUES(?,?,?,?)');

  // Four static query shapes keep unfiltered paging indexed, and literal substring search treats SQL wildcards as text.
  const listing = [0, 1, 2, 3].map(mask => {
    const where = [mask & 1 && 'mode=@mode', mask & 2 && 'instr(search_text,@q)>0'].filter(Boolean);
    const from = ' FROM md_instruments' + (where.length ? ' WHERE ' + where.join(' AND ') : '');
    return {
      count: db.prepare('SELECT COUNT(*) AS n' + from),
      page: db.prepare('SELECT ' + fields + from + ' ORDER BY mode,symbol,exchange,id LIMIT @limit OFFSET @offset'),
    };
  });
  function list({ mode, q = '', limit = 50, offset = 0 } = {}) {
    if (mode === 'fusion') mode = undefined;
    if ((mode !== undefined && !Object.hasOwn(MARKETS, mode)) || typeof q !== 'string' || q.length > 200 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
      fail('INVALID_ARGUMENT', '行情目录查询参数或分页范围无效');
    }
    q = q.trim().toLowerCase();
    const filters = { ...(mode && { mode }), ...(q && { q }) };
    const { count, page } = listing[Number(!!mode) + 2 * Number(!!q)];
    return { items: page.all({ ...filters, limit, offset }).map(publicInstrument), total: count.get(filters).n, limit, offset, dataMode };
  }

  function detail(id) {
    const row = find.get(id);
    if (!row) return null;
    const q = quoteById.get(id);
    const h = latestHistory.get(id);
    const bars = h ? JSON.parse(h.bars_json) : null;
    const attempts = { quote: null, history: null };
    for (const a of attemptsById.all(id)) {
      attempts[a.kind] = { ok: Boolean(a.ok), at: a.at, lastSuccessAt: a.lastSuccessAt, ...(!a.ok && { code: a.code, message: a.message }) };
    }
    const quoteAge = q ? now() - q.capturedAt : null;
    return {
      instrument: publicInstrument(row), dataMode, attempts,
      quote: q ? { ...q, freshness: dataMode === 'demo' ? 'DEMO' : quoteAge >= 0 && quoteAge <= 60_000 ? 'FRESH' : 'STALE' } : null,
      history: h ? {
        id: h.id, source: h.source, interval: h.interval, priceBasis: h.price_basis, bars, receivedAt: h.received_at, returnedProviderSymbol: h.returned_provider_symbol,
        startDate: bars[0].date, endDate: bars.at(-1).date, count: bars.length, missingVolumeCount: bars.filter(b => b.volume === null).length,
      } : null,
    };
  }

  function checkSource(i, payload, code) {
    const canonical = resolveStock(i.mode, i.symbol);
    if (['id','mode','symbol','exchange','type','currency','providerSymbol'].some(k => canonical[k] !== i[k]) ||
        !payload || ['mode','symbol','providerSymbol','currency'].some(k => payload[k] !== canonical[k]) ||
        ['id','exchange','type'].some(k => payload[k] !== undefined && payload[k] !== canonical[k])) {
      fail('IDENTITY_MISMATCH', '行情来源与证券身份或币种不符');
    }
    if (!plainText(payload.source, 80)) fail(code, '行情缺少有效来源');
    if ((payload.source.toUpperCase() === 'DEMO') !== (dataMode === 'demo') ||
        (payload.dataMode !== undefined && payload.dataMode !== dataMode)) {
      fail('DATA_MODE_MISMATCH', '行情来源与数据库模式不符');
    }
    return canonical;
  }
  function returnedSymbol(i, payload) {
    const actual = payload.returnedProviderSymbol;
    if (dataMode !== 'live' || actual == null) return null;
    // Yahoo sometimes spells HK's prefix with a different number of zeroes.
    if (actual !== i.providerSymbol && !(i.mode === 'hk' && typeof actual === 'string' &&
        /^\d{1,5}\.HK$/.test(actual) && Number(actual.split('.')[0]) === Number(i.symbol))) {
      fail('IDENTITY_MISMATCH', '行情源实际返回的证券代码与目录不符');
    }
    return actual;
  }
  const saveQuote = db.transaction((i, q, at, { allowInsert = false } = {}) => {
    const canonical = checkSource(i, q, 'INVALID_QUOTE');
    const receivedAt = q.receivedAt ?? at, actual = returnedSymbol(i, q);
    if (!timestamp(at) || !timestamp(receivedAt) || receivedAt > at || !timestamp(q.capturedAt) ||
        q.capturedAt > receivedAt || !positive(q.price) || q.currency !== i.currency) {
      fail('INVALID_QUOTE', '报价价格、币种或原始时间无效');
    }
    if (!find.get(i.id)) {
      if (!allowInsert) fail('INSTRUMENT_NOT_FOUND', '请先验证并加入本地目录');
      addInstrument(canonical, [q.name, i.name].find(n => plainText(n, 200)) || i.symbol, dataMode === 'demo' ? 'demo' : 'verified');
    }
    const last = quoteById.get(i.id);
    if (last && (q.capturedAt < last.capturedAt || (q.capturedAt === last.capturedAt && q.price !== last.price))) {
      fail('OUTDATED_QUOTE', '较旧或同一时刻冲突的报价不能覆盖成功记录');
    }
    if (!last || q.capturedAt !== last.capturedAt || q.source !== last.source) {
      writeQuote.run(i.id, q.price, i.currency, q.source, q.capturedAt, receivedAt, actual);
    }
    writeAttempt.run({ id:i.id, kind:'quote', ok:1, at, code:null, message:null });
  });
  const saveHistory = db.transaction((i, h, at) => {
    checkSource(i, h, 'INVALID_HISTORY');
    if (!find.get(i.id)) fail('INSTRUMENT_NOT_FOUND', '请先验证并加入本地目录');
    const receivedAt = h.receivedAt ?? at, actual = returnedSymbol(i, h);
    if (!timestamp(at) || !timestamp(receivedAt) || receivedAt > at || h.interval !== '1d' || !plainText(h.priceBasis, 80)) {
      fail('INVALID_HISTORY', '日线周期、价格口径或接收时间无效');
    }
    const bars = normalizedRows(h.bars);
    const series = [i.id, h.source, h.interval, h.priceBasis];
    const id = createHash('sha256').update(JSON.stringify([...series, bars])).digest('hex');
    writeHistory.run(id, ...series, JSON.stringify(bars), receivedAt, actual);
    prune.run(...series);
    writeAttempt.run({ id:i.id, kind:'history', ok:1, at, code:null, message:null });
  });
  function recordFailure(i, kind, error, at) {
    if (!['quote','history'].includes(kind) || !timestamp(at) || !plainText(error?.code, 80) || !plainText(error?.message, 240)) {
      fail('INVALID_ARGUMENT', '行情失败记录无效');
    }
    // Never enroll unverified input, including when verification itself fails.
    if (find.get(i.id)) writeAttempt.run({ id:i.id, kind, ok:0, at, code:error.code, message:error.message });
  }
  function replay(key, fingerprint) {
    if (!plainText(key, 128) || !plainText(fingerprint, 512)) fail('INVALID_ARGUMENT', '幂等键或操作指纹无效');
    const row = receiptByKey.get(key);
    if (!row) return null;
    if (row.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', '此幂等键已用于不同操作');
    return { status: row.status, body: JSON.parse(row.body) };
  }
  // Receipts survive restart, with no automatic expiry. Only store compact operation metadata:
  // the caller may present today's local detail on replay, without repeating the provider call.
  const remember = db.transaction((key, fingerprint, response) => {
    const saved = replay(key, fingerprint);
    if (saved) return saved;
    const body = JSON.stringify(response?.body);
    if (!Number.isInteger(response?.status) || response.status < 100 || response.status > 599 ||
        !body || Buffer.byteLength(body) > 4096) fail('INVALID_ARGUMENT', '仅可保存简短操作回执');
    writeReceipt.run(key, fingerprint, response.status, body);
    return { status: response.status, body: JSON.parse(body) };
  });

  return { list, detail, saveQuote: saveQuote.immediate, saveHistory: saveHistory.immediate, recordFailure, replay, remember: remember.immediate };
}

module.exports = { createMarketDataStore };
