/**
 * EPG Guide Component
 * Cable TV-style program guide grid
 */

class EpgGuide {
    constructor() {
        this.container = document.getElementById('epg-grid');
        this.dateDisplay = document.getElementById('guide-date');
        this.prevBtn = document.getElementById('guide-prev');
        this.nextBtn = document.getElementById('guide-next');
        this.nextBtn = document.getElementById('guide-next');
        this.groupSelect = document.getElementById('epg-group-select');
        this.searchInput = document.getElementById('epg-search');

        this.channels = [];
        this.programmes = [];
        this.nowChannels = [];
        this.nowByChannel = new Map();
        this.programmesByChannel = new Map();
        this.channelMap = new Map();
        this.nowChannelMap = new Map();
        this.fullEpgLoaded = false;
        this.currentDate = new Date();
        this.timeOffset = 0; // Hours offset from now
        this.pixelsPerMinute = 6.67; // Width scaling (30min = 200px)
        this.favorites = new Set(); // Set<"sourceId:channelId">
        this.selectedGroup = 'Favorites'; // Default to Favorites
        this.isLoading = false;
        this.loadError = null;

        // Virtual scrolling properties
        this.filteredChannels = [];
        this.rowHeight = 60; // Height of each channel row in pixels
        this.bufferRows = 5; // Extra rows to render above/below viewport
        this.startTime = null;
        this.endTime = null;
        this.epgContainer = null;
        this.epgSpacer = null;
        this.scrollContainer = null;
        this.visibleRows = new Map(); // Map<index, rowElement>
        this._scrollHandler = null;
        this._lastVisibleStart = -1;
        this._lastVisibleEnd = -1;

        this.init();
    }

    /**
     * Get proxied image URL to avoid mixed content errors on HTTPS
     * Only proxies HTTP URLs when on HTTPS page
     */
    getProxiedImageUrl(url) {
        if (!url || url.length === 0) return 'img/placeholder.png';
        // Only proxy if we're on HTTPS and the image is HTTP
        if (window.location.protocol === 'https:' && url.startsWith('http://')) {
            return NodeCastUrl.resolve(`/api/proxy/image?url=${encodeURIComponent(url)}`);
        }
        return url;
    }

