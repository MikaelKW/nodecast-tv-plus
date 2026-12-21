const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const vm = require('node:vm');

const root = fs.realpathSync(os.tmpdir());
const directory = fs.mkdtempSync(path.join(root, 'nodecast-live-guide-'));
process.env.NODECAST_DATA_DIR = directory;
const { getUpcoming, GUIDE_WINDOW_MS } = require('../server/services/epgGuideData');
const { getDb } = require('../server/db/sqlite');
after(() => {
    getDb().close();
    const target = fs.realpathSync(directory);
    assert.equal(path.dirname(target), root);
    assert.match(path.basename(target), /^nodecast-live-guide-/);
    fs.rmSync(target, { recursive: true });
});

function clientFixture() {
    const window = { app: { currentPage: 'guide', channelList: {
        guideChannels: [{ tvgId: 'ch1', name: 'First' }], isHidden: () => false,
        clearProgramInfoCache() {}, updateVisibleEpgInfo() {}
    } } };
    let requests = [];
    const context = { window, document: { hidden: false }, console: { log() {}, warn() {} },
        setInterval: () => 1, clearInterval() {}, escapeHtml: String,
        API: { sources: {getAll: async () => [{ id: 10, type: 'epg', enabled: true }], isVisibleIn: () => true},
            favorites: { getAll: async () => [] }, proxy: { epg: {
                getNow: async () => ({ channels: [{ id: 'ch1', name: 'First' }], programmes: [] }),
                getUpcoming: async (...args) => { requests.push(args); return [{ title: 'Next' }]; }
            } } }
    };
    for (const name of ['EpgGuide', 'VideoPlayer']) {
        vm.runInNewContext(fs.readFileSync(require.resolve(`../public/js/components/${name}`), 'utf8'), context);
    }
    const scrolled = [];
    const old = { scrollLeft: 75, scrollTop: 140 };
    const next = { addEventListener() {}, scrollTo(left, top) { scrolled.push([left, top]); } };
    const guide = Object.assign(Object.create(window.EpgGuide.prototype), {
        fullEpgGeneration: 0, fullEpgLoaded: true, visibleRows: new Map(), favorites: new Set(),
        scrollContainer: old, container: { innerHTML: 'Original grid', querySelector: () => next },
        updateFilteredChannels() { this.filteredChannels = this.allMatchedChannels; },
        updateDateDisplay() {}, generateTimeSlots: () => [], debounce: cb => cb,
        updateVisibleRows() {}, syncHeaderCornerWidth() {}, updateNowIndicator() {},
        startBackgroundRefresh() {}, startTime: new Date(), rowHeight: 42, timeOffset: 0
    });
    window.app.epgGuide = guide;
    return { guide, context, window, scrolled, old, requests };
}

test('refreshing the open guide updates data and preserves both axes at render time', async () => {
    const { guide, scrolled, old, window } = clientFixture();
    let finish;
    guide._fetchFromSources = () => new Promise(resolve => { finish = resolve; });
    const loading = guide.refreshNowPlayingIfVisible();
    assert.equal(guide.container.innerHTML, 'Original grid');
    old.scrollTop = 220;
    old.scrollLeft = 85;
    finish({ channels: [{ id: 'ch1' }], programmes: [{ channelId: 'ch1', title: 'Updated' }] });
    assert.equal(await loading, true);
    assert.equal(guide.getProgrammesForChannel('ch1')[0].title, 'Updated');
    assert.deepEqual(scrolled, [[85, 220]]);

    guide.container.innerHTML = 'Updated grid';
    guide._fetchFromSources = async () => { throw new Error('Synthetic refresh failure'); };
    assert.equal(await guide.refreshNowPlayingIfVisible(), false);
    assert.equal(guide.container.innerHTML, 'Updated grid');
    window.app.currentPage = 'live';
    let nowRequests = 0;
    guide.fetchNowPlaying = async () => { nowRequests++; };
    assert.equal(await guide.refreshNowPlayingIfVisible(), true);
    assert.equal(nowRequests, 1);
});

test('invalidating a guide discards a late refresh', async () => {
    const { guide } = clientFixture();
    let finish;
    guide._fetchFromSources = () => new Promise(resolve => { finish = resolve; });
    const old = guide.loadEpg({ background: true });
    guide.invalidateFullGuide();
    finish({ channels: [{ id: 'old' }], programmes: [] });
    assert.equal(await old, false);
    assert.equal(guide.fullEpgLoaded, false);
});

test('Up Next matches the saved guide source and ignores a late response after switching', async () => {
    const { guide, requests, window } = clientFixture();
    guide.fullEpgLoaded = false;
    await guide.fetchNowPlaying();
    await guide.getStoredUpcoming('ch1', 'First');
    assert.deepEqual(requests, [[10, 'ch1']]);

    const results = [];
    guide.getCurrentProgram = () => ({ title: 'Current' });
    let finish;
    guide.getStoredUpcoming = () => new Promise(resolve => { finish = resolve; });
    const player = Object.assign(Object.create(window.VideoPlayer.prototype), {
        _playId: 1, updateNowPlaying: (...args) => results.push(args)
    });
    const pending = player.fetchEpgData({ tvgId: 'ch1', sourceType: 'm3u' });
    player._playId++;
    finish([{ title: 'Old next' }]);
    await pending;
    assert.deepEqual(results, []);
});

test('the indexed saved-guide lookup limits results to one source, channel and time window', () => {
    const db = getDb();
    const now = Date.UTC(2026, 11, 1, 12);
    const insert = db.prepare(`INSERT INTO epg_programs
        (source_id, channel_id, start_time, end_time, title) VALUES (?, ?, ?, ?, ?)`);
    db.transaction(() => {
        for (let i = 0; i < 50000; i++) insert.run(1, `other-${i}`, now + 1, now + 120, 'Other');
        for (let n = 8; n > 0; n--) insert.run(1, 'selected', now + n * 100, now + n * 100 + 60, `Next ${n}`);
        insert.run(1, 'selected', now - 10, now + 10, 'On now');
        insert.run(2, 'selected', now + 1, now + 10, 'Different source');
        insert.run(1, 'far', now + GUIDE_WINDOW_MS + 1, now + GUIDE_WINDOW_MS + 10, 'Outside of window');
    })();
    assert.deepEqual(getUpcoming(1, 'selected', now).map(row => row.title), ['Next 1', 'Next 2', 'Next 3', 'Next 4', 'Next 5']);
    assert.deepEqual(getUpcoming(1, 'far', now), []);
    assert.throws(() => getUpcoming(1, [], now), /Invalid guide channel id/);
});
