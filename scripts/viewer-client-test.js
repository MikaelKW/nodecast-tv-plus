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
        URL,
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
    for (const file of ['htmlEscape.js', 'components/SourceManager.js', 'components/VideoPlayer.js', 'pages/Settings.js', 'app.js']) {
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
    a.video.muted = true;
    await a.saveSettings({ lastVolume: 34 });
    assert.equal(calls.saves.length, 0);
    assert.equal(storage.size, 1);
    const reloaded = makePlayer('viewer', 'a');
    reloaded.loadViewerVolume();
    assert.equal(reloaded.settings.lastVolume, 34);
    assert.equal(reloaded.viewerMuted, true);
    const b = makePlayer('viewer', 'b');
    b.loadViewerVolume();
    assert.equal(b.settings.lastVolume, 80);
    await b.saveSettings({ lastVolume: 57 });
    reloaded.loadViewerVolume();
    assert.equal(reloaded.settings.lastVolume, 34);
    assert.equal(storage.size, 2);
    assert.equal(calls.saves.length, 0);
});

test('Xtream source forms offer explicit HTTPS completion and never rewrite a complete URL', () => {
    const { manager } = harness();
    assert.match(manager.getSourceForm('xtream'), /id="source-add-https"/);
    assert.doesNotMatch(manager.getSourceForm('m3u'), /source-add-https/);
    assert.doesNotMatch(manager.getSourceForm('epg'), /source-add-https/);

    const handlers = {};
    let hidden = false;
    let focused = false;
    const input = {
        value: '',
        addEventListener: (event, callback) => { handlers[event] = callback; },
        focus: () => { focused = true; }
    };
    const button = {
        classList: { toggle: (_name, value) => { hidden = value; } },
        addEventListener: (event, callback) => { handlers[event] = callback; }
    };
    manager.bindXtreamHttpsSuggestion({ querySelector: selector => selector === '#source-add-https' ? button : input });
    assert.equal(hidden, true);

    for (const value of ['https://example.test', 'HTTP://example.test:8080',
        'https://example.test/playlist.m3u?value=ends/', 'example.test/path',
        'example.test:99999', 'not a host']) {
        input.value = value;
        handlers.input();
        assert.equal(hidden, true, value);
        handlers.click();
        assert.equal(input.value, value);
    }

    for (const value of ['example.test', 'example.test:8443', '[2001:db8::1]:8443']) {
        input.value = value;
        handlers.input();
        assert.equal(hidden, false, value);
        assert.equal(input.value, value, 'Typing must not rewrite the input');
        handlers.click();
        assert.equal(input.value, `https://${value}`);
        assert.equal(hidden, true);
        assert.equal(focused, true);
    }
});

test('administrator saves and fallback remain intact, while disabled or invalid Viewer storage is ignored', async () => {
    const { makePlayer, calls, storage, context } = harness();
    const admin = makePlayer('admin', 'admin');
    await admin.saveSettings({ lastVolume: 61 });
    assert.deepEqual(calls.saves[0], { lastVolume: 61 });
    const viewer = makePlayer('viewer', 'a');
    for (const value of ['broken', '{"lastVolume":101}', '{"lastVolume":-1}', '{"lastVolume":"50"}']) {
        storage.set(viewer.viewerVolumeStorageKey(), value);
        viewer.loadViewerVolume();
        assert.equal(viewer.settings.lastVolume, 80);
    }
    storage.set(viewer.viewerVolumeStorageKey(), '{"lastVolume":20,"muted":true}');
    viewer.settings.rememberVolume = false;
    viewer.loadViewerVolume();
    await viewer.saveSettings({ lastVolume: 80 });
    assert.equal(viewer.settings.lastVolume, 80);
    assert.equal(calls.saves.length, 1);
    context.API.settings.update = async () => { throw new Error('Controlled unavailable server'); };
    await admin.saveSettings({ defaultVolume: 40 });
    assert.equal(JSON.parse(storage.get('nodecast_tv_player_settings')).lastVolume, 61);
    assert.equal(JSON.parse(storage.get('nodecast_tv_player_settings')).defaultVolume, 40);
    context.API.settings.get = async () => { throw new Error('Controlled unavailable server'); };
    viewer.settings.rememberVolume = true;
    await viewer.loadSettingsFromServer();
    assert.equal(viewer.settings.lastVolume, 80, 'A Viewer does not reuse another account\'s legacy settings cache.');
    context.localStorage.setItem = () => { throw new Error('Storage unavailable'); };
    await viewer.saveSettings({ lastVolume: 80 });
});

