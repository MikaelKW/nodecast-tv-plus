const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { waitForApplicationReady } = require('./helpers/applicationReadiness');

const projectRoot = path.join(__dirname, '..');
const candidateImage = process.env.NODECAST_MIGRATION_CANDIDATE_IMAGE || 'nodecast-tv-plus:migration-test';
const expectedCandidateVersion = require('../package.json').version;
const baselineDockerfile = `FROM node:20-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
RUN mkdir -p /app/data /app/transcode-cache
EXPOSE 3000
CMD ["npm", "start"]
`;
const baselines = [
    ...require('./helpers/upstreamMigrationBaselines'),
    {
        // Upstream 2.2.8 added authenticator-app two-factor authentication;
        // this baseline checks that it is carried over.
        version: '2.2.8',
        image: 'nodecast-tv-upstream-migration-test:2.2.8',
        kind: 'upstream',
        context: 'https://github.com/technomancer702/nodecast-tv.git#aa9ca6d3543ac26a0e2cecfae3ac76b92cd2d6e7',
        twoFactor: true
    },
    {
        version: '2.6.2',
        image: 'ghcr.io/mikaelkw/nodecast-tv-plus:2.6.2',
        kind: 'plus'
    },
    {
        version: '2.7.0',
        image: 'ghcr.io/mikaelkw/nodecast-tv-plus:2.7.0',
        kind: 'plus'
    },
    {
        version: '2.7.1',
        image: 'ghcr.io/mikaelkw/nodecast-tv-plus:2.7.1',
        kind: 'plus'
    },
    {
        version: '2.7.2',
        image: 'ghcr.io/mikaelkw/nodecast-tv-plus:2.7.2',
        kind: 'plus'
    },
    {
        version: '2.8.0',
        // Pin the published multi-platform image index, not a mutable tag.
        image: 'ghcr.io/mikaelkw/nodecast-tv-plus@sha256:ed38397164f37e9f27a6bda12d46fc4672d765bb98ee98ff4114363581e70419',
        kind: 'plus',
        waitForStartup: true
    },
    {
        version: '2.8.1',
        // Pin the published multi-platform image index, not a mutable tag.
        image: 'ghcr.io/mikaelkw/nodecast-tv-plus@sha256:1eef6ffcb387e2c9cd3b4cd778b75f3d24e911edeca7637c33e61168247e4ca9',
        kind: 'plus',
        waitForStartup: true,
        hasManagedSessions: true,
        additionalSettings: {
            overlayDuration: 12,
            epgRefreshInterval: '48',
            automaticUpdateChecks: false,
            authLogRetentionDays: 365,
            navigation: { landingPage: 'live', visibleTabs: { movies: false } }
        }
    }
];

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function run(command, args, { stream = false, allowFailure = false, input, timeoutMs = 120000 } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: projectRoot,
            stdio: stream ? ['pipe', 'inherit', 'inherit'] : ['pipe', 'pipe', 'pipe'],
            windowsHide: true
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timeout = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);

        if (!stream) {
            child.stdout.on('data', chunk => { stdout += chunk.toString(); });
            child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        }

        child.once('error', error => {
            clearTimeout(timeout);
            reject(error);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
        child.once('exit', code => {
            clearTimeout(timeout);
            if (timedOut) {
                reject(new Error(`${command} timed out after ${timeoutMs}ms.`));
                return;
            }
            const result = { code, stdout: stdout.trim(), stderr: stderr.trim() };
            if (code === 0 || allowFailure) return resolve(result);
            reject(new Error(`${command} exited with code ${code}${stderr ? `: ${stderr}` : ''}`));
        });
    });
}

const docker = (args, options) => run('docker', args, options);

async function dockerObjectExists(type, name) {
    const result = await docker([type, 'inspect', name], { allowFailure: true });
    return result.code === 0;
}

async function removePreparedImage(image) {
    if (!(await dockerObjectExists('image', image))) return;

    const result = await docker(['image', 'rm', image], { allowFailure: true });
    if (result.code !== 0) {
        console.warn(`Keeping prepared migration image ${image}; another local container may still reference it.`);
    }
}

async function ensureCandidateImage() {
    if (await dockerObjectExists('image', candidateImage)) return false;
    console.log(`Building migration candidate image ${candidateImage}...`);
    await docker(['build', '-t', candidateImage, '.'], { stream: true });
    return true;
}

