/**
 * Source Manager Component
 * Handles adding, editing, and deleting sources (Xtream, M3U, EPG)
 */

class SourceManager {
    constructor(app) {
        this.app = app;
        this.xtreamList = document.getElementById('xtream-list');
        this.m3uList = document.getElementById('m3u-list');
        this.epgList = document.getElementById('epg-list');

        // Content browser state
        this.contentType = 'channels'; // 'channels' or 'movies'
        this.treeData = null; // { type, sourceId, groups: [{ id, name, categoryId, items: [] }] }
        this.hiddenSet = new Set(); // Set of hidden item keys (current state)
        this.originalHiddenSet = new Set(); // Set of hidden item keys (state when loaded)
        this.expandedGroups = new Set(); // Set of expanded group IDs
        this.searchQuery = ''; // Search filter for content browser
        this.pendingAllVisibility = null; // Whole-source action staged until Save Changes
        this.contentLoadRequestId = 0; // Ignore stale async responses after tab/source changes
        this.contentLoadingRequestId = null; // Keep search rendering in a loading state for the active request
        this.contentLoadMessage = null; // Preserve non-success states while search input changes
        this.initialSyncStates = new Map(); // sourceId -> { status, type, message }
        this.sourceSubmissionInProgress = false;
        this.sourceRefreshesInProgress = new Set();

        this.init();
    }

    init() {
        // Add source buttons
        document.getElementById('add-xtream').addEventListener('click', () => this.showAddModal('xtream'));
        document.getElementById('add-m3u').addEventListener('click', () => this.showAddModal('m3u'));
        document.getElementById('add-epg').addEventListener('click', () => this.showAddModal('epg'));

        // Initialize content browser
        this.initContentBrowser();

        // Start polling sync status
        this.pollSyncStatus();
    }

    /**
     * Show a styled warning modal with Cancel/Proceed buttons
     * @param {Object} options - { title, message, details, proceedText, cancelText }
     * @returns {Promise<boolean>} - Resolves true if user clicks Proceed, false if Cancel
     */
    showWarningModal({ title, message, details = '', proceedText = 'Proceed', cancelText = 'Cancel' }) {
        return new Promise((resolve) => {
            const modal = document.getElementById('modal');
            const modalTitle = document.getElementById('modal-title');
            const modalBody = document.getElementById('modal-body');
            const modalFooter = document.getElementById('modal-footer');

            modalTitle.textContent = title;

            modalBody.innerHTML = `
                <div class="warning-modal-content">
                    <div class="warning-icon">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" style="width: 48px; height: 48px; color: var(--color-warning, #f59e0b);">
                            <path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/>
                        </svg>
                    </div>
                    <p class="warning-message" style="font-size: 1rem; margin: var(--space-md) 0; color: var(--color-text-primary);">${message}</p>
                    ${details ? `<p class="warning-details" style="font-size: 0.875rem; color: var(--color-text-muted); background: var(--color-bg-tertiary); padding: var(--space-md); border-radius: var(--radius-md); text-align: left;">${details}</p>` : ''}
                </div>
            `;

            modalFooter.innerHTML = `
                <button class="btn btn-secondary" id="warning-cancel">${cancelText}</button>
                <button class="btn btn-primary" id="warning-proceed" style="background: var(--color-warning, #f59e0b); border-color: var(--color-warning, #f59e0b);">${proceedText}</button>
            `;

            modal.classList.add('active');

            const cleanup = () => {
                modal.classList.remove('active');
                modal.querySelector('.modal-close').onclick = null;
            };

            document.getElementById('warning-cancel').onclick = () => {
                cleanup();
                resolve(false);
            };

            document.getElementById('warning-proceed').onclick = () => {
                cleanup();
                resolve(true);
            };

            modal.querySelector('.modal-close').onclick = () => {
                cleanup();
                resolve(false);
            };
        });
    }

    /**
     * Load and display all sources
     */
    async loadSources() {
        try {
            const sources = await API.sources.getAll();

            this.renderSourceList(this.xtreamList, sources.filter(s => s.type === 'xtream'), 'xtream');
            this.renderSourceList(this.m3uList, sources.filter(s => s.type === 'm3u'), 'm3u');
            this.renderSourceList(this.epgList, sources.filter(s => s.type === 'epg'), 'epg');
        } catch (err) {
            console.error('Error loading sources:', err);
        }
    }

    /**
     * Render source list
     */
    renderSourceList(container, sources, type) {
        if (sources.length === 0) {
            container.innerHTML = `<p class="hint">No ${type.toUpperCase()} sources configured</p>`;
            return;
        }

        const icons = { xtream: Icons.live, m3u: Icons.guide, epg: Icons.series };

        container.innerHTML = sources.map(source => `
      <div class="source-item ${source.enabled ? '' : 'disabled'}" data-id="${this.escapeHtml(source.id)}">
        <span class="source-icon">${icons[type]}</span>
        <div class="source-info">
          <div class="source-name">${this.escapeHtml(source.name)}</div>
          <div class="source-url">${this.escapeHtml(source.url)}</div>
          ${type !== 'epg' ? `<div class="source-visibility-summary">Shown in: ${this.escapeHtml(this.getSourceVisibilityLabels(source, type).join(', ') || 'Nowhere')}</div>` : ''}
          ${type === 'xtream' ? '<div class="source-account" aria-live="polite" hidden></div>' : ''}
          <div class="source-sync-status" role="status" aria-live="polite"></div>
        </div>
        <div class="source-actions">
          <button class="btn btn-sm btn-secondary" data-action="refresh" title="Refresh Data">${Icons.refresh}</button>
          <button class="btn btn-sm btn-secondary" data-action="test" title="Test Connection">${Icons.link}</button>
          <button class="btn btn-sm btn-secondary" data-action="toggle" title="${source.enabled ? 'Disable' : 'Enable'}">
            ${source.enabled ? Icons.check : Icons.circle}
          </button>
          <button class="btn btn-sm btn-secondary" data-action="edit" title="Edit">${Icons.settings}</button>
          <button class="btn btn-sm btn-danger" data-action="delete" title="Delete">${Icons.close}</button>
        </div>
      </div>
    `).join('');

        // Attach event listeners
        container.querySelectorAll('.source-item').forEach(item => {
            const id = parseInt(item.dataset.id);

            item.querySelector('[data-action="refresh"]').addEventListener('click', () => this.refreshSource(id, type));
            item.querySelector('[data-action="test"]').addEventListener('click', () => this.testSource(id));
            item.querySelector('[data-action="toggle"]').addEventListener('click', () => this.toggleSource(id));
            item.querySelector('[data-action="edit"]').addEventListener('click', () => this.showEditModal(id, type));
            item.querySelector('[data-action="delete"]').addEventListener('click', () => this.deleteSource(id));
            this.renderInitialSyncState(item, id, type);
        });

        if (type === 'xtream') {
            sources.filter(source => source.enabled).forEach(source => {
                this.loadAccountStatus(source.id).catch(() => {});
            });
        }
    }

    /**
     * Fetch and show the Xtream account status of one source.
     * Resolves with the account, or null when the provider gave none.
     */
    async loadAccountStatus(id, { refresh = false } = {}) {
        // Only the latest lookup for a source may render. An earlier one can
        // finish last, for example after the source's credentials were edited.
        this.accountLookups ??= new Map();
        const lookup = (this.accountLookups.get(id) || 0) + 1;
        this.accountLookups.set(id, lookup);
        const isCurrent = () => this.accountLookups.get(id) === lookup;

        const findContainer = () => document.querySelector(`.source-item[data-id="${id}"] .source-account`);
        const loading = findContainer();
        if (loading && loading.hidden) {
            this.renderAccountStatus(loading, [{ text: 'Checking account…', tone: 'muted' }]);
        }

        try {
            const { account } = await API.sources.getAccount(id, { refresh });
            const container = isCurrent() ? findContainer() : null;
            if (container) this.renderAccountStatus(container, this.describeAccount(account));
            return account;
        } catch (err) {
            const container = isCurrent() ? findContainer() : null;
            if (container) {
                this.renderAccountStatus(container, this.describeAccount(null));
            }
            throw err;
        }
    }

    renderAccountStatus(container, parts) {
        container.replaceChildren(...parts.map(part => {
            const element = document.createElement('span');
            element.className = `source-account-part ${part.tone || ''}`.trim();
            element.textContent = part.text;
            return element;
        }));
        container.hidden = parts.length === 0;
    }