test('a save from a stale administrator tab keeps newer unrelated settings', async () => {
    const { context, makePlayer } = harness();
    const server = { maxResolution: '1080p', lastVolume: 80, epgRefreshInterval: '24', automaticUpdateChecks: true };
    const writes = [];
    context.API.settings.get = async () => ({ ...server, epgDays: 5 });
    context.API.settings.update = async patch => {
        writes.push(JSON.parse(JSON.stringify(patch)));
        Object.assign(server, patch);
    };
    const first = makePlayer('admin', 'admin');
    const stale = makePlayer('admin', 'admin');
    await first.loadSettingsFromServer();
    await stale.loadSettingsFromServer();
    await first.saveSettings({ maxResolution: '720p' });
    await context.API.settings.update({ automaticUpdateChecks: false });
    await stale.saveSettings({ lastVolume: 0 });
    await stale.saveSettings({ epgRefreshInterval: '0' });
    assert.deepEqual(writes, [
        { maxResolution: '720p' }, { automaticUpdateChecks: false }, { lastVolume: 0 }, { epgRefreshInterval: '0' }
    ]);
    assert.deepEqual(server, { maxResolution: '720p', lastVolume: 0, epgRefreshInterval: '0', automaticUpdateChecks: false });
});

test('the administrator playback volume control sends only lastVolume', () => {
    const { calls, makePlayer } = harness();
    const player = makePlayer('admin', 'admin');
    const events = new Map();
    player.video.addEventListener = (event, handler) => events.set(event, handler);
    player.initCustomControls = () => {};
    player.init();
    assert.equal(player.video.volume, 0.8);

    player.video.volume = 0;
    events.get('volumechange')();
    assert.deepEqual(JSON.parse(JSON.stringify(calls.saves)), [{ lastVolume: 0 }]);
    assert.equal(player.settings.lastVolume, 0);
});

test('each player, source schedule and transcoding control sends only its own field', async () => {
    const { context, calls, makePlayer } = harness();
    const controls = new Map();
    context.document.getElementById = id => {
        if (!controls.has(id)) {
            controls.set(id, {
                value: '', checked: false, style: {}, events: new Map(),
                options: ['0', '1', '2', '4', '12', '24'].map(value => ({ value })),
                querySelector() { return null; },
                addEventListener(event, handler) { this.events.set(event, handler); }
            });
        }
        return controls.get(id);
    };
    const player = makePlayer('admin', 'admin');
    const page = vm.runInContext('Object.create(SettingsPage.prototype)', context);
    page.app = { player };
    page.initPlayerSettings();
    await page.initTranscodingSettings();
    const cases = [
        ['setting-arrow-keys', 'arrowKeysChangeChannel', false],
        ['setting-overlay-duration', 'overlayDuration', '12', 12],
        ['setting-default-volume', 'defaultVolume', '0', 0, 'input'],
        ['setting-remember-volume', 'rememberVolume', false],
        ['setting-autoplay-next', 'autoPlayNextEpisode', true],
        ['epg-refresh-interval', 'epgRefreshInterval', '0'],
        ['setting-hw-encoder', 'hwEncoder', 'software'],
        ['setting-max-resolution', 'maxResolution', '720p'],
        ['setting-quality', 'quality', 'high'],
        ['setting-audio-mix', 'audioMixPreset', 'night'],
        ['setting-upscale-enabled', 'upscaleEnabled', true],
        ['setting-upscale-method', 'upscaleMethod', 'software'],
        ['setting-upscale-target', 'upscaleTarget', '4k'],
        ['setting-force-proxy-tc', 'forceProxy', false],
        ['setting-auto-transcode-tc', 'autoTranscode', false],
        ['setting-force-transcode-tc', 'forceTranscode', true],
        ['setting-force-video-transcode-tc', 'forceVideoTranscode', true],
        ['setting-force-remux-tc', 'forceRemux', true],
        ['setting-stream-format-tc', 'streamFormat', 'ts'],
        ['setting-user-agent-tc', 'userAgentPreset', 'custom'],
        ['setting-user-agent-custom-tc', 'userAgentCustom', '']
    ];
    for (const [id, key, value, expected = value, event = 'change'] of cases) {
        const control = controls.get(id);
        control[typeof value === 'boolean' ? 'checked' : 'value'] = value;
        const previousWrites = calls.saves.length;
        control.events.get(event)();
        assert.equal(calls.saves.length, previousWrites + 1, id);
        assert.deepEqual(JSON.parse(JSON.stringify(calls.saves.at(-1))), { [key]: expected }, id);
        assert.equal(player.settings[key], expected, id);
    }
});

test('the schedule control displays numeric Manual only and valid older custom schedules', () => {
    const { context } = harness();
    context.document.createElement = () => ({ dataset: {} });
    const options = [{ value: '0' }, { value: '24' }];
    const select = {
        options,
        add(option) {
            option.remove = () => options.splice(options.indexOf(option), 1);
            options.push(option);
        },
        querySelector() { return options.find(option => option.dataset); }
    };
    const page = vm.runInContext('Object.create(SettingsPage.prototype)', context);
    page.showSavedRefreshInterval(select, 0);
    assert.equal(select.value, '0');
    page.showSavedRefreshInterval(select, '48');
    assert.equal(select.value, '48');
    assert.equal(options.at(-1).textContent, '48 hours (saved interval)');
    page.showSavedRefreshInterval(select, '24');
    assert.equal(select.value, '24');
    assert.equal(options.length, 2);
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
