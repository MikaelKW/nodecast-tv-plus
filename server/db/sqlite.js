const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { migrateCatalogueIdentities } = require('./catalogueIdentityMigration');
const { buildHistoryRecordId } = require('../services/historyPolicy');

const dataDir = process.env.NODECAST_DATA_DIR
    ? path.resolve(process.env.NODECAST_DATA_DIR)
    : path.join(__dirname, '..', '..', 'data');
const dbPath = path.join(dataDir, 'content.db');

// Ensure data directory exists
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

let db;

function getDb() {
    if (!db) {
        console.log('[SQLite] Opening database at', dbPath);
        db = new Database(dbPath);
        try {
            // Optimize performance
            db.pragma('journal_mode = WAL');
            db.pragma('synchronous = NORMAL');
            initSchema();
        } catch (error) {
            db.close();
            db = undefined;
            throw error;
        }
    }
    return db;
}

function initSchema() {
    if (!db) throw new Error('Database not initialized');

    // Categories (Groups)
    db.exec(`
        CREATE TABLE IF NOT EXISTS categories (
            id TEXT PRIMARY KEY, -- Composite key: sourceId:type:categoryId
            source_id INTEGER NOT NULL,
            category_id TEXT NOT NULL,
            type TEXT NOT NULL, -- 'live', 'movie', 'series'
            name TEXT NOT NULL,
            parent_id TEXT, -- For nested categories
            is_hidden INTEGER DEFAULT 0,
            data JSON -- Extra provider data
        );
        CREATE INDEX IF NOT EXISTS idx_categories_source_type ON categories(source_id, type);
        CREATE INDEX IF NOT EXISTS idx_categories_source_type_category
            ON categories(source_id, type, category_id);
    `);

    // Playlist Items (Channels, Movies, Series, Episodes)
    db.exec(`
        CREATE TABLE IF NOT EXISTS playlist_items (
            id TEXT PRIMARY KEY, -- Composite key: sourceId:type:itemId
            source_id INTEGER NOT NULL,
            item_id TEXT NOT NULL, -- Original ID from provider
            type TEXT NOT NULL, -- 'live', 'movie', 'series', 'episode'
            name TEXT NOT NULL,
            category_id TEXT, -- maps to categories.category_id (not our composite id)
            parent_id TEXT, -- For episodes -> series_id
            
            -- Common Media Fields
            stream_icon TEXT,
            stream_url TEXT, -- Direct link if available
            container_extension TEXT,
            channel_number REAL,
            
            -- VOD/Series Specific
            rating REAL,
            year TEXT,
            added_at TEXT,
            
            -- App State
            is_hidden INTEGER DEFAULT 0,
            is_favorite INTEGER DEFAULT 0,
            
            data JSON -- Full original JSON object
        );
        CREATE INDEX IF NOT EXISTS idx_items_source_type ON playlist_items(source_id, type);
        CREATE INDEX IF NOT EXISTS idx_items_category ON playlist_items(source_id, category_id);
        CREATE INDEX IF NOT EXISTS idx_items_source_type_item
            ON playlist_items(source_id, type, item_id);
        CREATE INDEX IF NOT EXISTS idx_items_source_type_category_hidden
            ON playlist_items(source_id, type, category_id, is_hidden);
        CREATE INDEX IF NOT EXISTS idx_items_source_type_hidden_name
            ON playlist_items(source_id, type, is_hidden, name COLLATE NOCASE, item_id);
        CREATE INDEX IF NOT EXISTS idx_items_source_type_category_hidden_name
            ON playlist_items(source_id, type, category_id, is_hidden, name COLLATE NOCASE, item_id);
        CREATE INDEX IF NOT EXISTS idx_items_stream_url
            ON playlist_items(stream_url)
            WHERE stream_url IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_items_stream_icon
            ON playlist_items(stream_icon)
            WHERE stream_icon IS NOT NULL;
        CREATE TABLE IF NOT EXISTS schema_migrations (
            name TEXT PRIMARY KEY,
            applied_at INTEGER NOT NULL
        );
    `);

    migrateLiveChannelNumbers();
    migrateStoredM3uMediaUrls();
    migrateCatalogueIdentities(db);

    // Home only requests visible movies and series, not live channels.
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_recent_visible_vod
            ON playlist_items(type, added_at DESC)
            WHERE is_hidden = 0 AND type IN ('movie', 'series');
    `);

    // EPG Programs
    // Optimized for range queries
    db.exec(`
        CREATE TABLE IF NOT EXISTS epg_programs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            channel_id TEXT NOT NULL, -- matches playlist_items.id if possible, or mapping key
            source_id INTEGER NOT NULL,
            start_time INTEGER NOT NULL, -- Unix timestamp (ms)
            end_time INTEGER NOT NULL,   -- Unix timestamp (ms)
            title TEXT,
            description TEXT,
            data JSON
        );
        CREATE INDEX IF NOT EXISTS idx_epg_channel_time ON epg_programs(channel_id, start_time, end_time);
        CREATE INDEX IF NOT EXISTS idx_epg_cleanup ON epg_programs(end_time); -- For deleting old programs
        CREATE INDEX IF NOT EXISTS idx_epg_source_start
            ON epg_programs(source_id, start_time, end_time, channel_id, title);
    `);

    // Sync Status
    db.exec(`
        CREATE TABLE IF NOT EXISTS sync_status (
            source_id INTEGER NOT NULL,
            type TEXT NOT NULL, -- 'live', 'vod', 'series', 'epg'
            last_sync INTEGER NOT NULL,
            status TEXT, -- 'success', 'error', 'syncing'
            error TEXT,
            PRIMARY KEY (source_id, type)
        );
    `);

    // Default visibility for content discovered during later provider syncs.
    // This preserves a staged "hide all" or "show all" choice when a large
    // playlist adds or renumbers items after the choice was saved.
    db.exec(`
        CREATE TABLE IF NOT EXISTS content_visibility_defaults (
            source_id INTEGER NOT NULL,
            type TEXT NOT NULL,
            is_hidden INTEGER NOT NULL DEFAULT 0 CHECK (is_hidden IN (0, 1)),
            PRIMARY KEY (source_id, type)
        );
    `);

    // Monotonic source revisions let clients invalidate compact catalogue
    // summaries and pages without downloading the full catalogue first.
    db.exec(`
        CREATE TABLE IF NOT EXISTS catalogue_revisions (
            source_id INTEGER PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
        );
    `);

    // User Favorites (per-user)
    db.exec(`
        CREATE TABLE IF NOT EXISTS favorites (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            source_id INTEGER NOT NULL,
            item_id TEXT NOT NULL,
            item_type TEXT NOT NULL, -- 'channel', 'movie', 'series'
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, source_id, item_id, item_type)
        );
        CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_id);
        CREATE INDEX IF NOT EXISTS idx_favorites_user_type ON favorites(user_id, item_type);
    `);

    // Watch History (per-user)
    db.exec(`
        CREATE TABLE IF NOT EXISTS watch_history (
            id TEXT PRIMARY KEY, -- Composite key: user_id:source_id:item_type:item_id
            user_id INTEGER NOT NULL,
            source_id INTEGER, -- Source ID for Xtream/M3U
            item_type TEXT NOT NULL, -- 'movie', 'episode'
            item_id TEXT NOT NULL, -- The original item ID (stream_id or composite)
            parent_id TEXT, -- For episodes (series ID)
            progress INTEGER DEFAULT 0, -- Current position in seconds
            duration INTEGER DEFAULT 0, -- Total duration in seconds
            updated_at INTEGER NOT NULL, -- Timestamp
            data JSON -- Snapshot of item data (title, poster, etc)
        );
        CREATE INDEX IF NOT EXISTS idx_history_user_updated ON watch_history(user_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_history_user_item ON watch_history(user_id, item_id);
    `);

    // Migration: Add source_id column if missing (for existing databases)
    try {
        db.exec(`ALTER TABLE watch_history ADD COLUMN source_id INTEGER`);
        console.log('[SQLite] Added source_id column to watch_history');
    } catch (e) {
        // Column already exists, ignore
    }

    migrateWatchHistoryIdentity();

    console.log('[SQLite] Schema initialized');
}

function legacyHistorySourceId(data) {
    try {
        const sourceId = Number(JSON.parse(data || '{}').sourceId);
        return Number.isSafeInteger(sourceId) && sourceId > 0 ? sourceId : null;
    } catch {
        return null;
    }
}

// Earlier releases keyed watch history as `userId:itemId`, so a movie and an
// episode, or the same ID from two sources, shared one record. Rekey the
// surviving records from their stored source and type. Progress that was
// already overwritten by another item cannot be recovered from that record.
// The scan only matches legacy keys, so it is safe to repeat on every start,
// including after an older release has written legacy records again.
function migrateWatchHistoryIdentity() {
    const legacyRows = db.prepare(`
        SELECT id, user_id, source_id, item_type, item_id, updated_at, data
        FROM watch_history
        WHERE id = CAST(user_id AS TEXT) || ':' || item_id
    `).all();
    if (legacyRows.length === 0) return;

    const findRecord = db.prepare(`
        SELECT id, user_id, source_id, item_type, item_id, updated_at
        FROM watch_history
        WHERE id = ?
    `);
    const deleteRecord = db.prepare('DELETE FROM watch_history WHERE id = ?');
    const rekeyRecord = db.prepare('UPDATE watch_history SET id = ?, source_id = ? WHERE id = ?');
    const moveRecord = db.prepare('UPDATE watch_history SET id = ? WHERE id = ?');
    // A legacy key can equal another legacy row's new key (for example item
    // `77` and item `9001:movie:77`). Moving every legacy row aside first means
    // no legacy key can block a destination, whatever the row order.
    const pendingId = id => `legacy-migration\u0000${id}`;

    const applyMigration = db.transaction(() => {
        for (const row of legacyRows) moveRecord.run(pendingId(row.id), row.id);
        let migrated = 0;
        for (const legacyRow of legacyRows) {
            const row = { ...legacyRow, id: pendingId(legacyRow.id) };
            // Records saved before source_id existed kept the source only in
            // their metadata. Resuming them saves under the sourced identity,
            // so adopt it here instead of leaving a duplicate behind.
            const sourceId = row.source_id ?? legacyHistorySourceId(row.data);
            const id = buildHistoryRecordId(row.user_id, {
                sourceId,
                itemType: row.item_type,
                itemId: row.item_id
            });
            const existing = findRecord.get(id);
            if (existing) {
                const sameItem = existing.user_id === row.user_id
                    && existing.source_id === sourceId
                    && existing.item_type === row.item_type
                    && existing.item_id === row.item_id;
                if (!sameItem) {
                    // Identities are unambiguous, so this is not expected. Keep
                    // the record under its original key rather than losing it.
                    if (!findRecord.get(legacyRow.id)) moveRecord.run(legacyRow.id, row.id);
                    else console.warn(`[SQLite] Could not migrate watch-history record ${legacyRow.id}`);
                    continue;
                }
                // An older release wrote this item again after an upgrade.
                // Keep whichever copy holds the latest progress.
                if (existing.updated_at >= row.updated_at) {
                    deleteRecord.run(row.id);
                    migrated += 1;
                    continue;
                }
                deleteRecord.run(id);
            }
            rekeyRecord.run(id, sourceId, row.id);
            migrated += 1;
        }
        return migrated;
    });

    const migrated = applyMigration();
    if (migrated > 0) {
        console.log(`[SQLite] Migrated ${migrated} watch-history records to source and type identities`);
    }
}

function migrateLiveChannelNumbers() {
    const columns = db.prepare('PRAGMA table_info(playlist_items)').all();
    if (!columns.some(column => column.name === 'channel_number')) {
        db.exec('ALTER TABLE playlist_items ADD COLUMN channel_number REAL');
    }

    const migrationName = 'backfill-live-channel-number-v1';
    const alreadyApplied = db.prepare(
        'SELECT 1 FROM schema_migrations WHERE name = ?'
    ).get(migrationName);

    if (!alreadyApplied) {
        db.transaction(() => {
            db.prepare(`
                UPDATE playlist_items
                SET channel_number = CASE WHEN json_valid(data) THEN
                    CASE
                        WHEN json_type(data, '$.num') IN ('integer', 'real')
                            THEN json_extract(data, '$.num')
                        WHEN json_type(data, '$.channel_num') IN ('integer', 'real')
                            THEN json_extract(data, '$.channel_num')
                        WHEN json_type(data, '$.tvgChno') IN ('integer', 'real')
                            THEN json_extract(data, '$.tvgChno')
                        ELSE channel_number
                    END
                ELSE channel_number END
                WHERE type = 'live'
                  AND channel_number IS NULL
            `).run();
            db.prepare(`
                INSERT INTO schema_migrations (name, applied_at)
                VALUES (?, ?)
            `).run(migrationName, Date.now());
        })();
    }

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_items_source_type_hidden_channel_order
            ON playlist_items(
                source_id,
                type,
                is_hidden,
                (channel_number IS NULL),
                channel_number,
                name COLLATE NOCASE,
                item_id
            )
    `);
}

