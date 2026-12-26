'use strict';

const MARKETS = new Set(['cn', 'hk', 'jp', 'kr']);
const HAS_OWN = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function storeError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function invalid(message) {
  throw storeError('INVALID_ARGUMENT', message);
}

function validateObject(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    invalid(`${label} must be an object`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (!allowed.includes(key)) invalid(`Unknown ${label} field: ${String(key)}`);
  }
}

function text(value, limit, name, { empty = true, multiline = false, trim = true } = {}) {
  if (typeof value !== 'string' || value.length > limit) invalid(`${name} must be a string of at most ${limit} characters`);
  const forbidden = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : CONTROL_CHARACTERS;
  if (forbidden.test(value)) invalid(`${name} contains control characters`);
  const normalized = trim ? value.trim() : value;
  if (!empty && !normalized) invalid(`${name} must not be empty`);
  return normalized;
}

function market(value) {
  if (!MARKETS.has(value)) invalid('mode must be cn, hk, jp, or kr');
  return value;
}

function symbol(value) {
  const normalized = text(value, 32, 'symbol', { empty: false });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(normalized)) invalid('symbol contains unsafe characters');
  return normalized.toUpperCase();
}

function normalizeMutation(operation, input) {
  const allowed = ['mode', 'symbol', 'idempotencyKey', 'actor'];
  if (operation !== 'add') allowed.push('expectedVersion');
  if (operation === 'update') allowed.push('groupName', 'tags', 'notes');
  validateObject(input, allowed, operation);
  const normalized = {
    mode: market(input.mode),
    symbol: symbol(input.symbol),
    actor: input.actor === undefined ? 'workbench' : text(input.actor, 128, 'actor', { empty: false }),
  };
  if (input.idempotencyKey !== undefined) {
    if (typeof input.idempotencyKey !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(input.idempotencyKey)) {
      invalid('idempotencyKey must contain 8–128 visible ASCII characters');
    }
    normalized.idempotencyKey = input.idempotencyKey;
  }
  if (operation !== 'add') {
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) invalid('expectedVersion must be a nonnegative safe integer');
    normalized.expectedVersion = input.expectedVersion;
  }
  if (operation === 'update') {
    if (HAS_OWN(input, 'groupName')) normalized.groupName = text(input.groupName, 64, 'groupName');
    if (HAS_OWN(input, 'tags')) {
      if (!Array.isArray(input.tags) || input.tags.length > 12) invalid('tags must be an array of at most 12 strings');
      normalized.tags = [...new Set(Array.from(input.tags, (tag) => text(tag, 32, 'tag', { empty: false })))];
    }
    if (HAS_OWN(input, 'notes')) normalized.notes = text(input.notes, 4000, 'notes', { multiline: true, trim: false });
  }
  return normalized;
}

function toItem(row) {
  return {
    id: `watch:${row.mode}:${row.symbol}`,
    mode: row.mode,
    symbol: row.symbol,
    created_at: row.created_at,
    version: row.version,
    groupName: row.group_name,
    tags: JSON.parse(row.tags_json),
    notes: row.notes,
  };
}

function snapshot(row) {
  return row ? JSON.stringify({ ...toItem(row), deleted_at: row.deleted_at }) : null;
}

