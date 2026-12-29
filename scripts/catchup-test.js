const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const catchup = require('../server/services/catchup');
const { cutAfterKeyframe } = require('../tests/fixtures/broadcast-recording');
const { inputAnalysisArgs } = require('../server/services/ffmpegNetwork');
const { buildRemuxArgs } = require('../server/services/remux');
const { TranscodeSession } = require('../server/services/transcodeSession');
const { isApplicationReady } = require('./helpers/applicationReadiness');

const projectRoot = path.join(__dirname, '..');
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

function testArchiveWindow() {
    assert.deepEqual(catchup.archiveWindow({ tv_archive: 1, tv_archive_duration: 3 }), { days: 3 });
    assert.deepEqual(catchup.archiveWindow({ tv_archive: '1', tv_archive_duration: '7' }), { days: 7 });
    assert.equal(catchup.archiveWindow({ tv_archive: 0, tv_archive_duration: 3 }), null);
    assert.equal(catchup.archiveWindow({ tv_archive: 1, tv_archive_duration: 0 }), null);
    assert.equal(catchup.archiveWindow({ tv_archive: 1 }), null);
    assert.equal(catchup.archiveWindow(null), null);
    assert.deepEqual(catchup.archiveWindow({ tv_archive: 1, tv_archive_duration: 9999 }), { days: catchup.MAX_ARCHIVE_DAYS });
}

function testProviderTime() {
    const summer = new Date('2026-07-01T18:30:00Z');
    const winter = new Date('2026-01-15T18:30:00Z');
    assert.equal(catchup.formatProviderTime(summer, 'Europe/Amsterdam'), '2026-07-01:20-30');
    assert.equal(catchup.formatProviderTime(winter, 'Europe/Amsterdam'), '2026-01-15:19-30');
    assert.equal(catchup.formatProviderTime(summer, 'America/New_York'), '2026-07-01:14-30');
    // Midnight is written as hour 00, not 24.
    assert.equal(catchup.formatProviderTime(new Date('2026-07-01T22:05:00Z'), 'Europe/Amsterdam'), '2026-07-02:00-05');
    // Without a valid provider time zone the time is written in UTC.
    assert.equal(catchup.formatProviderTime(summer, null), '2026-07-01:18-30');
    assert.equal(catchup.formatProviderTime(summer, 'Not/AZone'), '2026-07-01:18-30');
    assert.equal(catchup.normalizeTimeZone('Europe/Amsterdam'), 'Europe/Amsterdam');
    assert.equal(catchup.normalizeTimeZone('Mars/Base'), null);
    assert.equal(catchup.normalizeTimeZone(42), null);
}

function testResolveRequest() {
    const now = Date.parse('2026-07-01T20:00:00Z');
    const window = { days: 2 };
    const iso = time => new Date(time).toISOString();

    // A programme that ended an hour ago, aligned to minutes.
    const past = catchup.resolveRequest({
        start: iso(now - 2 * 60 * MINUTE), end: iso(now - 60 * MINUTE), window, now
    });
    assert.equal(past.providerStart, now - 2 * 60 * MINUTE);
    assert.equal(past.minutes, 60);
    assert.equal(past.leadInSeconds, 0);

    // A seek to 12m30s into it starts at the whole minute before and still
    // covers the programme's end.
    const seek = catchup.resolveRequest({
        start: iso(now - 2 * 60 * MINUTE + 12.5 * MINUTE), end: iso(now - 60 * MINUTE), window, now
    });
    assert.equal(seek.providerStart, now - 2 * 60 * MINUTE + 12 * MINUTE);
    assert.equal(seek.leadInSeconds, 30);
    assert.equal(seek.minutes, 48);

    // An ongoing programme can be watched from its start.
    const ongoing = catchup.resolveRequest({
        start: iso(now - 10 * MINUTE), end: iso(now + 50 * MINUTE), window, now
    });
    assert.equal(ongoing.minutes, 60);

    // Very long requests are capped.
    const long = catchup.resolveRequest({ start: iso(now - DAY), end: iso(now), window, now });
    assert.equal(long.minutes, catchup.MAX_DURATION_MINUTES);

    const rejects = (args, status, pattern) => assert.throws(
        () => catchup.resolveRequest({ window, now, ...args }),
        error => error.statusCode === status && pattern.test(error.message)
    );
    rejects({ start: iso(now + MINUTE), end: iso(now + 60 * MINUTE) }, 400, /not started/);
    rejects({ start: iso(now - 3 * DAY), end: iso(now - 3 * DAY + 60 * MINUTE) }, 400, /no longer/);
    rejects({ start: iso(now - 60 * MINUTE), end: iso(now - 120 * MINUTE) }, 400, /after the start/);
    rejects({ start: 'yesterday', end: iso(now) }, 400, /start/);
    rejects({ start: iso(now - 60 * MINUTE), end: undefined }, 400, /end/);
    rejects({ start: iso(now - 60 * MINUTE), end: iso(now), window: null }, 404, /not available/);
}

