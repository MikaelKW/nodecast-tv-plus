const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('recent movies and series use the partial index without changing visible results', () => {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const directory = fs.mkdtempSync(path.join(tempRoot, 'nodecast-recent-index-'));
    process.env.NODECAST_DATA_DIR = directory;
    let db;
    try {
        const { getDb, initSchema } = require('../server/db/sqlite');
        const { RECENT_ITEMS_SQL } = require('../server/services/catalogueService');
        db = getDb();
        const putCategory = db.prepare(`
            INSERT INTO categories(id, source_id, category_id, type, name, is_hidden)
            VALUES (?, ?, ?, ?, ?, ?)
        `);
        const putItem = db.prepare(`
            INSERT INTO playlist_items(id, source_id, item_id, type, name, category_id, added_at, is_hidden, data)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}')
        `);
        const add = (source, type, id, category, order, hidden = 0) => {
            putItem.run(`${source}:${type}:${id}`, source, String(id), type, `Fixture ${id}`,
                category, new Date(Date.UTC(2026, 0, 1) + order * 1000).toISOString(), hidden);
        };
        db.transaction(() => {
            for (const [type, count] of [['movie', 50000], ['series', 15000]]) {
                putCategory.run(`1:${type}:shared`, 1, 'shared', type, 'Hidden in source one', 1);
                putCategory.run(`2:${type}:shared`, 2, 'shared', type, 'Visible in source two', 0);
                for (let i = 0; i < count; i++) add(2, type, i, 'shared', i);
                add(1, type, 'hidden-category', 'shared', 70003);
                add(2, type, 'hidden-item', 'shared', 70002, 1);
                add(2, type, 'visible', 'shared', 70001);
            }
            add(2, 'live', 'not-vod', null, 70004);
        })();

        const read = type => db.prepare(RECENT_ITEMS_SQL).all(type, 12).map(row => row.item_id);
        // Model an existing installation with a populated catalogue but no new index.
        db.exec('DROP INDEX idx_recent_visible_vod');
        const before = { movie: read('movie'), series: read('series') };

        initSchema();
        for (const type of ['movie', 'series']) {
            const plan = db.prepare('EXPLAIN QUERY PLAN ' + RECENT_ITEMS_SQL).all(type, 12)
                .map(row => row.detail).join('\n');
            assert.match(plan, /USING INDEX idx_recent_visible_vod/);
            assert.doesNotMatch(plan, /TEMP B-TREE FOR ORDER BY/);
            assert.deepEqual(read(type), before[type]);
            assert.equal(before[type].length, 12);
            assert.equal(before[type][0], 'visible');
            assert.equal(before[type].includes('hidden-item'), false);
            assert.equal(before[type].includes('hidden-category'), false);
        }

        initSchema();
        assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'idx_recent_visible_vod'").get().n, 1);
        assert.equal(db.prepare('SELECT count(*) AS n FROM playlist_items').get().n, 65007);
        assert.deepEqual(read('movie'), before.movie);
        assert.deepEqual(read('series'), before.series);
    } finally {
        db?.close();
        const target = fs.realpathSync(directory);
        assert.equal(path.dirname(target), tempRoot);
        assert.match(path.basename(target), /^nodecast-recent-index-/);
        fs.rmSync(target, { force: true, recursive: true });
    }
});
