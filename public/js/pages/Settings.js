/**
 * Settings Page Controller
 */

class SettingsPage {
    constructor(app) {
        this.app = app;
        this.tabs = document.querySelectorAll('.tabs .tab');
        this.tabContents = document.querySelectorAll('.tab-content');
        this.isVisible = false;
        this.visibilityGeneration = 0;
        this.syncStatusRequest = null;
        this.diagnosticsPanel = new DiagnosticsPanel();
        this.authLogPanel = new AuthLogPanel();
        this.subtitlePreferences = SubtitlePreferences.normalizePreferences(app.currentUser?.subtitlePreferences);

        this.init();
    }

    init() {
        // Tab switching
        this.tabs.forEach(tab => {
            tab.addEventListener('click', () => this.switchTab(tab.dataset.tab));
        });

        // Player settings
        this.initPlayerSettings();

        // Browser appearance preference
        this.initAppearanceSettings();

        // Interface and navigation settings
        this.initInterfaceSettings();

        // Account-specific playback preferences
        this.initLiveTvPreferences();
        this.initSubtitlePreferences();

        // Transcoding settings
        this.initTranscodingSettings();

        // User management (admin only)
        this.initUserManagement();

        // Version and release information
        this.initAboutSettings();
    }

    initLiveTvPreferences() {
        const form = document.getElementById('live-tv-preferences-form');
        const layout = document.getElementById('setting-live-tv-layout');
        const order = document.getElementById('setting-live-tv-order');
        const autoPlay = document.getElementById('setting-live-tv-autoplay');
        if (!form || !layout || !order || !autoPlay) return;

        layout.addEventListener('change', () => this.updateLiveTvOrderAvailability());
        autoPlay.addEventListener('change', () => this.updateStartupChannelModeAvailability());
        form.addEventListener('submit', event => this.saveLiveTvPreferences(event));
        this.loadLiveTvPreferences();
    }

    loadLiveTvPreferences() {
        const preferences = this.app.normalizeLiveTvSettings(
            this.app.currentUser?.liveTvPreferences || this.app.liveTvSettings
        );
        const layout = document.getElementById('setting-live-tv-layout');
        const order = document.getElementById('setting-live-tv-order');
        const autoPlay = document.getElementById('setting-live-tv-autoplay');
        const startupMode = document.getElementById('setting-live-tv-startup-mode');
        if (!layout || !order || !autoPlay || !startupMode) return;
        layout.value = preferences.layout;
        order.value = preferences.order;
        autoPlay.checked = preferences.autoPlayOnStartup;
        startupMode.value = preferences.startupChannelMode;
        this.updateLiveTvOrderAvailability();
        this.updateStartupChannelModeAvailability();
    }

    updateStartupChannelModeAvailability() {
        const autoPlay = document.getElementById('setting-live-tv-autoplay');
        const startupMode = document.getElementById('setting-live-tv-startup-mode');
        const modeGroup = document.getElementById('startup-channel-mode-group');
        if (!autoPlay || !startupMode) return;
        const unavailable = !autoPlay.checked;
        startupMode.disabled = unavailable;
        startupMode.setAttribute('aria-disabled', String(unavailable));
        modeGroup?.classList.toggle('is-disabled', unavailable);
    }

    updateLiveTvOrderAvailability() {
        const layout = document.getElementById('setting-live-tv-layout');
        const order = document.getElementById('setting-live-tv-order');
        const orderGroup = document.getElementById('flat-list-order-group');
        if (!layout || !order) return;
        const unavailable = layout.value !== 'flat';
        order.disabled = unavailable;
        order.setAttribute('aria-disabled', String(unavailable));
        orderGroup?.classList.toggle('is-disabled', unavailable);
    }

    async saveLiveTvPreferences(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const button = form.querySelector('[type="submit"]');
        const status = document.getElementById('live-tv-preferences-status');
        const preferences = this.app.normalizeLiveTvSettings({
            layout: document.getElementById('setting-live-tv-layout')?.value,
            order: document.getElementById('setting-live-tv-order')?.value,
            autoPlayOnStartup: document.getElementById('setting-live-tv-autoplay')?.checked,
            startupChannelMode: document.getElementById('setting-live-tv-startup-mode')?.value
        });

        if (button) button.disabled = true;
        if (status) status.textContent = '';
        try {
            const result = await API.account.updateLiveTvPreferences(preferences);
            const saved = this.app.normalizeLiveTvSettings(result.liveTvPreferences);
            this.app.currentUser = {
                ...this.app.currentUser,
                liveTvPreferences: saved
            };
            await this.app.setLiveTvSettings(saved);
            this.loadLiveTvPreferences();
            if (status) status.textContent = 'Live TV preferences saved.';
        } catch (error) {
            if (status) status.textContent = error.message;
        } finally {
            if (button) button.disabled = false;
        }
    }

    initSubtitlePreferences() {
        const form = document.getElementById('subtitle-preferences-form');
        const language = document.getElementById('preferred-subtitle-language');
        const mode = document.getElementById('automatic-subtitle-mode');
        if (!form || !language || !mode) return;

        language.addEventListener('change', () => this.updateSubtitleModeAvailability());
        mode.addEventListener('change', () => this.updateSubtitleModeDescription());
        for (const control of this.getSubtitleAppearanceControls()) {
            control.addEventListener('input', () => this.updateSubtitleAppearancePreview());
            control.addEventListener('change', () => this.updateSubtitleAppearancePreview());
        }
        document.getElementById('reset-subtitle-appearance')?.addEventListener('click', () => {
            this.setSubtitleAppearanceControls(SubtitlePreferences.DEFAULT_APPEARANCE);
            const status = document.getElementById('subtitle-preferences-status');
            if (status) status.textContent = 'Default appearance selected. Save subtitle preferences to apply it.';
        });
        form.addEventListener('submit', event => this.saveSubtitlePreferences(event));
        this.loadSubtitlePreferences();
    }

    getSubtitleAppearanceControls() {
        return [
            'subtitle-text-scale',
            'subtitle-text-color',
            'subtitle-background-color',
            'subtitle-background-opacity',
            'subtitle-edge-style',
            'subtitle-vertical-position'
        ].map(id => document.getElementById(id)).filter(Boolean);
    }

    readSubtitleAppearanceControls() {
        return SubtitlePreferences.normalizeAppearance({
            textScale: document.getElementById('subtitle-text-scale')?.value,
            textColor: document.getElementById('subtitle-text-color')?.value,
            backgroundColor: document.getElementById('subtitle-background-color')?.value,
            backgroundOpacity: document.getElementById('subtitle-background-opacity')?.value,
            edgeStyle: document.getElementById('subtitle-edge-style')?.value,
            verticalPosition: document.getElementById('subtitle-vertical-position')?.value
        });
    }

    setSubtitleAppearanceControls(value) {
        const appearance = SubtitlePreferences.normalizeAppearance(value);
        const values = {
            'subtitle-text-scale': appearance.textScale,
            'subtitle-text-color': appearance.textColor,
            'subtitle-background-color': appearance.backgroundColor,
            'subtitle-background-opacity': appearance.backgroundOpacity,
            'subtitle-edge-style': appearance.edgeStyle,
            'subtitle-vertical-position': appearance.verticalPosition
        };
        for (const [id, controlValue] of Object.entries(values)) {
            const control = document.getElementById(id);
            if (control) control.value = String(controlValue);
        }
        this.updateSubtitleAppearancePreview();
    }

