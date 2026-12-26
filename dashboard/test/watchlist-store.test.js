'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createWatchlistStore } = require('../lib/watchlist-store');

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let timestamp = 10000;
  return { db, store: createWatchlistStore({ db, now: () => timestamp++ }) };
}

function hasCode(code) {
  return (error) => {
    assert.equal(error.code, code);
    return true;
  };
}

test('migrates the legacy watchlist without changing identities or timestamps', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE watchlist(mode TEXT NOT NULL,symbol TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(mode,symbol))');
  db.prepare('INSERT INTO watchlist VALUES(?,?,?)').run('hk', '00700', 1234);
  const store = createWatchlistStore({ db, now: () => 5000 });

  assert.deepEqual(store.list(), {
    items: [{ id: 'watch:hk:00700', mode: 'hk', symbol: '00700', created_at: 1234, version: 0, groupName: '', tags: [], notes: '' }],
    groups: [],
    tags: [],
  });
  assert.deepEqual(createWatchlistStore({ db }).list(), store.list());
  assert.equal(db.open, true);
});

test('adds normalized identities without closing the caller database', (t) => {
  const { db, store } = fixture(t);
  assert.deepEqual(store.list(), { items: [], groups: [], tags: [] });
  assert.equal(store.close, undefined);
  const result = store.add({ mode: 'jp', symbol: ' 7203.t ' });
  assert.deepEqual(result, {
    item: { id: 'watch:jp:7203.T', mode: 'jp', symbol: '7203.T', created_at: 10000, version: 0, groupName: '', tags: [], notes: '' },
    idempotencyReplayed: false,
  });
  for (const mode of ['cn', 'hk', 'kr']) store.add({ mode, symbol: '000001' });
  assert.equal(store.list({ mode: 'fusion' }).items.length, 4);
  assert.equal(db.open, true);
});

test('lists combined filters and mode-wide group and tag facets', (t) => {
  const { store } = fixture(t);
  store.add({ mode: 'cn', symbol: '600000' });
  store.update({ mode: 'cn', symbol: '600000', expectedVersion: 0, groupName: '核心', tags: ['银行', '长期', '银行'], notes: '浦发银行 关注估值' });
  store.add({ mode: 'cn', symbol: '000001' });
  store.update({ mode: 'cn', symbol: '000001', expectedVersion: 0, groupName: '观察', tags: ['银行', '价值'], notes: '平安' });
  store.add({ mode: 'jp', symbol: '7203.t' });
  store.update({ mode: 'jp', symbol: '7203.t', expectedVersion: 0, groupName: '海外', tags: ['汽车'], notes: 'Toyota' });

  assert.deepEqual(store.list({ mode: 'cn', q: '估值', group: '核心', tag: '银行' }).items.map((item) => item.symbol), ['600000']);
  assert.deepEqual(store.list({ q: 'toyota' }).items.map((item) => item.symbol), ['7203.T']);
  assert.deepEqual(store.list({ q: '7203.t' }).items.map((item) => item.symbol), ['7203.T']);
  assert.equal(store.list({ q: '长期' }).items.length, 1);
  assert.equal(store.list({ q: '观察' }).items.length, 1);
  assert.equal(store.list({ q: '%' }).items.length, 0);
  assert.equal(store.list({ q: '_' }).items.length, 0);
  assert.equal(store.list({ mode: 'cn', group: '核心', tag: '汽车' }).items.length, 0);
  const filtered = store.list({ mode: 'cn', group: '核心' });
  assert.deepEqual(new Set(filtered.groups), new Set(['核心', '观察']));
  assert.deepEqual(new Set(filtered.tags), new Set(['银行', '长期', '价值']));
  assert.deepEqual(store.list({ mode: 'cn', tag: '长期' }).items[0].tags, ['银行', '长期']);
  assert.equal(store.list().items.length, 3);
});

test('partial updates preserve omitted metadata and reject stale compare-and-swap versions', (t) => {
  const { db, store } = fixture(t);
  store.add({ mode: 'hk', symbol: '00700' });
  const otherStore = createWatchlistStore({ db, now: () => 20000 });
  const first = store.update({ mode: 'hk', symbol: '00700', expectedVersion: 0, groupName: '核心', tags: ['科技'], notes: '研究备注' });
  assert.equal(first.item.version, 1);
  assert.throws(() => otherStore.update({ mode: 'hk', symbol: '00700', expectedVersion: 0, notes: '覆盖' }), hasCode('VERSION_CONFLICT'));
  assert.throws(() => otherStore.remove({ mode: 'hk', symbol: '00700', expectedVersion: 0 }), hasCode('VERSION_CONFLICT'));
  const second = otherStore.update({ mode: 'hk', symbol: '00700', expectedVersion: 1, notes: '' });
  assert.equal(second.item.version, 2);
  assert.equal(second.item.groupName, '核心');
  assert.deepEqual(second.item.tags, ['科技']);
  assert.equal(second.item.notes, '');
  assert.equal(second.idempotencyReplayed, false);
});