    init() {
        this.prevBtn.addEventListener('click', () => this.navigate(-2));
        this.nextBtn.addEventListener('click', () => this.navigate(2));

        // Group filter change
        this.groupSelect?.addEventListener('change', () => {
            this.selectedGroup = this.groupSelect.value;
            this.render();
        });

        // Search input
        if (this.searchInput) {
            this.searchInput.addEventListener('input', this.debounce(() => {
                this.render();
            }, 300));
        }

        // Update current time indicator every minute
        setInterval(() => this.updateNowIndicator(), 60000);

        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && this._backgroundRefreshTimer) {
                this.refreshNowPlayingIfVisible().catch(err => {
                    console.error('[EPG] Visibility refresh failed:', err);
                });
            }
        });

        this.initResizer();
    }

    /**
     * Initialize sidebar resizer
     */
    initResizer() {
        let isResizing = false;
        let startX, startWidth;

        document.addEventListener('mousedown', (e) => {
            if (e.target.classList.contains('resize-handle')) {
                isResizing = true;
                startX = e.clientX;
                const sidebar = document.querySelector('.epg-channel-info');
                startWidth = sidebar.getBoundingClientRect().width;
                e.target.classList.add('active');
                document.body.style.cursor = 'col-resize';
                e.preventDefault(); // Prevent text selection
            }
        });

        document.addEventListener('mousemove', (e) => {
            if (!isResizing) return;

            const diff = e.clientX - startX;
            const newWidth = Math.max(150, Math.min(500, startWidth + diff)); // Min 150px, Max 500px

            document.documentElement.style.setProperty('--epg-sidebar-width', `${newWidth}px`);
            this.updateNowIndicator(); // Update line position
        });

        document.addEventListener('mouseup', () => {
            if (isResizing) {
                isResizing = false;
                document.querySelectorAll('.resize-handle').forEach(h => h.classList.remove('active'));
                document.body.style.cursor = '';
            }
        });
    }

    /**
     * Navigate time
     */
    navigate(hours) {
        this.timeOffset += hours;
        this.render();
    }

    /**
     * Start background EPG display refresh timer
     * This only refreshes the UI from cached server data.
     * The actual sync runs on the server independently.
     */
    startBackgroundRefresh() {
        // Clear any existing timer
        this.stopBackgroundRefresh();

        // Refresh display from cache every 5 minutes to pick up server-side sync results
        const refreshIntervalMs = 5 * 60 * 1000; // 5 minutes

        console.log('[EPG] Starting display refresh timer: every 5 minutes');

        this._backgroundRefreshTimer = setInterval(() => {
            this.refreshNowPlayingIfVisible().catch(err => {
                console.error('[EPG] Display refresh failed:', err);
            });
        }, refreshIntervalMs);
    }

    async refreshNowPlayingIfVisible() {
        if (document.hidden) return false;

        console.log('[EPG] Refreshing now-playing data from cache');
        await this.fetchNowPlaying();
        if (window.app?.channelList) {
            window.app.channelList.clearProgramInfoCache();
            window.app.channelList.updateVisibleEpgInfo?.();
        }
        return true;
    }

    /**
     * Stop background EPG refresh timer
     */
    stopBackgroundRefresh() {
        if (this._backgroundRefreshTimer) {
            clearInterval(this._backgroundRefreshTimer);
            this._backgroundRefreshTimer = null;
            console.log('[EPG] Background refresh timer stopped');
        }
    }

    /**
     * Get last refresh time for display
     */
    getLastRefreshTime() {
        return this.lastRefreshTime || null;
    }

    /**
     * Load EPG data (server-side caching)
     */
    async loadEpg(forceRefresh = false) {
        this.isLoading = true;
        this.loadError = null;
        try {
            this.container.innerHTML = '<div class="loading"></div>';
            await this.fetchEpgData(forceRefresh);
            this.fullEpgLoaded = true;
            this.lastRefreshTime = new Date();
            this.isLoading = false;
            this.render();

            if (!this._backgroundRefreshTimer) {
                this.startBackgroundRefresh();
            }
        } catch (err) {
            this.isLoading = false;
            this.loadError = 'Unable to load EPG data';
            console.error('Error loading EPG:', err);
            this.container.innerHTML = `
        <div class="empty-state">
          <p>Error loading EPG</p>
          <p class="hint">${err.message}</p>
        </div>
      `;
        }
    }

    /**
     * Fetch EPG data from sources
     */
    async fetchEpgData() {
        const data = await this._fetchFromSources('full');
        this.channels = data.channels;
        this.programmes = data.programmes;
        this.channelMap = this._indexChannels(this.channels);
        this.programmesByChannel = new Map();

        for (const programme of this.programmes) {
            const channelProgrammes = this.programmesByChannel.get(programme.channelId) || [];
            channelProgrammes.push(programme);
            this.programmesByChannel.set(programme.channelId, channelProgrammes);
        }
        for (const channelProgrammes of this.programmesByChannel.values()) {
            channelProgrammes.sort((a, b) => new Date(a.start) - new Date(b.start));
        }

        await this._loadFavorites();
    }

    async fetchNowPlaying() {
        const data = await this._fetchFromSources('now');
        this.nowChannels = data.channels;
        this.nowChannelMap = this._indexChannels(this.nowChannels);
        this.nowByChannel = new Map(data.programmes.map(programme => [programme.channelId, programme]));

        if (!this.fullEpgLoaded) {
            this.channels = this.nowChannels;
            this.channelMap = this.nowChannelMap;
        }

        await this._loadFavorites();
    }

    async _fetchFromSources(mode) {
        const allSources = await API.sources.getAll();
        const sources = allSources.filter(source =>
            (source.type === 'epg' || source.type === 'xtream')
            && source.enabled
            && API.sources.isVisibleIn(source, 'live')
        );

        if (sources.length === 0) {
            return { channels: [], programmes: [] };
        }

        const results = await Promise.allSettled(sources.map(source =>
            mode === 'now'
                ? API.proxy.epg.getNow(source.id)
                : API.proxy.epg.get(source.id)
        ));
        const successful = results.filter(result => result.status === 'fulfilled');

        results.forEach((result, index) => {
            if (result.status === 'rejected') {
                console.warn(`Failed to load ${mode} EPG for source ${sources[index].name}:`, result.reason);
            }
        });

        if (successful.length === 0) {
            throw new Error('Failed to load EPG data from any source');
        }

        return successful.reduce((merged, result) => {
            for (const channel of result.value.channels || []) {
                merged.channels.push(channel);
            }
            for (const programme of result.value.programmes || []) {
                merged.programmes.push(programme);
            }
            return merged;
        }, { channels: [], programmes: [] });
    }

    _indexChannels(channels) {
        const index = new Map();
        channels.forEach(channel => {
            index.set(channel.id, channel);
            if (channel.name) {
                index.set(channel.name.toLowerCase(), channel);
            }
        });
        return index;
    }

    async _loadFavorites() {
        const favorites = await API.favorites.getAll();
        this.favorites = new Set(favorites.map(favorite => `${favorite.source_id}:${favorite.item_id}`));
    }

    /**
     * Get current program for a channel
     * @param {string} tvgId - The EPG channel ID (tvg-id)
     * @param {string} channelName - The channel name (for fallback)
     * @returns {object|null} Program object with title, start, stop
     */
    getCurrentProgram(tvgId, channelName) {
        const nowTime = Date.now();
        const nowChannel = this._findEpgChannel(tvgId, channelName, this.nowChannelMap);
        const currentNow = nowChannel ? this.nowByChannel.get(nowChannel.id) : null;
        if (currentNow
            && nowTime >= new Date(currentNow.start).getTime()
            && nowTime < new Date(currentNow.stop).getTime()) {
            return {
                title: currentNow.title,
                start: currentNow.start,
                stop: currentNow.stop,
                description: currentNow.description
            };
        }

        const epgChannel = this._findEpgChannel(tvgId, channelName, this.channelMap);
        if (!epgChannel) return null;

        const current = (this.programmesByChannel.get(epgChannel.id) || []).find(programme => {
            const start = new Date(programme.start).getTime();
            const stop = new Date(programme.stop).getTime();
            return nowTime >= start && nowTime < stop;
        });

        return current ? {
            title: current.title,
            start: current.start,
            stop: current.stop,
            description: current.description
        } : null;
    }

    _findEpgChannel(tvgId, channelName, channelMap) {
        if (tvgId && channelMap?.has(tvgId)) {
            return channelMap.get(tvgId);
        }
        if (channelName && channelMap) {
            return channelMap.get(channelName.toLowerCase()) || null;
        }
        return null;
    }

    getProgrammesForChannel(channelId) {
        return this.programmesByChannel.get(channelId) || [];
    }

    invalidateFullGuide() {
        this.fullEpgLoaded = false;
        this.programmes = [];
        this.programmesByChannel = new Map();
    }

    /**
     * Update filtered channels based on search or group
     */
    updateFilteredChannels() {
        const searchTerm = this.searchInput ? this.searchInput.value.toLowerCase().trim() : '';

        // SEARCH MODE: Filter all channels by name
        if (searchTerm) {
            this.filteredChannels = this.allMatchedChannels.filter(ch => {
                const name = (ch.sourceChannel?.name || '').toLowerCase();
                return name.includes(searchTerm);
            });
            return;
        }

        // GROUP MODE (Default)
        if (this.selectedGroup === 'Favorites') {
            this.filteredChannels = this.allMatchedChannels.filter(m =>
                this.favorites.has(`${m.sourceChannel.sourceId}:${m.sourceChannel.id}`)
            );
            return;
        }

        if (!this.selectedGroup || this.selectedGroup === 'All') {
            this.filteredChannels = [...this.allMatchedChannels];
        } else {
            this.filteredChannels = this.allMatchedChannels.filter(m =>
                (m.sourceChannel.groupTitle || 'Uncategorized') === this.selectedGroup
            );
        }
    }

    /**
     * Render the EPG grid
     */
    render() {
        if (this.isLoading) {
            this.container.innerHTML = '<div class="loading"></div>';
            return;
        }
        if (this.loadError) {
            this.container.innerHTML = `<div class="empty-state"><p>Error loading EPG</p><p class="hint">${this.loadError}</p></div>`;
            return;
        }

        // Get channel list instance
        const channelList = window.app?.channelList;
        if (!channelList) return;

        // Get channels and filter out hidden ones (always enforce hidden in EPG)
        // Note: We only check individual channel visibility, not group visibility
        // A group is implicitly visible if it has any visible children
        const guideChannels = channelList.guideChannels || channelList.channels || [];
        const playableChannels = guideChannels.filter(ch => {
            // Use streamId (raw ID) for hidden check since that's what SourceManager stores
            const rawChannelId = ch.streamId || ch.id;
            const isChannelHidden = channelList.isHidden('channel', ch.sourceId, rawChannelId);
            return !isChannelHidden;
        });



        if (playableChannels.length === 0) {
            this.container.innerHTML = `
                <div class="empty-state">
                    <p>No visible channels available</p>
                    <p class="hint">Check your content settings or add a source</p>
                </div>
            `;
            return;
        }

        // Match ALL playable channels with optional EPG data
        const allChannels = playableChannels.map(sourceChannel => {
            const epgChannel = this._findEpgChannel(
                sourceChannel.tvgId,
                sourceChannel.name,
                this.channelMap
            );
            return { epgChannel, sourceChannel };
        });

        // Collect unique groups from ALL playable channels
        const groups = [...new Set(allChannels.map(m => m.sourceChannel.groupTitle || 'Uncategorized'))].sort();

        // Add Favorites at the top if there are any
        const hasFavorites = this.favorites.size > 0;

        // Only rebuild dropdown if groups have changed (performance optimization)
        const groupsKey = groups.join('|') + (hasFavorites ? '|FAV' : '');
        if (this.groupSelect && this._lastGroupsKey !== groupsKey) {
            this._lastGroupsKey = groupsKey;
            const currentValue = this.selectedGroup;
            let optionsHtml = '';

            if (hasFavorites) {
                optionsHtml += `<option value="Favorites" ${currentValue === 'Favorites' ? 'selected' : ''}>Favorites</option>`;
            }

            optionsHtml += `<option value="" ${currentValue === '' ? 'selected' : ''}>All Groups</option>`;
            optionsHtml += groups.map(g => `<option value="${g}" ${g === currentValue ? 'selected' : ''}>${g}</option>`).join('');

            this.groupSelect.innerHTML = optionsHtml;
        } else if (this.groupSelect) {
            // Just update the selected value without rebuilding
            this.groupSelect.value = this.selectedGroup;
        }

        // Handle case where we defaulted to Favorites but user has none
        if (this.selectedGroup === 'Favorites' && !hasFavorites) {
            this.selectedGroup = ''; // Fallback to 'All Groups'
            if (this.groupSelect) this.groupSelect.value = '';
        }

        // Store all channels (matched with EPG data) for filtering
        this.allMatchedChannels = allChannels;
        this.updateFilteredChannels();

        // Calculate time range and store for batch rendering
        this.startTime = new Date();
        this.startTime.setHours(this.startTime.getHours() + this.timeOffset);
        this.startTime.setMinutes(0, 0, 0);

        this.endTime = new Date(this.startTime);
        this.endTime.setHours(this.endTime.getHours() + 24); // Show 24 hours of programming

        // Update date display
        this.updateDateDisplay(this.startTime);

        // Generate time slots
        const timeSlots = this.generateTimeSlots(this.startTime, this.endTime);

        // Calculate total height for virtual scrolling
        const totalHeight = this.filteredChannels.length * this.rowHeight;

        // Build HTML structure - header is INSIDE scroll container for natural sync
        this.container.innerHTML = `
      <div class="epg-container" style="position: relative;">
        <div class="epg-scroll-container" style="overflow: auto; max-height: calc(100vh - 200px);">
          <div class="epg-time-header">
            <div class="epg-header-corner"></div>
            <div class="epg-time-slots">
              ${timeSlots.map(slot => `
                <div class="epg-time-slot" style="width: ${30 * this.pixelsPerMinute}px;">
                  ${slot.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </div>
              `).join('')}
            </div>
          </div>
          <div class="epg-spacer" style="height: ${totalHeight}px; position: relative;">
            <div class="epg-channel-rows" style="position: absolute; top: 0; left: 0; right: 0;"></div>
          </div>
        </div>
      </div>
    `;

        // Get references for virtual scrolling
        this.scrollContainer = this.container.querySelector('.epg-scroll-container');
        this.epgSpacer = this.container.querySelector('.epg-spacer');
        this.epgContainer = this.container.querySelector('.epg-channel-rows');

        // Clear visible rows cache
        this.visibleRows.clear();
        this._lastVisibleStart = -1;
        this._lastVisibleEnd = -1;

        // Remove old scroll handler if exists
        if (this._scrollHandler) {
            this.scrollContainer?.removeEventListener('scroll', this._scrollHandler);
        }
        if (this._hScrollHandler) {
            this.scrollContainer?.removeEventListener('scroll', this._hScrollHandler);
        }

        // Get reference to time slots container for horizontal scroll sync
        this.timeSlotsContainer = this.container.querySelector('.epg-time-slots');

        // Set up scroll handler for virtual scrolling (debounced for performance)
        this._scrollHandler = this.debounce(() => this.updateVisibleRows(), 16); // ~60fps
        this.scrollContainer.addEventListener('scroll', this._scrollHandler);

        // No need for horizontal scroll sync anymore - header is inside scroll container

        // Initial render of visible rows
        this.updateVisibleRows();

        // Sync header corner width with actual sidebar width (handles CSS overrides)
        this.syncHeaderCornerWidth();

        // Add now indicator and set up periodic refresh
        this.updateNowIndicator();
        // Clear any existing interval
        if (this._nowIndicatorInterval) {
            clearInterval(this._nowIndicatorInterval);
        }
        // Update indicator every 60 seconds
        this._nowIndicatorInterval = setInterval(() => this.updateNowIndicator(), 60000);
    }

    /**
     * Sync header corner width with actual sidebar width
     * This handles cases where CSS variables are overridden on mobile
     */
    syncHeaderCornerWidth() {
        const sidebar = this.container.querySelector('.epg-channel-info');
        const headerCorner = this.container.querySelector('.epg-header-corner');
        if (sidebar && headerCorner) {
            const actualWidth = sidebar.offsetWidth;
            headerCorner.style.width = `${actualWidth}px`;
        }
    }

    /**
     * Update visible rows based on scroll position (Virtual Scrolling)
     */
    updateVisibleRows() {
        if (!this.scrollContainer || !this.epgContainer) return;

        const scrollTop = this.scrollContainer.scrollTop;
        const viewportHeight = this.scrollContainer.clientHeight;

        // Calculate visible range
        const startIndex = Math.max(0, Math.floor(scrollTop / this.rowHeight) - this.bufferRows);
        const endIndex = Math.min(
            this.filteredChannels.length - 1,
            Math.ceil((scrollTop + viewportHeight) / this.rowHeight) + this.bufferRows
        );

        // Skip if nothing changed
        if (startIndex === this._lastVisibleStart && endIndex === this._lastVisibleEnd) {
            return;
        }

        this._lastVisibleStart = startIndex;
        this._lastVisibleEnd = endIndex;

        // Determine which rows to add and remove
        const newVisibleSet = new Set();
        for (let i = startIndex; i <= endIndex; i++) {
            newVisibleSet.add(i);
        }

        // Remove rows that are no longer visible
        for (const [index, row] of this.visibleRows) {
            if (!newVisibleSet.has(index)) {
                row.remove();
                this.visibleRows.delete(index);
            }
        }

        // Add new visible rows
        for (let i = startIndex; i <= endIndex; i++) {
            if (!this.visibleRows.has(i) && i < this.filteredChannels.length) {
                const row = this.createChannelRow(i);
                this.visibleRows.set(i, row);
                this.epgContainer.appendChild(row);
            }
        }
    }

    /**
     * Create a channel row element for virtual scrolling
     */
    createChannelRow(index) {
        const { epgChannel, sourceChannel } = this.filteredChannels[index];
        const isFavorite = this.favorites.has(`${sourceChannel.sourceId}:${sourceChannel.id}`);

        // Get programs if EPG data exists
        let channelProgrammes = [];
        if (epgChannel) {
            channelProgrammes = this.getProgrammesForChannel(epgChannel.id)
                .filter(p => {
                    const start = new Date(p.start);
                    const stop = new Date(p.stop);
                    return start < this.endTime && stop > this.startTime;
                });
        }

        // Fallback values if EPG channel is missing
        const logo = this.getProxiedImageUrl(sourceChannel.tvgLogo || (epgChannel && epgChannel.icon));
        const name = sourceChannel.name || (epgChannel && epgChannel.name);

        const row = document.createElement('div');
        row.className = 'epg-channel-row';
        row.dataset.channelId = sourceChannel.id;
        row.dataset.sourceId = sourceChannel.sourceId;
        row.dataset.index = index;
        // Position absolutely for virtual scrolling
        row.style.position = 'absolute';
        row.style.top = `${index * this.rowHeight}px`;
        row.style.left = '0';
        row.style.right = '0';
        row.style.height = `${this.rowHeight}px`;

        row.innerHTML = `
          <div class="epg-channel-info">
            <button class="favorite-btn ${isFavorite ? 'active' : ''}" title="${isFavorite ? 'Remove from Favorites' : 'Add to Favorites'}">
              ${isFavorite ? Icons.favorite : Icons.favoriteOutline}
            </button>
            <img class="epg-channel-logo" src="${logo}" 
                 alt="" onerror="this.onerror=null;this.src='img/placeholder.png'">
            <span class="epg-channel-name">${name}</span>
            <div class="resize-handle"></div>
          </div>
          <div class="epg-programs">
            ${this.renderProgrammes(channelProgrammes, this.startTime, this.endTime, sourceChannel)}
          </div>
        `;

        this.attachRowListeners(row);
        return row;
    }

    /**
     * Attach event listeners to an EPG row
     */
    attachRowListeners(row) {
        // Program click handlers
        const channel = this.filteredChannels?.[Number(row.dataset.index)]?.sourceChannel || null;
        row.querySelectorAll('.epg-program').forEach(prog => {
            prog.addEventListener('click', () => this.showProgramDetails(prog.dataset, channel));
        });

        const info = row.querySelector('.epg-channel-info');
        if (info) {
            // Name/Logo click plays channel
            info.querySelector('.epg-channel-name')?.addEventListener('click', (e) => {
                e.stopPropagation();
                this.playChannel(row.dataset.channelId, row.dataset.sourceId);
            });
            info.querySelector('.epg-channel-logo')?.addEventListener('click', (e) => {
                e.stopPropagation();
                this.playChannel(row.dataset.channelId, row.dataset.sourceId);
            });

            // Favorite click
            const favBtn = info.querySelector('.favorite-btn');
            if (favBtn) {
                favBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const sourceId = parseInt(row.dataset.sourceId);
                    const channelId = row.dataset.channelId;
                    await this.toggleFavorite(sourceId, channelId);
                });
            }
        }
    }

    /**
     * Toggle favorite
     */
    async toggleFavorite(sourceId, channelId) {
        const key = `${sourceId}:${channelId}`;
        const wasFavorite = this.favorites.has(key);
        const isNowFavorite = !wasFavorite;

        // 1. Optimistic Update (EPG)
        if (isNowFavorite) {
            this.favorites.add(key);
        } else {
            this.favorites.delete(key);
        }

        // Update DOM (All matching buttons in EPG)
        const rows = this.container.querySelectorAll(`.epg-channel-row[data-channel-id="${channelId}"][data-source-id="${sourceId}"]`);
        rows.forEach(row => {
            const btn = row.querySelector('.favorite-btn');
            if (btn) {
                if (isNowFavorite) {
                    btn.classList.add('active');
                    btn.innerHTML = Icons.favorite;
                    btn.title = 'Remove from Favorites';
                } else {
                    btn.classList.remove('active');
                    btn.innerHTML = Icons.favoriteOutline;
                    btn.title = 'Add to Favorites';
                }
            }
        });

        // 2. Sync Channel List State (Optimistic)
        if (window.app?.channelList) {
            window.app.channelList.syncFavorite(sourceId, channelId, isNowFavorite);
        }

        try {
            // 3. API Call
            if (wasFavorite) {
                await API.favorites.remove(sourceId, channelId, 'channel');
            } else {
                await API.favorites.add(sourceId, channelId, 'channel');
            }

            // 4. Re-render if viewing Favorites group (so new favorites appear immediately)
            if (this.selectedGroup === 'Favorites') {
                this.render();
            }
        } catch (err) {
            console.error('Error toggling favorite in EPG:', err);

            // Revert EPG
            if (wasFavorite) {
                this.favorites.add(key);
            } else {
                this.favorites.delete(key);
            }

            rows.forEach(row => {
                const btn = row.querySelector('.favorite-btn');
                if (btn) {
                    if (wasFavorite) {
                        btn.classList.add('active');
                        btn.innerHTML = Icons.favorite;
                        btn.title = 'Remove from Favorites';
                    } else {
                        btn.classList.remove('active');
                        btn.innerHTML = Icons.favoriteOutline;
                        btn.title = 'Add to Favorites';
                    }
                }
            });

            // Revert Channel List
            if (window.app?.channelList) {
                window.app.channelList.syncFavorite(sourceId, channelId, wasFavorite);
            }
        }
    }

    /**
     * Sync favorite status from external source (e.g. ChannelList) without API call
     */
    syncFavorite(sourceId, channelId, isFavorite) {
        // Ensure consistent string format for key
        const key = `${String(sourceId)}:${String(channelId)}`;
        const currentlyFav = this.favorites.has(key);

        if (currentlyFav === isFavorite) return; // No change needed

        // Update State
        if (isFavorite) {
            this.favorites.add(key);
        } else {
            this.favorites.delete(key);
        }

        // Update DOM (All instances in EPG)
        const rows = this.container.querySelectorAll(`.epg-channel-row[data-channel-id="${channelId}"][data-source-id="${sourceId}"]`);
        rows.forEach(row => {
            const btn = row.querySelector('.favorite-btn');
            if (btn) {
                if (isFavorite) {
                    btn.classList.add('active');
                    btn.innerHTML = Icons.favorite;
                    btn.title = 'Remove from Favorites';
                } else {
                    btn.classList.remove('active');
                    btn.innerHTML = Icons.favoriteOutline;
                    btn.title = 'Add to Favorites';
                }
            }
        });

        // Note: We don't call render() here - the favorites Set is updated
        // and will be used when the user navigates to Guide or switches groups
    }

    /**
     * Generate time slots
     */
    generateTimeSlots(start, end) {
        const slots = [];
        const current = new Date(start);

        while (current < end) {
            slots.push(new Date(current));
            current.setMinutes(current.getMinutes() + 30);
        }

        return slots;
    }

    /**
     * Render programmes for a channel
     */
    /**
     * Whether the provider archive holds a programme of this channel: it has
     * started and began within the channel's catch-up window.
     */
    static isCatchupAvailable(channel, start, now = Date.now()) {
        const days = Number(channel?.catchupDays) || 0;
        const startMs = new Date(start).getTime();
        if (days <= 0 || !Number.isFinite(startMs) || startMs >= now) return false;
        return startMs >= now - days * 24 * 60 * 60 * 1000;
    }

    static escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, character => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[character]);
    }

    renderProgrammes(programmes, startTime, endTime, channel = null) {
        if (programmes.length === 0) {
            const width = (endTime - startTime) / 60000 * this.pixelsPerMinute;
            return `<div class="epg-program" style="width: ${width}px;"><span class="epg-program-title">No data</span></div>`;
        }

        const now = new Date();
        let html = '';
        let currentPos = startTime.getTime();

        for (const prog of programmes) {
            const progStart = Math.max(new Date(prog.start).getTime(), startTime.getTime());
            const progEnd = Math.min(new Date(prog.stop).getTime(), endTime.getTime());

            // Fill gap if needed
            if (progStart > currentPos) {
                const gapWidth = (progStart - currentPos) / 60000 * this.pixelsPerMinute;
                html += `<div class="epg-program" style="width: ${gapWidth}px;"></div>`;
            }

            const width = (progEnd - progStart) / 60000 * this.pixelsPerMinute;
            const isCurrent = new Date(prog.start) <= now && new Date(prog.stop) > now;
            const catchup = EpgGuide.isCatchupAvailable(channel, prog.start, now.getTime());
            const escape = EpgGuide.escapeHtml;
            const classes = ['epg-program', isCurrent ? 'current' : '', catchup ? 'catchup' : '']
                .filter(Boolean).join(' ');

            html += `
        <div class="${classes}"
             style="width: ${width}px;"
             data-title="${escape(prog.title)}"
             data-description="${escape(prog.description)}"
             data-start="${escape(prog.start)}"
             data-stop="${escape(prog.stop)}"
             ${catchup ? 'title="Available to watch from the provider archive"' : ''}>
          <div class="epg-program-title">${escape(prog.title || 'Unknown')}</div>
          <div class="epg-program-time">
            ${catchup ? '<span class="epg-catchup-badge" aria-label="Catch-up available">↺</span>' : ''}
            ${new Date(prog.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </div>
        </div>
      `;

            currentPos = progEnd;
        }

        return html;
    }

    /**
     * Update date display
     */
    updateDateDisplay(date) {
        const today = new Date();
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        if (date.toDateString() === today.toDateString()) {
            this.dateDisplay.textContent = 'Today';
        } else if (date.toDateString() === tomorrow.toDateString()) {
            this.dateDisplay.textContent = 'Tomorrow';
        } else {
            this.dateDisplay.textContent = date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
        }
    }

    /**
     * Debounce utility
     */
    debounce(func, wait) {
        let timeout;
        return function executedFunction(...args) {
            const later = () => {
                clearTimeout(timeout);
                func(...args);
            };
            clearTimeout(timeout);
            timeout = setTimeout(later, wait);
        };
    }

    updateNowIndicator() {
        const now = new Date();
        // Place indicator inside the spacer so it scrolls with content
        const spacer = this.container.querySelector('.epg-spacer');
        if (!spacer) return;

        // Remove existing indicator
        const existing = spacer.querySelector('.epg-now-line');
        if (existing) existing.remove();

        // Calculate position relative to EPG start time
        const minutesFromStart = (now - this.startTime) / 60000;
        if (minutesFromStart < 0 || minutesFromStart > 1440) return; // Not in visible 24h range

        // Get sidebar width to offset the indicator
        const sidebar = this.container.querySelector('.epg-channel-info');
        const sidebarWidth = sidebar ? sidebar.offsetWidth : 150;

        // Position is sidebar + time offset
        const leftPos = sidebarWidth + (minutesFromStart * this.pixelsPerMinute);

        const indicator = document.createElement('div');
        indicator.className = 'epg-now-line';
        indicator.style.left = `${leftPos}px`;
        spacer.appendChild(indicator);
    }

    /**
     * Show program details modal
     */
    showProgramDetails(data, channel = null) {
        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-body');
        const footer = document.getElementById('modal-footer');

        title.textContent = data.title || 'Program Details';

        const start = new Date(data.start);
        const stop = new Date(data.stop);
        const timeOptions = { hour: '2-digit', minute: '2-digit' };
        const now = Date.now();

        // Programme text comes from the EPG provider; render it as text.
        const paragraph = (label, text) => {
            const element = document.createElement('p');
            if (label) {
                const strong = document.createElement('strong');
                strong.textContent = label;
                element.append(strong, ' ');
            }
            if (text) element.append(text);
            return element;
        };
        body.replaceChildren(
            paragraph('Time:', `${start.toLocaleTimeString([], timeOptions)} - ${stop.toLocaleTimeString([], timeOptions)}`),
            paragraph('Description:'),
            paragraph(null, data.description || 'No description available')
        );

        const catchup = EpgGuide.isCatchupAvailable(channel, data.start, now);
        if (catchup) {
            const days = Number(channel.catchupDays);
            body.append(paragraph('Catch-up:', `The provider keeps ${days} ${days === 1 ? 'day' : 'days'} of this channel.`));
        }

        footer.replaceChildren();
        const close = () => modal.classList.remove('active');
        if (catchup) {
            const watch = document.createElement('button');
            watch.className = 'btn btn-primary';
            watch.id = 'modal-catchup-watch';
            watch.textContent = stop.getTime() > now ? 'Watch from start' : 'Watch';
            const error = document.createElement('p');
            error.className = 'epg-catchup-error hidden';
            error.setAttribute('role', 'alert');
            body.append(error);
            // Closing this dialog, opening another programme or leaving the
            // page while the server answers cancels the request: the dialog's
            // own Watch button must still be shown in an open dialog on the
            // page it was opened from.
            let originPage = null;
            const superseded = () => !watch.isConnected
                || !modal.classList.contains('active')
                || window.app?.currentPage !== originPage;
            watch.onclick = async () => {
                const watchPage = window.app?.pages?.watch;
                if (!watchPage) return;
                originPage = window.app?.currentPage;
                // A newer request: pending seeks yield to it, and an older
                // committed start that is still loading stays in the
                // background instead of taking the viewer away from it.
                let request = watchPage.beginCatchupRequest();
                watch.disabled = true;
                error.classList.add('hidden');
                let prepared;
                try {
                    // Ask the server first so a refusal is shown here,
                    // before the current playback is interrupted.
                    prepared = await watchPage.prepareCatchup(channel, {
                        title: data.title,
                        description: data.description,
                        start: data.start,
                        stop: data.stop
                    });
                } catch (err) {
                    if (superseded()) return;
                    error.textContent = err?.message || 'The provider archive could not play this programme.';
                    error.classList.remove('hidden');
                    watch.disabled = false;
                    return;
                }
                if (superseded()) return;
                // From here the start is committed: closing the current
                // stream cannot be undone, so the dialog closes first and the
                // recording loads even if the viewer leaves the guide, in the
                // background like other playback. Only another playback
                // started meanwhile replaces it. A provider account limited
                // to one stream needs the current stream closed before the
                // recording opens.
                close();
                // Committing replaces pending seeks and earlier committed
                // transitions; a later committed one replaces this start even
                // before either has started playing.
                const transition = watchPage.commitCatchupTransition();
                const { commit } = transition;
                request = transition.request;
                const watchPlayback = watchPage._diagnosticPlayId;
                const liveSelection = window.app?.channelList?.selectionGeneration;
                const replaced = () => watchPage.catchupCommit !== commit
                    || watchPage._diagnosticPlayId !== watchPlayback
                    || window.app?.channelList?.selectionGeneration !== liveSelection;
                await watchPage.releaseProviderStreams({ isCurrent: () => !replaced() });
                if (replaced()) return;
                try {
                    await watchPage.play(prepared.content, prepared.url, {
                        navigate: window.app?.currentPage === originPage
                            && watchPage.catchupRequest === request
                    });
                } catch (err) {
                    console.error('[TV Guide] Catch-up playback failed:', err);
                }
            };
            footer.append(watch);
        }
        const closeButton = document.createElement('button');
        closeButton.className = 'btn btn-secondary';
        closeButton.id = 'modal-close';
        closeButton.textContent = 'Close';
        closeButton.onclick = close;
        footer.append(closeButton);

        modal.classList.add('active');
        modal.querySelector('.modal-close').onclick = close;
    }

    /**
     * Play channel from EPG
     */
    async playChannel(channelId, sourceId) {
        if (window.app?.channelList) {
            const availableChannels = window.app.channelList.guideChannels
                || window.app.channelList.channels;
            const channel = availableChannels.find(c =>
                String(c.id) === String(channelId) && String(c.sourceId) === String(sourceId)
            );
            if (channel) {
                // Guide records need not be present in the bounded sidebar.
                // Navigate first so catalogue loading does not wait for playback.
                window.app.navigateTo('live');
                try {
                    await window.app.channelList.playChannelRecord(channel);
                } catch (err) {
                    console.error('[TV Guide] Error starting channel:', err);
                }
            }
        }
    }
}

// Export
window.EpgGuide = EpgGuide;