async function prepareBaseline(baseline) {
    if (await dockerObjectExists('image', baseline.image)) {
        console.log(`Using existing ${baseline.kind} ${baseline.version} migration baseline image...`);
        return false;
    }

    if (baseline.context) {
        console.log(`Building lightweight upstream ${baseline.version} baseline from its pinned commit...`);
        await docker(['build', '-t', baseline.image, '-f', '-', baseline.context], {
            stream: true,
            input: baselineDockerfile,
            timeoutMs: 300000
        });
        return true;
    }

    console.log(`Pulling published Plus ${baseline.version} migration baseline...`);
    await docker(['pull', baseline.image], { stream: true, timeoutMs: 300000 });
    return true;
}

async function request(baseUrl, pathname, { method = 'GET', body, token, cookie } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cookie) headers.Cookie = cookie;

    const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000)
    });
    const text = await response.text();
    let payload = null;
    if (text) {
        try {
            payload = JSON.parse(text);
        } catch {
            payload = text;
        }
    }

    if (!response.ok) {
        const message = typeof payload === 'object' && payload?.error
            ? payload.error
            : `HTTP ${response.status}`;
        throw new Error(`${method} ${pathname} failed: ${message}`);
    }

    return { payload, headers: response.headers, status: response.status };
}

async function waitForVersion(baseUrl, expectedVersion, timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
        try {
            const response = await request(baseUrl, '/api/version');
            if (response.payload?.version === expectedVersion) return;
            lastError = new Error(`received version ${response.payload?.version || 'unknown'}`);
        } catch (error) {
            lastError = error;
        }
        await sleep(500);
    }
    throw new Error(`Timed out waiting for version ${expectedVersion}: ${lastError?.message || 'unknown error'}`);
}

async function mappedBaseUrl(containerName) {
    const result = await docker(['port', containerName, '3000/tcp']);
    const mapping = result.stdout.split(/\r?\n/).find(Boolean);
    const match = mapping?.match(/:(\d+)$/);
    if (!match) throw new Error(`Could not determine the mapped port for ${containerName}.`);
    return `http://127.0.0.1:${match[1]}`;
}

async function startContainer({ name, image, volume, jwtSecret, sessionSecret, totpKey }) {
    const args = [
        'run', '-d', '--name', name,
        '-p', '127.0.0.1::3000',
        '-e', 'NODE_ENV=production',
        // Keep the seeded catalogue fixed while checking the upgrade itself.
        // Provider refresh behavior is exercised by the synchronization tests.
        '-e', 'NODECAST_DISABLE_BACKGROUND_JOBS=true',
        '-e', `JWT_SECRET=${jwtSecret}`,
        '-v', `${volume}:/app/data`
    ];
    if (sessionSecret) {
        args.push('-e', `SESSION_SECRET=${sessionSecret}`, '-e', 'AUTH_COOKIE_SECURE=false');
    }
    if (totpKey) args.push('-e', `TOTP_ENCRYPTION_KEY=${totpKey}`);
    args.push(image);
    await docker(args);
    return mappedBaseUrl(name);
}

async function sqliteSnapshot(containerName, sourceId) {
    const code = `
const db = require('/app/server/db/sqlite').getDb();
const first = db.prepare('SELECT item_id FROM playlist_items WHERE source_id = ? ORDER BY item_id LIMIT 1').get(${Number(sourceId)});
const count = table => db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count;
console.log(JSON.stringify({
  categories: count('categories'),
  playlistItems: count('playlist_items'),
  epgPrograms: count('epg_programs'),
  syncStatus: count('sync_status'),
  favorites: count('favorites'),
  watchHistory: count('watch_history'),
  hiddenItems: db.prepare('SELECT COUNT(*) AS count FROM playlist_items WHERE is_hidden = 1').get().count,
  firstItemId: first && first.item_id
}));`;
    const result = await docker(['exec', containerName, 'node', '-e', code]);
    return JSON.parse(result.stdout.split(/\r?\n/).filter(Boolean).at(-1));
}

