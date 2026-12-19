const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { testProductionFirstAdmin, testProductionUserRoutes } = require('./helpers/productionUserRoutes');

test('Administrator preservation and live account management', { timeout: 90000 }, async context => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-user-management-'));
    process.env.NODECAST_DATA_DIR = directory;
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
    process.env.SESSION_SECRET = crypto.randomBytes(48).toString('hex');
    for (const key of ['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_AUTH_URL',
        'OIDC_TOKEN_URL', 'OIDC_USERINFO_URL', 'DISABLE_LOCAL_AUTH', 'OIDC_AUTO_REDIRECT']) {
        process.env[key] = '';
    }
    const db = require('../server/db');
    let server;
    async function seed() {
        await db.mutateDb(data => { data.users = []; });
        return Promise.all(['FirstAdmin', 'SecondAdmin'].map(username =>
            db.users.create({ username, role: 'admin' })));
    }
    async function assertOneAdmin() {
        const persisted = JSON.parse(await fs.readFile(path.join(directory, 'db.json'), 'utf8'));
        assert.equal(persisted.users.filter(user => user.role === 'admin').length, 1);
    }
    function assertConflict(results) {
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        const rejected = results.filter(result => result.status === 'rejected');
        assert.equal(rejected.length, 1);
        assert.equal(rejected[0].reason.code, 'LAST_ADMIN');
    }
    try {
        await context.test('first administrator creation checks the queued account snapshot', async () => {
            const candidates = Array.from({ length: 8 }, (_, index) => ({
                username: `FirstAdmin${index}`, passwordHash: crypto.randomBytes(32).toString('hex'), role: 'viewer'
            }));
            const results = await Promise.all(candidates.map(candidate => db.users.createFirstAdmin(candidate)));
            const created = results.filter(Boolean);
            assert.equal(created.length, 1);
            assert.equal(created[0].role, 'admin', 'First-run setup always creates an administrator');
            assert.equal(Object.hasOwn(created[0], 'passwordHash'), false);
            const persisted = JSON.parse(await fs.readFile(path.join(directory, 'db.json'), 'utf8'));
            assert.equal(persisted.users.length, 1);
            assert.equal(persisted.users[0].id, created[0].id);
            assert.equal(persisted.users[0].passwordHash,
                candidates.find(candidate => candidate.username === created[0].username).passwordHash);
            const before = await fs.readFile(path.join(directory, 'db.json'), 'utf8');
            assert.equal(await db.users.createFirstAdmin(candidates[1]), null);
            assert.equal(await fs.readFile(path.join(directory, 'db.json'), 'utf8'), before,
                'Rejected setup must not write or consume another account ID');
            await db.mutateDb(data => { data.users = []; });
            await db.users.create({ username: 'ExistingViewer', role: 'viewer' });
            assert.equal(await db.users.createFirstAdmin(candidates[0]), null,
                'Any existing account, not just an administrator, completes setup');
        });

        await context.test('database races and rejected updates preserve an administrator', async () => {
            let admins = await seed();
            assertConflict(await Promise.allSettled(admins.map(user => db.users.update(user.id, { role: 'viewer' }))));
            await assertOneAdmin();
            admins = await seed();
            assertConflict(await Promise.allSettled(admins.map(user => db.users.delete(user.id))));
            await assertOneAdmin();
            for (const deleteFirst of [false, true]) {
                admins = await seed();
                const operations = [() => db.users.update(admins[0].id, { role: 'viewer' }),
                    () => db.users.delete(admins[1].id)];
                if (deleteFirst) operations.reverse();
                assertConflict(await Promise.allSettled(operations.map(operation => operation())));
                await assertOneAdmin();
            }

            // Rejected compound updates must not partially change other fields.
            const remaining = (await db.users.getAll()).find(user => user.role === 'admin');
            const before = await fs.readFile(path.join(directory, 'db.json'), 'utf8');
            await assert.rejects(db.users.update(remaining.id, { role: 'viewer', username: 'MustNotPersist' }),
                error => error.code === 'LAST_ADMIN');
            assert.equal(await fs.readFile(path.join(directory, 'db.json'), 'utf8'), before);
            await db.users.update(remaining.id, { username: 'RenamedAdmin', role: 'admin' });
            const viewer = await db.users.create({ username: 'SequentialViewer', role: 'viewer' });
            await db.users.update(viewer.id, { role: 'admin' });
            await db.users.update(remaining.id, { role: 'viewer' });
            await db.users.delete(remaining.id);
            await assertOneAdmin();
        });

        const express = require('express');
        const auth = require('../server/auth');
        const app = express();
        app.use(express.json());
        app.use(auth.passport.initialize());
        app.use('/api/auth', require('../server/routes/auth'));
        // Match the live route; production does not mount the legacy /api/users
        // router. Bearer requests need no synthetic cookie-session middleware.
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
        const base = `http://127.0.0.1:${server.address().port}`;
        async function request(route, method, user, body) {
            const response = await fetch(`${base}${route}`, {
                method, headers: {
                    ...(user ? { Authorization: `Bearer ${auth.generateToken(user)}` } : {}),
                    'Content-Type': 'application/json'
                }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000)
            });
            assert.equal(response.headers.get('set-cookie'), null, 'Bearer-only test routes must not issue cookies');
            const text = await response.text();
            return { status: response.status, body: response.headers.get('content-type')?.includes('application/json')
                ? JSON.parse(text) : { error: text } };
        }
        // Gate only the tested mutation calls after real authorization. This
        // deterministically overlaps requests without sleeps or auth bypasses.
        async function race(calls, methods) {
            let arrivals = 0;
            let release;
            let fail;
            const gate = new Promise((resolve, reject) => { release = resolve; fail = reject; });
            const timeout = setTimeout(() => fail(new Error('Requests did not reach mutation gate')), 5000);
            const originals = methods.map(([object, key]) => [object, key, object[key]]);
            for (const [object, key, original] of originals) {
                object[key] = async (...args) => {
                    if (++arrivals === calls.length) release();
                    await gate;
                    return original(...args);
                };
            }
            try {
                const results = await Promise.all(calls.map(call => call()));
                assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
                assert.match(results.find(result => result.status === 400).body.error, /last admin/i);
                await assertOneAdmin();
            } finally {
                clearTimeout(timeout);
                for (const [object, key, original] of originals) object[key] = original;
            }
        }

        await context.test('live routes preserve an administrator under concurrent mutations', async () => {
            let admins = await seed();
            await race(admins.map(user => () => request(`/api/auth/users/${user.id}`, 'PUT', user, { role: 'viewer' })),
                [[db.users, 'update']]);
            for (const deleteFirst of [false, true]) {
                admins = await seed();
                const calls = [
                    () => request(`/api/auth/users/${admins[0].id}`, 'PUT', admins[0], { role: 'viewer' }),
                    () => request(`/api/auth/users/${admins[1].id}`, 'DELETE', admins[0])
                ];
                if (deleteFirst) calls.reverse();
                await race(calls, [[db.users, 'update'], [db.users, 'delete']]);
            }
            admins = await seed();
            await race([
                () => request(`/api/auth/users/${admins[1].id}`, 'DELETE', admins[0]),
                () => request(`/api/auth/users/${admins[0].id}`, 'DELETE', admins[1])
            ], [[db.users, 'delete']]);
        });

        await context.test('live routes enforce permissions, stored roles and password-change state', async () => {
            const admins = await seed();
            assert.equal((await request(`/api/auth/users/${admins[0].id}`, 'DELETE', admins[0])).status, 400);
            const ordinary = await db.users.create({ username: 'OrdinaryViewer', role: 'viewer' });
            for (const prefix of ['/api/auth/users']) {
                assert.equal((await request(`${prefix}/${admins[0].id}`, 'DELETE', admins[0])).status, 400);
                assert.equal((await request(`${prefix}/${admins[0].id}`, 'PUT', null, { role: 'viewer' })).status, 401);
                assert.equal((await request(`${prefix}/${admins[0].id}`, 'PUT', ordinary, { role: 'viewer' })).status, 403);
                assert.equal((await request(`${prefix}/${admins[0].id}`, 'DELETE', ordinary)).status, 403);
                assert.equal((await request(`${prefix}/${admins[0].id}`, 'PUT', admins[1], { role: 'invalid' })).status, 400);
            }
            assert.equal((await request(`/api/auth/users/${ordinary.id}`, 'PUT', admins[0], { username: 'EditedViewer' })).status, 200);
            // Replacing a password through the live route voids steps that the
            // previous password authorized; other edits leave them valid.
            const epoch = async () => db.userSecurity.authEpoch(await db.users.getById(ordinary.id));
            for (const prefix of ['/api/auth/users']) {
                const before = await epoch();
                assert.equal((await request(`${prefix}/${ordinary.id}`, 'PUT', admins[0], { username: `Edited${prefix.length}` })).status, 200);
                assert.equal(await epoch(), before, 'A username change must not void pending security steps.');
                assert.equal((await request(`${prefix}/${ordinary.id}`, 'PUT', admins[0], { password: crypto.randomBytes(24).toString('hex') })).status, 200);
                assert.equal(await epoch(), before + 1, `${prefix} must advance the security epoch when the password changes.`);
            }
            assert.equal((await request(`/api/auth/users/${ordinary.id}`, 'DELETE', admins[0])).status, 200);
            // A route check must use current stored roles rather than JWT roles.
            await db.users.update(admins[1].id, { role: 'viewer' });
            assert.equal((await request(`/api/auth/users/${admins[0].id}`, 'PUT', admins[1], { role: 'viewer' })).status, 403);
            assert.equal((await request(`/api/auth/users/${admins[0].id}`, 'PUT', admins[0], { role: 'viewer' })).status, 400);
        });

        await context.test('administrator state survives reloading the data store', async () => {
            delete require.cache[require.resolve('../server/db')];
            const restarted = require('../server/db');
            assert.equal((await restarted.users.getAll()).filter(user => user.role === 'admin').length, 1);
        });
        await context.test('production mounts account CRUD on /api/auth/users',
            child => testProductionUserRoutes(child, directory));
        await context.test('production first-run setup accepts exactly one concurrent request',
            child => testProductionFirstAdmin(child, path.join(directory, 'first-run')));
    } finally {
        if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
