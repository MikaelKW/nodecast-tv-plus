const express = require('express');
const { rateLimit } = require('express-rate-limit');
const router = express.Router();
const { sources } = require('../db');
const { getDb } = require('../db/sqlite'); // Import SQLite
const xtreamApi = require('../services/xtreamApi');
const epgParser = require('../services/epgParser');
const epgGuideData = require('../services/epgGuideData');
const cache = require('../services/cache');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const auth = require('../auth');
const { requestBasePath, withBasePath } = require('../config/basePath');
const { redactText, redactUrl } = require('../services/urlSecurity');
const { fetchWithPolicy } = require('../services/outboundSecurity');
const {
    allowedImageType,
    proxySafetyHeaders,
    sniffImageType,
    streamResponseType
} = require('../services/proxyContentTypes');
const {
    authorizeMediaUrl,
    configuredSourceUrls,
    signMediaUrl
} = require('../services/mediaAccess');
const {
    SingleFlight
} = require('../services/requestControls');
const catalogueService = require('../services/catalogueService');
const catchup = require('../services/catchup');

const logSafeError = (message, err) => console.error(message, redactText(err?.stack || err));
const MAX_HLS_MANIFEST_BYTES = 5 * 1024 * 1024;

async function collectResponseWithLimit(firstChunk, iterator, maxBytes) {
    const chunks = [firstChunk];
    let totalBytes = firstChunk.length;
    if (totalBytes > maxBytes) {
        const error = new Error('HLS manifest exceeds the proxy size limit');
        error.code = 'HLS_MANIFEST_TOO_LARGE';
        throw error;
    }
    let result = await iterator.next();

    while (!result.done) {
        const chunk = Buffer.from(result.value);
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
            const error = new Error('HLS manifest exceeds the proxy size limit');
            error.code = 'HLS_MANIFEST_TOO_LARGE';
            throw error;
        }
        chunks.push(chunk);
        result = await iterator.next();
    }

    return Buffer.concat(chunks, totalBytes);
}

async function* prependResponseChunk(firstChunk, iterator) {
    yield firstChunk;
    let result = await iterator.next();
    while (!result.done) {
        yield Buffer.from(result.value);
        result = await iterator.next();
    }
}

router.use(auth.requireAuth);

const limitUpstreamMetadata = rateLimit({
    limit: 120,
    windowMs: 60 * 1000,
    keyGenerator: req => String(req.user.id),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many provider metadata requests. Try again shortly.' }
});
const upstreamSingleFlight = new SingleFlight();
const limitCatalogueReads = rateLimit({
    limit: 600,
    windowMs: 60 * 1000,
    keyGenerator: req => String(req.user.id),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many catalogue requests. Try again shortly.' }
});

async function requireLiveCatalogueSource(req, res) {
    const sourceId = Number(req.params.sourceId);
    if (!Number.isSafeInteger(sourceId) || sourceId < 1) {
        res.status(400).json({ error: 'Valid sourceId required' });
        return null;
    }

    const source = await sources.getById(sourceId);
    if (!source || !source.enabled || !['xtream', 'm3u'].includes(source.type)) {
        res.status(404).json({ error: 'Source not found' });
        return null;
    }
    if (source.contentVisibility?.live === false) {
        res.status(404).json({ error: 'Live TV is disabled for this source' });
        return null;
    }
    return { sourceId, source };
}

// Helper to get formatted category list from DB
function getCategoriesFromDb(sourceId, type, includeHidden = false) {
    const db = getDb();
    let query = `
        SELECT category_id, name as category_name, parent_id, is_hidden
        FROM categories 
        WHERE source_id = ? AND type = ?
    `;
    if (!includeHidden) {
        query += ` AND is_hidden = 0`;
    }
    query += ` ORDER BY name ASC`;
    const cats = db.prepare(query).all(sourceId, type);
    return cats;
}