    updateSubtitleAppearancePreview() {
        const appearance = this.readSubtitleAppearanceControls();
        const preview = document.getElementById('subtitle-appearance-preview');
        SubtitlePreferences.applyAppearanceStyles(preview, appearance);

        const textScale = document.getElementById('subtitle-text-scale-value');
        const opacity = document.getElementById('subtitle-background-opacity-value');
        const position = document.getElementById('subtitle-vertical-position-value');
        if (textScale) textScale.textContent = `${appearance.textScale}%`;
        if (opacity) opacity.textContent = `${appearance.backgroundOpacity}%`;
        if (position) position.textContent = `${appearance.verticalPosition}% from bottom`;
    }

    loadSubtitlePreferences() {
        this.subtitlePreferences = SubtitlePreferences.normalizePreferences(
            this.app.currentUser?.subtitlePreferences || this.subtitlePreferences
        );
        const language = document.getElementById('preferred-subtitle-language');
        const mode = document.getElementById('automatic-subtitle-mode');
        if (!language || !mode) return;

        language.value = this.subtitlePreferences.language;
        mode.value = this.subtitlePreferences.mode;
        this.setSubtitleAppearanceControls(this.subtitlePreferences.appearance);
        this.updateSubtitleModeAvailability();
    }

    updateSubtitleModeAvailability() {
        const language = document.getElementById('preferred-subtitle-language');
        const mode = document.getElementById('automatic-subtitle-mode');
        const preferredOption = mode?.querySelector('option[value="preferred"]');
        if (!language || !mode || !preferredOption) return;

        const unavailable = !SubtitlePreferences.normalizeLanguage(language.value);
        preferredOption.disabled = unavailable;
        if (unavailable && mode.value === 'preferred') mode.value = 'off';
        this.updateSubtitleModeDescription();
    }

    updateSubtitleModeDescription() {
        const descriptions = {
            off: 'Playback starts with subtitles off. You can still select a track manually.',
            default: 'Uses compatible default or forced track flags when they are available.',
            forced: 'Uses a forced track matching the preferred language when available.',
            preferred: 'Uses the preferred language whenever a matching track is available.'
        };
        const mode = document.getElementById('automatic-subtitle-mode')?.value || 'off';
        const target = document.getElementById('automatic-subtitle-mode-description');
        if (target) target.textContent = descriptions[mode];
    }

    async saveSubtitlePreferences(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const button = form.querySelector('[type="submit"]');
        const status = document.getElementById('subtitle-preferences-status');
        const preferences = SubtitlePreferences.normalizePreferences({
            language: document.getElementById('preferred-subtitle-language')?.value,
            mode: document.getElementById('automatic-subtitle-mode')?.value,
            appearance: this.readSubtitleAppearanceControls()
        });

        if (button) button.disabled = true;
        if (status) status.textContent = '';
        try {
            const result = await API.account.updateSubtitlePreferences(preferences);
            this.subtitlePreferences = SubtitlePreferences.normalizePreferences(result.subtitlePreferences);
            this.app.currentUser = {
                ...this.app.currentUser,
                subtitlePreferences: this.subtitlePreferences
            };
            if (status) status.textContent = 'Subtitle preferences saved.';
        } catch (error) {
            if (status) status.textContent = error.message;
        } finally {
            if (button) button.disabled = false;
        }
    }

    initAppearanceSettings() {
        const options = [...document.querySelectorAll('input[name="theme-preference"]')];
        const status = document.getElementById('theme-settings-status');
        if (!options.length || !status || !window.NodeCastTheme) return;

        const describe = (preference, resolvedTheme, changed = false) => {
            const label = preference === 'system'
                ? `System is active and currently using ${resolvedTheme}.`
                : `${preference[0].toUpperCase()}${preference.slice(1)} is active.`;
            status.textContent = changed ? `${label} Saved in this browser.` : label;
        };

        const render = (changed = false) => {
            const preference = NodeCastTheme.getPreference();
            const resolvedTheme = NodeCastTheme.getResolvedTheme();
            options.forEach(option => {
                option.checked = option.value === preference;
            });
            describe(preference, resolvedTheme, changed);
        };

        options.forEach(option => option.addEventListener('change', () => {
            if (!option.checked) return;
            NodeCastTheme.apply(option.value);
            render(true);
        }));

        document.addEventListener('nodecast:themechange', event => {
            options.forEach(option => {
                option.checked = option.value === event.detail.preference;
            });
            describe(event.detail.preference, event.detail.resolvedTheme);
        });

        render();
    }

    initInterfaceSettings() {
        const form = document.getElementById('interface-settings-form');
        const landingSelect = document.getElementById('setting-landing-page');
        const status = document.getElementById('interface-settings-status');
        if (!form || !landingSelect || !status) return;

        const toggles = [...form.querySelectorAll('[data-navigation-page]')];
        const pageOrder = toggles.map(toggle => toggle.dataset.navigationPage);

        const showStatus = (message, isError = false) => {
            status.textContent = message;
            status.classList.toggle('field-error', isError);
            status.classList.remove('hidden');
        };

        const refreshLandingOptions = () => {
            const visibility = Object.fromEntries(toggles.map(toggle => [
                toggle.dataset.navigationPage,
                toggle.checked
            ]));
            landingSelect.querySelectorAll('option').forEach(option => {
                option.disabled = !visibility[option.value];
            });
            if (!visibility[landingSelect.value]) {
                landingSelect.value = pageOrder.find(page => visibility[page]);
            }
        };

        toggles.forEach(toggle => toggle.addEventListener('change', () => {
            if (!toggles.some(candidate => candidate.checked)) {
                toggle.checked = true;
                showStatus('Keep at least one main navigation page visible.', true);
            } else {
                status.classList.add('hidden');
            }
            refreshLandingOptions();
        }));

        form.addEventListener('submit', async event => {
            event.preventDefault();
            const submit = form.querySelector('[type="submit"]');
            const navigation = {
                landingPage: landingSelect.value,
                visibleTabs: Object.fromEntries(toggles.map(toggle => [
                    toggle.dataset.navigationPage,
                    toggle.checked
                ]))
            };
            submit.disabled = true;
            status.classList.add('hidden');
            try {
                const updatedSettings = await API.settings.update({ navigation });
                this.app.player.settings.navigation = updatedSettings.navigation;
                this.app.setNavigationSettings(updatedSettings.navigation);
                this.renderInterfaceSettings(updatedSettings.navigation);
                showStatus('Interface settings saved.');
            } catch (err) {
                showStatus(`Unable to save interface settings: ${err.message}`, true);
            } finally {
                submit.disabled = false;
            }
        });

        this.refreshLandingOptions = refreshLandingOptions;
        this.renderInterfaceSettings(this.app.navigationSettings);
    }

    renderInterfaceSettings(navigation) {
        const normalized = this.app.normalizeNavigationSettings(navigation);
        const landingSelect = document.getElementById('setting-landing-page');
        document.querySelectorAll('[data-navigation-page]').forEach(toggle => {
            toggle.checked = normalized.visibleTabs[toggle.dataset.navigationPage];
        });
        if (landingSelect) landingSelect.value = normalized.landingPage;
        this.refreshLandingOptions?.();
    }