    /**
     * Turn an account from /api/sources/:id/account into labelled parts.
     * Each part has a text and a tone: success, warning, error or muted.
     */
    describeAccount(account, now = Date.now()) {
        if (!account) return [{ text: 'Account status unavailable', tone: 'error' }];

        const DAY_MS = 24 * 60 * 60 * 1000;
        const parts = [];

        if (account.expired) {
            parts.push({ text: 'Expired', tone: 'error' });
        } else if (account.active) {
            parts.push({ text: account.isTrial ? 'Active (trial)' : 'Active', tone: 'success' });
        } else {
            parts.push({ text: account.status || (account.authorized ? 'Inactive' : 'Not authorized'), tone: 'error' });
        }

        if (account.expiresAt) {
            const expiresAt = new Date(account.expiresAt);
            const date = expiresAt.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
            const days = Math.ceil((expiresAt.getTime() - now) / DAY_MS);
            if (days <= 0) {
                parts.push({ text: `Ended ${date}`, tone: 'error' });
            } else {
                const remaining = days === 1 ? 'tomorrow' : `in ${days} days`;
                parts.push({ text: `Expires ${date} (${remaining})`, tone: days <= 7 ? 'warning' : '' });
            }
        } else {
            parts.push({ text: 'No end date', tone: '' });
        }

        const { activeConnections: activeCount, maxConnections: maxCount } = account;
        const usageKnown = activeCount !== null && activeCount !== undefined;
        if (maxCount && usageKnown) {
            parts.push({
                text: `Connections ${activeCount} / ${maxCount}`,
                tone: activeCount >= maxCount ? 'warning' : ''
            });
        } else if (maxCount) {
            // The provider did not report usage: show the limit without guessing it.
            parts.push({ text: `Up to ${maxCount} connections`, tone: '' });
        } else if (usageKnown) {
            parts.push({ text: `Connections ${activeCount} in use`, tone: '' });
        }

        return parts;
    }

    getSourceVisibilityLabels(source, type) {
        const labels = [];
        if (API.sources.isVisibleIn(source, 'live')) labels.push('Live TV');
        if (type === 'xtream' && API.sources.isVisibleIn(source, 'movies')) labels.push('Movies');
        if (type === 'xtream' && API.sources.isVisibleIn(source, 'series')) labels.push('Series');
        return labels;
    }

    setInitialSyncState(id, type, status, message = '') {
        this.initialSyncStates.set(id, { type, status, message });
        const item = document.querySelector(`.source-item[data-id="${id}"]`);
        if (item) this.renderInitialSyncState(item, id, type);
    }

    renderInitialSyncState(item, id, type) {
        const container = item.querySelector('.source-sync-status');
        if (!container) return;

        const state = this.initialSyncStates.get(id);
        container.replaceChildren();
        container.className = 'source-sync-status';

        if (!state) return;

        container.classList.add('visible', state.status);
        const text = document.createElement('span');
        text.textContent = state.message;
        container.appendChild(text);

        if (state.status === 'error') {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'source-sync-retry';
            retry.textContent = 'Retry';
            retry.addEventListener('click', () => this.retryInitialSync(id, state.type || type));
            container.appendChild(retry);
        }
    }

    async waitForSyncCompletion(id, requestedAt, timeoutMs = 300000) {
        const deadline = Date.now() + timeoutMs;

        while (Date.now() < deadline) {
            let statuses;
            try {
                statuses = await API.sources.getStatus();
            } catch {
                await new Promise(resolve => setTimeout(resolve, 500));
                continue;
            }

            const status = statuses.find(entry => entry.source_id === id && entry.type === 'all');
            const isCurrentAttempt = status && Number(status.last_sync || 0) >= requestedAt;

            if (isCurrentAttempt && status.status === 'success') return status;
            if (isCurrentAttempt && status.status === 'error') {
                throw new Error(status.error || 'The provider could not be synchronized.');
            }

            await new Promise(resolve => setTimeout(resolve, 500));
        }

        throw new Error('Synchronization is still running. Select Retry if the source does not finish.');
    }

    async refreshSynchronizedSourceViews(id, type) {
        const refreshes = [
            API.proxy.cache.clear(id),
            this.loadSources()
        ];

        if (type === 'm3u' || type === 'xtream') {
            if (window.app?.channelList) {
                refreshes.push((async () => {
                    await window.app.channelList.loadSources();
                    await window.app.channelList.loadChannels();
                })());
            }
        }

        if (type === 'xtream') {
            if (window.app?.pages?.movies) refreshes.push(window.app.pages.movies.loadSources());
            if (window.app?.pages?.series) refreshes.push(window.app.pages.series.loadSources());
        }

        if ((type === 'epg' || type === 'xtream') && window.app?.epgGuide) {
            window.app.epgGuide.invalidateFullGuide();
            refreshes.push(
                window.app.currentPage === 'guide'
                    ? window.app.epgGuide.loadEpg()
                    : window.app.epgGuide.fetchNowPlaying()
            );
        }

        const results = await Promise.allSettled(refreshes);
        results.filter(result => result.status === 'rejected').forEach(result => {
            console.warn('[SourceManager] Post-sync view refresh failed:', result.reason);
        });
    }

    async monitorInitialSync(source, type, requestedAt) {
        this.setInitialSyncState(source.id, type, 'syncing', 'Synchronizing source data…');

        try {
            await this.waitForSyncCompletion(source.id, requestedAt);
            this.setInitialSyncState(source.id, type, 'success', 'Initial sync completed');
            await this.refreshSynchronizedSourceViews(source.id, type);
            this.setInitialSyncState(source.id, type, 'success', 'Initial sync completed');
            return true;
        } catch (err) {
            console.warn(`[SourceManager] Initial sync failed for source ${source.id}`);
            const message = err?.message || 'The provider could not be synchronized.';
            this.setInitialSyncState(source.id, type, 'error', `Initial sync failed: ${message}`);
            return false;
        }
    }

    async retryInitialSync(id, type) {
        this.setInitialSyncState(id, type, 'syncing', 'Retrying synchronization…');

        try {
            const result = await API.sources.sync(id);
            await this.monitorInitialSync({ id }, type, result.syncRequestedAt);
        } catch (err) {
            console.warn(`[SourceManager] Could not retry initial sync for source ${id}`);
            this.setInitialSyncState(id, type, 'error', 'Initial sync failed: Unable to start the retry.');
        }
    }

    setSourceSubmissionLoading(isLoading) {
        this.sourceSubmissionInProgress = isLoading;

        const saveButton = document.getElementById('modal-save');
        const cancelButton = document.getElementById('modal-cancel');
        const closeButton = document.querySelector('#modal .modal-close');

        if (saveButton) {
            saveButton.disabled = isLoading;
            saveButton.setAttribute('aria-busy', String(isLoading));

            if (isLoading) {
                saveButton.replaceChildren();
                const spinner = document.createElement('span');
                spinner.className = 'btn-loading-spinner';
                spinner.setAttribute('aria-hidden', 'true');
                const label = document.createElement('span');
                label.textContent = 'Adding source…';
                saveButton.append(spinner, label);
            } else {
                saveButton.textContent = 'Add Source';
            }
        }

        if (cancelButton) cancelButton.disabled = isLoading;
        if (closeButton) closeButton.setAttribute('aria-disabled', String(isLoading));
    }

    showSourceSubmissionProgress() {
        const modal = document.getElementById('modal');
        document.getElementById('modal-title').textContent = 'Adding Source';
        document.getElementById('modal-body').innerHTML = `
            <div class="source-submission-progress" role="status" aria-live="polite">
                <span class="loading" aria-hidden="true"></span>
                <span>Creating the source and starting synchronization…</span>
            </div>
        `;
        document.getElementById('modal-footer').innerHTML = `
            <button class="btn btn-primary" id="modal-save" disabled aria-busy="true">
                <span class="btn-loading-spinner" aria-hidden="true"></span>
                <span>Adding source…</span>
            </button>
        `;
        const closeButton = modal.querySelector('.modal-close');
        if (closeButton) closeButton.setAttribute('aria-disabled', 'true');
        modal.classList.add('active');
    }