async function seedBaselineData(containerName, { sourceName, sourceUrl, providerUsername, providerPassword }) {
    const code = `
const { sources } = require('/app/server/db');
const { getDb } = require('/app/server/db/sqlite');
(async () => {
  const source = await sources.create({
    type: 'm3u',
    name: ${JSON.stringify(sourceName)},
    url: ${JSON.stringify(sourceUrl)},
    username: ${JSON.stringify(providerUsername)},
    password: process.env.MIGRATION_PROVIDER_PASSWORD
  });
  const db = getDb();
  const now = Date.now();
  db.prepare('INSERT INTO categories (id, source_id, category_id, type, name, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(source.id + ':migration', source.id, 'migration', 'live', 'Migration', '{}');
  const insertItem = db.prepare('INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, stream_url, container_extension, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insertItem.run(source.id + ':migration-one', source.id, 'migration-one', 'live', 'Migration Channel One', 'migration', 'https://stream.example.invalid/live/one.m3u8', 'm3u8', '{}');
  insertItem.run(source.id + ':migration-two', source.id, 'migration-two', 'live', 'Migration Channel Two', 'migration', 'https://stream.example.invalid/live/two.m3u8', 'm3u8', '{}');
  db.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, description, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(source.id + ':migration-one', source.id, now, now + 3600000, 'Migration Programme', 'Migration fixture', '{}');
  db.prepare('INSERT INTO sync_status (source_id, type, last_sync, status, error) VALUES (?, ?, ?, ?, ?)')
    .run(source.id, 'live', now, 'success', null);
  console.log(JSON.stringify({ id: source.id, name: source.name, type: source.type }));
})().catch(error => {
  console.error(error);
  process.exit(1);
});`;
    const result = await docker([
        'exec', '-e', `MIGRATION_PROVIDER_PASSWORD=${providerPassword}`,
        containerName, 'node', '-e', code
    ]);
    return JSON.parse(result.stdout.split(/\r?\n/).filter(Boolean).at(-1));
}

async function sourceCredentialsMatch(containerName, sourceId, expected) {
    const code = `
const { sources } = require('/app/server/db');
sources.getById(${Number(sourceId)}).then(source => {
  const matches = source.url === process.env.MIGRATION_EXPECTED_URL
    && source.username === process.env.MIGRATION_EXPECTED_USERNAME
    && source.password === process.env.MIGRATION_EXPECTED_PASSWORD;
  console.log(String(matches));
});`;
    const result = await docker([
        'exec',
        '-e', `MIGRATION_EXPECTED_URL=${expected.url}`,
        '-e', `MIGRATION_EXPECTED_USERNAME=${expected.username}`,
        '-e', `MIGRATION_EXPECTED_PASSWORD=${expected.password}`,
        containerName, 'node', '-e', code
    ]);
    return result.stdout.split(/\r?\n/).filter(Boolean).at(-1) === 'true';
}

// NodeCast TV 2.2.8 added authenticator-app two-factor authentication. An
// administrator enables it for a second account, as a user would by scanning
// the code.
async function enableUpstreamTwoFactor(baseUrl, auth, suffix) {
    const account = {
        username: `migration-mfa-${suffix}`,
        password: crypto.randomBytes(36).toString('base64url')
    };
    const created = await request(baseUrl, '/api/auth/users', {
        ...auth,
        method: 'POST',
        body: { username: account.username, password: account.password, role: 'viewer' }
    });
    const setup = await request(baseUrl, `/api/auth/users/${created.payload.id}/2fa/setup`, auth);
    account.secret = setup.payload.secret;
    assert.ok(account.secret, 'NodeCast TV 2.2.8 returns the authenticator secret during setup.');
    const enabled = await request(baseUrl, `/api/auth/users/${created.payload.id}/2fa/enable`, {
        ...auth,
        method: 'POST',
        body: { code: totpCode(account.secret, Date.now()) }
    });
    account.recoveryCodes = enabled.payload.recoveryCodes;
    assert.ok(account.recoveryCodes?.length > 1, 'NodeCast TV 2.2.8 issues recovery codes.');
    const login = await request(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { username: account.username, password: account.password }
    });
    assert.equal(login.payload.requires2fa, true, 'NodeCast TV 2.2.8 requires the second step before the update.');
    return account;
}