    initPlayerSettings() {
        const arrowKeysToggle = document.getElementById('setting-arrow-keys');
        const overlayDurationInput = document.getElementById('setting-overlay-duration');
        const defaultVolumeSlider = document.getElementById('setting-default-volume');
        const volumeValueDisplay = document.getElementById('volume-value');
        const rememberVolumeToggle = document.getElementById('setting-remember-volume');
        const autoPlayNextToggle = document.getElementById('setting-autoplay-next');

        // Load current settings
        if (this.app.player?.settings) {
            arrowKeysToggle.checked = this.app.player.settings.arrowKeysChangeChannel;
            overlayDurationInput.value = this.app.player.settings.overlayDuration;
            defaultVolumeSlider.value = this.app.player.settings.defaultVolume;
            volumeValueDisplay.textContent = this.app.player.settings.defaultVolume + '%';
            rememberVolumeToggle.checked = this.app.player.settings.rememberVolume;
            autoPlayNextToggle.checked = this.app.player.settings.autoPlayNextEpisode;
        }

        // Arrow keys toggle
        arrowKeysToggle.addEventListener('change', () => {
            this.app.player.saveSettings({ arrowKeysChangeChannel: arrowKeysToggle.checked });
        });

        // Overlay duration
        overlayDurationInput.addEventListener('change', () => {
            this.app.player.saveSettings({ overlayDuration: parseInt(overlayDurationInput.value) || 5 });
        });

        // Default volume slider
        defaultVolumeSlider.addEventListener('input', () => {
            const value = defaultVolumeSlider.value;
            volumeValueDisplay.textContent = value + '%';
            this.app.player.saveSettings({ defaultVolume: parseInt(value) });
        });

        // Remember volume toggle
        rememberVolumeToggle.addEventListener('change', () => {
            this.app.player.saveSettings({ rememberVolume: rememberVolumeToggle.checked });
        });

        // Auto-play next episode toggle
        autoPlayNextToggle.addEventListener('change', () => {
            this.app.player.saveSettings({ autoPlayNextEpisode: autoPlayNextToggle.checked });
        });

        // EPG refresh interval
        const epgRefreshSelect = document.getElementById('epg-refresh-interval');
        if (epgRefreshSelect && this.app.player?.settings) {
            // Load saved value from player settings
            this.showSavedRefreshInterval(epgRefreshSelect, this.app.player.settings.epgRefreshInterval);

            // Save on change - server will restart its sync timer via PUT /api/settings
            epgRefreshSelect.addEventListener('change', () => {
                this.app.player.saveSettings({ epgRefreshInterval: epgRefreshSelect.value });
            });
        }

    }

    showSavedRefreshInterval(select, value) {
        if (!select) return;
        const hours = Number(value ?? '24');
        const saved = Number.isSafeInteger(hours) && hours >= 0 ? String(hours) : '24';
        select.querySelector('[data-saved-refresh-interval]')?.remove();
        if (![...select.options].some(option => option.value === saved)) {
            const option = document.createElement('option');
            option.dataset.savedRefreshInterval = '';
            option.value = saved;
            option.textContent = `${saved} hours (saved interval)`;
            select.add(option);
        }
        select.value = saved;
    }

    async initTranscodingSettings() {
        // Encoder settings
        const hwEncoderSelect = document.getElementById('setting-hw-encoder');
        const maxResolutionSelect = document.getElementById('setting-max-resolution');
        const qualitySelect = document.getElementById('setting-quality');

        // Stream processing (use -tc suffix IDs from Transcoding tab)
        const forceProxyToggle = document.getElementById('setting-force-proxy-tc');
        const autoTranscodeToggle = document.getElementById('setting-auto-transcode-tc');
        const forceTranscodeToggle = document.getElementById('setting-force-transcode-tc');
        const forceVideoTranscodeToggle = document.getElementById('setting-force-video-transcode-tc');
        const forceRemuxToggle = document.getElementById('setting-force-remux-tc');
        const streamFormatSelect = document.getElementById('setting-stream-format-tc');

        // User-Agent (Transcoding tab versions)
        const userAgentSelect = document.getElementById('setting-user-agent-tc');
        const userAgentCustomInput = document.getElementById('setting-user-agent-custom-tc');
        const customUaContainer = document.getElementById('custom-user-agent-container-tc');

        // Fetch settings directly from API to avoid race condition with VideoPlayer
        let s;
        try {
            s = await API.settings.get();
        } catch (err) {
            console.warn('[Settings] Failed to load settings from API, using player defaults:', err);
            s = this.app.player?.settings || {};
        }

        if (hwEncoderSelect) hwEncoderSelect.value = s.hwEncoder || 'auto';
        if (maxResolutionSelect) maxResolutionSelect.value = s.maxResolution || '1080p';
        if (qualitySelect) qualitySelect.value = s.quality || 'medium';
        if (forceProxyToggle) forceProxyToggle.checked = s.forceProxy === true;
        if (autoTranscodeToggle) autoTranscodeToggle.checked = s.autoTranscode !== false;
        if (forceTranscodeToggle) forceTranscodeToggle.checked = s.forceTranscode === true;
        if (forceVideoTranscodeToggle) forceVideoTranscodeToggle.checked = s.forceVideoTranscode === true;
        if (forceRemuxToggle) forceRemuxToggle.checked = s.forceRemux || false;
        if (streamFormatSelect) streamFormatSelect.value = s.streamFormat || 'm3u8';
        if (userAgentSelect) userAgentSelect.value = s.userAgentPreset || 'chrome';
        if (userAgentCustomInput) userAgentCustomInput.value = s.userAgentCustom || '';
        if (customUaContainer) {
            customUaContainer.style.display = userAgentSelect?.value === 'custom' ? 'flex' : 'none';
        }

        // Event listeners for encoder settings
        hwEncoderSelect?.addEventListener('change', () => {
            this.app.player.saveSettings({ hwEncoder: hwEncoderSelect.value });
        });

        maxResolutionSelect?.addEventListener('change', () => {
            this.app.player.saveSettings({ maxResolution: maxResolutionSelect.value });
        });

        qualitySelect?.addEventListener('change', () => {
            this.app.player.saveSettings({ quality: qualitySelect.value });
        });

        // Audio Mix Preset
        const audioMixSelect = document.getElementById('setting-audio-mix');
        if (audioMixSelect) {
            audioMixSelect.value = s.audioMixPreset || 'auto';
            audioMixSelect.addEventListener('change', () => {
                this.app.player.saveSettings({ audioMixPreset: audioMixSelect.value });
            });
        }

        // Upscaling Settings
        const upscaleEnabledToggle = document.getElementById('setting-upscale-enabled');
        const upscaleMethodSelect = document.getElementById('setting-upscale-method');
        const upscaleTargetSelect = document.getElementById('setting-upscale-target');
        const upscaleMethodContainer = document.getElementById('upscale-method-container');
        const upscaleTargetContainer = document.getElementById('upscale-target-container');

        // Helper to toggle upscale options visibility
        const toggleUpscaleOptions = (enabled) => {
            if (upscaleMethodContainer) upscaleMethodContainer.style.display = enabled ? 'flex' : 'none';
            if (upscaleTargetContainer) upscaleTargetContainer.style.display = enabled ? 'flex' : 'none';
        };

        // Load upscaling settings
        if (upscaleEnabledToggle) {
            upscaleEnabledToggle.checked = s.upscaleEnabled || false;
            toggleUpscaleOptions(upscaleEnabledToggle.checked);
        }
        if (upscaleMethodSelect) upscaleMethodSelect.value = s.upscaleMethod || 'hardware';
        if (upscaleTargetSelect) upscaleTargetSelect.value = s.upscaleTarget || '1080p';

        // Upscaling event handlers
        upscaleEnabledToggle?.addEventListener('change', () => {
            this.app.player.saveSettings({ upscaleEnabled: upscaleEnabledToggle.checked });
            toggleUpscaleOptions(upscaleEnabledToggle.checked);
        });

        upscaleMethodSelect?.addEventListener('change', () => {
            this.app.player.saveSettings({ upscaleMethod: upscaleMethodSelect.value });
        });

        upscaleTargetSelect?.addEventListener('change', () => {
            this.app.player.saveSettings({ upscaleTarget: upscaleTargetSelect.value });
        });

        // Stream processing toggles
        forceProxyToggle?.addEventListener('change', () => {
            this.app.player.saveSettings({ forceProxy: forceProxyToggle.checked });
        });

        autoTranscodeToggle?.addEventListener('change', () => {
            this.app.player.saveSettings({ autoTranscode: autoTranscodeToggle.checked });
        });

        forceTranscodeToggle?.addEventListener('change', () => {
            this.app.player.saveSettings({ forceTranscode: forceTranscodeToggle.checked });
        });

        forceVideoTranscodeToggle?.addEventListener('change', () => {
            this.app.player.saveSettings({ forceVideoTranscode: forceVideoTranscodeToggle.checked });
        });

        forceRemuxToggle?.addEventListener('change', () => {
            this.app.player.saveSettings({ forceRemux: forceRemuxToggle.checked });
        });

        streamFormatSelect?.addEventListener('change', () => {
            this.app.player.saveSettings({ streamFormat: streamFormatSelect.value });
        });

        // User-Agent handlers
        const toggleCustomInput = () => {
            if (customUaContainer) {
                customUaContainer.style.display = userAgentSelect?.value === 'custom' ? 'flex' : 'none';
            }
        };

        userAgentSelect?.addEventListener('change', () => {
            this.app.player.saveSettings({ userAgentPreset: userAgentSelect.value });
            toggleCustomInput();
        });

        userAgentCustomInput?.addEventListener('change', () => {
            this.app.player.saveSettings({ userAgentCustom: userAgentCustomInput.value });
        });
    }

