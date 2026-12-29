const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, realpathSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const tempRoot = realpathSync(tmpdir());
const dataDir = mkdtempSync(path.join(tempRoot, 'nodecast-sync-timer-'));
process.env.NODECAST_DATA_DIR = dataDir;
delete process.env.NODECAST_DISABLE_BACKGROUND_JOBS;
after(() => {
    const target = realpathSync(dataDir);
    assert.equal(path.dirname(target), tempRoot);
    assert.match(path.basename(target), /^nodecast-sync-timer-/);
    getDb().close();
    rmSync(target, { recursive: true });
});

const express = require('express');
const { settings, sources } = require('../server/db');
const { getDb } = require('../server/db/sqlite');
const syncService = require('../server/services/syncService');
const { createRouter } = require('../server/routes/settings');
const HOUR_MS = 60 * 60 * 1000;

function stubSchedule(t, initialValue) {
    let savedValue = initialValue;
    const schedule = t.mock.method(globalThis, 'setTimeout', () => ({}));
    const cancel = t.mock.method(globalThis, 'clearTimeout', () => {});
    t.mock.method(settings, 'get', async () => ({ epgRefreshInterval: savedValue }));
    t.mock.method(Date, 'now', () => 10 * HOUR_MS);
    const service = new syncService.SyncService();
    return { service, schedule, cancel, setSavedValue: value => { savedValue = value; } };
}

test('manual refresh stops the recurring timer and a new schedule starts it again', async t => {
    const { service, schedule, cancel, setSavedValue } = stubSchedule(t, '0');
    await service.startSyncTimer();
    assert.equal(schedule.mock.callCount(), 0);

    setSavedValue('2');
    await service.restartSyncTimer();
    await service.restartSyncTimer();
    assert.equal(schedule.mock.callCount(), 1);
    assert.equal(schedule.mock.calls[0].arguments[1], 2 * HOUR_MS);

    setSavedValue(0);
    await service.restartSyncTimer();
    assert.equal(schedule.mock.callCount(), 1);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(cancel.mock.calls[0].arguments[0], schedule.mock.calls[0].result);

    setSavedValue(24);
    await service.restartSyncTimer();
    assert.equal(schedule.mock.calls[1].arguments[1], 24 * HOUR_MS);
});

function fakeM3u(id, completedAt, connectionRevision = 1) {
    return { id, name: `Fixture ${id}`, enabled: true, type: 'm3u', url: 'https://example.invalid/catalogue.m3u',
        connectionRevision, catalogueBaseline: { connectionRevision, completedAt } };
}

function setImport(source, status, when, channels = true) {
    const db = getDb();
    db.prepare('INSERT OR REPLACE INTO sync_status (source_id, type, last_sync, status) VALUES (?, ?, ?, ?)')
        .run(source.id, 'all', when, status);
    if (channels) {
        db.prepare('INSERT OR REPLACE INTO playlist_items (id, source_id, item_id, type, name) VALUES (?, ?, ?, ?, ?)')
            .run(`${source.id}-fixture`, source.id, 'fixture', 'live', 'Synthetic channel');
    }
}

function fakeProvider(t, service, list) {
    const calls = [];
    t.mock.method(sources, 'getAll', async () => [...list]);
    t.mock.method(sources, 'getById', async id => list.find(source => source.id === id));
    t.mock.method(sources, 'recordCatalogueImport', async (id, connectionRevision) => {
        list.find(source => source.id === id).catalogueBaseline = { connectionRevision, completedAt: Date.now() };
        return true;
    });
    t.mock.method(service, 'syncM3u', async source => { calls.push(source.id); });
    t.mock.method(service, 'syncEpg', async source => { calls.push(source.id); });
    return calls;
}