function totpCode(secret, timestamp) {
    // Built-in modules only: the Docker build job runs this script without installing packages.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const character of secret.replace(/=+$/, '').toUpperCase()) {
        const value = alphabet.indexOf(character);
        assert.ok(value >= 0, 'The authenticator secret must be base32.');
        bits += value.toString(2).padStart(5, '0');
    }
    const key = Buffer.from((bits.match(/.{8}/g) || []).map(byte => parseInt(byte, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30000)));
    const digest = crypto.createHmac('sha1', key).update(counter).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}

async function startTwoFactorSignIn(plusUrl, account) {
    const login = await request(plusUrl, '/api/auth/login', {
        method: 'POST',
        body: { username: account.username, password: account.password }
    });
    assert.equal(login.payload.user, undefined, 'The password alone must not sign in an account with two-factor authentication.');
    assert.equal(login.payload.requiresTwoFactor, true);
    const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
    return { methods: login.payload.methods, cookie };
}

async function verifyCarriedOverTwoFactor(plusUrl, account) {
    let attempt = await startTwoFactorSignIn(plusUrl, account);
    assert.deepEqual(attempt.methods, ['totp', 'recovery'], 'The authenticator app and recovery codes are carried over.');
    // The code step used to enable two-factor authentication stays used.
    const nextStep = (Math.floor(Date.now() / 30000) + 1) * 30000;
    const totpSignIn = await request(plusUrl, '/api/auth/2fa/verify', {
        method: 'POST',
        cookie: attempt.cookie,
        body: { credentialType: 'totp', credential: totpCode(account.secret, nextStep) }
    });
    assert.equal(totpSignIn.payload.user.username, account.username, 'The authenticator app keeps working after the update.');

    attempt = await startTwoFactorSignIn(plusUrl, account);
    const recoverySignIn = await request(plusUrl, '/api/auth/2fa/verify', {
        method: 'POST',
        cookie: attempt.cookie,
        body: { credentialType: 'recovery', credential: account.recoveryCodes[0] }
    });
    assert.equal(recoverySignIn.payload.user.username, account.username, 'Recovery codes keep working after the update.');
}

async function collectApiState(baseUrl, auth) {
    const [settings, sources, favorites, history, hidden] = await Promise.all([
        request(baseUrl, '/api/settings', auth),
        request(baseUrl, '/api/sources', auth),
        request(baseUrl, '/api/favorites', auth),
        request(baseUrl, '/api/history', auth),
        request(baseUrl, '/api/channels/hidden', auth)
    ]);
    return {
        settings: settings.payload,
        sources: sources.payload,
        favorites: favorites.payload,
        history: history.payload,
        hidden: hidden.payload
    };
}

async function removeContainer(name) {
    if (await dockerObjectExists('container', name)) await docker(['rm', '-f', name]);
}

async function removeVolume(name) {
    if (await dockerObjectExists('volume', name)) await docker(['volume', 'rm', name]);
}

async function sanitizedLogs(containerName, valuesToRedact) {
    if (!(await dockerObjectExists('container', containerName))) return '';
    const result = await docker(['logs', '--tail', '100', containerName], { allowFailure: true });
    let output = `${result.stdout}\n${result.stderr}`.trim();
    for (const value of valuesToRedact.filter(Boolean)) output = output.split(value).join('[redacted]');
    return output;
}

