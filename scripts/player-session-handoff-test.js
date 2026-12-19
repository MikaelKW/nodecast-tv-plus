const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Live TV deletes the previous transcode session before it starts the next
// channel. HLS.js keeps refreshing a live playlist on its own timer, so it must
// be released before the deletion is sent; otherwise a refresh that lands
// while the deletion is in flight requests a playlist that no longer exists.

const events = [];
let releaseDelete;
const context = {
    AbortController,
    console: { ...console, log: () => {} },
    document: {},
    fetch: (url, options = {}) => {
        events.push(`fetch ${options.method || 'GET'} ${url}`);
        if (options.method === 'DELETE') {
            return new Promise(resolve => {
                releaseDelete = () => resolve({ ok: true });
            });
        }
        return Promise.resolve({ ok: true });
    },
    Hls: {},
    localStorage: {},
    navigator: { userAgent: '' },
    NodeCastUrl: { resolve: value => value },
    PlaybackQuality: {},
    URL,
    URLSearchParams,
    window: {},
    clearInterval: () => {},
    setInterval: () => 42
};

vm.createContext(context);
vm.runInContext(
    fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'components', 'VideoPlayer.js'), 'utf8'),
    context,
    { filename: 'VideoPlayer.js' }
);

function fakeHls(name) {
    return {
        destroyed: false,
        destroy() {
            this.destroyed = true;
            events.push(`destroy ${name}`);
        }
    };
}

function newPlayer() {
    const player = Object.create(context.window.VideoPlayer.prototype);
    player.playbackLeaseHeartbeatTimer = null;
    return player;
}

async function run() {
    // A transcoded channel is playing and the viewer switches channel.
    const player = newPlayer();
    const hls = fakeHls('session-hls');
    let recoveryDisposed = false;
    player.hls = hls;
    player.audioRecovery = { dispose: () => { recoveryDisposed = true; } };
    player.currentSessionId = 'previous-session';

    const stopping = player.stopTranscodeSession();

    assert.deepEqual(events, [
        'destroy session-hls',
        'fetch DELETE /api/transcode/previous-session'
    ], 'HLS.js must be released before the session deletion is sent.');
    assert.equal(player.hls, null,
        'No HLS.js instance may remain to refresh the playlist while the deletion is in flight.');
    assert.equal(player.audioRecovery, null);
    assert.equal(recoveryDisposed, true);
    assert.equal(player.currentSessionId, null);

    releaseDelete();
    await stopping;

    // Direct HLS playback has no transcode session; stopping the (absent)
    // session must leave it alone.
    events.length = 0;
    const direct = newPlayer();
    const directHls = fakeHls('direct-hls');
    direct.hls = directHls;
    direct.currentSessionId = null;
    await direct.stopTranscodeSession();
    assert.equal(directHls.destroyed, false, 'Direct HLS playback must not be torn down without a session.');
    assert.equal(direct.hls, directHls);
    assert.deepEqual(events, []);

    console.log('Player session handoff test passed.');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
