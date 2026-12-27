#!/usr/bin/env node
/**
 * End-to-end tests for the single sign-on callback against a controlled
 * OpenID Connect provider: successful sign-in, rejected authentication,
 * provider errors and the hand-off to a second factor. Each case also checks
 * the administrator sign-in log.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const OTPAuth = require('otpauth');
const {
    CLIENT_ID,
    CLIENT_SECRET,
    CookieJar,
    authCookie,
    beginSso,
    callback,
    request,
    startProvider,
    startServer,
    stopServer
} = require('./helpers/oidcTestHarness');

function totp(secret) {
    return new OTPAuth.TOTP({
        algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret)
    }).generate();
}

function assertSsoFailedRedirect(result) {
    assert.equal(result.response.status, 302);
    assert.equal(result.response.headers.get('location'), '/login.html?error=SSO+Failed');
}

function sessionClaims(jar) {
    return jwt.decode(decodeURIComponent(jar.cookies.get(authCookie(jar))));
}

async function readLog(baseUrl, jar) {
    const result = await request(`${baseUrl}/api/auth-log?pageSize=100`, { jar });
    assert.equal(result.response.status, 200, JSON.stringify(result.payload));
    return result.payload.entries;
}

async function run() {
    const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-oidc-callback-'));
    const secrets = {
        jwt: crypto.randomBytes(48).toString('hex'),
        session: crypto.randomBytes(48).toString('hex'),
        totp: crypto.randomBytes(48).toString('hex')
    };
    const adminPassword = `Admin-${crypto.randomBytes(8).toString('hex')}`;
    const provider = await startProvider();
    let server;

    try {
        // Without a provider configuration the callback is unavailable.
        server = await startServer(dataDirectory, secrets, null);
        const admin = new CookieJar();
        const setup = await request(`${server.baseUrl}/api/auth/setup`, {
            method: 'POST', jar: admin,
            body: { username: 'admin', password: adminPassword, passwordConfirmation: adminPassword }
        });
        assert.equal(setup.response.status, 201);
        const unavailable = await request(`${server.baseUrl}/api/auth/oidc/callback?code=x&state=y`);
        assert.equal(unavailable.response.status, 503);
        assert.equal(authCookie(unavailable.jar), undefined);

        // Enrol TOTP on the local administrator, who is later linked to the provider.
        const enroll = await request(`${server.baseUrl}/api/auth/2fa/enroll`, {
            method: 'POST', jar: admin, body: { password: adminPassword }
        });
        assert.equal(enroll.response.status, 200);
        const totpSecret = enroll.payload.manualSecret;
        const confirmed = await request(`${server.baseUrl}/api/auth/2fa/confirm`, {
            method: 'POST', jar: admin, body: { code: totp(totpSecret) }
        });
        assert.equal(confirmed.response.status, 200);
        const recoveryCode = confirmed.payload.recoveryCodes[0];
        await stopServer(server.child);

        // Link the administrator to a provider subject, as an existing SSO account would be.
        const dbPath = path.join(dataDirectory, 'db.json');
        const stored = JSON.parse(await fs.readFile(dbPath, 'utf8'));
        stored.users.find(user => user.username === 'admin').oidcId = 'subject-admin';
        await fs.writeFile(dbPath, JSON.stringify(stored, null, 2));

        server = await startServer(dataDirectory, secrets, provider);
        const { baseUrl } = server;

        // 1. Successful sign-in provisions the account and signs it in.
        {
            const { jar, state } = await beginSso(baseUrl, provider.issuer);
            const code = provider.issueCode('subject-viewer', { email: 'viewer@example.test', preferred_username: 'viewer' });
            const done = await callback(baseUrl, jar, { code, state });
            assert.equal(done.response.status, 302);
            assert.equal(done.response.headers.get('location'), '/');
            assert.ok(authCookie(jar), 'A successful sign-in sets the authentication cookie.');
            assert.equal(sessionClaims(jar).signIn, 'sso', 'The session records that it came through SSO.');
            const me = await request(`${baseUrl}/api/auth/me`, { jar });
            assert.equal(me.response.status, 200);
            assert.equal(me.payload.role, 'viewer');
            const tokenRequest = provider.tokenRequests.at(-1);
            assert.equal(tokenRequest.code, code);
            assert.equal(tokenRequest.redirect_uri, `${baseUrl}/api/auth/oidc/callback`);

            // The state is single-use: replaying the callback is rejected.
            const replay = await callback(baseUrl, new CookieJar(), { code, state });
            assertSsoFailedRedirect(replay);
        }

        // 2. Rejected authentication.
        {
            // The user declines at the provider.
            const declined = await beginSso(baseUrl, provider.issuer);
            const denied = await callback(baseUrl, declined.jar, {
                error: 'access_denied', error_description: 'The user declined.', state: declined.state
            });
            assertSsoFailedRedirect(denied);
            assert.equal(authCookie(declined.jar), undefined);

            // A forged state value.
            const forged = await beginSso(baseUrl, provider.issuer);
            const forgedResult = await callback(baseUrl, forged.jar, {
                code: provider.issueCode('subject-viewer'), state: `${forged.state}x`
            });
            assertSsoFailedRedirect(forgedResult);
            assert.equal(authCookie(forged.jar), undefined);

            // An ID token for another client.
            const otherClient = await beginSso(baseUrl, provider.issuer);
            const wrongAudience = await callback(baseUrl, otherClient.jar, {
                code: provider.issueCode('subject-viewer', {}, { aud: 'another-client' }), state: otherClient.state
            });
            assertSsoFailedRedirect(wrongAudience);
            assert.equal(authCookie(otherClient.jar), undefined);

            // An expired ID token.
            const expired = await beginSso(baseUrl, provider.issuer);
            const expiredResult = await callback(baseUrl, expired.jar, {
                code: provider.issueCode('subject-viewer', {}, { exp: Math.floor(Date.now() / 1000) - 60 }), state: expired.state
            });
            assertSsoFailedRedirect(expiredResult);
            assert.equal(authCookie(expired.jar), undefined);
        }

        // 3. Provider errors.
        {
            // The provider reports an error on the authorization response.
            const authorizeError = await beginSso(baseUrl, provider.issuer);
            const errored = await callback(baseUrl, authorizeError.jar, {
                error: 'server_error', error_description: 'Provider failure', state: authorizeError.state
            });
            assert.ok(errored.response.status >= 500, `Expected a server error, received ${errored.response.status}.`);
            assert.equal(authCookie(authorizeError.jar), undefined);

            // The token endpoint fails.
            provider.failTokenRequests(500, { error: 'temporarily_unavailable' });
            const tokenError = await beginSso(baseUrl, provider.issuer);
            const tokenResult = await callback(baseUrl, tokenError.jar, {
                code: provider.issueCode('subject-viewer'), state: tokenError.state
            });
            provider.restoreTokenRequests();
            assert.ok(tokenResult.response.status >= 500, `Expected a server error, received ${tokenResult.response.status}.`);
            assert.equal(authCookie(tokenError.jar), undefined);

            // The token endpoint rejects the authorization code.
            const badGrant = await beginSso(baseUrl, provider.issuer);
            const badGrantResult = await callback(baseUrl, badGrant.jar, { code: 'unknown-code', state: badGrant.state });
            assert.notEqual(badGrantResult.response.headers.get('location'), '/');
            assert.equal(authCookie(badGrant.jar), undefined);
        }

        // 4. A linked account with TOTP is handed to the second factor.
        let totpFlowId;
        let recoveryFlowId;
        {
            const { jar, state } = await beginSso(baseUrl, provider.issuer);
            const handoff = await callback(baseUrl, jar, { code: provider.issueCode('subject-admin'), state });
            assert.equal(handoff.response.status, 302);
            assert.equal(handoff.response.headers.get('location'), '/login.html');
            assert.equal(authCookie(jar), undefined, 'No session is issued before the second factor.');
            const pending = await request(`${baseUrl}/api/auth/2fa/challenge`, { jar });
            assert.deepEqual(pending.payload, { required: true, methods: ['totp', 'recovery'] },
                'The session holds a second-factor challenge.');
            assert.equal((await request(`${baseUrl}/api/auth/me`, { jar })).response.status, 401);

            // Wait for the next TOTP step so the code is not a replay of the enrolment code.
            await new Promise(resolve => setTimeout(resolve, 30500 - (Date.now() % 30000)));
            const wrong = await request(`${baseUrl}/api/auth/2fa/verify`, {
                method: 'POST', jar, body: { credentialType: 'totp', credential: '000000' }
            });
            assert.equal(wrong.response.status, 401);
            const verified = await request(`${baseUrl}/api/auth/2fa/verify`, {
                method: 'POST', jar, body: { credentialType: 'totp', credential: totp(totpSecret) }
            });
            assert.equal(verified.response.status, 200);
            assert.ok(authCookie(jar), 'The second factor completes the sign-in.');
            assert.equal(sessionClaims(jar).signIn, 'sso', 'The second factor keeps the SSO sign-in method.');
            const me = await request(`${baseUrl}/api/auth/me`, { jar });
            assert.equal(me.payload.username, 'admin');

            // The same hand-off completed with a recovery code.
            const recovery = await beginSso(baseUrl, provider.issuer);
            const recoveryHandoff = await callback(baseUrl, recovery.jar, {
                code: provider.issueCode('subject-admin'), state: recovery.state
            });
            assert.equal(recoveryHandoff.response.headers.get('location'), '/login.html');
            const recovered = await request(`${baseUrl}/api/auth/2fa/verify`, {
                method: 'POST', jar: recovery.jar, body: { credentialType: 'recovery', credential: recoveryCode }
            });
            assert.equal(recovered.response.status, 200);

            // Normal shutdown persists grouped counts without waiting for another callback.
            await stopServer(server.child);
            server = await startServer(dataDirectory, secrets, provider);
            const entries = await readLog(server.baseUrl, jar);
            const sso = entries.filter(entry => entry.method?.startsWith('sso'));
            const required = sso.filter(entry => entry.outcome === 'mfa_required');
            assert.equal(required.length, 2);
            [recoveryFlowId, totpFlowId] = required.map(entry => entry.flowId);
            assert.match(totpFlowId, /^[0-9a-f-]{36}$/);
            assert.notEqual(totpFlowId, recoveryFlowId);
            assert.deepEqual(
                entries.filter(entry => entry.flowId === totpFlowId)
                    .map(entry => [entry.outcome, entry.method, entry.reason, entry.username]).reverse(),
                [
                    ['mfa_required', 'sso', null, 'admin'],
                    ['failure', 'sso+totp', 'invalid_mfa_code', 'admin'],
                    ['success', 'sso+totp', null, 'admin']
                ]
            );
            assert.deepEqual(
                entries.filter(entry => entry.flowId === recoveryFlowId)
                    .map(entry => [entry.outcome, entry.method]).reverse(),
                [['mfa_required', 'sso'], ['success', 'sso+recovery_code']]
            );

            const viewerSuccess = sso.filter(entry => entry.outcome === 'success' && entry.method === 'sso');
            assert.equal(viewerSuccess.length, 1, 'Only the direct sign-in succeeds without a second factor.');
            assert.equal(viewerSuccess[0].username, 'viewer');
            assert.equal(viewerSuccess[0].reason, null);

            const failures = sso.filter(entry => entry.outcome === 'failure' && entry.method === 'sso');
            const groupedReasons = entries.filter(entry => entry.event === 'failure_summary' && entry.retentionGroup === 'ordinary')
                .flatMap(entry => Object.entries(entry.reasonCounts).flatMap(([reason, count]) => Array(count).fill(reason)));
            const reasons = [...failures.map(entry => entry.reason), ...groupedReasons].sort();
            assert.deepEqual(reasons, [
                'server_error', 'server_error', 'server_error',
                'sso_failed', 'sso_failed', 'sso_failed', 'sso_failed', 'sso_failed',
                // The callback without a provider configuration (first server run).
                'sso_unavailable'
            ].sort(), `Unexpected failure reasons: ${reasons.join(', ')}`);

            // Provider secrets and codes never reach the log.
            const serialized = JSON.stringify(entries);
            for (const value of [CLIENT_SECRET, recoveryCode, ...provider.tokenRequests.map(item => item.code)]) {
                assert.equal(serialized.includes(value), false, 'The sign-in log must not contain secrets.');
            }
        }
    } finally {
        await stopServer(server?.child);
        await provider.close();
        await fs.rm(dataDirectory, { recursive: true, force: true }).catch(() => {});
    }
    console.log('OIDC callback tests passed.');
}

run().catch(error => {
    console.error(error);
    process.exit(1);
});