test('startup reuses only confirmed, fresh M3U data; explicit and manual-only imports still run', async t => {
    const now = 10 * HOUR_MS;
    const lastHour = now - HOUR_MS;
    const fresh = fakeM3u(100, lastHour);
    const stale = fakeM3u(101, now - 4 * HOUR_MS);
    const failed = fakeM3u(102, lastHour);
    const edited = fakeM3u(103, lastHour);
    edited.connectionRevision += 1;
    const legacy = fakeM3u(104, undefined);
    legacy.catalogueBaseline.assumedUsable = true;
    const missingRows = fakeM3u(105, lastHour);
    const future = fakeM3u(106, now + HOUR_MS);
    const missingStatus = fakeM3u(107, lastHour);
    const interrupted = fakeM3u(108, lastHour);
    const guide = { ...fakeM3u(109, lastHour), type: 'epg' };
    const list = [fresh, stale, failed, edited, legacy, missingRows, future, missingStatus, interrupted, guide];
    for (const source of list) {
        if (source === missingStatus) continue;
        const status = source === failed ? 'error' : source === interrupted ? 'syncing' : 'success';
        setImport(source, status, source.catalogueBaseline.completedAt ?? lastHour, source !== missingRows);
    }
    const { service, setSavedValue } = stubSchedule(t, 4);
    const calls = fakeProvider(t, service, list);

    await service.syncAll({ startup: true });
    assert.deepEqual(calls, [101, 102, 103, 104, 105, 106, 107, 108, 109]);
    assert.equal(getDb().prepare('SELECT last_sync FROM sync_status WHERE source_id = 100').get().last_sync, lastHour);
    assert.equal((await service.syncSource(100)).status, 'success');
    assert.equal(calls.at(-1), 100, 'Manual sync cannot reuse a saved import');

    await service.syncAll({ startup: true, initialImportIds: new Set([100]) });
    assert.equal(calls.filter(id => id === 100).length, 2, 'Readiness-required imports always fetch');
    setSavedValue(0);
    await service.syncAll({ startup: true });
    assert.equal(calls.filter(id => id === 100).length, 3, 'The existing startup behavior for zero is unchanged');
});

test('restarts honor separate saved M3U deadlines without advancing the other sources', async t => {
    const now = 10 * HOUR_MS;
    const first = fakeM3u(110, 8 * HOUR_MS);
    const second = fakeM3u(111, 9 * HOUR_MS);
    const guide = { ...fakeM3u(112, 9 * HOUR_MS), type: 'epg' };
    const { service, schedule } = stubSchedule(t, 4);
    const calls = fakeProvider(t, service, [first, second, guide]);
    setImport(first, 'success', first.catalogueBaseline.completedAt);
    setImport(second, 'success', second.catalogueBaseline.completedAt);
    setImport(guide, 'success', guide.catalogueBaseline.completedAt, false);

    // A startup with only a reused source reports the actual saved timestamp.
    const getAll = sources.getAll;
    sources.getAll = async () => [first];
    try { await service.syncAll({ startup: true }); }
    finally { sources.getAll = getAll; }
    assert.equal(service.getLastSyncTime().getTime(), 8 * HOUR_MS);
    assert.deepEqual(calls, []);

    const clock = Date.now;
    clock.mock.mockImplementation(() => now);
    await service.startSyncTimer();
    assert.equal(schedule.mock.calls.at(-1).arguments[1], 2 * HOUR_MS);
    service.stopSyncTimer();
    clock.mock.mockImplementation(() => now + HOUR_MS);
    await service.startSyncTimer();
    assert.equal(schedule.mock.calls.at(-1).arguments[1], HOUR_MS, 'Restart retains the original deadline');

    async function wake(at) {
        clock.mock.mockImplementation(() => at * HOUR_MS);
        await schedule.mock.calls.at(-1).arguments[0]();
    }
    await wake(12);
    assert.deepEqual(calls, [110]);
    assert.equal(schedule.mock.calls.at(-1).arguments[1], HOUR_MS);
    await wake(13);
    assert.deepEqual(calls, [110, 111]);
    assert.equal(schedule.mock.calls.at(-1).arguments[1], 2 * HOUR_MS);
    await wake(15);
    assert.deepEqual(calls, [110, 111, 112]);
    assert.equal(schedule.mock.calls.at(-1).arguments[1], HOUR_MS, 'M3U retains its own cadence');
    await wake(16);
    assert.deepEqual(calls, [110, 111, 112, 110]);
});

