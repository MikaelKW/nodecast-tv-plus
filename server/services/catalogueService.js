const { getDb, catalogueRevisions } = require('../db/sqlite');

const SCHEMA_VERSION = 1;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
const MAX_SEARCH_LENGTH = 200;
const UNCATEGORIZED_ID = '__uncategorized__';

// The fixed type predicate matches the partial Home index. Playback and
// visibility selection remain independent of the index.
const RECENT_ITEMS_SQL = `
    SELECT * FROM playlist_items p
    WHERE p.type = ?
      AND p.is_hidden = 0
      AND p.type IN ('movie', 'series')
      AND NOT EXISTS (
          SELECT 1 FROM categories c
          WHERE c.source_id = p.source_id
            AND c.category_id = p.category_id
            AND c.type = p.type
            AND c.is_hidden = 1
      )
    ORDER BY p.added_at DESC
    LIMIT ?
`;

function invalidRequest(message) {
    const error = new Error(message);
    error.statusCode = 400;
    return error;
}

function parseLimit(value) {
    if (value === undefined || value === null || value === '') return DEFAULT_PAGE_SIZE;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_SIZE) {
        throw invalidRequest(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
    return parsed;
}

function encodeCursor(row, sort) {
    return Buffer.from(JSON.stringify({
        sort,
        missingNumber: row.channel_number === null ? 1 : 0,
        channelNumber: row.channel_number ?? 0,
        name: row.name,
        itemId: row.item_id
    }))
        .toString('base64url');
}

function decodeCursor(value, sort) {
    if (!value) return null;
    if (typeof value !== 'string' || value.length > 2048) {
        throw invalidRequest('Invalid catalogue cursor');
    }

    try {
        const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
        if (typeof parsed.name !== 'string' || typeof parsed.itemId !== 'string') {
            throw new Error('Invalid cursor shape');
        }
        if (parsed.sort && parsed.sort !== sort) throw new Error('Cursor sort mismatch');
        if (sort === 'number' && (
            ![0, 1].includes(parsed.missingNumber)
            || typeof parsed.channelNumber !== 'number'
            || !Number.isFinite(parsed.channelNumber)
        )) throw new Error('Invalid numbered cursor');
        return parsed;
    } catch {
        throw invalidRequest('Invalid catalogue cursor');
    }
}

function escapeLike(value) {
    return value.replace(/[\\%_]/g, character => `\\${character}`);
}

function parseData(value) {
    try {
        return JSON.parse(value || '{}');
    } catch {
        return {};
    }
}

function formatLiveChannel(row) {
    const data = parseData(row.data);
    return {
        ...data,
        stream_id: row.item_id,
        name: row.name,
        stream_icon: row.stream_icon,
        stream_url: row.stream_url || data.stream_url || data.url || null,
        category_id: row.category_id,
        category_name: row.category_name || 'Uncategorized',
        container_extension: row.container_extension,
        channel_number: row.channel_number,
        epg_channel_id: data.epg_channel_id || data.tvgId || null
    };
}

function getLiveChannel(sourceId, itemId) {
    if (typeof itemId !== 'string' || !itemId || itemId.length > 512) {
        throw invalidRequest('Valid channel itemId required');
    }
    const row = getDb().prepare(`
        SELECT
            p.item_id,
            p.name,
            p.category_id,
            COALESCE(c.name, 'Uncategorized') AS category_name,
            p.stream_icon,
            p.stream_url,
            p.container_extension,
            p.channel_number,
            p.data
        FROM playlist_items p
        LEFT JOIN categories c
            ON c.source_id = p.source_id
           AND c.type = p.type
           AND c.category_id = p.category_id
        WHERE p.source_id = ?
          AND p.item_id = ?
          AND p.type = 'live'
          AND p.is_hidden = 0
          AND COALESCE(c.is_hidden, 0) = 0
        LIMIT 1
    `).get(sourceId, itemId);
    return row ? formatLiveChannel(row) : null;
}

function getLiveSummary(sourceId) {
    const db = getDb();
    const revision = catalogueRevisions.get(sourceId);
    const rows = db.prepare(`
        SELECT
            CASE
                WHEN c.category_id IS NULL THEN '${UNCATEGORIZED_ID}'
                ELSE c.category_id
            END AS category_id,
            COALESCE(c.name, 'Uncategorized') AS category_name,
            COUNT(*) AS item_count
        FROM playlist_items p
        LEFT JOIN categories c
            ON c.source_id = p.source_id
           AND c.type = p.type
           AND c.category_id = p.category_id
        WHERE p.source_id = ?
          AND p.type = 'live'
          AND p.is_hidden = 0
          AND COALESCE(c.is_hidden, 0) = 0
        GROUP BY
            CASE
                WHEN c.category_id IS NULL THEN '${UNCATEGORIZED_ID}'
                ELSE c.category_id
            END,
            COALESCE(c.name, 'Uncategorized')
        ORDER BY category_name COLLATE NOCASE, category_id
    `).all(sourceId);

    return {
        schemaVersion: SCHEMA_VERSION,
        revision: revision.revision,
        updatedAt: revision.updated_at,
        sourceId,
        contentType: 'live',
        totalChannels: rows.reduce((total, row) => total + row.item_count, 0),
        groups: rows.map(row => ({
            id: String(row.category_id),
            name: row.category_name,
            count: row.item_count
        }))
    };
}

function getLiveChannelPage(sourceId, options = {}) {
    const db = getDb();
    const limit = parseLimit(options.limit);
    const sort = options.sort === undefined || options.sort === null || options.sort === ''
        ? 'name'
        : String(options.sort);
    if (!['name', 'number'].includes(sort)) {
        throw invalidRequest('sort must be either name or number');
    }
    const cursor = decodeCursor(options.cursor, sort);
    const categoryId = options.categoryId === undefined || options.categoryId === null
        ? null
        : String(options.categoryId);
    const query = options.query === undefined || options.query === null
        ? ''
        : String(options.query).trim();

    if (query.length > MAX_SEARCH_LENGTH) {
        throw invalidRequest(`query must contain at most ${MAX_SEARCH_LENGTH} characters`);
    }

    const where = [
        'p.source_id = ?',
        "p.type = 'live'",
        'p.is_hidden = 0',
        'COALESCE(c.is_hidden, 0) = 0'
    ];
    const params = [sourceId];

    if (categoryId === UNCATEGORIZED_ID) {
        where.push('c.category_id IS NULL');
    } else if (categoryId) {
        where.push('p.category_id = ?');
        params.push(categoryId);
    }

    if (query) {
        const pattern = `%${escapeLike(query)}%`;
        where.push(`(
            p.name LIKE ? ESCAPE '\\' COLLATE NOCASE
            OR COALESCE(c.name, 'Uncategorized') LIKE ? ESCAPE '\\' COLLATE NOCASE
        )`);
        params.push(pattern, pattern);
    }

    // The first search page carries complete per-group counts so the client
    // can keep rendering bounded result pages without presenting the number
    // currently loaded as though it were the total number of matches.
    let matchGroups;
    if (query && !cursor && options.includeGroupCounts !== false) {
        const countRows = db.prepare(`
            SELECT
                COALESCE(c.name, 'Uncategorized') AS category_name,
                COUNT(*) AS item_count
            FROM playlist_items p
            LEFT JOIN categories c
                ON c.source_id = p.source_id
               AND c.type = p.type
               AND c.category_id = p.category_id
            WHERE ${where.join('\n              AND ')}
            GROUP BY COALESCE(c.name, 'Uncategorized')
            ORDER BY category_name COLLATE NOCASE
        `).all(...params);
        matchGroups = countRows.map(row => ({
            name: row.category_name,
            count: row.item_count
        }));
    }

    if (cursor && sort === 'name') {
        where.push(`(
            p.name COLLATE NOCASE > ? COLLATE NOCASE
            OR (p.name COLLATE NOCASE = ? COLLATE NOCASE AND p.item_id > ?)
        )`);
        params.push(cursor.name, cursor.name, cursor.itemId);
    } else if (cursor) {
        const missingNumber = '(p.channel_number IS NULL)';
        if (cursor.missingNumber === 1) {
            where.push(`(
                ${missingNumber} = 1
                AND (
                    p.name COLLATE NOCASE > ? COLLATE NOCASE
                    OR (p.name COLLATE NOCASE = ? COLLATE NOCASE AND p.item_id > ?)
                )
            )`);
            params.push(cursor.name, cursor.name, cursor.itemId);
        } else {
            where.push(`(
                ${missingNumber} > 0
                OR (${missingNumber} = 0 AND p.channel_number > ?)
                OR (${missingNumber} = 0 AND p.channel_number = ? AND p.name COLLATE NOCASE > ? COLLATE NOCASE)
                OR (${missingNumber} = 0 AND p.channel_number = ? AND p.name COLLATE NOCASE = ? COLLATE NOCASE AND p.item_id > ?)
            )`);
            params.push(
                cursor.channelNumber,
                cursor.channelNumber, cursor.name,
                cursor.channelNumber, cursor.name, cursor.itemId
            );
        }
    }

    params.push(limit + 1);
    const rows = db.prepare(`
        SELECT
            p.item_id,
            p.name,
            p.category_id,
            COALESCE(c.name, 'Uncategorized') AS category_name,
            p.stream_icon,
            p.stream_url,
            p.container_extension,
            p.channel_number,
            p.data
        FROM playlist_items p
        LEFT JOIN categories c
            ON c.source_id = p.source_id
           AND c.type = p.type
           AND c.category_id = p.category_id
        WHERE ${where.join('\n          AND ')}
        ORDER BY ${sort === 'number' ? `
            (p.channel_number IS NULL),
            p.channel_number,
            p.name COLLATE NOCASE,
            p.item_id
        ` : 'p.name COLLATE NOCASE, p.item_id'}
        LIMIT ?
    `).all(...params);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const revision = catalogueRevisions.get(sourceId);

    return {
        schemaVersion: SCHEMA_VERSION,
        revision: revision.revision,
        sourceId,
        contentType: 'live',
        categoryId,
        query,
        sort,
        matchGroups,
        items: pageRows.map(formatLiveChannel),
        hasMore,
        nextCursor: hasMore ? encodeCursor(pageRows[pageRows.length - 1], sort) : null
    };
}

module.exports = {
    RECENT_ITEMS_SQL,
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    UNCATEGORIZED_ID,
    getLiveSummary,
    getLiveChannelPage,
    getLiveChannel
};
