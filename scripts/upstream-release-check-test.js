const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { test } = require('node:test');
const {
    compareVersions, inspectReleases, githubJson, readPages, notificationBody, checkUpstream, summary, runCli
} = require('./upstream-release-check');
const baselines = require('./helpers/upstreamMigrationBaselines');

const releasePath = '/repos/technomancer702/nodecast-tv/releases';
const issuePath = '/repos/MikaelKW/nodecast-tv-plus/issues/647';
const context = {
    GITHUB_REPOSITORY: 'MikaelKW/nodecast-tv-plus', GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'schedule', GITHUB_TOKEN: crypto.randomBytes(24).toString('hex')
};
const release = (version, id = 12, extra = {}) => ({
    id, tag_name: version, draft: false, prerelease: false, published_at: '2026-11-02T04:35:12Z', ...extra
});
function fakeGitHub({ releases = [release('v2.2.8')], comments = [], state = 'open' } = {}) {
    const calls = [], written = [];
    return { calls, written, request: async (route, options = {}) => {
        const method = options.method || 'GET';
        calls.push({ route, method });
        if (route === `${releasePath}?per_page=100&page=1`) return releases;
        if (route === `${issuePath}/comments?per_page=100&page=1`) return comments;
        if (route === issuePath) return { state };
        if (route === `${issuePath}/comments` && method === 'POST') {
            const comment = { id: 100 + written.length, body: options.body.body, user: { login: 'github-actions[bot]', type: 'Bot' } };
            comments.push(comment); written.push(comment); return comment;
        }
        throw new Error('Unexpected fake request');
    } };
}

test('shared migration baselines retain both exact upstream revisions', () => {
    assert.deepEqual(baselines, [
        { version: '2.1.1', image: 'nodecast-tv-upstream-migration-test:2.1.1', kind: 'upstream', context: 'https://github.com/technomancer702/nodecast-tv.git#3be14ef2faff81eb59f405c4641825a64f0b9c4a' },
        { version: '2.1.4', image: 'nodecast-tv-upstream-migration-test:2.1.4', kind: 'upstream', context: 'https://github.com/technomancer702/nodecast-tv.git#0e26a90dae211cf9ed4c7adc8941ec9fbddec972' }
    ]);
    const migration = fs.readFileSync(path.join(__dirname, 'migration-test.js'), 'utf8');
    assert.match(migration, /\.\.\.require\('\.\/helpers\/upstreamMigrationBaselines'\)/);
    for (const version of ['2.6.2', '2.7.0', '2.7.1', '2.7.2']) assert(migration.includes(`version: '${version}'`));
});

test('numeric versions are compared, not publication order or lexical order', () => {
    assert(compareVersions('v2.10.0', '2.9.9') > 0);
    assert(compareVersions('v10.0.0', '2.10.0') > 0);
    assert.equal(compareVersions('v2.1.4', '2.1.4'), 0);
    const result = inspectReleases([release('v2.10.0', 20), release('v2.9.9', 30), release('v2.1.0', 40)]);
    assert.equal(result.latest.tag_name, 'v2.10.0');
    assert.equal(result.highestBaseline, '2.1.4');
    assert.equal(result.needsReview, true);
});

test('drafts, prereleases and unpublished records do not become stable notifications', () => {
    const result = inspectReleases([
        release('v9.0.0', 9, { draft: true }), release('v8.0.0-beta.1', 8, { prerelease: true }),
        release('v7.0.0', 7, { published_at: null }), release('v2.1.1', 1)
    ]);
    assert.equal(result.latest.tag_name, 'v2.1.1'); assert.equal(result.needsReview, false);
    assert.equal(inspectReleases([]).latest, null);
    assert.equal(inspectReleases([release('v2.1.4')]).needsReview, false);
});

test('malformed releases and unpinned baselines fail rather than imply coverage', () => {
    for (const tag of ['latest', 'v2.2', 'v2.2.8\n@someone', 'v02.2.8', '2.2.8;echo']) {
        assert.throws(() => inspectReleases([release(tag)]), /unsupported version/);
    }
    assert.throws(() => inspectReleases(null), /Release data/);
    assert.throws(() => inspectReleases([{}]), /release flags/);
    assert.throws(() => inspectReleases([release('v2.2.8', -1)]), /invalid metadata/);
    assert.throws(() => inspectReleases([release('v2.2.8', 1, { published_at: 'not a date' })]), /invalid metadata/);
    assert.throws(() => inspectReleases([], []), /non-empty/);
    assert.throws(() => inspectReleases([], [{ ...baselines[0], context: 'https://example.invalid/latest' }]), /exact revision/);
});

test('pagination includes later pages and fails closed at its bound', async () => {
    const calls = [];
    const records = await readPages(async route => { calls.push(route); return calls.length === 1 ? Array(100).fill(release('v2.1.1')) : [release('v2.2.8')]; }, releasePath);
    assert.equal(records.length, 101); assert.equal(inspectReleases(records).latest.tag_name, 'v2.2.8');
    assert.equal(calls[1], `${releasePath}?per_page=100&page=2`);
    await assert.rejects(readPages(async () => ({}), releasePath), /invalid list/);
    await assert.rejects(readPages(async () => Array(100).fill({}), releasePath), /pagination limit/);
});