async function runBaseline(baseline) {
    const suffix = `${process.pid}-${baseline.version.replaceAll('.', '-')}`;
    const baselineContainer = `nodecast-baseline-migration-${suffix}`;
    const plusContainer = `nodecast-plus-migration-${suffix}`;
    const volume = `nodecast-migration-data-${suffix}`;
    const username = `migration-admin-${suffix}`;
    const password = crypto.randomBytes(36).toString('base64url');
    const jwtSecret = crypto.randomBytes(48).toString('hex');
    const sessionSecret = crypto.randomBytes(48).toString('hex');
    const providerUsername = `provider-${suffix}`;
    const providerPassword = crypto.randomBytes(36).toString('base64url');
    const playlistUrl = 'https://migration.example.invalid/playlist.m3u';
    // A new key, as for a fresh Plus installation. Two-factor records from
    // NodeCast TV are read with the key file in its data directory.
    const totpKey = crypto.randomBytes(48).toString('hex');
    const redactions = [password, jwtSecret, sessionSecret, providerPassword, totpKey];
    let twoFactorAccount = null;
    const expectedSourceCredentials = {
        url: playlistUrl,
        username: providerUsername,
        password: providerPassword
    };

    await docker(['volume', 'create', volume]);
    try {
        console.log(`Starting ${baseline.kind} ${baseline.version} with a disposable data volume...`);
        const baselineUrl = await startContainer({
            name: baselineContainer,
            image: baseline.image,
            volume,
            jwtSecret,
            sessionSecret: baseline.kind === 'plus' ? sessionSecret : undefined
        });
        await waitForVersion(baselineUrl, baseline.version);
        if (baseline.waitForStartup) await waitForApplicationReady(baselineUrl, 45000);
        console.log(`${baseline.kind} ${baseline.version} is ready; creating account and migration records...`);

        const setup = await request(baselineUrl, '/api/auth/setup', {
            method: 'POST',
            body: { username, password, passwordConfirmation: password }
        });
        let baselineAuth;
        if (baseline.kind === 'upstream') {
            const legacyToken = setup.payload.token;
            assert.ok(legacyToken, 'Upstream setup must return a bearer token.');
            redactions.push(legacyToken);
            baselineAuth = { token: legacyToken };
        } else {
            const setCookie = setup.headers.get('set-cookie') || '';
            const authCookie = setCookie.match(/nodecast_auth(?:_[a-f0-9]{12})?=[^;]+/)?.[0];
            assert.ok(authCookie, 'The previous Plus release must issue an authentication cookie.');
            redactions.push(authCookie);
            baselineAuth = { cookie: authCookie };
        }

        await request(baselineUrl, '/api/settings', {
            ...baselineAuth,
            method: 'PUT',
            body: { maxResolution: '720p', forceProxy: true, epgDays: 5, ...baseline.additionalSettings }
        });
        const source = await seedBaselineData(baselineContainer, {
            sourceName: `Migration fixture ${baseline.version}`,
            sourceUrl: playlistUrl,
            providerUsername,
            providerPassword
        });

        const initialSqlite = await sqliteSnapshot(baselineContainer, source.id);
        assert.equal(initialSqlite.playlistItems, 2);
        assert.equal(initialSqlite.categories, 1);
        assert.equal(initialSqlite.epgPrograms, 1);
        assert.equal(initialSqlite.syncStatus, 1);
        assert.ok(initialSqlite.firstItemId);

        await request(baselineUrl, '/api/favorites', {
            ...baselineAuth,
            method: 'POST',
            body: { sourceId: source.id, itemId: initialSqlite.firstItemId, itemType: 'channel' }
        });
        await request(baselineUrl, '/api/history', {
            ...baselineAuth,
            method: 'POST',
            body: {
                id: initialSqlite.firstItemId,
                type: 'movie',
                sourceId: source.id,
                progress: 42,
                duration: 120,
                data: { title: 'Migration fixture' }
            }
        });
        await request(baselineUrl, '/api/channels/hide', {
            ...baselineAuth,
            method: 'POST',
            body: { sourceId: source.id, itemId: initialSqlite.firstItemId, itemType: 'channel' }
        });

        if (baseline.twoFactor) {
            twoFactorAccount = await enableUpstreamTwoFactor(baselineUrl, baselineAuth, suffix);
            redactions.push(twoFactorAccount.password, twoFactorAccount.secret, ...twoFactorAccount.recoveryCodes);
        }

        const baselineState = await collectApiState(baselineUrl, baselineAuth);
        const baselineSqlite = await sqliteSnapshot(baselineContainer, source.id);
        assert.equal(
            await sourceCredentialsMatch(baselineContainer, source.id, expectedSourceCredentials),
            true,
            'Baseline provider credentials must match the migration fixture.'
        );

        await removeContainer(baselineContainer);

        console.log(`Starting Plus ${expectedCandidateVersion} against ${baseline.kind} ${baseline.version} data...`);
        const plusUrl = await startContainer({
            name: plusContainer,
            image: candidateImage,
            volume,
            jwtSecret,
            sessionSecret,
            totpKey
        });
        await waitForVersion(plusUrl, expectedCandidateVersion);
        await waitForApplicationReady(plusUrl, 45000);
        console.log(`Plus ${expectedCandidateVersion} is ready; verifying migrated records...`);

        // The one-time reset introduced in Plus 2.8.1 applies to old sessions
        // only. Every baseline still verifies a fresh sign-in below.
        if (!baseline.hasManagedSessions) {
            await assert.rejects(request(plusUrl, '/api/auth/me', baselineAuth),
                /GET \/api\/auth\/me failed: (HTTP 401|Unauthorized)/,
                'A session from before managed sessions must sign in again after the update.');
        }

        const login = await request(plusUrl, '/api/auth/login', {
            method: 'POST',
            body: { username, password }
        });
        const setCookie = login.headers.get('set-cookie') || '';
        const authCookie = setCookie.match(/nodecast_auth_[a-f0-9]{12}=[^;]+/)?.[0];
        assert.ok(authCookie, 'Password login must issue an authentication cookie.');
        const cookieAuth = { cookie: authCookie };

        const me = await request(plusUrl, '/api/auth/me', cookieAuth);
        assert.equal(me.payload.username, username);
        assert.equal(me.payload.role, 'admin');
        const setupRequired = await request(plusUrl, '/api/auth/setup-required');
        assert.equal(setupRequired.payload.setupRequired, false);

        const plusState = await collectApiState(plusUrl, cookieAuth);
        const plusSqlite = await sqliteSnapshot(plusContainer, source.id);
        assert.equal(
            await sourceCredentialsMatch(plusContainer, source.id, expectedSourceCredentials),
            true,
            'Provider credentials must be preserved.'
        );
        assert.equal(plusState.settings.maxResolution, baselineState.settings.maxResolution);
        assert.equal(plusState.settings.forceProxy, baselineState.settings.forceProxy);
        assert.equal(plusState.settings.epgDays, baselineState.settings.epgDays);
        for (const key of Object.keys(baseline.additionalSettings || {})) {
            assert.deepEqual(plusState.settings[key], baselineState.settings[key], `Upgrading must preserve ${key}`);
        }
        assert.equal(plusState.sources.length, baselineState.sources.length);
        assert.equal(plusState.sources[0].name, baselineState.sources[0].name);
        assert.equal(plusState.sources[0].type, baselineState.sources[0].type);
        assert.equal(plusState.favorites.length, 1);
        assert.equal(plusState.history.length, 1);
        assert.equal(plusState.history[0].progress, 42);
        assert.equal(plusState.history[0].data.title, 'Migration fixture');
        assert.equal(plusState.hidden.length, 1);
        assert.deepEqual(plusSqlite, baselineSqlite);
        if (twoFactorAccount) await verifyCarriedOverTwoFactor(plusUrl, twoFactorAccount);

        console.log(`Migration compatibility passed: ${baseline.kind} ${baseline.version} -> Plus ${expectedCandidateVersion}.`);
    } catch (error) {
        const baselineLogs = await sanitizedLogs(baselineContainer, redactions);
        const plusLogs = await sanitizedLogs(plusContainer, redactions);
        if (baselineLogs) console.error(`Sanitized ${baseline.kind} ${baseline.version} logs:\n${baselineLogs}`);
        if (plusLogs) console.error(`Sanitized Plus logs:\n${plusLogs}`);
        throw error;
    } finally {
        await removeContainer(baselineContainer);
        await removeContainer(plusContainer);
        await removeVolume(volume);
    }
}

async function main() {
    const dockerVersion = await docker(['version', '--format', '{{.Server.Version}}'], { allowFailure: true });
    if (dockerVersion.code !== 0) throw new Error('A running Docker engine is required for migration tests.');

    const candidateWasBuilt = await ensureCandidateImage();
    const preparedBaselineImages = [];
    try {
        for (const baseline of baselines) {
            if (await prepareBaseline(baseline)) preparedBaselineImages.push(baseline.image);
            await runBaseline(baseline);
        }
        console.log('All supported migration baselines passed.');
    } finally {
        for (const image of preparedBaselineImages) {
            await removePreparedImage(image);
        }
        if (candidateWasBuilt && process.env.KEEP_MIGRATION_TEST_IMAGE !== 'true') {
            await removePreparedImage(candidateImage);
        }
    }
}

// A pending promise alone does not keep Node.js alive. Keep one referenced handle
// until the complete migration sequence has either passed or failed.
const lifecycleGuard = setInterval(() => {}, 1000);

main().then(() => {
    clearInterval(lifecycleGuard);
}).catch(error => {
    clearInterval(lifecycleGuard);
    console.error(error);
    process.exitCode = 1;
});
