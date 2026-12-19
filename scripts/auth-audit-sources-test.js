'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const Database = require('better-sqlite3');
const service = require('../server/services/authAudit');

function fixture() {
    const database = new Database(':memory:');
    let at = Date.parse('2026-11-26T12:00:00Z');
    const audit = service.createAuthAudit({
        getDb: () => database,
        getSettings: async () => ({ authLogRetentionDays: 90, authLogMaxEntries: 1000 }),
        now: () => at, logger: null
    });
    return { database, audit, advance(ms) { at += ms; } };
}

const failure = (ip, reason = 'invalid_password') => ({ event: 'sign_in', outcome: 'failure', reason,
    username: 'attempt', context: ip ? { ip } : {} });
const mfaFailure = (ip, index = 0) => ({ ...failure(ip, 'invalid_mfa_code'), method: 'password+totp',
    user: { id: 7, username: 'review-account' }, verifiedChallenge: true, challengeKey: `challenge-${index}` });

function summaries(audit, group = 'ordinary') {
    return audit.query({ event: 'failure_summary', pageSize: 100 }).entries.filter(entry => entry.retentionGroup === group);
}

function assertConsistent(summary) {
    const listed = summary.sources.addresses.reduce((sum, item) => sum + item.count, 0);
    assert.equal(listed + summary.sources.other, summary.occurrences, 'Listed counts plus other equal the summary total.');
    assert.ok(summary.sources.addresses.length <= service.SUMMARY_SOURCE_LIMIT, 'The address list is bounded.');
    assert.equal(summary.sources.partial, summary.sources.other > 0);
}

async function testExactBreakdownForFewSources() {
    const f = fixture();
    try {
        for (const ip of ['192.0.2.1', '192.0.2.2', '::ffff:192.0.2.3']) {
            for (let i = 0; i < 20; i++) f.audit.record(failure(ip));
        }
        assert.equal(f.audit.flushPending(), true);
        const [summary] = summaries(f.audit);
        assert.equal(summary.occurrences, 60 - 3 * service.FAILURE_SOURCE_LIMIT);
        assert.deepEqual(summary.sources.addresses, [
            { ip: '192.0.2.1', count: 15 }, { ip: '192.0.2.2', count: 15 }, { ip: '192.0.2.3', count: 15 }
        ]);
        assert.equal(summary.sources.other, 0);
        assert.equal(summary.sources.partial, false);
        assert.equal(summary.ip, null, 'The summary still has no single client address.');
    } finally { f.database.close(); }
}

async function testManyDistinctSourcesStayBounded() {
    const f = fixture();
    try {
        // A full window of individual entries, then 5,000 distinct addresses.
        for (let i = 0; i < service.FAILURE_LIMITS.ordinary; i++) f.audit.record(failure(`198.51.100.${i}`));
        for (let i = 0; i < 5000; i++) f.audit.record(failure(`2001:db8::${i.toString(16)}`));
        f.audit.record(failure(null));
        assert.equal(f.audit.flushPending(), true);
        const rows = f.database.prepare("SELECT source_counts FROM auth_events WHERE event='failure_summary'").all();
        assert.equal(rows.length, 1, 'Distinct addresses do not create extra summary rows.');
        assert.ok(rows[0].source_counts.length < 1024, 'The stored breakdown has a fixed upper size.');
        const [summary] = summaries(f.audit);
        assert.equal(summary.occurrences, 5001);
        assertConsistent(summary);
        assert.equal(summary.sources.addresses.length, service.SUMMARY_SOURCE_LIMIT);
        assert.equal(summary.sources.partial, true);
    } finally { f.database.close(); }
}

async function testMergeKeepsBusiestAddressesAndTotals() {
    const f = fixture();
    try {
        f.audit.record(failure('203.0.113.250'));
        for (let i = 0; i < service.FAILURE_LIMITS.ordinary - 1; i++) f.audit.record(failure(`198.51.100.${i}`));
        // First flush: ten quiet addresses with one grouped attempt each.
        for (let i = 0; i < 10; i++) f.audit.record(failure(`192.0.2.${i}`));
        f.audit.flushPending();
        // Second flush in the same hour: ten busier addresses.
        for (let i = 0; i < 10; i++) for (let n = 0; n < 3; n++) f.audit.record(failure(`203.0.113.${i}`));
        f.audit.flushPending();
        const all = summaries(f.audit);
        assert.equal(all.length, 1, 'Both flushes update the same hourly row.');
        const [summary] = all;
        assert.equal(summary.occurrences, 40);
        assertConsistent(summary);
        assert.ok(summary.sources.addresses.every(item => item.ip.startsWith('203.0.113.') && item.count === 3));
        assert.equal(summary.sources.other, 10);
    } finally { f.database.close(); }
}

