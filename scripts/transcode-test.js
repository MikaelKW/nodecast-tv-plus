const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-transcode-test-'));
process.env.NODECAST_CACHE_DIR = path.join(testRoot, 'cache');
// FFmpeg reaches the loopback fixtures through the media tool network
// checkpoint, as in production. The fixtures stand in for configured providers.
process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
const configuredFixtureUrls = [];
const mediaAccessPath = require.resolve('../server/services/mediaAccess');
require.cache[mediaAccessPath] = {
    id: mediaAccessPath,
    filename: mediaAccessPath,
    loaded: true,
    exports: { configuredSourceUrls: async () => configuredFixtureUrls.slice() }
};
const mediaToolNetwork = require('../server/services/mediaToolNetwork');
const { resolveFFmpegPath } = require('../server/services/ffmpegBinary');
const ffmpegPath = resolveFFmpegPath().path;
const bundledFfprobePath = require('@ffprobe-installer/ffprobe').path;
const systemFfprobe = spawnSync('ffprobe', ['-version'], {
    stdio: 'ignore',
    windowsHide: true
});
const ffprobePath = systemFfprobe.status === 0 ? 'ffprobe' : bundledFfprobePath;
const { HTTP_RECONNECT_ARGS } = require('../server/services/ffmpegNetwork');
const {
    TranscodeSession,
    createSession,
    getSession,
    removeSession,
    releasePlaybackLease,
    refreshPlaybackLease,
    cleanupStaleSessions,
    normalizePlaybackLeaseId
} = require('../server/services/transcodeSession');
const { parseMaxResolutionOverride } = require('../server/services/playbackQuality');
const { parseOptionalStreamIndex } = require('../server/services/mediaSelection');
const {
    DEFAULT_TRANSCODE_START_TIMEOUT_SECONDS,
    MAX_TRANSCODE_START_TIMEOUT_SECONDS,
    MIN_TRANSCODE_START_TIMEOUT_SECONDS,
    parseTranscodeStartTimeoutSeconds
} = require('../server/config/transcode');
const PlaybackQuality = require('../public/js/components/PlaybackQuality');
const diagnosticEvents = require('../server/services/diagnosticEvents');

function probe(url) {
    return new Promise((resolve, reject) => {
        const args = [
            '-v', 'error',
            ...HTTP_RECONNECT_ARGS,
            '-show_entries', 'format=duration',
            '-of', 'json',
            url
        ];
        const child = spawn(ffprobePath, args, { windowsHide: true });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', code => {
            if (code !== 0) return reject(new Error(`ffprobe failed (${code}): ${stderr}`));
            resolve(JSON.parse(stdout));
        });
    });
}

async function createTransientServer(mediaPath, initialStatus) {
    let requests = 0;
    const server = http.createServer((req, res) => {
        requests += 1;
        if (initialStatus && requests === 1) {
            res.writeHead(initialStatus, { Connection: 'close', 'Retry-After': '0' });
            return res.end('temporary provider rejection');
        }
        const stat = fs.statSync(mediaPath);
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        if (range) {
            const start = Number(range[1]);
            const requestedEnd = range[2] ? Number(range[2]) : stat.size - 1;
            const end = Math.min(requestedEnd, stat.size - 1);
            res.writeHead(206, {
                'Accept-Ranges': 'bytes',
                'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                'Content-Length': end - start + 1,
                'Content-Type': 'video/mp4'
            });
            if (req.method === 'HEAD') return res.end();
            fs.createReadStream(mediaPath, { start, end }).pipe(res);
            return;
        }
        res.writeHead(200, {
            'Accept-Ranges': 'bytes',
            'Content-Type': 'video/mp4',
            'Content-Length': stat.size
        });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(mediaPath).pipe(res);
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    configuredFixtureUrls.push(`http://127.0.0.1:${port}`);
    return {
        url: `http://127.0.0.1:${port}/sample.mp4`,
        requestCount: () => requests,
        close: () => new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
        })
    };
}