test('adding an existing item is a metadata-preserving no-op', (t) => {
  const { store } = fixture(t);
  store.add({ mode: 'hk', symbol: '00700' });
  const edited = store.update({ mode: 'hk', symbol: '00700', expectedVersion: 0, groupName: '核心', tags: ['科技'], notes: '不可清除' }).item;
  assert.deepEqual(store.add({ mode: 'hk', symbol: '00700' }).item, edited);
});

test('soft removal excludes facets and restoration preserves metadata and creation time', (t) => {
  const { db, store } = fixture(t);
  const added = store.add({ mode: 'kr', symbol: '005930' }).item;
  store.update({ mode: 'kr', symbol: '005930', expectedVersion: 0, groupName: '韩国', tags: ['半导体'], notes: '保留备注' });
  const removed = store.remove({ mode: 'kr', symbol: '005930', expectedVersion: 1 });
  assert.equal(removed.removed, true);
  assert.equal(removed.item.version, 2);
  assert.deepEqual(store.list(), { items: [], groups: [], tags: [] });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM watchlist').get().count, 1);
  assert.throws(() => store.update({ mode: 'kr', symbol: '005930', expectedVersion: 2, notes: 'bad' }), hasCode('WATCH_ITEM_NOT_FOUND'));
  assert.throws(() => store.remove({ mode: 'kr', symbol: '005930', expectedVersion: 2 }), hasCode('WATCH_ITEM_NOT_FOUND'));
  const restored = store.add({ mode: 'kr', symbol: '005930' }).item;
  assert.equal(restored.id, added.id);
  assert.equal(restored.created_at, added.created_at);
  assert.equal(restored.version, 3);
  assert.equal(restored.groupName, '韩国');
  assert.deepEqual(restored.tags, ['半导体']);
  assert.equal(restored.notes, '保留备注');
});