// Helper to get formatted streams from DB
function getStreamsFromDb(sourceId, type, categoryId = null, includeHidden = false) {
    const db = getDb();
    let query = `
        SELECT item_id, name, stream_icon, added_at, rating, container_extension, year, category_id, is_hidden, data
        FROM playlist_items 
        WHERE source_id = ? AND type = ?
    `;
    if (!includeHidden) {
        query += ` AND is_hidden = 0`;
        query += ` AND NOT EXISTS (
            SELECT 1 FROM categories c
            WHERE c.source_id = playlist_items.source_id
              AND c.type = playlist_items.type
              AND c.category_id = playlist_items.category_id
              AND c.is_hidden = 1
        )`;
    }
    const params = [sourceId, type];

    if (categoryId) {
        query += ` AND category_id = ?`;
        params.push(categoryId);
    }

    // Default sorting
    // query += ` ORDER BY name ASC`; // Sorting usually handled by client

    const items = db.prepare(query).all(...params);

    // Map to Xtream format
    return items.map(item => {
        const data = JSON.parse(item.data || '{}');
        // Override with our local fields if needed, or just return the mixed object
        // We should ensure critical fields are present
        return {
            ...data,
            stream_id: item.item_id, // ensure ID matches what client expects
            series_id: type === 'series' ? item.item_id : undefined,
            name: item.name,
            stream_icon: item.stream_icon,
            cover: item.stream_icon, // series/vod often use cover
            added: item.added_at,
            rating: item.rating,
            container_extension: item.container_extension,
            category_id: item.category_id,
            is_hidden: item.is_hidden,
            // Normalize EPG channel ID: Xtream uses epg_channel_id, M3U uses tvgId
            epg_channel_id: data.epg_channel_id || data.tvgId || null
        };
    });
}

// Compact, revisioned catalogue endpoints. These coexist with the legacy
// full-array routes while the browser is migrated to bounded loading.
router.get('/catalogue/:sourceId/live/summary', limitCatalogueReads, async (req, res) => {
    try {
        const resolved = await requireLiveCatalogueSource(req, res);
        if (!resolved) return;
        res.json(catalogueService.getLiveSummary(resolved.sourceId));
    } catch (err) {
        logSafeError('Catalogue summary error:', err);
        res.status(err.statusCode || 500).json({
            error: err.statusCode ? err.message : 'Database error'
        });
    }
});

router.get('/catalogue/:sourceId/live/channels', limitCatalogueReads, async (req, res) => {
    try {
        const resolved = await requireLiveCatalogueSource(req, res);
        if (!resolved) return;
        res.json(catalogueService.getLiveChannelPage(resolved.sourceId, {
            categoryId: req.query.category_id,
            query: req.query.query,
            cursor: req.query.cursor,
            limit: req.query.limit,
            sort: req.query.sort,
            includeGroupCounts: req.query.group_counts !== 'false'
        }));
    } catch (err) {
        logSafeError('Catalogue channel page error:', err);
        res.status(err.statusCode || 500).json({
            error: err.statusCode ? err.message : 'Database error'
        });
    }
});

router.get('/catalogue/:sourceId/live/channels/:itemId', limitCatalogueReads, async (req, res) => {
    try {
        const resolved = await requireLiveCatalogueSource(req, res);
        if (!resolved) return;
        const channel = catalogueService.getLiveChannel(resolved.sourceId, req.params.itemId);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        res.json(channel);
    } catch (err) {
        logSafeError('Catalogue channel lookup error:', err);
        res.status(err.statusCode || 500).json({
            error: err.statusCode ? err.message : 'Database error'
        });
    }
});


// --- Xtream Codes Proxy API --- //

// Login / Authenticate. Keep both forms for compatibility with existing clients.
router.get(['/xtream/:sourceId', '/xtream/:sourceId/auth'], limitUpstreamMetadata, async (req, res) => {
    try {
        const source = await sources.getById(req.params.sourceId);
        if (!source || source.type !== 'xtream') return res.status(404).send('Source not found');

        // Proxy auth check to upstream to ensure credentials are still valid

        const cached = cache.get('xtream', source.id, 'auth', 300000);
        if (cached) return res.json(cached);

        const data = await upstreamSingleFlight.run(`auth:${source.id}`, async () => {
            const latestCached = cache.get('xtream', source.id, 'auth', 300000);
            if (latestCached) return latestCached;
            const api = xtreamApi.createFromSource(source);
            return api.authenticate();
        });
        cache.set('xtream', source.id, 'auth', data);
        res.json(data);
    } catch (err) {
        logSafeError('Xtream authentication error:', err);
        res.status(err.statusCode || 502).json({
            error: err.statusCode === 429 ? err.message : 'Upstream error'
        });
    }
});