function testTimeshiftUrl() {
    const url = catchup.buildTimeshiftUrl(
        { url: 'http://provider.example:8080/', username: 'user name', password: 'p/ss' },
        '2001',
        Date.parse('2026-07-01T18:30:00Z'),
        90,
        'Europe/Amsterdam'
    );
    assert.equal(url, 'http://provider.example:8080/timeshift/user%20name/p%2Fss/90/2026-07-01:20-30/2001.ts');
}

function testArchiveListingStatus() {
    const now = Date.parse('2026-07-01T20:00:00Z');
    const seconds = time => String(Math.floor(time / 1000));
    const listing = (from, to, hasArchive) => ({
        start_timestamp: seconds(from), stop_timestamp: seconds(to), has_archive: hasArchive
    });
    const table = {
        epg_listings: [
            listing(now - 3 * 60 * MINUTE, now - 2 * 60 * MINUTE, 1),
            listing(now - 2 * 60 * MINUTE, now - 60 * MINUTE, '0'),
            listing(now - 60 * MINUTE, now - 10 * MINUTE, '1'),
            // Still on air: providers mark it only once it has ended.
            listing(now - 10 * MINUTE, now + 50 * MINUTE, 0)
        ]
    };
    const status = time => catchup.archiveListingStatus(table, time, now);
    assert.equal(status(now - 150 * MINUTE), true);
    assert.equal(status(now - 90 * MINUTE), false);
    assert.equal(status(now - 30 * MINUTE), true);
    assert.equal(status(now - 5 * MINUTE), null, 'A programme on air is not refused.');
    assert.equal(status(now - 10 * 60 * MINUTE), null, 'Times the provider guide does not cover are not refused.');
    assert.equal(catchup.archiveListingStatus(null, now - 90 * MINUTE, now), null);
    assert.equal(catchup.archiveListingStatus({ epg_listings: 'x' }, now - 90 * MINUTE, now), null);
    assert.equal(catchup.archiveListingStatus(table, NaN, now), null);

    // A table listed while the programme was still on air does not refuse
    // it after it has ended: the provider had not marked it yet.
    const listedOnAir = { epg_listings: [listing(now - 60 * MINUTE, now - MINUTE, 0)] };
    assert.equal(catchup.archiveListingStatus(listedOnAir, now - 30 * MINUTE, now - 2 * MINUTE), null);
    assert.equal(catchup.archiveListingStatus(listedOnAir, now - 30 * MINUTE, now), false);
    assert.doesNotThrow(() => catchup.assertArchived(listedOnAir, now - 30 * MINUTE, now - 2 * MINUTE));

    assert.doesNotThrow(() => catchup.assertArchived(table, now - 150 * MINUTE, now));
    assert.doesNotThrow(() => catchup.assertArchived(null, now - 90 * MINUTE, now));
    assert.throws(() => catchup.assertArchived(table, now - 90 * MINUTE, now),
        error => error.statusCode === 404 && /does not have/.test(error.message));
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

// A minimal Xtream provider with one archive-enabled and one plain channel.
function startProvider(timeshiftRequests, archiveTableRequests) {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/player_api.php') {
            const action = url.searchParams.get('action');
            const json = body => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(body));
            };
            if (!action) {
                return json({
                    user_info: { username: 'viewer', auth: 1, status: 'Active' },
                    server_info: { timezone: 'Europe/Amsterdam', timestamp_now: Math.floor(Date.now() / 1000) }
                });
            }
            if (action === 'get_simple_data_table') {
                archiveTableRequests.push(url.searchParams.get('stream_id'));
                const streamId = url.searchParams.get('stream_id');
                if (streamId === '2004') {
                    res.writeHead(500);
                    return res.end();
                }
                // Hourly listings for the last day, the last one on air from
                // half an hour ago (anchored to now, so the result does not
                // depend on the time of day); the gap channel has none of
                // its past programmes in the archive.
                const hour = 60 * MINUTE;
                const now = Date.now();
                if (streamId === '2005') {
                    // On air when listed, ending three seconds later.
                    return json({ epg_listings: [{
                        start_timestamp: String(Math.floor((now - 30 * MINUTE) / 1000)),
                        stop_timestamp: String(Math.ceil((now + 3000) / 1000)),
                        has_archive: 0
                    }] });
                }
                const listings = [];
                for (let index = -24; index <= 0; index++) {
                    const from = Math.floor((now - 30 * MINUTE) / 1000) * 1000 + index * hour;
                    listings.push({
                        start_timestamp: String(from / 1000),
                        stop_timestamp: String((from + hour) / 1000),
                        has_archive: streamId === '2003' || from + hour > now ? 0 : 1
                    });
                }
                return json({ epg_listings: listings });
            }
            if (action === 'get_live_categories') return json([{ category_id: '1', category_name: 'News' }]);
            if (action === 'get_live_streams') {
                return json([
                    { num: 1, name: 'Archive News', stream_id: 2001, category_id: '1', tv_archive: 1, tv_archive_duration: 3 },
                    { num: 2, name: 'Plain News', stream_id: 2002, category_id: '1', tv_archive: 0, tv_archive_duration: 0 },
                    // Advertises an archive, but the provider guide has none of its programmes.
                    { num: 3, name: 'Gap News', stream_id: 2003, category_id: '1', tv_archive: 1, tv_archive_duration: 3 },
                    // The provider guide cannot be read for this channel.
                    { num: 4, name: 'Quiet News', stream_id: 2004, category_id: '1', tv_archive: 1, tv_archive_duration: 3 },
                    // Its programme ends shortly after the guide is read.
                    { num: 5, name: 'Late News', stream_id: 2005, category_id: '1', tv_archive: 1, tv_archive_duration: 3 }
                ]);
            }
            return json([]);
        }
        if (url.pathname.startsWith('/timeshift/')) {
            timeshiftRequests.push(url.pathname);
            res.writeHead(200, { 'Content-Type': 'video/mp2t' });
            return res.end(Buffer.alloc(188 * 4, 0x47));
        }
        res.writeHead(404);
        res.end();
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

