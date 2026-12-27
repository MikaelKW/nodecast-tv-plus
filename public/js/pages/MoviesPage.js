/**
 * Movies Page Controller
 * Handles VOD movie browsing and playback
 */

class MoviesPage {
    constructor(app) {
        this.app = app;
        this.container = document.getElementById('movies-grid');
        this.sourceSelect = document.getElementById('movies-source-select');
        this.categorySelect = document.getElementById('movies-category-select');
        this.searchInput = document.getElementById('movies-search');
        this.detailsPanel = document.getElementById('movie-details');
        this.detailsSummary = document.getElementById('movie-details-summary');
        this.detailsBackBtn = this.detailsPanel?.querySelector('.movie-back-btn') || null;
        this.gridScroll = null; // grid scroll position to restore on Back

        this.movies = [];
        this.categories = [];
        this.sources = [];
        this.currentBatch = 0;
        this.batchSize = 24;
        this.filteredMovies = [];
        this.isLoading = false;
        this.loadError = null;
        this.categoriesLoadId = 0;
        this.moviesLoadId = 0;
        this.observer = null;
        this.favoriteIds = new Set(); // Track favorite movie IDs
        this.showFavoritesOnly = false;
        this.currentDetails = null; // { movie, info, meta } for the open details view
        this.detailsLoadId = 0;

        this.init();
    }

    init() {
        // Source change handler
        this.sourceSelect?.addEventListener('change', async () => {
            this.hideDetails();
            await this.loadCategories();
            await this.loadMovies();
        });

        // Category change handler
        this.categorySelect?.addEventListener('change', () => {
            this.hideDetails();
            this.loadMovies();
        });

        // Search with debounce
        let searchTimeout;
        this.searchInput?.addEventListener('input', () => {
            this.hideDetails();
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => this.filterAndRender(), 300);
        });