test('replays add, update, and remove results without repeating state transitions', (t) => {
  const { db, store } = fixture(t);
  const addInput = { mode: 'cn', symbol: '600000', idempotencyKey: 'add-000001', actor: 'test-user' };
  const added = store.add(addInput);
  assert.deepEqual(store.add(addInput), { ...added, idempotencyReplayed: true });
  const updateInput = { mode: 'cn', symbol: '600000', expectedVersion: 0, notes: '只写一次', tags: ['金融'], idempotencyKey: 'update-000001', actor: 'test-user' };
  const updated = store.update(updateInput);
  assert.deepEqual(store.update(updateInput), { ...updated, idempotencyReplayed: true });
  assert.deepEqual(createWatchlistStore({ db }).update(updateInput), { ...updated, idempotencyReplayed: true });
  assert.deepEqual(store.add(addInput), { ...added, idempotencyReplayed: true });
  assert.equal(store.list().items[0].version, 1);
  const removeInput = { mode: 'cn', symbol: '600000', expectedVersion: 1, idempotencyKey: 'remove-000001', actor: 'test-user' };
  const removed = store.remove(removeInput);
  assert.deepEqual(store.remove(removeInput), { ...removed, idempotencyReplayed: true });
  assert.equal(store.list().items.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM watchlist_audit').get().count, 3);
});

test('rejects idempotency key reuse with a different payload, actor, or operation', (t) => {
  const { store } = fixture(t);
  store.add({ mode: 'cn', symbol: '600000', idempotencyKey: 'reuse-0001', actor: 'one' });
  assert.throws(() => store.add({ mode: 'cn', symbol: '000001', idempotencyKey: 'reuse-0001', actor: 'one' }), hasCode('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => store.add({ mode: 'cn', symbol: '600000', idempotencyKey: 'reuse-0001', actor: 'two' }), hasCode('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => store.update({ mode: 'cn', symbol: '600000', expectedVersion: 0, notes: 'note', idempotencyKey: 'reuse-0001', actor: 'one' }), hasCode('IDEMPOTENCY_CONFLICT'));
  store.update({ mode: 'cn', symbol: '600000', expectedVersion: 0, notes: 'first', idempotencyKey: 'update-reuse' });
  assert.throws(() => store.update({ mode: 'cn', symbol: '600000', expectedVersion: 0, notes: 'different', idempotencyKey: 'update-reuse' }), hasCode('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => store.update({ mode: 'cn', symbol: '600000', expectedVersion: 1, notes: 'first', idempotencyKey: 'update-reuse' }), hasCode('IDEMPOTENCY_CONFLICT'));
  assert.equal(store.list().items[0].notes, 'first');
});

test('failed mutations do not reserve idempotency keys or write audit rows', (t) => {
  const { db, store } = fixture(t);
  store.add({ mode: 'cn', symbol: '600000' });
  assert.throws(() => store.update({ mode: 'cn', symbol: '600000', expectedVersion: 1, notes: 'failed', idempotencyKey: 'retry-00001' }), hasCode('VERSION_CONFLICT'));
  const result = store.update({ mode: 'cn', symbol: '600000', expectedVersion: 0, notes: 'succeeded', idempotencyKey: 'retry-00001' });
  assert.equal(result.item.version, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM watchlist_audit').get().count, 2);
  db.exec("CREATE TRIGGER fail_watch_audit BEFORE INSERT ON watchlist_audit BEGIN SELECT RAISE(ABORT, 'audit rejected'); END");
  assert.throws(() => store.update({ mode: 'cn', symbol: '600000', expectedVersion: 1, notes: 'not committed', idempotencyKey: 'atomic-0001' }), /audit rejected/);
  assert.equal(store.list().items[0].notes, 'succeeded');
  assert.equal(store.list().items[0].version, 1);
  db.exec('DROP TRIGGER fail_watch_audit');
  assert.equal(store.update({ mode: 'cn', symbol: '600000', expectedVersion: 1, notes: 'committed', idempotencyKey: 'atomic-0001' }).item.version, 2);
});

test('writes append-only audit events with before and after snapshots', (t) => {
  const { db, store } = fixture(t);
  store.add({ mode: 'hk', symbol: '00700', actor: 'test-user', idempotencyKey: 'audit-add01' });
  store.update({ mode: 'hk', symbol: '00700', expectedVersion: 0, notes: 'immutable', actor: 'test-user', idempotencyKey: 'audit-edit1' });
  store.remove({ mode: 'hk', symbol: '00700', expectedVersion: 1, actor: 'test-user', idempotencyKey: 'audit-drop1' });
  store.add({ mode: 'hk', symbol: '00700', actor: 'test-user', idempotencyKey: 'audit-back1' });
  store.add({ mode: 'hk', symbol: '00700' });
  const events = db.prepare('SELECT * FROM watchlist_audit ORDER BY id').all();
  assert.deepEqual(events.map((row) => row.operation), ['add', 'update', 'remove', 'restore']);
  assert.equal(events[0].before_json, null);
  assert.equal(events[0].actor, 'test-user');
  assert.equal(events[0].idempotency_key, 'audit-add01');
  assert.equal(JSON.parse(events[1].before_json).version, 0);
  assert.equal(JSON.parse(events[1].after_json).notes, 'immutable');
  assert.equal(JSON.parse(events[2].after_json).version, 2);
  assert.equal(JSON.parse(events[3].after_json).version, 3);
  assert.throws(() => db.prepare("UPDATE watchlist_audit SET actor='tampered' WHERE id=?").run(events[0].id), /immutable/i);
  assert.throws(() => db.prepare('DELETE FROM watchlist_audit WHERE id=?').run(events[0].id), /immutable/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM watchlist_audit').get().count, 4);
});

test('blocks SQLite replacement inserts that would overwrite an existing audit event', (t) => {
  const { db, store } = fixture(t);
  store.add({ mode: 'cn', symbol: '600000' });
  const original = db.prepare('SELECT * FROM watchlist_audit').get();
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO watchlist_audit(id,operation,mode,symbol,actor,after_json,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(original.id, 'add', 'cn', '600000', 'tampered', '{}', 1), /immutable/i);
  assert.deepEqual(db.prepare('SELECT * FROM watchlist_audit').get(), original);
});

test('returns explicit not-found errors for missing active items', (t) => {
  const { store } = fixture(t);
  assert.throws(() => store.update({ mode: 'cn', symbol: '600000', expectedVersion: 0, notes: 'none' }), hasCode('WATCH_ITEM_NOT_FOUND'));
  assert.throws(() => store.remove({ mode: 'cn', symbol: '600000', expectedVersion: 0 }), hasCode('WATCH_ITEM_NOT_FOUND'));
});

test('accepts exact input boundaries and normalizes duplicate Unicode tags', (t) => {
  const { store } = fixture(t);
  const symbol = 'A'.repeat(32);
  store.add({ mode: 'cn', symbol, idempotencyKey: 'k'.repeat(128) });
  const result = store.update({ mode: 'cn', symbol, expectedVersion: 0, groupName: '组'.repeat(64), tags: Array.from({ length: 12 }, (_, i) => `${i}`.padEnd(32, '标')), notes: '注'.repeat(4000), idempotencyKey: 'key-0001' });
  assert.equal(result.item.groupName.length, 64);
  assert.equal(result.item.tags.length, 12);
  assert.equal(result.item.notes.length, 4000);
  assert.equal(store.list({ q: 'q'.repeat(200), group: '组'.repeat(64), tag: '标'.repeat(32) }).items.length, 0);
  const normalized = store.update({ mode: 'cn', symbol, expectedVersion: 1, tags: [' 中文 ', '中文', '价值'], groupName: ' 核心 ' });
  assert.deepEqual(normalized.item.tags, ['中文', '价值']);
  assert.equal(normalized.item.groupName, '核心');
});

test('rejects invalid markets, unsafe symbols, keys, and unexpected fields', (t) => {
  const { store } = fixture(t);
  for (const mode of [undefined, null, '', 'fusion', 'us', 1, {}, []]) {
    assert.throws(() => store.add({ mode, symbol: '600000' }), hasCode('INVALID_ARGUMENT'));
  }
  for (const symbol of [undefined, null, 600000, '', 'A'.repeat(33), '../secret', 'A B', 'A\nB', 'A;DROP', '中', 'ß']) {
    assert.throws(() => store.add({ mode: 'cn', symbol }), hasCode('INVALID_ARGUMENT'));
  }
  for (const idempotencyKey of ['', 'short', 'k'.repeat(129), '中文key123', 'key\n0001', 'key\u007f0001', 12345678, null]) {
    assert.throws(() => store.add({ mode: 'cn', symbol: '600000', idempotencyKey }), hasCode('INVALID_ARGUMENT'));
  }
  for (const input of [null, [], 'bad', { mode: 'cn', symbol: '600000', version: 0 }, { mode: 'cn', symbol: '600000', notes: 'not an add field' }]) {
    assert.throws(() => store.add(input), hasCode('INVALID_ARGUMENT'));
  }
  assert.throws(() => store.add(JSON.parse('{"mode":"cn","symbol":"600000","__proto__":{"polluted":true}}')), hasCode('INVALID_ARGUMENT'));
  assert.equal({}.polluted, undefined);
});

test('rejects invalid metadata, compare-and-swap versions, and list filters', (t) => {
  const { store } = fixture(t);
  store.add({ mode: 'cn', symbol: '600000' });
  const base = { mode: 'cn', symbol: '600000', expectedVersion: 0 };
  for (const expectedVersion of [undefined, null, -1, 0.5, '0', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => store.update({ ...base, expectedVersion, notes: 'bad' }), hasCode('INVALID_ARGUMENT'));
    assert.throws(() => store.remove({ ...base, expectedVersion }), hasCode('INVALID_ARGUMENT'));
  }
  for (const patch of [
    { groupName: 'g'.repeat(65) }, { groupName: null }, { groupName: 12 }, { groupName: 'bad\nname' },
    { tags: null }, { tags: 'tag' }, { tags: Array.from({ length: 13 }, (_, i) => `tag${i}`) },
    { tags: ['t'.repeat(33)] }, { tags: [1] }, { tags: [''] }, { tags: ['bad\ttag'] }, { tags: Array(1) },
    { notes: 'n'.repeat(4001) }, { notes: null }, { notes: {} }, { notes: 'nul\u0000note' },
    { created_at: 1 }, { version: 100 }, { unknown: 'value' },
  ]) assert.throws(() => store.update({ ...base, ...patch }), hasCode('INVALID_ARGUMENT'));
  for (const filter of [null, [], 'bad', { mode: 'us' }, { mode: null }, { q: 'q'.repeat(201) }, { q: 1 }, { group: 'g'.repeat(65) }, { tag: 't'.repeat(33) }, { extra: true }]) {
    assert.throws(() => store.list(filter), hasCode('INVALID_ARGUMENT'));
  }
  assert.equal(store.list().items[0].version, 0);
});

test('validates injected dependencies before using them', () => {
  assert.throws(() => createWatchlistStore(null), hasCode('INVALID_ARGUMENT'));
  for (const db of [undefined, null, {}, { prepare() {} }]) {
    assert.throws(() => createWatchlistStore({ db }), hasCode('INVALID_ARGUMENT'));
  }
  const db = new Database(':memory:');
  try {
    assert.throws(() => createWatchlistStore({ db, now: 12 }), hasCode('INVALID_ARGUMENT'));
  } finally {
    db.close();
  }
});
