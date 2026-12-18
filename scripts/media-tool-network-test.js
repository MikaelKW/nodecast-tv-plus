'use strict';

// FFmpeg and FFprobe follow redirects and HLS entries on their own. These
// checks use synthetic listeners only: a configured provider on 127.0.0.1 and
// destinations that are not configured on 127.0.0.2 and on another 127.0.0.1
// port. Every network connection of the media tools must pass the checkpoint.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
const configuredSourceUrls = [];
const mediaAccessPath = require.resolve('../server/services/mediaAccess');
require.cache[mediaAccessPath] = {
    id: mediaAccessPath,
    filename: mediaAccessPath,
    loaded: true,
    exports: { configuredSourceUrls: async () => configuredSourceUrls.slice() }
};

const mediaToolNetwork = require('../server/services/mediaToolNetwork');
const { FFMPEG_PROTOCOL_WHITELIST } = require('../server/services/urlSecurity');
const { resolveFFmpegPath } = require('../server/services/ffmpegBinary');

const root = path.join(__dirname, '..');
const ffmpegPath = resolveFFmpegPath().path;
const ffprobePath = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0
    ? 'ffprobe'
    : require('@ffprobe-installer/ffprobe').path;
const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-media-tool-network-'));

function listen(server, host) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, host, () => resolve(server.address().port));
    });
}

function close(server) {
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(() => resolve()));
}

function runTool(command, args, { checkpoint = true } = {}) {
    return new Promise(resolve => {
        const child = checkpoint
            ? mediaToolNetwork.spawnMediaTool(command, args, { windowsHide: true })
            : spawn(command, args, { windowsHide: true });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
        child.on('close', code => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });
}

function toolArgs(tool, url) {
    const args = ['-hide_banner', '-v', 'error', '-rw_timeout', '5000000', '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST];
    if (tool === 'ffprobe') {
        args.push('-show_entries', 'stream=codec_type,codec_name', '-of', 'json', url);
    } else {
        args.push('-i', url, '-map', '0', '-c', 'copy', '-f', 'null', '-');
    }
    return args;
}

function checkpointParts() {
    const parsed = new URL(mediaToolNetwork.checkpointUrl());
    return {
        port: Number(parsed.port),
        authorization: `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString('base64')}`
    };
}

function proxyGet(url, { authorized = true } = {}) {
    const { port, authorization } = checkpointParts();
    return new Promise((resolve, reject) => {
        const request = http.request({
            host: '127.0.0.1',
            port,
            path: url,
            headers: authorized ? { 'proxy-authorization': authorization } : {}
        }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { body += chunk; });
            response.on('end', () => resolve({ status: response.statusCode, body }));
        });
        request.on('error', reject);
        request.end();
    });
}

function proxyConnect(destination, { authorized = true, followUp = null } = {}) {
    const { port, authorization } = checkpointParts();
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        let received = '';
        socket.setEncoding('latin1');
        socket.on('connect', () => {
            socket.write(`CONNECT ${destination} HTTP/1.1\r\nHost: ${destination}\r\n${authorized ? `Proxy-Authorization: ${authorization}\r\n` : ''}\r\n`);
        });
        socket.on('data', chunk => {
            received += chunk;
            if (followUp && /^HTTP\/1\.1 200[^\r]*\r\n\r\n/.test(received) && !socket.followedUp) {
                socket.followedUp = true;
                socket.write(followUp);
            }
        });
        socket.on('end', () => resolve(received));
        socket.on('close', () => resolve(received));
        socket.on('error', reject);
        setTimeout(() => socket.destroy(), 3000);
    });
}