test('a failed scheduled refresh backs off; stopping or restarting discards old callbacks', async t => {
    const source = fakeM3u(120, 8 * HOUR_MS);
    const { service, schedule, setSavedValue } = stubSchedule(t, 4);
    t.mock.method(sources, 'getAll', async () => [source]);
    setImport(source, 'success', 8 * HOUR_MS);
    const callback = t.mock.method(service, 'syncSource', async id => {
        setImport(source, 'error', Date.now());
        assert.equal(id, source.id);
        return { status: 'error' };
    });
    await service.startSyncTimer();
    const wake = schedule.mock.calls.at(-1).arguments[0];
    Date.now.mock.mockImplementation(() => 12 * HOUR_MS);
    await wake();
    assert.equal(callback.mock.callCount(), 1);
    assert.equal(schedule.mock.calls.at(-1).arguments[1], 2 * HOUR_MS, 'Other-source tick is still due first');
    const previous = schedule.mock.calls.at(-1).arguments[0];
    setSavedValue(0);
    await service.restartSyncTimer();
    await previous();
    assert.equal(callback.mock.callCount(), 1);
    setSavedValue(1);
    await service.restartSyncTimer();
    assert.equal(schedule.mock.calls.at(-1).arguments[1], HOUR_MS);
    await previous();
    assert.equal(callback.mock.callCount(), 1);
});

test('changing settings during a scheduled import waits and drops the superseded batch', async t => {
    const a = { ...fakeM3u(130, 8 * HOUR_MS), type: 'epg' };
    const b = { ...fakeM3u(131, 8 * HOUR_MS), type: 'epg' };
    const { service, schedule, setSavedValue } = stubSchedule(t, 4);
    t.mock.method(sources, 'getAll', async () => [a, b]);
    let started;
    let finish;
    const entered = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { finish = resolve; });
    const provider = t.mock.method(service, 'syncSource', async id => {
        assert.equal(id, a.id, 'The replaced batch must not start its second import');
        started();
        await blocked;
    });
    await service.startSyncTimer();
    Date.now.mock.mockImplementation(() => 14 * HOUR_MS);
    const inProgress = schedule.mock.calls[0].arguments[0]();
    await entered;
    setSavedValue(1);
    await service.restartSyncTimer();
    assert.equal(schedule.mock.callCount(), 1, 'No new timer while the old batch is still importing');
    finish();
    await inProgress;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(provider.mock.callCount(), 1);
    assert.equal(schedule.mock.callCount(), 2, 'New timer takes over after the active import');
    assert.equal(schedule.mock.calls.at(-1).arguments[1], HOUR_MS);
});

test('settings can start a timer during initial import without overlapping it', async t => {
    const source = fakeM3u(140, 8 * HOUR_MS);
    const { service, schedule } = stubSchedule(t, 4);
    t.mock.method(sources, 'getAll', async () => [source]);
    let started;
    let finish;
    const entered = new Promise(resolve => { started = resolve; });
    t.mock.method(service, 'syncSource', () => new Promise(resolve => {
        finish = resolve;
        started();
    }));
    const importDone = service.syncAll({ startup: true });
    await entered;
    await service.startSyncTimer();
    assert.equal(schedule.mock.callCount(), 0);
    finish();
    await importDone;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(schedule.mock.callCount(), 1);
});

test('safe legacy intervals are preserved and unusable values use the default delay', async t => {
    const maxHours = Math.floor((2 ** 31 - 1) / HOUR_MS);
    const cases = [
        ['1', 1], [4, 4], ['12', 12], ['48', 48], [maxHours, maxHours],
        [maxHours + 1, 24], [-1, 24], [2.5, 24], [null, 24], [undefined, 24],
        ['', 24], ['2 hours', 24], ['1e2', 24], [false, 24], [[], 24]
    ];
    const { service, schedule, setSavedValue } = stubSchedule(t);
    for (const [value, expectedHours] of cases) {
        // Inspect the delay without starting wall-clock timers or refreshing any sources.
        service.stopSyncTimer();
        setSavedValue(value);
        await service.startSyncTimer();
        assert.equal(schedule.mock.calls.at(-1).arguments[1], expectedHours * HOUR_MS, `stored interval: ${JSON.stringify(value)}`);
    }
    assert.equal(schedule.mock.callCount(), cases.length);
});

test('resetting settings restarts the schedule only after defaults are saved', async t => {
    const defaults = { epgRefreshInterval: '24' };
    const order = [];
    t.mock.method(settings, 'reset', async () => {
        order.push('defaults saved');
        return defaults;
    });
    t.mock.method(syncService, 'restartSyncTimer', async () => { order.push('restart'); });

    const app = express();
    const allowTestRequest = (_req, _res, next) => next();
    app.use('/api/settings', createRouter({ authService: { requireAuth: allowTestRequest, requireAdmin: allowTestRequest } }));
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/settings`, {
            method: 'DELETE', signal: AbortSignal.timeout(5000)
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), defaults);
        assert.deepEqual(order, ['defaults saved', 'restart']);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});
