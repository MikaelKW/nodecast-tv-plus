const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function fixture() {
    const plays = [];
    const requests = [];
    const classes = { add() {}, remove() {} };
    const window = {};
    const document = { getElementById: () => null };
    const API = { proxy: { xtream: { getStreamUrl: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) } } };
    for (const script of ['VideoPlayer', 'ChannelList']) {
        vm.runInNewContext(fs.readFileSync(require.resolve(`../public/js/components/${script}`), 'utf8'), { window, document, API });
    }
    const player = Object.assign(Object.create(window.VideoPlayer.prototype), {
        _playId: 0, overlay: { classList: classes }, nowPlaying: { classList: classes },
        video: { pause() {}, load() {} }, finishBrowserPlayback() {}, stopTranscodeSession() {},
        getPreferredXtreamStreamFormat: () => 'm3u8',
        play(channel, url) { this._playId++; plays.push([channel.streamId, url]); }
    });
    window.app = { player, rememberLastLiveChannel() {} };
    const list = Object.assign(Object.create(window.ChannelList.prototype), { syncPlayingChannelSelection() {} });
    return {
        plays, requests, player, list,
        select: streamId => list.playChannelRecord({ sourceType: 'xtream', sourceId: 1, streamId })
    };
}

test('Stop cancels a pending Xtream selection without preventing a later selection', async () => {
    const { select, player, requests, plays } = fixture();
    const old = select(1);
    player.stop();
    requests[0].resolve({ url: 'https://example.invalid/1' });
    await old;
    assert.deepEqual(plays, []);
    const next = select(2);
    requests[1].resolve({ url: 'https://example.invalid/2' });
    await next;
    assert.deepEqual(plays, [[2, 'https://example.invalid/2']]);
});

test('a changed channel ignores the late result or rejection of a superseded selection', async () => {
    for (const rejects of [false, true]) {
        const { select, requests, plays } = fixture();
        const old = select(1);
        const next = select(2);
        if (rejects) requests[0].reject(new Error('Old request failed'));
        else requests[0].resolve({ url: 'https://example.invalid/1' });
        await old;
        assert.deepEqual(plays, []);
        requests[1].resolve({ url: 'https://example.invalid/2' });
        await next;
        assert.deepEqual(plays, [[2, 'https://example.invalid/2']]);
    }
});

test('an active selection still reports stream URL failures', async () => {
    const { select, requests } = fixture();
    const current = select(1);
    requests[0].reject(new Error('Current request failed'));
    await assert.rejects(current, /Current request failed/);
});

test('leaving the page discards a pending selection without stopping an already active stream', async () => {
    const { select, list, player, requests, plays } = fixture();
    const previous = select(1);
    requests[0].resolve({ url: 'https://example.invalid/1' });
    await previous;
    const pending = select(2);
    const playingGeneration = player._playId;
    list.cancelPendingPlaybackSelection();
    requests[1].resolve({ url: 'https://example.invalid/2' });
    await pending;
    assert.deepEqual(plays, [[1, 'https://example.invalid/1']]);
    assert.equal(player._playId, playingGeneration);
});