async function main() {
    assert.ok(ffmpegPath, 'FFmpeg is required for the media tool network test.');
    assert.ok(FFMPEG_PROTOCOL_WHITELIST.split(',').includes('httpproxy'),
        'HTTPS inputs need httpproxy to pass through the checkpoint.');

    // Fails closed before the checkpoint runs.
    assert.throws(() => mediaToolNetwork.withCheckpoint(['-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST, '-i', 'http://example.com/']),
        error => error.statusCode === 503);
    assert.throws(() => mediaToolNetwork.withCheckpoint(['-i', 'http://example.com/']), /restrict protocols/);

    const environment = mediaToolNetwork.toolEnvironment({
        PATH: '/bin', no_proxy: '*', NO_PROXY: '*', http_proxy: 'http://x', HTTPS_PROXY: 'http://x', ALL_PROXY: 'http://x', LANG: 'C'
    });
    assert.deepEqual(environment, { PATH: '/bin', LANG: 'C' }, 'Proxy settings must not reach the media tools.');

    // Synthetic media: a short HLS stream with several segments.
    const mediaDirectory = path.join(workDirectory, 'media');
    fs.mkdirSync(mediaDirectory);
    const generated = spawnSync(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x90:rate=25',
        '-f', 'lavfi', '-i', 'sine=duration=4',
        '-c:v', 'libx264', '-g', '25', '-c:a', 'aac', '-shortest',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(mediaDirectory, 'segment%d.ts'),
        path.join(mediaDirectory, 'index.m3u8')
    ], { encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr || 'Failed to generate synthetic HLS media.');
    const segmentCount = fs.readdirSync(mediaDirectory).filter(name => name.endsWith('.ts')).length;
    assert.ok(segmentCount >= 3, 'The synthetic stream needs several segments.');

    const internalHits = [];
    const recordInternal = label => (req, res) => {
        internalHits.push(`${label} ${req.method} ${req.url}`);
        res.writeHead(404);
        res.end();
    };
    const internal = http.createServer(recordInternal('internal'));
    const sameHostOtherPort = http.createServer(recordInternal('other-port'));
    const internalPort = await listen(internal, '127.0.0.2');
    const otherPort = await listen(sameHostOtherPort, '127.0.0.1');
    const internalBase = `http://127.0.0.2:${internalPort}`;

    const providerRequests = [];
    let providerBase = '';
    const provider = http.createServer((req, res) => {
        providerRequests.push(req.url);
        const playlist = body => {
            res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
            res.end(body);
        };
        const redirect = location => {
            res.writeHead(302, { location });
            res.end();
        };
        switch (req.url) {
            case '/redirect.ts': return redirect(`${internalBase}/via-redirect`);
            case '/redirect-relative.ts': return redirect(`//127.0.0.2:${internalPort}/via-scheme-relative`);
            case '/redirect-chain.ts': return redirect(`${providerBase}/redirect.ts`);
            case '/redirect-other-port.ts': return redirect(`http://127.0.0.1:${otherPort}/via-other-port`);
            case '/segment.m3u8': return playlist(`#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${internalBase}/via-segment.ts\n#EXT-X-ENDLIST\n`);
            case '/variant.m3u8': return playlist(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n${internalBase}/via-variant.m3u8\n`);
            case '/key.m3u8': return playlist(`#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-KEY:METHOD=AES-128,URI="${internalBase}/via-key"\n#EXTINF:1,\n${providerBase}/media/segment0.ts\n#EXT-X-ENDLIST\n`);
            case '/map.m3u8': return playlist(`#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="${internalBase}/via-map.mp4"\n#EXTINF:1,\n${providerBase}/media/segment0.ts\n#EXT-X-ENDLIST\n`);
            case '/redirect-segment.m3u8': return playlist(`#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${providerBase}/redirect.ts\n#EXT-X-ENDLIST\n`);
            case '/plain.txt': res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('provider-ok');
            default: break;
        }
        const match = /^\/media\/((?:index\.m3u8)|(?:segment\d+\.ts))$/.exec(req.url);
        if (!match) {
            res.writeHead(404);
            return res.end();
        }
        res.writeHead(200);
        return res.end(fs.readFileSync(path.join(mediaDirectory, match[1])));
    });
    const providerPort = await listen(provider, '127.0.0.1');
    providerBase = `http://127.0.0.1:${providerPort}`;
    configuredSourceUrls.push(`${providerBase}/playlist.m3u`);

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    const previousNoProxy = process.env.no_proxy;
    // FFmpeg would bypass the checkpoint for these hosts if the setting reached it.
    process.env.no_proxy = '127.0.0.1,127.0.0.2';

    try {
        // Without the checkpoint, FFmpeg follows a provider redirect anywhere.
        const unchecked = await runTool(ffprobePath, toolArgs('ffprobe', `${providerBase}/redirect.ts`), { checkpoint: false });
        assert.ok(internalHits.some(hit => hit.includes('/via-redirect')),
            `Control: FFprobe without the checkpoint reaches the destination. ${unchecked.stderr}`);
        internalHits.length = 0;

        await mediaToolNetwork.start();
        assert.match(mediaToolNetwork.checkpointUrl(), /^http:\/\/nodecast:[0-9a-f]{48}@127\.0\.0\.1:\d+$/);
        const inserted = mediaToolNetwork.withCheckpoint(['-v', 'error', '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST, '-i', 'http://example.com/']);
        assert.deepEqual(inserted.slice(2, 6), ['-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST, '-http_proxy', mediaToolNetwork.checkpointUrl()]);
        assert.ok(inserted.indexOf('-http_proxy') < inserted.indexOf('-i'), 'The checkpoint applies to the input.');

        // The checkpoint itself.
        assert.equal((await proxyGet(`${providerBase}/plain.txt`, { authorized: false })).status, 407,
            'The checkpoint is not an open relay.');
        const allowed = await proxyGet(`${providerBase}/plain.txt`);
        assert.equal(allowed.status, 200);
        assert.equal(allowed.body, 'provider-ok');
        assert.equal((await proxyGet(`${internalBase}/direct`)).status, 403);
        assert.equal((await proxyGet(`http://127.0.0.1:${otherPort}/direct`)).status, 403);
        assert.equal((await proxyGet('http://169.254.169.254/latest/meta-data/')).status, 403);
        assert.equal((await proxyGet('ftp://example.com/file')).status, 400);
        assert.match(await proxyConnect(`127.0.0.2:${internalPort}`), /^HTTP\/1\.1 403/);
        assert.match(await proxyConnect(`127.0.0.1:${providerPort}`, { authorized: false }), /^HTTP\/1\.1 407/);
        assert.match(await proxyConnect('example.com'), /^HTTP\/1\.1 400/, 'A tunnel needs a host and port.');
        const tunnelled = await proxyConnect(`127.0.0.1:${providerPort}`, {
            followUp: `GET /plain.txt HTTP/1.1\r\nHost: 127.0.0.1:${providerPort}\r\nConnection: close\r\n\r\n`
        });
        assert.match(tunnelled, /^HTTP\/1\.1 200 Connection Established\r\n\r\nHTTP\/1\.1 200 OK[\s\S]*provider-ok/);
        assert.deepEqual(internalHits, [], 'Refused checkpoint requests never reach the destination.');

        // Every way a provider can lead the media tools elsewhere.
        const tricks = ['/redirect.ts', '/redirect-relative.ts', '/redirect-chain.ts', '/redirect-other-port.ts', '/segment.m3u8',
            '/variant.m3u8', '/key.m3u8', '/map.m3u8', '/redirect-segment.m3u8'];
        for (const tool of ['ffprobe', 'ffmpeg']) {
            for (const trick of tricks) {
                const result = await runTool(tool === 'ffprobe' ? ffprobePath : ffmpegPath, toolArgs(tool, `${providerBase}${trick}`));
                assert.deepEqual(internalHits, [], `${tool} ${trick} must not reach a destination that is not configured. ${result.stderr}`);
            }
        }
        assert.ok(warnings.some(line => line.includes(`Media tools were not allowed to reach 127.0.0.2:${internalPort}`)),
            'Refused destinations are logged.');

        // Ordinary playback through the checkpoint.
        const probed = await runTool(ffprobePath, toolArgs('ffprobe', `${providerBase}/media/index.m3u8`));
        assert.equal(probed.code, 0, probed.stderr);
        const streams = JSON.parse(probed.stdout).streams.map(stream => `${stream.codec_type}:${stream.codec_name}`);
        assert.ok(streams.includes('video:h264') && streams.includes('audio:aac'), `Unexpected streams: ${streams.join(', ')}`);
        providerRequests.length = 0;
        const copied = await runTool(ffmpegPath, toolArgs('ffmpeg', `${providerBase}/media/index.m3u8`));
        assert.equal(copied.code, 0, copied.stderr);
        const segmentsRead = new Set(providerRequests.filter(url => /segment\d+\.ts$/.test(url)));
        assert.equal(segmentsRead.size, segmentCount, 'FFmpeg reads every segment through the checkpoint.');

        // Every launch of a network-capable media tool uses the checkpoint.
        for (const file of ['server/routes/probe.js', 'server/routes/transcode.js', 'server/routes/remux.js',
            'server/routes/subtitle.js', 'server/services/transcodeSession.js']) {
            const source = fs.readFileSync(path.join(root, file), 'utf8');
            assert.match(source, /spawnMediaTool\(/, `${file} launches media tools through the checkpoint.`);
            assert.doesNotMatch(source, /\bspawn\((?:ffmpegPath|ffprobePath|this\.options\.ffmpegPath)\b/,
                `${file} must not launch a network-capable media tool directly.`);
        }

        await mediaToolNetwork.stop();
        assert.throws(() => mediaToolNetwork.checkpointUrl(), error => error.statusCode === 503);
    } finally {
        console.warn = originalWarn;
        if (previousNoProxy === undefined) delete process.env.no_proxy;
        else process.env.no_proxy = previousNoProxy;
        await mediaToolNetwork.stop();
        await Promise.all([close(provider), close(internal), close(sameHostOtherPort)]);
        fs.rmSync(workDirectory, { recursive: true, force: true });
    }

    console.log('Media tool network checks passed.');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
