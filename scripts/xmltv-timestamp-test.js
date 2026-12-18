const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const {
    parse,
    parseStreaming,
    parseXmltvDate
} = require('../server/services/epgParser');

function assertTimestamp(input, expected) {
    const parsed = parseXmltvDate(input);
    assert.ok(parsed instanceof Date, `${input} should produce a Date`);
    assert.equal(parsed.toISOString(), expected, input);
}

const fixture = readFileSync(join(__dirname, 'fixtures', 'xmltv-timestamps.xml'));

function* chunks(bytes, size) {
    for (let offset = 0; offset < bytes.length; offset += size) {
        yield bytes.subarray(offset, offset + size);
    }
}

async function collectStreaming(input) {
    const result = { channels: [], programmes: [], skippedProgrammes: 0 };

    for await (const batch of parseStreaming(Readable.from(input), 10)) {
        if (batch.channels) result.channels.push(...batch.channels);
        result.programmes.push(...batch.programmes);
        result.skippedProgrammes += batch.skippedProgrammes || 0;
    }

    return result;
}

test('parses supported XMLTV timestamp formats and UTC offsets', () => {
    assertTimestamp('20260714061234 +0000', '2026-07-14T06:12:34.000Z');
    assertTimestamp('202607140612 +0000', '2026-07-14T06:12:00.000Z');
    assertTimestamp('2026071406 -0500', '2026-07-14T11:00:00.000Z');
    assertTimestamp('20260714 +0230', '2026-07-13T21:30:00.000Z');
    assertTimestamp('202607', '2026-07-01T00:00:00.000Z');
    assertTimestamp('2026', '2026-01-01T00:00:00.000Z');
    assertTimestamp('20260714061234Z', '2026-07-14T06:12:34.000Z');
    assertTimestamp('20260714061234 +0530', '2026-07-14T00:42:34.000Z');
    assertTimestamp('2026-07-14T06:12:34+02:00', '2026-07-14T04:12:34.000Z');
});

test('rejects malformed timestamps and out-of-range components', () => {
    for (const invalid of [
        '',
        'not-a-timestamp',
        '20260230060000 +0000',
        '20261301060000 +0000',
        '20260714240000 +0000',
        '20260714066000 +0000',
        '20260714060060 +0000',
        '20260714060000 +2460',
        '20260714060 +0000',
        '2026-02-30T06:00:00Z',
        '2026-07-14T06:00:00+24:00'
    ]) {
        assert.equal(parseXmltvDate(invalid), null, `${invalid || '<empty>'} should be rejected`);
    }
});

function assertFixture(result) {
    assert.deepEqual(result.channels.map(({ id, name }) => ({ id, name })), [
        { id: 'timestamp.test', name: 'Timestamp Test' }
    ]);
    assert.deepEqual(result.programmes.map(programme => [
        programme.channelId, programme.title, programme.start.toISOString(), programme.stop.toISOString()
    ]), [
        ['timestamp.test', 'Seconds', '2026-07-14T06:00:00.000Z', '2026-07-14T06:30:00.000Z'],
        ['timestamp.test', 'Minutes', '2026-07-14T06:30:00.000Z', '2026-07-14T07:00:00.000Z']
    ]);
    assert.equal(result.programmes[0].description, 'Café & weather');
    assert.equal(result.skippedProgrammes, 2);
}

test('keeps valid programmes and skips invalid start and stop times in the buffered parser', { timeout: 5000 }, async () => {
    assertFixture(await parse(fixture.toString('utf8')));
});

for (const size of [fixture.length, 7, 1]) {
    const unit = size === 1 ? 'byte' : 'bytes';
    test(`streams the same fixture in chunks of ${size} ${unit}`, { timeout: 5000 }, async () => {
        assertFixture(await collectStreaming(chunks(fixture, size)));
    });
}
