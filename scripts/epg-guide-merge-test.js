const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const component = fs.readFileSync(path.join(__dirname, '../public/js/components/EpgGuide.js'), 'utf8');
const start = '2026-01-01T12:00:00Z';
const stop = '2026-01-01T13:00:00Z';
const later = '2026-01-01T14:00:00Z';
const shared = { channelId: 'example.one', start, stop, title: 'Shared programme' };

function makeGuide(first, second) {
    const results = [
        { channels: [{ id: 'example.one' }], programmes: first },
        { channels: [{ id: 'example.one' }, { id: 'example.two' }], programmes: second }
    ];
    const loads = [];
    const box = {
        window: {},
        API: {
            sources: {
                getAll: async () => [
                    { id: 1, type: 'xtream', enabled: true },
                    { id: 2, type: 'epg', enabled: true },
                    { id: 3, type: 'epg', enabled: false }
                ],
                isVisibleIn: () => true
            },
            proxy: { epg: {
                get: async id => { loads.push(['full', id]); return results[id - 1]; },
                getNow: async id => { loads.push(['now', id]); return results[id - 1]; }
            } },
            favorites: { getAll: async () => [] }
        }
    };
    vm.runInNewContext(component, box);
    return { guide: Object.create(box.window.EpgGuide.prototype), loads };
}

test('full guide keeps one shared listing and retains programmes unique to either guide', async () => {
    const extended = { ...shared, start: stop, stop: later, title: 'Extra programme' };
    const otherChannel = { ...shared, channelId: 'example.two' };
    const differentTitle = { ...shared, title: 'Different listing' };
    const differentStop = { ...shared, stop: later };
    const { guide, loads } = makeGuide(
        [{ ...shared, description: 'First source' }],
        [{ ...shared, description: 'Second source' }, extended, otherChannel, differentTitle, differentStop]
    );
    await guide.fetchEpgData();
    assert.deepEqual(loads, [['full', 1], ['full', 2]]);
    assert.equal(guide.programmes.length, 5);
    assert.equal(guide.getProgrammesForChannel('example.one').length, 4);
    assert.equal(guide.getProgrammesForChannel('example.two').length, 1);
    assert.equal(guide.programmes[0].description, 'First source');
    assert.ok(guide.programmes.includes(extended));
    assert.ok(guide.programmes.includes(differentTitle));
    assert.ok(guide.programmes.includes(differentStop));
});

test('now-playing still uses the lightweight endpoint and keeps existing source order', async () => {
    const first = { ...shared, title: 'First listing' };
    const second = { ...shared, title: 'Second listing' };
    const { guide, loads } = makeGuide([first], [second]);
    await guide.fetchNowPlaying();
    assert.deepEqual(loads, [['now', 1], ['now', 2]]);
    assert.equal(guide.nowByChannel.get('example.one'), second);
});