function migrateStoredM3uMediaUrls() {
    const migrationName = 'backfill-m3u-stream-url-column-v1';
    const alreadyApplied = db.prepare(
        'SELECT 1 FROM schema_migrations WHERE name = ?'
    ).get(migrationName);
    if (alreadyApplied) return;

    const applyMigration = db.transaction(() => {
        const result = db.prepare(`
            UPDATE playlist_items
            SET stream_url = CASE
                WHEN json_type(data, '$.stream_url') = 'text'
                    THEN json_extract(data, '$.stream_url')
                WHEN json_type(data, '$.url') = 'text'
                    THEN json_extract(data, '$.url')
                ELSE stream_url
            END
            WHERE type = 'live'
              AND (stream_url IS NULL OR stream_url = '')
              AND CASE
                    WHEN json_valid(data) THEN
                        json_type(data, '$.stream_url') = 'text'
                        OR json_type(data, '$.url') = 'text'
                    ELSE 0
                  END
        `).run();
        db.prepare(`
            INSERT INTO schema_migrations (name, applied_at)
            VALUES (?, ?)
        `).run(migrationName, Date.now());
        return result.changes;
    });

    const backfilled = applyMigration();
    if (backfilled > 0) {
        console.log(`[SQLite] Indexed ${backfilled} existing M3U media URLs`);
    }
}