        // Set up IntersectionObserver for lazy loading
        this.observer = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting && !this.isLoading) {
                this.renderNextBatch();
            }
        }, { rootMargin: '200px' });

        // Favorites filter toggle
        const favBtn = document.getElementById('movies-favorites-btn');
        favBtn?.addEventListener('click', () => {
            this.showFavoritesOnly = !this.showFavoritesOnly;
            favBtn.classList.toggle('active', this.showFavoritesOnly);
            this.hideDetails();
            this.filterAndRender();
        });

        // Details view: back button, Escape, and keeping activation keys
        // away from the global player shortcuts.
        this.detailsBackBtn?.addEventListener('click', () => this.hideDetails({ restoreFocus: true }));
        this.detailsPanel?.addEventListener('keydown', (e) => {
            if ((e.key === ' ' || e.key === 'Enter') && e.target.closest?.('button, a')) {
                e.stopPropagation();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.defaultPrevented || !this.isDetailsOpen()) return;
            if (!document.getElementById('page-movies')?.classList.contains('active')) return;
            if (e.target?.closest?.('input, textarea, select')) return;
            e.preventDefault();
            this.hideDetails({ restoreFocus: true });
        });
    }

    async show() {
        // Returning from playback of the movie shown in the details view keeps
        // that view open; any other arrival starts at the grid.
        if (this.isDetailsOpen() && !this.isReturningToDetails()) {
            this.hideDetails();
        }

        // Load sources if not loaded
        if (this.sources.length === 0) {
            await this.loadSources();
        }

        // Load favorites
        await this.loadFavorites();

        // Load movies if empty
        if (this.movies.length === 0) {
            await this.loadCategories();
            await this.loadMovies();
        }
    }

    hide() {
        // Page is hidden
    }

    async loadFavorites() {
        try {
            const favs = await API.favorites.getAll(null, 'movie');
            this.favoriteIds = new Set(favs.map(f => `${f.source_id}:${f.item_id}`));
        } catch (err) {
            console.error('Error loading favorites:', err);
        }
    }


    async loadSources() {
        try {
            const allSources = await API.sources.getAll();
            this.sources = allSources.filter(s => s.type === 'xtream' && s.enabled && API.sources.isVisibleIn(s, 'movies'));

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
        const loadId = ++this.categoriesLoadId;
        try {
            const categories = [];
            const hiddenCategoryIds = new Set(); // Track hidden categories

            const sourceId = this.sourceSelect.value;
            const sourcesToLoad = sourceId
                ? this.sources.filter(s => s.id === parseInt(sourceId))
                : this.sources;

            // Fetch hidden items for each source
            for (const source of sourcesToLoad) {
                try {
                    const hiddenItems = await API.channels.getHidden(source.id);
                    hiddenItems.forEach(h => {
                        if (h.item_type === 'vod_category') {
                            hiddenCategoryIds.add(`${source.id}:${h.item_id}`);
                        }
                    });
                } catch (err) {
                    console.warn(`Failed to load hidden items from source ${source.id}`);
                }
            }

            for (const source of sourcesToLoad) {
                try {
                    const cats = await API.proxy.xtream.vodCategories(source.id);
                    if (cats && Array.isArray(cats)) {
                        cats.forEach(c => {
                            // Skip hidden categories
                            if (!hiddenCategoryIds.has(`${source.id}:${c.category_id}`)) {
                                categories.push({ ...c, sourceId: source.id });
                            }
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load categories from source ${source.id}:`, err.message);
                }
            }

            if (loadId !== this.categoriesLoadId) return;

            this.categories = categories;
            this.hiddenCategoryIds = hiddenCategoryIds;
            this.categorySelect.innerHTML = '<option value="">All Categories</option>';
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

    async loadMovies() {
        const loadId = ++this.moviesLoadId;
        this.isLoading = true;
        this.loadError = null;
        this.container.innerHTML = '<div class="loading"><div class="loading-spinner"></div></div>';

        try {
            const loadedMovies = [];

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
                            continue; // Skip this source if category is from different source
                        }
                    }

                    const movies = await API.proxy.xtream.vodStreams(source.id, catId);
                    console.log(`[Movies] Source ${source.id}, Category ${catId || 'ALL'}: Got ${movies?.length || 0} movies`);
                    if (movies && Array.isArray(movies)) {
                        movies.forEach(m => {
                            // Skip movies from hidden categories
                            if (this.hiddenCategoryIds && this.hiddenCategoryIds.has(`${source.id}:${m.category_id}`)) {
                                return;
                            }
                            loadedMovies.push({
                                ...m,
                                sourceId: source.id,
                                id: `${source.id}:${m.stream_id}`
                            });
                        });
                    }
                } catch (err) {
                    console.warn(`Failed to load movies from source ${source.id}:`, err.message);
                }
            }

            if (loadId !== this.moviesLoadId) return;

            this.movies = loadedMovies;
            console.log(`[Movies] Total loaded: ${this.movies.length} movies`);
            this.isLoading = false;
            this.filterAndRender();
        } catch (err) {
            if (loadId !== this.moviesLoadId) return;
            console.error('Error loading movies:', err);
            this.loadError = 'Error loading movies';
            this.container.innerHTML = '<div class="empty-state"><p>Error loading movies</p></div>';
        } finally {
            if (loadId === this.moviesLoadId) this.isLoading = false;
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

        this.filteredMovies = this.movies.filter(m => {
            // Filter by favorites if enabled
            if (this.showFavoritesOnly) {
                const favKey = `${m.sourceId}:${m.stream_id}`;
                if (!this.favoriteIds.has(favKey)) return false;
            }
            if (searchTerm && !m.name?.toLowerCase().includes(searchTerm)) {
                return false;
            }
            return true;
        });

        console.log(`[Movies] Displaying ${this.filteredMovies.length} of ${this.movies.length} movies`);

        this.currentBatch = 0;
        this.container.innerHTML = '';

        if (this.filteredMovies.length === 0) {
            this.container.innerHTML = '<div class="empty-state"><p>No movies found</p></div>';
            return;
        }

        // Create loader element
        const loader = document.createElement('div');
        loader.className = 'movies-loader';
        loader.innerHTML = '<div class="loading-spinner"></div>';
        this.container.appendChild(loader);

        // Render initial batches (more to fill viewport)
        for (let i = 0; i < 5; i++) {
            this.renderNextBatch();
        }

        // Start observing loader
        this.observer.observe(loader);
    }

    renderNextBatch() {
        const start = this.currentBatch * this.batchSize;
        const end = start + this.batchSize;
        const batch = this.filteredMovies.slice(start, end);

        console.log(`[Movies] Rendering batch ${this.currentBatch}: ${batch.length} cards (${start}-${end})`);

        if (batch.length === 0) {
            const loader = this.container.querySelector('.movies-loader');
            if (loader) loader.style.display = 'none';
            return;
        }

        const fragment = document.createDocumentFragment();

        batch.forEach(movie => {
            const card = document.createElement('div');
            card.className = 'movie-card';
            card.dataset.movieId = movie.stream_id;
            card.dataset.sourceId = movie.sourceId;
            card.tabIndex = 0;

            const poster = NodeCastUrl.image(movie.stream_icon || movie.cover);
            const year = movie.year || movie.releaseDate?.substring(0, 4) || '';
            const rating = movie.rating ? `${Icons.star} ${escapeHtml(movie.rating)}` : '';

            const isFav = this.favoriteIds.has(`${movie.sourceId}:${movie.stream_id}`);

            card.innerHTML = `
                <div class="movie-poster">
                    <img src="${escapeHtml(poster)}" alt="${escapeHtml(movie.name)}" 
                         onerror="this.onerror=null;this.src='img/placeholder.png'" loading="lazy">
                    <div class="movie-play-overlay">
                        <span class="play-icon">${Icons.play}</span>
                    </div>
                    <button class="favorite-btn ${isFav ? 'active' : ''}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}">
                        <span class="fav-icon">${isFav ? Icons.favorite : Icons.favoriteOutline}</span>
                    </button>
                </div>
                <div class="movie-info">
                    <div class="movie-title">${escapeHtml(movie.name)}</div>
                    <div class="movie-meta">
                        ${year ? `<span>${escapeHtml(year)}</span>` : ''}
                        ${rating ? `<span>${rating}</span>` : ''}
                    </div>
                </div>
            `;

            // Card click opens the details view, but not if clicking favorite button
            card.addEventListener('click', (e) => {
                if (e.target.closest('.favorite-btn')) {
                    const btn = e.target.closest('.favorite-btn');
                    this.toggleFavorite(movie, btn);
                    e.stopPropagation();
                } else {
                    this.showMovieDetails(movie);
                }
            });
            card.addEventListener('keydown', (e) => {
                if (e.target !== card || (e.key !== 'Enter' && e.key !== ' ')) return;
                e.preventDefault();
                e.stopPropagation();
                this.showMovieDetails(movie);
            });
            fragment.appendChild(card);
        });

        // Insert before loader
        const loader = this.container.querySelector('.movies-loader');
        if (loader) {
            this.container.insertBefore(fragment, loader);
        } else {
            this.container.appendChild(fragment);
        }

        this.currentBatch++;

        // Hide loader if done
        if (end >= this.filteredMovies.length && loader) {
            loader.style.display = 'none';
        }
    }

    isDetailsOpen() {
        return Boolean(this.currentDetails && this.detailsPanel && !this.detailsPanel.classList.contains('hidden'));
    }

    isReturningToDetails() {
        const content = this.app?.pages?.watch?.content;
        const movie = this.currentDetails?.movie;
        return Boolean(content && movie && content.type === 'movie' &&
            String(content.id) === String(movie.stream_id) &&
            String(content.sourceId) === String(movie.sourceId));
    }

    isCurrentDetails(movie) {
        const current = this.currentDetails?.movie;
        return Boolean(current && movie &&
            String(current.stream_id) === String(movie.stream_id) &&
            String(current.sourceId) === String(movie.sourceId));
    }

    async showMovieDetails(movie) {
        if (!this.detailsPanel || !this.detailsSummary || typeof VodDetails === 'undefined') {
            // Without the details view, keep the previous behaviour.
            return this.playMovie(movie);
        }

        const loadId = ++this.detailsLoadId;
        if (!this.isDetailsOpen()) this.gridScroll = this.captureGridScroll();
        VodDetails.clear(this.detailsSummary);
        this.currentDetails = { movie, info: null, meta: null };

        this.container.classList.add('hidden');
        this.detailsPanel.classList.remove('hidden');
        this.detailsPanel.setAttribute('aria-hidden', 'false');
        this.detailsPanel.scrollTop = 0;

        // Catalogue data first, provider details once loaded.
        this.renderDetails('Loading details\u2026');
        this.detailsSummary.querySelector('.vod-play-btn')?.focus({ preventScroll: true });

        let info = null;
        let status = '';
        try {
            info = await API.proxy.xtream.vodInfo(movie.sourceId, movie.stream_id);
            if (!VodDetails.hasDetails(info)) {
                status = 'The provider has no extra details for this movie.';
            }
        } catch (err) {
            if (loadId === this.detailsLoadId) {
                console.warn('[Movies] Movie details unavailable:', err.message);
            }
            status = 'More details are not available from the provider right now.';
        }
        // A slower response for an earlier selection never replaces the
        // movie that is shown now.
        if (loadId !== this.detailsLoadId || !this.isCurrentDetails(movie)) return;
        this.currentDetails.info = info && typeof info === 'object' ? info : {};
        this.renderDetails(status);
    }

    renderDetails(status = '') {
        if (!this.currentDetails || !this.detailsSummary) return;
        const { movie, info } = this.currentDetails;
        const meta = VodDetails.normalize('movie', movie, info || {});
        this.currentDetails.meta = meta;

        const summary = VodDetails.render(meta, {
            idPrefix: 'movie-details',
            playLabel: 'Play',
            onPlay: () => this.playMovie(movie, meta),
            favorite: {
                active: this.favoriteIds.has(`${movie.sourceId}:${movie.stream_id}`),
                onToggle: (btn) => this.toggleFavorite(movie, btn)
            },
            status
        });
        VodDetails.replace(this.detailsSummary, summary);
    }

    /**
     * Scroll positions of the grid and the elements around it, so Back
     * returns to the same place. Which one scrolls depends on the layout.
     */
    captureGridScroll() {
        const page = document.getElementById('page-movies');
        const scroller = document.scrollingElement || document.documentElement;
        return {
            grid: this.container?.scrollTop || 0,
            page: page?.scrollTop || 0,
            window: scroller?.scrollTop || 0
        };
    }

    restoreGridScroll(position) {
        if (!position) return;
        const page = document.getElementById('page-movies');
        const scroller = document.scrollingElement || document.documentElement;
        if (this.container) this.container.scrollTop = position.grid;
        if (page) page.scrollTop = position.page;
        if (scroller) scroller.scrollTop = position.window;
    }

    hideDetails({ restoreFocus = false } = {}) {
        const movie = this.currentDetails?.movie;
        const wasOpen = this.isDetailsOpen();
        const position = this.gridScroll;
        this.detailsLoadId++;
        this.currentDetails = null;
        this.gridScroll = null;
        if (!this.detailsPanel) return;
        const hadFocus = this.detailsPanel.contains(document.activeElement);
        this.detailsPanel.classList.add('hidden');
        this.detailsPanel.setAttribute('aria-hidden', 'true');
        if (this.detailsSummary && typeof VodDetails !== 'undefined') VodDetails.clear(this.detailsSummary);
        this.container?.classList.remove('hidden');
        if (wasOpen) this.restoreGridScroll(position);
        if (movie && (restoreFocus || hadFocus)) {
            this.findCard(movie)?.focus({ preventScroll: true });
        }
    }

    findCard(movie) {
        return Array.from(this.container?.querySelectorAll('.movie-card') || []).find(card =>
            card.dataset.movieId === String(movie.stream_id) &&
            card.dataset.sourceId === String(movie.sourceId)) || null;
    }

    async playMovie(movie, meta = null) {
        try {
            // Get stream URL for movie using the actual container extension from API
            // Xtream API returns container_extension (e.g., 'mp4', 'mkv', 'avi')
            const container = movie.container_extension || 'mp4';
            const result = await API.proxy.xtream.getStreamUrl(movie.sourceId, movie.stream_id, 'movie', container);

            if (result && result.url) {
                // Play in dedicated Watch page
                if (this.app.pages.watch) {
                    this.app.pages.watch.play({
                        type: 'movie',
                        id: movie.stream_id,
                        title: movie.name,
                        poster: meta?.poster || movie.stream_icon || movie.cover,
                        description: meta?.plot || movie.plot || '',
                        year: meta?.year || movie.year || movie.releaseDate?.substring(0, 4),
                        rating: movie.rating,
                        sourceId: movie.sourceId,
                        categoryId: movie.category_id,
                        containerExtension: container,
                        duration: movie.duration_secs ?? movie.duration ?? (meta?.runtimeSeconds || undefined)
                    }, result.url);
                }
            }
        } catch (err) {
            console.error('Error playing movie:', err);
        }
    }
    async toggleFavorite(movie, btn) {
        const favKey = `${movie.sourceId}:${movie.stream_id}`;
        const isFav = this.favoriteIds.has(favKey);

        try {
            // Optimistic update of every button for this movie (grid and details)
            this.setFavoriteState(movie, !isFav, btn);
            if (isFav) {
                await API.favorites.remove(movie.sourceId, movie.stream_id, 'movie');
            } else {
                await API.favorites.add(movie.sourceId, movie.stream_id, 'movie');
            }
        } catch (err) {
            console.error('Error toggling favorite:', err);
            // Revert on error
            this.setFavoriteState(movie, isFav, btn);
        }
    }

    setFavoriteState(movie, active, extraButton = null) {
        const favKey = `${movie.sourceId}:${movie.stream_id}`;
        if (active) this.favoriteIds.add(favKey);
        else this.favoriteIds.delete(favKey);

        const buttons = new Set();
        const cardButton = this.findCard(movie)?.querySelector('.favorite-btn');
        if (cardButton) buttons.add(cardButton);
        if (extraButton) buttons.add(extraButton);
        if (this.isCurrentDetails(movie)) {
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

window.MoviesPage = MoviesPage;
