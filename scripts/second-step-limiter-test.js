const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { isApplicationReady } = require('./helpers/applicationReadiness');
const { AttemptLimiter, beginAttempts } = require('../server/services/authRateLimiter');

const root = path.resolve(__dirname, '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const CHALLENGE_LIMIT = 5;
const ACCOUNT_LIMIT = 10;
const PASSWORD_LIMIT = 5;
const LIMITED = 'Too many authentication attempts. Try again later.';
const INVALID_CODE = 'Invalid authentication code.';

// Attempts in progress count against the limit, and a group reservation is
// all-or-nothing.
function testAttemptReservations() {
    const limiter = new AttemptLimiter({ maxAttempts: 3, windowMs: 60000 });
    const now = 1000;
    for (let i = 0; i < 3; i++) assert.equal(limiter.begin('key', now).allowed, true, 'Reservations up to the limit are allowed');
    assert.equal(limiter.begin('key', now).allowed, false, 'Attempts still in progress count against the limit');
    limiter.finish('key', { failed: false }, now);
    assert.equal(limiter.begin('key', now).allowed, true, 'A settled successful attempt frees its reservation');
    for (let i = 0; i < 3; i++) limiter.finish('key', { failed: true }, now);
    assert.equal(limiter.check('key', now).allowed, false, 'Failures recorded on settlement block the key');

    const first = new AttemptLimiter({ maxAttempts: 2, windowMs: 60000 });
    const second = new AttemptLimiter({ maxAttempts: 1, windowMs: 60000 });
    const taken = beginAttempts([[first, 'a'], [second, 'b']], now);
    assert.equal(taken.allowed, true);
    const refused = beginAttempts([[first, 'a'], [second, 'b']], now);
    assert.equal(refused.allowed, false, 'A full limiter refuses the whole group');
    assert.equal(first.begin('a', now).allowed, true, 'A refused group releases the reservations it took');
    first.finish('a', { failed: false }, now);
    taken.finish({ failed: true });
    taken.finish({ failed: true });
    assert.equal(first.entries.get('a').failures.length, 1, 'A group settles only once');
}

function base32Decode(value) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const character of value.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(character).toString(2).padStart(5, '0');
    const bytes = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
    return Buffer.from(bytes);
}

function totpAt(secret, step) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
    const offset = hmac[hmac.length - 1] & 15;
    return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1e6).padStart(6, '0');
}

const currentStep = () => Math.floor(Date.now() / 30000);

// A six-digit code that matches no step the server could accept now.
function wrongCode(secret) {
    const accepted = new Set([-2, -1, 0, 1, 2].map(delta => totpAt(secret, currentStep() + delta)));
    let code;
    do { code = String(crypto.randomInt(1e6)).padStart(6, '0'); } while (accepted.has(code));
    return code;
}

