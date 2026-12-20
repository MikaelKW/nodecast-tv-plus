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
    rmSync(target, { recursive: true });
});

const express = require('express');
const { settings } = require('../server/db');
const syncService = require('../server/services/syncService');
const { createRouter } = require('../server/routes/settings');
const HOUR_MS = 60 * 60 * 1000;

function stubSchedule(t, initialValue) {
    let savedValue = initialValue;
    const schedule = t.mock.method(globalThis, 'setInterval', () => ({}));
    const cancel = t.mock.method(globalThis, 'clearInterval', () => {});
    t.mock.method(settings, 'get', async () => ({ epgRefreshInterval: savedValue }));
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
