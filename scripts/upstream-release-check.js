const fs = require('node:fs');
const baselines = require('./helpers/upstreamMigrationBaselines');

const upstream = 'technomancer702/nodecast-tv';
const repository = 'MikaelKW/nodecast-tv-plus';
const issueNumber = 647;
const releasePath = `/repos/${upstream}/releases`;
const issuePath = `/repos/${repository}/issues/${issueNumber}`;

function versionParts(version) {
    if (typeof version !== 'string' || !/^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(version)) {
        throw new Error('A stable release or migration baseline has an unsupported version tag; manual review is required.');
    }
    return version.replace(/^v/, '').split('.').map(Number);
}

function compareVersions(a, b) {
    const left = versionParts(a), right = versionParts(b);
    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) return left[i] - right[i];
    }
    return 0;
}

function inspectReleases(releases, matrix = baselines) {
    if (!Array.isArray(releases) || !Array.isArray(matrix) || matrix.length === 0) {
        throw new Error('Release data and a non-empty pinned migration matrix are required.');
    }
    for (const baseline of matrix) {
        versionParts(baseline.version);
        if (baseline.kind !== 'upstream' || !/^https:\/\/github\.com\/technomancer702\/nodecast-tv\.git#[a-f0-9]{40}$/.test(baseline.context)) {
            throw new Error('An upstream migration baseline is not pinned to an exact revision.');
        }
    }
    const highestBaseline = matrix.map(b => b.version).sort(compareVersions).at(-1);
    if (releases.some(r => !r || typeof r.draft !== 'boolean' || typeof r.prerelease !== 'boolean')) {
        throw new Error('GitHub returned invalid release flags; manual review is required.');
    }
    const stable = releases.filter(r => r.draft === false && r.prerelease === false && r.published_at !== null);
    for (const release of stable) {
        versionParts(release.tag_name);
        if (!Number.isSafeInteger(release.id) || release.id <= 0 || !Number.isFinite(Date.parse(release.published_at))) {
            throw new Error('A stable release has invalid metadata; manual review is required.');
        }
    }
    stable.sort((a, b) => compareVersions(a.tag_name, b.tag_name) || a.id - b.id);
    const latest = stable.at(-1) || null;
    return { highestBaseline, latest, needsReview: Boolean(latest && compareVersions(latest.tag_name, highestBaseline) > 0) };
}