// ============================================================
// Favorites CRUD Operations
// ============================================================
const favorites = {
    getAll(userId, sourceId = null, itemType = null) {
        const db = getDb();
        let sql = 'SELECT * FROM favorites WHERE user_id = ?';
        const params = [userId];

        if (sourceId) {
            sql += ' AND source_id = ?';
            params.push(sourceId);
        }
        if (itemType) {
            sql += ' AND item_type = ?';
            params.push(itemType);
        }

        sql += ' ORDER BY created_at DESC';
        return db.prepare(sql).all(...params);
    },

    add(userId, sourceId, itemId, itemType = 'channel') {
        const db = getDb();
        const stmt = db.prepare(`
            INSERT OR IGNORE INTO favorites (user_id, source_id, item_id, item_type)
            VALUES (?, ?, ?, ?)
        `);
        const result = stmt.run(userId, sourceId, itemId, itemType);
        return result.changes > 0;
    },

    remove(userId, sourceId, itemId, itemType = 'channel') {
        const db = getDb();
        const stmt = db.prepare(`
            DELETE FROM favorites 
            WHERE user_id = ? AND source_id = ? AND item_id = ? AND item_type = ?
        `);
        const result = stmt.run(userId, sourceId, itemId, itemType);
        return result.changes > 0;
    },

    isFavorite(userId, sourceId, itemId, itemType = 'channel') {
        const db = getDb();
        const row = db.prepare(`
            SELECT 1 FROM favorites 
            WHERE user_id = ? AND source_id = ? AND item_id = ? AND item_type = ?
        `).get(userId, sourceId, itemId, itemType);
        return !!row;
    },

    // Get all favorites for a user, grouped by type (for bulk checks)
    getAllAsSet(userId) {
        const db = getDb();
        const rows = db.prepare('SELECT source_id, item_id, item_type FROM favorites WHERE user_id = ?').all(userId);
        const set = new Set();
        for (const row of rows) {
            set.add(`${row.source_id}:${row.item_id}:${row.item_type}`);
        }
        return set;
    },

    getVisibleChannels(userId, limit = 100) {
        const db = getDb();
        const favoriteRows = db.prepare(`
            SELECT
                f.id AS favorite_id,
                f.source_id,
                f.item_id AS favorite_item_id
            FROM favorites f
            WHERE f.user_id = ?
              AND f.item_type = 'channel'
            ORDER BY f.created_at DESC, f.id DESC
            LIMIT ?
        `).all(userId, limit);
        const resolveChannel = db.prepare(`
            SELECT
                p.item_id,
                p.name,
                p.category_id,
                p.stream_icon,
                p.stream_url,
                p.data,
                c.name AS category_name
            FROM playlist_items p
            LEFT JOIN categories c
                ON c.source_id = p.source_id
               AND c.type = p.type
               AND c.category_id = p.category_id
            WHERE p.source_id = ?
              AND p.type = 'live'
              AND p.item_id = ?
              AND p.is_hidden = 0
              AND COALESCE(c.is_hidden, 0) = 0
            LIMIT 1
        `);
        const channels = [];

        for (const favorite of favoriteRows) {
            const compositePrefixes = [
                `m3u_${favorite.source_id}_`,
                `xtream_${favorite.source_id}_`
            ];
            const candidates = [String(favorite.favorite_item_id)];
            for (const prefix of compositePrefixes) {
                if (candidates[0].startsWith(prefix)) {
                    candidates.push(candidates[0].slice(prefix.length));
                }
            }

            let channel = null;
            for (const itemId of candidates) {
                channel = resolveChannel.get(favorite.source_id, itemId);
                if (channel) break;
            }
            if (!channel) continue;

            channels.push({
                favorite_id: favorite.favorite_id,
                source_id: favorite.source_id,
                ...channel
            });
        }

        return channels;
    }
};

const catalogueRevisions = {
    get(sourceId) {
        const row = getDb().prepare(
            'SELECT revision, updated_at FROM catalogue_revisions WHERE source_id = ?'
        ).get(sourceId);
        return row || { revision: 0, updated_at: null };
    },

    bump(sourceId) {
        const now = Date.now();
        getDb().prepare(`
            INSERT INTO catalogue_revisions (source_id, revision, updated_at)
            VALUES (?, 1, ?)
            ON CONFLICT(source_id) DO UPDATE SET
                revision = catalogue_revisions.revision + 1,
                updated_at = excluded.updated_at
        `).run(sourceId, now);
        return this.get(sourceId);
    },

    remove(sourceId) {
        return getDb().prepare(
            'DELETE FROM catalogue_revisions WHERE source_id = ?'
        ).run(sourceId).changes > 0;
    }
};

module.exports = {
    getDb,
    initSchema,
    favorites,
    catalogueRevisions
};
