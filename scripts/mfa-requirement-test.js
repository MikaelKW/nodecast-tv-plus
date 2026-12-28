const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const OTPAuth = require('otpauth');
const { SoftwareAuthenticator } = require('../tests/fixtures/software-authenticator');

const projectRoot = path.join(__dirname, '..');

class CookieJar {
    constructor() {
        this.cookies = new Map();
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

async function startServer(dataDirectory, secrets, { secondFactorsAvailable = true } = {}) {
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
            APP_ORIGIN: secondFactorsAvailable ? origin : '',
            JWT_SECRET: secrets.jwt,
            SESSION_SECRET: secrets.session,
            TOTP_ENCRYPTION_KEY: secondFactorsAvailable ? secrets.totp : '',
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
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
        new Promise(resolve => child.once('exit', resolve)),
        new Promise(resolve => setTimeout(resolve, 5000))
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
}

async function request(baseUrl, route, { method = 'GET', body, jar = new CookieJar(), headers: extraHeaders = {} } = {}) {
    const headers = { ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (jar.header()) headers.Cookie = jar.header();
    const response = await fetch(`${baseUrl}${route}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    jar.absorb(response);
    const text = await response.text();
    const isJson = response.headers.get('content-type')?.includes('application/json');
    const payload = text && isJson ? JSON.parse(text) : (text || null);
    return { response, payload, jar };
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

async function signIn(baseUrl, username, password) {
    const login = await request(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { username, password }
    });
    assert.equal(login.response.status, 200, JSON.stringify(login.payload));
    assert.equal(login.payload.requiresTwoFactor, undefined);
    return login.jar;
}

async function signInWithRecoveryCode(baseUrl, username, password, code) {
    const login = await request(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { username, password }
    });
    assert.equal(login.response.status, 200, JSON.stringify(login.payload));
    assert.equal(login.payload.requiresTwoFactor, true);
    const verified = await request(baseUrl, '/api/auth/2fa/verify', {
        method: 'POST',
        jar: login.jar,
        body: { credentialType: 'recovery', credential: code }
    });
    assert.equal(verified.response.status, 200, JSON.stringify(verified.payload));
    return verified.jar;
}

async function readDatabase(dataDirectory) {
    return JSON.parse(await fs.readFile(path.join(dataDirectory, 'db.json'), 'utf8'));
}

async function enrollTotp(baseUrl, jar, password, existingFactor = {}) {
    const started = await request(baseUrl, '/api/auth/2fa/enroll', {
        method: 'POST',
        jar,
        body: { password, ...existingFactor }
    });
    assert.equal(started.response.status, 200, JSON.stringify(started.payload));
    const confirmed = await request(baseUrl, '/api/auth/2fa/confirm', {
        method: 'POST',
        jar,
        body: { code: totp(started.payload.manualSecret) }
    });
    assert.equal(confirmed.response.status, 200, JSON.stringify(confirmed.payload));
    return confirmed.payload.recoveryCodes || [];
}

async function registerPasskey(server, jar, password) {
    const options = await request(server.baseUrl, '/api/auth/passkeys/registration/options', {
        method: 'POST',
        jar,
        body: { password }
    });
    assert.equal(options.response.status, 200, JSON.stringify(options.payload));
    const authenticator = new SoftwareAuthenticator({ rpId: 'localhost', origin: server.origin });
    const registered = await request(server.baseUrl, '/api/auth/passkeys/registration/verify', {
        method: 'POST',
        jar,
        body: { response: authenticator.register(options.payload.options), name: 'Test passkey' }
    });
    assert.equal(registered.response.status, 201, JSON.stringify(registered.payload));
    return registered.payload;
}

async function enrollmentRequired(baseUrl, jar, headers = {}) {
    const me = await request(baseUrl, '/api/auth/me', { jar, headers });
    assert.equal(me.response.status, 200, JSON.stringify(me.payload));
    assert.equal(typeof me.payload.mfaEnrollmentRequired, 'boolean');
    const session = await request(baseUrl, '/api/auth/session', { jar, headers });
    assert.equal(session.payload.authenticated, true);
    assert.equal(session.payload.user.mfaEnrollmentRequired, me.payload.mfaEnrollmentRequired,
        'The startup session check and /me must agree.');
    return me.payload.mfaEnrollmentRequired;
}

async function assertBlocked(baseUrl, jar, route, { method = 'GET', body, headers } = {}) {
    const result = await request(baseUrl, route, { method, jar, body, headers });
    assert.equal(result.response.status, 403, `${method} ${route} must be refused while enrollment is required.`);
    assert.equal(result.payload?.code, 'MFA_ENROLLMENT_REQUIRED', `${method} ${route} must name the reason.`);
}

async function assertAllowed(baseUrl, jar, route, { method = 'GET', body, headers } = {}) {
    const result = await request(baseUrl, route, { method, jar, body, headers });
    assert.notEqual(result.payload?.code, 'MFA_ENROLLMENT_REQUIRED', `${method} ${route}: ${JSON.stringify(result.payload)}`);
    assert.ok(result.response.status < 400, `${method} ${route}: ${result.response.status} ${JSON.stringify(result.payload)}`);
    return result;
}

function setRequirement(baseUrl, jar, required, credentials = {}) {
    return request(baseUrl, '/api/auth/2fa/requirement', {
        method: 'PUT',
        jar,
        body: { required, ...credentials }
    });
}

// A sample of protected requests from different routers and methods.
const PROTECTED_ROUTES = [
    ['GET', '/api/settings'],
    ['GET', '/api/sources'],
    ['GET', '/api/favorites'],
    ['GET', '/api/history'],
    ['GET', '/api/channels/hidden'],
    ['PUT', '/api/auth/me/subtitle-preferences', {}],
    ['PUT', '/api/auth/me/last-live-channel', {}],
    ['POST', '/api/auth/2fa/recovery-codes', {}],
    ['POST', '/api/auth/2fa/disable', {}]
];

async function testRequirement(secrets) {
    const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-mfa-requirement-'));
    const passwords = Object.fromEntries(['Admin', 'Viewer', 'PasskeyViewer', 'OtherAdmin', 'LinkedViewer']
        .map(name => [name, crypto.randomBytes(24).toString('base64url')]));
    const createdAt = '2025-01-01T00:00:00.000Z';
    const local = async (id, username, role) => ({
        id, username, passwordHash: await bcrypt.hash(passwords[username], 4), role, oidcId: null, email: null, createdAt
    });
    // Existing local accounts without a second factor, and an SSO account.
    await fs.writeFile(path.join(dataDirectory, 'db.json'), JSON.stringify({
        sources: [],
        hiddenItems: [],
        favorites: [],
        users: [
            await local(1, 'Admin', 'admin'),
            await local(2, 'Viewer', 'viewer'),
            { id: 3, username: 'SsoViewer', passwordHash: null, role: 'viewer', oidcId: 'sso-subject-3', email: 'sso@example.test', createdAt },
            await local(4, 'PasskeyViewer', 'viewer'),
            await local(5, 'OtherAdmin', 'admin'),
            // A local account that is also linked to SSO.
            { ...await local(6, 'LinkedViewer', 'viewer'), oidcId: 'sso-subject-6', email: 'linked@example.test' }
        ],
        nextId: 7
    }, null, 2));
    const bearer = claims => ({
        Authorization: `Bearer ${jwt.sign({ sid: crypto.randomBytes(18).toString('base64url'), authEpoch: 0, ...claims }, secrets.jwt, { expiresIn: '1h' })}`
    });
    const ssoHeaders = bearer({ id: 3, username: 'SsoViewer', role: 'viewer' });
    // A session of the linked account started through SSO, as the OIDC
    // callback issues it.
    const linkedSsoHeaders = bearer({ id: 6, username: 'LinkedViewer', role: 'viewer', signIn: 'sso' });

    let server;
    try {
        server = await startServer(dataDirectory, secrets);
        let { baseUrl } = server;
        let adminJar = await signIn(baseUrl, 'Admin', passwords.Admin);
        let viewerJar = await signIn(baseUrl, 'Viewer', passwords.Viewer);

        // Off by default and limited to administrators. The generic settings
        // endpoint cannot turn it on.
        const initial = await request(baseUrl, '/api/auth/2fa/requirement', { jar: adminJar });
        assert.equal(initial.response.status, 200);
        assert.deepEqual(initial.payload, { required: false, methodsAvailable: true, enforced: false });
        assert.equal((await request(baseUrl, '/api/auth/2fa/requirement', { jar: viewerJar })).response.status, 403);
        assert.equal((await setRequirement(baseUrl, viewerJar, true, { password: passwords.Viewer })).response.status, 403);
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), false);
        await assertAllowed(baseUrl, viewerJar, '/api/settings');
        const genericUpdate = await request(baseUrl, '/api/settings', { method: 'PUT', jar: adminJar, body: { requireLocalMfa: true } });
        assert.equal(genericUpdate.response.status, 200);
        assert.equal((await readDatabase(dataDirectory)).settings.requireLocalMfa, false);
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), false);

        // Changing it needs a boolean, the administrator's password, a
        // same-origin request and a second factor on the administrator's own
        // account, so turning it on can never shut its author out.
        assert.equal((await setRequirement(baseUrl, adminJar, 'yes', { password: passwords.Admin })).response.status, 400);
        assert.equal((await setRequirement(baseUrl, adminJar, true, { password: 'wrong-password' })).response.status, 401);
        const withoutFactor = await setRequirement(baseUrl, adminJar, true, { password: passwords.Admin });
        assert.equal(withoutFactor.response.status, 409);
        assert.equal(withoutFactor.payload.code, 'ADMIN_SECOND_FACTOR_REQUIRED');
        const crossSite = await request(baseUrl, '/api/auth/2fa/requirement', {
            method: 'PUT',
            jar: adminJar,
            body: { required: true, password: passwords.Admin },
            headers: { Origin: 'https://attacker.example' }
        });
        assert.equal(crossSite.response.status, 403);
        assert.equal((await readDatabase(dataDirectory)).settings.requireLocalMfa, false);

        const adminCodes = await enrollTotp(baseUrl, adminJar, passwords.Admin);
        assert.equal((await setRequirement(baseUrl, adminJar, true, { password: passwords.Admin })).response.status, 401,
            'The administrator\'s current second factor is required as well.');
        const enabled = await setRequirement(baseUrl, adminJar, true, {
            password: passwords.Admin, credentialType: 'recovery', credential: adminCodes[0]
        });
        assert.equal(enabled.response.status, 200, JSON.stringify(enabled.payload));
        assert.deepEqual(enabled.payload, { required: true, methodsAvailable: true, enforced: true });

        // Existing local accounts without a second factor are limited to
        // their own account, the onboarding choice, enrollment and sign-out.
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), true);
        for (const [method, route, body] of PROTECTED_ROUTES) await assertBlocked(baseUrl, viewerJar, route, { method, body });
        await assertBlocked(baseUrl, viewerJar, '/api/settings/');
        await assertBlocked(baseUrl, viewerJar, '/api/auth/2fa/requirement');
        await assertAllowed(baseUrl, viewerJar, '/api/auth/2fa/status');
        assert.equal((await request(baseUrl, '/api/auth/2fa/status', { jar: viewerJar })).payload.enrollmentRequired, true,
            'The own-account status reports the requirement to an open enrollment-only tab.');
        await assertAllowed(baseUrl, viewerJar, '/api/auth/passkeys');
        await assertAllowed(baseUrl, viewerJar, '/api/auth/me/mfa-onboarding', { method: 'PUT', body: {} });
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), true, 'Answering the prompt does not lift the requirement.');

        // Administrators with a factor, SSO accounts and new accounts are
        // treated according to their own state.
        assert.equal(await enrollmentRequired(baseUrl, adminJar), false);
        await assertAllowed(baseUrl, adminJar, '/api/settings');
        assert.equal(await enrollmentRequired(baseUrl, new CookieJar(), ssoHeaders), false, 'SSO accounts rely on their identity provider.');
        await assertAllowed(baseUrl, new CookieJar(), '/api/settings', { headers: ssoHeaders });

        // The SSO exemption follows the sign-in: a password sign-in to an
        // account linked to SSO must add a factor, a sign-in through SSO to
        // the same account relies on the identity provider.
        const linkedJar = await signIn(baseUrl, 'LinkedViewer', passwords.LinkedViewer);
        assert.equal(await enrollmentRequired(baseUrl, linkedJar), true, 'A password sign-in is not exempt because the account is linked.');
        await assertBlocked(baseUrl, linkedJar, '/api/settings');
        const ownAccountType = async options => (await request(baseUrl, '/api/auth/me', options)).payload.accountType;
        assert.equal(await ownAccountType({ jar: linkedJar }), 'local', 'A linked account with a password counts as local.');
        assert.equal(await ownAccountType({ headers: ssoHeaders }), 'sso');
        assert.equal(await enrollmentRequired(baseUrl, new CookieJar(), linkedSsoHeaders), false, 'A sign-in through SSO is exempt.');
        await assertAllowed(baseUrl, new CookieJar(), '/api/settings', { headers: linkedSsoHeaders });
        assert.equal((await request(baseUrl, '/api/auth/2fa/status', { headers: linkedSsoHeaders })).payload.enrollmentRequired, false);
        // A renewed SSO session keeps its sign-in method.
        const renewedJar = new CookieJar();
        const endOthers = await request(baseUrl, '/api/auth/sessions/end-others', {
            method: 'POST', jar: renewedJar, headers: linkedSsoHeaders
        });
        assert.equal(endOthers.response.status, 200, JSON.stringify(endOthers.payload));
        const renewedToken = [...renewedJar.cookies.values()].find(value => jwt.decode(decodeURIComponent(value)));
        assert.equal(jwt.decode(decodeURIComponent(renewedToken)).signIn, 'sso');
        assert.equal(await enrollmentRequired(baseUrl, renewedJar), false, 'The renewed SSO session stays exempt.');

        const newPassword = crypto.randomBytes(24).toString('base64url');
        const created = await request(baseUrl, '/api/auth/users', {
            method: 'POST',
            jar: adminJar,
            body: { username: 'NewViewer', password: newPassword, passwordConfirmation: newPassword, role: 'viewer' }
        });
        assert.equal(created.response.status, 201);
        const newJar = await signIn(baseUrl, 'NewViewer', newPassword);
        assert.equal(await enrollmentRequired(baseUrl, newJar), true);
        await assertBlocked(baseUrl, newJar, '/api/sources');
        const signedOut = await request(baseUrl, '/api/auth/logout', { method: 'POST', jar: newJar });
        assert.equal(signedOut.response.status, 200, 'Signing out stays available.');

        // Adding an authenticator app lifts the restriction. Removing the
        // only factor is refused while the requirement applies.
        const viewerCodes = await enrollTotp(baseUrl, viewerJar, passwords.Viewer);
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), false);
        await assertAllowed(baseUrl, viewerJar, '/api/settings');
        const storedCodeCount = async username => (await readDatabase(dataDirectory)).users
            .find(user => user.username === username).recoveryCodes?.hashes?.length;
        const viewerCodeCount = await storedCodeCount('Viewer');
        const removeOnly = await request(baseUrl, '/api/auth/2fa/disable', {
            method: 'POST',
            jar: viewerJar,
            body: { password: passwords.Viewer, credentialType: 'recovery', credential: viewerCodes[0] }
        });
        assert.equal(removeOnly.response.status, 409, JSON.stringify(removeOnly.payload));
        assert.equal(removeOnly.payload.code, 'SECOND_FACTOR_REQUIRED');
        assert.equal((await readDatabase(dataDirectory)).users.find(user => user.username === 'Viewer').totp?.enabled, true);
        // A refused removal must not spend the recovery code it was given.
        assert.equal(await storedCodeCount('Viewer'), viewerCodeCount, 'A refused removal keeps the recovery code.');
        const reusedCode = await request(baseUrl, '/api/auth/2fa/recovery-codes', {
            method: 'POST',
            jar: viewerJar,
            body: { password: passwords.Viewer, credentialType: 'recovery', credential: viewerCodes[0] }
        });
        assert.equal(reusedCode.response.status, 200, 'The recovery code from the refused removal still works.');
        assert.match(removeOnly.payload.error, /Replace your authenticator app/);

        // Losing the only authenticator app must not lock the account out of
        // recovery: replacing it in place stays possible while removal is not,
        // and the previous app's secret stops working.
        const viewerRecoveryCodes = reusedCode.payload.recoveryCodes;
        const totpBefore = (await readDatabase(dataDirectory)).users.find(user => user.username === 'Viewer').totp;
        const replacementCodes = await enrollTotp(baseUrl, viewerJar, passwords.Viewer, {
            credentialType: 'recovery',
            credential: viewerRecoveryCodes[0]
        });
        assert.deepEqual(replacementCodes, [], 'Replacing the app keeps the existing recovery codes.');
        const totpAfter = (await readDatabase(dataDirectory)).users.find(user => user.username === 'Viewer').totp;
        assert.equal(totpAfter?.enabled, true);
        assert.notEqual(totpAfter.encryptedSecret, totpBefore.encryptedSecret, 'The replacement stores a new secret.');
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), false);
        await assertAllowed(baseUrl, viewerJar, '/api/settings');

        // The same for passkeys: one can be registered while restricted, the
        // last one cannot be removed, and it can be once another factor exists.
        const passkeyJar = await signIn(baseUrl, 'PasskeyViewer', passwords.PasskeyViewer);
        assert.equal(await enrollmentRequired(baseUrl, passkeyJar), true);
        const passkey = await registerPasskey(server, passkeyJar, passwords.PasskeyViewer);
        assert.equal(await enrollmentRequired(baseUrl, passkeyJar), false);
        const passkeyCodes = passkey.recoveryCodes || [];
        assert.ok(passkeyCodes.length > 2, 'The first passkey creates recovery codes.');
        const passkeyRoute = `/api/auth/passkeys/${encodeURIComponent(passkey.passkey.id)}`;
        const passkeyCodeCount = await storedCodeCount('PasskeyViewer');
        const removeLast = await request(baseUrl, passkeyRoute, {
            method: 'DELETE',
            jar: passkeyJar,
            body: { password: passwords.PasskeyViewer, credentialType: 'recovery', credential: passkeyCodes[0] }
        });
        assert.equal(removeLast.response.status, 409, JSON.stringify(removeLast.payload));
        assert.equal(removeLast.payload.code, 'SECOND_FACTOR_REQUIRED');
        assert.equal(await storedCodeCount('PasskeyViewer'), passkeyCodeCount, 'A refused removal keeps the recovery code.');
        // The code offered to the refused removal can still authorize enrollment.
        await enrollTotp(baseUrl, passkeyJar, passwords.PasskeyViewer, { credentialType: 'recovery', credential: passkeyCodes[0] });
        const removeWithTotp = await request(baseUrl, passkeyRoute, {
            method: 'DELETE',
            jar: passkeyJar,
            body: { password: passwords.PasskeyViewer, credentialType: 'recovery', credential: passkeyCodes[2] }
        });
        assert.equal(removeWithTotp.response.status, 200, JSON.stringify(removeWithTotp.payload));
        assert.equal(await enrollmentRequired(baseUrl, passkeyJar), false);

        // An administrator reset puts the account back into enrollment.
        const reset = await request(baseUrl, '/api/auth/2fa/admin/2', {
            method: 'DELETE',
            jar: adminJar,
            body: { password: passwords.Admin, credentialType: 'recovery', credential: adminCodes[1] }
        });
        assert.equal(reset.response.status, 200, JSON.stringify(reset.payload));
        viewerJar = await signIn(baseUrl, 'Viewer', passwords.Viewer);
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), true);
        await assertBlocked(baseUrl, viewerJar, '/api/settings');

        // Resetting or updating general settings never lifts the requirement.
        assert.equal((await request(baseUrl, '/api/settings', { method: 'DELETE', jar: adminJar })).response.status, 200);
        assert.equal((await readDatabase(dataDirectory)).settings.requireLocalMfa, true);
        assert.equal((await request(baseUrl, '/api/settings', { method: 'PUT', jar: adminJar, body: { requireLocalMfa: false } })).response.status, 200);
        assert.equal((await readDatabase(dataDirectory)).settings.requireLocalMfa, true);

        // The restriction survives a restart, and an administrator who must
        // enroll cannot manage users or the requirement first.
        await stopServer(server.child);
        server = await startServer(dataDirectory, secrets);
        ({ baseUrl } = server);
        const otherAdminJar = await signIn(baseUrl, 'OtherAdmin', passwords.OtherAdmin);
        assert.equal(await enrollmentRequired(baseUrl, otherAdminJar), true);
        await assertBlocked(baseUrl, otherAdminJar, '/api/auth/users');
        await assertBlocked(baseUrl, otherAdminJar, '/api/auth/2fa/requirement', {
            method: 'PUT',
            body: { required: false, password: passwords.OtherAdmin }
        });

        // Turning it off also needs re-authentication, and restores access.
        adminJar = await signInWithRecoveryCode(baseUrl, 'Admin', passwords.Admin, adminCodes[2]);
        assert.equal((await setRequirement(baseUrl, adminJar, false, { password: passwords.Admin })).response.status, 401);
        const turnedOff = await setRequirement(baseUrl, adminJar, false, {
            password: passwords.Admin, credentialType: 'recovery', credential: adminCodes[3]
        });
        assert.equal(turnedOff.response.status, 200, JSON.stringify(turnedOff.payload));
        assert.deepEqual(turnedOff.payload, { required: false, methodsAvailable: true, enforced: false });
        viewerJar = await signIn(baseUrl, 'Viewer', passwords.Viewer);
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), false);
        await assertAllowed(baseUrl, viewerJar, '/api/settings');
        assert.equal((await request(baseUrl, '/api/auth/2fa/status', { jar: viewerJar })).payload.enrollmentRequired, false,
            'Turning the requirement off is visible in the own-account status.');

        const again = await setRequirement(baseUrl, adminJar, true, {
            password: passwords.Admin, credentialType: 'recovery', credential: adminCodes[4]
        });
        assert.equal(again.response.status, 200, JSON.stringify(again.payload));

        // The saved role decides who may change the requirement: a session
        // that started as administrator is refused once the role is removed.
        const otherAdminCodes = await enrollTotp(baseUrl, otherAdminJar, passwords.OtherAdmin);
        assert.equal(await enrollmentRequired(baseUrl, otherAdminJar), false);
        const setRole = role => request(baseUrl, '/api/auth/users/5', { method: 'PUT', jar: adminJar, body: { role } });
        assert.equal((await setRole('viewer')).response.status, 200);
        const demoted = await setRequirement(baseUrl, otherAdminJar, false, {
            password: passwords.OtherAdmin, credentialType: 'recovery', credential: otherAdminCodes[0]
        });
        assert.equal(demoted.response.status, 403, JSON.stringify(demoted.payload));
        assert.equal((await request(baseUrl, '/api/auth/2fa/requirement', { jar: otherAdminJar })).response.status, 403);
        assert.equal((await readDatabase(dataDirectory)).settings.requireLocalMfa, true);
        assert.equal((await setRole('admin')).response.status, 200);

        // Recovery: an administrator who lost every factor and recovery code
        // is reset by another administrator, signs in with the password,
        // adds a new factor and can then turn the requirement off.
        const resetAdmin = await request(baseUrl, '/api/auth/2fa/admin/5', {
            method: 'DELETE',
            jar: adminJar,
            body: { password: passwords.Admin, credentialType: 'recovery', credential: adminCodes[6] }
        });
        assert.equal(resetAdmin.response.status, 200, JSON.stringify(resetAdmin.payload));
        const recoveringJar = await signIn(baseUrl, 'OtherAdmin', passwords.OtherAdmin);
        assert.equal(await enrollmentRequired(baseUrl, recoveringJar), true);
        await assertBlocked(baseUrl, recoveringJar, '/api/auth/2fa/requirement');
        const recoveredCodes = await enrollTotp(baseUrl, recoveringJar, passwords.OtherAdmin);
        assert.equal(await enrollmentRequired(baseUrl, recoveringJar), false);
        const recoveredOff = await setRequirement(baseUrl, recoveringJar, false, {
            password: passwords.OtherAdmin, credentialType: 'recovery', credential: recoveredCodes[0]
        });
        assert.equal(recoveredOff.response.status, 200, JSON.stringify(recoveredOff.payload));
        assert.equal((await readDatabase(dataDirectory)).settings.requireLocalMfa, false);
        const recoveredOn = await setRequirement(baseUrl, recoveringJar, true, {
            password: passwords.OtherAdmin, credentialType: 'recovery', credential: recoveredCodes[1]
        });
        assert.equal(recoveredOn.response.status, 200, JSON.stringify(recoveredOn.payload));
        await stopServer(server.child);
        server = null;

        // Without TOTP_ENCRYPTION_KEY and without passkeys no method can be
        // added: the saved requirement is not enforced, nobody is locked
        // out, factors can be removed, and it cannot be turned on.
        server = await startServer(dataDirectory, secrets, { secondFactorsAvailable: false });
        ({ baseUrl } = server);
        viewerJar = await signIn(baseUrl, 'Viewer', passwords.Viewer);
        assert.equal(await enrollmentRequired(baseUrl, viewerJar), false);
        await assertAllowed(baseUrl, viewerJar, '/api/settings');
        adminJar = await signInWithRecoveryCode(baseUrl, 'Admin', passwords.Admin, adminCodes[5]);
        const state = await request(baseUrl, '/api/auth/2fa/requirement', { jar: adminJar });
        assert.equal(state.response.status, 200, JSON.stringify(state.payload));
        assert.deepEqual(state.payload, { required: true, methodsAvailable: false, enforced: false });
        const unavailable = await setRequirement(baseUrl, adminJar, true, { password: passwords.Admin });
        assert.equal(unavailable.response.status, 409);
        assert.equal(unavailable.payload.code, 'MFA_METHODS_UNAVAILABLE');
    } catch (error) {
        if (server) console.error(server.getOutput());
        throw error;
    } finally {
        if (server) await stopServer(server.child);
        await fs.rm(dataDirectory, { recursive: true, force: true });
    }
}

async function testAccessPolicy() {
    // Loading the service loads the database module; keep it away from real data.
    const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-mfa-policy-'));
    process.env.NODECAST_DATA_DIR = dataDirectory;
    const { accessPolicy, ENROLLMENT_ROUTES } = require('../server/services/mfaRequirement');
    const req = (method, baseUrl, routePath, mfaEnrollmentRequired = true) => ({
        method, baseUrl, path: routePath, user: { id: 1, mfaEnrollmentRequired }
    });
    // Only exact method and path pairs are exempt.
    for (const [method, route] of ENROLLMENT_ROUTES) {
        const split = route.lastIndexOf('/');
        assert.equal(accessPolicy(req(method, route.slice(0, split), route.slice(split))), null, `${method} ${route}`);
    }
    assert.equal(accessPolicy(req('DELETE', '/api/auth/passkeys', '/abc')).status, 403);
    assert.equal(accessPolicy(req('POST', '/api/auth/2fa', '/disable')).status, 403);
    assert.equal(accessPolicy(req('DELETE', '/api/auth/2fa', '/admin/2')).status, 403);
    assert.equal(accessPolicy(req('GET', '/api/auth/2fa', '/requirement')).body.code, 'MFA_ENROLLMENT_REQUIRED');
    assert.equal(accessPolicy(req('GET', '/api/settings', '/', false)), null);
    assert.equal(accessPolicy({ method: 'GET', baseUrl: '/api/settings', path: '/', user: { id: 1 } }), null);

    // A storage error while reading the setting must not be read as "not
    // required": the check fails instead, so the request is refused.
    const mfaOnboarding = require('../server/services/mfaOnboarding');
    const { isEnrollmentRequired, describe } = require('../server/services/mfaRequirement');
    const originalCanAdd = mfaOnboarding.canAddSecondFactor;
    const originalReadFile = fs.readFile;
    mfaOnboarding.canAddSecondFactor = () => true;
    try {
        await fs.writeFile(path.join(dataDirectory, 'db.json'), JSON.stringify({ settings: { requireLocalMfa: true }, users: [] }));
        const localUser = { id: 1, username: 'Local', passwordHash: 'hash' };
        assert.equal(await isEnrollmentRequired(localUser), true);
        const failNextRead = () => {
            fs.readFile = async (file, ...rest) => {
                if (String(file).endsWith('db.json')) {
                    fs.readFile = originalReadFile;
                    throw Object.assign(new Error('Synthetic read failure'), { code: 'EIO' });
                }
                return originalReadFile(file, ...rest);
            };
        };
        failNextRead();
        await assert.rejects(isEnrollmentRequired(localUser), /Synthetic read failure/);
        failNextRead();
        await assert.rejects(describe(), /Synthetic read failure/);
        assert.equal(await isEnrollmentRequired(localUser), true, 'The requirement applies again once the file can be read.');
        assert.equal(await isEnrollmentRequired({ ...localUser, oidcId: 'linked' }), true, 'Linked accounts are covered for password sign-ins.');
        assert.equal(await isEnrollmentRequired({ ...localUser, oidcId: 'linked' }, { signInMethod: 'sso' }), false);

        // The administrator role is checked again inside the queued update.
        const db = require('../server/db');
        const actor = role => ({ id: 1, username: 'Actor', role, passwordHash: 'hash', authEpoch: 0 });
        await fs.writeFile(path.join(dataDirectory, 'db.json'), JSON.stringify({ settings: { requireLocalMfa: true }, users: [actor('viewer')] }));
        await assert.rejects(db.settings.setLocalMfaRequired(false, { actorId: 1, actorAuthEpoch: 0 }), { code: 'ADMIN_REQUIRED', statusCode: 403 });
        assert.equal((await readDatabase(dataDirectory)).settings.requireLocalMfa, true);
        await fs.writeFile(path.join(dataDirectory, 'db.json'), JSON.stringify({ settings: { requireLocalMfa: true }, users: [actor('admin')] }));
        assert.deepEqual(await db.settings.setLocalMfaRequired(false, { actorId: 1, actorAuthEpoch: 0 }), { required: false });
    } finally {
        fs.readFile = originalReadFile;
        mfaOnboarding.canAddSecondFactor = originalCanAdd;
    }
    await fs.rm(dataDirectory, { recursive: true, force: true });
}

async function run() {
    const secrets = {
        jwt: crypto.randomBytes(48).toString('hex'),
        session: crypto.randomBytes(48).toString('hex'),
        totp: crypto.randomBytes(48).toString('hex')
    };
    await testAccessPolicy();
    await testRequirement(secrets);
    console.log('MFA requirement test passed.');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