async function githubJson(route, { method = 'GET', body, token, fetchImpl = fetch } = {}) {
    // Routes are fixed locally; upstream URLs, names and release bodies are never executed or followed.
    if (!(route === issuePath || route === `${issuePath}/comments` ||
        new RegExp(`^(${releasePath}|${issuePath}/comments)\\?per_page=100&page=([1-9]|10)$`).test(route))) {
        throw new Error('Unexpected GitHub API route.');
    }
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'nodecast-upstream-release-check' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    let response;
    try {
        response = await fetchImpl(`https://api.github.com${route}`, {
            method, headers, body: body ? JSON.stringify(body) : undefined,
            redirect: 'error', signal: AbortSignal.timeout(10000)
        });
    } catch {
        throw new Error('GitHub API request failed or timed out.');
    }
    if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}; no compatibility conclusion was made.`);
    try {
        return await response.json();
    } catch {
        throw new Error('GitHub returned invalid JSON.');
    }
}

async function readPages(request, route) {
    const all = [];
    for (let page = 1; page <= 10; page++) {
        const data = await request(`${route}?per_page=100&page=${page}`);
        if (!Array.isArray(data)) throw new Error('GitHub returned an invalid list.');
        all.push(...data);
        if (data.length < 100) return all;
    }
    throw new Error('GitHub pagination limit reached; manual review is required.');
}

function notificationBody(result, matrix = baselines) {
    const release = result.latest;
    const version = versionParts(release.tag_name).join('.');
    const tag = (release.tag_name.startsWith('v') ? 'v' : '') + version;
    return [
        `<!-- upstream-release-review:${Number(release.id)} -->`,
        '### Upstream release available for review',
        '',
        `[v${version}](https://github.com/${upstream}/releases/tag/${tag}) is newer than the highest pinned upstream migration baseline (${versionParts(result.highestBaseline).join('.')}).`,
        '',
        `Current upstream baselines: ${matrix.map(b => `\`${versionParts(b.version).join('.')}\``).join(', ')}.`,
        '',
        'Review paths:',
        '- Migration compatibility and version-specific coverage: #636, or its successor migration task.',
        '- Upstream commit assessment and Plus integration register: #640.',
        '',
        'Release availability is not evidence of migration compatibility. Migration baselines and compatibility documentation are unchanged.'
    ].join('\n');
}

function requireNotificationContext(env) {
    if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== 'refs/heads/main' ||
        !['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) || !env.GITHUB_TOKEN) {
        throw new Error('Notifications require the main branch of the project repository, a scheduled or manual workflow, and its GitHub token.');
    }
}

async function checkUpstream({ request, matrix = baselines, notify = false, env = process.env } = {}) {
    if (notify) requireNotificationContext(env);
    request ||= (route, options = {}) => githubJson(route, { ...options, token: env.GITHUB_TOKEN });
    const result = inspectReleases(await readPages(request, releasePath), matrix);
    const issue = await request(issuePath);
    if (!['open', 'closed'].includes(issue.state)) throw new Error('GitHub returned an invalid watch-issue state.');
    result.watchIssueState = issue.state === 'open' ? 'open' : 'closed';
    if (issue.state === 'closed') {
        return { ...result, notification: 'blocked-closed-watch-issue' };
    }
    let notification = 'not-needed';
    if (result.needsReview) {
        const marker = `<!-- upstream-release-review:${result.latest.id} -->`;
        const comments = await readPages(request, `${issuePath}/comments`);
        const alreadyRecorded = comments.some(c => c.user?.type === 'Bot' && c.user.login === 'github-actions[bot]' &&
            typeof c.body === 'string' && c.body.split(/\r?\n/)[0] === marker);
        notification = alreadyRecorded ? 'already-recorded' : 'would-notify';
        if (notify && !alreadyRecorded) {
            const comment = await request(`${issuePath}/comments`, { method: 'POST', body: { body: notificationBody(result, matrix) } });
            if (!Number.isSafeInteger(comment.id) || comment.id <= 0) throw new Error('GitHub did not confirm the notification; inspect the issue before retrying.');
            notification = 'created';
        }
    }
    return { ...result, notification };
}

function summary(result) {
    if (!['open', 'closed'].includes(result.watchIssueState)) throw new Error('Invalid watch-issue state for report.');
    const state = result.watchIssueState === 'open' ? 'open' : 'closed';
    const notifications = {
        'not-needed': 'not-needed', 'already-recorded': 'already-recorded', 'would-notify': 'would-notify',
        created: 'created', 'blocked-closed-watch-issue': 'blocked-closed-watch-issue'
    };
    if (!Object.hasOwn(notifications, result.notification)) throw new Error('Invalid notification state for report.');
    return [
        '## Upstream release check', '',
        `Newest stable upstream release: ${result.latest ? `v${versionParts(result.latest.tag_name).join('.')}` : 'none'}.`,
        `Highest pinned upstream baseline: ${versionParts(result.highestBaseline).join('.')}.`,
        `Watch issue: #${issueNumber} (${state}).`,
        `Review needed: ${result.needsReview ? 'yes' : 'no'}. Notification: ${notifications[result.notification]}.`, '',
        'This check does not change migration baselines or establish compatibility.', ''
    ].join('\n');
}

async function runCli(args, { check = checkUpstream, env = process.env, log = console.log } = {}) {
    if (args.length > 1 || (args.length === 1 && !['--notify', '--dry-run'].includes(args[0]))) {
        throw new Error('Usage: node scripts/upstream-release-check.js [--dry-run|--notify]');
    }
    const result = await check({ notify: args[0] === '--notify', env });
    const report = summary(result);
    log(report);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, report);
    if (result.watchIssueState === 'closed') {
        throw new Error(`Upstream release watch issue #${issueNumber} is closed; reopen it or replace the configured watch issue.`);
    }
}

if (require.main === module) {
    runCli(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { versionParts, compareVersions, inspectReleases, githubJson, readPages, notificationBody, checkUpstream, summary, runCli };
