const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const express = require('express');
const { validateSettingsPatch } = require('../server/settingsSchema');

let directory;
let tempRoot;
let store;
before(async () => {
    tempRoot = await fs.realpath(os.tmpdir());
    directory = await fs.mkdtemp(path.join(tempRoot, 'nodecast-settings-validation-'));
    process.env.NODECAST_DATA_DIR = directory;
    store = require('../server/db');
});
after(async () => {
    if (!directory) return;
    const target = await fs.realpath(directory);
    assert.equal(path.dirname(target), tempRoot);
    assert.match(path.basename(target), /^nodecast-settings-validation-/);
    await fs.rm(target, { recursive: true });
});

test('all shipped defaults and a partial navigation change are accepted', () => {
    assert.doesNotThrow(() => validateSettingsPatch(store.getDefaultSettings()));
    assert.doesNotThrow(() => validateSettingsPatch({
        epgDays: 5, epgRefreshInterval: 0, defaultVolume: 0, userAgentCustom: '',
        navigation: { visibleTabs: { guide: false } }
    }));
});

test('HTTP settings validation rejects whole invalid saves without rescheduling or pruning', async t => {
    const { settings } = store;
    const { createRouter } = require('../server/routes/settings');
    const syncService = require('../server/services/syncService');
    const authAudit = require('../server/services/authAudit');
    const restart = t.mock.method(syncService, 'restartSyncTimer', async () => {});
    const prune = t.mock.method(authAudit, 'prune', () => {});
    const app = express();
    const next = (_req, _res, done) => done();
    app.use(express.json());
    app.use('/settings', createRouter({ authService: { requireAuth: next, requireAdmin: next } }));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/settings`;
    const save = body => fetch(url, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(5000)
    });
    await settings.update({ defaultVolume: 22, navigation: { visibleTabs: { movies: false } } });
    const file = path.join(directory, 'db.json');
    const beforeSave = await fs.readFile(file, 'utf8');
    for (const [patch, field] of [
        [{ obsoletePreference: true }, 'obsoletePreference'],
        [[1], 'settings'],
        [{ defaultVolume: '20' }, 'defaultVolume'],
        [{ defaultVolume: 101 }, 'defaultVolume'],
        [{ maxResolution: '900p' }, 'maxResolution'],
        [{ epgRefreshInterval: -1 }, 'epgRefreshInterval'],
        [{ defaultVolume: 44, authLogRetentionDays: 0, epgRefreshInterval: '2' }, 'authLogRetentionDays'],
        [{ navigation: { visibleTabs: { guide: 'false' } } }, 'navigation.visibleTabs.guide'],
        [{ navigation: { visibleTabs: { other: true } } }, 'navigation.visibleTabs.other'],
        [{ navigation: { other: 'home' } }, 'navigation.other']
    ]) {
        const response = await save(patch);
        assert.equal(response.status, 400, field);
        const body = await response.json();
        assert.equal(body.setting, field);
        assert.ok(body.error.includes(field));
    }
    assert.equal(await fs.readFile(file, 'utf8'), beforeSave);
    assert.equal(restart.mock.callCount(), 0);
    assert.equal(prune.mock.callCount(), 0);

    const result = await save({
        epgRefreshInterval: '0', authLogRetentionDays: 45,
        navigation: { landingPage: 'live', visibleTabs: { guide: false } }
    });
    assert.equal(result.status, 200);
    const saved = await result.json();
    assert.equal(saved.defaultVolume, 22);
    assert.equal(saved.epgRefreshInterval, '0');
    assert.equal(saved.authLogRetentionDays, 45);
    assert.equal(saved.navigation.landingPage, 'live');
    assert.equal(saved.navigation.visibleTabs.guide, false);
    assert.equal(saved.navigation.visibleTabs.movies, false);
    assert.equal(restart.mock.callCount(), 1);
    assert.equal(prune.mock.callCount(), 1);
});