    /**
     * Show add source modal
     */
    showAddModal(type) {
        if (this.sourceSubmissionInProgress) return;

        const modal = document.getElementById('modal');
        const title = document.getElementById('modal-title');
        const body = document.getElementById('modal-body');
        const footer = document.getElementById('modal-footer');

        const titles = { xtream: 'Add Xtream Connection', m3u: 'Add M3U Playlist', epg: 'Add EPG Source' };
        title.textContent = titles[type];

        body.innerHTML = this.getSourceForm(type);
        this.bindXtreamHttpsSuggestion(body);

        footer.innerHTML = `
      <button class="btn btn-secondary" id="modal-cancel">Cancel</button>
      <button class="btn btn-primary" id="modal-save">Add Source</button>
    `;

        modal.classList.add('active');

        // Event listeners
        const closeModal = () => {
            if (!this.sourceSubmissionInProgress) modal.classList.remove('active');
        };
        modal.querySelector('.modal-close').onclick = closeModal;
        document.getElementById('modal-cancel').onclick = closeModal;
        document.getElementById('modal-save').onclick = () => this.saveNewSource(type);
    }

    /**
     * Show edit source modal
     */
    async showEditModal(id, type) {
        try {
            const source = await API.sources.getById(id);

            const modal = document.getElementById('modal');
            const title = document.getElementById('modal-title');
            const body = document.getElementById('modal-body');
            const footer = document.getElementById('modal-footer');

            title.textContent = `Edit ${type.toUpperCase()} Source`;
            body.innerHTML = this.getSourceForm(type, source);
            this.bindXtreamHttpsSuggestion(body);

            footer.innerHTML = `
        <button class="btn btn-secondary" id="modal-cancel">Cancel</button>
        <button class="btn btn-primary" id="modal-save">Save Changes</button>
      `;

            modal.classList.add('active');

            modal.querySelector('.modal-close').onclick = () => modal.classList.remove('active');
            document.getElementById('modal-cancel').onclick = () => modal.classList.remove('active');
            document.getElementById('modal-save').onclick = () => this.updateSource(id, type, source);
        } catch (err) {
            console.error('Error loading source:', err);
        }
    }

    /**
     * Get source form HTML
     */
    getSourceForm(type, source = {}) {
        const nameField = `
      <div class="form-group">
        <label for="source-name">Name</label>
        <input type="text" id="source-name" class="form-input" placeholder="My Source" value="${this.escapeHtml(source.name || '')}">
      </div>
    `;

        const urlField = `
      <div class="form-group">
        <label for="source-url">${type === 'xtream' ? 'Server URL' : 'URL'}</label>
        <input type="text" id="source-url" class="form-input" 
               placeholder="${type === 'xtream' ? 'https://server.example:443' : 'https://example.com/playlist.m3u'}"
               value="${this.escapeHtml(source.url || '')}">
        ${type === 'xtream' ? `
          <button type="button" id="source-add-https" class="btn btn-secondary btn-sm hidden">Add https://</button>
        ` : ''}
      </div>
    `;

        const visibility = source.contentVisibility || {};
        const checked = section => visibility[section] !== false ? ' checked' : '';
        const visibilityFields = type === 'epg' ? '' : `
          <fieldset class="source-visibility-fields">
            <legend>Show source in</legend>
            <p class="hint">Choose where this source appears. Provider data remains synchronized and is not deleted.</p>
            <label class="source-visibility-option" for="source-visible-live">
              <input type="checkbox" id="source-visible-live"${checked('live')}>
              <span>Live TV and TV Guide</span>
            </label>
            ${type === 'xtream' ? `
              <label class="source-visibility-option" for="source-visible-movies">
                <input type="checkbox" id="source-visible-movies"${checked('movies')}>
                <span>Movies</span>
              </label>
              <label class="source-visibility-option" for="source-visible-series">
                <input type="checkbox" id="source-visible-series"${checked('series')}>
                <span>Series</span>
              </label>
            ` : ''}
          </fieldset>
        `;

        if (type === 'xtream') {
            return `
        ${nameField}
        ${urlField}
        <div class="form-group">
          <label for="source-username">Username</label>
          <input type="text" id="source-username" class="form-input" value="${this.escapeHtml(source.username || '')}">
        </div>
        <div class="form-group">
          <label for="source-password">Password</label>
          <input type="password" id="source-password" class="form-input" 
                 value="${this.escapeHtml(source.password && source.password !== '********' && !source.password.includes('•') ? source.password : '')}">
        </div>
        ${visibilityFields}
      `;
        }

        return nameField + urlField + visibilityFields;
    }