    /**
     * Load and display hardware info in Transcoding tab
     */
    async loadHardwareInfo() {
        const container = document.getElementById('hw-info-container');
        if (!container) return;

        try {
            const response = await fetch(NodeCastUrl.resolve('/api/settings/hw-info'));
            if (!response.ok) throw new Error('Failed to fetch hardware info');
            const hwInfo = await response.json();

            const detected = [];

            // Only show detected hardware
            if (hwInfo.nvidia?.available) {
                detected.push(`<div class="hw-info-item hw-available">
                    <span class="hw-badge">✓ NVIDIA</span>
                    <span class="hw-name">${escapeHtml(hwInfo.nvidia.name)}</span>
                </div>`);
            }

            if (hwInfo.amf?.available) {
                detected.push(`<div class="hw-info-item hw-available">
                    <span class="hw-badge">✓ AMD</span>
                    <span class="hw-name">${escapeHtml(hwInfo.amf.name || 'Available')}</span>
                </div>`);
            }

            if (hwInfo.qsv?.available) {
                detected.push(`<div class="hw-info-item hw-available">
                    <span class="hw-badge">✓ Intel QSV</span>
                    <span class="hw-name">Available</span>
                </div>`);
            }

            if (hwInfo.vaapi?.available) {
                detected.push(`<div class="hw-info-item hw-available">
                    <span class="hw-badge">✓ VAAPI</span>
                    <span class="hw-name">${escapeHtml(hwInfo.vaapi.device || 'Available')}</span>
                </div>`);
            }

            let html;
            if (detected.length > 0) {
                html = `<div class="hw-info-grid">${detected.join('')}</div>`;
                html += `<p class="hint" style="margin-top: var(--space-sm);">Recommended encoder: <strong>${escapeHtml(hwInfo.recommended)}</strong></p>`;
            } else {
                html = `<p class="hint">No GPU acceleration detected. Using software encoding.</p>`;
            }

            container.innerHTML = html;
        } catch (err) {
            console.error('Error loading hardware info:', err);
            container.innerHTML = '<p class="hint error">Failed to load hardware info</p>';
        }
    }

    initUserManagement() {
        // User tab visibility is handled in show() method
        // when currentUser is available

        // Handle add user form
        const addUserForm = document.getElementById('add-user-form');
        if (addUserForm) {
            const confirmationInput = document.getElementById('new-password-confirmation');
            const passwordError = document.getElementById('new-password-error');
            const clearPasswordError = () => {
                confirmationInput.setCustomValidity('');
                passwordError.classList.add('hidden');
            };
            document.getElementById('new-password').addEventListener('input', clearPasswordError);
            confirmationInput.addEventListener('input', clearPasswordError);

            addUserForm.addEventListener('submit', async (e) => {
                e.preventDefault();

                const username = document.getElementById('new-username').value;
                const password = document.getElementById('new-password').value;
                const passwordConfirmation = confirmationInput.value;
                const role = document.getElementById('new-role').value;

                if (password !== passwordConfirmation) {
                    confirmationInput.setCustomValidity('Passwords do not match');
                    passwordError.classList.remove('hidden');
                    confirmationInput.reportValidity();
                    return;
                }
                clearPasswordError();

                try {
                    await API.users.create({ username, password, passwordConfirmation, role });
                    alert('User created successfully!');
                    addUserForm.reset();
                    clearPasswordError();
                    this.loadUsers();
                } catch (err) {
                    alert('Error creating user: ' + err.message);
                }
            });
        }
    }

    initAboutSettings() {
        const checkButton = document.getElementById('about-check-updates');
        const automaticToggle = document.getElementById('setting-automatic-update-checks');
        const preferenceStatus = document.getElementById('about-preference-status');
        if (!checkButton || !automaticToggle || !preferenceStatus) return;

        checkButton.addEventListener('click', () => this.loadAboutInformation({ manual: true }));
        automaticToggle.addEventListener('change', async () => {
            const requestedValue = automaticToggle.checked;
            automaticToggle.disabled = true;
            preferenceStatus.classList.add('hidden');
            try {
                const updated = await API.settings.update({ automaticUpdateChecks: requestedValue });
                if (this.app.player?.settings) {
                    this.app.player.settings.automaticUpdateChecks = updated.automaticUpdateChecks;
                }
                preferenceStatus.textContent = requestedValue
                    ? 'Automatic update checks enabled.'
                    : 'Automatic update checks disabled. Manual checks remain available.';
                preferenceStatus.classList.remove('field-error', 'hidden');
                await this.loadAboutInformation();
            } catch (error) {
                automaticToggle.checked = !requestedValue;
                preferenceStatus.textContent = `Unable to save update preference: ${error.message}`;
                preferenceStatus.classList.add('field-error');
                preferenceStatus.classList.remove('hidden');
            } finally {
                automaticToggle.disabled = false;
            }
        });
    }

    async loadAboutInformation({ manual = false } = {}) {
        const checkButton = document.getElementById('about-check-updates');
        if (!checkButton) return;

        const originalText = checkButton.textContent;
        checkButton.disabled = true;
        checkButton.textContent = 'Checking…';
        try {
            const status = manual
                ? await API.settings.checkForUpdates()
                : await API.settings.getAbout();
            this.renderAboutInformation(status);
        } catch {
            this.renderAboutInformation({ state: 'unavailable' });
        } finally {
            checkButton.disabled = false;
            checkButton.textContent = originalText;
        }
    }