// Live Categories
router.get('/xtream/:sourceId/live_categories', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.sourceId);
        const includeHidden = req.query.includeHidden === 'true';
        const cats = getCategoriesFromDb(sourceId, 'live', includeHidden);
        res.json(cats);
    } catch (err) {
        logSafeError('Xtream live categories error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// Live Streams
router.get('/xtream/:sourceId/live_streams', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.sourceId);
        const categoryId = req.query.category_id;
        const includeHidden = req.query.includeHidden === 'true';
        const streams = getStreamsFromDb(sourceId, 'live', categoryId, includeHidden);
        res.json(streams);
    } catch (err) {
        logSafeError('Xtream live streams error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// VOD Categories
router.get('/xtream/:sourceId/vod_categories', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.sourceId);
        const includeHidden = req.query.includeHidden === 'true';
        const cats = getCategoriesFromDb(sourceId, 'movie', includeHidden);
        res.json(cats);
    } catch (err) {
        logSafeError('Xtream VOD categories error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// VOD Streams
router.get('/xtream/:sourceId/vod_streams', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.sourceId);
        const categoryId = req.query.category_id;
        const includeHidden = req.query.includeHidden === 'true';
        const streams = getStreamsFromDb(sourceId, 'movie', categoryId, includeHidden);
        res.json(streams);
    } catch (err) {
        logSafeError('Xtream VOD streams error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// Series Categories
router.get('/xtream/:sourceId/series_categories', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.sourceId);
        const includeHidden = req.query.includeHidden === 'true';
        const cats = getCategoriesFromDb(sourceId, 'series', includeHidden);
        res.json(cats);
    } catch (err) {
        logSafeError('Xtream series categories error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// Series
router.get('/xtream/:sourceId/series', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.sourceId);
        const categoryId = req.query.category_id;
        const includeHidden = req.query.includeHidden === 'true';
        const streams = getStreamsFromDb(sourceId, 'series', categoryId, includeHidden);
        res.json(streams);
    } catch (err) {
        logSafeError('Xtream series error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// Series Info (Episodes)
// Proxy series info request
router.get('/xtream/:sourceId/series_info', limitUpstreamMetadata, async (req, res) => {
    try {
        const source = await sources.getById(req.params.sourceId);
        if (!source) return res.status(404).send('Source not found');

        const seriesId = req.query.series_id;
        if (!seriesId) return res.status(400).send('series_id required');

        const cacheKey = `series_info_${seriesId}`;
        const cached = cache.get('xtream', source.id, cacheKey, 3600000);
        if (cached) return res.json(cached);

        const data = await upstreamSingleFlight.run(`series-info:${source.id}:${seriesId}`, async () => {
            const latestCached = cache.get('xtream', source.id, cacheKey, 3600000);
            if (latestCached) return latestCached;
            const api = xtreamApi.createFromSource(source);
            return api.getSeriesInfo(seriesId);
        });
        cache.set('xtream', source.id, cacheKey, data);
        res.json(data);
    } catch (err) {
        logSafeError('Xtream series info error:', err);
        res.status(502).json({ error: 'Upstream error' });
    }
});

// VOD Info
router.get('/xtream/:sourceId/vod_info', limitUpstreamMetadata, async (req, res) => {
    try {
        const source = await sources.getById(req.params.sourceId);
        if (!source) return res.status(404).send('Source not found');

        const vodId = req.query.vod_id;
        if (!vodId) return res.status(400).send('vod_id required');

        const cacheKey = `vod_info_${vodId}`;
        const cached = cache.get('xtream', source.id, cacheKey, 3600000);
        if (cached) return res.json(cached);

        const data = await upstreamSingleFlight.run(`vod-info:${source.id}:${vodId}`, async () => {
            const latestCached = cache.get('xtream', source.id, cacheKey, 3600000);
            if (latestCached) return latestCached;
            const api = xtreamApi.createFromSource(source);
            return api.getVodInfo(vodId);
        });
        cache.set('xtream', source.id, cacheKey, data);
        res.json(data);
    } catch (err) {
        logSafeError('Xtream VOD info error:', err);
        res.status(502).json({ error: 'Upstream error' });
    }
});

// Get Stream URL for playback
// Returns the direct stream URL for a given stream ID
router.get('/xtream/:sourceId/stream/:streamId/:type?', async (req, res) => {
    try {
        const source = await sources.getById(req.params.sourceId);
        if (!source || source.type !== 'xtream') {
            return res.status(404).json({ error: 'Xtream source not found' });
        }

        const streamId = req.params.streamId;
        const type = req.params.type || 'live';
        const container = req.query.container || 'm3u8';

        // Construct the Xtream stream URL
        // Format: http://server:port/live/username/password/streamId.container (for live)
        // Format: http://server:port/movie/username/password/streamId.container (for movie)
        // Format: http://server:port/series/username/password/streamId.container (for series)

        let streamUrl;
        const baseUrl = source.url.replace(/\/$/, ''); // Remove trailing slash

        if (type === 'live') {
            streamUrl = `${baseUrl}/live/${source.username}/${source.password}/${streamId}.${container}`;
        } else if (type === 'movie') {
            streamUrl = `${baseUrl}/movie/${source.username}/${source.password}/${streamId}.${container}`;
        } else if (type === 'series') {
            streamUrl = `${baseUrl}/series/${source.username}/${source.password}/${streamId}.${container}`;
        } else {
            return res.status(400).json({ error: 'Invalid stream type' });
        }

        res.json({ url: streamUrl });
    } catch (err) {
        logSafeError('Error getting stream URL:', err);
        res.status(500).json({ error: 'Failed to get stream URL' });
    }
});

// The provider's time zone addresses timeshift start times. It comes from
// the cached account response; without it, UTC is the documented default.
async function providerTimeZone(source) {
    const read = () => cache.get('xtream', source.id, 'auth', 300000);
    let data = read();
    if (!data) {
        try {
            data = await upstreamSingleFlight.run(`auth:${source.id}`, async () => {
                const latestCached = read();
                if (latestCached) return latestCached;
                return xtreamApi.createFromSource(source).authenticate();
            });
            cache.set('xtream', source.id, 'auth', data);
        } catch (err) {
            logSafeError('Xtream time zone lookup failed:', err);
            return null;
        }
    }
    return catchup.normalizeTimeZone(data?.server_info?.timezone);
}

// The provider's guide for one channel, with `has_archive` per programme,
// and when it was requested: a programme that was still on air then is not
// marked yet, however long ago it has ended since. It is only advisory: an
// error or an unexpected answer leaves the decision to playback. Cached
// briefly so seeks within a programme reuse it.
const ARCHIVE_TABLE_TTL_MS = 2 * 60 * 1000;
const archiveTables = new Map();
async function providerArchiveTable(source, streamId) {
    const key = `${source.id}:${streamId}`;
    const cached = archiveTables.get(key);
    if (cached && Date.now() - cached.time < ARCHIVE_TABLE_TTL_MS) return cached;
    const time = Date.now();
    let table = null;
    try {
        table = await upstreamSingleFlight.run(`archive:${key}`, () => (
            xtreamApi.createFromSource(source).getSimpleDateTable(streamId)
        ));
    } catch (err) {
        logSafeError('Xtream archive guide lookup failed:', err);
        return { time, table: null };
    }
    const entry = { time, table };
    archiveTables.delete(key);
    archiveTables.set(key, entry);
    while (archiveTables.size > 100) archiveTables.delete(archiveTables.keys().next().value);
    return entry;
}

// Catch-up: the provider's recording of a past programme on an
// archive-enabled channel, starting at `start` and ending at `end`.
router.get('/xtream/:sourceId/catchup/:streamId', limitUpstreamMetadata, async (req, res) => {
    try {
        const resolved = await requireLiveCatalogueSource(req, res);
        if (!resolved) return;
        if (resolved.source.type !== 'xtream') {
            return res.status(404).json({ error: 'Catch-up is available for Xtream sources only' });
        }

        const channel = catalogueService.getLiveChannel(resolved.sourceId, req.params.streamId);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });

        const request = catchup.resolveRequest({
            start: req.query.start,
            end: req.query.end,
            window: catchup.archiveWindow(channel)
        });
        const timeZone = await providerTimeZone(resolved.source);
        const url = catchup.buildTimeshiftUrl(
            resolved.source, channel.stream_id, request.providerStart, request.minutes, timeZone
        );
        // The provider's guide says whether it kept the programme. Opening
        // the recording itself to find out would take a second stream
        // connection while the current playback still holds one.
        const archive = await providerArchiveTable(resolved.source, channel.stream_id);
        catchup.assertArchived(archive.table, request.requestedStart, archive.time);
        res.json({
            url,
            providerStart: new Date(request.providerStart).toISOString(),
            minutes: request.minutes
        });
    } catch (err) {
        if (err.statusCode && (err.statusCode < 500 || err.statusCode === 502)) {
            return res.status(err.statusCode).json({ error: err.message });
        }
        logSafeError('Catch-up URL error:', err);
        res.status(500).json({ error: 'Failed to get catch-up URL' });
    }
});


// --- Other Proxy Routes --- //

// M3U Playlist 
// (For M3U sources, we now have data in DB. We can reconstruct M3U or return JSON)
// Frontend ChannelList.js for M3U sources calls `API.proxy.m3u.get(sourceId)`
// which points here. It expects { channels, groups }.
router.get('/m3u/:sourceId', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.sourceId);
        const includeHidden = req.query.includeHidden === 'true';

        // Fetch from DB
        const channels = getStreamsFromDb(sourceId, 'live', null, includeHidden);
        const groups = getCategoriesFromDb(sourceId, 'live', includeHidden);

        // Format for frontend helper
        // ChannelList expects:
        // { 
        //   channels: [ { id, name, groupTitle, url, tvgLogo, ... } ], 
        //   groups: [ { id, name, channelCount } ] 
        // }
        // Note: DB `live` items from M3U sync have `category_id` as their group name usually.

        const reformattedChannels = channels.map(c => ({
            ...c,
            id: c.stream_id,
            groupTitle: c.category_id || 'Uncategorized',
            url: c.stream_url || c.url,
            tvgLogo: c.stream_icon
        }));

        const reformattedGroups = groups.map(g => ({
            id: g.category_id,
            name: g.category_name,
            channelCount: 0 // Frontend calculates this or we can
        }));

        // Add implicit groups check?
        // The frontend M3U parser generates groups from the channels if explicit groups missing.
        // Our SyncService `saveCategories` handles explicit groups.

        res.json({ channels: reformattedChannels, groups: reformattedGroups });

    } catch (err) {
        logSafeError('M3U proxy error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// EPG
router.get('/epg/:sourceId', async (req, res) => {
    try {
        res.json(epgGuideData.getFullGuide(req.params.sourceId));
    } catch (err) {
        if (err instanceof TypeError) {
            return res.status(400).json({ error: err.message });
        }
        logSafeError('EPG proxy error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// The Live TV sidebar only needs the currently airing title. Keep this response
// to at most one lightweight programme row per channel; the complete guide
// remains available from the established endpoint above.
router.get('/epg/:sourceId/now', (req, res) => {
    try {
        res.json(epgGuideData.getNowPlaying(req.params.sourceId));
    } catch (err) {
        if (err instanceof TypeError) {
            return res.status(400).json({ error: err.message });
        }
        logSafeError('EPG now-playing error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// Clear cache (kept for compatibility)
router.delete('/cache/:sourceId', auth.requireAdmin, (req, res) => {
    try {
        cache.clearSource(req.params.sourceId);
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});



// Short EPG remains an upstream metadata request because it is not part of the
// synchronized local catalogue. Identical concurrent lookups share one request.
router.get('/xtream/:sourceId/short_epg', limitUpstreamMetadata, async (req, res) => {
    try {
        const source = await sources.getById(req.params.sourceId);
        if (!source || source.type !== 'xtream') {
            return res.status(404).json({ error: 'Xtream source not found' });
        }

        const streamId = req.query.stream_id;
        if (!streamId || String(streamId).length > 512) {
            return res.status(400).json({ error: 'Valid stream_id required' });
        }
        const limit = req.query.limit === undefined ? undefined : String(req.query.limit);
        if (limit !== undefined && (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)) {
            return res.status(400).json({ error: 'limit must be an integer between 1 and 100' });
        }

        const data = await upstreamSingleFlight.run(
            `short-epg:${source.id}:${streamId}:${limit || ''}`,
            () => xtreamApi.createFromSource(source).getShortEpg(streamId, limit)
        );
        res.json(data);
    } catch (err) {
        logSafeError('Xtream proxy error:', err);
        res.status(err.statusCode || 502).json({
            error: err.statusCode === 429 ? err.message : 'Upstream error'
        });
    }
});

/**
 * Clear EPG cache for a source (legacy endpoint, calls clearSource)
 * DELETE /api/proxy/epg/:sourceId/cache
 */
router.delete('/epg/:sourceId/cache', auth.requireAdmin, (req, res) => {
    try {
        cache.validateSourceId(req.params.sourceId);
        cache.clear('epg', req.params.sourceId, 'data');
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

/**
 * Get EPG for specific channels
 * POST /api/proxy/epg/:sourceId/channels
 */
router.post('/epg/:sourceId/channels', auth.requireAdmin, async (req, res) => {
    try {
        const source = await sources.getById(req.params.sourceId);
        if (!source || source.type !== 'epg') {
            return res.status(404).json({ error: 'EPG source not found' });
        }

        const { channelIds } = req.body;
        if (!Array.isArray(channelIds)) {
            return res.status(400).json({ error: 'channelIds array required' });
        }
        if (
            channelIds.length > 1000
            || channelIds.some(channelId => typeof channelId !== 'string' || channelId.length > 512)
        ) {
            return res.status(400).json({ error: 'channelIds contains invalid entries' });
        }

        const data = await epgParser.fetchAndParse(source.url);

        // Filter programmes for requested channels
        const result = Object.fromEntries(channelIds
            .filter(channelId => !['__proto__', 'prototype', 'constructor'].includes(channelId))
            .map(channelId => [
                channelId,
                epgParser.getCurrentAndUpcoming(data.programmes, channelId)
            ]));

        res.json(result);
    } catch (err) {
        logSafeError('EPG channels error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Proxy stream for playback
 * This handles CORS for streams that don't allow cross-origin
 * Supports HTTP Range requests for video seeking
 */
router.get('/stream', proxySafetyHeaders, async (req, res) => {
    const maxRetries = 2;
    let lastError = null;
    let url;

    try {
        url = await authorizeMediaUrl(req.query.url, {
            token: req.query.token,
            expiresAt: req.query.expires
        });
    } catch (err) {
        return res.status(err.statusCode || 400).json({ error: err.message });
    }
    const privateHostAllowlist = await configuredSourceUrls();

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const upstreamController = new AbortController();
        const abortUpstream = () => {
            if (!res.writableEnded && !upstreamController.signal.aborted) {
                upstreamController.abort();
            }
        };
        res.once('close', abortUpstream);

        try {
            // Forward some headers to be more "transparent" back to the origin
            // Pluto TV uses multiple domains for content delivery
            const plutoDomains = ['pluto.tv', 'pluto.io', 'plutotv.net', 'siloh.pluto.tv', 'service-stitcher'];
            const isPluto = plutoDomains.some(domain => url.includes(domain));

            const headers = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': '*/*',
                'Accept-Language': 'en-US,en;q=0.9',
                // Using https and matching the origin of the request
                'Origin': isPluto ? 'https://pluto.tv' : new URL(url).origin,
                'Referer': isPluto ? 'https://pluto.tv/' : new URL(url).origin + '/'
            };

            // Forward Range header for video seeking support
            const rangeHeader = req.get('range');
            if (rangeHeader) {
                headers['Range'] = rangeHeader;
            }

            const response = await fetchWithPolicy(url, {
                headers,
                signal: upstreamController.signal
            }, { allowPrivateHosts: privateHostAllowlist });

            // Retry on 5xx errors (transient upstream issues)
            if (response.status >= 500 && attempt < maxRetries) {
                console.log(`[Proxy] Upstream 5xx error (attempt ${attempt}/${maxRetries}), retrying in 500ms...`);
                await response.body?.cancel();
                await new Promise(r => setTimeout(r, 500));
                continue;
            }

            if (!response.ok) {
                console.error(`Upstream error for ${redactUrl(url)}: ${response.status} ${response.statusText}`);
                return res.status(response.status).type('text/plain').send(`Failed to fetch stream: ${response.statusText}`);
            }

            const contentType = response.headers.get('content-type') || '';
            res.set('Access-Control-Allow-Origin', '*');

            // Forward range-related headers for video seeking support
            const contentLength = response.headers.get('content-length');
            const contentRange = response.headers.get('content-range');
            const acceptRanges = response.headers.get('accept-ranges');

            if (contentLength) {
                res.set('Content-Length', contentLength);
            }
            if (contentRange) {
                res.set('Content-Range', contentRange);
            }
            const honoredRangeRequest = !rangeHeader || (
                response.status === 206
                && Boolean(contentRange)
            );
            if (rangeHeader && !honoredRangeRequest) {
                // A known response size does not prove that the origin supports
                // byte-range requests. Explicitly report the failed capability
                // so browsers do not keep treating an origin that returned the
                // complete object as seekable.
                res.set('Accept-Ranges', 'none');
                console.warn('[Proxy] Upstream ignored a byte-range request; seeking is unavailable for this response.');
            } else if (acceptRanges) {
                res.set('Accept-Ranges', acceptRanges);
            }

            // Set status code (206 for partial content when range request was made)
            res.status(response.status);

            // Create an async iterator for the response body
            const iterator = response.body[Symbol.asyncIterator]();
            const first = await iterator.next();

            if (first.done) {
                res.set('Content-Type', streamResponseType(contentType));
                return res.end();
            }

            const firstChunk = Buffer.from(first.value);

            // Peek at first bytes to check for HLS manifest ({ #EXTM3U })
            const textPrefix = firstChunk.subarray(0, 7).toString('utf8');
            const contentLooksLikeHls = textPrefix === '#EXTM3U';

            if (contentLooksLikeHls) {
                // HLS manifests must be buffered for URL rewriting, but the buffer is bounded.
                let buffer;
                try {
                    buffer = await collectResponseWithLimit(firstChunk, iterator, MAX_HLS_MANIFEST_BYTES);
                } catch (err) {
                    if (err.code === 'HLS_MANIFEST_TOO_LARGE') {
                        return res.status(502).json({ error: err.message });
                    }
                    throw err;
                }
                const finalUrl = response.url || url;
                console.log(`[Proxy] Processing HLS manifest from: ${redactUrl(finalUrl)}`);
                res.set('Content-Type', 'application/vnd.apple.mpegurl');

                let manifest = buffer.toString('utf-8');

                const finalUrlObj = new URL(finalUrl);
                const baseUrl = finalUrlObj.origin + finalUrlObj.pathname.substring(0, finalUrlObj.pathname.lastIndexOf('/') + 1);
                const publicProxyPath = withBasePath(`${req.baseUrl}/stream`, requestBasePath(req));
                const buildProxyUrl = targetUrl => {
                    const signature = signMediaUrl(targetUrl);
                    // Root-relative URL: the scheme is inherited from the manifest request,
                    // so HTTPS deployments never emit http:// segment URLs (mixed content).
                    return `${publicProxyPath}`
                        + `?url=${encodeURIComponent(targetUrl)}`
                        + `&token=${encodeURIComponent(signature.token)}`
                        + `&expires=${signature.expiresAt}`;
                };

                manifest = manifest.split('\n').map(line => {
                    const trimmed = line.trim();
                    if (trimmed === '' || trimmed.startsWith('#')) {
                        // Handle both URI="..." and URI='...' formats
                        if (trimmed.includes('URI=')) {
                            // Replace both double and single quoted URIs
                            return line.replace(/URI=["']([^"']+)["']/g, (match, p1) => {
                                try {
                                    const absoluteUrl = new URL(p1, baseUrl).href;
                                    return `URI="${buildProxyUrl(absoluteUrl)}"`;
                                } catch (e) {
                                    return match;
                                }
                            });
                        }
                        return line;
                    }

                    // Stream URL handling
                    try {
                        let absoluteUrl;
                        if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
                            absoluteUrl = trimmed;
                        } else {
                            absoluteUrl = new URL(trimmed, baseUrl).href;
                        }
                        return buildProxyUrl(absoluteUrl);
                    } catch (e) { return line; }
                }).join('\n');

                return res.send(manifest);
            }

            // Stream binary media as it arrives so large responses do not accumulate in memory.
            console.log(`[Proxy] Streaming binary content (${contentType})`);
            res.set('Content-Type', streamResponseType(contentType));
            const stream = Readable.from(prependResponseChunk(firstChunk, iterator), { objectMode: false });
            await pipeline(stream, res);
            return;

        } catch (err) {
            if (res.destroyed || upstreamController.signal.aborted) {
                return;
            }

            lastError = err;
            logSafeError(`Stream proxy error (attempt ${attempt}/${maxRetries}):`, err);
            if (err.statusCode) {
                return res.status(err.statusCode).json({ error: err.message });
            }

            // A response that has started cannot be retried safely.
            if (res.headersSent) {
                res.destroy(err);
                return;
            }

            if (attempt < maxRetries) {
                console.log('[Proxy] Retrying after error...');
                await new Promise(r => setTimeout(r, 500));
                continue;
            }
        } finally {
            res.off('close', abortUpstream);
        }
    }

    // All retries failed
    if (!res.headersSent) {
        res.status(500).json({ error: lastError?.message || 'Stream proxy failed after retries' });
    }
});

/**
 * Proxy images (channel logos, posters)
 * Fixes mixed content errors when loading HTTP images on HTTPS pages
 * GET /api/proxy/image?url=...
 */
router.get('/image', proxySafetyHeaders, async (req, res) => {
    try {
        const validatedUrl = await authorizeMediaUrl(req.query.url, {
            token: req.query.token,
            expiresAt: req.query.expires,
            fieldName: 'Image URL'
        });

        const response = await fetchWithPolicy(validatedUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'image/*,*/*;q=0.8'
            }
        }, { allowPrivateHosts: await configuredSourceUrls(), fieldName: 'Image URL' });

        if (!response.ok) {
            await response.body?.cancel?.().catch(() => {});
            return res.status(response.status).type('text/plain').send('Failed to fetch image');
        }

        // Only images are returned. A declared image type passes through;
        // otherwise the first bytes must identify an image, so a provider
        // cannot serve an HTML page from the application's origin.
        const iterator = response.body ? response.body[Symbol.asyncIterator]() : null;
        const first = iterator ? await iterator.next() : { done: true };
        const firstChunk = first.done ? Buffer.alloc(0) : Buffer.from(first.value);
        const contentType = allowedImageType(response.headers.get('content-type')) || sniffImageType(firstChunk);
        if (!contentType) {
            await iterator?.return?.().catch(() => {});
            return res.status(415).type('text/plain').send('The image address did not return an image');
        }

        res.set('Content-Type', contentType);
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Cache-Control', 'public, max-age=86400'); // Cache for 24 hours

        if (first.done) return res.end();
        const stream = Readable.from(prependResponseChunk(firstChunk, iterator), { objectMode: false });
        await pipeline(stream, res);

    } catch (err) {
        if (res.headersSent) {
            res.destroy(err);
            return;
        }
        logSafeError('Image proxy error:', err);
        res.status(err.statusCode || 500).type('text/plain').send(err.statusCode ? err.message : 'Image proxy error');
    }
});

module.exports = router;
