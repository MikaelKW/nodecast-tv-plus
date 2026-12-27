/**
 * Series Page Controller
 * Handles TV series browsing and playback
 */

class SeriesPage {
    constructor(app) {
        this.app = app;
        this.container = document.getElementById('series-grid');
        this.sourceSelect = document.getElementById('series-source-select');
        this.categorySelect = document.getElementById('series-category-select');
        this.searchInput = document.getElementById('series-search');
        this.detailsPanel = document.getElementById('series-details');
        this.seasonsContainer = document.getElementById('series-seasons');
        this.detailsSummary = document.getElementById('series-details-summary');
        this.detailsLoadId = 0;
        this.currentSeriesInfo = null;
        this.detailsBackBtn = this.detailsPanel?.querySelector('.series-back-btn') || null;
        this.selectedSeason = null;
        this.gridScroll = null; // grid scroll position to restore on Back

        this.seriesList = [];
        this.categories = [];
        this.sources = [];
        this.currentBatch = 0;
        this.batchSize = 24;
        this.filteredSeries = [];
        this.isLoading = false;
        this.loadError = null;
        this.observer = null;
        this.hiddenCategoryIds = new Set();
        this.currentSeries = null;
        this.favoriteIds = new Set(); // Track favorite series IDs
        this.showFavoritesOnly = false;

        this.init();
    }

    init() {
        // Source change handler
        this.sourceSelect?.addEventListener('change', async () => {
            this.hideDetails();
            await this.loadCategories();
            await this.loadSeries();
        });

        // Category change handler
        this.categorySelect?.addEventListener('change', () => {
            this.hideDetails();
            this.loadSeries();
        });

        // Search with debounce
        let searchTimeout;
        this.searchInput?.addEventListener('input', () => {
            this.hideDetails();
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => this.filterAndRender(), 300);
        });

        // Back button
        this.detailsBackBtn?.addEventListener('click', () => this.hideDetails({ restoreFocus: true }));

        // Keep activation keys in the details view away from the global
        // player shortcuts, and let Escape return to the grid.
        this.detailsPanel?.addEventListener('keydown', (e) => {
            if ((e.key === ' ' || e.key === 'Enter') && e.target.closest?.('button, a')) {
                e.stopPropagation();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.defaultPrevented || !this.isDetailsOpen()) return;
            if (!document.getElementById('page-series')?.classList.contains('active')) return;
            if (e.target?.closest?.('input, textarea, select')) return;
            e.preventDefault();
            this.hideDetails({ restoreFocus: true });
        });