test('dry runs never write, including when a newer upstream release is found', async () => {
    const fake = fakeGitHub();
    const result = await checkUpstream({ request: fake.request });
    assert.equal(result.notification, 'would-notify'); assert.equal(fake.written.length, 0);
    assert.equal(result.watchIssueState, 'open');
    assert(fake.calls.every(c => c.method === 'GET'));
    assert.match(summary(result), /does not change migration baselines or establish compatibility/);
    assert.match(summary(result), /Watch issue: #647 \(open\)/);
    const covered = fakeGitHub({ releases: [release('v2.1.1')] });
    assert.equal((await checkUpstream({ request: covered.request })).notification, 'not-needed');
    assert.equal(covered.calls.length, 2);
});

test('notification creates one neutral comment and does not repeat it', async () => {
    const fake = fakeGitHub();
    const first = await checkUpstream({ request: fake.request, notify: true, env: context });
    assert.equal(first.notification, 'created'); assert.equal(fake.written.length, 1);
    assert.match(fake.written[0].body, /<!-- upstream-release-review:12 -->/);
    assert.match(fake.written[0].body, /not evidence of migration compatibility/);
    assert.equal((await checkUpstream({ request: fake.request, notify: true, env: context })).notification, 'already-recorded');
    assert.equal(fake.written.length, 1);
    assert(fake.calls.filter(c => c.method === 'POST').every(c => c.route === `${issuePath}/comments`));
});

test('a new release gets a new notification; forged or misplaced markers do not suppress it', async () => {
    const marker = '<!-- upstream-release-review:12 -->';
    for (const comment of [
        { body: marker, user: { type: 'User', login: 'someone' } },
        { body: marker, user: { type: 'Bot', login: 'other[bot]' } },
        { body: `quoted\n${marker}`, user: { type: 'Bot', login: 'github-actions[bot]' } },
        { body: '<!-- upstream-release-review:11 -->', user: { type: 'Bot', login: 'github-actions[bot]' } }
    ]) {
        const fake = fakeGitHub({ comments: [comment] });
        assert.equal((await checkUpstream({ request: fake.request, notify: true, env: context })).notification, 'created');
    }
});

test('a closed watch issue with an unreported release fails without writing', async () => {
    const fake = fakeGitHub({ state: 'closed' });
    await assert.rejects(runCli(['--notify'], {
        check: options => checkUpstream({ ...options, request: fake.request }), env: context, log: () => {}
    }), /watch issue #647 is closed; reopen it or replace/);
    assert.equal(fake.written.length, 0); assert(fake.calls.every(c => c.method === 'GET'));
});

test('a closed watch issue fails even if the current release was already reported', async () => {
    const fake = fakeGitHub({ state: 'closed', comments: [
        { body: '<!-- upstream-release-review:12 -->', user: { type: 'Bot', login: 'github-actions[bot]' } }
    ] });
    await assert.rejects(runCli(['--notify'], {
        check: options => checkUpstream({ ...options, request: fake.request }), env: context, log: () => {}
    }), /watch issue #647 is closed; reopen it or replace/);
    assert.equal(fake.written.length, 0); assert(fake.calls.every(c => c.method === 'GET'));
});

test('a closed watch issue appears in a failing read-only report, even without a newer release', async () => {
    const fake = fakeGitHub({ state: 'closed', releases: [release('v2.1.1')] }), reports = [];
    await assert.rejects(runCli(['--dry-run'], {
        check: options => checkUpstream({ ...options, request: fake.request }), env: {}, log: text => reports.push(text)
    }), /watch issue #647 is closed; reopen it or replace/);
    assert.equal(reports.length, 1);
    assert.match(reports[0], /Watch issue: #647 \(closed\)/);
    assert.match(reports[0], /blocked-closed-watch-issue/);
    assert.equal(fake.written.length, 0); assert(fake.calls.every(c => c.method === 'GET'));
});

test('closing the migration task does not affect the separate watch issue', async () => {
    const fake = fakeGitHub();
    assert.equal((await checkUpstream({ request: fake.request, notify: true, env: context })).notification, 'created');
    assert(!fake.calls.some(c => c.route.includes('/issues/636')));
    assert.match(fake.written[0].body, /#636/); assert.match(fake.written[0].body, /#640/);
});

test('invalid watch-issue state fails instead of appearing operational', async () => {
    const fake = fakeGitHub({ state: 'unknown' });
    await assert.rejects(checkUpstream({ request: fake.request }), /invalid watch-issue state/);
    assert.equal(fake.written.length, 0);
});

test('forks, non-main refs, pull-request events and missing tokens cannot notify', async () => {
    for (const altered of [
        { GITHUB_REPOSITORY: 'someone/fork' }, { GITHUB_REF: 'refs/heads/develop' },
        { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_EVENT_NAME: 'push' }, { GITHUB_TOKEN: '' }
    ]) {
        const fake = fakeGitHub();
        await assert.rejects(checkUpstream({ request: fake.request, notify: true, env: { ...context, ...altered } }), /Notifications require/);
        assert.equal(fake.calls.length, 0);
    }
    const manual = fakeGitHub();
    assert.equal((await checkUpstream({ request: manual.request, notify: true, env: { ...context, GITHUB_EVENT_NAME: 'workflow_dispatch' } })).notification, 'created');
});

test('release titles, bodies and supplied URLs cannot enter notification text', () => {
    const result = inspectReleases([release('v2.2.8', 12, { name: '@everyone', body: 'untrusted text', html_url: 'https://example.invalid' })]);
    const body = notificationBody(result);
    assert(!body.includes('@everyone')); assert(!body.includes('untrusted text')); assert(!body.includes('example.invalid'));
    assert(body.includes('https://github.com/technomancer702/nodecast-tv/releases/tag/v2.2.8'));
});

test('API uses fixed GitHub routes, bounded requests and refuses redirects', async () => {
    let captured;
    const value = await githubJson(`${releasePath}?per_page=100&page=1`, { fetchImpl: async (url, options) => {
        captured = { url, options }; return { ok: true, json: async () => [] };
    } });
    assert.deepEqual(value, []); assert.equal(captured.url, `https://api.github.com${releasePath}?per_page=100&page=1`);
    assert.equal(captured.options.redirect, 'error'); assert(captured.options.signal instanceof AbortSignal);
    for (const route of ['https://example.invalid', '/repos/someone/fork/releases', '/repos/MikaelKW/nodecast-tv-plus/issues/636', `${releasePath}?per_page=100&page=11`]) {
        await assert.rejects(githubJson(route, { fetchImpl: async () => assert.fail('Unexpected network call') }), /Unexpected GitHub API route/);
    }
    await assert.rejects(githubJson(issuePath, { fetchImpl: async () => ({ ok: false, status: 403 }) }), /HTTP 403/);
    await assert.rejects(githubJson(issuePath, { fetchImpl: async () => { throw new Error('private transport detail'); } }), /failed or timed out/);
    await assert.rejects(githubJson(issuePath, { fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('raw response'); } }) }), /invalid JSON/);
});

test('failed reads and unconfirmed writes fail visibly', async () => {
    await assert.rejects(checkUpstream({ request: async () => { throw new Error('read failed'); } }), /read failed/);
    const fake = fakeGitHub();
    await assert.rejects(checkUpstream({ notify: true, env: context, request: async (route, options) => {
        if (options?.method === 'POST') return {};
        return fake.request(route, options);
    } }), /did not confirm/);
});

test('report and comment versions are reconstructed numerically while tag links retain their prefix', () => {
    for (const tag of ['v2.2.8', '2.2.8']) {
        const result = { ...inspectReleases([release(tag)]), watchIssueState: 'open', notification: 'would-notify' };
        assert.match(summary(result), /Newest stable upstream release: v2\.2\.8\./);
        assert(notificationBody(result).includes(`[v2.2.8](https://github.com/technomancer702/nodecast-tv/releases/tag/${tag})`));
    }
    const result = { ...inspectReleases([]), watchIssueState: 'open', notification: 'not-needed' };
    assert.throws(() => summary({ ...result, watchIssueState: 'injected text' }), /Invalid watch-issue state/);
    assert.throws(() => summary({ ...result, notification: 'injected text' }), /Invalid notification state/);
});

function reportDirectory(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-release-report-'));
    t.after(() => {
        assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
        assert(path.basename(directory).startsWith('nodecast-release-report-'));
        fs.rmSync(directory, { recursive: true, force: true });
    });
    return directory;
}

test('an API error carrying a report property cannot write or display that property', async t => {
    const filename = path.join(reportDirectory(t), 'summary.md'), logs = [], fake = fakeGitHub();
    const error = Object.assign(new Error('API request failed'), { report: 'untrusted attached report' });
    await assert.rejects(runCli(['--dry-run'], {
        check: options => checkUpstream({ ...options, request: async (route, requestOptions) => {
            if (route === issuePath) throw error;
            return fake.request(route, requestOptions);
        } }), env: { GITHUB_STEP_SUMMARY: filename }, log: text => logs.push(text)
    }), /API request failed/);
    assert.deepEqual(logs, []); assert.equal(fs.existsSync(filename), false);
    assert(fake.calls.every(c => c.method === 'GET'));
});

test('a closed watch issue writes its checked summary before the CLI fails', async t => {
    const filename = path.join(reportDirectory(t), 'summary.md'), fake = fakeGitHub({ state: 'closed' }), logs = [];
    await assert.rejects(runCli(['--dry-run'], {
        check: options => checkUpstream({ ...options, request: fake.request }),
        env: { GITHUB_STEP_SUMMARY: filename }, log: text => logs.push(text)
    }), /watch issue #647 is closed; reopen it or replace/);
    assert.equal(logs.length, 1); assert.equal(fs.readFileSync(filename, 'utf8'), logs[0]);
    assert.match(logs[0], /Watch issue: #647 \(closed\)/);
    assert.match(logs[0], /blocked-closed-watch-issue/); assert.equal(fake.written.length, 0);
});