    renderAboutInformation(status = {}) {
        const currentVersion = document.getElementById('about-current-version');
        const latestVersion = document.getElementById('about-latest-version');
        const lastChecked = document.getElementById('about-last-checked');
        const badge = document.getElementById('about-update-badge');
        const message = document.getElementById('about-update-message');
        const releaseLink = document.getElementById('about-release-link');
        const automaticToggle = document.getElementById('setting-automatic-update-checks');
        if (!currentVersion || !latestVersion || !lastChecked || !badge || !message || !releaseLink) return;

        currentVersion.textContent = status.currentVersion || currentVersion.textContent || 'Unknown';
        latestVersion.textContent = status.latestVersion || 'Not checked';
        lastChecked.textContent = status.lastCheckedAt
            ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
                .format(new Date(status.lastCheckedAt))
            : 'Never';
        if (automaticToggle && typeof status.automaticChecksEnabled === 'boolean') {
            automaticToggle.checked = status.automaticChecksEnabled;
        }

        const presentation = {
            'update-available': {
                badge: 'Update available',
                message: status.latestVersion
                    ? `NodeCast TV Plus ${status.latestVersion} is available.`
                    : 'A newer stable release is available.'
            },
            'up-to-date': {
                badge: 'Up to date',
                message: 'This installation is running the latest stable release.'
            },
            disabled: {
                badge: 'Automatic checks off',
                message: 'Use Check for updates whenever you want to check manually.'
            },
            unavailable: {
                badge: 'Check unavailable',
                message: 'GitHub could not be reached. NodeCast continues to work normally.'
            },
            'not-checked': {
                badge: 'Not checked',
                message: 'No stable-release check has completed yet.'
            }
        }[status.state] || {
            badge: 'Not checked',
            message: 'No stable-release check has completed yet.'
        };

        badge.textContent = presentation.badge;
        badge.dataset.state = status.state || 'not-checked';
        message.textContent = presentation.message;
        if (status.lastErrorAt && status.lastCheckedAt) {
            message.textContent += ' The latest attempt failed, so the last successful result is shown.';
        }

        if (typeof status.releaseUrl === 'string' && status.releaseUrl.startsWith('https://github.com/MikaelKW/nodecast-tv-plus/releases/tag/')) {
            releaseLink.href = status.releaseUrl;
            releaseLink.textContent = status.updateAvailable ? 'View release' : 'View current release';
            releaseLink.classList.remove('hidden');
        } else {
            releaseLink.removeAttribute('href');
            releaseLink.classList.add('hidden');
        }
    }

    async loadUsers() {
        const userList = document.getElementById('user-list');
        if (!userList) return;

        try {
            const users = await API.users.getAll();
            // Store users in memory for easy access during edit
            this.users = users;

            if (users.length === 0) {
                userList.innerHTML = '<tr><td colspan="6" class="hint">No users found</td></tr>';
                return;
            }

            userList.innerHTML = users.map(user => {
                const isSSO = !!user.oidcId;
                const typeBadge = isSSO
                    ? '<span class="user-badge user-badge-sso">SSO</span>'
                    : '<span class="user-badge user-badge-local">Local</span>';

                const roleBadge = user.role === 'admin'
                    ? '<span class="user-badge user-badge-admin">Admin</span>'
                    : '<span class="user-badge user-badge-viewer">Viewer</span>';

                const factorNames = [
                    user.totpEnabled ? 'Authenticator app' : '',
                    user.passkeyCount > 0 ? `${user.passkeyCount} ${user.passkeyCount === 1 ? 'passkey' : 'passkeys'}` : ''
                ].filter(Boolean).join(', ');
                const twoFactorBadge = user.twoFactorEnabled
                    ? `<span class="user-badge user-badge-2fa" title="${escapeHtml(factorNames)}">Enabled</span>${factorNames ? `<div class="hint">${escapeHtml(factorNames)}</div>` : ''}`
                    : '<span class="hint">Not enabled</span>';
                const resetTwoFactorButton = user.twoFactorEnabled &&
                    user.id !== this.app.currentUser?.id &&
                    this.app.currentUser?.accountType !== 'sso'
                    ? `<button class="btn btn-sm btn-secondary" data-user-action="reset-two-factor" data-user-id="${escapeHtml(user.id)}">Reset 2FA</button>`
                    : '';

                return `
                <tr>
                    <td>
                        <div style="display:flex;align-items:center;gap:8px;">
                            <strong>${escapeHtml(user.username)}</strong>
                            ${typeBadge}
                        </div>
                    </td>
                    <td>${user.email ? escapeHtml(user.email) : '<span class="hint">-</span>'}</td>
                    <td>${roleBadge}</td>
                    <td>${twoFactorBadge}</td>
                    <td>${escapeHtml(user.createdAt ? new Date(user.createdAt).toLocaleDateString() : 'N/A')}</td>
                    <td>
                        <button class="btn btn-sm btn-secondary" data-user-action="edit" data-user-id="${escapeHtml(user.id)}">Edit</button>
                        ${resetTwoFactorButton}
                        <button class="btn btn-sm btn-error" data-user-action="delete" data-user-id="${escapeHtml(user.id)}">Delete</button>
                    </td>
                </tr>
            `}).join('');

            // Actions look the account up by ID, so names and email addresses
            // are never placed inside event handler code.
            userList.querySelectorAll('[data-user-action]').forEach(button => {
                button.addEventListener('click', () => {
                    const user = this.users.find(candidate => String(candidate.id) === button.dataset.userId);
                    if (!user) return;
                    if (button.dataset.userAction === 'edit') this.openEditUserModal(user.id);
                    else if (button.dataset.userAction === 'reset-two-factor') this.openResetTwoFactorModal(user.id);
                    else if (button.dataset.userAction === 'delete') this.deleteUser(user.id, user.username);
                });
            });
        } catch (err) {
            console.error('Error loading users:', err);
            userList.innerHTML = '<tr><td colspan="6" class="hint">Error loading users</td></tr>';
        }
    }

    loadUsersTab() {
        this.loadUsers();
        this.loadMfaRequirement();
    }

    async loadMfaRequirement() {
        const toggle = document.getElementById('mfa-requirement-toggle');
        const status = document.getElementById('mfa-requirement-status');
        if (!toggle || !status) return;
        if (!this.mfaRequirementBound) {
            this.mfaRequirementBound = true;
            toggle.addEventListener('change', () => {
                const required = toggle.checked;
                toggle.checked = !required;
                this.openMfaRequirementModal(required);
            });
        }
        toggle.disabled = true;
        try {
            this.mfaRequirement = await API.twoFactor.requirement();
        } catch (error) {
            status.textContent = error.message || 'Could not load the two-factor requirement.';
            return;
        }
        this.renderMfaRequirement();
    }

    renderMfaRequirement() {
        const toggle = document.getElementById('mfa-requirement-toggle');
        const status = document.getElementById('mfa-requirement-status');
        const state = this.mfaRequirement;
        if (!toggle || !status || !state) return;
        const currentUser = this.app.currentUser || {};
        toggle.checked = state.required;
        toggle.disabled = false;

        if (currentUser.accountType === 'sso') {
            toggle.disabled = true;
            status.textContent = 'Only local administrator accounts can change this setting.';
        } else if (state.required && !state.methodsAvailable) {
            status.textContent = 'Required, but not enforced: no two-factor method is available on this server, so nobody is locked out. Configure TOTP_ENCRYPTION_KEY or passkeys to enforce it again.';
        } else if (state.required) {
            status.textContent = 'Required. Local accounts without a second factor must add one before they can continue.';
        } else if (!state.methodsAvailable) {
            toggle.disabled = true;
            status.textContent = 'Not available: configure TOTP_ENCRYPTION_KEY or passkeys (APP_ORIGIN) before requiring two-factor authentication.';
        } else if (!currentUser.twoFactorEnabled) {
            toggle.disabled = true;
            status.textContent = 'Add a passkey or an authenticator app to your own account under Account before requiring two-factor authentication.';
        } else {
            status.textContent = 'Not required. New local accounts are offered two-factor authentication and can skip it.';
        }
    }

