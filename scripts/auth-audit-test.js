'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');
const OTPAuth = require('otpauth');
const authAudit = require('../server/services/authAudit');

const projectRoot = path.join(__dirname, '..');
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';

// ---------------------------------------------------------------------------
// Unit tests: storage, sanitizing, filtering and retention
// ---------------------------------------------------------------------------

function createMemoryAudit({ settings = {}, start = Date.parse('2026-11-01T12:00:00Z') } = {}) {
    const database = new Database(':memory:');
    let time = start;
    const audit = authAudit.createAuthAudit({
        getDb: () => database,
        getSettings: async () => settings,
        now: () => time,
        logger: null
    });
    return {
        audit,
        database,
        advance(ms) { time += ms; },
        set(value) { time = value; }
    };
}

function testDescribeClient() {
    assert.equal(authAudit.describeClient(IPHONE_UA), 'Safari 26 · iOS 26');
    assert.equal(
        authAudit.describeClient('Mozilla/5.0 (iPad; CPU OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0.0.0 Mobile/15E148 Safari/604.1'),
        'Chrome 141 · iPadOS 18'
    );
    assert.equal(
        authAudit.describeClient('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0'),
        'Edge 141 · Windows'
    );
    assert.equal(
        authAudit.describeClient('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:144.0) Gecko/20100101 Firefox/144.0'),
        'Firefox 144 · macOS'
    );
    assert.equal(authAudit.describeClient('curl/8.9.1'), 'curl 8');
    assert.equal(authAudit.describeClient(''), null);
}

function testNormalizeIp() {
    assert.equal(authAudit.normalizeIp('::ffff:192.168.2.10'), '192.168.2.10');
    assert.equal(authAudit.normalizeIp('2001:db8::1'), '2001:db8::1');
    assert.equal(authAudit.normalizeIp(''), null);
    assert.equal(authAudit.normalizeIp(undefined), null);
}

function testRetentionSettings() {
    assert.deepEqual(authAudit.normalizeRetentionSettings({}), {
        authLogRetentionDays: 90, authLogMaxEntries: 50000
    });
    assert.deepEqual(authAudit.normalizeRetentionSettings({ authLogRetentionDays: 0, authLogMaxEntries: 5 }), {
        authLogRetentionDays: 1, authLogMaxEntries: 1000
    });
    assert.deepEqual(authAudit.normalizeRetentionSettings({ authLogRetentionDays: '9999', authLogMaxEntries: 1e9 }), {
        authLogRetentionDays: 3650, authLogMaxEntries: 1000000
    });
    assert.equal(authAudit.normalizeRetentionSettings({ authLogRetentionDays: 'abc' }).authLogRetentionDays, 90);
}

function testRecordValidationAndSanitizing() {
    const { audit, database } = createMemoryAudit();

    assert.equal(audit.record({ event: 'hacked', outcome: 'success' }), false);
    assert.equal(audit.record({ event: 'sign_in', outcome: 'maybe' }), false);
    assert.equal(audit.record({ event: 'sign_in', outcome: 'failure', method: 'magic' }), false);
    assert.equal(audit.record({ event: 'sign_in', outcome: 'failure', reason: 'free text' }), false);

    assert.equal(audit.record({
        event: 'sign_in',
        outcome: 'failure',
        method: 'password',
        reason: 'unknown_account',
        username: '  evil‮<script>alert(1)</script>\n\tname  ',
        password: 'must-not-be-stored',
        credential: '123456',
        context: {
            ip: '::ffff:203.0.113.5',
            peerIp: '::ffff:127.0.0.1',
            forwardedFor: ['203.0.113.5', '127.0.0.1'],
            host: 'tv.example.test',
            userAgent: IPHONE_UA,
            cookie: 'session=secret'
        }
    }), true);

    const columns = database.prepare('PRAGMA table_info(auth_events)').all().map(column => column.name);
    for (const forbidden of ['password', 'credential', 'cookie', 'token', 'code']) {
        assert.equal(columns.includes(forbidden), false, `The audit table must not have a ${forbidden} column.`);
    }
    const raw = JSON.stringify(database.prepare('SELECT * FROM auth_events').all());
    assert.equal(raw.includes('must-not-be-stored'), false);
    assert.equal(raw.includes('123456'), false);
    assert.equal(raw.includes('session=secret'), false);

    const [entry] = audit.query().entries;
    assert.equal(entry.username, 'evil <script>alert(1)</script> name', 'Control and bidi characters are removed.');
    assert.equal(entry.ip, '203.0.113.5');
    assert.equal(entry.peerIp, '127.0.0.1');
    assert.deepEqual(entry.forwardedFor, ['203.0.113.5', '127.0.0.1']);
    assert.equal(entry.host, 'tv.example.test');
    assert.equal(entry.client, 'Safari 26 · iOS 26');
    assert.equal(entry.reasonText, authAudit.REASONS.unknown_account);
    assert.equal(entry.at, '2026-11-01T12:00:00.000Z');

    // Long values are bounded.
    audit.record({ event: 'sign_in', outcome: 'failure', username: 'x'.repeat(1000), context: { userAgent: 'y'.repeat(5000) } });
    const long = audit.query({ pageSize: 1 }).entries[0];
    assert.equal(long.username.length, 128);
    assert.equal(long.userAgent.length, 512);

    // A storage failure never throws into the authentication path.
    const broken = authAudit.createAuthAudit({ getDb: () => { throw new Error('disk full'); }, logger: null });
    assert.equal(broken.record({ event: 'sign_in', outcome: 'success' }), false);
}