class CookieJar {
    constructor() { this.cookies = new Map(); }
    absorb(response) {
        for (const header of response.headers.getSetCookie()) {
            const pair = header.split(';', 1)[0];
            const separator = pair.indexOf('=');
            this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
        }
    }
    header() { return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '); }
}

async function testRoute() {
    const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-catchup-'));
    const timeshiftRequests = [];
    const archiveTableRequests = [];
    const provider = await startProvider(timeshiftRequests, archiveTableRequests);
    const providerUrl = `http://127.0.0.1:${provider.address().port}`;
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    let output = '';
    const child = spawn(process.execPath, ['server/index.js'], {
        cwd: projectRoot,
        env: {
            ...process.env,
            NODE_ENV: 'test',
            NODECAST_DATA_DIR: dataDirectory,
            NODECAST_DISABLE_BACKGROUND_JOBS: 'true',
            // The test provider listens on the loopback interface.
            ALLOW_LOCAL_MEDIA_URLS: 'true',
            PORT: String(port),
            JWT_SECRET: crypto.randomBytes(48).toString('hex'),
            SESSION_SECRET: crypto.randomBytes(48).toString('hex')
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });

    const jar = new CookieJar();
    const request = async (route, { method = 'GET', body, auth = true } = {}) => {
        const headers = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (auth && jar.header()) headers.Cookie = jar.header();
        const response = await fetch(`${baseUrl}${route}`, {
            method, headers, body: body === undefined ? undefined : JSON.stringify(body)
        });
        jar.absorb(response);
        const text = await response.text();
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
        return { status: response.status, payload };
    };

    try {
        const deadline = Date.now() + 30000;
        while (true) {
            if (child.exitCode !== null) throw new Error(`Server exited: ${output}`);
            try {
                if (await isApplicationReady(baseUrl)) break;
            } catch { /* starting */ }
            if (Date.now() > deadline) throw new Error('Server did not start');
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        const password = crypto.randomBytes(18).toString('base64url');
        assert.equal((await request('/api/auth/setup', {
            method: 'POST', body: { username: 'admin', password, passwordConfirmation: password }
        })).status, 201);
        const created = await request('/api/sources', {
            method: 'POST',
            body: { type: 'xtream', name: 'Archive provider', url: providerUrl, username: 'viewer', password: 'secret' }
        });
        assert.ok([200, 201].includes(created.status), JSON.stringify(created.payload));
        const sourceId = created.payload.id;

        const syncDeadline = Date.now() + 30000;
        while (true) {
            const summary = await request(`/api/proxy/catalogue/${sourceId}/live/summary`);
            if (summary.status === 200 && JSON.stringify(summary.payload).includes('"News"')) break;
            if (Date.now() > syncDeadline) throw new Error(`Live catalogue not synced: ${JSON.stringify(summary.payload)}`);
            await new Promise(resolve => setTimeout(resolve, 250));
        }

        // The archive fields reach the browser with the channel.
        const channel = await request(`/api/proxy/catalogue/${sourceId}/live/channels/2001`);
        assert.equal(channel.status, 200);
        assert.equal(Number(channel.payload.tv_archive), 1);
        assert.equal(Number(channel.payload.tv_archive_duration), 3);

        const now = Date.now();
        const minute = Math.floor(now / MINUTE) * MINUTE;
        const start = new Date(minute - 120 * MINUTE).toISOString();
        const end = new Date(minute - 60 * MINUTE).toISOString();
        const route = (streamId, from, to) => `/api/proxy/xtream/${sourceId}/catchup/${streamId}?`
            + new URLSearchParams({ start: from, end: to });

        const ok = await request(route(2001, start, end));
        assert.equal(ok.status, 200, JSON.stringify(ok.payload));
        const expectedStart = catchup.formatProviderTime(new Date(start), 'Europe/Amsterdam');
        assert.equal(ok.payload.url, `${providerUrl}/timeshift/viewer/secret/60/${expectedStart}/2001.ts`);
        assert.equal(ok.payload.providerStart, start);
        assert.equal(ok.payload.minutes, 60);

        // The returned URL is accepted by the media proxy, as for live streams.
        const proxied = await fetch(`${baseUrl}/api/proxy/stream?url=${encodeURIComponent(ok.payload.url)}`, {
            headers: { Cookie: jar.header() }
        });
        assert.equal(proxied.status, 200);
        await proxied.arrayBuffer();
        // Only playback opens the recording: the availability check reads the
        // provider guide, so it never takes a second stream connection.
        assert.equal(timeshiftRequests.length, 1);
        assert.deepEqual(archiveTableRequests, ['2001']);

        // A seek within the programme reuses the provider guide.
        const seek = await request(route(2001, new Date(minute - 90 * MINUTE).toISOString(), end));
        assert.equal(seek.status, 200, JSON.stringify(seek.payload));
        assert.deepEqual(archiveTableRequests, ['2001']);

        // A programme the provider guide marks as not archived is reported
        // before playback starts, without opening the recording.
        const refused = await request(route(2003, start, end));
        assert.equal(refused.status, 404);
        assert.equal(refused.payload.error, 'The provider archive does not have this programme.');
        // A programme still on air can be watched from its start even though
        // the provider marks it only once it has ended.
        const onAir = await request(route(2003, new Date(minute - 10 * MINUTE).toISOString(), new Date(minute + 50 * MINUTE).toISOString()));
        assert.equal(onAir.status, 200, JSON.stringify(onAir.payload));
        // Without a readable provider guide, playback decides.
        assert.equal((await request(route(2004, start, end))).status, 200);
        // A programme on air when the provider guide was read is not refused
        // from the cached guide once it has ended.
        const lateStart = new Date(minute - 10 * MINUTE).toISOString();
        const lateEnd = new Date(minute + 50 * MINUTE).toISOString();
        assert.equal((await request(route(2005, lateStart, lateEnd))).status, 200);
        await new Promise(resolve => setTimeout(resolve, 5000));
        const afterEnd = await request(route(2005, lateStart, lateEnd));
        assert.equal(afterEnd.status, 200, JSON.stringify(afterEnd.payload));
        assert.equal(timeshiftRequests.length, 1, 'No request opens a recording.');

        assert.equal((await request(route(2002, start, end))).status, 404, 'Channels without an archive have no catch-up.');
        assert.equal((await request(route(9999, start, end))).status, 404);
        assert.equal((await request(route(2001, new Date(now + 10 * MINUTE).toISOString(), new Date(now + 70 * MINUTE).toISOString()))).status, 400);
        assert.equal((await request(route(2001, new Date(now - 5 * DAY).toISOString(), new Date(now - 5 * DAY + 60 * MINUTE).toISOString()))).status, 400);
        assert.equal((await request(route(2001, 'not-a-date', end))).status, 400);
        assert.equal((await request(route(2001, start, end), { auth: false })).status, 401);

        // Provider credentials never appear in the server log.
        assert.equal(output.includes('secret/'), false);
    } catch (error) {
        console.error(output);
        throw error;
    } finally {
        child.kill('SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 500));
        if (child.exitCode === null) child.kill('SIGKILL');
        await new Promise(resolve => provider.close(resolve));
        await fs.rm(dataDirectory, { recursive: true, force: true });
    }
}

/**
 * A recording that starts just after a keyframe, with the next one more than
 * four seconds later, as providers with a five-second keyframe interval send.
 */
function recordingWithLateKeyframe() {
    const ffmpeg = require('ffmpeg-static');
    const encoded = spawnSync(ffmpeg, [
        '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=12',
        '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=12',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-g', '125', '-keyint_min', '125', '-sc_threshold', '0',
        '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'
    ], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(encoded.status, 0, String(encoded.stderr));
    return { ffmpeg, recording: cutAfterKeyframe(encoded.stdout) };
}

function testRecordingAnalysis() {
    const archiveUrl = catchup.buildTimeshiftUrl(
        { url: 'http://provider.example:8080/base/', username: 'user', password: 'secret' },
        42, Date.parse('2026-07-01T18:30:00Z'), 60, null
    );
    const liveUrl = 'http://provider.example:8080/live/user/secret/42.ts';
    assert.deepEqual(inputAnalysisArgs(liveUrl, 2000000, 3000000), ['-probesize', '2000000', '-analyzeduration', '3000000']);
    assert.deepEqual(inputAnalysisArgs('http://provider.example/live/timeshift-channel.ts', 2000000, 3000000),
        ['-probesize', '2000000', '-analyzeduration', '3000000']);

    const { ffmpeg, recording } = recordingWithLateKeyframe();
    const videoSize = limits => {
        const { stderr } = spawnSync(ffmpeg, [
            '-hide_banner', ...limits, '-i', 'pipe:0', '-map', '0:v:0', '-c', 'copy', '-frames:v', '1', '-f', 'null', '-'
        ], { input: recording, encoding: 'utf8' });
        return stderr.match(/Stream #0:0.*Video:.*?\b(\d+x\d+)\b/)?.[1] || null;
    };
    assert.equal(videoSize(inputAnalysisArgs(liveUrl, 2000000, 3000000)), null, 'The fixture needs more than the ordinary limits.');

    // Every playback path finds the video, not only managed sessions.
    const limitsIn = args => {
        const index = args.indexOf('-probesize');
        return args.slice(index, index + 4);
    };
    const session = new TranscodeSession(archiveUrl, { userAgent: 'test' });
    for (const args of [
        session.buildFFmpegArgs(),
        buildRemuxArgs({ url: archiveUrl, userAgent: 'test' }),
        inputAnalysisArgs(archiveUrl, 2000000, 3000000)
    ]) {
        assert.equal(videoSize(limitsIn(args)), '320x180');
    }
}

function testRecordingSessionArguments() {
    const archiveUrl = 'http://provider.example/timeshift/user/secret/60/2026-07-01:18-30/42.ts';
    // A provider ignores byte ranges and keeps the broadcast clock, so a
    // position is read up to instead of sought in the input.
    const args = new TranscodeSession(archiveUrl, { seekOffset: 30, videoMode: 'encode' }).buildFFmpegArgs();
    assert.equal(args[args.indexOf('-ss') + 1], '30');
    assert.ok(args.indexOf('-ss') > args.indexOf('-i'));
    assert.ok(args.indexOf('-seekable') < args.indexOf('-i') && args.includes('-seekable'));
    assert.equal(args.includes('-copyts'), false);
    assert.equal(args[args.indexOf('-fps_mode') + 1], 'vfr');
    const movie = new TranscodeSession('http://provider.example/movie/user/secret/42.mkv', { seekOffset: 30, videoMode: 'encode' });
    assert.ok(movie.buildFFmpegArgs().indexOf('-ss') < movie.buildFFmpegArgs().indexOf('-i'));
    assert.equal(movie.buildFFmpegArgs().includes('-fps_mode'), false);
}

async function testRecordingPlaylistReady() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-catchup-'));
    try {
        const session = new TranscodeSession('http://provider.example/timeshift/user/secret/60/2026-07-01:18-30/42.ts', {});
        session.playlistPath = path.join(dir, 'stream.m3u8');
        const write = (...lines) => fs.writeFile(session.playlistPath, ['#EXTM3U', ...lines].join('\n'));
        // A first segment shorter than a second does not start playback yet.
        await write('#EXTINF:0.940000,', 'seg0000.ts');
        assert.equal(await session.isPlaylistReady(4), false);
        // Rather than failing, a slow server starts with what it has.
        assert.equal(await session.waitForPlaylist(300), true);
        await write('#EXTINF:0.940000,', 'seg0000.ts', '#EXTINF:3.480000,', 'seg0001.ts');
        assert.equal(await session.isPlaylistReady(4), true);
        await write('#EXTINF:0.940000,', 'seg0000.ts', '#EXT-X-ENDLIST');
        assert.equal(await session.isPlaylistReady(4), true);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

async function run() {
    testArchiveWindow();
    testProviderTime();
    testResolveRequest();
    testTimeshiftUrl();
    testArchiveListingStatus();
    testRecordingAnalysis();
    testRecordingSessionArguments();
    await testRecordingPlaylistReady();
    await testRoute();
    console.log('Catch-up tests passed.');
}

run().catch(error => {
    console.error(error);
    process.exit(1);
});
