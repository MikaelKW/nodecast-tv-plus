'use strict';

// NodeCast TV 2.2.8 stores authenticator apps and recovery codes in its own
// format. Opening such a data directory must never let those accounts sign in
// with the password alone. Authenticator apps whose key is available are
// carried over and keep working; recovery codes keep working once each; an
// account that cannot be carried over requires a recovery code or an
// administrator reset.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const bcrypt = require('bcryptjs');
const OTPAuth = require('otpauth');

const projectRoot = path.join(__dirname, '..');
const PERIOD_MS = 30 * 1000;

class CookieJar {
    constructor() { this.cookies = new Map(); }
    absorb(response) {
        for (const header of response.headers.getSetCookie()) {
            const pair = header.split(';', 1)[0];
            const separator = pair.indexOf('=');
            const value = pair.slice(separator + 1);
            if (value) this.cookies.set(pair.slice(0, separator), value);
            else this.cookies.delete(pair.slice(0, separator));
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
            // Not listening yet.
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('Server did not become ready.');
}

async function startServer(dataDirectory, secrets, { totpKey } = {}) {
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
            APP_ORIGIN: `http://localhost:${port}`,
            JWT_SECRET: secrets.jwt,
            SESSION_SECRET: secrets.session,
            TOTP_ENCRYPTION_KEY: totpKey || '',
            OIDC_ISSUER_URL: '',
            OIDC_CLIENT_ID: '',
            OIDC_CLIENT_SECRET: '',
            OIDC_AUTH_URL: '',
            OIDC_TOKEN_URL: '',
            OIDC_USERINFO_URL: '',
            DISABLE_LOCAL_AUTH: '',
            OIDC_AUTO_REDIRECT: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    await waitForServer(baseUrl, child);
    return { baseUrl, child, exited, getOutput: () => output };
}

async function stopServer(server) {
    const child = server?.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const stopped = await Promise.race([
        server.exited.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 5000))
    ]);
    if (!stopped) {
        child.kill('SIGKILL');
        await server.exited;
    }
}

function client(baseUrl) {
    return async function request(route, { method = 'GET', body, jar = new CookieJar() } = {}) {
        const headers = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (jar.header()) headers.Cookie = jar.header();
        const response = await fetch(`${baseUrl}${route}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        });
        jar.absorb(response);
        const text = await response.text();
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
        return { status: response.status, payload };
    };
}

// The format NodeCast TV 2.2.8 writes: AES-256-GCM, hex "enc:iv:tag:ciphertext".
function upstreamEncrypt(secret, keyHex) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return `enc:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
}

function upstreamRecoveryCode() {
    const hex = crypto.randomBytes(5).toString('hex').toUpperCase();
    return `${hex.slice(0, 5)}-${hex.slice(5)}`;
}

function newSecret() {
    return new OTPAuth.Secret({ size: 20 }).base32;
}

function codeAt(secret, timestamp) {
    return new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) })
        .generate({ timestamp });
}

function currentStep() {
    return Math.floor(Date.now() / PERIOD_MS);
}

async function writeUpstreamData(directory, { keyFileHex, configuredKeyHex, lostKeyHex, passwords }) {
    const secrets = {
        keyFile: newSecret(),
        configured: newSecret(),
        plain: newSecret(),
        lost: newSecret(),
        noCodes: newSecret()
    };
    const codes = {
        keyFile: [upstreamRecoveryCode(), upstreamRecoveryCode()],
        lost: [upstreamRecoveryCode(), upstreamRecoveryCode()]
    };
    const lastStep = currentStep();
    const hash = value => bcrypt.hash(value, 10);
    const base = async (id, username, role = 'viewer') => ({
        id,
        username,
        passwordHash: await hash(passwords[username]),
        role,
        oidcId: null,
        email: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    });
    const users = [
        await base(1, 'owner', 'admin'),
        {
            ...await base(2, 'key-file', 'admin'),
            totpEnabled: true,
            totpSecret: upstreamEncrypt(secrets.keyFile, keyFileHex),
            totpLastStep: lastStep,
            totpPendingSecret: null,
            // A used code is replaced with null.
            recoveryCodes: [await hash(codes.keyFile[0]), null, await hash(codes.keyFile[1])]
        },
        {
            ...await base(3, 'configured-key'),
            totpEnabled: true,
            totpSecret: upstreamEncrypt(secrets.configured, configuredKeyHex),
            totpLastStep: null,
            recoveryCodes: []
        },
        {
            ...await base(4, 'plain-secret'),
            totpEnabled: true,
            totpSecret: secrets.plain,
            recoveryCodes: []
        },
        {
            ...await base(5, 'lost-key'),
            totpEnabled: true,
            totpSecret: upstreamEncrypt(secrets.lost, lostKeyHex),
            recoveryCodes: [await hash(codes.lost[0]), await hash(codes.lost[1])]
        },
        {
            ...await base(6, 'no-codes'),
            totpEnabled: true,
            totpSecret: upstreamEncrypt(secrets.noCodes, lostKeyHex),
            recoveryCodes: [null, null]
        },
        {
            ...await base(7, 'never-enabled'),
            totpEnabled: false,
            totpSecret: null,
            totpPendingSecret: null,
            totpLastStep: null,
            recoveryCodes: []
        }
    ];
    await fs.writeFile(path.join(directory, 'db.json'), JSON.stringify({
        sources: [], hiddenItems: [], favorites: [], users, nextId: 8
    }, null, 2));
    await fs.writeFile(path.join(directory, 'totp.key'), keyFileHex);
    return { secrets, codes, lastStep };
}

