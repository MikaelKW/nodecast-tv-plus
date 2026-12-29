/**
 * API Client - Frontend API wrapper for NodeCast TV Plus
 */

const API = {
    /**
     * Make API request
     */
    async request(method, endpoint, data = null, { redirectOnUnauthorized = true } = {}) {
        const options = {
            method,
            headers: {
                'Content-Type': 'application/json'
            }
        };

        // Add authentication token if available
        const token = localStorage.getItem('authToken');
        if (token) {
            options.headers['Authorization'] = `Bearer ${token}`;
        }

        if (data) {
            options.body = JSON.stringify(data);
        }

        const response = await fetch(NodeCastUrl.resolve(`/api${endpoint}`), options);

        let result;
        const contentType = response.headers.get('content-type');
        if (contentType && contentType.includes('application/json')) {
            result = await response.json();
        } else {
            const text = await response.text();
            result = { error: text || 'API request failed' };
        }

        if (!response.ok) {
            if (typeof NodeCastStartup !== 'undefined' && NodeCastStartup.handleUnavailable(response, result)) throw new Error('Server is starting. Please wait.');
            // An administrator started requiring two-factor authentication
            // while the application was open: reload into enrollment.
            if (response.status === 403 && result?.code === 'MFA_ENROLLMENT_REQUIRED') API.reloadForRequiredEnrollment();
            // If unauthorized, redirect to login
            if (response.status === 401 && redirectOnUnauthorized) {
                localStorage.removeItem('authToken');
                window.location.href = NodeCastUrl.resolve('/login.html');
                return;
            }
            throw new Error(result.error || `Server responded with ${response.status}`);
        }

        return result;
    },

    reloadForRequiredEnrollment() {
        if (window.app?.enrollmentOnly) return;
        try {
            const last = Number(sessionStorage.getItem('nodecastEnrollmentReload')) || 0;
            if (Date.now() - last < 10000) return;
            sessionStorage.setItem('nodecastEnrollmentReload', String(Date.now()));
        } catch {
            // Without session storage the reload is still safe to attempt once.
        }
        window.location.reload();
    },

    // Sources
    sources: {
        isVisibleIn: (source, section) => source?.contentVisibility?.[section] !== false,
        getAll: () => API.request('GET', '/sources'),
        getByType: (type) => API.request('GET', `/sources/type/${type}`),
        getById: (id) => API.request('GET', `/sources/${id}`),
        create: (data) => API.request('POST', '/sources', data),
        update: (id, data) => API.request('PUT', `/sources/${id}`, data),
        delete: (id) => API.request('DELETE', `/sources/${id}`),
        toggle: (id) => API.request('POST', `/sources/${id}/toggle`),
        test: (id) => API.request('POST', `/sources/${id}/test`),
        getAccount: (id, { refresh = false } = {}) => API.request('GET', `/sources/${id}/account${refresh ? '?refresh=1' : ''}`),
        sync: (id) => API.request('POST', `/sources/${id}/sync`), // Manual sync
        getStatus: () => API.request('GET', '/sources/status'), // Get all statuses
        estimate: (id) => API.request('GET', `/sources/${id}/estimate`), // Estimate M3U size
        estimateByUrl: (url, type) => API.request('POST', '/sources/estimate', { url, type }), // Estimate by URL (before creation)
    },

    // Channels (hidden items)
    channels: {
        getHidden: (sourceId = null) => API.request('GET', `/channels/hidden${sourceId ? `?sourceId=${sourceId}` : ''}`),
        hide: (sourceId, itemType, itemId) => API.request('POST', '/channels/hide', { sourceId, itemType, itemId }),
        show: (sourceId, itemType, itemId) => API.request('POST', '/channels/show', { sourceId, itemType, itemId }),
        isHidden: (sourceId, itemType, itemId) => API.request('GET', `/channels/hidden/check?sourceId=${sourceId}&itemType=${itemType}&itemId=${itemId}`),
        bulkHide: (items) => API.request('POST', '/channels/hide/bulk', { items }),
        bulkShow: (items) => API.request('POST', '/channels/show/bulk', { items }),
        applyVisibility: (sourceId, contentType, visible, overrides) => API.request(
            'POST',
            '/channels/visibility/apply',
            { sourceId, contentType, visible, overrides }
        ),
        // Fast bulk operations - single SQL statement
        showAll: (sourceId, contentType) => API.request('POST', '/channels/show/all', { sourceId, contentType }),
        hideAll: (sourceId, contentType) => API.request('POST', '/channels/hide/all', { sourceId, contentType })
    },

    // Favorites
    favorites: {
        getChannels: (limit = 100) =>
            API.request('GET', `/favorites/channels?limit=${encodeURIComponent(limit)}`),
        getAll: (sourceId = null, itemType = null) => {
            let url = '/favorites';
            const params = [];
            if (sourceId) params.push(`sourceId=${sourceId}`);
            if (itemType) params.push(`itemType=${itemType}`);
            if (params.length) url += '?' + params.join('&');
            return API.request('GET', url);
        },
        add: (sourceId, itemId, itemType = 'channel') =>
            API.request('POST', '/favorites', { sourceId, itemId, itemType }),
        remove: (sourceId, itemId, itemType = 'channel') =>
            API.request('DELETE', '/favorites', { sourceId, itemId, itemType }),
        check: (sourceId, itemId, itemType = 'channel') =>
            API.request('GET', `/favorites/check?sourceId=${sourceId}&itemId=${itemId}&itemType=${itemType}`)
    },

    // Proxy
    proxy: {
        catalogue: {
            liveSummary: (sourceId) =>
                API.request('GET', `/proxy/catalogue/${sourceId}/live/summary`),
            liveChannels: (sourceId, options = {}) => {
                const params = new URLSearchParams();
                if (options.categoryId) params.set('category_id', options.categoryId);
                if (options.query) params.set('query', options.query);
                if (options.cursor) params.set('cursor', options.cursor);
                if (options.limit) params.set('limit', options.limit);
                if (options.sort) params.set('sort', options.sort);
                if (options.groupCounts === false) params.set('group_counts', 'false');
                const query = params.toString();
                return API.request(
                    'GET',
                    `/proxy/catalogue/${sourceId}/live/channels${query ? `?${query}` : ''}`
                );
            },
            liveChannel: (sourceId, itemId) =>
                API.request('GET', `/proxy/catalogue/${sourceId}/live/channels/${encodeURIComponent(itemId)}`)
        },

        // Xtream
        xtream: {
            auth: (sourceId) => API.request('GET', `/proxy/xtream/${sourceId}/auth`),
            liveCategories: (sourceId, options = {}) => {
                const params = options.includeHidden ? '?includeHidden=true' : '';
                return API.request('GET', `/proxy/xtream/${sourceId}/live_categories${params}`);
            },
            liveStreams: (sourceId, categoryId = null, options = {}) => {
                const params = [];
                if (categoryId) params.push(`category_id=${categoryId}`);
                if (options.includeHidden) params.push('includeHidden=true');
                const query = params.length ? `?${params.join('&')}` : '';
                return API.request('GET', `/proxy/xtream/${sourceId}/live_streams${query}`);
            },
            vodCategories: (sourceId, options = {}) => {
                const params = options.includeHidden ? '?includeHidden=true' : '';
                return API.request('GET', `/proxy/xtream/${sourceId}/vod_categories${params}`);
            },
            vodStreams: (sourceId, categoryId = null, options = {}) => {
                const params = [];
                if (categoryId) params.push(`category_id=${categoryId}`);
                if (options.includeHidden) params.push('includeHidden=true');
                const query = params.length ? `?${params.join('&')}` : '';
                return API.request('GET', `/proxy/xtream/${sourceId}/vod_streams${query}`);
            },
            seriesCategories: (sourceId, options = {}) => {
                const params = options.includeHidden ? '?includeHidden=true' : '';
                return API.request('GET', `/proxy/xtream/${sourceId}/series_categories${params}`);
            },
            series: (sourceId, categoryId = null, options = {}) => {
                const params = [];
                if (categoryId) params.push(`category_id=${categoryId}`);
                if (options.includeHidden) params.push('includeHidden=true');
                const query = params.length ? `?${params.join('&')}` : '';
                return API.request('GET', `/proxy/xtream/${sourceId}/series${query}`);
            },
            seriesInfo: (sourceId, seriesId) =>
                API.request('GET', `/proxy/xtream/${sourceId}/series_info?series_id=${seriesId}`),
            shortEpg: (sourceId, streamId) => API.request('GET', `/proxy/xtream/${sourceId}/short_epg?stream_id=${streamId}`),
            getStreamUrl: (sourceId, streamId, type = 'live', container = 'm3u8') =>
                API.request('GET', `/proxy/xtream/${sourceId}/stream/${streamId}/${type}?container=${container}`)
        },

        // EPG
        epg: {
            get: (sourceId) => API.request('GET', `/proxy/epg/${sourceId}`),
            getNow: (sourceId) => API.request('GET', `/proxy/epg/${sourceId}/now`),
            getForChannels: (sourceId, channelIds) => API.request('POST', `/proxy/epg/${sourceId}/channels`, { channelIds })
        },

        // Cache management
        cache: {
            clear: (sourceId) => API.request('DELETE', `/proxy/cache/${sourceId}`)
        }
    },

    // Settings
    settings: {
        get: () => API.request('GET', '/settings'),
        update: (data) => API.request('PUT', '/settings', data),
        reset: () => API.request('DELETE', '/settings'),
        getDefaults: () => API.request('GET', '/settings/defaults'),
        getAbout: () => API.request('GET', '/settings/about'),
        checkForUpdates: () => API.request('POST', '/settings/about/check')
    },

    diagnostics: {
        getSummary: () => API.request('GET', '/diagnostics/summary'),
        getSupportPreview: () => API.request('GET', '/diagnostics/support-preview')
    },

    // Authentication audit log (admin only)
    authLog: {
        list: (filters = {}) => {
            const params = new URLSearchParams();
            for (const [key, value] of Object.entries(filters)) {
                if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
            }
            const query = params.toString();
            return API.request('GET', `/auth-log${query ? `?${query}` : ''}`);
        }
    },

    // Users (admin only)
    users: {
        getAll: () => API.request('GET', '/auth/users'),
        create: (data) => API.request('POST', '/auth/users', data),
        update: (id, data) => API.request('PUT', `/auth/users/${id}`, data),
        delete: (id) => API.request('DELETE', `/auth/users/${id}`),
        resetTwoFactor: (id, data) => API.request('DELETE', `/auth/2fa/admin/${id}`, data, { redirectOnUnauthorized: false }),
        unlinkSso: (id) => API.request('DELETE', `/auth/users/${id}/sso-link`),
        endSessions: (id) => API.request('POST', `/auth/users/${id}/sessions/end`)
    },

    account: {
        endOtherSessions: () => API.request('POST', '/auth/sessions/end-others'),
        updateSubtitlePreferences: (data) => API.request('PUT', '/auth/me/subtitle-preferences', data),
        updateLiveTvPreferences: (data) => API.request('PUT', '/auth/me/live-tv-preferences', data),
        updateLastLiveChannel: (data) => API.request('PUT', '/auth/me/last-live-channel', data),
        completeMfaOnboarding: () => API.request('PUT', '/auth/me/mfa-onboarding', {}, { redirectOnUnauthorized: false })
    },

    twoFactor: {
        status: () => API.request('GET', '/auth/2fa/status'),
        enroll: (data) => API.request('POST', '/auth/2fa/enroll', data, { redirectOnUnauthorized: false }),
        confirm: (code) => API.request('POST', '/auth/2fa/confirm', { code }, { redirectOnUnauthorized: false }),
        regenerateRecoveryCodes: (data) => API.request('POST', '/auth/2fa/recovery-codes', data, { redirectOnUnauthorized: false }),
        disable: (data) => API.request('POST', '/auth/2fa/disable', data, { redirectOnUnauthorized: false }),
        reauthPasskeyOptions: () => API.request('POST', '/auth/2fa/reauth/passkey-options', {}, { redirectOnUnauthorized: false }),
        requirement: () => API.request('GET', '/auth/2fa/requirement'),
        setRequirement: (data) => API.request('PUT', '/auth/2fa/requirement', data, { redirectOnUnauthorized: false })
    },

    passkeys: {
        list: () => API.request('GET', '/auth/passkeys'),
        registrationOptions: (data) => API.request('POST', '/auth/passkeys/registration/options', data, { redirectOnUnauthorized: false }),
        register: (data) => API.request('POST', '/auth/passkeys/registration/verify', data, { redirectOnUnauthorized: false }),
        rename: (id, name) => API.request('PATCH', `/auth/passkeys/${encodeURIComponent(id)}`, { name }, { redirectOnUnauthorized: false }),
        remove: (id, data) => API.request('DELETE', `/auth/passkeys/${encodeURIComponent(id)}`, data, { redirectOnUnauthorized: false })
    }
};

// Make API available globally
window.API = API;