async function freePort() {
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function startServer(directory) {
    await fs.mkdir(directory, { recursive: true });
    const port = await freePort();
    const server = { output: '', base: `http://127.0.0.1:${port}` };
    server.child = spawn(process.execPath, ['server/index.js'], {
        cwd: root,
        env: {
            ...process.env, NODE_ENV: 'test', PORT: String(port), TRUST_PROXY: '',
            NODECAST_DATA_DIR: path.join(directory, 'data'), NODECAST_CACHE_DIR: path.join(directory, 'cache'),
            NODECAST_DISABLE_BACKGROUND_JOBS: 'true',
            JWT_SECRET: crypto.randomBytes(48).toString('hex'),
            SESSION_SECRET: crypto.randomBytes(48).toString('hex'),
            TOTP_ENCRYPTION_KEY: crypto.randomBytes(48).toString('hex'),
            OIDC_ISSUER_URL: '', OIDC_CLIENT_ID: '', OIDC_CLIENT_SECRET: '',
            OIDC_AUTH_URL: '', OIDC_TOKEN_URL: '', OIDC_USERINFO_URL: '',
            DISABLE_LOCAL_AUTH: '', OIDC_AUTO_REDIRECT: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    server.child.stdout.on('data', chunk => { server.output += chunk; });
    server.child.stderr.on('data', chunk => { server.output += chunk; });
    for (let i = 0; i < 150; i++) {
        if (server.child.exitCode !== null) throw new Error(`Test server exited: ${server.output}`);
        try { if (await isApplicationReady(server.base)) return server; } catch {}
        await sleep(100);
    }
    server.child.kill('SIGKILL');
    throw new Error(`Second-step limiter test server did not start: ${server.output}`);
}

async function stopServer(server) {
    if (!server || server.child.exitCode !== null) return;
    server.child.kill('SIGTERM');
    for (let i = 0; i < 50 && server.child.exitCode === null; i++) await sleep(100);
    if (server.child.exitCode === null) server.child.kill('SIGKILL');
}

function client(base) {
    const cookies = new Map();
    return async function call(method, route, body, headers = {}) {
        const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
        const response = await fetch(`${base}${route}`, {
            method,
            headers: { 'Content-Type': 'application/json', Origin: base, ...(cookie ? { Cookie: cookie } : {}), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        for (const header of response.headers.getSetCookie()) {
            const pair = header.split(';', 1)[0];
            const separator = pair.indexOf('=');
            const value = pair.slice(separator + 1);
            if (value) cookies.set(pair.slice(0, separator), value);
            else cookies.delete(pair.slice(0, separator));
        }
        const text = await response.text();
        let data = null;
        try { data = JSON.parse(text); } catch {}
        return { status: response.status, data };
    };
}

async function createMfaAccount(server, admin, username) {
    const password = crypto.randomBytes(24).toString('base64url');
    const created = await admin('POST', '/api/auth/users', { username, role: 'viewer', password, passwordConfirmation: password });
    assert.equal(created.status, 201, `${username} is created`);
    const owner = client(server.base);
    assert.equal((await owner('POST', '/api/auth/login', { username, password })).status, 200);
    const enrollment = await owner('POST', '/api/auth/2fa/enroll', { password, credentialType: 'password' });
    assert.equal(enrollment.status, 200, `${username} starts enrollment`);
    const confirmed = await owner('POST', '/api/auth/2fa/confirm', { code: totpAt(enrollment.data.manualSecret, currentStep()) });
    assert.equal(confirmed.status, 200, `${username} confirms enrollment`);
    return { username, password, secret: enrollment.data.manualSecret, recoveryCodes: confirmed.data.recoveryCodes };
}

async function startSignIn(server, account) {
    const call = client(server.base);
    const result = await call('POST', '/api/auth/login', { username: account.username, password: account.password });
    assert.equal(result.status, 200, 'The password step succeeds');
    assert.equal(result.data.requiresTwoFactor, true, 'A second step is required');
    return call;
}

const verify = (call, type, credential, headers) =>
    call('POST', '/api/auth/2fa/verify', { credentialType: type, credential }, headers);

(async () => {
    testAttemptReservations();
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-second-step-limiter-'));
    let server;
    try {
        server = await startServer(path.join(temporary, 'default'));
        const admin = client(server.base);
        const adminPassword = crypto.randomBytes(24).toString('base64url');
        assert.equal((await admin('POST', '/api/auth/setup', {
            username: 'limit-admin', password: adminPassword, passwordConfirmation: adminPassword
        })).status, 201);

        // New password sign-ins must not renew the account's allowance for
        // wrong second-step codes, even from rotating forwarded addresses.
        const renewed = await createMfaAccount(server, admin, 'renewed-challenges');
        let checked = 0;
        for (let round = 0; round < 3; round++) {
            const call = await startSignIn(server, renewed);
            for (let i = 0; i < CHALLENGE_LIMIT; i++) {
                const result = await verify(call, 'totp', wrongCode(renewed.secret), { 'X-Forwarded-For': `198.51.100.${round * 10 + i + 1}` });
                if (result.status === 401 && result.data?.error === INVALID_CODE) checked++;
                else break;
            }
        }
        assert.equal(checked, ACCOUNT_LIMIT, 'Wrong codes across renewed sign-ins stop at the account limit');
        const blocked = await verify(await startSignIn(server, renewed), 'recovery', renewed.recoveryCodes[0]);
        assert.equal(blocked.status, 429, 'The account stays blocked for a new sign-in');
        assert.equal(blocked.data?.error, LIMITED);

        const other = await createMfaAccount(server, admin, 'unaffected-account');
        assert.equal((await verify(await startSignIn(server, other), 'recovery', other.recoveryCodes[0])).status, 200,
            'Another account keeps its own allowance');

        // Simultaneous wrong codes for one sign-in are verified one at a time.
        const burst = await createMfaAccount(server, admin, 'simultaneous-codes');
        const burstCall = await startSignIn(server, burst);
        const burstResults = await Promise.all(Array.from({ length: 20 }, () => verify(burstCall, 'totp', wrongCode(burst.secret))));
        const burstChecked = burstResults.filter(result => result.data?.error === INVALID_CODE).length;
        assert(burstChecked >= 1 && burstChecked <= CHALLENGE_LIMIT, `Simultaneous codes stay within the challenge limit (${burstChecked})`);
        assert(burstResults.some(result => result.status === 409), 'Overlapping verifications of one sign-in are refused');

        // Several open sign-ins cannot together exceed the account limit.
        const parallel = await createMfaAccount(server, admin, 'parallel-challenges');
        const calls = [];
        for (let i = 0; i < 3; i++) calls.push(await startSignIn(server, parallel));
        let parallelChecked = 0;
        for (let round = 0; round < 5; round++) {
            const results = await Promise.all(calls.map(call => verify(call, 'totp', wrongCode(parallel.secret))));
            parallelChecked += results.filter(result => result.data?.error === INVALID_CODE).length;
        }
        assert.equal(parallelChecked, ACCOUNT_LIMIT, 'Parallel sign-ins share one account limit');

        // Two different recovery codes for one sign-in: only one is spent.
        const recovery = await createMfaAccount(server, admin, 'recovery-race');
        const recoveryCall = await startSignIn(server, recovery);
        const pair = await Promise.all([0, 1].map(index => verify(recoveryCall, 'recovery', recovery.recoveryCodes[index])));
        assert.equal(pair.filter(result => result.status === 200).length, 1, 'One sign-in completes once');
        const unused = pair[0].status === 200 ? recovery.recoveryCodes[1] : recovery.recoveryCodes[0];
        const status = await recoveryCall('GET', '/api/auth/2fa/status');
        assert.equal(status.data.recoveryCodesRemaining, recovery.recoveryCodes.length - 1, 'Only one recovery code is spent');
        assert.equal((await verify(await startSignIn(server, recovery), 'recovery', unused)).status, 200,
            'The code that did not complete the sign-in remains usable');

        // Simultaneous wrong passwords stop at the account's password limit.
        const passwordTarget = await createMfaAccount(server, admin, 'password-burst');
        const guesser = client(server.base);
        const guesses = await Promise.all(Array.from({ length: 20 }, () =>
            guesser('POST', '/api/auth/login', { username: passwordTarget.username, password: crypto.randomBytes(12).toString('hex') })));
        assert(guesses.filter(result => result.status === 401).length <= PASSWORD_LIMIT, 'Simultaneous passwords stay within the limit');
        assert(guesses.some(result => result.status === 429), 'Surplus simultaneous passwords are refused');

        // A correct password that still needs a second step does not clear
        // earlier password failures.
        const partial = await createMfaAccount(server, admin, 'partial-sign-in');
        const caller = client(server.base);
        const wrong = () => caller('POST', '/api/auth/login', { username: partial.username, password: crypto.randomBytes(12).toString('hex') });
        for (let i = 0; i < PASSWORD_LIMIT - 1; i++) assert.equal((await wrong()).status, 401);
        assert.equal((await caller('POST', '/api/auth/login', { username: partial.username, password: partial.password })).data?.requiresTwoFactor, true);
        assert.equal((await wrong()).status, 401, 'The fifth failure is still checked');
        const afterPartial = await caller('POST', '/api/auth/login', { username: partial.username, password: partial.password });
        assert.equal(afterPartial.status, 429, 'The password step alone did not reset the earlier failures');

        // A completed two-step sign-in clears earlier password failures, as a
        // completed password-only sign-in does.
        const completed = await createMfaAccount(server, admin, 'completed-sign-in');
        const completer = client(server.base);
        const wrongCompleted = () => completer('POST', '/api/auth/login', { username: completed.username, password: crypto.randomBytes(12).toString('hex') });
        for (let i = 0; i < PASSWORD_LIMIT - 1; i++) assert.equal((await wrongCompleted()).status, 401);
        assert.equal((await completer('POST', '/api/auth/login', { username: completed.username, password: completed.password })).data?.requiresTwoFactor, true);
        assert.equal((await verify(completer, 'recovery', completed.recoveryCodes[0])).status, 200, 'The second step completes the sign-in');
        for (let i = 0; i < PASSWORD_LIMIT - 1; i++) {
            assert.equal((await wrongCompleted()).status, 401, 'Failures before the completed sign-in no longer count');
        }
        const afterCompleted = await completer('POST', '/api/auth/login', { username: completed.username, password: completed.password });
        assert.equal(afterCompleted.data?.requiresTwoFactor, true, 'The account is not held after a completed sign-in');

        console.log('Second-step and simultaneous sign-in attempt limits passed.');
    } finally {
        await stopServer(server);
        await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
