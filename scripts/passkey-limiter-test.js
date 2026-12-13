const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { SoftwareAuthenticator } = require('../tests/fixtures/software-authenticator');
const { isApplicationReady } = require('./helpers/applicationReadiness');

const root = path.resolve(__dirname, '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const LIMIT = 25;
const USERNAME = 'passkey-limiter-account';
const PASSKEYS = '/api/auth/passkeys';
let completed = false;

process.once('beforeExit', () => {
    if (!completed && !process.exitCode) {
        console.error('Passkey limiter test exited before completing all checks and cleanup.');
        process.exitCode = 1;
    }
});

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

async function freePort() {
    const listener = net.createServer();
    await new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', resolve);
    });
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    return port;
}

async function ipv6Available() {
    const listener = net.createServer();
    try {
        await new Promise((resolve, reject) => {
            listener.once('error', reject);
            listener.listen(0, '::1', resolve);
        });
        return true;
    } catch { return false; }
    finally { await new Promise(resolve => listener.close(() => resolve())); }
}

async function request(server, route, { body = {}, address, jar = new CookieJar(), base = server.base } = {}) {
    const headers = { 'Content-Type': 'application/json', Origin: server.origin };
    if (address) headers['X-Forwarded-For'] = address;
    if (jar.header()) headers.Cookie = jar.header();
    const response = await fetch(`${base}${route}`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
    });
    jar.absorb(response);
    const text = await response.text();
    return { response, body: text ? JSON.parse(text) : null, jar };
}

async function stopServer(server) {
    if (!server || serverStopped(server.child)) return;
    // Register before either signal: Windows can terminate the child immediately.
    const exited = new Promise(resolve => server.child.once('exit', resolve));
    server.child.kill('SIGTERM');
    for (let i = 0; i < 50 && !serverStopped(server.child); i++) await sleep(100);
    if (!serverStopped(server.child)) server.child.kill('SIGKILL');
    await exited;
}

function serverStopped(child) {
    return child.exitCode !== null || child.signalCode !== null;
}

