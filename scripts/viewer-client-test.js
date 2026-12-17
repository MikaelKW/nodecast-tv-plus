'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness() {
    const timers = new Map();
    const storage = new Map();
    const calls = { polls: 0, saves: [], renders: 0 };
    let nextTimer = 0;
    const context = vm.createContext({
        console: { log() {}, warn() {}, error() {} },
        setTimeout: callback => { timers.set(++nextTimer, callback); return nextTimer; },
        clearTimeout: id => timers.delete(id),
        document: { addEventListener() {} },
        localStorage: { getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value) },
        API: { sources: { getStatus: async () => { calls.polls++; return []; } },
            settings: { get: async () => ({ rememberVolume: true, lastVolume: 80 }),
                update: async value => calls.saves.push(value) } }
    });
    context.window = context;
    for (const file of ['components/SourceManager.js', 'components/VideoPlayer.js', 'app.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js', file), 'utf8'), context);
    }
    const makePlayer = (role, id) => Object.assign(vm.runInContext('Object.create(VideoPlayer.prototype)', context), {
        app: { currentUser: { id, role } }, video: { muted: false },
        settings: { rememberVolume: true, lastVolume: 80 }
    });
    const manager = Object.assign(vm.runInContext('Object.create(SourceManager.prototype)', context), {
        app: { currentUser: { id: 'admin', role: 'admin' } },
        updateSyncStatus() { calls.renders++; }
    });
    return { context, calls, timers, storage, makePlayer, manager };
}

test('only administrators poll, repeated starts own one timer and stopping cancels in-flight work', async () => {
    const { manager, calls, timers, context } = harness();
    manager.app.currentUser.role = 'viewer';
    await manager.pollSyncStatus();
    assert.equal(calls.polls, 0);
    assert.equal(timers.size, 0);
    manager.app.currentUser.role = 'admin';
    await manager.pollSyncStatus();
    await manager.pollSyncStatus();
    assert.equal(calls.polls, 2);
    assert.equal(timers.size, 1);
    const tick = [...timers.values()][0];
    manager.app.currentUser = null;
    await tick();
    assert.equal(calls.polls, 2);
    manager.stopSyncStatusPolling();
    assert.equal(timers.size, 0);
    let finish;
    context.API.sources.getStatus = () => new Promise(resolve => { finish = resolve; });
    manager.app.currentUser = { role: 'admin' };
    const pending = manager.pollSyncStatus();
    manager.stopSyncStatusPolling();
    finish([]);
    await pending;
    assert.equal(calls.renders, 2, 'A response after sign-out must not render.');
    assert.equal(timers.size, 0, 'A response after sign-out must not restart polling.');
});

test('Viewer volume and mute survive reload without global writes or cross-account reuse', async () => {
    const { makePlayer, calls, storage } = harness();
    const a = makePlayer('viewer', 'a');
    a.settings.lastVolume = 34;
    a.video.muted = true;
    await a.saveSettings();
    assert.equal(calls.saves.length, 0);
    assert.equal(storage.size, 1);
    const reloaded = makePlayer('viewer', 'a');
    reloaded.loadViewerVolume();
    assert.equal(reloaded.settings.lastVolume, 34);
    assert.equal(reloaded.viewerMuted, true);
    const b = makePlayer('viewer', 'b');
    b.loadViewerVolume();
    assert.equal(b.settings.lastVolume, 80);
    b.settings.lastVolume = 57;
    await b.saveSettings();
    reloaded.loadViewerVolume();
    assert.equal(reloaded.settings.lastVolume, 34);
    assert.equal(storage.size, 2);
    assert.equal(calls.saves.length, 0);
});

test('administrator saves and fallback remain intact, while disabled or invalid Viewer storage is ignored', async () => {
    const { makePlayer, calls, storage, context } = harness();
    const admin = makePlayer('admin', 'admin');
    admin.settings.lastVolume = 61;
    await admin.saveSettings();
    assert.equal(calls.saves[0].lastVolume, 61);
    const viewer = makePlayer('viewer', 'a');
    for (const value of ['broken', '{"lastVolume":101}', '{"lastVolume":-1}', '{"lastVolume":"50"}']) {
        storage.set(viewer.viewerVolumeStorageKey(), value);
        viewer.loadViewerVolume();
        assert.equal(viewer.settings.lastVolume, 80);
    }
    storage.set(viewer.viewerVolumeStorageKey(), '{"lastVolume":20,"muted":true}');
    viewer.settings.rememberVolume = false;
    viewer.loadViewerVolume();
    await viewer.saveSettings();
    assert.equal(viewer.settings.lastVolume, 80);
    assert.equal(calls.saves.length, 1);
    context.API.settings.update = async () => { throw new Error('Controlled unavailable server'); };
    await admin.saveSettings();
    assert.equal(JSON.parse(storage.get('nodecast_tv_player_settings')).lastVolume, 61);
    context.API.settings.get = async () => { throw new Error('Controlled unavailable server'); };
    viewer.settings.rememberVolume = true;
    await viewer.loadSettingsFromServer();
    assert.equal(viewer.settings.lastVolume, 80, 'A Viewer does not reuse another account\'s legacy settings cache.');
    context.localStorage.setItem = () => { throw new Error('Storage unavailable'); };
    await viewer.saveSettings();
});

test('App passes its authenticated role to both components and stops polling before sign-out', async () => {
    const { context } = harness();
    const received = [];
    for (const name of ['VideoPlayer', 'SourceManager', 'ChannelList', 'EpgGuide', 'HomePage',
        'LivePage', 'GuidePage', 'MoviesPage', 'SeriesPage', 'SettingsPage', 'AccountPage',
        'MfaOnboardingPage', 'WatchPage']) {
        vm.runInContext(`${name} = class { constructor(app) { capture('${name}', app); } };`,
            Object.assign(context, { capture: (name, app) => received.push([name, app]) }));
    }
    const app = vm.runInContext('Object.create(App.prototype)', context);
    Object.assign(app, { pages: {}, currentUser: { role: 'viewer', id: 'a' } });
    app.initializeComponents();
    for (const name of ['VideoPlayer', 'SourceManager']) {
        assert.equal(received.find(([component]) => component === name)[1], app);
    }
    const order = [];
    app.sourceManager.stopSyncStatusPolling = () => order.push('stopped');
    context.fetch = async () => order.push('signed out');
    context.NodeCastUrl = { resolve: url => url };
    context.localStorage.removeItem = () => {};
    context.window.location = { replace: () => order.push('redirected') };
    await app.logout();
    assert.deepEqual(order, ['stopped', 'signed out', 'redirected']);
});
