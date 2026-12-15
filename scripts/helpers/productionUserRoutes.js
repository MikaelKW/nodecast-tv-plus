const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

async function waitForClose(server, timeoutMs) {
    let timeout;
    try {
        await Promise.race([server.closedPromise, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Test server did not stop')), timeoutMs);
        })]);
    } finally { clearTimeout(timeout); }
}

async function stopServer(server) {
    if (server.closed) return;
    // The close listener is registered at spawn time, before either signal.
    // Windows may terminate a child immediately on SIGTERM.
    server.child.kill('SIGTERM');
    try { await waitForClose(server, 5000); }
    catch {
        if (!server.closed) server.child.kill('SIGKILL');
        await waitForClose(server, 5000);
    }
}

async function startServer(context, directory) {
    const port = await freePort();
    const server = { base: `http://127.0.0.1:${port}`, closed: false, spawnError: null };
    server.child = spawn(process.execPath, ['server/index.js'], {
        cwd: path.resolve(__dirname, '../..'),
        env: {
            ...process.env, PORT: String(port),
            NODECAST_DATA_DIR: path.join(directory, 'production-data'),
            NODECAST_CACHE_DIR: path.join(directory, 'production-cache'),
            NODECAST_DISABLE_BACKGROUND_JOBS: 'true',
            NODECAST_BASE_PATH: '', APP_ORIGIN: '', TRUST_PROXY: 'false',
            JWT_SECRET: crypto.randomBytes(48).toString('hex'),
            SESSION_SECRET: crypto.randomBytes(48).toString('hex')
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    server.closedPromise = new Promise(resolve => server.child.once('close', () => {
        server.closed = true;
        resolve();
    }));
    server.child.once('error', error => { server.spawnError = error; });
    server.child.stdout.resume();
    server.child.stderr.resume();
    context.after(() => stopServer(server));
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        assert.equal(server.spawnError, null, 'Production test server must start');
        assert.equal(server.closed, false, 'Production test server exited before readiness');
        try {
            const response = await fetch(`${server.base}/api/startup`, { signal: AbortSignal.timeout(1000) });
            if (response.ok && ['ready', 'degraded'].includes((await response.json()).state)) return server;
        } catch { /* The listener may not be available yet. */ }
        await sleep(100);
    }
    throw new Error('Production test server did not become ready');
}

async function request(server, route, method = 'GET', jar = new CookieJar(), body) {
    const response = await fetch(`${server.base}${route}`, {
        method, headers: { 'Content-Type': 'application/json', Origin: server.base, Cookie: jar.header() },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual', signal: AbortSignal.timeout(10000)
    });
    jar.absorb(response);
    const text = await response.text();
    return { status: response.status, body: response.headers.get('content-type')?.includes('application/json')
        ? JSON.parse(text) : null };
}

function assertPublicUser(user) {
    assert.equal(typeof user.id, 'number');
    assert.equal(typeof user.username, 'string');
    for (const key of ['passwordHash', 'totp', 'passkeys', 'recoveryCodes', 'mfaRecoveryCodes']) {
        assert.equal(Object.hasOwn(user, key), false, `User responses must omit ${key}`);
    }
}

async function testProductionUserRoutes(context, directory) {
    const server = await startServer(context, directory);
    const adminJar = new CookieJar();
    const adminPassword = crypto.randomBytes(24).toString('hex');
    const setup = await request(server, '/api/auth/setup', 'POST', adminJar,
        { username: 'ProductionAdmin', password: adminPassword, passwordConfirmation: adminPassword });
    assert.equal(setup.status, 201);
    assertPublicUser(setup.body.user);
    const password = crypto.randomBytes(24).toString('hex');
    const body = { username: 'ProductionViewer', role: 'viewer', password, passwordConfirmation: password };
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        const route = `/api/auth/users${['PUT', 'DELETE'].includes(method) ? '/999' : ''}`;
        assert.equal((await request(server, route, method, undefined, method === 'GET' ? undefined : body)).status, 401);
    }
    const created = await request(server, '/api/auth/users', 'POST', adminJar, body);
    assert.equal(created.status, 201);
    assertPublicUser(created.body);
    const userId = created.body.id;
    const listed = await request(server, '/api/auth/users', 'GET', adminJar);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, 2);
    listed.body.forEach(assertPublicUser);
    const legacy = await request(server, '/api/users', 'GET', adminJar);
    assert.equal(Array.isArray(legacy.body), false, 'The legacy path must not provide a second account list');
    const viewerJar = new CookieJar();
    assert.equal((await request(server, '/api/auth/login', 'POST', viewerJar,
        { username: body.username, password })).status, 200);
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        const route = `/api/auth/users${['PUT', 'DELETE'].includes(method) ? `/${userId}` : ''}`;
        assert.equal((await request(server, route, method, viewerJar, method === 'GET' ? undefined : body)).status, 403);
    }
    const edited = await request(server, `/api/auth/users/${userId}`, 'PUT', adminJar,
        { username: 'RenamedProductionViewer' });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.username, 'RenamedProductionViewer');
    assertPublicUser(edited.body);
    assert.equal((await request(server, `/api/auth/users/${userId}`, 'DELETE', adminJar)).status, 200);
    const remaining = await request(server, '/api/auth/users', 'GET', adminJar);
    assert.equal(remaining.status, 200);
    assert.equal(remaining.body.length, 1);
    assert.equal(remaining.body[0].role, 'admin');
}