async function startServer(directory, trustProxy) {
    const port = await freePort();
    const server = {
        base: `http://127.0.0.1:${port}`, base6: `http://[::1]:${port}`,
        origin: `http://localhost:${port}`, password: crypto.randomBytes(24).toString('base64url'), output: ''
    };
    server.child = spawn(process.execPath, ['server/index.js'], {
        cwd: root,
        env: {
            ...process.env, NODE_ENV: 'test', PORT: String(port), TRUST_PROXY: trustProxy,
            APP_ORIGIN: server.origin, TOTP_ENCRYPTION_KEY: '',
            NODECAST_DATA_DIR: path.join(directory, 'data'), NODECAST_CACHE_DIR: path.join(directory, 'cache'),
            NODECAST_DISABLE_BACKGROUND_JOBS: 'true',
            JWT_SECRET: crypto.randomBytes(48).toString('hex'), SESSION_SECRET: crypto.randomBytes(48).toString('hex'),
            OIDC_ISSUER_URL: '', OIDC_CLIENT_ID: '', OIDC_CLIENT_SECRET: '', OIDC_AUTH_URL: '',
            OIDC_TOKEN_URL: '', OIDC_USERINFO_URL: '', DISABLE_LOCAL_AUTH: '', OIDC_AUTO_REDIRECT: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    server.child.stdout.on('data', chunk => { server.output += chunk; });
    server.child.stderr.on('data', chunk => { server.output += chunk; });
    try {
        let ready = false;
        for (let i = 0; i < 150; i++) {
            if (serverStopped(server.child)) break;
            try { if (await isApplicationReady(server.base)) { ready = true; break; } } catch {}
            await sleep(100);
        }
        assert(ready, 'The isolated test server becomes ready');
        const setup = await request(server, '/api/auth/setup', {
            body: { username: USERNAME, password: server.password, passwordConfirmation: server.password }
        });
        assert.equal(setup.response.status, 201);
        const options = await request(server, `${PASSKEYS}/registration/options`, {
            jar: setup.jar, body: { password: server.password }
        });
        assert.equal(options.response.status, 200, 'Real registration options are issued');
        server.authenticator = new SoftwareAuthenticator({ rpId: 'localhost', origin: server.origin, synced: true });
        const registered = await request(server, `${PASSKEYS}/registration/verify`, {
            jar: setup.jar, body: { name: 'Test authenticator', response: server.authenticator.register(options.body.options) }
        });
        assert.equal(registered.response.status, 201, 'A real test passkey is enrolled');
        server.recoveryCodes = registered.body.recoveryCodes;
        return server;
    } catch (error) {
        await stopServer(server);
        throw error;
    }
}

function assertLimited(result, message, noStore = true) {
    assert.equal(result.response.status, 429, message);
    assert.deepEqual(result.body, { error: 'Too many authentication attempts. Try again later.' }, message);
    const retry = Number(result.response.headers.get('retry-after'));
    assert(retry > 0 && retry <= 900, `${message}: bounded Retry-After`);
    if (noStore) assert.equal(result.response.headers.get('cache-control'), 'no-store');
}

async function failedPasskey(server, address, base) {
    const options = await request(server, `${PASSKEYS}/login/options`, { address, base });
    assert.equal(options.response.status, 200, 'A server-issued sign-in challenge starts each counted failure');
    const result = await request(server, `${PASSKEYS}/login/verify`, {
        address, base, jar: options.jar, body: { response: {} }
    });
    assert.equal(result.response.status, 401);
    assert.deepEqual(result.body, { error: 'The passkey could not be verified.' });
}

async function successfulPasskey(server, address, base) {
    const options = await request(server, `${PASSKEYS}/login/options`, { address, base });
    assert.equal(options.response.status, 200, 'A client with available allowance can begin sign-in');
    const result = await request(server, `${PASSKEYS}/login/verify`, {
        address, base, jar: options.jar, body: { response: server.authenticator.assert(options.body.options) }
    });
    assert.equal(result.response.status, 200, 'The real passkey assertion completes sign-in');
    assert.equal(result.body.user.username, USERNAME);
}

async function exhaust(server, addressFor, count = LIMIT) {
    for (let i = 0; i < count; i++) await failedPasskey(server, addressFor(i));
}

async function passwordRequest(server, address, password, username = USERNAME) {
    return request(server, '/api/auth/login', { address, body: { username, password } });
}

(async () => {
    const ipv6 = await ipv6Available();
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-passkey-limiter-'));
    let server;
    try {
        for (const trust of ['loopback', '1']) {
            server = await startServer(path.join(temporary, `trusted-${trust}`), trust);
            // A missing challenge is not a failed assertion and does not consume the budget.
            const missing = await request(server, `${PASSKEYS}/login/verify`, { address: '198.51.100.10' });
            assert.equal(missing.response.status, 400);
            await exhaust(server, () => '198.51.100.10');
            assertLimited(await request(server, `${PASSKEYS}/login/options`, { address: '198.51.100.10' }),
                'The failing client cannot start another passkey ceremony');
            assertLimited(await request(server, `${PASSKEYS}/login/verify`, { address: '198.51.100.10' }),
                'The verify endpoint applies the same address limit');
            assertLimited(await request(server, `${PASSKEYS}/login/options`, { address: '::ffff:198.51.100.10' }),
                'Mapped IPv4 shares the failing IPv4 allowance');
            await successfulPasskey(server, '198.51.100.11');
            await successfulPasskey(server);
            assertLimited(await request(server, `${PASSKEYS}/login/options`, { address: '198.51.100.10' }),
                'Another client succeeding does not reset the failing client');
            await exhaust(server, i => `2001:db8:abcd:1200::${i + 1}`);
            assertLimited(await request(server, `${PASSKEYS}/login/options`, { address: '2001:db8:abcd:12ff::1' }),
                'IPv6 clients within a /56 share their allowance');
            await successfulPasskey(server, '2001:db8:abcd:1300::1');
            await stopServer(server);
        }

        for (const [name, trust] of [
            ['default', ''], ['default-list', 'loopback, linklocal, uniquelocal'], ['disabled', 'false'], ['zero', '0']
        ]) {
            server = await startServer(path.join(temporary, name), trust);
            await exhaust(server, i => i % 2 ? `198.51.100.${i + 1}` : `2001:db8:${i + 1}::1`);
            assertLimited(await request(server, `${PASSKEYS}/login/options`, { address: '203.0.113.50' }),
                'Forwarded-address changes do not split the connecting client allowance');
            assertLimited(await request(server, `${PASSKEYS}/login/verify`, { address: '2001:db8:ffff::1' }),
                'Verify cannot escape that allowance through another forwarded address');
            assertLimited(await request(server, `${PASSKEYS}/login/options`),
                'Omitting forwarded headers does not reset the allowance');
            if (ipv6) await successfulPasskey(server, undefined, server.base6);
            await stopServer(server);
        }

        server = await startServer(path.join(temporary, 'independent-counters'), 'loopback');
        const invalidPassword = crypto.randomBytes(24).toString('base64url');
        for (let i = 0; i < LIMIT; i++) {
            const failed = await passwordRequest(server, '203.0.113.10', invalidPassword, `unknown-${i}`);
            assert.equal(failed.response.status, 401);
        }
        assertLimited(await passwordRequest(server, '203.0.113.10', server.password), 'Password address allowance is full', false);
        await successfulPasskey(server, '203.0.113.10');
        assertLimited(await passwordRequest(server, '203.0.113.10', server.password),
            'Successful passkey sign-in does not clear the password allowance', false);

        await exhaust(server, () => '203.0.113.20', LIMIT - 1);
        const password = await passwordRequest(server, '203.0.113.20', server.password);
        assert.equal(password.response.status, 200);
        assert.equal(password.body.requiresTwoFactor, true);
        const completed = await request(server, '/api/auth/2fa/verify', {
            address: '203.0.113.20', jar: password.jar,
            body: { credentialType: 'recovery', credential: server.recoveryCodes[0] }
        });
        assert.equal(completed.response.status, 200, 'Password plus recovery code completes sign-in');
        await failedPasskey(server, '203.0.113.20');
        assertLimited(await request(server, `${PASSKEYS}/login/options`, { address: '203.0.113.20' }),
            'Successful password sign-in does not clear the passkey allowance');

        await exhaust(server, () => '203.0.113.30', LIMIT - 1);
        await successfulPasskey(server, '203.0.113.30');
        await exhaust(server, () => '203.0.113.30');
        assertLimited(await request(server, `${PASSKEYS}/login/options`, { address: '203.0.113.30' }),
            'Successful passkey sign-in resets its own allowance only');

    } finally {
        await stopServer(server);
        await fs.rm(temporary, { recursive: true, force: true });
    }
    completed = true;
    console.log(`Passkey limiter client isolation, defaults, proxy trust, endpoint boundaries and independent counters passed${ipv6 ? '' : ' (direct IPv6 unavailable; skipped)'}.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