    async openMfaRequirementModal(required) {
        const currentUser = this.app.currentUser || {};
        const passkeyAvailability = currentUser.passkeyCount > 0
            ? await API.passkeys.list().catch(() => null)
            : null;
        const passkeyUsable = currentUser.passkeyCount > 0 && NodeCastPasskeys.usable(passkeyAvailability);

        let overlay = document.getElementById('mfa-requirement-modal');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'mfa-requirement-modal';
            overlay.className = 'modal-overlay';
            document.body.appendChild(overlay);
        }

        const factorFields = currentUser.twoFactorEnabled
            ? NodeCastVerificationFields.html(NodeCastVerificationFields.methodsFor({
                passkeyCount: currentUser.passkeyCount || 0,
                totpEnabled: currentUser.totpEnabled,
                secondFactorEnabled: currentUser.twoFactorEnabled
            }, { passkeyUsable }), { prefix: 'mfa-requirement', groupClass: 'modal-form-group' })
            : '';
        const heading = required ? 'Require two-factor authentication' : 'Stop requiring two-factor authentication';
        const explanation = required
            ? 'Local accounts without a passkey or authenticator app, including existing ones, must add one before they can use NodeCast TV Plus. They can still sign out. Sign-ins through SSO follow the identity provider; password sign-ins to accounts linked to SSO are included.'
            : 'Local accounts can skip two-factor authentication again and remove their last second factor. Existing passkeys and authenticator apps stay in place.';
        const submitLabel = required ? 'Require 2FA' : 'Stop requiring 2FA';

        overlay.innerHTML = `
          <div class="modal" role="dialog" aria-modal="true" aria-labelledby="mfa-requirement-modal-title">
            <div class="modal-header">
              <h3 class="modal-title" id="mfa-requirement-modal-title"></h3>
              <button type="button" class="modal-close" data-close aria-label="Close">&times;</button>
            </div>
            <div class="modal-body">
              <p class="hint" data-explanation></p>
              <form id="mfa-requirement-form">
                <div class="modal-form-group">
                  <label for="mfa-requirement-password">Your current password</label>
                  <input id="mfa-requirement-password" class="form-input" type="password" autocomplete="current-password" required>
                </div>
                ${factorFields}
                <div class="account-flow-error" role="alert"></div>
              </form>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-ghost" data-close>Cancel</button>
              <button type="submit" form="mfa-requirement-form" class="btn btn-primary" data-submit></button>
            </div>
          </div>`;
        overlay.querySelector('.modal-title').textContent = heading;
        overlay.querySelector('[data-explanation]').textContent = explanation;
        overlay.querySelector('[data-submit]').textContent = submitLabel;