async function testProductionFirstAdmin(context, directory) {
    const server = await startServer(context, directory);
    const setupRequired = () => request(server, '/api/auth/setup-required');
    assert.deepEqual(await setupRequired(), { status: 200, body: { setupRequired: true } });
    const candidates = Array.from({ length: 8 }, (_, index) => ({
        username: `SetupAdmin${index}`, password: crypto.randomBytes(24).toString('hex'), jar: new CookieJar()
    }));
    const results = await Promise.all(candidates.map(candidate => request(server, '/api/auth/setup', 'POST',
        candidate.jar, { username: candidate.username, password: candidate.password,
            passwordConfirmation: candidate.password })));
    const winners = results.map((response, index) => ({ response, candidate: candidates[index] }))
        .filter(result => result.response.status === 201);
    assert.equal(winners.length, 1, 'Exactly one concurrent setup request must succeed');
    const winner = winners[0];
    assertPublicUser(winner.response.body.user);
    assert.equal(winner.response.body.user.role, 'admin');
    assert.notEqual(winner.candidate.jar.header(), '', 'Successful setup signs the administrator in');
    results.forEach((response, index) => {
        if (response.status === 201) return;
        assert.deepEqual(response, { status: 400, body: { error: 'Setup already completed' } });
        assert.equal(candidates[index].jar.header(), '', 'Rejected setup must not create a session');
    });
    const filename = path.join(directory, 'production-data', 'db.json');
    const persisted = JSON.parse(await fs.readFile(filename, 'utf8'));
    assert.equal(persisted.users.length, 1);
    assert.equal(persisted.users[0].id, winner.response.body.user.id);
    assert.equal(persisted.users[0].username, winner.candidate.username);
    assert.equal(persisted.users[0].role, 'admin');
    assert.deepEqual(await setupRequired(), { status: 200, body: { setupRequired: false } });
    const list = await request(server, '/api/auth/users', 'GET', winner.candidate.jar);
    assert.equal(list.status, 200, 'The setup session has administrator access');
    assert.equal(list.body.length, 1);
    list.body.forEach(assertPublicUser);
    await stopServer(server);
    const restarted = await startServer(context, directory);
    assert.deepEqual(await request(restarted, '/api/auth/setup-required'),
        { status: 200, body: { setupRequired: false } });
    assert.deepEqual(await request(restarted, '/api/auth/setup', 'POST', new CookieJar(),
        { username: 'LaterSetup', password: winner.candidate.password,
            passwordConfirmation: winner.candidate.password }),
    { status: 400, body: { error: 'Setup already completed' } });
    const jar = new CookieJar();
    const login = await request(restarted, '/api/auth/login', 'POST', jar,
        { username: winner.candidate.username, password: winner.candidate.password });
    assert.equal(login.status, 200, 'The winning password remains usable after restarting');
    assert.notEqual(jar.header(), '');
    assert.equal((await request(restarted, '/api/auth/users', 'GET', jar)).body.length, 1);
}

module.exports = { testProductionFirstAdmin, testProductionUserRoutes };