async function createDroppedLiveServer(mediaPath) {
    const payload = fs.readFileSync(mediaPath);
    let requests = 0;
    let rangedRequests = 0;
    const activeTimers = new Set();
    const server = http.createServer((req, res) => {
        requests += 1;
        if (req.headers.range) {
            rangedRequests += 1;
            res.writeHead(458, { Connection: 'close' });
            return res.end('ranged resume rejected');
        }

        res.writeHead(200, {
            Connection: 'close',
            'Content-Type': 'video/mp2t'
        });
        let offset = 0;
        const timer = setInterval(() => {
            if (offset >= payload.length) {
                clearInterval(timer);
                activeTimers.delete(timer);
                res.end();
                return;
            }
            const end = Math.min(offset + 4096, payload.length);
            res.write(payload.subarray(offset, end));
            offset = end;
        }, 25);
        activeTimers.add(timer);
        res.on('close', () => {
            clearInterval(timer);
            activeTimers.delete(timer);
        });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    configuredFixtureUrls.push(`http://127.0.0.1:${port}`);
    return {
        url: `http://127.0.0.1:${port}/live.ts`,
        requestCount: () => requests,
        rangedRequestCount: () => rangedRequests,
        close: () => new Promise(resolve => {
            for (const timer of activeTimers) clearInterval(timer);
            activeTimers.clear();
            server.close(resolve);
            server.closeAllConnections();
        })
    };
}

async function waitFor(predicate, timeoutMs, message) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(message);
}

async function main() {
    assert.ok(ffmpegPath, 'System FFmpeg or the optional ffmpeg-static package is required for the transcode test.');
    assert.ok(!HTTP_RECONNECT_ARGS.includes('-http_persistent'), 'Do not use an option unsupported by the bundled FFmpeg.');
    await mediaToolNetwork.start();

    const leaseId = 'controlled_playback_lease_0001';
    assert.equal(normalizePlaybackLeaseId(leaseId), leaseId);
    assert.equal(normalizePlaybackLeaseId(undefined), null);
    assert.throws(() => normalizePlaybackLeaseId('short'), /playbackLeaseId/);

    const firstLeaseSession = await createSession('https://example.com/first.mp4', {
        ownerId: 81,
        playbackLeaseId: leaseId
    });
    const secondLeaseSession = await createSession('https://example.com/second.mp4', {
        ownerId: 81,
        playbackLeaseId: leaseId
    });
    assert.equal(getSession(firstLeaseSession.id, 81), undefined, 'A replacement must retire the prior session.');
    assert.ok(getSession(secondLeaseSession.id, 81), 'The newest session must retain the playback lease.');
    assert.equal(firstLeaseSession.retired, true);

    const otherTabSession = await createSession('https://example.com/other-tab.mp4', {
        ownerId: 81,
        playbackLeaseId: 'controlled_playback_lease_0002'
    });
    assert.equal(await releasePlaybackLease(81, leaseId), 1);
    assert.equal(getSession(secondLeaseSession.id, 81), undefined);
    assert.ok(getSession(otherTabSession.id, 81), 'Releasing one tab must not stop another tab.');
    await removeSession(otherTabSession.id, 81);

    const activeLeaseSession = await createSession('https://example.com/active-tab.mp4', {
        ownerId: 82,
        playbackLeaseId: 'controlled_playback_lease_active'
    });
    const abandonedLeaseSession = await createSession('https://example.com/closed-tab.mp4', {
        ownerId: 82,
        playbackLeaseId: 'controlled_playback_lease_closed'
    });
    activeLeaseSession.lastPlaybackLeaseHeartbeat = Date.now() - (10 * 60 * 1000);
    abandonedLeaseSession.lastPlaybackLeaseHeartbeat = Date.now() - (10 * 60 * 1000);
    assert.equal(await refreshPlaybackLease(82, activeLeaseSession.playbackLeaseId), 1);
    await cleanupStaleSessions();
    assert.ok(getSession(activeLeaseSession.id, 82), 'A current tab heartbeat must retain paused playback.');
    assert.equal(
        getSession(abandonedLeaseSession.id, 82),
        undefined,
        'An abandoned browser lease must be reclaimed without waiting for the general session timeout.'
    );
    await removeSession(activeLeaseSession.id, 82);

    const ownerSessions = [];
    try {
        for (let index = 0; index < 4; index += 1) {
            ownerSessions.push(await createSession('https://example.com/controlled.mp4', { ownerId: 77 }));
        }
        await assert.rejects(
            createSession('https://example.com/controlled.mp4', { ownerId: 77 }),
            error => error.statusCode === 429
        );
    } finally {
        for (const session of ownerSessions) await removeSession(session.id, 77);
    }

    assert.equal(parseTranscodeStartTimeoutSeconds(), DEFAULT_TRANSCODE_START_TIMEOUT_SECONDS);
    assert.equal(parseTranscodeStartTimeoutSeconds('1'), MIN_TRANSCODE_START_TIMEOUT_SECONDS);
    assert.equal(parseTranscodeStartTimeoutSeconds(' 30 '), 30);
    assert.equal(parseTranscodeStartTimeoutSeconds('300'), MAX_TRANSCODE_START_TIMEOUT_SECONDS);
    for (const invalidTimeout of ['', '0', '-1', '1.5', '15seconds', '301']) {
        assert.throws(
            () => parseTranscodeStartTimeoutSeconds(invalidTimeout),
            /TRANSCODE_START_TIMEOUT_SECONDS/
        );
    }

    const projectRoot = path.join(__dirname, '..');
    const configuredTimeout = spawnSync(process.execPath, [
        '-e',
        "process.stdout.write(String(require('./server/config/transcode').TRANSCODE_START_TIMEOUT_MS))"
    ], {
        cwd: projectRoot,
        env: { ...process.env, TRANSCODE_START_TIMEOUT_SECONDS: '45' },
        encoding: 'utf8'
    });
    assert.equal(configuredTimeout.status, 0, configuredTimeout.stderr);
    assert.equal(configuredTimeout.stdout, '45000');

    const invalidConfiguredTimeout = spawnSync(process.execPath, [
        '-e',
        "require('./server/config/transcode')"
    ], {
        cwd: projectRoot,
        env: { ...process.env, TRANSCODE_START_TIMEOUT_SECONDS: '0' },
        encoding: 'utf8'
    });
    assert.notEqual(invalidConfiguredTimeout.status, 0);
    assert.match(invalidConfiguredTimeout.stderr, /TRANSCODE_START_TIMEOUT_SECONDS/);

    assert.equal(parseMaxResolutionOverride(undefined), null);
    assert.equal(parseMaxResolutionOverride('720p'), '720p');
    assert.throws(() => parseMaxResolutionOverride('1440p'), /maxResolution/);
    assert.throws(() => parseMaxResolutionOverride({}), /maxResolution/);
    assert.equal(parseOptionalStreamIndex(undefined, 'audioStreamIndex'), null);
    assert.equal(parseOptionalStreamIndex(' 2 ', 'audioStreamIndex'), 2);
    assert.throws(() => parseOptionalStreamIndex('-1', 'audioStreamIndex'), /audioStreamIndex/);
    assert.throws(() => parseOptionalStreamIndex('2.5', 'audioStreamIndex'), /audioStreamIndex/);
    assert.throws(() => parseOptionalStreamIndex('not-a-track', 'audioStreamIndex'), /audioStreamIndex/);

    const selectedAudioSession = new TranscodeSession('https://example.com/source', {
        videoMode: 'copy',
        videoCodec: 'h264',
        audioStreamIndex: 3,
        audioCodec: 'aac',
        audioChannels: 2
    });
    const selectedAudioArgs = selectedAudioSession.buildFFmpegArgs();
    assert.equal(selectedAudioArgs.filter(value => value === '-user_agent').length, 1,
        'A transcode session passes User-Agent once.');
    assert.ok(selectedAudioArgs.indexOf('-user_agent') < selectedAudioArgs.indexOf('-i'));
    const selectedAudioMap = selectedAudioArgs.findIndex((value, index) => (
        value === '-map' && selectedAudioArgs[index + 1] === '0:3?'
    ));
    assert.ok(selectedAudioMap >= 0, 'The selected absolute audio stream index must be mapped into FFmpeg.');

    const seekSession = new TranscodeSession('https://example.com/source', {
        videoMode: 'copy',
        videoCodec: 'h264',
        seekOffset: 1920
    });
    const seekArgs = seekSession.buildFFmpegArgs();
    const seekIndex = seekArgs.indexOf('-ss');
    const inputIndex = seekArgs.indexOf('-i');
    assert.ok(seekIndex >= 0 && seekIndex < inputIndex, 'VOD seeking must happen before the input is opened.');
    assert.equal(seekArgs[seekIndex + 1], '1920');
    const nonAccurateSeekIndex = seekArgs.indexOf('-noaccurate_seek');
    assert.ok(
        nonAccurateSeekIndex > seekIndex && nonAccurateSeekIndex < inputIndex,
        'Stream-copy VOD seeks must preserve matching audio and video preroll.'
    );
    assert.ok(
        seekArgs.indexOf('-copyts') < seekIndex,
        'Seeked sessions must retain source timestamps so their actual media start can be measured.'
    );
    assert.equal(seekArgs[seekArgs.indexOf('-muxpreload') + 1], '0');
    assert.equal(seekArgs[seekArgs.indexOf('-muxdelay') + 1], '0');
    assert.equal(seekArgs.includes('-seekable'), false, 'Seeked VOD input must permit HTTP byte-range seeking.');

    const ordinarySession = new TranscodeSession('https://example.com/source', {
        videoMode: 'copy',
        videoCodec: 'h264'
    });
    const ordinaryArgs = ordinarySession.buildFFmpegArgs();
    assert.ok(ordinaryArgs.indexOf('-seekable') < ordinaryArgs.indexOf('-i'));
    assert.equal(ordinaryArgs[ordinaryArgs.indexOf('-seekable') + 1], '0');
    assert.equal(ordinaryArgs.includes('-noaccurate_seek'), false);
    assert.equal(ordinaryArgs.includes('-copyts'), false);
    assert.equal(ordinaryArgs.includes('-muxdelay'), false);

    const liveSession = new TranscodeSession('https://example.com/live-source', {
        livePlayback: true,
        videoMode: 'copy',
        videoCodec: 'h264'
    });
    const liveArgs = liveSession.buildFFmpegArgs();
    for (const reconnectFlag of HTTP_RECONNECT_ARGS.filter(argument => argument.startsWith('-'))) {
        assert.equal(
            liveArgs.includes(reconnectFlag),
            false,
            'Live sessions must reopen a fresh provider connection instead of resuming a rejected byte range.'
        );
    }
    assert.match(
        liveArgs[liveArgs.indexOf('-hls_flags') + 1],
        /(?:^|\+)omit_endlist(?:\+|$)/,
        'A temporary live input disconnect must not finalize the browser playlist.'
    );
    assert.doesNotMatch(
        ordinaryArgs[ordinaryArgs.indexOf('-hls_flags') + 1],
        /(?:^|\+)omit_endlist(?:\+|$)/,
        'VOD sessions must retain ordinary end-of-stream semantics.'
    );

    const compatibilityAudioSession = new TranscodeSession('https://example.com/source', {
        videoMode: 'copy',
        videoCodec: 'h264',
        audioCodec: 'aac',
        audioChannels: 1,
        audioMixPreset: 'passthrough',
        forceAudioTranscode: true
    });
    const compatibilityAudioArgs = compatibilityAudioSession.buildFFmpegArgs();
    assert.equal(compatibilityAudioArgs[compatibilityAudioArgs.indexOf('-c:a') + 1], 'aac');
    assert.equal(compatibilityAudioArgs[compatibilityAudioArgs.indexOf('-profile:a') + 1], 'aac_low');
    assert.equal(compatibilityAudioArgs[compatibilityAudioArgs.indexOf('-ac') + 1], '2');
    assert.equal(compatibilityAudioArgs[compatibilityAudioArgs.indexOf('-af') + 1], 'aresample=async=1');

    const adaptiveLevels = [
        { height: 1080, bitrate: 5_000_000 },
        { height: 480, bitrate: 1_000_000 },
        { height: 720, bitrate: 3_000_000 }
    ];
    assert.equal(PlaybackQuality.findAdaptiveLevel(adaptiveLevels, '720p'), 2);
    assert.equal(PlaybackQuality.findAdaptiveLevel(adaptiveLevels, '480p'), 1);
    assert.equal(PlaybackQuality.findAdaptiveLevel(adaptiveLevels, 'auto'), -1);
    assert.equal(PlaybackQuality.findAdaptiveLevel([{ height: 1080 }], '720p'), -1);

    const capped = new TranscodeSession('https://example.com/source', {
        maxResolution: '4k',
        videoHeight: 720
    });
    assert.equal(capped.buildScaleFilter('software', 2160), 'scale=-2:720');

    const downscaled = new TranscodeSession('https://example.com/source', {
        maxResolution: '1080p',
        videoHeight: 2160
    });
    assert.equal(downscaled.buildScaleFilter('qsv', 1080), 'scale_qsv=w=-2:h=1080:format=nv12');

    const upscaled = new TranscodeSession('https://example.com/source', {
        upscaleEnabled: true,
        upscaleTarget: '1080p',
        videoHeight: 720
    });
    assert.equal(upscaled.buildScaleFilter('software', 1080), 'scale=-2:1080:flags=lanczos');

    // Rockchip MPP: CPU decode and scale, hardware encode with a bitrate sized
    // to the actual output height, and no hardware input acceleration.
    const rkmppSession = new TranscodeSession('https://example.com/source', {
        hwEncoder: 'rkmpp',
        maxResolution: '1080p',
        videoHeight: 720,
        quality: 'medium'
    });
    const rkmppArgs = rkmppSession.buildFFmpegArgs();
    const rkmppValue = flag => rkmppArgs[rkmppArgs.indexOf(flag) + 1];
    assert.equal(rkmppValue('-c:v'), 'h264_rkmpp');
    assert.equal(rkmppValue('-vf'), 'scale=-2:720,format=nv12');
    assert.equal(rkmppValue('-b:v'), '3000k', 'A 720p source capped at 1080p uses the 720p bitrate.');
    assert.equal(rkmppValue('-maxrate'), '4500k');
    assert.equal(rkmppValue('-bufsize'), '6000k');
    assert.equal(rkmppValue('-g'), '50');
    assert.equal(rkmppArgs.includes('-hwaccel'), false, 'Rockchip MPP decodes on the CPU.');

    const rkmppHigh = new TranscodeSession('https://example.com/source', {
        hwEncoder: 'rkmpp',
        maxResolution: '1080p',
        videoHeight: 2160,
        quality: 'high'
    }).buildFFmpegArgs();
    assert.equal(rkmppHigh[rkmppHigh.indexOf('-b:v') + 1], '8000k');
    assert.equal(rkmppHigh[rkmppHigh.indexOf('-vf') + 1], 'scale=-2:1080,format=nv12');

    // An unknown source height is capped at the decoded height, as elsewhere.
    const rkmppUnknown = new TranscodeSession('https://example.com/source', {
        hwEncoder: 'rkmpp',
        maxResolution: '1080p'
    }).buildFFmpegArgs();
    assert.equal(rkmppUnknown[rkmppUnknown.indexOf('-vf') + 1], 'scale=-2:min(ih\\,1080),format=nv12');

    // Force Video Transcode: Max Resolution is a cap, never a target, when
    // upscaling is off. A 1080p source with a 4K limit stays at 1080p.
    const forcedKnown = new TranscodeSession('https://example.com/source', {
        maxResolution: '4k',
        videoMode: 'encode',
        videoCodec: 'h264',
        videoHeight: 1080
    });
    const forcedKnownArgs = forcedKnown.buildFFmpegArgs();
    assert.equal(forcedKnownArgs[forcedKnownArgs.indexOf('-vf') + 1], 'scale=-2:1080');

    // Without a known source height, FFmpeg caps at the decoded height.
    const forcedUnknown = new TranscodeSession('https://example.com/source', {
        maxResolution: '4k',
        videoMode: 'encode',
        videoCodec: 'h264'
    });
    const unknownHeightFilter = forcedUnknown.buildScaleFilter('software', 2160);
    assert.equal(unknownHeightFilter, 'scale=-2:min(ih\\,2160)');
    assert.equal(forcedUnknown.buildScaleFilter('nvenc', 2160), 'scale_cuda=-2:min(ih\\,2160):interp_algo=lanczos:format=nv12');
    assert.equal(forcedUnknown.buildScaleFilter('vaapi', 2160), 'scale_vaapi=w=-2:h=min(ih\\,2160):format=nv12');
    assert.equal(forcedUnknown.buildScaleFilter('qsv', 2160), 'scale_qsv=w=-2:h=min(ih\\,2160):format=nv12');
    const forcedUnknownArgs = forcedUnknown.buildFFmpegArgs();
    assert.equal(forcedUnknownArgs[forcedUnknownArgs.indexOf('-vf') + 1], unknownHeightFilter);

    const mediaPath = path.join(testRoot, 'sample.mp4');
    try {
        const generated = spawnSync(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=0.5',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', mediaPath
        ], { windowsHide: true, encoding: 'utf8' });
        assert.equal(generated.status, 0, generated.stderr || 'Failed to generate test media.');
        // FFmpeg must accept the unknown-height filter exactly as it is passed
        // to -vf and keep a smaller source at its own height.
        for (const [filter, expectedHeight] of [[unknownHeightFilter, 90], ['scale=-2:min(ih\\,60)', 60]]) {
            const scaledPath = path.join(testRoot, `scaled-${expectedHeight}.mp4`);
            const scaled = spawnSync(ffmpegPath, [
                '-hide_banner', '-loglevel', 'error', '-i', mediaPath,
                '-vf', filter, '-frames:v', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', scaledPath
            ], { windowsHide: true, encoding: 'utf8' });
            assert.equal(scaled.status, 0, scaled.stderr || 'Failed to apply the scale filter.');
            const scaledProbe = spawnSync(ffprobePath, [
                '-v', 'error', '-select_streams', 'v:0',
                '-show_entries', 'stream=height', '-of', 'csv=p=0', scaledPath
            ], { windowsHide: true, encoding: 'utf8' });
            assert.equal(scaledProbe.status, 0, scaledProbe.stderr || 'Failed to inspect scaled output.');
            assert.equal(Number(scaledProbe.stdout.trim()), expectedHeight,
                `${filter} must keep the source height within its cap.`);
        }

        const retryableServer = await createTransientServer(mediaPath, 503);
        try {
            const result = await probe(retryableServer.url);
            assert.ok(Number(result.format.duration) > 0, 'ffprobe should recover from a transient HTTP 503.');
            assert.equal(retryableServer.requestCount(), 2, 'ffprobe should retry a transient server error exactly once.');
        } finally {
            await retryableServer.close();
        }

        const rejectedServer = await createTransientServer(mediaPath, 407);
        let session;
        try {
            session = new TranscodeSession('https://example.com/test-source.mp4', {
                ffmpegPath,
                videoMode: 'copy',
                videoCodec: 'h264',
                audioMixPreset: 'passthrough'
            });
            // The production constructor validates and blocks loopback URLs. The
            // controlled test swaps in its loopback fixture only after validation.
            session.url = rejectedServer.url;
            assert.equal(await session.getSegment('../../controlled.ts'), null);
            assert.equal(await session.getSegment('..%2F..%2Fcontrolled.ts'), null);
            assert.equal(await session.getSegment('segment.ts'), null);
            assert.equal(
                await session.startAndWaitForPlaylist(5_000),
                true,
                'A transcode session should retry one initial HTTP 407 and produce HLS output.'
            );
            assert.equal(rejectedServer.requestCount(), 2, 'The application-level retry should reconnect exactly once.');
        } finally {
            if (session) await session.cleanup();
            await rejectedServer.close();
        }
        const retryTrace = diagnosticEvents.list(128).filter(event => event.traceId === session.diagnosticTraceId);
        assert.ok(retryTrace.some(event => event.event === 'session_start'));
        assert.ok(retryTrace.some(event => event.event === 'path_selected' && event.reason === 'video_audio_copy'));
        assert.ok(retryTrace.some(event => event.event === 'playback_failed' && event.reason === 'process_exit'));
        assert.ok(retryTrace.some(event => event.event === 'connection_retry'));
        assert.ok(retryTrace.some(event => event.event === 'playback_ready'));
        assert.ok(retryTrace.some(event => event.event === 'session_cleanup'));
        assert.equal(JSON.stringify(retryTrace).includes(rejectedServer.url), false);

        const seekMediaPath = path.join(testRoot, 'seek-sample.mp4');
        const generatedSeekMedia = spawnSync(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24:d=8',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
            '-c:v', 'libx264',
            '-g', '96',
            '-keyint_min', '96',
            '-sc_threshold', '0',
            '-c:a', 'aac',
            '-shortest',
            '-y', seekMediaPath
        ], { windowsHide: true, encoding: 'utf8' });
        assert.equal(generatedSeekMedia.status, 0, generatedSeekMedia.stderr || 'Failed to generate seek test media.');

        const seekServer = await createTransientServer(seekMediaPath);
        let seekedSession;
        try {
            seekedSession = new TranscodeSession('https://example.com/seek-source.mp4', {
                ffmpegPath,
                ffprobePath,
                seekOffset: 5,
                videoMode: 'copy',
                videoCodec: 'h264',
                audioCodec: 'aac',
                audioChannels: 1,
                audioMixPreset: 'passthrough'
            });
            seekedSession.url = seekServer.url;
            assert.equal(
                await seekedSession.startAndWaitForPlaylist(10_000, 1),
                true,
                'A seeked test session should generate an HLS playlist.'
            );
            assert.ok(
                seekedSession.mediaStartTime < 5 && seekedSession.mediaStartTime >= 3.5,
                `The measured session start should expose keyframe preroll; received ${seekedSession.mediaStartTime}.`
            );
        } finally {
            if (seekedSession) await seekedSession.cleanup();
            await seekServer.close();
        }

        const liveMediaPath = path.join(testRoot, 'dropped-live.ts');
        const generatedLiveMedia = spawnSync(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24:d=6',
            '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=6',
            '-c:v', 'libx264', '-preset', 'ultrafast',
            '-g', '48', '-sc_threshold', '0',
            '-c:a', 'aac', '-shortest',
            '-f', 'mpegts', '-y', liveMediaPath
        ], { windowsHide: true, encoding: 'utf8' });
        assert.equal(generatedLiveMedia.status, 0, generatedLiveMedia.stderr || 'Failed to generate live test media.');

        const droppedLiveServer = await createDroppedLiveServer(liveMediaPath);
        let droppedLiveSession;
        try {
            droppedLiveSession = new TranscodeSession('https://example.com/live-source.ts', {
                ffmpegPath,
                livePlayback: true,
                videoMode: 'encode',
                videoCodec: 'h264',
                // Match the generated clip so this reconnect check does not
                // depend on an unrelated 1080p software-upscaling workload.
                videoHeight: 90,
                audioCodec: 'aac',
                audioChannels: 1
            });
            const liveArgs = droppedLiveSession.buildFFmpegArgs();
            assert.equal(liveArgs[liveArgs.indexOf('-vf') + 1], 'scale=-2:90');
            droppedLiveSession.url = droppedLiveServer.url;
            assert.equal(
                await droppedLiveSession.startAndWaitForPlaylist(10_000, 1),
                true,
                'The controlled live session should generate its initial HLS playlist.'
            );
            const initialLivePlaylist = await droppedLiveSession.getPlaylist();
            const initialSegmentIndexes = Array.from(initialLivePlaylist.matchAll(/seg(\d+)\.ts/g), match => Number(match[1]));
            const initialLastSegment = Math.max(...initialSegmentIndexes);
            await waitFor(
                () => droppedLiveServer.requestCount() >= 2,
                15_000,
                'A dropped live input should be reopened as a fresh provider request.'
            );
            await waitFor(async () => {
                const playlist = await droppedLiveSession.getPlaylist();
                const indexes = Array.from(playlist?.matchAll(/seg(\d+)\.ts/g) || [], match => Number(match[1]));
                return indexes.some(index => index > initialLastSegment);
            }, 10_000, 'A fresh live connection should append new segments to the existing browser timeline.');
            const livePlaylist = await droppedLiveSession.getPlaylist();
            assert.ok(livePlaylist?.includes('.ts'), 'The restarted live session must retain playable segments.');
            assert.equal(livePlaylist.includes('#EXT-X-ENDLIST'), false, 'A live disconnect must not finalize the HLS playlist.');
            assert.equal(
                droppedLiveServer.rangedRequestCount(),
                0,
                'A live restart must not issue the byte-range resume rejected by affected providers.'
            );
            assert.ok(
                ['running', 'reconnecting'].includes(droppedLiveSession.status),
                `The restarted live session must remain active; received ${droppedLiveSession.status}.`
            );
        } finally {
            if (droppedLiveSession) await droppedLiveSession.cleanup();
            await droppedLiveServer.close();
        }
    } finally {
        await mediaToolNetwork.stop();
        fs.rmSync(testRoot, { recursive: true, force: true });
    }

    console.log('Transcode tests passed.');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
