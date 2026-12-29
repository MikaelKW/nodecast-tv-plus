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

test('valid sparse settings are left on disk without an unnecessary rewrite', async () => {
    const file = path.join(directory, 'db.json');
    const valid = {
        epgDays: 5, epgRefreshInterval: '48', defaultVolume: 0,
        navigation: { visibleTabs: { movies: false } }
    };
    const original = JSON.stringify({ settings: valid, nextId: 7 });
    await fs.writeFile(file, original);
    assert.equal(await store.settings.repairStored(), false);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    const effective = await store.settings.get();
    assert.equal(effective.epgRefreshInterval, '48');
    assert.equal(effective.navigation.visibleTabs.movies, false);
    assert.equal(effective.navigation.visibleTabs.home, true);
});

test('old settings are repaired once and unrelated saved data remains intact', async () => {
    const file = path.join(directory, 'db.json');
    const favorites = [{ source_id: 1, item_id: 'fixture', item_type: 'channel' }];
    await fs.writeFile(file, JSON.stringify({
        favorites, nextId: 7,
        settings: {
            defaultVolume: 0, quality: 'unsupported', overlayDuration: 0,
            automaticUpdateChecks: false, epgRefreshInterval: 0, epgDays: 5,
            authLogRetentionDays: '365', unknownOldSetting: true, requireLocalMfa: true,
            navigation: { landingPage: 'live', visibleTabs: { live: true, guide: 'no', extra: true } }
        }
    }));
    assert.equal(await store.settings.repairStored(), true);
    const repaired = await fs.readFile(file, 'utf8');
    const record = JSON.parse(repaired);
    assert.deepEqual(record.favorites, favorites);
    assert.equal(record.nextId, 7);
    assert.deepEqual(record.settings, {
        defaultVolume: 0, quality: 'medium', overlayDuration: 5,
        automaticUpdateChecks: false, epgRefreshInterval: 0, epgDays: 5,
        authLogRetentionDays: 365, requireLocalMfa: true,
        navigation: { landingPage: 'live', visibleTabs: { live: true } }
    });
    assert.doesNotThrow(() => validateSettingsPatch(record.settings));
    assert.equal(await store.settings.repairStored(), false);
    assert.equal(await fs.readFile(file, 'utf8'), repaired);
});

test('a malformed settings section is replaced, but an unreadable database is not overwritten', async () => {
    const file = path.join(directory, 'db.json');
    await fs.writeFile(file, '{"settings":null,"nextId":7}');
    assert.equal(await store.settings.repairStored(), true);
    const repaired = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(repaired.settings, store.getDefaultSettings());
    assert.equal(repaired.nextId, 7);
    const damaged = '{"settings":';
    await fs.writeFile(file, damaged);
    await assert.rejects(store.settings.repairStored(), SyntaxError);
    assert.equal(await fs.readFile(file, 'utf8'), damaged);
});