async function testChallengedFailuresKeepSources() {
    const f = fixture();
    try {
        for (let i = 0; i < 12; i++) f.audit.record(mfaFailure('192.0.2.44'));
        f.audit.flushPending();
        const [summary] = summaries(f.audit, 'mfa');
        assert.equal(summary.occurrences, 12 - service.FAILURE_SOURCE_LIMIT);
        assert.deepEqual(summary.sources.addresses, [{ ip: '192.0.2.44', count: 7 }]);
        assert.equal(f.database.prepare("SELECT COUNT(*) n FROM auth_events WHERE source_counts IS NOT NULL AND event<>'failure_summary'").get().n, 0,
            'Individual entries do not carry a breakdown.');
    } finally { f.database.close(); }
}

async function testIpFilterMatchesBreakdown() {
    const f = fixture();
    try {
        for (let i = 0; i < 8; i++) f.audit.record(failure('192.0.2.77'));
        for (let i = 0; i < 8; i++) f.audit.record(failure('192.0.2.78'));
        f.audit.flushPending();
        assert.equal(f.audit.query({ ip: '192.0.2.77', event: 'failure_summary' }).total, 1);
        assert.equal(f.audit.query({ ip: '192.0.2.7', event: 'failure_summary' }).total, 1, 'Prefix matching applies.');
        assert.equal(f.audit.query({ ip: '198.51.100.1', event: 'failure_summary' }).total, 0);
        assert.equal(f.audit.query({ ip: '15', event: 'failure_summary' }).total, 0, 'Counts are not matched as addresses.');
        assert.equal(f.audit.query({ ip: '"]', event: 'failure_summary' }).total, 0, 'JSON syntax in a filter is matched literally.');
    } finally { f.database.close(); }
}

async function testUpgradedSummaryRows() {
    const database = new Database(':memory:');
    try {
        const at = Date.parse('2026-11-26T12:00:00Z');
        // A summary saved before source tracking existed.
        const legacy = service.createAuthAudit({ getDb: () => database, now: () => at, logger: null });
        for (let i = 0; i < 9; i++) legacy.record(failure('192.0.2.5'));
        legacy.flushPending();
        database.exec("UPDATE auth_events SET source_counts=NULL WHERE event='failure_summary'");
        assert.equal(summaries(legacy)[0].sources, null, 'A summary without a breakdown says so.');
        const restarted = service.createAuthAudit({ getDb: () => database, now: () => at + 1000, logger: null });
        for (let i = 0; i < 7; i++) restarted.record(failure('192.0.2.6'));
        restarted.flushPending();
        const [summary] = summaries(restarted);
        assert.equal(summary.occurrences, 6);
        assert.deepEqual(summary.sources.addresses, [{ ip: '192.0.2.6', count: 2 }]);
        assert.equal(summary.sources.other, 4, 'Earlier attempts stay counted as unrecorded addresses.');
        assertConsistent(summary);
    } finally { database.close(); }
}

async function sendFailures(trustProxy, count) {
    const f = fixture();
    const app = express();
    app.set('trust proxy', trustProxy);
    app.post('/login', (req, res) => {
        f.audit.recordRequest(req, { event: 'sign_in', outcome: 'failure', reason: 'invalid_password', username: 'attempt' });
        res.status(401).end();
    });
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const url = `http://127.0.0.1:${server.address().port}/login`;
        for (let i = 0; i < count; i++) {
            await fetch(url, { method: 'POST', headers: { 'X-Forwarded-For': '198.51.100.23' } });
        }
        f.audit.flushPending();
        return summaries(f.audit)[0];
    } finally {
        await new Promise(resolve => server.close(resolve));
        f.database.close();
    }
}

async function testTrustedProxyHandling() {
    const untrusted = await sendFailures(false, 8);
    assert.deepEqual(untrusted.sources.addresses, [{ ip: '127.0.0.1', count: 3 }],
        'An untrusted X-Forwarded-For header is not used as the client address.');
    const trusted = await sendFailures('loopback', 8);
    assert.deepEqual(trusted.sources.addresses, [{ ip: '198.51.100.23', count: 3 }],
        'A trusted proxy supplies the client address.');
}

(async () => {
    await testExactBreakdownForFewSources();
    await testManyDistinctSourcesStayBounded();
    await testMergeKeepsBusiestAddressesAndTotals();
    await testChallengedFailuresKeepSources();
    await testIpFilterMatchesBreakdown();
    await testUpgradedSummaryRows();
    await testTrustedProxyHandling();
    console.log('Authentication audit summary source tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
