const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const filename = require.resolve('../server/services/transcodeSession');
const source = readFileSync(filename, 'utf8');
const requireService = createRequire(filename);

function fixture({ ready = () => false, wakeDelay = 0, mkdir = async () => {}, rm = async () => {} } = {}) {
    let now = 0;
    const sleeps = [];
    const reads = [];
    let spawns = 0;
    const module = { exports: {} };
    const overrides = {
        'node:perf_hooks': { performance: { now: () => now } },
        fs: { promises: { mkdir, rm } },
        './mediaToolNetwork': { spawnMediaTool() { spawns += 1; throw new Error('Unexpected FFmpeg launch'); } }
    };
    runInNewContext(source, {
        module, require: id => overrides[id] ?? requireService(id), process,
        console: { log() {}, error() {} },
        setTimeout(callback, delay) {
            sleeps.push(delay);
            now += delay + (sleeps.length === 3 ? wakeDelay : 0);
            queueMicrotask(callback);
        }
    }, { filename });
    const session = new module.exports.TranscodeSession('https://example.com/test.ts');
    session.isPlaylistReady = async () => {
        reads.push(now);
        return ready(now);
    };
    return { session, sleeps, reads, spawnCount: () => spawns };
}

test('reads a playlist on the last poll, even if the timer wakes late', async () => {
    const { session, sleeps, reads } = fixture({ ready: now => now >= 490, wakeDelay: 140 });
    assert.equal(await session.waitForPlaylist(500), true);
    assert.deepEqual(sleeps, [200, 200, 100]);
    assert.deepEqual(reads, [0, 200, 400, 640]);
});

test('missing playlist returns after a final read without an additional sleep', async () => {
    const { session, sleeps, reads } = fixture();
    assert.equal(await session.waitForPlaylist(450), false);
    assert.deepEqual(sleeps, [200, 200, 50]);
    assert.deepEqual(reads, [0, 200, 400, 450]);
});

test('a session retired while the playlist is being read is not ready', async () => {
    const { session, sleeps } = fixture();
    session.isPlaylistReady = async () => {
        await session.cleanup();
        return true;
    };
    assert.equal(await session.waitForPlaylist(), false);
    assert.equal(sleeps.length, 0);
});

test('clean completion preserves a short playlist while a failed run is not ready', async () => {
    const { session, reads } = fixture({ ready: () => true });
    session.status = 'stopped';
    assert.equal(await session.waitForPlaylist(), true);
    session.status = 'error';
    assert.equal(await session.waitForPlaylist(), false);
    assert.deepEqual(reads, [0]);
});

test('retirement during directory creation prevents an FFmpeg launch', async () => {
    let finishMkdir;
    let directoryExists = false;
    const { session, spawnCount } = fixture({
        mkdir: () => new Promise(resolve => {
            finishMkdir = () => {
                directoryExists = true;
                resolve();
            };
        }),
        rm: async () => { directoryExists = false; }
    });
    const starting = session.start();
    await session.cleanup();
    finishMkdir();
    await assert.rejects(starting, { statusCode: 409 });
    assert.equal(spawnCount(), 0);
    assert.equal(directoryExists, false);
    assert.equal(session.status, 'stopped');
});
