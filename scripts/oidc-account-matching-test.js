#!/usr/bin/env node
/**
 * Single sign-on account matching against controlled OpenID Connect
 * providers. Accounts are matched by subject and issuer. An email address
 * links only to an account without a single sign-on link, and only when the
 * provider states that the address is verified. Administrators can remove a
 * link so that a person whose subject changed can reconnect.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
    CookieJar,
    authCookie,
    beginSso,
    callback,
    request,
    startProvider,
    startServer,
    stopServer
} = require('./helpers/oidcTestHarness');

const SHARED_EMAIL = 'shared@probe.test';

async function signIn(server, provider, subject, profile, claims = {}) {
    const { jar, state } = await beginSso(server.baseUrl, provider.issuer);
    const result = await callback(server.baseUrl, jar, { code: provider.issueCode(subject, profile, claims), state });
    if (!authCookie(jar)) return { status: result.response.status, me: null, jar };
    const me = await request(`${server.baseUrl}/api/auth/me`, { jar });
    assert.equal(me.response.status, 200);
    return { status: result.response.status, me: me.payload, jar };
}

async function storedUsers(dataDirectory) {
    return JSON.parse(await fs.readFile(path.join(dataDirectory, 'db.json'), 'utf8')).users;
}

async function run() {
    const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-oidc-matching-'));
    const secrets = {
        jwt: crypto.randomBytes(48).toString('hex'),
        session: crypto.randomBytes(48).toString('hex'),
        totp: crypto.randomBytes(48).toString('hex')
    };
    const adminPassword = `Admin-${crypto.randomBytes(8).toString('hex')}`;
    const provider = await startProvider();
    const otherProvider = await startProvider();
    let server;

    try {
        server = await startServer(dataDirectory, secrets, provider);
        const admin = new CookieJar();
        const setup = await request(`${server.baseUrl}/api/auth/setup`, {
            method: 'POST', jar: admin,
            body: { username: 'admin', password: adminPassword, passwordConfirmation: adminPassword }
        });
        assert.equal(setup.response.status, 201);

        // The original identity creates its account, which is then promoted.
        const original = await signIn(server, provider, 'sub-victim',
            { email: SHARED_EMAIL, preferred_username: 'victim' }, { email_verified: true });
        assert.equal(original.me?.username, 'victim');
        const victimId = original.me.id;
        const promoted = await request(`${server.baseUrl}/api/auth/users/${victimId}`, {
            method: 'PUT', jar: admin, body: { role: 'admin' }
        });
        assert.equal(promoted.response.status, 200);

        // A second identity with the same email never reaches the linked account,
        // whether the provider marks the email unverified, verified or says nothing.
        for (const [subject, claims] of [
            ['sub-attacker-unverified', { email_verified: false }],
            ['sub-attacker-unstated', {}],
            ['sub-attacker-verified', { email_verified: true }]
        ]) {
            const attempt = await signIn(server, provider, subject,
                { email: SHARED_EMAIL, preferred_username: subject }, claims);
            assert.ok(attempt.me, `${subject} receives its own account.`);
            assert.notEqual(attempt.me.id, victimId, `${subject} must not be signed in as the linked account.`);
            assert.equal(attempt.me.role, 'viewer', `${subject} is a new viewer.`);
        }

        let victim = (await storedUsers(dataDirectory)).find(user => user.id === victimId);
        assert.equal(victim.oidcId, 'sub-victim');
        assert.equal(victim.oidcIssuer, provider.issuer, 'The link records the issuer.');

        // The original identity keeps working.
        const again = await signIn(server, provider, 'sub-victim', { email: SHARED_EMAIL, preferred_username: 'victim' });
        assert.equal(again.me?.id, victimId);
        assert.equal(again.me.role, 'admin');

        // Overlapping first sign-ins for one new subject create one account.
        const parallel = await Promise.all([1, 2, 3].map(() => signIn(server, provider, 'sub-parallel',
            { email: 'parallel@probe.test', preferred_username: 'parallel' }, { email_verified: true })));
        assert.deepEqual(new Set(parallel.map(result => result.me?.id)).size, 1, 'All overlapping sign-ins reach one account.');
        assert.equal((await storedUsers(dataDirectory)).filter(user => user.oidcId === 'sub-parallel').length, 1);

        // Only administrators can remove a link.
        const viewerJar = (await signIn(server, provider, 'sub-attacker-unverified', { email: SHARED_EMAIL })).jar;
        const refused = await request(`${server.baseUrl}/api/auth/users/${victimId}/sso-link`, { method: 'DELETE', jar: viewerJar });
        assert.equal(refused.response.status, 403);
        assert.equal((await storedUsers(dataDirectory)).find(user => user.id === victimId).oidcId, 'sub-victim');
        const missing = await request(`${server.baseUrl}/api/auth/users/999999/sso-link`, { method: 'DELETE', jar: admin });
        assert.equal(missing.response.status, 404);

        // After an administrator removes the link, an unverified email still cannot
        // claim the account, and the next verified sign-in reconnects it.
        const unlinked = await request(`${server.baseUrl}/api/auth/users/${victimId}/sso-link`, { method: 'DELETE', jar: admin });
        assert.equal(unlinked.response.status, 200);
        assert.equal(unlinked.payload.unlinked, true);
        assert.equal(unlinked.payload.user.oidcId, null);
        const repeated = await request(`${server.baseUrl}/api/auth/users/${victimId}/sso-link`, { method: 'DELETE', jar: admin });
        assert.equal(repeated.payload.unlinked, false);

        const unverifiedReconnect = await signIn(server, provider, 'sub-victim-new',
            { email: SHARED_EMAIL, preferred_username: 'victim-unverified' }, { email_verified: false });
        assert.notEqual(unverifiedReconnect.me?.id, victimId);
        const reconnected = await signIn(server, provider, 'sub-victim-new-verified',
            { email: SHARED_EMAIL, preferred_username: 'victim-new' }, { email_verified: true });
        assert.equal(reconnected.me?.id, victimId, 'A verified email reconnects the unlinked account.');
        assert.equal(reconnected.me.role, 'admin');
        victim = (await storedUsers(dataDirectory)).find(user => user.id === victimId);
        assert.equal(victim.oidcId, 'sub-victim-new-verified');
        assert.equal(victim.oidcIssuer, provider.issuer);

        // The previous subject no longer reaches the account.
        const previous = await signIn(server, provider, 'sub-victim',
            { email: SHARED_EMAIL, preferred_username: 'victim-previous' }, { email_verified: true });
        assert.notEqual(previous.me?.id, victimId);

        // Two unlinked accounts with the same email are ambiguous: neither is claimed.
        const decoy = (await storedUsers(dataDirectory)).find(user => user.oidcId === 'sub-attacker-verified');
        for (const id of [victimId, decoy.id]) {
            const removed = await request(`${server.baseUrl}/api/auth/users/${id}/sso-link`, { method: 'DELETE', jar: admin });
            assert.equal(removed.payload.unlinked, true);
        }
        const ambiguous = await signIn(server, provider, 'sub-ambiguous',
            { email: SHARED_EMAIL, preferred_username: 'ambiguous' }, { email_verified: true });
        assert.ok(ambiguous.me);
        assert.ok(![victimId, decoy.id].includes(ambiguous.me.id), 'An ambiguous email links to no existing account.');

        // A link stored before issuers were recorded still signs in with its
        // subject and adopts the issuer.
        await stopServer(server.child);
        const stored = JSON.parse(await fs.readFile(path.join(dataDirectory, 'db.json'), 'utf8'));
        const record = stored.users.find(user => user.id === victimId);
        record.oidcId = 'sub-legacy';
        delete record.oidcIssuer;
        await fs.writeFile(path.join(dataDirectory, 'db.json'), JSON.stringify(stored, null, 2));
        server = await startServer(dataDirectory, secrets, provider);
        const legacy = await signIn(server, provider, 'sub-legacy', { preferred_username: 'victim' });
        assert.equal(legacy.me?.id, victimId, 'A link without a recorded issuer still signs in.');
        assert.equal((await storedUsers(dataDirectory)).find(user => user.id === victimId).oidcIssuer, provider.issuer,
            'The link adopts the issuer on that sign-in.');

        // A different provider issuing the same subject reaches a different account.
        await stopServer(server.child);
        server = await startServer(dataDirectory, secrets, otherProvider);
        const otherIssuer = await signIn(server, otherProvider, 'sub-legacy',
            { email: SHARED_EMAIL, preferred_username: 'other-provider' }, { email_verified: true });
        assert.ok(otherIssuer.me);
        assert.notEqual(otherIssuer.me.id, victimId, 'The same subject from another issuer is a different identity.');
        assert.equal(otherIssuer.me.role, 'viewer');
    } finally {
        await stopServer(server?.child);
        await provider.close();
        await otherProvider.close();
        await fs.rm(dataDirectory, { recursive: true, force: true }).catch(() => {});
    }
    console.log('OIDC account matching tests passed.');
}

run().catch(error => {
    console.error(error);
    process.exit(1);
});
