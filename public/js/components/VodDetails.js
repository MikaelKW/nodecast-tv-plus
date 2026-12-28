/**
 * VOD details
 *
 * Normalizes provider metadata for a movie or series and renders the
 * information panel shown before playback. Provider values are untrusted:
 * text is always written with textContent, images are limited to http(s)
 * URLs, and external links are built from validated identifiers only.
 *
 * No third-party request is made by this module. External sites are only
 * contacted when the viewer follows one of the links.
 */
(function (root, factory) {
    const durationApi = (typeof module === 'object' && module.exports)
        ? require('./VodDuration')
        : root?.VodDuration;
    const api = factory(durationApi);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.VodDetails = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (VodDuration) {
    const MAX_PLOT_LENGTH = 4000;
    const MAX_CREDIT_LENGTH = 600;
    const MAX_GENRES = 6;
    const PLACEHOLDER_IMAGE = 'img/placeholder.png';

    function text(value, maxLength = 300) {
        if (value === null || value === undefined) return '';
        if (typeof value !== 'string' && typeof value !== 'number') return '';
        const normalized = String(value)
            // Control and bidirectional override characters never belong in
            // display metadata and can disguise the surrounding text.
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        if (normalized.length <= maxLength) return normalized;
        return `${normalized.slice(0, maxLength - 1).trimEnd()}\u2026`;
    }

    function firstText(values, maxLength) {
        for (const value of values) {
            const result = text(value, maxLength);
            if (result) return result;
        }
        return '';
    }

    function safeImageUrl(value) {
        const candidate = Array.isArray(value) ? value.find(item => typeof item === 'string' && item.trim()) : value;
        if (typeof candidate !== 'string') return '';
        const trimmed = candidate.trim();
        if (!/^https?:\/\/[^\s"'<>\\]+$/i.test(trimmed)) return '';
        try {
            const url = new URL(trimmed);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
            // Some providers return a bare image host/path prefix without a file.
            if (/\/t\/p\/[^/]+\/?$/.test(url.pathname)) return '';
            // Keep the provider's spelling: the image proxy matches catalogue
            // artwork on the exact address.
            return trimmed;
        } catch {
            return '';
        }
    }

    function imageUrls(...values) {
        return [...new Set(values.map(safeImageUrl).filter(Boolean))];
    }

    function parseYear(...values) {
        for (const value of values) {
            const match = typeof value === 'number'
                ? String(value).match(/^(\d{4})$/)
                : (typeof value === 'string' ? value.trim().match(/^(\d{4})(?:$|[-/.\s])/) : null);
            if (!match) continue;
            const year = Number(match[1]);
            if (year >= 1870 && year <= 2100) return String(year);
        }
        return '';
    }

    function yearFromName(name) {
        const match = typeof name === 'string' ? name.match(/(?:[([](\d{4})[)\]]|\s[-\u2013|]\s*(\d{4}))\s*$/) : null;
        return match ? parseYear(match[1] || match[2]) : '';
    }

    function parseRating(value, max) {
        if (value === null || value === undefined || value === '') return null;
        const number = typeof value === 'number' ? value : Number(String(value).replace(',', '.'));
        if (!Number.isFinite(number) || number <= 0 || number > max) return null;
        return Math.round(number * 10) / 10;
    }

    function parseDurationSeconds(value) {
        if (VodDuration?.parse) return VodDuration.parse(value);
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : 0;
    }

    function parseMinutes(value) {
        const number = typeof value === 'number' ? value : Number(String(value ?? '').trim());
        return Number.isFinite(number) && number > 0 && number < 1440 ? Math.round(number) : 0;
    }

    function roughlyEqual(a, b) {
        return Math.abs(a - b) <= Math.max(120, 0.1 * Math.max(a, b));
    }

    /**
     * Runtime in seconds from one provider object. Providers send
     * duration_secs (seconds), duration ("HH:MM:SS", or seconds as a number)
     * and episode_run_time or runtime (minutes). Some send duration_secs in
     * minutes (for example "120" next to "01:59:00"), so when duration_secs
     * and the clock value disagree, the one that matches the minutes field
     * wins, and otherwise the clock value.
     */
    function runtimeSeconds(source) {
        if (!source || typeof source !== 'object') return 0;
        const seconds = parseDurationSeconds(source.duration_secs ?? source.durationSeconds ?? source.runtime_secs);
        const duration = source.duration;
        const clock = typeof duration === 'string' && duration.includes(':') ? parseDurationSeconds(duration) : 0;
        const plain = clock ? 0 : parseDurationSeconds(duration);
        const minutes = (parseMinutes(source.episode_run_time) || parseMinutes(source.runtime)) * 60;

        if (seconds && clock && !roughlyEqual(seconds, clock)) {
            if (minutes && roughlyEqual(minutes, seconds) && !roughlyEqual(minutes, clock)) return seconds;
            return clock;
        }
        if (seconds && !clock && minutes && !roughlyEqual(seconds, minutes) && roughlyEqual(seconds * 60, minutes)) {
            return minutes;
        }
        return seconds || clock || plain || minutes;
    }

    function formatRuntime(seconds) {
        const total = Math.round(Number(seconds) / 60);
        if (!Number.isFinite(total) || total <= 0) return '';
        const hours = Math.floor(total / 60);
        const minutes = total % 60;
        if (!hours) return `${minutes} min`;
        return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
    }

    function splitList(value, maxItems) {
        const source = Array.isArray(value) ? value.join(',') : text(value, 600);
        const seen = new Set();
        const items = [];
        for (const part of source.split(/\s*[,/|]\s*/)) {
            const item = text(part, 60);
            const key = item.toLowerCase();
            if (!item || seen.has(key)) continue;
            seen.add(key);
            items.push(item);
            if (items.length >= maxItems) break;
        }
        return items;
    }

    function parseImdbId(...values) {
        for (const value of values) {
            if (typeof value !== 'string') continue;
            const match = value.trim().match(/^(?:https?:\/\/(?:www\.|m\.)?imdb\.com\/title\/)?(tt\d{6,10})\/?$/i);
            if (match) return match[1].toLowerCase();
        }
        return '';
    }

    function parseTrailerId(value) {
        if (typeof value !== 'string') return '';
        const trimmed = value.trim();
        if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
        const match = trimmed.match(/^https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[&?#]|$)/i);
        return match ? match[1] : '';
    }

    /**
     * Build display metadata from a catalogue item and the optional
     * get_vod_info / get_series_info response for that item.
     */
    function normalize(kind, item = {}, details = {}) {
        const type = kind === 'series' ? 'series' : 'movie';
        item = item && typeof item === 'object' ? item : {};
        details = details && typeof details === 'object' ? details : {};
        const info = details.info && typeof details.info === 'object' && !Array.isArray(details.info)
            ? details.info
            : {};

        // The title is shown exactly as the catalogue lists it, so the panel
        // matches the grid. The detail response may name it differently.
        const listName = typeof item.name === 'string' && item.name.trim() ? item.name : text(item.name, 300);
        const infoName = text(info.name, 300);
        const title = listName || infoName || (type === 'series' ? 'Untitled series' : 'Untitled movie');
        const originalTitle = text(info.o_name, 300);
        const repeatsOriginal = [title, infoName].some(name => name.toLowerCase().includes(originalTitle.toLowerCase()));
        const releaseDate = firstText([info.releasedate, info.releaseDate, info.release_date, item.releaseDate, item.releasedate], 40);

        let runtime = 0;
        let episodeRuntimeMinutes = 0;
        if (type === 'movie') {
            runtime = runtimeSeconds(info) || runtimeSeconds(details.movie_data) || runtimeSeconds(item);
        } else {
            episodeRuntimeMinutes = parseMinutes(info.episode_run_time) || parseMinutes(item.episode_run_time);
        }

        const ratingTen = parseRating(info.rating, 10) ?? parseRating(item.rating, 10);
        const ratingFive = ratingTen === null
            ? (parseRating(info.rating_5based, 5) ?? parseRating(item.rating_5based, 5))
            : null;
        // Catalogue artwork first: the image proxy always accepts it, while
        // other hosts named only in the detail response can be refused.
        const posters = imageUrls(item.stream_icon, item.cover, info.cover_big, info.movie_image, info.cover);
        const backdrops = imageUrls(info.backdrop_path, item.backdrop_path);

        return {
            kind: type,
            title,
            originalTitle: repeatsOriginal ? '' : originalTitle,
            searchTitle: originalTitle || infoName || text(title, 300),
            year: parseYear(releaseDate, info.year, item.year) || yearFromName(listName),
            releaseDate,
            genres: splitList(info.genre || item.genre, MAX_GENRES),
            runtimeSeconds: runtime,
            episodeRuntimeMinutes,
            ratingTen,
            ratingFive,
            plot: firstText([info.plot, info.description, item.plot, item.description], MAX_PLOT_LENGTH),
            cast: firstText([info.cast, info.actors, item.cast, item.actors], MAX_CREDIT_LENGTH),
            director: firstText([info.director, item.director], MAX_CREDIT_LENGTH),
            country: text(info.country, 120),
            ageRating: firstText([info.mpaa_rating, info.age], 40),
            posters,
            poster: posters[0] || '',
            backdrops,
            backdrop: backdrops[0] || '',
            imdbId: parseImdbId(info.imdb_id, info.imdb, item.imdb_id, item.imdb),
            trailerId: parseTrailerId(info.youtube_trailer || item.youtube_trailer || item.trailer)
        };
    }

    /**
     * Whether a get_vod_info / get_series_info response holds any details
     * beyond the catalogue entry. Providers answer an unknown or sparse
     * title with { info: [] }, an empty object or only empty fields.
     */
    function hasDetails(details) {
        if (!details || typeof details !== 'object') return false;
        const info = details.info;
        if (!info || typeof info !== 'object' || Array.isArray(info)) return false;
        return Object.values(info).some(value => {
            if (Array.isArray(value)) return value.some(item => text(item, 10) !== '');
            return text(value, 10) !== '';
        });
    }

    /**
     * External links. IMDb opens the title page when the provider supplies
     * an IMDb ID. Otherwise the button says Search IMDb and searches for the
     * title and year, so it never pretends to be an exact match.
     */
    function links(meta) {
        if (!meta) return [];
        const result = [];
        if (meta.imdbId) {
            result.push({
                id: 'imdb',
                label: 'IMDb',
                exact: true,
                description: `Open ${meta.title} on IMDb`,
                url: `https://www.imdb.com/title/${meta.imdbId}/`
            });
        } else if (meta.searchTitle) {
            const query = meta.year && !meta.searchTitle.includes(meta.year)
                ? `${meta.searchTitle} ${meta.year}`
                : meta.searchTitle;
            const titleType = meta.kind === 'series' ? 'tv' : 'ft';
            result.push({
                id: 'imdb',
                label: 'Search IMDb',
                exact: false,
                description: `Search IMDb for ${meta.title}`,
                url: `https://www.imdb.com/find/?q=${encodeURIComponent(query)}&s=tt&ttype=${titleType}`
            });
        }
        if (meta.trailerId) {
            result.push({
                id: 'trailer',
                label: 'Trailer',
                description: `Watch the ${meta.title} trailer on YouTube`,
                url: `https://www.youtube.com/watch?v=${meta.trailerId}`
            });
        }
        return result;
    }

    function facts(meta) {
        const result = [];
        if (meta.year) result.push({ id: 'year', text: meta.year });
        if (meta.kind === 'movie' && meta.runtimeSeconds) {
            result.push({ id: 'runtime', text: formatRuntime(meta.runtimeSeconds) });
        }
        if (meta.kind === 'series' && meta.episodeRuntimeMinutes) {
            result.push({ id: 'runtime', text: `${meta.episodeRuntimeMinutes} min per episode` });
        }
        if (meta.ratingTen !== null && meta.ratingTen !== undefined) {
            result.push({ id: 'rating', text: `${meta.ratingTen}/10`, label: `Rating ${meta.ratingTen} out of 10` });
        } else if (meta.ratingFive !== null && meta.ratingFive !== undefined) {
            result.push({ id: 'rating', text: `${meta.ratingFive}/5`, label: `Rating ${meta.ratingFive} out of 5` });
        }
        if (meta.ageRating) result.push({ id: 'age', text: meta.ageRating, label: `Age rating ${meta.ageRating}` });
        return result;
    }

    // --- Browser rendering ------------------------------------------------

    function element(tag, className, content) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (content !== undefined && content !== null) node.textContent = content;
        return node;
    }

    function setIcon(node, svgMarkup) {
        // Icons are static application markup, never provider data.
        if (svgMarkup) node.innerHTML = svgMarkup;
        return node;
    }

    function icon(name) {
        const icons = (typeof Icons !== 'undefined' && Icons) || {};
        const node = setIcon(element('span', 'vod-btn-icon'), icons[name]);
        node.setAttribute('aria-hidden', 'true');
        return node;
    }

    /**
     * Proxy addresses for one or more provider images, in order of
     * preference. Like the Movies and Series grids, artwork goes through the
     * application's image proxy, so the browser never contacts the
     * provider's image host itself.
     */
    function imageCandidates(value) {
        const urls = imageUrls(...(Array.isArray(value) ? value : [value]));
        const NodeCastUrlApi = typeof NodeCastUrl !== 'undefined' ? NodeCastUrl : null;
        return urls.map(url => NodeCastUrlApi?.image
            ? NodeCastUrlApi.image(url)
            : `/api/proxy/image?url=${encodeURIComponent(url)}`);
    }

    /**
     * Load a provider image into an <img>, trying each candidate in turn.
     * When all fail, show the fallback image or call onFail.
     */
    function loadImage(img, value, { fallback = '', onFail = null } = {}) {
        const candidates = imageCandidates(value);
        let index = 0;
        img.decoding = 'async';
        const next = () => {
            if (index < candidates.length) {
                img.src = candidates[index++];
                return;
            }
            img.removeEventListener('error', next);
            if (fallback && !img.src.endsWith(fallback)) img.src = fallback;
            else if (typeof onFail === 'function') onFail();
        };
        img.addEventListener('error', next);
        next();
        return candidates.length > 0;
    }

    // Plot toggles whose visibility depends on the rendered height. Entries
    // are removed with release() when their panel is replaced or closed.
    const plotObservers = new Set();
    function updatePlotToggle(plot, toggle) {
        if (!plot.isConnected) return;
        if (plot.classList.contains('is-expanded')) {
            toggle.classList.remove('hidden');
            return;
        }
        const overflowing = plot.scrollHeight > plot.clientHeight + 2;
        toggle.classList.toggle('hidden', !overflowing);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => {
            for (const entry of Array.from(plotObservers)) {
                if (!entry.plot.isConnected) plotObservers.delete(entry);
                else updatePlotToggle(entry.plot, entry.toggle);
            }
        });
    }

    function metaRow(meta) {
        const list = element('ul', 'vod-details-facts');
        list.setAttribute('aria-label', 'Details');
        const items = facts(meta);
        const add = (fact) => {
            const item = element('li', `vod-fact vod-fact-${fact.id}`);
            if (fact.id === 'rating') {
                item.classList.add('vod-rating-badge');
                item.appendChild(icon('star'));
            }
            const label = element('span', null, fact.text);
            if (fact.label) {
                label.setAttribute('aria-hidden', 'true');
                item.appendChild(element('span', 'sr-only', fact.label));
            }
            item.appendChild(label);
            list.appendChild(item);
        };
        const year = items.find(fact => fact.id === 'year');
        if (year) add(year);
        if (meta.genres.length) {
            const item = element('li', 'vod-fact vod-fact-genre');
            meta.genres.slice(0, 3).forEach((genre, index) => {
                if (index) item.appendChild(document.createTextNode(', '));
                item.appendChild(element('span', 'vod-genre', genre));
            });
            list.appendChild(item);
        }
        items.filter(fact => fact.id !== 'year').forEach(add);
        return list.childElementCount ? list : null;
    }

    /**
     * Render the information hero.
     * @param {Object} meta normalize() result
     * @param {Object} options
     *   idPrefix    unique prefix for element IDs
     *   ids         optional explicit IDs: { title, plot, poster }
     *   playLabel   label for the primary action (omit to hide it)
     *   onPlay      primary action handler
     *   favorite    { active, onToggle } (omit to hide it)
     *   status      optional status text (loading/unavailable)
     */
    function render(meta, options = {}) {
        const prefix = options.idPrefix || `vod-details-${meta.kind}`;
        const ids = {
            title: options.ids?.title || `${prefix}-title`,
            plot: options.ids?.plot || `${prefix}-plot`,
            poster: options.ids?.poster || `${prefix}-poster`
        };

        const root = element('section', `vod-details-summary vod-hero vod-details-${meta.kind}`);
        root.setAttribute('aria-labelledby', ids.title);
        root.dataset.kind = meta.kind;
        root.classList.add(meta.backdrop ? 'has-backdrop' : 'no-backdrop');

        // Full-bleed artwork: the backdrop, or a blurred poster without one.
        const media = element('div', 'vod-hero-media');
        media.setAttribute('aria-hidden', 'true');
        if (meta.backdrop || meta.poster) {
            const image = element('img', meta.backdrop ? 'vod-hero-backdrop' : 'vod-hero-backdrop is-poster-art');
            image.alt = '';
            const usePoster = () => {
                root.classList.replace('has-backdrop', 'no-backdrop');
                image.classList.add('is-poster-art');
                loadImage(image, meta.posters, { onFail: () => image.remove() });
            };
            if (meta.backdrop) loadImage(image, meta.backdrops, { onFail: usePoster });
            else usePoster();
            media.appendChild(image);
        }
        media.appendChild(element('div', 'vod-hero-scrim'));
        root.appendChild(media);

        const inner = element('div', 'vod-hero-inner');
        const poster = element('img', 'vod-details-poster');
        poster.id = ids.poster;
        poster.alt = `Poster for ${meta.title}`;
        loadImage(poster, meta.posters, { fallback: PLACEHOLDER_IMAGE });
        inner.appendChild(poster);

        const main = element('div', 'vod-details-main vod-hero-info');
        const heading = element('h3', 'vod-details-title', meta.title);
        heading.id = ids.title;
        heading.tabIndex = -1;
        main.appendChild(heading);
        if (meta.originalTitle) {
            main.appendChild(element('p', 'vod-details-original', `Original title: ${meta.originalTitle}`));
        }
        const metaList = metaRow(meta);
        if (metaList) main.appendChild(metaList);

        const actions = element('div', 'vod-details-actions');
        if (options.playLabel && typeof options.onPlay === 'function') {
            const play = element('button', 'btn btn-primary vod-play-btn');
            play.type = 'button';
            play.dataset.action = 'play';
            play.append(icon('play'), element('span', null, options.playLabel));
            play.addEventListener('click', event => {
                event.preventDefault();
                options.onPlay();
            });
            actions.appendChild(play);
        }
        if (options.favorite && typeof options.favorite.onToggle === 'function') {
            const favorite = element('button', 'vod-icon-btn vod-favorite-btn');
            favorite.type = 'button';
            favorite.dataset.action = 'favorite';
            applyFavoriteState(favorite, Boolean(options.favorite.active));
            favorite.addEventListener('click', event => {
                event.preventDefault();
                options.favorite.onToggle(favorite);
            });
            actions.appendChild(favorite);
        }
        for (const link of links(meta)) {
            const anchor = element('a', `vod-icon-btn vod-link vod-link-${link.id}`);
            if (link.id === 'trailer') anchor.appendChild(icon('play'));
            anchor.appendChild(element('span', null, link.label));
            anchor.href = link.url;
            anchor.target = '_blank';
            anchor.rel = 'noopener noreferrer';
            anchor.referrerPolicy = 'no-referrer';
            anchor.dataset.action = link.id;
            anchor.title = link.description;
            anchor.setAttribute('aria-label', `${link.description} (opens in a new tab)`);
            actions.appendChild(anchor);
        }

        const plotText = meta.plot || (options.status ? '' : 'No description available.');
        const plot = element('p', 'vod-details-plot is-clamped', plotText);
        plot.id = ids.plot;
        main.appendChild(plot);
        if (plotText) {
            const more = element('button', 'vod-plot-more hidden', 'More');
            more.type = 'button';
            more.dataset.action = 'more';
            more.setAttribute('aria-controls', ids.plot);
            more.setAttribute('aria-expanded', 'false');
            more.addEventListener('click', () => {
                const expanded = plot.classList.toggle('is-expanded');
                plot.classList.toggle('is-clamped', !expanded);
                more.textContent = expanded ? 'Less' : 'More';
                more.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            });
            main.appendChild(more);
            const entry = { plot, toggle: more, frame: null, timer: null };
            plotObservers.add(entry);
            const check = () => {
                if (plotObservers.has(entry)) updatePlotToggle(plot, more);
            };
            if (typeof requestAnimationFrame === 'function') entry.frame = requestAnimationFrame(check);
            entry.timer = setTimeout(check, 250);
        }

        if (actions.childElementCount) main.appendChild(actions);

        const credits = [
            ['Director', meta.director],
            ['Cast', meta.cast],
            ['Country', meta.country]
        ].filter(([, value]) => value);
        if (credits.length) {
            const list = element('dl', 'vod-details-credits');
            for (const [term, value] of credits) {
                const row = element('div', 'vod-credit');
                row.append(element('dt', null, term), element('dd', null, value));
                list.appendChild(row);
            }
            main.appendChild(list);
        }

        const status = element('p', 'vod-details-status hint', options.status || '');
        status.setAttribute('role', 'status');
        if (!options.status) status.classList.add('hidden');
        main.appendChild(status);

        inner.appendChild(main);
        root.appendChild(inner);
        return root;
    }

    function applyFavoriteState(button, active) {
        const icons = (typeof Icons !== 'undefined' && Icons) || {};
        const label = active ? 'In Favorites' : 'Add to Favorites';
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
        button.title = active ? 'Remove from Favorites' : 'Add to Favorites';
        button.textContent = '';
        const glyph = setIcon(element('span', 'vod-btn-icon fav-icon'), active ? icons.favorite : icons.favoriteOutline);
        glyph.setAttribute('aria-hidden', 'true');
        button.append(glyph, element('span', 'vod-icon-label', label));
    }

    /**
     * Stop tracking the plot toggles rendered inside a container. Called
     * whenever a details panel is replaced or closed, so no resize work or
     * pending check is left behind for elements that are gone.
     */
    function release(container) {
        if (!container) return;
        for (const entry of Array.from(plotObservers)) {
            // A block that is rendered but not inserted yet is left alone.
            if (container.contains(entry.plot)) {
                if (entry.frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(entry.frame);
                if (entry.timer !== null) clearTimeout(entry.timer);
                plotObservers.delete(entry);
            }
        }
    }

    /** Empty a details container and release what it rendered. */
    function clear(container) {
        if (!container) return;
        release(container);
        container.replaceChildren();
    }

    function trackedPlotCount() {
        return plotObservers.size;
    }

    /**
     * Replace a rendered block while keeping keyboard focus on the same action.
     */
    function replace(container, next) {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const focusedAction = active && container.contains(active)
            ? (active.dataset?.action || (active.classList?.contains('vod-details-title') ? 'title' : ''))
            : '';
        const keepExpanded = container.querySelector('.vod-details-plot.is-expanded') !== null;
        release(container);
        container.replaceChildren(next);
        if (keepExpanded) container.querySelector('.vod-plot-more')?.click();
        if (!focusedAction) return;
        const target = focusedAction === 'title'
            ? container.querySelector('.vod-details-title')
            : container.querySelector(`[data-action="${focusedAction}"]`);
        target?.focus({ preventScroll: true });
    }

    return {
        normalize,
        links,
        facts,
        render,
        replace,
        release,
        clear,
        hasDetails,
        trackedPlotCount,
        applyFavoriteState,
        imageCandidates,
        loadImage,
        formatRuntime,
        runtimeSeconds,
        safeImageUrl,
        parseImdbId,
        parseTrailerId,
        text
    };
}));