        // Set up IntersectionObserver for lazy loading
        this.observer = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting && !this.isLoading) {
                this.renderNextBatch();
            }
        }, { rootMargin: '200px' });

        // Favorites filter toggle
        const favBtn = document.getElementById('series-favorites-btn');
        favBtn?.addEventListener('click', () => {
            this.showFavoritesOnly = !this.showFavoritesOnly;
            favBtn.classList.toggle('active', this.showFavoritesOnly);
            this.hideDetails();
            this.filterAndRender();
        });
    }

    async show() {
        // Returning from an episode of the series shown in the details view
        // keeps that view open; any other arrival starts at the grid.
        if (!this.isReturningToDetails()) {
            this.hideDetails();
        }

        // Load sources if not loaded
        // Load sources if not loaded
        if (this.sources.length === 0) {
            await this.loadSources();
        }

        // Load favorites
        await this.loadFavorites();

        // Load series if empty
        if (this.seriesList.length === 0) {
            await this.loadCategories();
            await this.loadSeries();
        }
    }

    hide() {
        // Page is hidden
    }

    async loadFavorites() {
        try {
            const favs = await API.favorites.getAll(null, 'series');
            this.favoriteIds = new Set(favs.map(f => `${f.source_id}:${f.item_id}`));
        } catch (err) {
            console.error('Error loading favorites:', err);
        }
    }

    async loadSources() {
        try {
            const allSources = await API.sources.getAll();
            this.sources = allSources.filter(s => s.type === 'xtream' && s.enabled && API.sources.isVisibleIn(s, 'series'));

            this.sourceSelect.innerHTML = '<option value="">All Sources</option>';
            this.sources.forEach(s => {
                const option = document.createElement('option');
                option.value = s.id;
                option.textContent = s.name;
                this.sourceSelect.appendChild(option);
            });
        } catch (err) {
            console.error('Error loading sources:', err);
        }
    }

    async loadCategories() {
        try {
            this.categories = [];
            this.hiddenCategoryIds = new Set();
            this.categorySelect.innerHTML = '<option value="">All Categories</option>';

            const sourceId = this.sourceSelect.value;
            const sourcesToLoad = sourceId
                ? this.sources.filter(s => s.id === parseInt(sourceId))
                : this.sources;

            // Fetch hidden items for each source
            for (const source of sourcesToLoad) {
                try {
                    const hiddenItems = await API.channels.getHidden(source.id);
                    hiddenItems.forEach(h => {
                        if (h.item_type === 'series_category') {
                            this.hiddenCategoryIds.add(`${source.id}:${h.item_id}`);
                        }
                    });
                } catch (err) {
                    console.warn(`Failed to load hidden items from source ${source.id}`);
                }
            }

            for (const source of sourcesToLoad) {
                try {
                    const cats = await API.proxy.xtream.seriesCategories(source.id);
                    if (cats && Array.isArray(cats)) {
                        cats.forEach(c => {
                            // Skip hidden categories
                            if (!this.hiddenCategoryIds.has(`${source.id}:${c.category_id}`)) {
                                this.categories.push({ ...c, sourceId: source.id });
                            }
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load series categories from source ${source.id}:`, err.message);
                }
            }

            // Populate dropdown
            this.categories.forEach(c => {
                const option = document.createElement('option');
                option.value = `${c.sourceId}:${c.category_id}`;
                option.textContent = c.category_name;
                this.categorySelect.appendChild(option);
            });
        } catch (err) {
            console.error('Error loading categories:', err);
        }
    }

    async loadSeries() {
        this.isLoading = true;
        this.loadError = null;
        this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';

        try {
            this.seriesList = [];

            const sourceId = this.sourceSelect.value;
            const categoryValue = this.categorySelect.value;

            const sourcesToLoad = sourceId
                ? this.sources.filter(s => s.id === parseInt(sourceId))
                : this.sources;

            for (const source of sourcesToLoad) {
                try {
                    // Parse category if selected
                    let catId = null;
                    if (categoryValue) {
                        const [catSourceId, categoryId] = categoryValue.split(':');
                        if (parseInt(catSourceId) === source.id) {
                            catId = categoryId;
                        } else if (sourceId) {
                            continue;
                        }
                    }

                    const series = await API.proxy.xtream.series(source.id, catId);
                    console.log(`[Series] Source ${source.id}, Category ${catId || 'ALL'}: Got ${series?.length || 0} series`);
                    if (series && Array.isArray(series)) {
                        series.forEach(s => {
                            // Skip series from hidden categories
                            if (this.hiddenCategoryIds.has(`${source.id}:${s.category_id}`)) {
                                return;
                            }
                            this.seriesList.push({
                                ...s,
                                sourceId: source.id,
                                id: `${source.id}:${s.series_id}`
                            });
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load series from source ${source.id}:`, err.message);
                }
            }

            console.log(`[Series] Total loaded: ${this.seriesList.length} series`);
            this.isLoading = false;
            this.filterAndRender();
        } catch (err) {
            console.error('Error loading series:', err);
            this.loadError = 'Error loading series';
            this.container.innerHTML = '<div class="empty-state"><p>Error loading series</p></div>';
        } finally {
            this.isLoading = false;
        }
    }

    filterAndRender() {
        if (this.isLoading) {
            this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';
            return;
        }
        if (this.loadError) {
            this.container.innerHTML = `<div class="empty-state"><p>${escapeHtml(this.loadError)}</p></div>`;
            return;
        }

        const searchTerm = this.searchInput?.value?.toLowerCase() || '';

        this.filteredSeries = this.seriesList.filter(s => {
            // Filter by favorites if enabled
            if (this.showFavoritesOnly) {
                const favKey = `${s.sourceId}:${s.series_id}`;
                if (!this.favoriteIds.has(favKey)) return false;
            }
            if (searchTerm && !s.name?.toLowerCase().includes(searchTerm)) {
                return false;
            }
            return true;
        });

        console.log(`[Series] Displaying ${this.filteredSeries.length} of ${this.seriesList.length} series`);

        this.currentBatch = 0;
        this.container.innerHTML = '';

        if (this.filteredSeries.length === 0) {
            this.container.innerHTML = '<div class="empty-state"><p>No series found</p></div>';
            return;
        }

        // Create loader element
        const loader = document.createElement('div');
        loader.className = 'series-loader';
        loader.innerHTML = '<div class="loading-spinner"></div>';
        this.container.appendChild(loader);

        // Render initial batches
        for (let i = 0; i < 5; i++) {
            this.renderNextBatch();
        }

        // Start observing loader
        this.observer.observe(loader);
    }

    renderNextBatch() {
        const start = this.currentBatch * this.batchSize;
        const end = start + this.batchSize;
        const batch = this.filteredSeries.slice(start, end);

        if (batch.length === 0) {
            const loader = this.container.querySelector('.series-loader');
            if (loader) loader.style.display = 'none';
            return;
        }

        const fragment = document.createDocumentFragment();

        batch.forEach(series => {
            const card = document.createElement('div');
            card.className = 'series-card';
            card.dataset.seriesId = series.series_id;
            card.dataset.sourceId = series.sourceId;
            card.tabIndex = 0;

            const poster = NodeCastUrl.image(series.cover);
            const year = series.year || series.releaseDate?.substring(0, 4) || '';
            const rating = series.rating ? `${Icons.star} ${escapeHtml(series.rating)}` : '';

            const isFav = this.favoriteIds.has(`${series.sourceId}:${series.series_id}`);

            card.innerHTML = `
                <div class="series-poster">
                    <img src="${escapeHtml(poster)}" alt="${escapeHtml(series.name)}" 
                         onerror="this.onerror=null;this.src='img/placeholder.png'" loading="lazy">
                    <div class="series-play-overlay">
                        <span class="play-icon">${Icons.play}</span>
                    </div>
                    <button class="favorite-btn ${isFav ? 'active' : ''}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}">
                        <span class="fav-icon">${isFav ? Icons.favorite : Icons.favoriteOutline}</span>
                    </button>
                </div>
                <div class="series-card-info">
                    <div class="series-title">${escapeHtml(series.name)}</div>
                    <div class="series-meta">
                        ${year ? `<span>${escapeHtml(year)}</span>` : ''}
                        ${rating ? `<span>${rating}</span>` : ''}
                    </div>
                </div>
            `;

            card.addEventListener('click', (e) => {
                if (e.target.closest('.favorite-btn')) {
                    const btn = e.target.closest('.favorite-btn');
                    this.toggleFavorite(series, btn);
                    e.stopPropagation();
                } else {
                    this.showSeriesDetails(series);
                }
            });
            card.addEventListener('keydown', (e) => {
                if (e.target !== card || (e.key !== 'Enter' && e.key !== ' ')) return;
                e.preventDefault();
                e.stopPropagation();
                this.showSeriesDetails(series);
            });
            fragment.appendChild(card);
        });

        // Insert before loader
        const loader = this.container.querySelector('.series-loader');
        if (loader) {
            this.container.insertBefore(fragment, loader);
        } else {
            this.container.appendChild(fragment);
        }

        this.currentBatch++;

        // Hide loader if done
        if (end >= this.filteredSeries.length && loader) {
            loader.style.display = 'none';
        }
    }

    isDetailsOpen() {
        return Boolean(this.currentSeries && this.detailsPanel && !this.detailsPanel.classList.contains('hidden'));
    }

    isReturningToDetails() {
        const content = this.app?.pages?.watch?.content;
        const series = this.currentSeries;
        return Boolean(this.isDetailsOpen() && content && series && content.type === 'series' &&
            String(content.seriesId) === String(series.series_id) &&
            String(content.sourceId) === String(series.sourceId));
    }

    isCurrentSeries(series) {
        return Boolean(this.currentSeries && series &&
            String(this.currentSeries.series_id) === String(series.series_id) &&
            String(this.currentSeries.sourceId) === String(series.sourceId));
    }

    async showSeriesDetails(series) {
        if (!this.container || !this.detailsPanel || !this.seasonsContainer || !this.detailsSummary ||
            typeof VodDetails === 'undefined') {
            console.error('[Series] Details panel is unavailable');
            return;
        }

        const loadId = ++this.detailsLoadId;
        if (!this.isDetailsOpen()) this.gridScroll = this.captureGridScroll();
        if (!this.isCurrentSeries(series)) this.selectedSeason = null;
        VodDetails.clear(this.detailsSummary);
        this.currentSeries = series;
        this.currentSeriesInfo = null;

        // Show details panel
        this.container.classList.add('hidden');
        this.detailsPanel.classList.remove('hidden');
        this.detailsPanel.setAttribute('aria-hidden', 'false');
        this.detailsPanel.scrollTop = 0;

        // Catalogue data first, provider details once loaded
        this.renderSummary('Loading episodes\u2026');
        this.detailsSummary.querySelector('.vod-details-title')?.focus({ preventScroll: true });

        // Show loading
        this.seasonsContainer.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';

        try {
            // Fetch series info (seasons/episodes)
            const info = await API.proxy.xtream.seriesInfo(series.sourceId, series.series_id);
            if (loadId !== this.detailsLoadId || !this.isCurrentSeries(series)) return;

            // Store series info for WatchPage
            this.currentSeriesInfo = info || null;

            if (!info || !info.episodes || typeof info.episodes !== 'object' || !Object.keys(info.episodes).length) {
                this.renderSummary('');
                this.seasonsContainer.replaceChildren(this.createHint('No episodes found'));
                return;
            }

            this.renderSeasons(series, info);
            this.renderSummary('');
        } catch (err) {
            if (loadId !== this.detailsLoadId || !this.isCurrentSeries(series)) return;
            console.error('Error loading series info:', err);
            this.renderSummary('');
            const hint = this.createHint('Error loading episodes');
            hint.style.color = 'var(--color-error)';
            this.seasonsContainer.replaceChildren(hint);
        }
    }

    createHint(message) {
        const hint = document.createElement('p');
        hint.className = 'hint';
        hint.textContent = message;
        return hint;
    }

    sortedSeasons(info) {
        return Object.keys(info?.episodes || {})
            .filter(season => Array.isArray(info.episodes[season]) && info.episodes[season].length)
            .sort((a, b) => parseInt(a) - parseInt(b));
    }

    renderSummary(status = '') {
        if (!this.currentSeries || !this.detailsSummary) return;
        const series = this.currentSeries;
        const meta = VodDetails.normalize('series', series, this.currentSeriesInfo || {});
        const firstEpisode = this.firstEpisodeButton();

        const summary = VodDetails.render(meta, {
            idPrefix: 'series-details',
            ids: { title: 'series-title', plot: 'series-plot', poster: 'series-poster' },
            playLabel: firstEpisode
                ? `Play S${firstEpisode.dataset.season} E${firstEpisode.dataset.episodeNum}`
                : '',
            onPlay: () => firstEpisode && this.playEpisode(firstEpisode),
            favorite: {
                active: this.favoriteIds.has(`${series.sourceId}:${series.series_id}`),
                onToggle: (btn) => this.toggleFavorite(series, btn)
            },
            status
        });
        VodDetails.replace(this.detailsSummary, summary);
    }

    firstEpisodeButton() {
        return this.seasonsContainer?.querySelector('.season-group:not([data-season="0"]) .episode-item')
            || this.seasonsContainer?.querySelector('.episode-item');
    }

    seasonLabel(seasonNum) {
        return String(seasonNum) === '0' ? 'Specials' : `Season ${seasonNum}`;
    }

    /**
     * Seasons as a row of tabs with a panel of episode cards per season.
     */
    renderSeasons(series, info) {
        const seasons = this.sortedSeasons(info);
        const regular = seasons.find(season => String(season) !== '0') ?? seasons[0];
        const selected = seasons.includes(this.selectedSeason) ? this.selectedSeason : regular;
        const seriesPoster = VodDetails.normalize('series', series, info || {}).poster;

        const section = document.createElement('section');
        section.className = 'vod-seasons';
        section.setAttribute('aria-labelledby', 'series-seasons-heading');
        const heading = document.createElement('h4');
        heading.className = 'vod-section-title';
        heading.id = 'series-seasons-heading';
        heading.textContent = 'Seasons & Episodes';
        section.appendChild(heading);

        const tabs = document.createElement('div');
        tabs.className = 'season-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', 'Seasons');
        section.appendChild(tabs);

        const panels = [];
        const tabButtons = [];
        seasons.forEach(seasonNum => {
            const episodes = info.episodes[seasonNum];
            const safeId = String(seasonNum).replace(/[^A-Za-z0-9_-]/g, '');
            const isSelected = seasonNum === selected;

            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'season-tab';
            tab.id = `series-season-${safeId}-tab`;
            tab.dataset.season = String(seasonNum);
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-controls', `series-season-${safeId}-episodes`);
            tab.setAttribute('aria-selected', isSelected ? 'true' : 'false');
            tab.tabIndex = isSelected ? 0 : -1;
            const name = document.createElement('span');
            name.className = 'season-name';
            name.textContent = this.seasonLabel(seasonNum);
            const count = document.createElement('span');
            count.className = 'season-count';
            count.textContent = String(episodes.length);
            count.setAttribute('aria-label', `${episodes.length} episodes`);
            tab.append(name, count);
            tabs.appendChild(tab);
            tabButtons.push(tab);

            const group = document.createElement('div');
            group.className = 'season-group episode-list';
            group.id = `series-season-${safeId}-episodes`;
            group.dataset.season = String(seasonNum);
            group.setAttribute('role', 'tabpanel');
            group.setAttribute('aria-labelledby', tab.id);
            group.hidden = !isSelected;

            episodes.forEach(ep => group.appendChild(this.createEpisodeCard(series, seasonNum, ep, seriesPoster)));
            panels.push(group);
        });

        const select = (tab, focus) => {
            for (const other of tabButtons) {
                const active = other === tab;
                other.setAttribute('aria-selected', active ? 'true' : 'false');
                other.tabIndex = active ? 0 : -1;
            }
            for (const panel of panels) panel.hidden = panel.dataset.season !== tab.dataset.season;
            this.selectedSeason = tab.dataset.season;
            if (focus) tab.focus();
            tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        };
        tabButtons.forEach((tab, index) => {
            tab.addEventListener('click', () => select(tab, false));
            tab.addEventListener('keydown', event => {
                let next = null;
                if (event.key === 'ArrowRight') next = tabButtons[(index + 1) % tabButtons.length];
                else if (event.key === 'ArrowLeft') next = tabButtons[(index - 1 + tabButtons.length) % tabButtons.length];
                else if (event.key === 'Home') next = tabButtons[0];
                else if (event.key === 'End') next = tabButtons[tabButtons.length - 1];
                if (!next) return;
                event.preventDefault();
                event.stopPropagation();
                select(next, true);
            });
        });

        section.append(...panels);
        this.seasonsContainer.replaceChildren(section);
    }

    createEpisodeCard(series, seasonNum, ep, fallbackImage) {
        const episodeNum = VodDetails.text(ep?.episode_num, 10) || '1';
        const title = VodDetails.text(ep?.title, 300) || `Episode ${episodeNum}`;
        const epInfo = ep?.info && typeof ep.info === 'object' && !Array.isArray(ep.info) ? ep.info : {};
        const plot = VodDetails.text(epInfo.plot || epInfo.description, 400);
        const durationSeconds = VodDetails.runtimeSeconds({ ...epInfo, duration: epInfo.duration || ep?.duration });
        const duration = durationSeconds ? VodDetails.formatRuntime(durationSeconds) : VodDetails.text(ep?.duration, 20);

        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'episode-item episode-card';
        item.dataset.episodeId = String(ep?.id ?? '');
        item.dataset.sourceId = String(series.sourceId);
        item.dataset.container = VodDetails.text(ep?.container_extension, 10).replace(/[^A-Za-z0-9]/g, '') || 'mp4';
        item.dataset.season = String(seasonNum);
        item.dataset.episodeNum = episodeNum;
        item.setAttribute('aria-label', `Play season ${seasonNum}, episode ${episodeNum}: ${title}`);

        const thumb = document.createElement('span');
        thumb.className = 'episode-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        const img = document.createElement('img');
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        const artwork = VodDetails.safeImageUrl(epInfo.movie_image) || fallbackImage;
        if (VodDetails.loadImage(img, artwork, { onFail: () => img.remove() })) thumb.appendChild(img);
        const play = document.createElement('span');
        play.className = 'episode-thumb-play';
        play.innerHTML = Icons.play; // static application icon
        thumb.appendChild(play);

        const body = document.createElement('span');
        body.className = 'episode-body';
        const number = document.createElement('span');
        number.className = 'episode-number';
        number.textContent = `S${seasonNum} E${episodeNum}`;
        const titleEl = document.createElement('span');
        titleEl.className = 'episode-title';
        titleEl.textContent = title;
        const durationEl = document.createElement('span');
        durationEl.className = 'episode-duration';
        durationEl.textContent = duration;
        const head = document.createElement('span');
        head.className = 'episode-head';
        head.append(number, durationEl);
        body.append(head, titleEl);
        if (plot) {
            const plotEl = document.createElement('span');
            plotEl.className = 'episode-plot';
            plotEl.textContent = plot;
            body.appendChild(plotEl);
        }
        item.append(thumb, body);
        item.addEventListener('click', () => this.playEpisode(item));
        return item;
    }

    /**
     * Scroll positions of the grid and the elements around it, so Back
     * returns to the same place. Which one scrolls depends on the layout.
     */
    captureGridScroll() {
        const page = document.getElementById('page-series');
        const scroller = document.scrollingElement || document.documentElement;
        return {
            grid: this.container?.scrollTop || 0,
            page: page?.scrollTop || 0,
            window: scroller?.scrollTop || 0
        };
    }

    restoreGridScroll(position) {
        if (!position) return;
        const page = document.getElementById('page-series');
        const scroller = document.scrollingElement || document.documentElement;
        if (this.container) this.container.scrollTop = position.grid;
        if (page) page.scrollTop = position.page;
        if (scroller) scroller.scrollTop = position.window;
    }

    hideDetails({ restoreFocus = false } = {}) {
        const series = this.currentSeries;
        const wasOpen = this.isDetailsOpen();
        const position = this.gridScroll;
        this.detailsLoadId++;
        this.gridScroll = null;
        if (this.detailsPanel) {
            const hadFocus = this.detailsPanel.contains(document.activeElement);
            this.detailsPanel.classList.add('hidden');
            this.detailsPanel.setAttribute('aria-hidden', 'true');
            this.detailsPanel.scrollTop = 0;
            if (this.detailsSummary && typeof VodDetails !== 'undefined') VodDetails.clear(this.detailsSummary);
            this.seasonsContainer?.replaceChildren();
            this.container?.classList.remove('hidden');
            if (wasOpen) this.restoreGridScroll(position);
            if (series && (restoreFocus || hadFocus)) {
                this.findCard(series)?.focus({ preventScroll: true });
            }
        } else {
            this.container?.classList.remove('hidden');
        }
        this.currentSeries = null;
    }

    findCard(series) {
        return Array.from(this.container?.querySelectorAll('.series-card') || []).find(card =>
            card.dataset.seriesId === String(series.series_id) &&
            card.dataset.sourceId === String(series.sourceId)) || null;
    }

    async playEpisode(episodeEl) {
        const episodeId = episodeEl.dataset.episodeId;
        const sourceId = parseInt(episodeEl.dataset.sourceId);
        const container = episodeEl.dataset.container || 'mp4';

        // Get season and episode number from the episode element context
        const seasonGroup = episodeEl.closest('.season-group');
        const seasonHeader = seasonGroup?.querySelector('.season-name')?.textContent || '';
        const seasonMatch = seasonHeader.match(/Season (\d+)/);
        const seasonNum = episodeEl.dataset.season || (seasonMatch ? seasonMatch[1] : '1');
        const episodeNum = episodeEl.dataset.episodeNum ||
            episodeEl.querySelector('.episode-number')?.textContent?.replace('E', '') || '1';
        const episode = Object.values(this.currentSeriesInfo?.episodes || {})
            .flat()
            .find(item => String(item.id) === String(episodeId));

        try {
            // Get stream URL for episode (use 'series' type)
            const result = await API.proxy.xtream.getStreamUrl(sourceId, episodeId, 'series', container);

            if (result && result.url) {
                // Play in dedicated Watch page
                if (this.app.pages.watch) {
                    const episodeTitle = episodeEl.querySelector('.episode-title')?.textContent || `Episode ${episodeNum}`;

                    this.app.pages.watch.play({
                        type: 'series',
                        id: episodeId,
                        title: this.currentSeries?.name || 'Series',
                        subtitle: `S${seasonNum} E${episodeNum} - ${episodeTitle}`,
                        poster: this.currentSeries?.cover,
                        description: this.currentSeries?.plot || this.currentSeriesInfo?.info?.plot || '',
                        year: this.currentSeries?.year,
                        rating: this.currentSeries?.rating,
                        sourceId: sourceId,
                        seriesId: this.currentSeries?.series_id,
                        seriesInfo: this.currentSeriesInfo,
                        currentSeason: seasonNum,
                        currentEpisode: episodeNum,
                        containerExtension: container,
                        duration: episode?.duration_secs ?? episode?.duration
                    }, result.url);
                }
            }
        } catch (err) {
            console.error('Error playing episode:', err);
        }
    }

    async toggleFavorite(series, btn) {
        const favKey = `${series.sourceId}:${series.series_id}`;
        const isFav = this.favoriteIds.has(favKey);

        try {
            // Optimistic update of every button for this series (grid and details)
            this.setFavoriteState(series, !isFav, btn);
            if (isFav) {
                await API.favorites.remove(series.sourceId, series.series_id, 'series');
            } else {
                await API.favorites.add(series.sourceId, series.series_id, 'series');
            }
        } catch (err) {
            console.error('Error toggling favorite:', err);
            // Revert on error
            this.setFavoriteState(series, isFav, btn);
        }
    }

    setFavoriteState(series, active, extraButton = null) {
        const favKey = `${series.sourceId}:${series.series_id}`;
        if (active) this.favoriteIds.add(favKey);
        else this.favoriteIds.delete(favKey);

        const buttons = new Set();
        const cardButton = this.findCard(series)?.querySelector('.favorite-btn');
        if (cardButton) buttons.add(cardButton);
        if (extraButton) buttons.add(extraButton);
        if (this.isCurrentSeries(series)) {
            const detailsButton = this.detailsSummary?.querySelector('.vod-favorite-btn');
            if (detailsButton) buttons.add(detailsButton);
        }

        for (const button of buttons) {
            if (button.classList.contains('vod-favorite-btn')) {
                VodDetails.applyFavoriteState(button, active);
                continue;
            }
            button.classList.toggle('active', active);
            button.title = active ? 'Remove from Favorites' : 'Add to Favorites';
            const iconSpan = button.querySelector('.fav-icon');
            if (iconSpan) iconSpan.innerHTML = active ? Icons.favorite : Icons.favoriteOutline;
        }
    }
}

window.SeriesPage = SeriesPage;