function testQueryFilters() {
    const { audit, advance } = createMemoryAudit();
    const add = (entry, context = {}) => {
        audit.record({ event: 'sign_in', method: 'password', ...entry, context });
        advance(60 * 1000);
    };
    add({ outcome: 'failure', reason: 'invalid_password', user: { id: 1, username: 'admin' } }, { ip: '192.168.2.10' });
    add({ outcome: 'success', user: { id: 1, username: 'admin' } }, { ip: '192.168.2.10' });
    add({ outcome: 'failure', reason: 'unknown_account', username: 'root' }, { ip: '203.0.113.9' });
    add({ outcome: 'failure', reason: 'unknown_account', username: '50%_off' }, { ip: '198.51.100.4' });
    add({ outcome: 'mfa_required', user: { id: 2, username: 'Steven' } }, { ip: '192.168.1.81' });
    audit.record({ event: 'sign_out', outcome: 'success', user: { id: 2, username: 'Steven' } });

    assert.equal(audit.query().total, 6);
    assert.equal(audit.query().entries[0].event, 'sign_out', 'Newest entries come first.');
    assert.equal(audit.query({ outcome: 'failure' }).total, 3);
    assert.equal(audit.query({ event: 'sign_out' }).total, 1);
    assert.equal(audit.query({ account: 'ADM' }).total, 2, 'Account filter is a case-insensitive substring.');
    assert.equal(audit.query({ account: 'steven' }).total, 2);
    assert.equal(audit.query({ account: '%' }).total, 1, 'LIKE wildcards in the filter are literal.');
    assert.equal(audit.query({ account: '_' }).total, 1);
    assert.equal(audit.query({ ip: '192.168.2.' }).total, 2, 'IP filter matches a prefix.');
    assert.equal(audit.query({ ip: '192.168.' }).total, 3);
    assert.equal(audit.query({ outcome: 'bogus' }).total, 6, 'Unknown filter values are ignored.');
    assert.equal(audit.query({ from: '2026-11-01T12:02:00Z' }).total, 4);
    assert.equal(audit.query({ to: '2026-11-01T12:01:00Z' }).total, 2);
    assert.equal(audit.query({ method: 'password', outcome: 'failure', ip: '203.' }).total, 1);

    const page = audit.query({ pageSize: 4, page: 2 });
    assert.equal(page.entries.length, 2);
    assert.equal(page.pages, 2);
    assert.equal(audit.query({ pageSize: 5000 }).pageSize, authAudit.MAX_PAGE_SIZE);
    assert.equal(audit.query({ page: -3 }).page, 1);
    // A page beyond the end (for example after pruning) returns the last page.
    const beyond = audit.query({ pageSize: 4, page: 9 });
    assert.equal(beyond.page, 2);
    assert.equal(beyond.entries.length, 2);
    assert.equal(audit.query({ account: 'nobody', page: 3 }).page, 1);

    // Sign-in folds non-ASCII letters too, so "Jörg" and "JÖRG" are one account.
    add({ outcome: 'success', user: { id: 3, username: 'Jörg' } }, { ip: '192.0.2.7' });
    add({ outcome: 'failure', reason: 'rate_limited', username: 'JÖRG' }, { ip: '192.0.2.7' });
    assert.equal(audit.query({ account: 'JÖRG' }).total, 2, 'Account filter folds non-ASCII case like sign-in does.');
    assert.equal(audit.query({ account: 'jörg' }).total, 2);
    assert.equal(audit.query({ account: 'Ö' }).total, 2);
    assert.equal(audit.query({ account: 'ADM' }).total, 2, 'ASCII matching is unchanged.');
}

async function testRetention() {
    const settings = { authLogRetentionDays: 7, authLogMaxEntries: 1000 };
    const { audit, advance } = createMemoryAudit({ settings });
    const day = 24 * 60 * 60 * 1000;
    audit.record({ event: 'sign_in', outcome: 'success', user: { id: 1, username: 'old' } });
    advance(8 * day);
    audit.record({ event: 'sign_in', outcome: 'success', user: { id: 1, username: 'recent' } });
    const result = await audit.prune();
    assert.equal(result.expired, 1);
    assert.deepEqual(audit.query().entries.map(entry => entry.username), ['recent']);

    // Beyond the maximum, the oldest entries are removed.
    for (let index = 0; index < 1005; index += 1) {
        audit.record({ event: 'sign_in', outcome: 'failure', username: `user${index}` });
        advance(authAudit.FAILURE_WINDOW_MS);
    }
    await audit.prune();
    const remaining = audit.query({ pageSize: 1 });
    assert.equal(remaining.total, 1 + authAudit.retentionAllowances(1000).ordinary);
    assert.equal(remaining.entries[0].username, 'user1004');

    // When the saved policy cannot be read, pruning is skipped rather than
    // falling back to the default retention.
    const database = new Database(':memory:');
    let time = Date.parse('2026-11-01T12:00:00Z');
    const unreadable = authAudit.createAuthAudit({
        getDb: () => database,
        getSettings: async () => { throw new Error('db.json is not valid JSON'); },
        now: () => time,
        logger: null
    });
    unreadable.record({ event: 'sign_in', outcome: 'success', username: 'kept' });
    time += 400 * day;
    assert.deepEqual(await unreadable.prune(), { expired: 0, overflow: 0 });
    assert.equal(unreadable.query().total, 1, 'Entries must survive when the policy cannot be read.');
}

