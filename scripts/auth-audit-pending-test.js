'use strict';

const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const service = require('../server/services/authAudit');

function fixture() {
    const database = new Database(':memory:');
    let time = Date.parse('2026-11-25T12:00:00Z');
    let unavailable = false;
    let reads = 0;
    const audit = service.createAuthAudit({
        getDb: () => { reads += 1; if (unavailable) throw new Error('Synthetic storage failure'); return database; },
        getSettings: async () => ({ authLogRetentionDays: 90, authLogMaxEntries: 1000 }),
        now: () => time, logger: { warn() {} }
    });
    return { database, audit, at: () => time, reads: () => reads,
        advance(ms) { time += ms; }, failStorage(value) { unavailable = value; } };
}
const activity = (id, event = 'sign_out') => ({ event, outcome: 'success', method: 'password',
    user: { id, username: `account-${id}` } });
const failure = () => ({ event: 'sign_in', outcome: 'failure', reason: 'rate_limited', context: { ip: '192.0.2.7' } });
const occurrences = (database, where = '1') =>
    database.prepare(`SELECT COALESCE(SUM(occurrences),0) n FROM auth_events WHERE ${where}`).get().n;

async function testReadsShowGroupedCountsBeforeThePeriodicFlush() {
    const f = fixture();
    try {
        await f.audit.prune();
        for (let i = 0; i < 8; i++) f.audit.record(failure());
        const first = f.audit.query({ event: 'failure_summary' });
        assert.equal(first.total, 1, 'A read shows the grouped failures without waiting for the flush.');
        assert.equal(first.entries[0].occurrences, 8 - service.FAILURE_SOURCE_LIMIT);
        assert.equal(first.pendingGroupedEvents, 0);

        f.advance(10000);
        for (let i = 0; i < 4; i++) f.audit.record(failure());
        const second = f.audit.query({ event: 'failure_summary' }).entries[0];
        assert.equal(second.id, first.entries[0].id, 'Later reads update the same summary row.');
        assert.equal(second.occurrences, 7);
        assert.equal(second.firstAt, first.entries[0].firstAt);
        assert.equal(Date.parse(second.lastAt), f.at());

        assert.equal(f.audit.flushPending(), true);
        f.audit.shutdown();
        assert.equal(occurrences(f.database), 12, 'The periodic flush and shutdown do not count events twice.');
        assert.equal(f.audit.query({ event: 'failure_summary' }).entries[0].occurrences, 7);
    } finally { await f.audit.prune(); f.database.close(); }
}

async function testInterleavedActivityIsCountedExactlyOnce() {
    const f = fixture();
    try {
        await f.audit.prune();
        let recorded = 0;
        for (let round = 0; round < 20; round++) {
            for (let i = 0; i < 7; i++) { f.audit.record(activity(7)); recorded += 1; }
            const result = f.audit.query({ account: 'account-7', event: 'sign_out', pageSize: 100 });
            assert.equal(result.pendingGroupedEvents, 0);
            assert.equal(result.entries.reduce((sum, entry) => sum + entry.occurrences, 0), recorded,
                `Read ${round} sees every recorded event exactly once.`);
            if (round % 3 === 0) f.audit.flushPending();
            f.advance(1000);
        }
        f.audit.shutdown();
        assert.equal(occurrences(f.database), recorded);
        const summaries = f.audit.query({ event: 'activity_summary' });
        assert.equal(summaries.total, 1, 'Reads do not create extra summary rows within an hour.');
        assert.equal(summaries.entries[0].occurrences, recorded - service.ACTIVITY_ACCOUNT_LIMIT);
    } finally { await f.audit.prune(); f.database.close(); }
}

async function testFiltersAndPagingIncludeFreshSummaries() {
    const f = fixture();
    try {
        await f.audit.prune();
        for (let i = 0; i < 13; i++) f.audit.record(activity(3, 'sign_in'));
        for (let i = 0; i < 6; i++) f.audit.record(failure());
        assert.equal(f.audit.query({ pageSize: 5 }).total, 12 + 1 + 5 + 1);
        assert.equal(f.audit.query({ pageSize: 5, page: 4 }).entries.length, 4);
        assert.equal(f.audit.query({ outcome: 'failure' }).total, 5 + 1);
        assert.equal(f.audit.query({ account: 'ACCOUNT-3', event: 'sign_in' }).total, 13);
        assert.equal(f.audit.query({ from: f.at(), to: f.at() }).total, 19);
        assert.equal(f.audit.query({ from: f.at() + 1 }).total, 0);
    } finally { await f.audit.prune(); f.database.close(); }
}

async function testHourBoundaryKeepsPeriods() {
    const f = fixture();
    try {
        await f.audit.prune();
        f.advance(service.SUMMARY_PERIOD_MS - 5000);
        for (let i = 0; i < 13; i++) f.audit.record(activity(4));
        f.advance(10000);
        assert.equal(f.audit.query({ event: 'activity_summary' }).total, 1,
            'Counts from the previous hour are saved in that hour\'s summary.');
        f.advance(service.FAILURE_WINDOW_MS);
        for (let i = 0; i < 13; i++) f.audit.record(activity(4));
        const summaries = f.audit.query({ event: 'activity_summary' }).entries;
        assert.equal(summaries.length, 2);
        assert.deepEqual(summaries.map(entry => entry.occurrences), [1, 1]);
        assert.equal(occurrences(f.database), 26);
    } finally { await f.audit.prune(); f.database.close(); }
}

async function testFailedFlushIsReportedAndNotRetriedOnEveryRead() {
    const f = fixture();
    try {
        await f.audit.prune();
        for (let i = 0; i < 8; i++) f.audit.record(failure());
        f.failStorage(true);
        assert.equal(f.audit.flushPending(), false);
        f.failStorage(false);
        const before = f.reads();
        const delayed = f.audit.query();
        assert.equal(delayed.pendingGroupedEvents, 3, 'Unsaved grouped events are reported to the reader.');
        assert.equal(delayed.total, service.FAILURE_SOURCE_LIMIT);
        for (let i = 0; i < 50; i++) f.audit.query();
        assert.equal(f.reads() - before, 51, 'Reads inside the retry backoff do not attempt a summary write.');
        assert.equal(occurrences(f.database), service.FAILURE_SOURCE_LIMIT);

        f.advance(service.SUMMARY_FLUSH_MS);
        const recovered = f.audit.query();
        assert.equal(recovered.pendingGroupedEvents, 0);
        assert.equal(occurrences(f.database), 8, 'Pending counts are saved once after the backoff.');
        f.audit.shutdown();
        assert.equal(occurrences(f.database), 8);
    } finally { f.failStorage(false); await f.audit.prune(); f.database.close(); }
}

(async () => {
    await testReadsShowGroupedCountsBeforeThePeriodicFlush();
    await testInterleavedActivityIsCountedExactlyOnce();
    await testFiltersAndPagingIncludeFreshSummaries();
    await testHourBoundaryKeepsPeriods();
    await testFailedFlushIsReportedAndNotRetriedOnEveryRead();
    console.log('Prompt grouped sign-in counts, exactly-once flushing and bounded retry tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