        const close = () => {
            overlay.classList.remove('active');
            overlay.replaceChildren();
            document.getElementById('mfa-requirement-toggle')?.focus();
        };
        overlay.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', close));
        overlay.addEventListener('click', event => {
            if (event.target === overlay) close();
        }, { once: true });
        NodeCastVerificationFields.bind(overlay, 'mfa-requirement');
        overlay.querySelector('form').addEventListener('submit', async event => {
            event.preventDefault();
            const submit = overlay.querySelector('[type="submit"]');
            const error = overlay.querySelector('.account-flow-error');
            submit.disabled = true;
            submit.textContent = 'Please wait…';
            try {
                this.mfaRequirement = await API.twoFactor.setRequirement({
                    required,
                    password: overlay.querySelector('#mfa-requirement-password').value,
                    ...await NodeCastVerificationFields.payload(overlay, 'mfa-requirement')
                });
                close();
                this.renderMfaRequirement();
            } catch (requestError) {
                error.textContent = requestError.message;
                error.classList.add('show');
                submit.disabled = false;
                submit.textContent = submitLabel;
            }
        });
        overlay.classList.add('active');
        overlay.querySelector('#mfa-requirement-password').focus();
    }

    async openResetTwoFactorModal(userId) {
        const user = this.users.find(candidate => candidate.id === userId);
        if (!user?.twoFactorEnabled) return;

        // Offer the administrator's passkey only where it can be verified: a
        // passkey registered for APP_ORIGIN fails from another host or port.
        const currentUser = this.app.currentUser || {};
        const passkeyAvailability = currentUser.passkeyCount > 0
            ? await API.passkeys.list().catch(() => null)
            : null;
        const passkeyUsable = currentUser.passkeyCount > 0 && NodeCastPasskeys.usable(passkeyAvailability);

        let overlay = document.getElementById('reset-two-factor-modal');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'reset-two-factor-modal';
            overlay.className = 'modal-overlay';
            document.body.appendChild(overlay);
        }

        const factorFields = currentUser.twoFactorEnabled
            ? NodeCastVerificationFields.html(NodeCastVerificationFields.methodsFor({
                passkeyCount: currentUser.passkeyCount || 0,
                totpEnabled: currentUser.totpEnabled,
                secondFactorEnabled: currentUser.twoFactorEnabled
            }, { passkeyUsable }), { prefix: 'reset-two-factor', groupClass: 'modal-form-group' })
            : '';

        overlay.innerHTML = `
          <div class="modal">
            <div class="modal-header">
              <h3 class="modal-title">Reset two-factor authentication</h3>
              <button type="button" class="modal-close" data-close>&times;</button>
            </div>
            <div class="modal-body">
              <p class="hint">This removes every second factor from the selected account: the authenticator app, all passkeys, and all recovery codes. Pending sign-ins for the account are cancelled, and it can then sign in with only its password. Nothing secret is revealed.</p>
              <form id="reset-two-factor-form">
                <div class="modal-form-group">
                  <label for="reset-two-factor-password">Your current password</label>
                  <input id="reset-two-factor-password" class="form-input" type="password" autocomplete="current-password" required>
                </div>
                ${factorFields}
                <div class="account-flow-error" role="alert"></div>
              </form>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-ghost" data-close>Cancel</button>
              <button type="submit" form="reset-two-factor-form" class="btn btn-error">Reset 2FA</button>
            </div>
          </div>`;

        const close = () => {
            overlay.classList.remove('active');
            overlay.replaceChildren();
        };
        overlay.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', close));
        overlay.addEventListener('click', event => {
            if (event.target === overlay) close();
        }, { once: true });
        NodeCastVerificationFields.bind(overlay, 'reset-two-factor');
        overlay.querySelector('form').addEventListener('submit', async event => {
            event.preventDefault();
            const submit = overlay.querySelector('[type="submit"]');
            const error = overlay.querySelector('.account-flow-error');
            submit.disabled = true;
            submit.textContent = 'Please wait…';
            try {
                await API.users.resetTwoFactor(userId, {
                    password: overlay.querySelector('#reset-two-factor-password').value,
                    ...await NodeCastVerificationFields.payload(overlay, 'reset-two-factor')
                });
                close();
                await this.loadUsers();
            } catch (requestError) {
                error.textContent = requestError.message;
                error.classList.add('show');
                submit.disabled = false;
                submit.textContent = 'Reset 2FA';
            }
        });
        overlay.classList.add('active');
        overlay.querySelector('#reset-two-factor-password').focus();
    }

    openEditUserModal(userId) {
        console.log('openEditUserModal called with ID:', userId, 'Type:', typeof userId);
        console.log('Current users list:', this.users);

        const user = this.users.find(u => u.id === userId);
        if (!user) {
            console.error('User not found in this.users cache!');
            console.log('Available IDs:', this.users.map(u => u.id));
            return;
        }
        console.log('User found:', user);

        const modal = document.getElementById('edit-user-modal');
        console.log('Modal element:', modal);
        if (!modal) {
            console.error('CRITICAL: Modal element #edit-user-modal not found in DOM!');
            alert('Error: Modal not found. Please refresh the page.');
            return;
        }

        const isSSO = !!user.oidcId;
        console.log('Is SSO user:', isSSO);

        // Populate form with null checks
        try {
            const editId = document.getElementById('edit-user-id');
            const editUsername = document.getElementById('edit-username');
            const editEmail = document.getElementById('edit-email');
            const editRole = document.getElementById('edit-role');
            const editPassword = document.getElementById('edit-password');

            console.log('Form elements found:', { editId, editUsername, editEmail, editRole, editPassword });

            if (editId) editId.value = user.id;
            if (editUsername) editUsername.value = user.username;
            if (editEmail) editEmail.value = user.email || '';
            if (editRole) editRole.value = user.role;
            if (editPassword) editPassword.value = '';
            const sessionsStatus = document.getElementById('edit-user-sessions-status');
            if (sessionsStatus) sessionsStatus.textContent = 'Ends every session of this account, for example after a lost device. A new password also signs out every device.';

            // Handle SSO specific UI
            const passwordHint = document.getElementById('edit-password-hint');
            const oidcGroup = document.getElementById('oidc-info-group');
            const oidcIdDisplay = document.getElementById('edit-oidc-id');

            if (isSSO) {
                if (editPassword) {
                    editPassword.disabled = true;
                    editPassword.placeholder = "Managed by SSO Provider";
                }
                if (passwordHint) passwordHint.textContent = "Password cannot be changed for SSO users.";
                if (oidcGroup) oidcGroup.classList.remove('hidden');
                if (oidcIdDisplay) oidcIdDisplay.textContent = user.oidcId;
            } else {
                if (editPassword) {
                    editPassword.disabled = false;
                    editPassword.placeholder = "Leave blank to keep current";
                }
                if (passwordHint) passwordHint.textContent = "Optional. Leave blank to keep unchanged.";
                if (oidcGroup) oidcGroup.classList.add('hidden');
            }

            // Show modal
            console.log('Adding active class to modal...');
            modal.classList.add('active');
            console.log('Modal classes after add:', modal.classList.toString());

            // Setup Close/Cancel handlers (once)
            this.setupModalHandlers(modal);
            console.log('Modal should now be visible!');
        } catch (err) {
            console.error('Error populating modal:', err);
            alert('Error opening edit modal: ' + err.message);
        }
    }

    setupModalHandlers(modal) {
        if (this.modalHandlersSetup) return;

        const closeBtn = document.getElementById('edit-user-close');
        const cancelBtn = document.getElementById('edit-user-cancel');
        const saveBtn = document.getElementById('edit-user-save');

        const closeModal = () => modal.classList.remove('active');

        closeBtn.onclick = closeModal;
        cancelBtn.onclick = closeModal;

        const unlinkBtn = document.getElementById('edit-user-unlink-sso');
        if (unlinkBtn) {
            unlinkBtn.onclick = async () => {
                const userId = Number(document.getElementById('edit-user-id').value);
                const user = this.users.find(u => u.id === userId);
                if (!user?.oidcId) return;
                const reconnect = user.email
                    ? `The next single sign-on with the verified email address ${user.email} will be connected to this account.`
                    : 'This account has no email address, so single sign-on cannot connect to it again.';
                if (!confirm(`Remove the single sign-on link from "${user.username}"?\n\n${reconnect}\n\nUse this only when the identity provider has issued a new identity for this person.`)) {
                    return;
                }
                try {
                    await API.users.unlinkSso(userId);
                    closeModal();
                    this.loadUsers();
                } catch (err) {
                    alert('Error removing the single sign-on link: ' + err.message);
                }
            };
        }

        // Click outside to close
        modal.onclick = (e) => {
            if (e.target === modal) closeModal();
        };

        // Save Handler
        saveBtn.onclick = async () => {
            const userId = document.getElementById('edit-user-id').value;
            const updates = {
                username: document.getElementById('edit-username').value,
                role: document.getElementById('edit-role').value
            };

            const newPassword = document.getElementById('edit-password').value;
            if (newPassword && !document.getElementById('edit-password').disabled) {
                updates.password = newPassword;
            }

            try {
                await API.users.update(userId, updates);
                // alert('User updated successfully!'); // Optional: Replace with toast?
                closeModal();
                this.loadUsers();
            } catch (err) {
                alert('Error updating user: ' + err.message);
            }
        };

        const endSessionsBtn = document.getElementById('edit-user-end-sessions');
        if (endSessionsBtn) endSessionsBtn.onclick = () => this.endUserSessions(endSessionsBtn);

        this.modalHandlersSetup = true;
    }

    async endUserSessions(button) {
        const userId = Number(document.getElementById('edit-user-id').value);
        const user = this.users.find(u => u.id === userId);
        if (!user) return;
        const self = userId === this.app.currentUser?.id;
        const message = self
            ? `Sign out your account "${user.username}" on every other device? This browser stays signed in.`
            : `Sign out "${user.username}" on every device? They will need to sign in again.`;
        if (!confirm(message)) return;

        const status = document.getElementById('edit-user-sessions-status');
        button.disabled = true;
        try {
            await API.users.endSessions(userId);
            if (status) {
                status.textContent = self
                    ? 'Every other device of this account is signed out.'
                    : 'This account is now signed out on every device.';
            }
        } catch (err) {
            if (status) status.textContent = `Could not sign out the account: ${err.message}`;
        } finally {
            button.disabled = false;
        }
    }


    async deleteUser(userId, username) {
        if (!confirm(`Are you sure you want to delete user "${username}"?`)) {
            return;
        }

        try {
            await API.users.delete(userId);
            this.loadUsers();
        } catch (err) {
            alert('Error deleting user: ' + err.message);
        }
    }

    isViewer() {
        return this.app.currentUser?.role === 'viewer';
    }

    configureRoleVisibility() {
        const viewer = this.isViewer();
        this.tabs.forEach(tab => {
            const visible = !viewer || tab.dataset.tab === 'preferences';
            tab.classList.toggle('hidden', !visible);
            tab.setAttribute('aria-hidden', String(!visible));
        });

        const isAdmin = !viewer && this.app.currentUser?.role === 'admin';
        for (const id of ['users-tab', 'logs-tab']) {
            const tab = document.getElementById(id);
            if (tab) tab.style.display = isAdmin ? 'block' : 'none';
        }
    }

    switchTab(tabName) {
        if (this.isViewer() && tabName !== 'preferences') tabName = 'preferences';
        this.diagnosticsPanel.hide();
        this.authLogPanel.hide();
        this.tabs.forEach(t => t.classList.toggle('active', t.dataset.tab === tabName));
        this.tabContents.forEach(c => c.classList.toggle('active', c.id === `tab-${tabName}`));
        // Keep the active tab visible when the tab row is wider than the screen.
        [...this.tabs].find(t => t.dataset.tab === tabName)
            ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });

        if (tabName === 'diagnostics' && this.isVisible) {
            this.diagnosticsPanel.show();
        }

        if (tabName === 'logs' && this.isVisible) {
            this.authLogPanel.show();
        }

        // Load content browser when switching to that tab
        if (tabName === 'content') {
            this.app.sourceManager.loadContentSources();
        }

        // Load users when switching to users tab
        if (tabName === 'users') {
            this.loadUsersTab();
        }

        if (tabName === 'about') {
            this.loadAboutInformation();
        }

        if (tabName === 'preferences') {
            this.loadLiveTvPreferences();
            this.loadSubtitlePreferences();
        }

        // Load hardware info when switching to transcode tab
        if (tabName === 'transcode') {
            this.loadHardwareInfo();
        }
    }

    async show() {
        this.isVisible = true;
        const visibilityGeneration = ++this.visibilityGeneration;
        this.cancelSyncStatusRequest();

        this.configureRoleVisibility();
        if (this.isViewer()) {
            // Global source, playback, interface, transcoding, and user
            // controls remain administrator-only. Viewer accounts can still
            // manage the preferences stored on their own account.
            this.switchTab('preferences');
            return;
        }

        if (document.getElementById('tab-diagnostics')?.classList.contains('active')) {
            this.diagnosticsPanel.show();
        }
        if (document.getElementById('tab-logs')?.classList.contains('active')) {
            this.authLogPanel.show();
        }
        // The users tab depends on the signed-in account's own security state,
        // which can change on the Account page while Settings stays on this tab.
        if (document.getElementById('tab-users')?.classList.contains('active')) {
            this.loadUsersTab();
        }

        // Load sources when page is shown
        await this.app.sourceManager.loadSources();
        if (!this.isVisible || visibilityGeneration !== this.visibilityGeneration) return;
        this.renderInterfaceSettings(this.app.navigationSettings);
        this.loadLiveTvPreferences();
        this.loadSubtitlePreferences();

        // Refresh ALL player settings from server
        if (this.app.player?.settings) {
            const s = this.app.player.settings;

            // Player settings
            const arrowKeysToggle = document.getElementById('setting-arrow-keys');
            const overlayDurationInput = document.getElementById('setting-overlay-duration');
            const defaultVolumeSlider = document.getElementById('setting-default-volume');
            const volumeValueDisplay = document.getElementById('volume-value');
            const rememberVolumeToggle = document.getElementById('setting-remember-volume');
            const autoPlayNextToggle = document.getElementById('setting-autoplay-next');
            const forceProxyToggle = document.getElementById('setting-force-proxy');
            const forceTranscodeToggle = document.getElementById('setting-force-transcode');
            const forceRemuxToggle = document.getElementById('setting-force-remux');
            const autoTranscodeToggle = document.getElementById('setting-auto-transcode');
            const epgRefreshSelect = document.getElementById('epg-refresh-interval');
            const streamFormatSelect = document.getElementById('setting-stream-format');

            if (arrowKeysToggle) arrowKeysToggle.checked = s.arrowKeysChangeChannel;
            if (overlayDurationInput) overlayDurationInput.value = s.overlayDuration;
            if (defaultVolumeSlider) defaultVolumeSlider.value = s.defaultVolume;
            if (volumeValueDisplay) volumeValueDisplay.textContent = s.defaultVolume + '%';
            if (rememberVolumeToggle) rememberVolumeToggle.checked = s.rememberVolume;
            if (autoPlayNextToggle) autoPlayNextToggle.checked = s.autoPlayNextEpisode;
            if (forceProxyToggle) forceProxyToggle.checked = s.forceProxy || false;
            if (forceTranscodeToggle) forceTranscodeToggle.checked = s.forceTranscode || false;
            if (forceRemuxToggle) forceRemuxToggle.checked = s.forceRemux || false;
            if (autoTranscodeToggle) autoTranscodeToggle.checked = s.autoTranscode || false;
            this.showSavedRefreshInterval(epgRefreshSelect, s.epgRefreshInterval);
            if (streamFormatSelect) streamFormatSelect.value = s.streamFormat || 'm3u8';

            // User-Agent settings
            const userAgentSelect = document.getElementById('setting-user-agent');
            const userAgentCustomInput = document.getElementById('setting-user-agent-custom');
            const customUaContainer = document.getElementById('custom-user-agent-container');
            if (userAgentSelect) {
                userAgentSelect.value = s.userAgentPreset || 'chrome';
                if (customUaContainer) {
                    customUaContainer.style.display = userAgentSelect.value === 'custom' ? 'flex' : 'none';
                }
            }
            if (userAgentCustomInput) userAgentCustomInput.value = s.userAgentCustom || '';
        }

        // Update EPG last refreshed display
        this.updateEpgLastRefreshed();
    }

    /**
     * Update the EPG last refreshed display
     */
    async updateEpgLastRefreshed() {
        const display = document.getElementById('epg-last-refreshed');
        if (!display || !this.isVisible) return;

        this.cancelSyncStatusRequest();
        const controller = new AbortController();
        this.syncStatusRequest = controller;

        try {
            // Fetch last sync time from server
            const response = await fetch(NodeCastUrl.resolve('/api/settings/sync-status'), {
                signal: controller.signal
            });
            if (!response.ok) throw new Error('Failed to fetch sync status');
            const data = await response.json();
            if (!this.isVisible || this.syncStatusRequest !== controller) return;

            if (data.lastSyncTime) {
                const lastRefreshTime = new Date(data.lastSyncTime);

                // Format as relative time or absolute
                const now = new Date();
                const diffMs = now - lastRefreshTime;
                const diffMins = Math.floor(diffMs / 60000);
                const diffHours = Math.floor(diffMins / 60);

                let text;
                if (diffMins < 1) {
                    text = 'Just now';
                } else if (diffMins < 60) {
                    text = `${diffMins} minute${diffMins === 1 ? '' : 's'} ago`;
                } else if (diffHours < 24) {
                    text = `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
                } else {
                    // Use absolute time for older refreshes
                    text = lastRefreshTime.toLocaleString();
                }

                display.textContent = text;
                display.title = lastRefreshTime.toLocaleString(); // Full timestamp on hover
            } else {
                display.textContent = 'Never';
                display.title = 'Sync has not run yet since server started';
            }
        } catch (err) {
            // Leaving Settings intentionally cancels this request. Some browsers
            // report an AbortError while others surface a generic fetch failure,
            // so lifecycle state is the authoritative signal. Genuine failures
            // from the active request still use the fallback state below.
            if (controller.signal.aborted
                || !this.isVisible
                || this.syncStatusRequest !== controller
                || !display.isConnected) return;
            console.error('Error fetching sync status:', err);
            display.textContent = 'Unknown';
            display.title = 'Could not fetch sync status';
        } finally {
            if (this.syncStatusRequest === controller) {
                this.syncStatusRequest = null;
            }
        }
    }

    cancelSyncStatusRequest() {
        if (!this.syncStatusRequest) return;
        this.syncStatusRequest.abort();
        this.syncStatusRequest = null;
    }

    hide() {
        this.isVisible = false;
        this.visibilityGeneration += 1;
        this.cancelSyncStatusRequest();
        this.diagnosticsPanel.hide();
        this.authLogPanel.hide();
    }
}

window.SettingsPage = SettingsPage;
