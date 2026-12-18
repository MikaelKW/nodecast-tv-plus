'use strict';

// FFmpeg and FFprobe open network addresses on their own: redirects, HLS
// variants, segments, keys and initialisation segments. A loopback-only
// checkpoint receives every one of those connections through FFmpeg's
// -http_proxy option and applies the same outbound policy as the
// application's own requests before connecting, pinned to the checked address.

const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { resolveSafeOutboundTarget } = require('./outboundSecurity');

const CHECKPOINT_USER = 'nodecast';
const PROXY_ENVIRONMENT = /^(?:no_proxy|http_proxy|https_proxy|all_proxy|ftp_proxy)$/i;
const HOP_BY_HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const BLOCK_LOG_INTERVAL_MS = 60 * 1000;

let checkpoint = null;
let starting = null;
const recentBlocks = new Map();

function configuredSourceUrls() {
    return require('./mediaAccess').configuredSourceUrls();
}

async function policy() {
    return { fieldName: 'Media tool destination', allowPrivateHosts: await configuredSourceUrls() };
}

function expectedAuthorization(token) {
    return `Basic ${Buffer.from(`${CHECKPOINT_USER}:${token}`).toString('base64')}`;
}

function isAuthorized(req, token) {
    const provided = Buffer.from(String(req.headers['proxy-authorization'] || ''));
    const expected = Buffer.from(expectedAuthorization(token));
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

function logBlocked(destination, error) {
    const now = Date.now();
    const key = `${destination}\n${error.statusCode || ''}`;
    if (now - (recentBlocks.get(key) || 0) < BLOCK_LOG_INTERVAL_MS) return;
    recentBlocks.set(key, now);
    if (recentBlocks.size > 500) recentBlocks.delete(recentBlocks.keys().next().value);
    console.warn(`[Security] Media tools were not allowed to reach ${destination}: ${error.message}.`);
}

function forwardedHeaders(headers) {
    const result = { ...headers };
    for (const name of HOP_BY_HOP_HEADERS) delete result[name];
    return result;
}

function refuse(res, status, message, extraHeaders = {}) {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close', ...extraHeaders });
    res.end(message);
}

function refuseTunnel(socket, status, reason, extraHeaders = '') {
    if (socket.destroyed) return;
    socket.end(`HTTP/1.1 ${status} ${reason}\r\n${extraHeaders}Content-Length: 0\r\nConnection: close\r\n\r\n`);
}

function blockStatus(error) {
    return error.statusCode === 502 ? 502 : 403;
}

async function handleRequest(req, res, token) {
    if (!isAuthorized(req, token)) {
        refuse(res, 407, 'Proxy authentication required', { 'proxy-authenticate': 'Basic realm="NodeCast media tools"' });
        return;
    }

    let requested;
    try {
        requested = new URL(req.url);
        if (requested.protocol !== 'http:') throw new Error('unsupported');
    } catch {
        refuse(res, 400, 'Unsupported media tool request');
        return;
    }

    let target;
    try {
        target = await resolveSafeOutboundTarget(requested.toString(), await policy());
    } catch (error) {
        logBlocked(requested.host, error);
        refuse(res, blockStatus(error), 'Destination not allowed');
        return;
    }
    if (res.destroyed || req.destroyed) return;

    const upstream = http.request(target.parsed, {
        method: req.method,
        headers: forwardedHeaders(req.headers),
        agent: false,
        family: target.family,
        lookup(_hostname, _options, callback) {
            callback(null, target.address, target.family);
        }
    }, response => {
        res.writeHead(response.statusCode, response.statusMessage, forwardedHeaders(response.headers));
        response.pipe(res);
        response.on('error', () => res.destroy());
    });
    upstream.on('error', () => refuse(res, 502, 'Upstream connection failed'));
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
}

async function handleConnect(req, socket, head, token) {
    socket.on('error', () => socket.destroy());
    if (!isAuthorized(req, token)) {
        refuseTunnel(socket, 407, 'Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="NodeCast media tools"\r\n');
        return;
    }

    let requested;
    try {
        if (!/^(?:\[[0-9a-f:.]+\]|[^\s/:@[\]]+):\d{1,5}$/i.test(req.url)) throw new Error('unsupported');
        requested = new URL(`https://${req.url}/`);
    } catch {
        refuseTunnel(socket, 400, 'Bad Request');
        return;
    }

    let target;
    try {
        target = await resolveSafeOutboundTarget(requested.toString(), await policy());
    } catch (error) {
        logBlocked(req.url, error);
        refuseTunnel(socket, blockStatus(error), blockStatus(error) === 502 ? 'Bad Gateway' : 'Forbidden');
        return;
    }
    if (socket.destroyed) return;

    const upstream = net.connect({
        host: target.address,
        family: target.family,
        port: Number(requested.port || 443)
    });
    let connected = false;
    upstream.once('connect', () => {
        connected = true;
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
    });
    upstream.on('error', () => {
        if (connected) socket.destroy();
        else refuseTunnel(socket, 502, 'Bad Gateway');
    });
    socket.on('close', () => upstream.destroy());
}

async function start() {
    if (checkpoint) return checkpoint.url;
    if (starting) return starting;
    starting = new Promise((resolve, reject) => {
        const token = crypto.randomBytes(24).toString('hex');
        const sockets = new Set();
        const server = http.createServer((req, res) => {
            handleRequest(req, res, token).catch(() => refuse(res, 500, 'Media tool request failed'));
        });
        server.on('connect', (req, socket, head) => {
            handleConnect(req, socket, head, token).catch(() => refuseTunnel(socket, 500, 'Internal Server Error'));
        });
        server.on('connection', socket => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
        });
        server.on('clientError', (_error, socket) => socket.destroy());
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            server.unref();
            const { port } = server.address();
            checkpoint = {
                server,
                sockets,
                url: `http://${CHECKPOINT_USER}:${token}@127.0.0.1:${port}`
            };
            resolve(checkpoint.url);
        });
    }).finally(() => {
        starting = null;
    });
    return starting;
}

async function stop() {
    const current = checkpoint;
    checkpoint = null;
    if (!current) return;
    for (const socket of current.sockets) socket.destroy();
    await new Promise(resolve => current.server.close(() => resolve()));
}

function checkpointUrl() {
    if (!checkpoint) {
        const error = new Error('The media tool network checkpoint is not running');
        error.statusCode = 503;
        throw error;
    }
    return checkpoint.url;
}

// Inserts the checkpoint as an input option next to the protocol list, so it
// applies to the network input and every address that input leads to.
function withCheckpoint(args) {
    const index = args.indexOf('-protocol_whitelist');
    if (index === -1) throw new Error('Media tool arguments must restrict protocols');
    const result = args.slice();
    result.splice(index + 2, 0, '-http_proxy', checkpointUrl());
    return result;
}

// FFmpeg honours no_proxy even with an explicit -http_proxy option, which
// would let matching hosts bypass the checkpoint.
function toolEnvironment(environment = process.env) {
    const result = {};
    for (const [name, value] of Object.entries(environment)) {
        if (!PROXY_ENVIRONMENT.test(name)) result[name] = value;
    }
    return result;
}

function spawnMediaTool(command, args, options = {}) {
    return spawn(command, withCheckpoint(args), {
        ...options,
        env: toolEnvironment(options.env || process.env)
    });
}

module.exports = {
    checkpointUrl,
    spawnMediaTool,
    start,
    stop,
    toolEnvironment,
    withCheckpoint
};