function createWatchlistStore(options = {}) {
  validateObject(options, ['db', 'now'], 'store');
  const { db, now = Date.now } = options;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function'
    || typeof db.pragma !== 'function' || typeof db.transaction !== 'function' || db.open === false) {
    invalid('db must be an open better-sqlite3 connection');
  }
  if (typeof now !== 'function') invalid('now must be a function');

  db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS watchlist(mode TEXT NOT NULL,symbol TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(mode,symbol))');
    const columns = new Set(db.pragma('table_info(watchlist)').map((column) => column.name));
    for (const [name, definition] of Object.entries({
      version: 'INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0)',
      group_name: "TEXT NOT NULL DEFAULT ''",
      tags_json: "TEXT NOT NULL DEFAULT '[]'",
      notes: "TEXT NOT NULL DEFAULT ''",
      deleted_at: 'INTEGER',
    })) {
      if (!columns.has(name)) db.exec(`ALTER TABLE watchlist ADD COLUMN ${name} ${definition}`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS watchlist_audit(
        id INTEGER PRIMARY KEY,
        operation TEXT NOT NULL CHECK(operation IN ('add','update','remove','restore')),
        mode TEXT NOT NULL,
        symbol TEXT NOT NULL,
        actor TEXT NOT NULL,
        idempotency_key TEXT,
        before_json TEXT,
        after_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS watchlist_audit_no_update
        BEFORE UPDATE ON watchlist_audit BEGIN SELECT RAISE(ABORT, 'watchlist audit is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS watchlist_audit_no_delete
        BEFORE DELETE ON watchlist_audit BEGIN SELECT RAISE(ABORT, 'watchlist audit is immutable'); END;
      -- REPLACE can skip DELETE triggers when recursive_triggers is disabled.
      CREATE TRIGGER IF NOT EXISTS watchlist_audit_no_replace
        BEFORE INSERT ON watchlist_audit WHEN EXISTS(SELECT 1 FROM watchlist_audit WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT, 'watchlist audit is immutable'); END;
      CREATE TABLE IF NOT EXISTS watchlist_idempotency(
        idempotency_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }).immediate();

  const selectItem = db.prepare('SELECT * FROM watchlist WHERE mode=? AND symbol=?');
  const selectAll = db.prepare('SELECT * FROM watchlist WHERE deleted_at IS NULL ORDER BY created_at DESC,mode,symbol');
  const selectMode = db.prepare('SELECT * FROM watchlist WHERE deleted_at IS NULL AND mode=? ORDER BY created_at DESC,symbol');
  const insertItem = db.prepare('INSERT INTO watchlist(mode,symbol,created_at) VALUES(?,?,?)');
  const restoreItem = db.prepare('UPDATE watchlist SET deleted_at=NULL,version=version+1 WHERE mode=? AND symbol=? AND version=? AND deleted_at IS NOT NULL');
  const updateItem = db.prepare('UPDATE watchlist SET group_name=?,tags_json=?,notes=?,version=version+1 WHERE mode=? AND symbol=? AND version=? AND deleted_at IS NULL');
  const removeItem = db.prepare('UPDATE watchlist SET deleted_at=?,version=version+1 WHERE mode=? AND symbol=? AND version=? AND deleted_at IS NULL');
  const selectReplay = db.prepare('SELECT fingerprint,response_json FROM watchlist_idempotency WHERE idempotency_key=?');
  const insertReplay = db.prepare('INSERT INTO watchlist_idempotency(idempotency_key,fingerprint,response_json,created_at) VALUES(?,?,?,?)');
  const insertAudit = db.prepare('INSERT INTO watchlist_audit(operation,mode,symbol,actor,idempotency_key,before_json,after_json,created_at) VALUES(?,?,?,?,?,?,?,?)');

  function list(input = {}) {
    validateObject(input, ['mode', 'q', 'group', 'tag'], 'list');
    const mode = input.mode === undefined || input.mode === 'fusion' ? null : market(input.mode);
    const q = input.q === undefined ? '' : text(input.q, 200, 'q').toLowerCase();
    const group = input.group === undefined ? '' : text(input.group, 64, 'group');
    const tag = input.tag === undefined ? '' : text(input.tag, 32, 'tag');
    const items = (mode ? selectMode.all(mode) : selectAll.all()).map(toItem);
    // Keep mode-wide facets available while narrower filters are selected.
    return {
      items: items.filter((item) => (!group || item.groupName === group)
        && (!tag || item.tags.includes(tag))
        && (!q || [item.symbol, item.groupName, item.notes, ...item.tags].some((value) => value.toLowerCase().includes(q)))),
      groups: [...new Set(items.map((item) => item.groupName).filter(Boolean))].sort(),
      tags: [...new Set(items.flatMap((item) => item.tags))].sort(),
    };
  }

  function conflict(input, row) {
    const error = storeError('VERSION_CONFLICT', 'The watchlist item changed; reload it before saving', {
      expectedVersion: input.expectedVersion,
      currentVersion: row.version,
      item: toItem(row),
    });
    error.currentVersion = row.version;
    return error;
  }

  const mutate = db.transaction((operation, input) => {
    const { idempotencyKey, ...parameters } = input;
    const fingerprint = JSON.stringify({ operation, ...parameters });
    if (idempotencyKey !== undefined) {
      const replay = selectReplay.get(idempotencyKey);
      if (replay) {
        if (replay.fingerprint !== fingerprint) throw storeError('IDEMPOTENCY_CONFLICT', 'This idempotency key was already used with different parameters');
        return { ...JSON.parse(replay.response_json), idempotencyReplayed: true };
      }
    }

    const timestamp = now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) invalid('now must return a nonnegative integer timestamp');
    const before = selectItem.get(input.mode, input.symbol);
    let auditOperation = operation;
    let changed = true;
    if (operation === 'add') {
      if (!before) {
        insertItem.run(input.mode, input.symbol, timestamp);
      } else if (before.deleted_at !== null) {
        restoreItem.run(input.mode, input.symbol, before.version);
        auditOperation = 'restore';
      } else {
        changed = false;
      }
    } else {
      if (!before || before.deleted_at !== null) throw storeError('WATCH_ITEM_NOT_FOUND', 'The active watchlist item was not found');
      if (before.version !== input.expectedVersion) throw conflict(input, before);
      const result = operation === 'update'
        ? updateItem.run(
          HAS_OWN(input, 'groupName') ? input.groupName : before.group_name,
          HAS_OWN(input, 'tags') ? JSON.stringify(input.tags) : before.tags_json,
          HAS_OWN(input, 'notes') ? input.notes : before.notes,
          input.mode, input.symbol, input.expectedVersion,
        )
        : removeItem.run(timestamp, input.mode, input.symbol, input.expectedVersion);
      if (result.changes !== 1) throw conflict(input, selectItem.get(input.mode, input.symbol));
    }

    const after = selectItem.get(input.mode, input.symbol);
    const response = { item: toItem(after), idempotencyReplayed: false };
    if (operation === 'remove') response.removed = true;
    if (changed) insertAudit.run(auditOperation, input.mode, input.symbol, input.actor, idempotencyKey ?? null, snapshot(before), snapshot(after), timestamp);
    if (idempotencyKey !== undefined) insertReplay.run(idempotencyKey, fingerprint, JSON.stringify(response), timestamp);
    return response;
  });

  return {
    list,
    add: (input) => mutate.immediate('add', normalizeMutation('add', input)),
    update: (input) => mutate.immediate('update', normalizeMutation('update', input)),
    remove: (input) => mutate.immediate('remove', normalizeMutation('remove', input)),
  };
}

module.exports = { createWatchlistStore };