async function signIn(request, username, password) {
    const jar = new CookieJar();
    const response = await request('/api/auth/login', { method: 'POST', jar, body: { username, password } });
    return { jar, ...response };
}

async function secondStep(request, jar, credentialType, credential) {
    return request('/api/auth/2fa/verify', { method: 'POST', jar, body: { credentialType, credential } });
}

async function readDb(directory) {
    return JSON.parse(await fs.readFile(path.join(directory, 'db.json'), 'utf8'));
}

async function run() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-upstream-2fa-'));
    const secrets = { jwt: crypto.randomBytes(48).toString('hex'), session: crypto.randomBytes(48).toString('hex') };
    const keyFileHex = crypto.randomBytes(32).toString('hex');
    // A data volume reused with the same environment keeps a 64-character
    // TOTP_ENCRYPTION_KEY, which both releases read.
    const configuredKeyHex = crypto.randomBytes(32).toString('hex');
    const lostKeyHex = crypto.randomBytes(32).toString('hex');
    const usernames = ['owner', 'key-file', 'configured-key', 'plain-secret', 'lost-key', 'no-codes', 'never-enabled'];
    const passwords = Object.fromEntries(usernames.map(name => [name, `Pw-${crypto.randomBytes(9).toString('base64url')}`]));
    let server;

    try {
        const upstream = await writeUpstreamData(directory, { keyFileHex, configuredKeyHex, lostKeyHex, passwords });

        // Without TOTP_ENCRYPTION_KEY nothing can be carried over, and no
        // account from NodeCast TV signs in with its password alone.
        server = await startServer(directory, secrets);
        let request = client(server.baseUrl);
        for (const username of ['key-file', 'lost-key']) {
            const attempt = await signIn(request, username, passwords[username]);
            assert.equal(attempt.payload?.user, undefined, `${username} must not sign in with the password alone.`);
            assert.equal(attempt.status, 200, `${username}: ${JSON.stringify(attempt.payload)}`);
            assert.equal(attempt.payload.requiresTwoFactor, true);
            assert.deepEqual(attempt.payload.methods, ['recovery'], `${username} can only use a recovery code before carry-over.`);
        }
        // Without recovery codes there is no usable second step at all.
        for (const username of ['configured-key', 'plain-secret', 'no-codes']) {
            const attempt = await signIn(request, username, passwords[username]);
            assert.equal(attempt.payload?.user, undefined, `${username} must not sign in with the password alone.`);
            assert.equal(attempt.status, 503, `${username}: ${JSON.stringify(attempt.payload)}`);
            assert.match(attempt.payload.error, /could not be carried over/);
        }
        assert.match(server.getOutput(), /account "key-file" from NodeCast TV could not be carried over: TOTP_ENCRYPTION_KEY is not set/);
        assert.doesNotMatch(server.getOutput(), /Carried over the authenticator app/);
        let stored = await readDb(directory);
        assert.equal(stored.users.find(user => user.username === 'key-file').totpEnabled, true,
            'A record that was not carried over stays in place for the next start.');
        assert.deepEqual(stored.users.find(user => user.username === 'key-file').recoveryCodes.hashes.length, 2,
            'Recovery code lists move to the current format, without used codes.');
        await stopServer(server);

        // With TOTP_ENCRYPTION_KEY the next start carries over every record
        // whose key is available: the key file, the configured key and an
        // unencrypted secret.
        server = await startServer(directory, secrets, { totpKey: configuredKeyHex });
        request = client(server.baseUrl);
        assert.match(server.getOutput(), /Carried over the authenticator app of 3 accounts from NodeCast TV\./);
        assert.match(server.getOutput(), /account "lost-key" from NodeCast TV could not be carried over: the encryption key of NodeCast TV does not match/);
        assert.match(server.getOutput(), /account "no-codes" from NodeCast TV could not be carried over/);
        stored = await readDb(directory);
        const keyFileRecord = stored.users.find(user => user.username === 'key-file');
        assert.equal(keyFileRecord.totp.enabled, true);
        assert.equal(keyFileRecord.totp.lastUsedStep, upstream.lastStep, 'The last used code step is carried over.');
        for (const field of ['totpEnabled', 'totpSecret', 'totpLastStep', 'totpPendingSecret']) {
            assert.equal(Object.hasOwn(keyFileRecord, field), false, `${field} is removed after carry-over.`);
        }
        assert.doesNotMatch(JSON.stringify(stored), new RegExp(upstream.secrets.keyFile), 'No secret is stored in plain text.');
        assert.doesNotMatch(JSON.stringify(stored), new RegExp(upstream.secrets.plain), 'An unencrypted secret is encrypted after carry-over.');

        // The authenticator app keeps working, and a code used before the
        // update cannot be used again.
        let attempt = await signIn(request, 'key-file', passwords['key-file']);
        assert.deepEqual(attempt.payload.methods, ['totp', 'recovery']);
        assert.equal((await secondStep(request, attempt.jar, 'totp', codeAt(upstream.secrets.keyFile, upstream.lastStep * PERIOD_MS))).status, 401,
            'A code from a step used before the update is rejected.');
        attempt = await signIn(request, 'key-file', passwords['key-file']);
        const keyFileSignIn = await secondStep(request, attempt.jar, 'totp', codeAt(upstream.secrets.keyFile, (currentStep() + 1) * PERIOD_MS));
        assert.equal(keyFileSignIn.status, 200, JSON.stringify(keyFileSignIn.payload));
        assert.equal(keyFileSignIn.payload.user.username, 'key-file');
        assert.equal(keyFileSignIn.payload.user.totpEnabled, true);

        // Recovery codes from NodeCast TV work once each.
        attempt = await signIn(request, 'key-file', passwords['key-file']);
        assert.equal((await secondStep(request, attempt.jar, 'recovery', upstream.codes.keyFile[0].toLowerCase().replace('-', ''))).status, 200);
        attempt = await signIn(request, 'key-file', passwords['key-file']);
        assert.equal((await secondStep(request, attempt.jar, 'recovery', upstream.codes.keyFile[0])).status, 401,
            'A used recovery code cannot be used again.');

        for (const username of ['configured-key', 'plain-secret']) {
            attempt = await signIn(request, username, passwords[username]);
            assert.deepEqual(attempt.payload.methods, ['totp'], `${username}: ${JSON.stringify(attempt.payload)}`);
            const secret = username === 'configured-key' ? upstream.secrets.configured : upstream.secrets.plain;
            assert.equal((await secondStep(request, attempt.jar, 'totp', codeAt(secret, Date.now()))).status, 200, `${username} signs in with its app.`);
        }

        // An account whose key is lost signs in with a recovery code only.
        attempt = await signIn(request, 'lost-key', passwords['lost-key']);
        assert.deepEqual(attempt.payload.methods, ['recovery']);
        assert.equal((await secondStep(request, attempt.jar, 'totp', codeAt(upstream.secrets.lost, Date.now()))).status, 401);
        attempt = await signIn(request, 'lost-key', passwords['lost-key']);
        const lostKeySignIn = await secondStep(request, attempt.jar, 'recovery', upstream.codes.lost[1]);
        assert.equal(lostKeySignIn.status, 200, JSON.stringify(lostKeySignIn.payload));
        const status = await request('/api/auth/2fa/status', { jar: attempt.jar });
        assert.equal(status.payload.secondFactorEnabled, true);
        assert.equal(status.payload.enabled, false, 'The account can set up a new authenticator app.');
        assert.equal(status.payload.recoveryCodesRemaining, 1);

        // The account list shows the second step as on, and an administrator
        // reset lets the account sign in and set up two-factor again.
        const owner = await signIn(request, 'owner', passwords.owner);
        assert.equal(owner.status, 200);
        const list = await request('/api/auth/users', { jar: owner.jar });
        assert.equal(list.payload.find(user => user.username === 'no-codes').twoFactorEnabled, true);
        assert.equal(list.payload.find(user => user.username === 'never-enabled').twoFactorEnabled, false);
        attempt = await signIn(request, 'no-codes', passwords['no-codes']);
        assert.equal(attempt.status, 503);
        const reset = await request('/api/auth/2fa/admin/6', { method: 'DELETE', jar: owner.jar, body: { password: passwords.owner } });
        assert.equal(reset.status, 200, JSON.stringify(reset.payload));
        attempt = await signIn(request, 'no-codes', passwords['no-codes']);
        assert.equal(attempt.status, 200);
        assert.equal(attempt.payload.user.username, 'no-codes', 'After a reset the account signs in and can set up two-factor again.');
        stored = await readDb(directory);
        assert.equal(Object.hasOwn(stored.users.find(user => user.username === 'no-codes'), 'totpSecret'), false);

        attempt = await signIn(request, 'never-enabled', passwords['never-enabled']);
        assert.equal(attempt.payload.user.username, 'never-enabled', 'Accounts without two-factor sign in as before.');
        await stopServer(server);

        // A later start changes nothing that was already carried over and
        // reports the remaining account again.
        server = await startServer(directory, secrets, { totpKey: configuredKeyHex });
        assert.doesNotMatch(server.getOutput(), /Carried over the authenticator app/);
        assert.match(server.getOutput(), /account "lost-key" from NodeCast TV could not be carried over/);
        assert.doesNotMatch(server.getOutput(), /account "no-codes"/);
        await stopServer(server);
        server = null;

        await testRecords(directory);
        console.log('Upstream two-factor test passed.');
    } catch (error) {
        if (server) console.error(server.getOutput().split('\n').slice(-30).join('\n'));
        throw error;
    } finally {
        await stopServer(server);
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

// Removing or replacing the authenticator app also removes a record that was
// not carried over.
async function testRecords(parent) {
    const directory = path.join(parent, 'records');
    await fs.mkdir(directory);
    process.env.NODECAST_DATA_DIR = directory;
    const db = require('../server/db');
    const upstreamRecord = { totpEnabled: true, totpSecret: 'enc:00:00:00', totpLastStep: 5, totpPendingSecret: null };
    await fs.writeFile(path.join(directory, 'db.json'), JSON.stringify({
        users: [
            { id: 1, username: 'admin', role: 'admin', passwordHash: 'x' },
            { id: 2, username: 'disable', role: 'viewer', passwordHash: 'x', ...upstreamRecord, recoveryCodes: [] },
            { id: 3, username: 'reset', role: 'viewer', passwordHash: 'x', ...upstreamRecord, recoveryCodes: ['$2b$10$abcdefghijklmnopqrstuuJ0123456789abcdefghijklmnopqrs'] }
        ],
        nextId: 4
    }));
    const { hasSecondFactor, hasUpstreamTotp, recoveryCodeHashes } = db.userSecurity;
    let users = await db.users.getAll();
    assert.equal(hasUpstreamTotp(users[1]), true);
    assert.equal(hasSecondFactor(users[1]), true);
    assert.equal(recoveryCodeHashes(users[2]).length, 1, 'Recovery codes are read before they are moved.');

    const disabled = await db.users.disableTotp(2, { expectedAuthEpoch: 0 });
    assert.deepEqual(disabled, { secondFactorEnabled: false });
    await db.users.resetSecondFactors(3, { actorId: 1, actorAuthEpoch: 0 });
    users = await db.users.getAll();
    for (const user of users.slice(1)) {
        assert.equal(hasSecondFactor(user), false, `${user.username} no longer requires a second step.`);
        assert.equal(Object.hasOwn(user, 'totpSecret'), false);
        assert.equal(Object.hasOwn(user, 'recoveryCodes'), false);
    }
}

run().catch(error => {
    console.error(error);
    process.exit(1);
});