/** settings.getStrict() rejects a damaged db.json instead of returning defaults. */
async function testStrictSettingsReader() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-strict-settings-'));
    const script = `
        const { settings } = require(${JSON.stringify(path.join(projectRoot, 'server', 'db'))});
        (async () => {
            const lenient = await settings.get();
            let strictError = null;
            try { await settings.getStrict(); } catch (error) { strictError = error.message; }
            console.log(JSON.stringify({ lenientDays: lenient.authLogRetentionDays, strictError }));
        })();
    `;
    const run = () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], {
            env: { ...process.env, NODECAST_DATA_DIR: directory },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.on('error', reject);
        child.on('close', () => {
            const line = output.trim().split('\n').pop();
            try { resolve(JSON.parse(line)); } catch { reject(new Error(`Unexpected output: ${output}`)); }
        });
    });
    try {
        await fs.writeFile(path.join(directory, 'db.json'), '{"settings": {"authLogRetentionDays": 365');
        const damaged = await run();
        assert.equal(damaged.lenientDays, 90, 'The lenient reader falls back to defaults.');
        assert.ok(damaged.strictError, 'The strict reader must reject a damaged db.json.');

        await fs.writeFile(path.join(directory, 'db.json'), JSON.stringify({ settings: { authLogRetentionDays: 365 } }));
        const valid = await run();
        assert.equal(valid.strictError, null);
        assert.equal(valid.lenientDays, 365);
    } finally {
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

function testContextFromRequest() {
    const context = authAudit.contextFromRequest({
        ip: '::ffff:203.0.113.1',
        ips: ['203.0.113.1'],
        socket: { remoteAddress: '::ffff:192.168.2.222' },
        get: name => ({ host: 'tv.example.test', 'user-agent': IPHONE_UA })[name]
    });
    assert.equal(context.ip, '::ffff:203.0.113.1');
    assert.equal(context.peerIp, '::ffff:192.168.2.222');
    assert.deepEqual(context.forwardedFor, ['203.0.113.1']);
    assert.equal(context.host, 'tv.example.test');
    assert.equal(context.userAgent, IPHONE_UA);

    // A trusted proxy's public host is kept even when the upstream Host
    // header starts with the same text.
    const proxied = authAudit.contextFromRequest({
        hostname: 'tv.example.test',
        get: name => ({ host: 'tv.example.test.internal:3000' })[name]
    });
    assert.equal(proxied.host, 'tv.example.test');
    const direct = authAudit.contextFromRequest({
        hostname: 'tv.example.test',
        get: name => ({ host: 'TV.example.test:3001' })[name]
    });
    assert.equal(direct.host, 'TV.example.test:3001', 'A direct request keeps the Host header and port.');
    // Express reports a bracketed IPv6 host name; a direct request keeps the
    // complete Host header, port included.
    const ipv6 = authAudit.contextFromRequest({
        hostname: '[2001:db8::1]',
        get: name => ({ host: '[2001:db8::1]:3000' })[name]
    });
    assert.equal(ipv6.host, '[2001:db8::1]:3000');
    assert.equal(authAudit.hostWithoutPort('[2001:db8::1]'), '2001:db8::1');
    assert.equal(authAudit.hostWithoutPort('[::1]:3000'), '::1');
    assert.equal(authAudit.hostWithoutPort('2001:db8::1'), '2001:db8::1');
    assert.equal(authAudit.hostWithoutPort('Example.test:443'), 'example.test');

    const throwing = authAudit.contextFromRequest({
        get ips() { throw new Error('boom'); },
        get() { throw new Error('boom'); }
    });
    assert.deepEqual(throwing.forwardedFor, []);
    assert.equal(throwing.host, null);
    assert.deepEqual(authAudit.contextFromRequest(null), {});
}

/**
 * An expired two-factor challenge is still attributed to its account and
 * sign-in flow. The real server cannot expire a five-minute challenge within
 * a test, so the route runs here with stubbed storage and audit modules.
 */
async function testExpiredChallengeAudit() {
    const express = require('express');
    const stubbed = [];
    const stub = (request, exports) => {
        const resolved = require.resolve(request);
        stubbed.push([resolved, require.cache[resolved]]);
        require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
    };
    const fresh = request => {
        const resolved = require.resolve(request);
        stubbed.push([resolved, require.cache[resolved]]);
        delete require.cache[resolved];
    };

    const recorded = [];
    const memory = createMemoryAudit();
    const flowId = '6f1c2c1e-6c1d-4c6e-9d6a-2b1f3c4d5e6f';
    stub('../server/db', {
        users: { getById: async id => (id === 7 ? { id: 7, username: 'steven' } : null) },
        userSecurity: {
            authEpoch: user => Number(user?.authEpoch) || 0,
            hasSecondFactor: () => true,
            hasTotpFactor: () => true,
            recoveryCodeHashes: () => [],
            userPasskeys: () => []
        }
    });
    stub('../server/auth', { requireAuth: (req, res, next) => next(), requireAdmin: (req, res, next) => next() });
    stub('../server/services/totpService', { isAvailable: () => true });
    stub('../server/services/authAudit', {
        contextFromRequest: () => ({ ip: '203.0.113.20' }),
        record: entry => { recorded.push(entry); return memory.audit.record(entry); }
    });
    fresh('../server/services/twoFactorAuth');
    fresh('../server/routes/securityChecks');
    fresh('../server/routes/totp');

    let server;
    try {
        const app = express();
        app.use(express.json());
        const session = {
            twoFactorChallenge: {
                challengeId: 'expired', userId: 7, expiresAt: Date.now() - 1000,
                firstFactor: 'sso', flowId
            },
            regenerate(callback) { callback(); },
            save(callback) { callback(); }
        };
        app.use((req, res, next) => {
            req.session = session;
            next();
        });
        app.use('/2fa', require('../server/routes/totp'));
        server = await new Promise(resolve => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        });
        const response = await fetch(`http://127.0.0.1:${server.address().port}/2fa/verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credentialType: 'totp', credential: '123456' })
        });
        assert.equal(response.status, 401);
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0].reason, 'mfa_challenge_expired');
        assert.equal(recorded[0].user.username, 'steven');
        assert.equal(recorded[0].flowId, flowId);
        assert.equal(recorded[0].method, 'sso+totp');
        assert.equal(recorded[0].verifiedChallenge, true);
        assert.equal(memory.audit.query().entries[0].retentionGroup, 'mfa');
        const repeated = await fetch(`http://127.0.0.1:${server.address().port}/2fa/verify`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        });
        assert.equal(repeated.status, 401);
        assert.equal(recorded.length, 2);
        assert.equal(recorded[1].verifiedChallenge, false);
        assert.equal(memory.audit.query().entries[0].retentionGroup, 'ordinary');
        assert.equal(JSON.stringify(recorded).includes('123456'), false);
    } finally {
        await new Promise(resolve => (server ? server.close(resolve) : resolve()));
        for (const [resolved, original] of stubbed.reverse()) {
            if (original) require.cache[resolved] = original;
            else delete require.cache[resolved];
        }
    }
}

// ---------------------------------------------------------------------------
// Integration test: real server, real routes
// ---------------------------------------------------------------------------

class CookieJar {
    constructor() { this.cookies = new Map(); }
    absorb(response) {
        for (const header of response.headers.getSetCookie()) {
            const pair = header.split(';', 1)[0];
            const separator = pair.indexOf('=');
            const name = pair.slice(0, separator);
            const value = pair.slice(separator + 1);
            if (value) this.cookies.set(name, value);
            else this.cookies.delete(name);
        }
    }
    header() { return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '); }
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

async function waitForServer(baseUrl, child, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`Server exited with code ${child.exitCode}.`);
        try {
            if (await require('./helpers/applicationReadiness').isApplicationReady(baseUrl)) return;
        } catch {
            // The server may still be starting.
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('Server did not become ready.');
}

async function startServer(dataDirectory, secrets, extraEnv = {}) {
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
            PORT: String(port),
            JWT_SECRET: secrets.jwt,
            SESSION_SECRET: secrets.session,
            TOTP_ENCRYPTION_KEY: secrets.totp,
            OIDC_ISSUER_URL: '',
            OIDC_CLIENT_ID: '',
            OIDC_CLIENT_SECRET: '',
            DISABLE_LOCAL_AUTH: '',
            TRUST_PROXY: '',
            ...extraEnv
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    try {
        await waitForServer(baseUrl, child);
    } catch (error) {
        console.error(output);
        throw error;
    }
    return { baseUrl, child };
}

async function stopServer(child) {
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
        new Promise(resolve => child.once('exit', resolve)),
        new Promise(resolve => setTimeout(resolve, 5000))
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
}

async function request(baseUrl, route, { method = 'GET', body, jar = new CookieJar(), headers = {} } = {}) {
    const allHeaders = { ...headers };
    if (body !== undefined) allHeaders['Content-Type'] = 'application/json';
    if (jar.header()) allHeaders.Cookie = jar.header();
    const response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: allHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    jar.absorb(response);
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
    return { response, payload, jar };
}

function totp(secret) {
    return new OTPAuth.TOTP({
        algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret)
    }).generate();
}

async function readLog(baseUrl, jar, query = '') {
    const result = await request(baseUrl, `/api/auth-log${query}`, { jar });
    assert.equal(result.response.status, 200, JSON.stringify(result.payload));
    assert.equal(result.response.headers.get('cache-control'), 'no-store');
    return result.payload;
}

async function testServerFlow() {
    const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-auth-audit-'));
    const secrets = {
        jwt: crypto.randomBytes(48).toString('hex'),
        session: crypto.randomBytes(48).toString('hex'),
        totp: crypto.randomBytes(48).toString('hex')
    };
    const adminPassword = `Admin-${crypto.randomBytes(8).toString('hex')}`;
    const wrongPassword = `Wrong-${crypto.randomBytes(8).toString('hex')}`;
    const viewerPassword = `Viewer-${crypto.randomBytes(8).toString('hex')}`;
    let server;

    try {
        server = await startServer(dataDirectory, secrets);
        const { baseUrl } = server;

        // Initial setup.
        const admin = new CookieJar();
        const setup = await request(baseUrl, '/api/auth/setup', {
            method: 'POST', jar: admin,
            body: { username: 'admin', password: adminPassword, passwordConfirmation: adminPassword }
        });
        assert.equal(setup.response.status, 201);

        // Unknown account through a trusted (loopback) proxy with a forwarded client.
        const unknown = await request(baseUrl, '/api/auth/login', {
            method: 'POST',
            body: { username: 'ghost', password: wrongPassword },
            headers: { 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Host': 'tv.example.test', 'User-Agent': IPHONE_UA }
        });
        assert.equal(unknown.response.status, 401);
        assert.equal(unknown.payload.error, 'Invalid credentials', 'Clients cannot tell unknown accounts apart.');

        // Wrong password for an existing account.
        const wrong = await request(baseUrl, '/api/auth/login', {
            method: 'POST', body: { username: 'admin', password: wrongPassword }
        });
        assert.equal(wrong.response.status, 401);
        assert.equal(wrong.payload.error, 'Invalid credentials');

        // Missing credentials.
        await request(baseUrl, '/api/auth/login', { method: 'POST', body: { username: 'admin' } });

        // A successful password sign-in.
        const login = await request(baseUrl, '/api/auth/login', {
            method: 'POST', jar: admin, body: { username: 'admin', password: adminPassword }
        });
        assert.equal(login.response.status, 200);

        // Rate limiting is unchanged and its rejections are recorded.
        for (let attempt = 0; attempt < 5; attempt += 1) {
            await request(baseUrl, '/api/auth/login', {
                method: 'POST', body: { username: 'target', password: wrongPassword },
                headers: { 'X-Forwarded-For': '203.0.113.21' }
            });
        }
        const limited = await request(baseUrl, '/api/auth/login', {
            method: 'POST', body: { username: 'target', password: wrongPassword },
            headers: { 'X-Forwarded-For': '203.0.113.22' }
        });
        assert.equal(limited.response.status, 429);

        let log = await readLog(baseUrl, admin, '?pageSize=100');
        const find = predicate => log.entries.find(predicate);

        const setupEntry = find(entry => entry.event === 'setup');
        assert.equal(setupEntry.outcome, 'success');
        assert.equal(setupEntry.username, 'admin');

        const unknownEntry = find(entry => entry.reason === 'unknown_account' && entry.username === 'ghost');
        assert.equal(unknownEntry.username, 'ghost');
        assert.equal(unknownEntry.userId, null);
        assert.equal(unknownEntry.ip, '203.0.113.7', 'A trusted proxy supplies the client IP.');
        assert.equal(unknownEntry.peerIp, '127.0.0.1');
        assert.ok(unknownEntry.forwardedFor.includes('203.0.113.7'));
        assert.equal(unknownEntry.host, 'tv.example.test');
        assert.equal(unknownEntry.client, 'Safari 26 · iOS 26');
        assert.equal(unknownEntry.method, 'password');

        const wrongEntry = find(entry => entry.reason === 'invalid_password');
        assert.equal(wrongEntry.username, 'admin');
        assert.ok(Number.isInteger(wrongEntry.userId));
        assert.equal(wrongEntry.ip, '127.0.0.1');
        assert.match(wrongEntry.host, /^127\.0\.0\.1:\d+$/, 'A direct request keeps the Host header with its port.');

        assert.ok(find(entry => entry.reason === 'missing_credentials'));
        assert.ok(find(entry => entry.outcome === 'success' && entry.event === 'sign_in' && entry.method === 'password'));
        assert.equal(log.entries.filter(entry => entry.username === 'target' && entry.reason === 'invalid_password').length, 0,
            'An unknown account is never reported as a wrong password.');
        assert.equal(log.entries.filter(entry => entry.username === 'target' && entry.reason === 'unknown_account').length, 5);
        assert.ok(find(entry => entry.username === 'target' && entry.reason === 'rate_limited'));

        // Two-factor sign-in links both steps with one flow ID.
        const enroll = await request(baseUrl, '/api/auth/2fa/enroll', {
            method: 'POST', jar: admin, body: { password: adminPassword }
        });
        assert.equal(enroll.response.status, 200);
        const secret = enroll.payload.manualSecret;
        const confirmed = await request(baseUrl, '/api/auth/2fa/confirm', {
            method: 'POST', jar: admin, body: { code: totp(secret) }
        });
        assert.equal(confirmed.response.status, 200);
        const recoveryCode = confirmed.payload.recoveryCodes[0];

        // Wait for the next TOTP step so the code is not a replay of the enrollment code.
        await new Promise(resolve => setTimeout(resolve, 30500 - (Date.now() % 30000)));

        const mfa = new CookieJar();
        const first = await request(baseUrl, '/api/auth/login', {
            method: 'POST', jar: mfa, body: { username: 'admin', password: adminPassword }
        });
        assert.equal(first.payload.requiresTwoFactor, true);
        const badCode = await request(baseUrl, '/api/auth/2fa/verify', {
            method: 'POST', jar: mfa, body: { credentialType: 'totp', credential: '000000' }
        });
        assert.equal(badCode.response.status, 401);
        const goodCode = totp(secret);
        const verified = await request(baseUrl, '/api/auth/2fa/verify', {
            method: 'POST', jar: mfa, body: { credentialType: 'totp', credential: goodCode }
        });
        assert.equal(verified.response.status, 200);

        // Recovery code sign-in.
        const recovery = new CookieJar();
        await request(baseUrl, '/api/auth/login', {
            method: 'POST', jar: recovery, body: { username: 'admin', password: adminPassword }
        });
        const recovered = await request(baseUrl, '/api/auth/2fa/verify', {
            method: 'POST', jar: recovery, body: { credentialType: 'recovery', credential: recoveryCode }
        });
        assert.equal(recovered.response.status, 200);

        // Verify without a challenge.
        await request(baseUrl, '/api/auth/2fa/verify', {
            method: 'POST', body: { credentialType: 'totp', credential: '123456' }
        });

        // Sign-out without a session, or with a forged token, records nothing.
        await request(baseUrl, '/api/auth/logout', { method: 'POST' });
        await request(baseUrl, '/api/auth/logout', {
            method: 'POST', headers: { Authorization: 'Bearer forged.token.value' }
        });

        // Sign-out of the recovery session.
        const logout = await request(baseUrl, '/api/auth/logout', { method: 'POST', jar: recovery });
        assert.equal(logout.response.status, 200);

        log = await readLog(baseUrl, mfa, '?pageSize=100');
        const required = log.entries.filter(entry => entry.outcome === 'mfa_required');
        assert.equal(required.length, 2);
        const firstFlow = required.at(-1).flowId;
        assert.match(firstFlow, /^[0-9a-f-]{36}$/);
        const flowEntries = log.entries.filter(entry => entry.flowId === firstFlow);
        assert.deepEqual(flowEntries.map(entry => [entry.outcome, entry.method, entry.reason]).reverse(), [
            ['mfa_required', 'password', null],
            ['failure', 'password+totp', 'invalid_mfa_code'],
            ['success', 'password+totp', null]
        ]);
        assert.ok(log.entries.find(entry => entry.method === 'password+recovery_code' && entry.outcome === 'success'));
        assert.ok(log.entries.find(entry => entry.reason === 'mfa_challenge_expired'));
        const signOuts = log.entries.filter(entry => entry.event === 'sign_out');
        assert.equal(signOuts.length, 1, 'Only the authenticated sign-out is recorded.');
        assert.equal(signOuts[0].username, 'admin');

        // Audit history contains personal data and is not part of redacted
        // Diagnostics summaries or downloadable support snapshots.
        for (const route of ['/api/diagnostics/summary', '/api/diagnostics/support-preview']) {
            const diagnostic = await request(baseUrl, route, { jar: mfa });
            assert.equal(diagnostic.response.status, 200);
            const serialized = JSON.stringify(diagnostic.payload);
            for (const value of [unknownEntry.username, unknownEntry.ip, unknownEntry.host, unknownEntry.userAgent]) {
                assert.ok(value, 'The audit record must contain the personal-data test marker.');
                assert.equal(serialized.includes(value), false, 'Audit details must remain outside Diagnostics.');
            }
        }

        // API filters and pagination.
        const failures = await readLog(baseUrl, mfa, '?outcome=failure&account=ghost');
        assert.equal(failures.total, 1);
        assert.equal((await readLog(baseUrl, mfa, '?ip=203.0.113.7')).total, 1);
        const paged = await readLog(baseUrl, mfa, '?pageSize=2&page=2');
        assert.equal(paged.entries.length, 2);
        assert.equal(paged.page, 2);

        // Secrets never appear in the API or in the database file.
        const everything = JSON.stringify(await readLog(baseUrl, mfa, '?pageSize=100'));
        for (const secretValue of [adminPassword, wrongPassword, goodCode, recoveryCode, secret]) {
            assert.equal(everything.includes(secretValue), false, 'The log API must not expose secrets.');
        }
        // Checkpoint the WAL so every recorded row is in the main file.
        const contentDb = new Database(path.join(dataDirectory, 'content.db'));
        contentDb.pragma('wal_checkpoint(FULL)');
        contentDb.close();
        const files = await fs.readdir(dataDirectory);
        for (const file of files.filter(name => name.startsWith('content.db'))) {
            const bytes = await fs.readFile(path.join(dataDirectory, file));
            for (const secretValue of [adminPassword, wrongPassword, recoveryCode]) {
                assert.equal(bytes.includes(Buffer.from(secretValue)), false, `${file} must not contain secrets.`);
            }
        }

        // Reject unsupported retention changes without adjusting the policy.
        const before = await request(baseUrl, '/api/settings', { jar: mfa });
        const rejected = await request(baseUrl, '/api/settings', {
            method: 'PUT', jar: mfa, body: { authLogRetentionDays: 0, authLogMaxEntries: 5 }
        });
        assert.equal(rejected.response.status, 400);
        assert.equal(rejected.payload.setting, 'authLogRetentionDays');
        const after = await request(baseUrl, '/api/settings', { jar: mfa });
        assert.equal(after.payload.authLogRetentionDays, before.payload.authLogRetentionDays);
        assert.equal(after.payload.authLogMaxEntries, before.payload.authLogMaxEntries);

        // Only administrators can read the log.
        const created = await request(baseUrl, '/api/auth/users', {
            method: 'POST', jar: mfa,
            body: { username: 'viewer', password: viewerPassword, passwordConfirmation: viewerPassword, role: 'viewer' }
        });
        assert.equal(created.response.status, 201);
        const viewer = new CookieJar();
        await request(baseUrl, '/api/auth/login', {
            method: 'POST', jar: viewer, body: { username: 'viewer', password: viewerPassword }
        });
        assert.equal((await request(baseUrl, '/api/auth-log', { jar: viewer })).response.status, 403);
        assert.equal((await request(baseUrl, '/api/auth-log')).response.status, 401);

        // Entries survive a restart.
        await stopServer(server.child);
        server = await startServer(dataDirectory, secrets);
        const afterRestart = new CookieJar();
        await request(server.baseUrl, '/api/auth/login', {
            method: 'POST', jar: afterRestart, body: { username: 'viewer', password: viewerPassword }
        });
        const adminAgain = new CookieJar();
        await request(server.baseUrl, '/api/auth/login', {
            method: 'POST', jar: adminAgain, body: { username: 'admin', password: adminPassword }
        });
        await request(server.baseUrl, '/api/auth/2fa/verify', {
            method: 'POST', jar: adminAgain, body: { credentialType: 'recovery', credential: confirmed.payload.recoveryCodes[1] }
        });
        const persisted = await readLog(server.baseUrl, adminAgain, '?account=ghost');
        assert.equal(persisted.total, 1, 'Entries persist across restarts.');
        await stopServer(server.child);

        // With TRUST_PROXY=false, forwarded headers are ignored.
        server = await startServer(dataDirectory, secrets, { TRUST_PROXY: 'false' });
        await request(server.baseUrl, '/api/auth/login', {
            method: 'POST', body: { username: 'spoofed', password: wrongPassword },
            headers: { 'X-Forwarded-For': '198.51.100.99', 'X-Forwarded-Host': 'evil.example.test' }
        });
        const untrusted = new CookieJar();
        await request(server.baseUrl, '/api/auth/login', {
            method: 'POST', jar: untrusted, body: { username: 'admin', password: adminPassword }
        });
        await request(server.baseUrl, '/api/auth/2fa/verify', {
            method: 'POST', jar: untrusted, body: { credentialType: 'recovery', credential: confirmed.payload.recoveryCodes[2] }
        });
        const spoofed = (await readLog(server.baseUrl, untrusted, '?account=spoofed')).entries[0];
        assert.equal(spoofed.ip, '127.0.0.1', 'Untrusted forwarded headers must not set the client IP.');
        assert.match(spoofed.host, /^127\.0\.0\.1:\d+$/, 'Untrusted forwarded hosts are ignored.');
        assert.deepEqual(spoofed.forwardedFor, []);
    } finally {
        await stopServer(server?.child);
        await fs.rm(dataDirectory, { recursive: true, force: true }).catch(() => {});
    }
}

/**
 * Load the browser's VideoPlayer class in its own context, as one browser
 * would, with an API client bound to one signed-in session.
 */
async function loadBrowserPlayer(baseUrl, jar) {
    const vm = require('node:vm');
    const source = await fs.readFile(path.join(projectRoot, 'public/js/components/VideoPlayer.js'), 'utf8');
    const storage = new Map();
    const call = async (method, route, body) => {
        const result = await request(baseUrl, `/api${route}`, { method, body, jar });
        if (!result.response.ok) throw new Error(`${method} ${route} failed with ${result.response.status}`);
        return result.payload;
    };
    const context = {
        console: { log() {}, warn() {}, error() {} },
        navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        localStorage: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, String(value))
        },
        API: { settings: { get: () => call('GET', '/settings'), update: data => call('PUT', '/settings', data) } }
    };
    context.window = context;
    vm.runInNewContext(source, context, { filename: 'VideoPlayer.js' });
    // Only the settings methods are exercised; the constructor needs a page.
    const player = Object.create(context.VideoPlayer.prototype);
    player.app = { currentUser: { id: 'synthetic-admin', role: 'admin' } };
    await player.loadSettingsFromServer();
    return player;
}

/**
 * A player in another tab or browser keeps an older copy of the settings.
 * Saving a player setting there must not restore an older sign-in log
 * retention policy, or prune entries the newer policy keeps.
 */
async function testPlayerSaveKeepsRetention() {
    const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-auth-retention-'));
    const secrets = {
        jwt: crypto.randomBytes(48).toString('hex'),
        session: crypto.randomBytes(48).toString('hex'),
        totp: crypto.randomBytes(48).toString('hex')
    };
    const password = `Admin-${crypto.randomBytes(8).toString('hex')}`;
    let server;
    try {
        server = await startServer(dataDirectory, secrets);
        const { baseUrl } = server;
        const setup = await request(baseUrl, '/api/auth/setup', {
            method: 'POST', body: { username: 'admin', password, passwordConfirmation: password }
        });
        assert.equal(setup.response.status, 201);

        // Two independent clients, each with its own session and cache.
        const signIn = async () => {
            const jar = new CookieJar();
            const login = await request(baseUrl, '/api/auth/login', {
                method: 'POST', jar, body: { username: 'admin', password }
            });
            assert.equal(login.response.status, 200);
            return jar;
        };
        const browserA = await signIn();
        const browserB = await signIn();
        const playerA = await loadBrowserPlayer(baseUrl, browserA);
        const playerB = await loadBrowserPlayer(baseUrl, browserB);
        assert.equal(playerB.settings.authLogRetentionDays, 90, 'Browser B caches the default policy.');

        // Browser A raises the retention, as the Logs panel saves it.
        const raised = await request(baseUrl, '/api/settings', {
            method: 'PUT', jar: browserA, body: { authLogRetentionDays: 365, authLogMaxEntries: 50000 }
        });
        assert.equal(raised.payload.authLogRetentionDays, 365);
        await playerA.loadSettingsFromServer();
        assert.equal(playerA.settings.authLogRetentionDays, 365);

        // An entry that the 365-day policy keeps and a 90-day policy would remove.
        const contentDb = new Database(path.join(dataDirectory, 'content.db'));
        try {
            contentDb.prepare(`
                INSERT INTO auth_events (created_at, event, outcome, method, username)
                VALUES (?, 'sign_in', 'success', 'password', 'retained')
            `).run(Date.now() - 200 * 24 * 60 * 60 * 1000);
        } finally {
            contentDb.close();
        }

        // Browser B still has 90 days cached and saves a player setting.
        assert.equal(playerB.settings.authLogRetentionDays, 90);
        await playerB.saveSettings({ lastVolume: 35 });
        // Give any pruning triggered by this save time to finish.
        await new Promise(resolve => setTimeout(resolve, 500));

        const saved = await request(baseUrl, '/api/settings', { jar: browserA });
        assert.equal(saved.payload.authLogRetentionDays, 365, 'A stale player cache must not restore the retention policy.');
        assert.equal(saved.payload.authLogMaxEntries, 50000);
        assert.equal(saved.payload.lastVolume, 35, 'The player setting itself is saved.');
        const retained = await readLog(baseUrl, browserA, '?account=retained');
        assert.equal(retained.total, 1, 'Entries within the newer retention period are kept.');
    } finally {
        await stopServer(server?.child);
        await fs.rm(dataDirectory, { recursive: true, force: true }).catch(() => {});
    }
}

async function testSummaryShutdownAndRestart() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-audit-shutdown-'));
    const secrets = Object.fromEntries(['jwt', 'session', 'totp'].map(key => [key, crypto.randomBytes(48).toString('hex')]));
    const password = crypto.randomBytes(32).toString('base64url');
    let server;
    const readSummaryCount = () => {
        const database = new Database(path.join(directory, 'content.db'));
        try { return database.prepare("SELECT COALESCE(SUM(occurrences),0) total FROM auth_events WHERE event='failure_summary'").get().total; }
        finally { database.close(); }
    };
    const attempts = async count => {
        for (let i = 0; i < count; i++) {
            const result = await request(server.baseUrl, '/api/auth/login', {
                method: 'POST', body: { username: 'shutdown-unknown', password: 'synthetic-invalid-value' }
            });
            assert.equal(result.response.status, i < 5 ? 401 : 429);
        }
    };
    try {
        server = await startServer(directory, secrets, { TRUST_PROXY: 'false' });
        const jar = new CookieJar();
        const setup = await request(server.baseUrl, '/api/auth/setup', { method: 'POST', jar,
            body: { username: 'shutdown-admin', password, passwordConfirmation: password } });
        assert.equal(setup.response.status, 201);
        await attempts(20);
        assert.equal(readSummaryCount(), 0, 'Counts are pending before the first periodic flush.');
        const closingAt = Date.now();
        await stopServer(server.child);
        assert.equal(server.child.exitCode, 0, 'The normal application stop routine completed successfully.');
        assert.ok(Date.now() - closingAt < 8000, 'Summary flush completes within the normal container stop timeout.');
        assert.equal(readSummaryCount(), 15, 'SIGTERM flushes counts even without another request.');

        server = await startServer(directory, secrets, { TRUST_PROXY: 'false' });
        const persisted = await readLog(server.baseUrl, jar, '?event=failure_summary');
        assert.equal(persisted.entries[0].occurrences, 15, 'Saved summary counts survive restart.');
        await attempts(8);
        assert.equal(readSummaryCount(), 15);
        const exited = new Promise(resolve => server.child.once('exit', resolve));
        server.child.kill('SIGKILL');
        await exited;
        assert.equal(server.child.signalCode, 'SIGKILL');
        assert.equal(readSummaryCount(), 15, 'An abrupt stop loses only pending counts, not previously saved summaries.');
        server = await startServer(directory, secrets, { TRUST_PROXY: 'false' });
        assert.equal((await readLog(server.baseUrl, jar, '?event=failure_summary')).entries[0].occurrences, 15);
    } finally {
        await stopServer(server?.child);
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

async function testHttpFloodPreservesActivity() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-audit-burst-'));
    const secrets = Object.fromEntries(['jwt', 'session', 'totp'].map(key => [key, crypto.randomBytes(48).toString('hex')]));
    const password = crypto.randomBytes(32).toString('base64url');
    let server;
    try {
        server = await startServer(directory, secrets);
        const jar = new CookieJar();
        const setup = await request(server.baseUrl, '/api/auth/setup', { method: 'POST', jar,
            body: { username: 'burst-admin', password, passwordConfirmation: password } });
        assert.equal(setup.response.status, 201);
        assert.equal((await request(server.baseUrl, '/api/auth/login', { method: 'POST', jar,
            body: { username: 'burst-admin', password } })).response.status, 200);
        assert.equal((await request(server.baseUrl, '/api/settings', { method: 'PUT', jar,
            body: { authLogMaxEntries: 1000 } })).response.status, 200);
        for (let i = 0; i < 1120; i++) {
            const attempt = await request(server.baseUrl, '/api/auth/login', { method: 'POST',
                body: { username: `changing-attempt-${i}`, password: 'synthetic-invalid-value' },
                headers: { 'X-Forwarded-For': `2001:db8::${i.toString(16)}` } });
            assert.equal(attempt.response.status, i < 25 ? 401 : 429);
        }
        for (let i = 0; i < 20; i++) {
            assert.equal((await request(server.baseUrl, '/api/auth/2fa/verify', { method: 'POST', body: {} })).response.status, 401);
        }
        assert.equal((await readLog(server.baseUrl, jar, '?outcome=success')).total, 2);
        const stoppedAt = Date.now();
        await stopServer(server.child);
        assert.equal(server.child.exitCode, 0);
        assert.ok(Date.now() - stoppedAt < 8000);
        const database = new Database(path.join(directory, 'content.db'));
        try {
            assert.equal(database.prepare("SELECT COUNT(*) n FROM auth_events WHERE category='activity'").get().n, 2);
            assert.equal(database.prepare("SELECT COUNT(*) n FROM auth_events WHERE category='ordinary'").get().n, authAudit.FAILURE_LIMITS.ordinary);
            assert.equal(database.prepare("SELECT COUNT(*) n FROM auth_events WHERE category='mfa'").get().n, 0,
                'Unchallenged requests do not receive protected 2FA treatment.');
            const summary = database.prepare("SELECT SUM(occurrences) n FROM auth_events WHERE category='ordinary_summary'").get();
            assert.equal(summary.n, 1140 - authAudit.FAILURE_LIMITS.ordinary);
        } finally { database.close(); }
    } finally {
        await stopServer(server?.child);
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

async function testForcedShutdownFinalFlush() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-audit-force-stop-'));
    const pluginFile = path.join(projectRoot, 'server', 'plugins', `audit-stop-test-${crypto.randomBytes(8).toString('hex')}.js`);
    const secrets = Object.fromEntries(['jwt', 'session', 'totp'].map(key => [key, crypto.randomBytes(48).toString('hex')]));
    const sockets = [];
    let server;
    try {
        await fs.mkdir(path.dirname(pluginFile), { recursive: true });
        await fs.writeFile(pluginFile, `module.exports = { init() {}, async shutdown() {
            console.log('Audit shutdown test delay');
            await new Promise(resolve => setTimeout(resolve, 3000));
        } };`);
        server = await startServer(directory, secrets, { TRUST_PROXY: 'false' });
        let delayedPluginObserved = false;
        server.child.stdout.on('data', bytes => {
            if (bytes.toString().includes('Audit shutdown test delay')) delayedPluginObserved = true;
        });
        // Sign-out is the audited route that stays reachable while the server
        // shuts down. Setup and the "sign out other devices" requests below fill
        // the per-account activity allowance, so the sign-out during shutdown
        // becomes a pending count. A sign-out ends the session, so it cannot be
        // repeated with the same cookie; signing out other devices keeps this
        // session and renews its cookie in the jar.
        const password = 'Force-stop-admin-9!';
        const jar = new CookieJar();
        assert.equal((await request(server.baseUrl, '/api/auth/setup', { method: 'POST', jar,
            body: { username: 'force-stop-admin', password, passwordConfirmation: password } })).response.status, 201);
        assert.ok(jar.header(), 'Setup signs the administrator in.');
        for (let i = 0; i < authAudit.ACTIVITY_ACCOUNT_LIMIT - 1; i++) {
            assert.equal((await request(server.baseUrl, '/api/auth/sessions/end-others', { method: 'POST', body: {},
                jar })).response.status, 200);
        }
        const cookie = jar.header();
        const port = new URL(server.baseUrl).port;
        const connect = () => new Promise((resolve, reject) => {
            const socket = net.connect({ host: '127.0.0.1', port }, () => resolve(socket));
            socket.on('error', reject);
            sockets.push(socket);
        });
        // One incomplete body keeps server.close() waiting. A second accepted
        // request finishes after the initial flush and creates a pending count.
        const hold = await connect();
        hold.write(`POST /api/auth/login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n{`);
        const completing = await connect();
        const body = '{}';
        completing.write(`POST /api/auth/logout HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body.slice(0, -1)}`);
        let responseText = '';
        completing.on('data', bytes => { responseText += bytes.toString(); });
        await new Promise(resolve => setTimeout(resolve, 150));
        const closing = new Promise(resolve => {
            const observe = bytes => {
                if (bytes.toString().includes('SIGTERM received, shutting down')) {
                    server.child.stdout.off('data', observe);
                    resolve();
                }
            };
            server.child.stdout.on('data', observe);
        });
        const exited = new Promise(resolve => server.child.once('exit', resolve));
        const started = Date.now();
        server.child.kill('SIGTERM');
        await Promise.race([closing, new Promise((_, reject) => setTimeout(() => reject(new Error('Shutdown did not begin')), 3000))]);
        completing.write(body.slice(-1));
        await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('Forced shutdown did not finish')), 12000))]);
        assert.equal(server.child.exitCode, 1, 'The held request exercises the internal forced-exit path.');
        assert.ok(delayedPluginObserved, 'The deadline includes plugin shutdown time.');
        assert.ok(Date.now() - started >= 7000);
        assert.ok(Date.now() - started < 10000, 'The final save runs before the usual Docker stop deadline.');
        assert.match(responseText, /^HTTP\/1\.1 200 /, 'Sign-out stays available during shutdown.');
        const database = new Database(path.join(directory, 'content.db'));
        try {
            assert.equal(database.prepare("SELECT SUM(occurrences) n FROM auth_events WHERE event='activity_summary'").get().n, 1,
                'The final forced-exit save preserves a count created after the initial shutdown flush.');
        } finally { database.close(); }
    } finally {
        for (const socket of sockets) socket.destroy();
        await stopServer(server?.child);
        await fs.rm(pluginFile, { force: true }).catch(() => {});
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

async function testViewerActivityRemainsBounded() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-audit-viewer-'));
    const secrets = Object.fromEntries(['jwt', 'session', 'totp'].map(key => [key, crypto.randomBytes(48).toString('hex')]));
    const adminPassword = crypto.randomBytes(32).toString('base64url');
    const viewerPassword = crypto.randomBytes(32).toString('base64url');
    let server;
    try {
        server = await startServer(directory, secrets, { TRUST_PROXY: 'false' });
        const admin = new CookieJar();
        const setup = await request(server.baseUrl, '/api/auth/setup', { method: 'POST', jar: admin,
            body: { username: 'quiet-admin', password: adminPassword, passwordConfirmation: adminPassword } });
        assert.equal(setup.response.status, 201);
        await request(server.baseUrl, '/api/settings', { method: 'PUT', jar: admin, body: { authLogMaxEntries: 1000 } });
        const created = await request(server.baseUrl, '/api/auth/users', { method: 'POST', jar: admin,
            body: { username: 'active-viewer', password: viewerPassword, passwordConfirmation: viewerPassword, role: 'viewer' } });
        assert.equal(created.response.status, 201);
        const viewer = new CookieJar();
        const login = await request(server.baseUrl, '/api/auth/login', { method: 'POST', jar: viewer,
            body: { username: 'active-viewer', password: viewerPassword } });
        assert.equal(login.payload.user.role, 'viewer');
        // A sign-out ends its session, so every sign-out below uses its own
        // session. The sessions are created the way the server creates them,
        // which avoids 810 real sign-ins and their rate limit.
        const signedIn = jwt.decode(decodeURIComponent([...viewer.cookies]
            .find(([name]) => name.startsWith('nodecast_auth_'))?.[1] || ''));
        assert.ok(signedIn?.sid, 'The sign-in returns a session.');
        for (let i = 0; i < 810; i++) {
            const session = jwt.sign({ id: signedIn.id, username: signedIn.username, role: signedIn.role,
                sid: crypto.randomBytes(18).toString('base64url'), authEpoch: signedIn.authEpoch },
            secrets.jwt, { expiresIn: '1h' });
            assert.equal((await request(server.baseUrl, '/api/auth/logout', { method: 'POST', body: {},
                headers: { Authorization: `Bearer ${session}` } })).response.status, 200);
        }
        for (let i = 0; i < 8; i++) {
            assert.equal((await request(server.baseUrl, '/api/auth/login', { method: 'POST',
                body: { username: 'active-viewer', password: viewerPassword } })).response.status, 200);
        }
        await stopServer(server.child);
        assert.equal(server.child.exitCode, 0);
        const database = new Database(path.join(directory, 'content.db'));
        try {
            assert.equal(database.prepare('SELECT COUNT(*) n FROM auth_events WHERE user_id=?').get(setup.payload.user.id).n, 1,
                'Repeated Viewer activity leaves the quiet administrator record intact.');
            const rows = database.prepare('SELECT event,summary_event,outcome,occurrences FROM auth_events WHERE user_id=?').all(login.payload.user.id);
            assert.equal(rows.reduce((sum, row) => sum + row.occurrences, 0), 819);
            assert.ok(rows.filter(row => row.event !== 'activity_summary').length <= 2 * authAudit.ACTIVITY_ACCOUNT_LIMIT);
            assert.equal(rows.filter(row => row.event === 'sign_out' || row.summary_event === 'sign_out')
                .reduce((sum, row) => sum + row.occurrences, 0), 810);
            assert.equal(rows.filter(row => row.event === 'sign_in' || row.summary_event === 'sign_in')
                .reduce((sum, row) => sum + row.occurrences, 0), 9);
            assert.ok(rows.filter(row => row.event === 'activity_summary').every(row => row.outcome === 'success'));
        } finally { database.close(); }
    } finally {
        await stopServer(server?.child);
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

async function run() {
    await testForcedShutdownFinalFlush();
    testDescribeClient();
    testNormalizeIp();
    testRetentionSettings();
    testRecordValidationAndSanitizing();
    testQueryFilters();
    await testRetention();
    await testStrictSettingsReader();
    testContextFromRequest();
    await testExpiredChallengeAudit();
    await testSummaryShutdownAndRestart();
    await testHttpFloodPreservesActivity();
    await testViewerActivityRemainsBounded();
    await testPlayerSaveKeepsRetention();
    await testServerFlow();
    console.log('Authentication audit log tests passed.');
}

run().catch(error => {
    console.error(error);
    process.exit(1);
});
