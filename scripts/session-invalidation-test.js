'use strict';

// Signed-in sessions end on the server when the device signs out, when the
// account's security changes (password, authenticator app, recovery codes,
// passkeys, administrator reset) and when every session is signed out. A copy
// of a session token must stop working in each case, while the device that
// made a change stays signed in.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const jwt = require('jsonwebtoken');
const OTPAuth = require('otpauth');
const { SoftwareAuthenticator } = require('../tests/fixtures/software-authenticator');

const projectRoot = path.join(__dirname, '..');
const AUTH_COOKIE_PREFIX = 'nodecast_auth_';

class CookieJar {
    constructor(cookies = new Map()) {
        this.cookies = new Map(cookies);
    }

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

    header() {
        return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    }

    authToken() {
        return [...this.cookies].find(([name]) => name.startsWith(AUTH_COOKIE_PREFIX))?.[1] || null;
    }

    /** A copy of the session cookie only, as someone who copied it would hold. */
    copySession() {
        return new CookieJar([...this.cookies].filter(([name]) => name.startsWith(AUTH_COOKIE_PREFIX)));
    }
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

async function startServer(dataDirectory, secrets) {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const origin = `http://localhost:${port}`;
    let output = '';
    const child = spawn(process.execPath, ['server/index.js'], {
        cwd: projectRoot,
        env: {
            ...process.env,
            NODE_ENV: 'test',
            NODECAST_DATA_DIR: dataDirectory,
            NODECAST_DISABLE_BACKGROUND_JOBS: 'true',
            PORT: String(port),
            APP_ORIGIN: origin,
            JWT_SECRET: secrets.jwt,
            SESSION_SECRET: secrets.session,
            TOTP_ENCRYPTION_KEY: secrets.totp,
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
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    await waitForServer(baseUrl, child);
    return { baseUrl, origin, child, getOutput: () => output };
}

async function stopServer(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const stopped = await Promise.race([
        exited.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 5000))
    ]);
    if (!stopped) {
        child.kill('SIGKILL');
        await exited;
    }
}

function client(baseUrl) {
    return async function request(route, { method = 'GET', body, jar = new CookieJar(), bearer } = {}) {
        const headers = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (jar.header()) headers.Cookie = jar.header();
        if (bearer) headers.Authorization = `Bearer ${bearer}`;
        const response = await fetch(`${baseUrl}${route}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        });
        jar.absorb(response);
        const text = await response.text();
        const json = response.headers.get('content-type')?.includes('application/json');
        return { status: response.status, payload: text ? (json ? JSON.parse(text) : text) : null, jar };
    };
}

function totp(secret, timestamp = Date.now()) {
    return new OTPAuth.TOTP({
        issuer: 'NodeCast TV Plus',
        label: 'test',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(secret)
    }).generate({ timestamp });
}

function password() {
    return crypto.randomBytes(24).toString('base64url');
}

async function testSessionRecords() {
    // Exercise the stored session rules with a controlled clock.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-session-records-'));
    process.env.NODECAST_DATA_DIR = directory;
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
    process.env.SESSION_SECRET = crypto.randomBytes(48).toString('hex');
    const db = require('../server/db');
    const { isSessionCurrent } = db.userSecurity;
    try {
        const created = await db.users.create({ username: 'RecordViewer', role: 'viewer' });
        const now = Date.now();
        const stored = async () => db.users.getById(created.id);
        const sid = crypto.randomBytes(18).toString('base64url');
        const session = { sid, authEpoch: 0 };

        assert.equal(isSessionCurrent(await stored(), session, now), true);
        for (const invalid of [
            null,
            { authEpoch: 0 },
            { sid, authEpoch: '0' },
            { sid: 'short', authEpoch: 0 },
            { sid: `${sid}!`, authEpoch: 0 },
            { sid, authEpoch: -1 },
            { sid, authEpoch: 1 }
        ]) {
            assert.equal(isSessionCurrent(await stored(), invalid, now), false, `Rejects ${JSON.stringify(invalid)}`);
        }

        // Signing out ends only that session, once.
        const other = { sid: crypto.randomBytes(18).toString('base64url'), authEpoch: 0 };
        assert.equal(await db.users.endSession(created.id, session, now), true);
        assert.equal(await db.users.endSession(created.id, session, now), false);
        assert.equal(isSessionCurrent(await stored(), session, now), false);
        assert.equal(isSessionCurrent(await stored(), other, now), true);
        assert.equal(await db.users.endSession(9999, other, now), false, 'An unknown account has nothing to end.');
        assert.equal(await db.users.renewSession(created.id, session, now), null, 'A signed-out session is not renewed.');
        // The record is kept longer than any token issued before the sign-out.
        assert.equal(isSessionCurrent(await stored(), session, now + 24 * 60 * 60 * 1000), false);

        // A session renewed after its own change keeps its previous token for
        // a short grace period only.
        const renewing = { sid: crypto.randomBytes(18).toString('base64url'), authEpoch: 0 };
        await db.users.endAllSessions(created.id);
        assert.equal((await stored()).endedSessions, undefined, 'Advancing the epoch clears the ended-session list.');
        assert.equal(isSessionCurrent(await stored(), other, now), false, 'Every older session ends.');
        const renewed = await db.users.renewSession(created.id, renewing, now);
        assert.equal(renewed.renewed, true);
        assert.equal(renewed.user.authEpoch, 1);
        assert.equal(isSessionCurrent(await stored(), { ...renewing, authEpoch: 1 }, now), true);
        assert.equal(isSessionCurrent(await stored(), renewing, now + 29 * 1000), true);
        assert.equal(isSessionCurrent(await stored(), renewing, now + 31 * 1000), false);
        assert.equal(isSessionCurrent(await stored(), other, now + 1000), false, 'Only the renewing session has a grace period.');
        assert.deepEqual(await db.users.renewSession(created.id, { ...renewing, authEpoch: 1 }, now),
            { renewed: false, user: await stored() }, 'A current session needs no renewal.');

        // A session cannot be renewed past a change it did not make.
        const late = { sid: crypto.randomBytes(18).toString('base64url'), authEpoch: 1 };
        await db.users.endAllSessions(created.id);
        await db.users.endAllSessions(created.id);
        assert.equal(await db.users.renewSession(created.id, late, now), null);
        assert.equal(isSessionCurrent(await stored(), late, now), false);
        assert.equal(isSessionCurrent(await stored(), { ...renewing, authEpoch: 1 }, now), false,
            'A later change also ends the grace period of an earlier renewal.');

        await assert.rejects(db.users.endAllSessions(9999), /User not found/);
        await assert.rejects(db.users.renewSession(9999, late, now), /User not found/);
        assert.equal(db.users.toPublic(await stored()).endedSessions, undefined, 'Session records are not exposed.');
    } finally {
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}

async function run() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-session-invalidation-'));
    const secrets = {
        jwt: crypto.randomBytes(48).toString('hex'),
        session: crypto.randomBytes(48).toString('hex'),
        totp: crypto.randomBytes(32).toString('base64')
    };
    let server;
    try {
        server = await startServer(directory, secrets);
        let request = client(server.baseUrl);
        const rp = { rpId: 'localhost', origin: server.origin };

        async function isSignedIn(jar) {
            const response = await request('/api/auth/me', { jar: new CookieJar(jar.cookies) });
            assert.ok([200, 401].includes(response.status), `Unexpected status ${response.status}`);
            return response.status === 200;
        }

        async function signIn(username, userPassword) {
            const jar = new CookieJar();
            const login = await request('/api/auth/login', { method: 'POST', jar, body: { username, password: userPassword } });
            assert.equal(login.status, 200, JSON.stringify(login.payload));
            assert.ok(jar.authToken(), `${username} received a session.`);
            return jar;
        }

        const admin = { username: 'SessionAdmin', password: password() };
        const adminJar = new CookieJar();
        const setup = await request('/api/auth/setup', {
            method: 'POST', jar: adminJar, body: { ...admin, passwordConfirmation: admin.password }
        });
        assert.equal(setup.status, 201, JSON.stringify(setup.payload));
        assert.equal(await isSignedIn(adminJar), true, 'The first administrator is signed in after setup.');

        async function createUser(username, role = 'viewer') {
            const userPassword = password();
            const created = await request('/api/auth/users', {
                method: 'POST',
                jar: adminJar,
                body: { username, password: userPassword, passwordConfirmation: userPassword, role }
            });
            assert.equal(created.status, 201, JSON.stringify(created.payload));
            return { id: created.payload.id, username, password: userPassword };
        }

        // 1. Signing out ends that session on the server. A copy of its token
        // stops working. Other devices stay signed in.
        const viewer = await createUser('SessionViewer');
        const viewerLaptop = await signIn(viewer.username, viewer.password);
        const viewerPhone = await signIn(viewer.username, viewer.password);
        const laptopCopy = viewerLaptop.copySession();
        assert.equal(await isSignedIn(laptopCopy), true);
        const signedOut = await request('/api/auth/logout', { method: 'POST', jar: viewerLaptop });
        assert.equal(signedOut.status, 200);
        assert.equal(viewerLaptop.authToken(), null, 'Sign-out clears the cookie.');
        assert.equal(await isSignedIn(laptopCopy), false, 'A copy of a signed-out session must stop working.');
        assert.deepEqual((await request('/api/auth/session', { jar: laptopCopy.copySession() })).payload, { authenticated: false });
        assert.equal(await isSignedIn(viewerPhone), true, 'Signing out on one device keeps other devices signed in.');
        const repeated = await request('/api/auth/logout', { method: 'POST', jar: laptopCopy.copySession() });
        assert.equal(repeated.status, 200, 'Signing out an ended session still clears the cookie.');

        // Tokens without a session ID and epoch, as issued by earlier
        // versions, are no longer accepted, even with the right signature.
        const legacyToken = jwt.sign({ id: 1, username: admin.username, role: 'admin' }, secrets.jwt, { expiresIn: '24h' });
        assert.equal((await request('/api/auth/me', { bearer: legacyToken })).status, 401);
        const legacySession = await request('/api/auth/session', { bearer: legacyToken });
        assert.deepEqual(legacySession.payload, { authenticated: false });
        const currentClaims = jwt.decode(adminJar.authToken());
        assert.match(currentClaims.sid, /^[A-Za-z0-9_-]{16,64}$/);
        assert.equal(currentClaims.authEpoch, 0);
        const { iat: _iat, exp: _exp, ...claims } = currentClaims;
        const staleEpochToken = jwt.sign({ ...claims, authEpoch: 5 }, secrets.jwt, { expiresIn: '24h' });
        assert.equal((await request('/api/auth/me', { bearer: staleEpochToken })).status, 401);
        assert.equal((await request('/api/auth/me', { bearer: adminJar.authToken() })).status, 200,
            'A current token also works as a bearer token.');

        // 2. An administrator's new password ends every session of the account.
        const viewerTablet = await signIn(viewer.username, viewer.password);
        const tabletCopy = viewerTablet.copySession();
        const changed = await request(`/api/auth/users/${viewer.id}`, {
            method: 'PUT', jar: adminJar, body: { password: password() }
        });
        assert.equal(changed.status, 200);
        assert.equal(await isSignedIn(viewerPhone), false);
        assert.equal(await isSignedIn(viewerTablet), false);
        assert.equal(await isSignedIn(tabletCopy), false);
        assert.equal(await isSignedIn(adminJar), true, "Changing another account's password keeps the administrator signed in.");
        const renamed = await request(`/api/auth/users/${viewer.id}`, {
            method: 'PUT', jar: adminJar, body: { username: 'SessionViewerRenamed' }
        });
        assert.equal(renamed.status, 200);
        assert.equal(await isSignedIn(adminJar), true);

        // 3. An administrator changing their own password keeps that device
        // signed in and ends their other sessions.
        const adminSecondDevice = await signIn(admin.username, admin.password);
        const adminPreviousToken = adminJar.copySession();
        admin.password = password();
        const ownChange = await request('/api/auth/users/1', { method: 'PUT', jar: adminJar, body: { password: admin.password } });
        assert.equal(ownChange.status, 200);
        assert.notEqual(adminJar.authToken(), adminPreviousToken.authToken(), 'The changing device receives a renewed session.');
        assert.equal(jwt.decode(adminJar.authToken()).sid, jwt.decode(adminPreviousToken.authToken()).sid,
            'The renewed session keeps its session ID.');
        assert.equal(await isSignedIn(adminJar), true);
        assert.equal(await isSignedIn(adminSecondDevice), false);
        assert.equal(await isSignedIn(adminPreviousToken), true,
            'Requests already in flight from the changing device are accepted for a short grace period.');

        // 4. Enabling and disabling the authenticator app, and replacing the
        // recovery codes, end the other sessions and keep this device.
        const totpUser = await createUser('SessionTotp');
        const totpDevice = await signIn(totpUser.username, totpUser.password);
        let totpOther = await signIn(totpUser.username, totpUser.password);
        const enrollment = await request('/api/auth/2fa/enroll', {
            method: 'POST', jar: totpDevice, body: { password: totpUser.password }
        });
        assert.equal(enrollment.status, 200, JSON.stringify(enrollment.payload));
        const secret = enrollment.payload.manualSecret;
        const confirmed = await request('/api/auth/2fa/confirm', { method: 'POST', jar: totpDevice, body: { code: totp(secret) } });
        assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload));
        assert.equal(await isSignedIn(totpDevice), true);
        assert.equal(await isSignedIn(totpOther), false, 'Enabling two-factor authentication signs out other devices.');

        // Each authenticator code works once, so the remaining steps use
        // recovery codes as the second factor.
        let recovery = confirmed.payload.recoveryCodes;
        assert.equal(recovery.length, 10);
        async function signInWithRecoveryCode() {
            const jar = new CookieJar();
            const login = await request('/api/auth/login', {
                method: 'POST', jar, body: { username: totpUser.username, password: totpUser.password }
            });
            assert.equal(login.payload.requiresTwoFactor, true);
            const verified = await request('/api/auth/2fa/verify', {
                method: 'POST', jar, body: { credentialType: 'recovery', credential: recovery.shift() }
            });
            assert.equal(verified.status, 200, JSON.stringify(verified.payload));
            return jar;
        }

        totpOther = await signInWithRecoveryCode();
        const replaced = await request('/api/auth/2fa/recovery-codes', {
            method: 'POST',
            jar: totpDevice,
            body: { password: totpUser.password, credentialType: 'recovery', credential: recovery.shift() }
        });
        assert.equal(replaced.status, 200, JSON.stringify(replaced.payload));
        recovery = replaced.payload.recoveryCodes;
        assert.equal(await isSignedIn(totpDevice), true);
        assert.equal(await isSignedIn(totpOther), false, 'New recovery codes sign out other devices.');

        totpOther = await signInWithRecoveryCode();
        const disabled = await request('/api/auth/2fa/disable', {
            method: 'POST',
            jar: totpDevice,
            body: { password: totpUser.password, credentialType: 'recovery', credential: recovery.shift() }
        });
        assert.equal(disabled.status, 200, JSON.stringify(disabled.payload));
        assert.equal(await isSignedIn(totpDevice), true);
        assert.equal(await isSignedIn(totpOther), false, 'Disabling two-factor authentication signs out other devices.');

        // 5. Adding and removing a passkey end the other sessions.
        const passkeyUser = await createUser('SessionPasskey');
        const passkeyDevice = await signIn(passkeyUser.username, passkeyUser.password);
        let passkeyOther = await signIn(passkeyUser.username, passkeyUser.password);
        const key = new SoftwareAuthenticator({ ...rp, synced: true });
        const options = await request('/api/auth/passkeys/registration/options', {
            method: 'POST', jar: passkeyDevice, body: { password: passkeyUser.password }
        });
        assert.equal(options.status, 200, JSON.stringify(options.payload));
        const added = await request('/api/auth/passkeys/registration/verify', {
            method: 'POST', jar: passkeyDevice, body: { response: key.register(options.payload.options), name: 'Phone' }
        });
        assert.equal(added.status, 201, JSON.stringify(added.payload));
        assert.equal(await isSignedIn(passkeyDevice), true);
        assert.equal(await isSignedIn(passkeyOther), false, 'Adding a passkey signs out other devices.');

        async function signInWithPasskey() {
            const jar = new CookieJar();
            const login = await request('/api/auth/login', {
                method: 'POST', jar, body: { username: passkeyUser.username, password: passkeyUser.password }
            });
            assert.equal(login.payload.requiresTwoFactor, true);
            const challenge = await request('/api/auth/2fa/passkey-options', { method: 'POST', jar, body: {} });
            const verified = await request('/api/auth/2fa/verify', {
                method: 'POST', jar, body: { credentialType: 'passkey', credential: key.assert(challenge.payload.options) }
            });
            assert.equal(verified.status, 200, JSON.stringify(verified.payload));
            return jar;
        }

        passkeyOther = await signInWithPasskey();
        const reauth = await request('/api/auth/2fa/reauth/passkey-options', { method: 'POST', jar: passkeyDevice, body: {} });
        const removed = await request(`/api/auth/passkeys/${encodeURIComponent(key.id)}`, {
            method: 'DELETE',
            jar: passkeyDevice,
            body: { password: passkeyUser.password, credentialType: 'passkey', credential: key.assert(reauth.payload.options) }
        });
        assert.equal(removed.status, 200, JSON.stringify(removed.payload));
        assert.equal(await isSignedIn(passkeyDevice), true);
        assert.equal(await isSignedIn(passkeyOther), false, 'Removing a passkey signs out other devices.');

        // 6. An administrator's two-factor reset ends the account's sessions.
        const resetDevice = await signIn(passkeyUser.username, passkeyUser.password);
        const reset = await request(`/api/auth/2fa/admin/${passkeyUser.id}`, {
            method: 'DELETE', jar: adminJar, body: { password: admin.password }
        });
        assert.equal(reset.status, 200, JSON.stringify(reset.payload));
        assert.equal(await isSignedIn(resetDevice), false, 'An administrator reset signs out the account.');
        assert.equal(await isSignedIn(passkeyDevice), false);
        assert.equal(await isSignedIn(adminJar), true);

        // 7. "Sign out other devices" keeps this device and ends the rest.
        const selfUser = await createUser('SessionSelf');
        const selfDevice = await signIn(selfUser.username, selfUser.password);
        const selfCopy = selfDevice.copySession();
        const selfOther = await signIn(selfUser.username, selfUser.password);
        const unrelatedUser = await createUser('SessionUnrelated');
        const unrelated = await signIn(unrelatedUser.username, unrelatedUser.password);
        const endedOthers = await request('/api/auth/sessions/end-others', { method: 'POST', jar: selfDevice });
        assert.equal(endedOthers.status, 200);
        assert.deepEqual(endedOthers.payload, { success: true, currentSessionKept: true });
        assert.equal(await isSignedIn(selfDevice), true);
        assert.equal(await isSignedIn(selfOther), false);
        assert.equal(await isSignedIn(unrelated), true, 'Other accounts are not affected.');
        assert.equal(await isSignedIn(selfCopy), true, 'The previous token of this device has a short grace period.');
        assert.equal((await request('/api/auth/sessions/end-others', { method: 'POST' })).status, 401);

        // 8. Administrators can sign out every device of an account.
        const targetDevice = await signIn(selfUser.username, selfUser.password);
        assert.equal((await request(`/api/auth/users/${selfUser.id}/sessions/end`, { method: 'POST', jar: unrelated })).status, 403,
            'Viewers cannot sign out other accounts.');
        assert.equal(await isSignedIn(targetDevice), true);
        assert.equal((await request('/api/auth/users/9999/sessions/end', { method: 'POST', jar: adminJar })).status, 404);
        for (const invalid of ['abc', '1.5', '01', '-1']) {
            assert.equal((await request(`/api/auth/users/${invalid}/sessions/end`, { method: 'POST', jar: adminJar })).status, 400);
        }
        const adminEnded = await request(`/api/auth/users/${selfUser.id}/sessions/end`, { method: 'POST', jar: adminJar });
        assert.equal(adminEnded.status, 200);
        assert.deepEqual(adminEnded.payload, { success: true, currentSessionKept: false });
        assert.equal(await isSignedIn(targetDevice), false);
        assert.equal(await isSignedIn(selfDevice), false);
        assert.equal(await isSignedIn(adminJar), true);
        assert.match(server.getOutput(), /Administrator "SessionAdmin" signed out every session of user "SessionSelf"\./);

        const adminOther = await signIn(admin.username, admin.password);
        const ownEnded = await request('/api/auth/users/1/sessions/end', { method: 'POST', jar: adminJar });
        assert.deepEqual(ownEnded.payload, { success: true, currentSessionKept: true });
        assert.equal(await isSignedIn(adminJar), true, 'An administrator signing out their own account keeps this device.');
        assert.equal(await isSignedIn(adminOther), false);

        const log = await request('/api/auth-log?event=sessions_ended', { jar: adminJar });
        assert.equal(log.status, 200, JSON.stringify(log.payload));
        assert.deepEqual(log.payload.entries.map(entry => entry.username).sort(),
            ['SessionAdmin', 'SessionSelf', 'SessionSelf'].sort());

        // 9. Signed-out sessions stay ended after a restart.
        const persistent = await signIn(selfUser.username, selfUser.password);
        const persistentCopy = persistent.copySession();
        assert.equal((await request('/api/auth/logout', { method: 'POST', jar: persistent })).status, 200);
        await stopServer(server.child);
        server = await startServer(directory, secrets);
        request = client(server.baseUrl);
        assert.equal(await isSignedIn(persistentCopy), false, 'A signed-out session stays ended after a restart.');
        assert.equal(await isSignedIn(adminJar), true, 'Current sessions survive a restart.');

    } catch (error) {
        if (server) console.error(server.getOutput().slice(-4000));
        throw error;
    } finally {
        if (server) await stopServer(server.child);
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }

    await testSessionRecords();
    console.log('Session invalidation test passed.');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