    bindXtreamHttpsSuggestion(form) {
        const button = form.querySelector('#source-add-https');
        if (!button) return;
        const input = form.querySelector('#source-url');
        const suggestion = () => {
            const address = input.value.trim();
            // Only offer completion on a host, optionally with a port.
            if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]+)?$/i.test(address)) return null;
            const proposed = `https://${address}`;
            try {
                return new URL(proposed).hostname ? proposed : null;
            } catch {
                return null;
            }
        };
        const update = () => button.classList.toggle('hidden', !suggestion());
        input.addEventListener('input', update);
        button.addEventListener('click', () => {
            const proposed = suggestion();
            if (!proposed) return;
            input.value = proposed;
            input.focus();
            update();
        });
        update();
    }

    getSourceContentVisibility(type) {
        if (type === 'epg') return undefined;
        return {
            live: document.getElementById('source-visible-live')?.checked !== false,
            movies: type === 'xtream'
                ? document.getElementById('source-visible-movies')?.checked !== false
                : true,
            series: type === 'xtream'
                ? document.getElementById('source-visible-series')?.checked !== false
                : true
        };
    }

    /**
     * Save new source
     */
    async saveNewSource(type) {
        if (this.sourceSubmissionInProgress) return;

        const name = document.getElementById('source-name').value.trim();
        const url = document.getElementById('source-url').value.trim();
        const username = document.getElementById('source-username')?.value.trim() || null;
        const password = document.getElementById('source-password')?.value.trim() || null;
        const contentVisibility = this.getSourceContentVisibility(type);

        if (!name || !url) {
            alert('Name and URL are required');
            return;
        }

        this.setSourceSubmissionLoading(true);

        try {
            // Check M3U size before creating (large playlist warning)
            if (type === 'm3u') {
                try {
                    const estimate = await API.sources.estimateByUrl(url, type);
                    if (estimate.needsWarning) {
                        const proceed = await this.showWarningModal({
                            title: '⚠️ Large Playlist Warning',
                            message: `This playlist contains <strong>${estimate.count.toLocaleString()}</strong> channels.`,
                            details: `Syncing may take several minutes and app performance may be impacted with large playlists.<br><br>Consider using a filtered M3U from your provider to include only channels you actually watch.`,
                            proceedText: 'Proceed Anyway',
                            cancelText: 'Cancel'
                        });
                        if (!proceed) {
                            return; // Don't create the source
                        }
                        this.showSourceSubmissionProgress();
                    }
                } catch (err) {
                    console.warn('[SourceManager] Could not estimate M3U size:', err.message);
                    // Continue with creation anyway
                }
            }

            const source = await API.sources.create({ type, name, url, username, password, contentVisibility });
            this.setInitialSyncState(source.id, type, 'syncing', 'Synchronizing source data…');
            document.getElementById('modal').classList.remove('active');
            this.setSourceSubmissionLoading(false);
            await this.loadSources();
            await this.monitorInitialSync(source, type, source.syncRequestedAt);
        } catch (err) {
            this.setSourceSubmissionLoading(false);
            if (!document.getElementById('source-name')) {
                this.showAddModal(type);
                document.getElementById('source-name').value = name;
                document.getElementById('source-url').value = url;
                if (document.getElementById('source-username')) document.getElementById('source-username').value = username || '';
                if (document.getElementById('source-password')) document.getElementById('source-password').value = password || '';
            }
            alert('Error adding source: ' + err.message);
        } finally {
            if (this.sourceSubmissionInProgress) this.setSourceSubmissionLoading(false);
        }
    }

    /**
     * Update existing source
     */
    async updateSource(id, type, original) {
        const name = document.getElementById('source-name').value.trim();
        const url = document.getElementById('source-url').value.trim();
        const username = document.getElementById('source-username')?.value.trim();
        const password = document.getElementById('source-password')?.value.trim();
        const contentVisibility = this.getSourceContentVisibility(type);

        if (!name || !url) {
            alert('Name and URL are required');
            return;
        }

        try {
            const data = {};
            if (name !== original.name) data.name = name;
            if (url !== original.url) data.url = url;
            if (type === 'xtream') {
                if (username !== (original.username || '')) data.username = username;
                if (password) data.password = password;
            }
            if (contentVisibility) {
                const changedVisibility = {};
                for (const key of ['live', 'movies', 'series']) {
                    if (contentVisibility[key] !== (original.contentVisibility?.[key] !== false)) {
                        changedVisibility[key] = contentVisibility[key];
                    }
                }
                if (Object.keys(changedVisibility).length) data.contentVisibility = changedVisibility;
            }

            if (Object.keys(data).length) await API.sources.update(id, data);
            document.getElementById('modal').classList.remove('active');
            await this.loadSources();
            await this.refreshVisibleContentViews();
        } catch (err) {
            alert('Error updating source: ' + err.message);
        }
    }

    async refreshVisibleContentViews() {
        const refreshes = [];

        if (window.app?.channelList) {
            refreshes.push((async () => {
                await window.app.channelList.loadSources();
                await window.app.channelList.loadChannels();
            })());
        }

        if (window.app?.pages?.movies) {
            refreshes.push((async () => {
                await window.app.pages.movies.loadSources();
                await window.app.pages.movies.loadCategories();
                await window.app.pages.movies.loadMovies();
            })());
        }

        if (window.app?.pages?.series) {
            refreshes.push((async () => {
                await window.app.pages.series.loadSources();
                await window.app.pages.series.loadCategories();
                await window.app.pages.series.loadSeries();
            })());
        }

        const results = await Promise.allSettled(refreshes);
        results.filter(result => result.status === 'rejected').forEach(result => {
            console.warn('[SourceManager] Content visibility refresh failed:', result.reason);
        });

        if (window.app?.epgGuide) {
            window.app.epgGuide.invalidateFullGuide();
            if (window.app.currentPage === 'guide') {
                await window.app.epgGuide.loadEpg();
            } else {
                await window.app.epgGuide.fetchNowPlaying();
            }
        }
    }

    /**
     * Delete source
     */
    async deleteSource(id) {
        if (!confirm('Are you sure you want to delete this source?')) return;

        try {
            await API.sources.delete(id);
            this.initialSyncStates.delete(id);
            await this.loadSources();

            if (window.app?.channelList) {
                await window.app.channelList.loadSources();
                await window.app.channelList.loadChannels();
            }
            if (window.app?.epgGuide) {
                window.app.epgGuide.invalidateFullGuide();
                if (window.app.currentPage === 'guide') {
                    await window.app.epgGuide.loadEpg();
                } else {
                    await window.app.epgGuide.fetchNowPlaying();
                }
            }
        } catch (err) {
            alert('Error deleting source: ' + err.message);
        }
    }

    /**
     * Toggle source enabled/disabled
     */
    async toggleSource(id) {
        try {
            await API.sources.toggle(id);
            await this.loadSources();
            if (window.app?.epgGuide) {
                window.app.epgGuide.invalidateFullGuide();
                if (window.app.currentPage === 'guide') {
                    await window.app.epgGuide.loadEpg();
                } else {
                    await window.app.epgGuide.fetchNowPlaying();
                }
            }
        } catch (err) {
            alert('Error toggling source: ' + err.message);
        }
    }

    /**
     * Test source connection
     */
    async testSource(id) {
        try {
            const result = await API.sources.test(id);
            if (result.success) {
                let summary = '';
                if (result.data?.user_info) {
                    const account = await this.loadAccountStatus(id, { refresh: true }).catch(() => null);
                    if (account) summary = `\n\n${this.describeAccount(account).map(part => part.text).join('\n')}`;
                }
                alert(`Connection successful!${summary}`);
            } else {
                alert('Connection failed: ' + (result.error || result.message));
            }
        } catch (err) {
            alert('Connection failed: ' + err.message);
        }
    }

    /**
     * Refresh source data
     */
    async refreshSource(id, type) {
        const refreshKey = String(id);
        if (this.sourceRefreshesInProgress.has(refreshKey)) return;

        this.sourceRefreshesInProgress.add(refreshKey);
        try {
            const btn = document.querySelector(`.source-item[data-id="${id}"] [data-action="refresh"]`);
            if (btn) {
                btn.disabled = true;
                btn.classList.add('syncing');
                btn.innerHTML = `<span class="spin">${Icons.refresh}</span>`;
                btn.title = 'Preparing refresh...';
            }

            // Check M3U size before syncing (large playlist warning)
            if (type === 'm3u') {
                try {
                    const estimate = await API.sources.estimate(id);
                    if (estimate.needsWarning) {
                        const proceed = await this.showWarningModal({
                            title: '⚠️ Large Playlist Warning',
                            message: `This playlist contains <strong>${estimate.count.toLocaleString()}</strong> channels.`,
                            details: `Syncing may take several minutes and app performance may be impacted with large playlists.<br><br>Consider using a filtered M3U from your provider to include only channels you actually watch.`,
                            proceedText: 'Proceed Anyway',
                            cancelText: 'Cancel'
                        });
                        if (!proceed) {
                            return;
                        }
                    }
                } catch (err) {
                    console.warn('[SourceManager] Could not estimate M3U size:', err.message);
                    // Continue with sync anyway
                }
            }

            // 1. Trigger Backend Sync
            console.log(`[SourceManager] Triggering sync for source ${id}`);
            await API.sources.sync(id);

            // 2. Poll for completion
            let retries = 0;
            const maxRetries = 60; // 60 seconds timeout

            while (retries < maxRetries) {
                await new Promise(r => setTimeout(r, 1000)); // Wait 1s
                const statuses = await API.sources.getStatus();
                const status = statuses.find(s => s.source_id === id && s.type === 'all');

                if (status && status.status === 'success') {
                    console.log('[SourceManager] Sync completed successfully');
                    break;
                } else if (status && status.status === 'error') {
                    throw new Error(`Sync failed: ${status.error}`);
                }

                // If no status found yet, or still syncing, continue
                retries++;
            }

            if (retries >= maxRetries) {
                throw new Error('Sync timed out');
            }

            // 3. Refresh UI / Cache
            // Clear cache for this source first
            await API.proxy.cache.clear(id);

            if (type === 'epg') {
                // Refresh the view from the synchronized database.
                if (window.app?.epgGuide) {
                    window.app.epgGuide.invalidateFullGuide();
                    if (window.app.currentPage === 'guide') {
                        await window.app.epgGuide.loadEpg();
                    } else {
                        await window.app.epgGuide.fetchNowPlaying();
                    }
                }
                alert('EPG data synced & refreshed!');
            } else if (type === 'xtream') {
                // Re-fetch xtream data by reloading channels
                if (window.app?.channelList) {
                    // Live TV may not have been opened in this browser yet.
                    await window.app.channelList.loadSources({ preserveSelection: true });
                    await window.app.channelList.loadChannels();
                }
                alert('Xtream data synced & refreshed!');
            } else if (type === 'm3u') {
                // Re-fetch M3U data by reloading channels
                if (window.app?.channelList) {
                    // Resolve sources before marking the catalogue ready.
                    await window.app.channelList.loadSources({ preserveSelection: true });
                    await window.app.channelList.loadChannels();
                }
                alert('M3U playlist synced & refreshed!');
            }

        } catch (err) {
            console.error('Error refreshing source:', err);
            alert('Refresh failed: ' + err.message);
        } finally {
            this.sourceRefreshesInProgress.delete(refreshKey);
            const currentBtn = document.querySelector(`.source-item[data-id="${id}"] [data-action="refresh"]`);
            if (currentBtn) {
                currentBtn.disabled = false;
                currentBtn.innerHTML = Icons.refresh;
                currentBtn.classList.remove('syncing');
                currentBtn.title = 'Refresh Data';
            }
        }
    }

    /**
     * Initialize content browser
     */
    initContentBrowser() {
        this.contentSourceSelect = document.getElementById('content-source-select');
        this.contentTree = document.getElementById('content-tree');
        this.channelsBtn = document.getElementById('content-type-channels');
        this.moviesBtn = document.getElementById('content-type-movies');
        this.seriesBtn = document.getElementById('content-type-series');

        // Content type toggle
        this.channelsBtn?.addEventListener('click', () => {
            this.contentType = 'channels';
            this.channelsBtn.classList.add('active');
            this.moviesBtn?.classList.remove('active');
            this.seriesBtn?.classList.remove('active');
            this.reloadContentTree();
        });

        this.moviesBtn?.addEventListener('click', () => {
            this.contentType = 'movies';
            this.moviesBtn.classList.add('active');
            this.channelsBtn?.classList.remove('active');
            this.seriesBtn?.classList.remove('active');
            this.reloadContentTree();
        });

        this.seriesBtn?.addEventListener('click', () => {
            this.contentType = 'series';
            this.seriesBtn.classList.add('active');
            this.channelsBtn?.classList.remove('active');
            this.moviesBtn?.classList.remove('active');
            this.reloadContentTree();
        });

        // Source selection
        this.contentSourceSelect?.addEventListener('change', () => this.reloadContentTree());

        // Show All / Hide All buttons
        document.getElementById('content-show-all')?.addEventListener('click', () => this.setAllVisibility(true));
        document.getElementById('content-hide-all')?.addEventListener('click', () => this.setAllVisibility(false));
        document.getElementById('content-show-results')?.addEventListener('click', () => this.setFilteredVisibility(true));
        document.getElementById('content-hide-results')?.addEventListener('click', () => this.setFilteredVisibility(false));

        // Save Changes button
        document.getElementById('content-save')?.addEventListener('click', () => this.saveContentChanges());

        // Search input
        const searchInput = document.getElementById('content-search');
        const searchClear = searchInput?.parentElement?.querySelector('.search-clear');

        searchInput?.addEventListener('input', (e) => {
            this.searchQuery = e.target.value.toLowerCase().trim();
            this.renderTree();
            this.updateFilteredActionState();
        });

        searchClear?.addEventListener('click', () => {
            if (searchInput) {
                searchInput.value = '';
                this.searchQuery = '';
                this.renderTree();
                this.updateFilteredActionState();
            }
        });

        this.updateFilteredActionState();
    }

    /**
     * Reload content tree based on current type and source
     */
    reloadContentTree() {
        const requestId = ++this.contentLoadRequestId;
        const sourceId = this.contentSourceSelect?.value;
        if (!sourceId) {
            this.contentLoadingRequestId = null;
            this.contentLoadMessage = null;
            const typeLabel = this.contentType === 'movies' ? 'movie categories' :
                this.contentType === 'series' ? 'series categories' : 'groups and channels';
            this.contentTree.innerHTML = `<p class="hint">Select a source to view ${typeLabel}</p>`;
            return;
        }

        if (this.contentType === 'movies') {
            this.loadMovieCategoriesTree(parseInt(sourceId), requestId);
        } else if (this.contentType === 'series') {
            this.loadSeriesCategoriesTree(parseInt(sourceId), requestId);
        } else {
            this.loadContentTree(parseInt(sourceId), requestId);
        }
    }

    /**
     * Load sources into content browser dropdown
     */
    async loadContentSources() {
        try {
            const sources = await API.sources.getAll();
            const select = document.getElementById('content-source-select');
            if (!select) return;

            // Keep the placeholder option
            select.innerHTML = '<option value="">Select a source...</option>';

            sources.filter(s => s.type === 'xtream' || s.type === 'm3u').forEach(source => {
                select.innerHTML += `<option value="${this.escapeHtml(source.id)}">${this.escapeHtml(source.name)} (${this.escapeHtml(source.type)})</option>`;
            });
        } catch (err) {
            console.error('Error loading content sources:', err);
        }
    }

    /**
     * Load content tree for a source
     * Checked = Visible, Unchecked = Hidden
     */


    /**
     * Load content tree for a source
     */
    async loadContentTree(sourceId, requestId = ++this.contentLoadRequestId) {
        this.contentLoadingRequestId = requestId;
        this.contentLoadMessage = null;
        this.contentTree.innerHTML = '<p class="hint">Loading...</p>';
        this.treeData = { type: 'channels', sourceId, groups: [] };
        this.pendingAllVisibility = null;
        this.expandedGroups.clear();

        try {
            const source = await API.sources.getById(sourceId);
            if (requestId !== this.contentLoadRequestId) return;
            let channels = [];
            let categories = [];
            let streams = [];

            let categoryMap = {};

            if (source.type === 'xtream' || source.type === 'm3u') {
                // Use unified Xtream API endpoints - backend supports both source types
                // Use includeHidden to show ALL items in the content manager
                categories = await API.proxy.xtream.liveCategories(sourceId, { includeHidden: true });
                if (requestId !== this.contentLoadRequestId) return;
                streams = await API.proxy.xtream.liveStreams(sourceId, null, { includeHidden: true });
                if (requestId !== this.contentLoadRequestId) return;

                channels = streams;
                categories.forEach(cat => {
                    categoryMap[cat.category_id] = cat.category_name;
                });
            }

            // Hidden state is included in the content response so very large
            // providers do not require a second, equally large hidden-items
            // response.
            this.hiddenSet = new Set();
            categories.forEach(category => {
                if (category.is_hidden) this.hiddenSet.add(`group:${category.category_id}`);
            });
            streams.forEach(stream => {
                if (stream.is_hidden) this.hiddenSet.add(`channel:${stream.stream_id}`);
            });
            this.originalHiddenSet = new Set(this.hiddenSet); // Track original state for diffing

            // Group channels by category
            const groupMap = {}; // key: categoryId, value: { name, categoryId, items }
            channels.forEach(ch => {
                let groupName = 'Uncategorized';
                let categoryId = ch.category_id;

                // Look up category name from map (works for both Xtream and M3U now)
                if (categoryId && categoryMap[categoryId]) {
                    groupName = categoryMap[categoryId];
                } else if (categoryId) {
                    // M3U uses category_id as the name itself
                    groupName = categoryId;
                }

                const groupKey = categoryId || groupName;
                if (!groupMap[groupKey]) {
                    groupMap[groupKey] = {
                        categoryId: categoryId,
                        name: groupName,
                        items: []
                    };
                }

                // Normalize channel object
                const channelId = ch.stream_id || ch.id || ch.url;
                const channelName = ch.name || ch.tvgName || 'Unknown';

                groupMap[groupKey].items.push({
                    id: String(channelId),
                    name: channelName,
                    original: ch,
                    type: 'channel'
                });
            });

            // Convert to array, sorted by name
            this.treeData.groups = Object.entries(groupMap)
                .sort((a, b) => a[1].name.localeCompare(b[1].name))
                .map(([key, group]) => ({
                    id: key, // Use categoryId as the group ID
                    name: group.name,
                    categoryId: group.categoryId, // Store actual category_id for API calls
                    type: 'group',
                    items: group.items
                }));

            this.contentLoadingRequestId = null;
            this.renderTree();

        } catch (err) {
            if (requestId !== this.contentLoadRequestId) return;
            this.contentLoadingRequestId = null;
            console.error('Error loading content tree:', err);
            this.contentLoadMessage = { text: 'Error loading content', isError: true };
            this.renderTree();
        }
    }

    /**
     * Get groups filtered by search query
     */
    getFilteredGroups() {
        if (!this.treeData?.groups) return [];
        if (!this.searchQuery) return this.treeData.groups;

        return this.treeData.groups
            .map(group => {
                // Check if group name matches
                const groupMatches = group.name.toLowerCase().includes(this.searchQuery);

                // Filter items that match
                const matchingItems = group.items.filter(item =>
                    item.name.toLowerCase().includes(this.searchQuery)
                );

                // Include group if name matches OR has matching items
                if (groupMatches || matchingItems.length > 0) {
                    return { ...group, items: groupMatches ? group.items : matchingItems };
                }
                return null;
            })
            .filter(Boolean);
    }

    /**
     * Render the full tree based on current state
     */
    renderTree() {
        if (this.contentLoadingRequestId === this.contentLoadRequestId) {
            this.contentTree.innerHTML = '<p class="hint">Loading...</p>';
            this.updateFilteredActionState();
            return;
        }
        if (this.contentLoadMessage) {
            const style = this.contentLoadMessage.isError ? ' style="color: var(--color-error);"' : '';
            this.contentTree.innerHTML = `<p class="hint"${style}>${this.escapeHtml(this.contentLoadMessage.text)}</p>`;
            this.updateFilteredActionState();
            return;
        }

        const groups = this.getFilteredGroups();

        if (!groups.length) {
            const msg = this.searchQuery ? 'No matches found' : 'No content found';
            this.contentTree.innerHTML = `<p class="hint">${msg}</p>`;
            this.updateFilteredActionState();
            return;
        }

        const html = groups.map(group => this.getGroupHtml(group)).join('');
        this.contentTree.innerHTML = html;

        // Attach event listeners
        this.attachTreeListeners(this.contentTree);
        this.updateFilteredActionState();
    }

    /**
     * Enable search-scoped actions only when a search has visible results.
     */
    updateFilteredActionState() {
        const hasResults = Boolean(this.searchQuery) && this.getFilteredGroups().some(group => group.items.length > 0);
        const showResultsBtn = document.getElementById('content-show-results');
        const hideResultsBtn = document.getElementById('content-hide-results');

        if (showResultsBtn) showResultsBtn.disabled = !hasResults;
        if (hideResultsBtn) hideResultsBtn.disabled = !hasResults;
    }

    /**
     * Stage a visibility change for every item in the current search results.
     * The existing Save Changes action persists the result.
     */
    setFilteredVisibility(visible) {
        if (!this.treeData?.groups || !this.searchQuery) return;

        this.getFilteredGroups().forEach(group => {
            group.items.forEach(item => {
                const key = `${item.type}:${item.id}`;
                if (visible) {
                    this.hiddenSet.delete(key);
                } else {
                    this.hiddenSet.add(key);
                }
            });
        });

        this.renderTree();
    }

    /**
     * Get HTML for a group (and its items if expanded)
     */
    getGroupHtml(group) {
        const isExpanded = this.expandedGroups.has(group.id);
        const visibilityState = this.getGroupVisibilityState(group);

        let itemsHtml = '';
        if (isExpanded) {
            itemsHtml = `<div class="content-channels">
                ${group.items.map(item => {
                const itemHidden = this.hiddenSet.has(`${item.type}:${item.id}`);
                return `
                    <label class="checkbox-label channel-item" title="${this.escapeHtml(item.name)}">
                        <input type="checkbox" class="channel-checkbox" 
                               data-type="${this.escapeHtml(item.type)}" 
                               data-id="${this.escapeHtml(item.id)}" 
                               data-source-id="${this.escapeHtml(this.treeData.sourceId)}" 
                               ${!itemHidden ? 'checked' : ''}>
                        <span class="channel-name">${this.escapeHtml(item.name)}</span>
                    </label>`;
            }).join('')}
            </div>`;
        }

        return `
            <div class="content-group ${isExpanded ? '' : 'collapsed'}" data-group-id="${this.escapeHtml(group.id)}">
                <div class="content-group-header">
                    <span class="group-expander">${Icons.chevronDown}</span>
                    <label class="checkbox-label" onclick="event.stopPropagation()">
                        <input type="checkbox" class="group-checkbox" 
                               data-type="group" 
                               data-id="${this.escapeHtml(group.name)}" 
                               data-source-id="${this.escapeHtml(this.treeData.sourceId)}" 
                               data-indeterminate="${visibilityState.indeterminate}"
                               aria-checked="${visibilityState.indeterminate ? 'mixed' : visibilityState.checked}"
                               ${visibilityState.checked ? 'checked' : ''}>
                        <span class="group-name">${this.escapeHtml(group.name)} (${this.escapeHtml(group.items.length)})</span>
                    </label>
                </div>
                ${itemsHtml}
            </div>
        `;
    }

    escapeHtml(text) {
        return escapeHtml(text);
    }

    /**
     * Derive the three-state checkbox value for a content group.
     */
    getGroupVisibilityState(group) {
        // Search results contain a filtered copy of the group's items. Always
        // derive the header state from the complete group so one visible match
        // does not incorrectly make a partially hidden group look fully shown.
        const completeGroup = this.treeData?.groups?.find(item => item.id === group.id) || group;
        const visibleCount = completeGroup.items.reduce((count, item) => (
            this.hiddenSet.has(`${item.type}:${item.id}`) ? count : count + 1
        ), 0);

        return {
            checked: completeGroup.items.length > 0 && visibleCount === completeGroup.items.length,
            indeterminate: visibleCount > 0 && visibleCount < completeGroup.items.length
        };
    }

    /**
     * Apply a derived group state to the native checkbox. The indeterminate
     * value is a DOM property and cannot be represented by an HTML attribute.
     */
    applyGroupCheckboxState(groupCheckbox, group) {
        const state = this.getGroupVisibilityState(group);
        groupCheckbox.checked = state.checked;
        groupCheckbox.indeterminate = state.indeterminate;
        groupCheckbox.dataset.indeterminate = String(state.indeterminate);
        groupCheckbox.setAttribute('aria-checked', state.indeterminate ? 'mixed' : String(state.checked));
    }

    attachTreeListeners(container) {
        // Toggle group collapse
        container.querySelectorAll('.content-group-header').forEach(header => {
            header.addEventListener('click', (e) => {
                // Prevent triggering if clicking the checkbox/label directly (handled by its own listener/bubbling)
                if (e.target.closest('input') || e.target.closest('label')) return;

                const groupEl = header.closest('.content-group');
                const groupId = groupEl.dataset.groupId;
                this.toggleGroupExpand(groupId);
            });
        });

        // Restore native indeterminate state after inserting the HTML.
        container.querySelectorAll('.group-checkbox').forEach(groupCheckbox => {
            const groupId = groupCheckbox.closest('.content-group')?.dataset.groupId;
            const group = this.treeData.groups.find(item => item.id === groupId);
            if (group) this.applyGroupCheckboxState(groupCheckbox, group);
        });

        // Toggle visibility
        container.querySelectorAll('input[type="checkbox"]').forEach(cb => {
            cb.addEventListener('change', (e) => {
                if (cb.classList.contains('group-checkbox')) {
                    this.toggleGroupChildren(cb);
                } else {
                    this.toggleVisibility(cb);
                }
            });
        });
    }

    toggleGroupExpand(groupId) {
        if (this.expandedGroups.has(groupId)) {
            this.expandedGroups.delete(groupId);
        } else {
            this.expandedGroups.add(groupId);
        }

        // Re-render only this group - use filtered groups to respect search
        const groupEl = this.contentTree.querySelector(`.content-group[data-group-id="${CSS.escape(groupId)}"]`);
        if (groupEl) {
            const filteredGroups = this.getFilteredGroups();
            const group = filteredGroups.find(g => g.id === groupId);
            if (group) {
                const newHtml = this.getGroupHtml(group);
                groupEl.outerHTML = newHtml;

                // Re-attach listeners to the new element
                const newEl = this.contentTree.querySelector(`.content-group[data-group-id="${CSS.escape(groupId)}"]`);
                if (newEl) this.attachTreeListeners(newEl);
            }
        }
    }

    /**
     * Load movie categories tree for a source
     */
    async loadMovieCategoriesTree(sourceId, requestId = ++this.contentLoadRequestId) {
        this.contentLoadingRequestId = requestId;
        this.contentLoadMessage = null;
        this.contentTree.innerHTML = '<p class="hint">Loading movie categories...</p>';
        this.treeData = { type: 'movies', sourceId, groups: [] };
        this.pendingAllVisibility = null;

        try {
            const source = await API.sources.getById(sourceId);
            if (requestId !== this.contentLoadRequestId) return;

            if (source.type !== 'xtream') {
                this.contentLoadingRequestId = null;
                this.contentLoadMessage = { text: 'Movie categories are only available for Xtream sources', isError: false };
                this.renderTree();
                return;
            }

            const categories = await API.proxy.xtream.vodCategories(sourceId, { includeHidden: true });
            if (requestId !== this.contentLoadRequestId) return;

            if (!categories || categories.length === 0) {
                this.contentLoadingRequestId = null;
                this.contentLoadMessage = { text: 'No movie categories found', isError: false };
                this.renderTree();
                return;
            }

            this.hiddenSet = new Set(
                categories
                    .filter(category => category.is_hidden)
                    .map(category => `vod_category:${category.category_id}`)
            );
            this.originalHiddenSet = new Set(this.hiddenSet); // Track original state

            // Create a single "Movies" group or flatten?
            // The original UI rendered a flat list of categories. 
            // Better to stick to "Group -> Items" structure, or just wrap them in a pseudo-group?
            // Original: rendered checkboxes directly.
            // Let's adopt the treeData structure but with a single root group or flat items?
            // To support generic renderTree, we can put them in a "Categories" group or just render them as items.
            // Let's update renderTree to support flat list if groups is empty? 
            // Or just put them in one "All Categories" group that is auto-expanded.

            this.treeData.groups = [{
                id: 'all_categories',
                name: 'Categories',
                type: 'group',
                items: categories.sort((a, b) => a.category_name.localeCompare(b.category_name)).map(cat => ({
                    id: String(cat.category_id),
                    name: cat.category_name,
                    type: 'vod_category',
                    original: cat
                }))
            }];

            // Auto expand
            this.expandedGroups.add('all_categories');
            this.contentLoadingRequestId = null;
            this.renderTree();

        } catch (err) {
            if (requestId !== this.contentLoadRequestId) return;
            this.contentLoadingRequestId = null;
            console.error('Error loading movie categories:', err);
            this.contentLoadMessage = { text: 'Error loading movie categories', isError: true };
            this.renderTree();
        }
    }

    /**
     * Load series categories tree for a source
     */
    async loadSeriesCategoriesTree(sourceId, requestId = ++this.contentLoadRequestId) {
        this.contentLoadingRequestId = requestId;
        this.contentLoadMessage = null;
        this.contentTree.innerHTML = '<p class="hint">Loading series categories...</p>';
        this.treeData = { type: 'series', sourceId, groups: [] };
        this.pendingAllVisibility = null;

        try {
            const source = await API.sources.getById(sourceId);
            if (requestId !== this.contentLoadRequestId) return;

            if (source.type !== 'xtream') {
                this.contentLoadingRequestId = null;
                this.contentLoadMessage = { text: 'Series categories are only available for Xtream sources', isError: false };
                this.renderTree();
                return;
            }

            const categories = await API.proxy.xtream.seriesCategories(sourceId, { includeHidden: true });
            if (requestId !== this.contentLoadRequestId) return;

            if (!categories || categories.length === 0) {
                this.contentLoadingRequestId = null;
                this.contentLoadMessage = { text: 'No series categories found', isError: false };
                this.renderTree();
                return;
            }

            this.hiddenSet = new Set(
                categories
                    .filter(category => category.is_hidden)
                    .map(category => `series_category:${category.category_id}`)
            );
            this.originalHiddenSet = new Set(this.hiddenSet); // Track original state

            this.treeData.groups = [{
                id: 'all_series_categories',
                name: 'Categories',
                type: 'group',
                items: categories.sort((a, b) => a.category_name.localeCompare(b.category_name)).map(cat => ({
                    id: String(cat.category_id),
                    name: cat.category_name,
                    type: 'series_category',
                    original: cat
                }))
            }];

            this.expandedGroups.add('all_series_categories');
            this.contentLoadingRequestId = null;
            this.renderTree();

        } catch (err) {
            if (requestId !== this.contentLoadRequestId) return;
            this.contentLoadingRequestId = null;
            console.error('Error loading series categories:', err);
            this.contentLoadMessage = { text: 'Error loading series categories', isError: true };
            this.renderTree();
        }
    }

    /**
     * Toggle visibility of a single item (LOCAL STATE ONLY - use Save to persist)
     * Checked = show (remove from hidden), Unchecked = hide (add to hidden)
     */
    toggleVisibility(checkbox) {
        const itemType = checkbox.dataset.type;
        const itemId = checkbox.dataset.id;
        const isVisible = checkbox.checked;

        // A more specific edit becomes an exception to any staged whole-source operation.
        // Update local state only (will be persisted when Save is clicked)
        const key = `${itemType}:${itemId}`;
        if (isVisible) {
            this.hiddenSet.delete(key);
        } else {
            this.hiddenSet.add(key);
        }

        // Update parent group checkbox to reflect derived state
        const groupEl = checkbox.closest('.content-group');
        if (groupEl) {
            const groupCheckbox = groupEl.querySelector('.group-checkbox');
            if (groupCheckbox) {
                const groupId = groupEl.dataset.groupId;
                const group = this.treeData.groups.find(g => g.id === groupId);
                if (group) {
                    this.applyGroupCheckboxState(groupCheckbox, group);
                }
            }
        }
    }

    /**
     * Toggle all children of a group (LOCAL STATE ONLY - use Save to persist)
     */
    toggleGroupChildren(groupCb) {
        const groupName = groupCb.dataset.id;
        const group = this.treeData.groups.find(g => g.name === groupName);
        if (!group) return;

        const isChecked = groupCb.checked;
        // Determine the correct item type for the group based on content type
        let groupItemType = 'group'; // default for live channels
        if (this.treeData.type === 'movies') {
            groupItemType = 'vod_category';
        } else if (this.treeData.type === 'series') {
            groupItemType = 'series_category';
        }

        // Update state for the GROUP itself (if it has a categoryId)
        if (group.categoryId) {
            const groupKey = `${groupItemType}:${group.categoryId}`;
            if (isChecked) {
                this.hiddenSet.delete(groupKey);
            } else {
                this.hiddenSet.add(groupKey);
            }
        }

        // Update state for all children
        group.items.forEach(item => {
            const key = `${item.type}:${item.id}`;
            if (isChecked) {
                this.hiddenSet.delete(key);
            } else {
                this.hiddenSet.add(key);
            }
        });

        // Re-render group to update all checkboxes
        const groupEl = this.contentTree.querySelector(`.content-group[data-group-id="${CSS.escape(group.id)}"]`);
        if (groupEl) {
            groupEl.outerHTML = this.getGroupHtml(group);
            const newEl = this.contentTree.querySelector(`.content-group[data-group-id="${CSS.escape(group.id)}"]`);
            if (newEl) this.attachTreeListeners(newEl);
        }
    }

    /**
     * Stage visibility for all items. Save Changes persists the operation using
     * the fast whole-source API endpoint.
     */
    setAllVisibility(visible) {
        if (!this.treeData || !this.treeData.groups) return;

        this.pendingAllVisibility = visible;
        const groupItemType = this.treeData.type === 'movies'
            ? 'vod_category'
            : this.treeData.type === 'series'
                ? 'series_category'
                : 'group';

        this.treeData.groups.forEach(group => {
            if (group.categoryId) {
                const groupKey = `${groupItemType}:${group.categoryId}`;
                if (visible) this.hiddenSet.delete(groupKey);
                else this.hiddenSet.add(groupKey);
            }

            group.items.forEach(item => {
                const key = `${item.type}:${item.id}`;
                if (visible) this.hiddenSet.delete(key);
                else this.hiddenSet.add(key);
            });
        });

        this.renderTree();
    }

    /**
     * Compress the exceptions to a staged whole-source visibility operation.
     * Uniform live groups become one category override; mixed groups include
     * only the channels whose state differs from the baseline.
     */
    getWholeSourceOverrides(visible) {
        const baselineHidden = !visible;
        const overrides = [];
        const groupItemType = this.treeData.type === 'movies'
            ? 'vod_category'
            : this.treeData.type === 'series'
                ? 'series_category'
                : 'group';

        this.treeData.groups.forEach(group => {
            const exceptionalItems = group.items.filter(item => (
                this.hiddenSet.has(`${item.type}:${item.id}`) !== baselineHidden
            ));

            if (group.categoryId
                && group.items.length > 0
                && exceptionalItems.length === group.items.length) {
                overrides.push({
                    itemType: groupItemType,
                    itemId: String(group.categoryId),
                    hidden: !baselineHidden
                });
                return;
            }

            exceptionalItems.forEach(item => {
                overrides.push({
                    itemType: item.type,
                    itemId: String(item.id),
                    hidden: !baselineHidden
                });
            });
        });

        return overrides;
    }

    /**
     * Save all content visibility changes to the server
     */
    async saveContentChanges() {
        if (!this.treeData) {
            alert('No content loaded to save');
            return;
        }

        const saveBtn = document.getElementById('content-save');
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving...';
        }

        try {
            const sourceId = this.treeData.sourceId;
            if (this.pendingAllVisibility !== null) {
                const visible = this.pendingAllVisibility;
                const overrides = this.getWholeSourceOverrides(visible);
                await API.channels.applyVisibility(sourceId, this.treeData.type, visible, overrides);
                this.pendingAllVisibility = null;
                this.originalHiddenSet = new Set(this.hiddenSet);

                if (window.app?.channelList) {
                    await window.app.channelList.loadChannels();
                }

                if (saveBtn) {
                    saveBtn.textContent = 'Saved!';
                    setTimeout(() => {
                        saveBtn.textContent = 'Save Changes';
                        saveBtn.disabled = false;
                    }, 1500);
                }
                return;
            }

            const itemsToShow = [];
            const itemsToHide = [];

            // Only collect items that have CHANGED from their original state
            // Track group changes for redundancy check
            const changedGroups = new Map(); // categoryId -> isHidden

            // First pass: Identify all changed groups
            this.treeData.groups.forEach(group => {
                let groupItemType = 'group';
                if (this.treeData.type === 'movies') groupItemType = 'vod_category';
                else if (this.treeData.type === 'series') groupItemType = 'series_category';

                if (group.categoryId) {
                    const groupKey = `${groupItemType}:${group.categoryId}`;
                    const isGroupNowHidden = this.hiddenSet.has(groupKey);
                    const wasGroupHidden = this.originalHiddenSet.has(groupKey);

                    if (isGroupNowHidden !== wasGroupHidden) {
                        changedGroups.set(group.categoryId, isGroupNowHidden);
                        if (isGroupNowHidden) {
                            itemsToHide.push({ sourceId, itemType: groupItemType, itemId: String(group.categoryId) });
                        } else {
                            itemsToShow.push({ sourceId, itemType: groupItemType, itemId: String(group.categoryId) });
                        }
                    }
                }
            });

            // Second pass: Process items, skipping if redundant with group change
            this.treeData.groups.forEach(group => {
                const groupIsChanging = changedGroups.has(group.categoryId);
                const groupNewState = changedGroups.get(group.categoryId); // true = hiding, false = showing

                group.items.forEach(item => {
                    const key = `${item.type}:${item.id}`;
                    const isNowHidden = this.hiddenSet.has(key);
                    const wasHidden = this.originalHiddenSet.has(key);

                    // Only send if state changed
                    if (isNowHidden !== wasHidden) {
                        // Check for redundancy:
                        // If group is changing to the SAME state as the item, skip the item
                        // The backend cascade will handle it.
                        if (groupIsChanging && groupNewState === isNowHidden) {
                            return;
                        }

                        if (isNowHidden) {
                            itemsToHide.push({ sourceId, itemType: item.type, itemId: String(item.id) });
                        } else {
                            itemsToShow.push({ sourceId, itemType: item.type, itemId: String(item.id) });
                        }
                    }
                });
            });

            // Check if there are any changes
            if (itemsToShow.length === 0 && itemsToHide.length === 0) {
                if (saveBtn) {
                    saveBtn.textContent = 'No changes';
                    setTimeout(() => {
                        saveBtn.textContent = 'Save Changes';
                        saveBtn.disabled = false;
                    }, 1500);
                }
                return;
            }

            console.log(`[SourceManager] Saving changes: ${itemsToShow.length} to show, ${itemsToHide.length} to hide`);

            if (itemsToHide.length > 0) {
                console.log('[SourceManager] Items to hide:', itemsToHide.map(i => `${i.itemType}:${i.itemId}`));
                // Check if any groups are being hidden
                const hiddenGroups = itemsToHide.filter(i => i.itemType === 'group' || i.itemType.includes('category'));
                if (hiddenGroups.length > 0) {
                    console.warn('[SourceManager] WARNING: Hiding groups:', hiddenGroups);
                }
            }

            // Batch large operations to avoid timeouts (5000 items per batch)
            const BATCH_SIZE = 5000;

            const processBatches = async (items, apiFn, label) => {
                for (let i = 0; i < items.length; i += BATCH_SIZE) {
                    const batch = items.slice(i, i + BATCH_SIZE);
                    console.log(`[SourceManager] ${label}: batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(items.length / BATCH_SIZE)} (${batch.length} items)`);
                    await apiFn(batch);

                    // Update button with progress
                    if (saveBtn) {
                        const progress = Math.round(((i + batch.length) / items.length) * 100);
                        saveBtn.textContent = `Saving... ${progress}%`;
                    }
                }
            };

            // Process show and hide operations sequentially to avoid overwhelming the server
            if (itemsToShow.length > 0) {
                await processBatches(itemsToShow, API.channels.bulkShow, 'Showing');
            }
            if (itemsToHide.length > 0) {
                await processBatches(itemsToHide, API.channels.bulkHide, 'Hiding');
            }

            console.log('[SourceManager] Bulk operations completed');

            // Update originalHiddenSet to reflect saved state
            this.originalHiddenSet = new Set(this.hiddenSet);

            // Refresh the server-filtered channel catalogue before reporting success.
            try {
                if (window.app?.channelList) {
                    // Reload the server-filtered catalogue. Avoid fetching the
                    // complete hidden-item set, which may contain hundreds of
                    // thousands of entries.
                    await window.app.channelList.loadChannels();
                }
            } catch (e) {
                console.warn('[SourceManager] Channel list sync failed:', e);
            }

            if (saveBtn) {
                saveBtn.textContent = 'Saved!';
                setTimeout(() => {
                    saveBtn.textContent = 'Save Changes';
                    saveBtn.disabled = false;
                }, 1500);
            }

        } catch (err) {
            console.error('Error saving content changes:', err);
            alert('Failed to save changes: ' + err.message);
            if (saveBtn) {
                saveBtn.textContent = 'Save Changes';
                saveBtn.disabled = false;
            }
        }
    }

    /**
     * Poll sync status periodically
     */
    stopSyncStatusPolling() {
        this.syncPollGeneration = (this.syncPollGeneration || 0) + 1;
        clearTimeout(this.syncPollTimeout);
        this.syncPollTimeout = null;
    }

    async pollSyncStatus() {
        this.stopSyncStatusPolling();
        const generation = this.syncPollGeneration;
        const isCurrent = () => this.app?.currentUser?.role === 'admin'
            && this.syncPollGeneration === generation;
        if (!isCurrent()) return;
        const poll = async () => {
            if (!isCurrent()) return;
            this.syncPollTimeout = null;
            try {
                const statuses = await API.sources.getStatus();
                if (isCurrent()) this.updateSyncStatus(statuses);
            } catch (err) {
                if (isCurrent()) console.warn('Error polling sync status:', err);
            }
            // Poll every 3 seconds
            if (isCurrent()) this.syncPollTimeout = setTimeout(poll, 3000);
        };
        return poll();
    }

    /**
     * Update UI with sync status
     */
    updateSyncStatus(statuses) {
        if (!statuses || !Array.isArray(statuses)) return;

        // Reset all to normal state if not in status list (handled implicitly by iterating sources or statuses?)
        // Better: iterate visible source items and check against statuses

        document.querySelectorAll('.source-item').forEach(item => {
            const id = parseInt(item.dataset.id);
            const status = statuses.find(s => s.source_id === id); // We might have multiple statuses (live, vod, epg) for one source

            // Just check if ANY sync is active/failed for this source
            const sourceStatuses = statuses.filter(s => s.source_id === id);
            const isSyncing = sourceStatuses.some(s => s.status === 'syncing');
            const isPreparingRefresh = this.sourceRefreshesInProgress.has(String(id));
            const hasError = sourceStatuses.some(s => s.status === 'error');
            const lastSync = sourceStatuses.map(s => s.last_sync).sort().pop();

            const btn = item.querySelector('[data-action="refresh"]');
            if (btn) {
                const icon = btn.querySelector('.icon') || btn; // icon inside button or button content
                // If syncing, spin the refresh icon
                if (isSyncing || isPreparingRefresh) {
                    btn.disabled = true;
                    btn.classList.add('syncing'); // Custom style?
                    // Ensure spin class is added (font awesome or similar)
                    // The icon is usually SVH in `Icons.refresh`.
                    // We can add a class to the SVG parent or button
                    btn.innerHTML = `<span class="spin">${Icons.refresh}</span>`;
                    btn.title = isSyncing ? 'Syncing...' : 'Preparing refresh...';
                } else if (hasError) {
                    btn.disabled = false;
                    btn.innerHTML = Icons.refresh;
                    btn.classList.remove('syncing');
                    btn.title = "Sync Failed - Retry";
                    // Maybe show error indicator?
                } else {
                    btn.disabled = false;
                    btn.innerHTML = Icons.refresh;
                    btn.classList.remove('syncing');
                    btn.title = lastSync ? `Last Sync: ${new Date(lastSync).toLocaleString()}` : "Refresh Data";
                }
            }

            // Optional: Update status text/badge in .source-info
        });
    }
}

// Export
window.SourceManager = SourceManager;
