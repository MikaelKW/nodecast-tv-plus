/**
 * Watch Page Controller
 * Handles VOD (Movies/Series) playback with streaming service-style UI
 */

class WatchPage {
    constructor(app) {
        this.app = app;

        // Video elements
        this.video = document.getElementById('watch-video');
        this.overlay = document.getElementById('watch-overlay');

        // iOS: ensure inline playback (not fullscreen by default)
        if (this.video) {
            this.video.setAttribute('playsinline', '');
            this.video.setAttribute('webkit-playsinline', '');
        }

        // Top bar
        this.backBtn = document.getElementById('watch-back-btn');
        this.titleEl = document.getElementById('watch-title');
        this.subtitleEl = document.getElementById('watch-subtitle');

        // Controls
        this.centerPlayBtn = document.getElementById('watch-center-play');
        this.playPauseBtn = document.getElementById('watch-play-pause');
        this.skipBackBtn = document.getElementById('watch-skip-back');
        this.skipFwdBtn = document.getElementById('watch-skip-fwd');
        this.muteBtn = document.getElementById('watch-mute');
        this.volumeSlider = document.getElementById('watch-volume');
        this.fullscreenBtn = document.getElementById('watch-fullscreen');
        this.progressSlider = document.getElementById('watch-progress');
        this.timeCurrent = document.getElementById('watch-time-current');
        this.timeTotal = document.getElementById('watch-time-total');
        this.scrollHint = document.getElementById('watch-scroll-hint');
        this.loadingSpinner = document.getElementById('watch-loading');
        this.nativeVideoFullscreen = false;

        // Next episode
        this.nextEpisodePanel = document.getElementById('watch-next-episode');
        this.nextEpisodeTitle = document.getElementById('next-episode-title');
        this.nextCountdown = document.getElementById('next-countdown');
        this.nextPlayNowBtn = document.getElementById('next-play-now');
        this.nextCancelBtn = document.getElementById('next-cancel');

        // Details section
        this.posterEl = document.getElementById('watch-poster');
        this.contentTitleEl = document.getElementById('watch-content-title');
        this.yearEl = document.getElementById('watch-year');
        this.ratingEl = document.getElementById('watch-rating');
        this.durationEl = document.getElementById('watch-duration');
        this.descriptionEl = document.getElementById('watch-description');
        this.playBtn = document.getElementById('watch-play-btn');
        this.playBtnText = document.getElementById('watch-play-btn-text');
        this.favoriteBtn = document.getElementById('watch-favorite-btn');
        this.liveBtn = document.getElementById('watch-live-btn');

        // Recommended / Episodes
        this.recommendedSection = document.getElementById('watch-recommended');
        this.recommendedGrid = document.getElementById('watch-recommended-grid');
        this.episodesSection = document.getElementById('watch-episodes');
        this.seasonsContainer = document.getElementById('watch-seasons');

        // Captions
        this.captionsBtn = document.getElementById('watch-captions-btn');
        this.captionsMenu = document.getElementById('watch-captions-menu');
        this.captionsList = document.getElementById('watch-captions-list');
        this.audioList = document.getElementById('watch-audio-list');
        this.subtitleOverlay = document.getElementById('watch-subtitle-overlay');
        this.subtitleStack = document.getElementById('watch-subtitle-stack');

        // Transcode Status
        this.transcodeStatusEx = document.getElementById('watch-transcode-status');
        this.qualityBadgeEl = document.getElementById('watch-quality-badge');
        this.qualityBtn = document.getElementById('watch-quality-btn');
        this.qualityMenu = document.getElementById('watch-quality-menu');

        // State
        this.hls = null;
        this._diagnosticPlayId = 0;
        this.browserPlaybackAttempt = null;
        this.browserPlaybackRenewalTimer = null;
        this.hlsRecoveryTimer = null;
        this.hlsRecoveryCount = 0;
        this.sourceUrl = null;
        this.playbackQuality = 'auto';
        this.qualityChanging = false;
        this.qualityCapWarning = null;
        this.qualityCapPending = false;
        this.settings = {};
        this.content = null;
        this.contentType = null; // 'movie' or 'series'
        this.seriesInfo = null;
        this.currentSeason = null;
        this.currentEpisode = null;
        this.isFavorite = false;
        this.returnPage = null;
        this.captionsMenuOpen = false;
        this.availableAudioTracks = [];
        this.availableSubtitleTracks = [];
        this.subtitleStreamUrl = null;
        this.probeSubtitleCues = new WeakMap();
        this.probeSubtitleWindows = new WeakMap();
        this.probeSubtitleLoads = new WeakMap();
        this.probeSubtitleRenderedCues = new WeakMap();
        this.probeSubtitleRenderedOffsets = new WeakMap();
        this.subtitleLoadControllers = new Set();
        this.selectedSubtitleStreamIndex = null;
        this.subtitlePreferenceApplied = false;
        this.subtitleSelectionExplicit = false;
        this.subtitleRestoreTimers = [];
        this.subtitleWindowDuration = 60;
        this.subtitleWindowStep = 50;
        this.subtitleWindowLookBehind = 10;
        this.subtitleLoadingEnabled = false;
        this.subtitleMediaTimeOffset = 0;
        this.subtitleMediaTimeOffsetResolved = false;
        this.activeSubtitleTrack = null;
        this.subtitleOverlaySignature = '';
        this.nativeSubtitleContexts = new Set();
        this.subtitleCueChangeHandler = () => this.renderSubtitleOverlay();
        this.audioTrackMode = 'none';
        this.selectedAudioTrackIndex = null;
        this.selectedHlsAudioTrack = -1;
        this.audioSelectionExplicit = false;
        this.audioTrackChanging = false;
        // Server-side seeked transcode sessions start their media timeline at
        // zero. Keep the original content position separately so the controls
        // and watch history continue to show the real movie/episode time.
        this.playbackTimeOffset = 0;
        // A transcode playlist grows as FFmpeg generates segments. Keep the
        // original VOD duration separately so the scrubber never treats that
        // temporary playlist length as the full movie or episode.
        this.sourceDuration = 0;
        // Catch-up plays a provider recording requested from a given start
        // time. The stream's position 0 lies this many seconds into the
        // programme; seeking requests a new stream instead of reading
        // through the old one.
        this.catchup = null;
        this.catchupStreamOffset = 0;
        // Whether the viewer wants playback running while a reload replaces
        // the stream. The teardown pauses the media element, which is not the
        // viewer's choice; null means the element's own state applies.
        this.playingIntent = null;
        // Transcode session deletions still waiting for the server, and
        // whether the loaded stream's session is already being deleted.
        this.pendingSessionTeardowns = new Set();
        this.pendingSessionStarts = new Set();
        this.sessionRetired = false;
        this.currentTranscodeOptions = null;
        this.seekChanging = false;
        this.progressScrubbing = false;
        this.pendingSeekProgress = null;

        // Overlay timer
        this.overlayTimeout = null;
        this.overlayVisible = true;

        // Next episode
        this.nextEpisodeTimeout = null;
        this.nextEpisodeCountdown = 10;
        this.nextEpisodeInterval = null;
        this.nextEpisodeShowing = false;
        this.nextEpisodeDismissed = false;

        // Watch history
        this.historyInterval = null;

        this.init();
    }

    init() {
        // iOS Safari: detect and compensate for floating bottom toolbar
        const updateIosUiBottom = () => {
            let uiBottom = 0;
            if (window.visualViewport) {
                const vv = window.visualViewport;
                uiBottom = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
            }
            document.documentElement.style.setProperty('--ios-ui-bottom', uiBottom + 'px');
        };

        updateIosUiBottom();

        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', updateIosUiBottom);
            window.visualViewport.addEventListener('scroll', updateIosUiBottom);
        } else {
            window.addEventListener('resize', updateIosUiBottom);
        }

        // Apply safe area + iOS toolbar padding to overlay
        if (this.overlay) {
            this.overlay.style.paddingBottom = 'calc(env(safe-area-inset-bottom, 0px) + var(--ios-ui-bottom, 0px) + 12px)';
        }

        // Back button
        this.backBtn?.addEventListener('click', () => this.goBack());

        // Play/Pause
        this.centerPlayBtn?.addEventListener('click', () => this.togglePlay());
        this.playPauseBtn?.addEventListener('click', () => this.togglePlay());
        this.video?.addEventListener('click', () => this.togglePlay());

        // Skip buttons
        this.skipBackBtn?.addEventListener('click', () => void this.skip(-10));
        this.skipFwdBtn?.addEventListener('click', () => void this.skip(10));

        // Volume
        this.muteBtn?.addEventListener('click', () => this.toggleMute());
        this.volumeSlider?.addEventListener('input', (e) => this.setVolume(e.target.value));

        // Fullscreen
        this.fullscreenBtn?.addEventListener('click', () => this.toggleFullscreen());
        const handleFullscreenChange = () => {
            this.updateScrollHintVisibility();
            this.updateSubtitleOverlayGeometry();
            this.renderSubtitleOverlay();
        };
        document.addEventListener('fullscreenchange', handleFullscreenChange);
        document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
        this.video?.addEventListener('webkitbeginfullscreen', () => {
            this.nativeVideoFullscreen = true;
            this.setNativeSubtitleContext('ios-fullscreen', true);
            this.updateScrollHintVisibility();
        });
        this.video?.addEventListener('webkitendfullscreen', () => {
            this.nativeVideoFullscreen = false;
            this.setNativeSubtitleContext('ios-fullscreen', false);
            this.updateScrollHintVisibility();
        });
        this.video?.addEventListener('enterpictureinpicture', () => {
            this.setNativeSubtitleContext('picture-in-picture', true);
        });
        this.video?.addEventListener('leavepictureinpicture', () => {
            this.setNativeSubtitleContext('picture-in-picture', false);
        });
        this.video?.addEventListener('webkitpresentationmodechanged', () => {
            this.setNativeSubtitleContext(
                'picture-in-picture',
                this.video.webkitPresentationMode === 'picture-in-picture'
            );
        });
        window.addEventListener('resize', () => this.updateSubtitleOverlayGeometry());

        // Picture-in-Picture
        const pipBtn = document.getElementById('watch-pip');
        pipBtn?.addEventListener('click', () => this.togglePictureInPicture());

        // Overflow Menu
        const overflowBtn = document.getElementById('watch-overflow');
        const overflowMenu = document.getElementById('watch-overflow-menu');

        overflowBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            overflowMenu?.classList.toggle('hidden');
        });

        // Copy Stream URL
        const copyUrlBtn = document.getElementById('watch-copy-url');
        copyUrlBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.copyStreamUrl();
            overflowMenu?.classList.add('hidden');
        });

        // Close overflow menu when clicking outside
        document.addEventListener('click', (e) => {
            if (overflowMenu && !overflowMenu.classList.contains('hidden') &&
                !overflowMenu.contains(e.target) && e.target !== overflowBtn) {
                overflowMenu.classList.add('hidden');
            }
        });

        // Progress bar
        this.progressSlider?.addEventListener('input', (e) => this.previewSeek(e.target.value));
        this.progressSlider?.addEventListener('change', (e) => {
            void this.seek(e.target.value);
        });

        // Video events
        this.video?.addEventListener('timeupdate', () => {
            this.updateProgress();
            this.ensureSelectedSubtitleWindow();
            this.renderSubtitleOverlay();
        });
        this.video?.addEventListener('seeking', () => this.ensureSelectedSubtitleWindow({ prioritize: true }));
        this.video?.addEventListener('loadedmetadata', () => {
            this.sessionRetired = false;
            this.onMetadataLoaded();
            this.updateSubtitleOverlayGeometry();
            this.scheduleSelectedSubtitleRestore();
        });
        this.video?.addEventListener('play', () => {
            this.onPlay();
            this.scheduleSelectedSubtitleRestore();
        });
        this.video?.addEventListener('playing', () => {
            this.playingIntent = null;
            this.recordBrowserPlaybackStarted(this._diagnosticPlayId);
        });
        this.video?.addEventListener('seeked', () => this.scheduleSelectedSubtitleRestore());
        this.video?.addEventListener('pause', () => {
            // Teardown for a reload pauses an element whose source is already
            // removed; a pause of a loaded stream is the viewer's.
            if (this.video.currentSrc) this.playingIntent = null;
            this.onPause();
        });
        this.video?.addEventListener('ended', () => this.onEnded());
        this.video?.addEventListener('error', (e) => {
            this.onError(e);
            this.reportBrowserPlaybackEvent('browser_playback_failed', 'media_error', this._diagnosticPlayId);
        });
        this.video?.addEventListener('waiting', () => this.showLoading());
        this.video?.addEventListener('canplay', () => {
            this.hideLoading();
            this.scheduleSelectedSubtitleRestore();
        });
        window.addEventListener('pagehide', () => this.finishBrowserPlayback('page_closed'));

        // Overlay auto-hide + click to toggle play
        const watchSection = document.querySelector('.watch-video-section');
        watchSection?.addEventListener('mousemove', () => this.showOverlay());
        watchSection?.addEventListener('touchstart', () => this.showOverlay());
        watchSection?.addEventListener('click', (e) => {
            this.showOverlay();
            // Only toggle play if clicking on video area (not controls)
            if (e.target === this.video || e.target === watchSection ||
                e.target.classList.contains('watch-overlay') || e.target === this.overlay) {
                this.togglePlay();
            }
        });

        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => this.handleKeyboard(e));

        // Details section buttons
        this.playBtn?.addEventListener('click', () => this.scrollToVideo());
        this.favoriteBtn?.addEventListener('click', () => this.toggleFavorite());
        this.liveBtn?.addEventListener('click', () => this.watchCatchupChannelLive());

        // Next episode buttons
        this.nextPlayNowBtn?.addEventListener('click', () => this.playNextEpisode());
        this.nextCancelBtn?.addEventListener('click', () => this.cancelNextEpisode());

        // Captions toggle
        this.captionsBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleCaptionsMenu();
        });

        this.qualityBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = this.qualityBtn?.getAttribute('aria-expanded') !== 'true';
            this.qualityMenu?.classList.toggle('hidden', !willOpen);
            this.qualityBtn?.setAttribute('aria-expanded', String(Boolean(willOpen)));
        });
        this.qualityMenu?.querySelectorAll('.quality-option').forEach(option => {
            option.addEventListener('click', async (e) => {
                e.stopPropagation();
                await this.changePlaybackQuality(option.dataset.quality);
            });
        });

        // Close captions menu when clicking outside
        document.addEventListener('click', (e) => {
            if (this.captionsMenuOpen && !this.captionsMenu?.contains(e.target) && e.target !== this.captionsBtn) {
                this.closeCaptionsMenu();
            }
            if (this.qualityMenu && !this.qualityMenu.classList.contains('hidden') &&
                !this.qualityMenu.contains(e.target) && e.target !== this.qualityBtn) {
                this.closeQualityMenu();
            }
        });

        // Hide the hint after scrolling or while either the web player
        // container or iOS native video player is fullscreen.
        const watchPage = document.getElementById('page-watch');
        watchPage?.addEventListener('scroll', () => this.updateScrollHintVisibility());
        this.updateScrollHintVisibility();
    }

    updateScrollHintVisibility() {
        if (!this.scrollHint) return;

        const watchPage = document.getElementById('page-watch');
        const watchSection = document.querySelector('.watch-video-section');
        const fullscreenElement = document.fullscreenElement || document.webkitFullscreenElement;
        const webPlayerFullscreen = Boolean(fullscreenElement && watchSection && (
            fullscreenElement === watchSection || watchSection.contains(fullscreenElement)
        ));
        const pageScrolled = (watchPage?.scrollTop || 0) > 50;

        this.scrollHint.classList.toggle(
            'hidden',
            pageScrolled || webPlayerFullscreen || this.nativeVideoFullscreen
        );
    }

    /**
     * Main entry point - play content
     * @param {Object} content - Movie or episode info
     * @param {string} streamUrl - Stream URL
     */
    async play(content, streamUrl, { autoPlay = true, selections = null, navigate = true } = {}) {
        // The paused start belongs to this request: a superseded request
        // finishing later must not clear it for the one that replaced it.
        const playRequest = (this._playRequestId || 0) + 1;
        this._playRequestId = playRequest;
        this.startPaused = !autoPlay;
        this.playingIntent = Boolean(autoPlay);
        this.resetMediaTracks();
        // A catch-up seek continues the same programme: the audio track,
        // subtitles and quality limit the viewer chose stay in effect.
        if (selections) {
            this.selectedAudioTrackIndex = selections.audioTrackIndex;
            this.audioSelectionExplicit = selections.audioSelectionExplicit;
            this.selectedSubtitleStreamIndex = selections.subtitleStreamIndex;
            this.subtitleSelectionExplicit = selections.subtitleSelectionExplicit;
            this.subtitlePreferenceApplied = selections.subtitlePreferenceApplied;
        }
        this.playbackTimeOffset = 0;
        this.sourceDuration = 0;
        this.resetDurationDisplay();
        this.currentTranscodeOptions = null;
        this.content = content;
        this.contentType = content.type;
        this.seriesInfo = content.seriesInfo || null;
        this.currentSeason = content.currentSeason || null;
        this.currentEpisode = content.currentEpisode || null;
        this.resumeTime = content.resumeTime || 0;
        this.pendingSeekProgress = null;
        this.containerExtension = content.containerExtension || 'mp4';
        this.catchup = content.type === 'catchup' ? content.catchup : null;
        this.catchupStreamOffset = this.catchup ? Number(content.catchupStreamOffset) || 0 : 0;
        this.returnPage = content.returnPage
            || (content.type === 'movie' ? 'movies' : content.type === 'catchup' ? 'guide' : 'series');
        this.favoriteBtn?.classList.toggle('hidden', Boolean(this.catchup));
        this.liveBtn?.classList.toggle('hidden', !this.catchup);
        this.sourceUrl = streamUrl;
        this.playbackQuality = selections?.playbackQuality || 'auto';
        this.updateQualityMenu();

        // Stop any Live TV playback before starting movie/series
        this.app?.player?.stop?.();

        // Reset state
        this.cancelNextEpisode();
        this.nextEpisodeDismissed = false;

        // Navigate to watch page
        if (navigate) this.app.navigateTo('watch', true);

        // Scroll to top
        document.getElementById('page-watch')?.scrollTo(0, 0);
        this.updateScrollHintVisibility();

        // Update title bar
        this.titleEl.textContent = content.title || '';
        this.subtitleEl.textContent = content.subtitle || '';

        // Load video. A second selection may replace this request while its
        // settings, probe, or managed session is still loading.
        try {
            await this.loadVideo(streamUrl, { keepSelectedAudio: Boolean(selections) });
        } catch (error) {
            if (error?.name === 'AbortError') return;
            throw error;
        } finally {
            // Only the initial start honours the request; later reloads such
            // as quality changes start playing as usual.
            if (this._playRequestId === playRequest) this.startPaused = false;
        }
        if (this.content !== content || this.sourceUrl !== streamUrl) return;
        this.subtitleLoadingEnabled = true;

        // Show Now Playing indicator in navbar
        this.showNowPlaying(content.title);

        // Populate details section
        this.renderDetails();

        // Catch-up has no recommendations, episodes, favorites or history.
        if (this.catchup) {
            this.recommendedSection?.classList.add('hidden');
            this.episodesSection?.classList.add('hidden');
            this.showOverlay();
            return;
        }

        // Load recommended (movies) or episodes (series)
        if (content.type === 'movie') {
            this.episodesSection?.classList.add('hidden');
            this.recommendedSection?.classList.remove('hidden');
            await this.loadRecommended(content.sourceId, content.categoryId);
        } else {
            this.recommendedSection?.classList.add('hidden');
            this.episodesSection?.classList.remove('hidden');
            this.renderEpisodes();
        }

        // Check favorite status
        await this.checkFavorite();
        // Show overlay initially
        this.showOverlay();

        // Start watch history tracking
        this.startHistoryTracking();
    }

    /**
     * Show Now Playing indicator in navbar
     */
    showNowPlaying(title) {
        const indicator = document.getElementById('now-playing-indicator');
        const textEl = document.getElementById('now-playing-text');
        if (indicator && textEl) {
            textEl.textContent = title || 'Now Playing';
            indicator.classList.remove('hidden');
        }
    }

    /**
     * Hide Now Playing indicator in navbar
     */
    hideNowPlaying() {
        const indicator = document.getElementById('now-playing-indicator');
        if (indicator) {
            indicator.classList.add('hidden');
        }
    }

    // Best-effort diagnostics only. Provider URLs, content details, and raw
    // browser errors are never sent. Playback never waits for these requests.
    reportBrowserPlaybackPath(reason, playId = this._diagnosticPlayId) {
        if (this._diagnosticPlayId !== playId) return;
        this.finishBrowserPlayback('browser_replaced');
        const attempt = { playId, tracePromise: null, queue: Promise.resolve(), started: false, closed: false };
        this.browserPlaybackAttempt = attempt;
        try {
            attempt.tracePromise = fetch(NodeCastUrl.resolve('/api/diagnostics/playback-path'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason })
            }).then(response => response.ok ? response.json() : null)
                .then(data => typeof data?.traceId === 'string' ? data.traceId : null)
                .catch(() => null);
        } catch {
            attempt.tracePromise = Promise.resolve(null);
        }
    }

    linkManagedPlaybackTrace(traceId, playId = this._diagnosticPlayId) {
        if (this._diagnosticPlayId !== playId || typeof traceId !== 'string') return;
        this.finishBrowserPlayback('browser_replaced');
        this.browserPlaybackAttempt = {
            playId, tracePromise: Promise.resolve(traceId), queue: Promise.resolve(),
            started: false, closed: false
        };
    }

    reportBrowserPlaybackEvent(event, reason, playId = this._diagnosticPlayId) {
        const attempt = this.browserPlaybackAttempt;
        if (!attempt || attempt.closed || attempt.playId !== playId || this._diagnosticPlayId !== playId) return;
        attempt.queue = attempt.queue.then(async () => {
            const traceId = await attempt.tracePromise;
            if (!traceId) return;
            await fetch(NodeCastUrl.resolve(`/api/diagnostics/playback/${encodeURIComponent(traceId)}/events`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ event, reason }),
                keepalive: reason === 'page_closed'
            });
        }).catch(() => {});
    }

    recordBrowserPlaybackStarted(playId) {
        const attempt = this.browserPlaybackAttempt;
        if (!attempt || attempt.started || attempt.playId !== playId || this._diagnosticPlayId !== playId) return;
        attempt.started = true;
        this.reportBrowserPlaybackEvent('browser_playback_started', 'media_playing', playId);
        this.startBrowserPlaybackRenewal(playId);
    }

    reportBrowserPlaybackFailure(error, playId = this._diagnosticPlayId) {
        if (error?.name === 'AbortError') return;
        this.reportBrowserPlaybackEvent('browser_playback_failed',
            error?.name === 'NotAllowedError' ? 'start_blocked' : 'start_failed', playId);
    }

    startBrowserPlaybackRenewal(playId) {
        this.stopBrowserPlaybackRenewal();
        this.browserPlaybackRenewalTimer = setInterval(() => {
            const attempt = this.browserPlaybackAttempt;
            if (!attempt || attempt.closed || !attempt.started || attempt.playId !== playId || this._diagnosticPlayId !== playId) {
                this.stopBrowserPlaybackRenewal();
                return;
            }
            attempt.queue = attempt.queue.then(async () => {
                const traceId = await attempt.tracePromise;
                if (!traceId) return;
                await fetch(NodeCastUrl.resolve(`/api/diagnostics/playback/${encodeURIComponent(traceId)}/renew`), {
                    method: 'POST'
                });
            }).catch(() => {});
        }, 10 * 60 * 1000);
    }

    stopBrowserPlaybackRenewal() {
        clearInterval(this.browserPlaybackRenewalTimer);
        this.browserPlaybackRenewalTimer = null;
    }

    finishBrowserPlayback(reason = 'browser_stopped') {
        const attempt = this.browserPlaybackAttempt;
        if (!attempt || attempt.closed) return;
        this.stopBrowserPlaybackRenewal();
        this.reportBrowserPlaybackEvent('browser_playback_stopped', reason, attempt.playId);
        attempt.closed = true;
        this.browserPlaybackAttempt = null;
    }

    createPlaybackAbortError() {
        const error = new Error('Playback request was replaced');
        error.name = 'AbortError';
        return error;
    }

    assertPlaybackRequestCurrent(playId) {
        if (this._diagnosticPlayId !== playId) {
            throw this.createPlaybackAbortError();
        }
    }

    async probePlayback(url, userAgent, playId) {
        this.assertPlaybackRequestCurrent(playId);
        this.playbackProbeController?.abort();
        const controller = new AbortController();
        this.playbackProbeController = controller;
        try {
            const response = await fetch(NodeCastUrl.resolve(`/api/probe?url=${encodeURIComponent(url)}&ua=${encodeURIComponent(userAgent || '')}`), {
                signal: controller.signal
            });
            this.assertPlaybackRequestCurrent(playId);
            if (!response.ok) throw new Error(`Probe request failed (${response.status})`);
            const info = await response.json();
            if (controller.signal.aborted) throw this.createPlaybackAbortError();
            this.assertPlaybackRequestCurrent(playId);
            return info;
        } finally {
            if (this.playbackProbeController === controller) this.playbackProbeController = null;
        }
    }

    /**
     * Start a HLS transcode session
     */
    /**
     * Session start requests still waiting for the server. The server has
     * already connected FFmpeg to the provider when it answers, so releasing
     * the provider stream has to wait for them as well.
     */
    trackSessionStart(attempt) {
        const settled = attempt.then(() => {}, () => {});
        (this.pendingSessionStarts ||= new Set()).add(settled);
        settled.finally(() => this.pendingSessionStarts.delete(settled));
        return attempt;
    }

    startTranscodeSession(url, options = {}, playId = this._diagnosticPlayId) {
        return this.trackSessionStart(this.requestTranscodeSession(url, options, playId));
    }

    async requestTranscodeSession(url, options = {}, playId = this._diagnosticPlayId) {
        try {
            this.assertPlaybackRequestCurrent(playId);
            console.log('[WatchPage] Starting HLS transcode session...', options);
            const seekOffset = Math.max(0, Number(options.seekOffset ?? this.resumeTime) || 0);
            const res = await fetch(NodeCastUrl.resolve('/api/transcode/session'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    url,
                    ...options,
                    seekOffset
                })
            });
            if (!res.ok) throw new Error('Failed to start session');
            const session = await res.json();
            if (this._diagnosticPlayId !== playId) {
                await fetch(NodeCastUrl.resolve(`/api/transcode/${session.sessionId}`), {
                    method: 'DELETE'
                }).catch(() => {});
                throw this.createPlaybackAbortError();
            }
            this.currentSessionId = session.sessionId;
            this.linkManagedPlaybackTrace(session.diagnosticTraceId, playId);
            const mediaStartTime = Number(session.mediaStartTime);
            this.playbackTimeOffset = Number.isFinite(mediaStartTime) && mediaStartTime >= 0
                ? mediaStartTime
                : seekOffset;
            // Stream-copy seeking may generate a short keyframe preroll before
            // the requested source position. Skip that already-buffered portion
            // after metadata loads while retaining its real source clock.
            this.resumeTime = Math.max(0, seekOffset - this.playbackTimeOffset);
            const sessionOptions = { ...options };
            delete sessionOptions.seekOffset;
            this.currentTranscodeOptions = sessionOptions;
            return NodeCastUrl.resolve(session.playlistUrl);
        } catch (err) {
            if (err?.name === 'AbortError') throw err;
            this.assertPlaybackRequestCurrent(playId);
            if (options.maxResolution || options.forceAudioTranscode || Number.isInteger(options.audioStreamIndex)) {
                console.warn('[WatchPage] Selected playback session failed:', err.message);
                throw err;
            }
            console.error('[WatchPage] Session start failed:', err);
            // Fallback to direct transcode if session fails
            return NodeCastUrl.resolve(`/api/transcode?url=${encodeURIComponent(url)}`);
        }
    }

    async startQualityPlayback(url, resolution, streamInfo = null, playId = this._diagnosticPlayId) {
        this.assertPlaybackRequestCurrent(playId);
        const label = PlaybackQuality.getLabel(resolution);
        console.log(`[WatchPage] Applying session quality cap: ${label}`);
        this.updateTranscodeStatus('transcoding', 'Transcoding (Video)');
        const playlistUrl = await this.startTranscodeSession(url, {
            videoMode: 'encode',
            maxResolution: resolution,
            videoCodec: streamInfo?.video,
            audioCodec: streamInfo?.audio,
            audioChannels: streamInfo?.audioChannels,
            videoHeight: Number(streamInfo?.height) || undefined,
            ...this.getSelectedAudioOptions(streamInfo)
        }, playId);
        this.assertPlaybackRequestCurrent(playId);
        this.playHls(playlistUrl, { playId });
        this.setVolumeFromStorage();
    }

    /**
     * Stop and cleanup current transcode session
     */
    async stopTranscodeSession() {
        if (this.currentSessionId) {
            const sessionId = this.currentSessionId;
            this.currentSessionId = null;
            // The loaded stream belongs to this session; it cannot be seeked
            // in place any more once its deletion has started.
            this.sessionRetired = true;
            console.log('[WatchPage] Stopping transcode session:', sessionId);
            const teardown = fetch(NodeCastUrl.resolve(`/api/transcode/${sessionId}`), { method: 'DELETE' })
                .catch(err => console.error('Failed to stop session:', err));
            // Callers that find no session must still be able to wait for
            // one whose deletion another caller started.
            (this.pendingSessionTeardowns ||= new Set()).add(teardown);
            try {
                await teardown;
            } finally {
                this.pendingSessionTeardowns.delete(teardown);
            }
        }
    }

    async updateTranscodeStatus(mode, text) {
        if (!this.transcodeStatusEx) return;

        this.transcodeStatusEx.className = 'transcode-status'; // Reset classes

        if (mode === 'hidden') {
            this.transcodeStatusEx.classList.add('hidden');
            return;
        }

        this.transcodeStatusEx.textContent = text || mode;
        this.transcodeStatusEx.classList.add(mode);

        // Ensure it's visible
        this.transcodeStatusEx.classList.remove('hidden');
    }

    /**
     * Get quality label from video height
     */
    getQualityLabel(height) {
        if (height >= 2160) return '4K';
        if (height >= 1440) return '1440p';
        if (height >= 1080) return '1080p';
        if (height >= 720) return '720p';
        if (height >= 480) return '480p';
        if (height > 0) return `${height}p`;
        return null;
    }

    /**
     * Explain when browser-detected playback exceeds a global cap that the
     * provider prevented the server from checking or enforcing.
     */
    updatePendingQualityCapWarning(height) {
        if (this.playbackQuality !== 'auto' || !this.settings.autoTranscode) return;

        const globalResolution = this.settings.maxResolution || '1080p';
        const globalHeight = PlaybackQuality.getHeight(globalResolution);
        if (!globalHeight || height <= globalHeight) {
            this.qualityCapPending = false;
            return;
        }
        if (!this.qualityCapPending && !this.qualityCapWarning) return;

        const limitLabel = PlaybackQuality.getLabel(globalResolution);
        const originalLabel = this.getQualityLabel(height) || 'original quality';
        this.qualityCapWarning = `${limitLabel} limit unavailable · Playing original at ${originalLabel}`;
        this.qualityCapPending = false;
        this.updateTranscodeStatus('warning', this.qualityCapWarning);
    }

    /**
     * Update quality badge display
     */
    updateQualityBadge() {
        if (!this.qualityBadgeEl) return;

        if (this.currentStreamInfo?.height > 0) {
            this.qualityBadgeEl.textContent = this.getQualityLabel(this.currentStreamInfo.height);
            this.qualityBadgeEl.classList.remove('hidden');
        } else {
            this.qualityBadgeEl.classList.add('hidden');
        }
    }

    closeQualityMenu() {
        this.qualityMenu?.classList.add('hidden');
        this.qualityBtn?.setAttribute('aria-expanded', 'false');
    }

    updateQualityMenu() {
        if (this.qualityBtn) {
            this.qualityBtn.textContent = PlaybackQuality.getLabel(this.playbackQuality);
        }
        this.qualityMenu?.querySelectorAll('.quality-option').forEach(option => {
            option.classList.toggle('active', option.dataset.quality === this.playbackQuality);
        });
    }

    applyAdaptiveQuality(value) {
        if (!this.hls || this.currentSessionId || !Array.isArray(this.hls.levels)) return false;
        if (value === 'auto') {
            this.hls.autoLevelCapping = -1;
            this.hls.currentLevel = -1;
            this.hls.nextLevel = -1;
            return true;
        }

        const level = PlaybackQuality.findAdaptiveLevel(this.hls.levels, value);
        if (level < 0) return false;
        this.hls.autoLevelCapping = level;
        this.hls.currentLevel = -1;
        this.hls.nextLevel = level;
        return true;
    }

    async changePlaybackQuality(value) {
        if (!PlaybackQuality.isValid(value) || value === this.playbackQuality || !this.sourceUrl || this.qualityChanging) {
            this.closeQualityMenu();
            return;
        }

        const previousQuality = this.playbackQuality;
        const operationPlayId = this._diagnosticPlayId;
        const sourceInfo = this.currentStreamInfo ? { ...this.currentStreamInfo } : null;
        const hasActivePlayback = Boolean(this.video?.currentSrc) && this.video.readyState > 0;
        const previousWasDirect = !this.currentSessionId && hasActivePlayback;
        const requestedHeight = PlaybackQuality.getHeight(value);
        const currentHeight = Number(this.currentStreamInfo?.height) || 0;
        const canKeepOriginal = previousWasDirect && (
            value === 'auto' || (currentHeight > 0 && currentHeight <= requestedHeight)
        );
        const canSwitchNatively = this.applyAdaptiveQuality(value) || canKeepOriginal;
        this.playbackQuality = value;
        this.updateQualityMenu();
        this.closeQualityMenu();

        if (canSwitchNatively) {
            this.qualityCapWarning = null;
            const directLabel = this.sourceUrl?.includes('m3u8') ? 'Direct HLS' : 'Direct Play';
            this.updateTranscodeStatus('direct', directLabel);
            return;
        }

        this.qualityChanging = true;
        const resumeAt = this.getCurrentPlaybackTime();
        try {
            this.stopHistoryTracking();
            this.saveProgress();
            await this.stopTranscodeSession();
            this.assertPlaybackRequestCurrent(operationPlayId);
            if (this.hls) {
                this.hls.destroy();
                this.hls = null;
            }
            this.video.pause();
            this.video.removeAttribute('src');
            this.video.load();
            this.currentStreamInfo = null;
            await this.resumeSourceAt(resumeAt);
            this.assertPlaybackRequestCurrent(operationPlayId);
            if (value !== 'auto') {
                await new Promise(resolve => setTimeout(resolve, 900));
                this.assertPlaybackRequestCurrent(operationPlayId);
            }
            await this.loadVideo(this.sourceUrl, {
                skipStop: true,
                skipProbe: value !== 'auto',
                qualitySourceInfo: sourceInfo
            });
        } catch (err) {
            if (err?.name === 'AbortError') return;
            console.warn('[WatchPage] Quality change failed; restoring the previous stream:', err.message);
            this.playbackQuality = previousQuality;
            this.updateQualityMenu();
            const restorePlayId = this._diagnosticPlayId;
            await this.resumeSourceAt(resumeAt);
            await new Promise(resolve => setTimeout(resolve, 900));
            this.assertPlaybackRequestCurrent(restorePlayId);
            await this.loadVideo(this.sourceUrl, {
                skipStop: true,
                skipProbe: previousWasDirect || previousQuality === 'auto',
                qualitySourceInfo: sourceInfo,
                forceDirectFallback: previousWasDirect || previousQuality === 'auto'
            });
            const restoredLabel = previousQuality === 'auto'
                ? 'Auto'
                : `Up to ${PlaybackQuality.getLabel(previousQuality)}`;
            this.updateTranscodeStatus('warning', `${PlaybackQuality.getLabel(value)} unavailable · Restored ${restoredLabel}`);
        } finally {
            this.startHistoryTracking();
            this.qualityChanging = false;
        }
    }

    async loadVideo(url, {
        skipStop = false,
        skipProbe = false,
        qualitySourceInfo = null,
        forceDirectFallback = false,
        keepSelectedAudio = false
    } = {}) {
        // Store the URL for copy functionality
        this.currentUrl = url;
        this.playbackProbeController?.abort();
        // Direct playback uses the media element's native content timeline.
        // A successful transcode session will replace this with its seek offset.
        this.playbackTimeOffset = 0;

        // Stop any existing playback
        if (!skipStop) {
            this.stop({ reload: true });
        } else {
            this.finishBrowserPlayback('browser_replaced');
            this._diagnosticPlayId += 1;
            this.currentTranscodeOptions = null;
            this.seekChanging = false;
            this.progressScrubbing = false;
        }
        const diagnosticPlayId = this._diagnosticPlayId;
        const knownDuration = Number(qualitySourceInfo?.duration);
        this.setSourceDuration(VodDuration.firstValid(
            knownDuration,
            VodDuration.fromContent(this.content)
        ));
        this.qualityCapWarning = null;
        this.qualityCapPending = false;

        // Show loading spinner
        this.showLoading();

        // Get settings for proxy/transcode
        let settings = {};
        try {
            settings = await API.settings.get();
            this.assertPlaybackRequestCurrent(diagnosticPlayId);
        } catch (e) {
            if (e?.name === 'AbortError') throw e;
            this.assertPlaybackRequestCurrent(diagnosticPlayId);
            console.warn('Could not load settings');
        }
        this.settings = settings;

        if (!forceDirectFallback && this.playbackQuality !== 'auto' && qualitySourceInfo) {
            await this.startQualityPlayback(url, this.playbackQuality, qualitySourceInfo, diagnosticPlayId);
            return;
        }

        // Detect stream type
        const looksLikeHls = url.includes('.m3u8') || url.includes('m3u8');
        const isRawTs = url.includes('.ts') && !url.includes('.m3u8');
        const isDirectVideo = url.includes('.mp4') || url.includes('.mkv') || url.includes('.avi');

        // Track selection still needs stream metadata when smart transcoding is
        // disabled. A failed optional probe must never block ordinary playback.
        if (!forceDirectFallback && !settings.autoTranscode && !skipProbe) {
            try {
                const ua = settings.userAgentPreset === 'custom' ? settings.userAgentCustom : settings.userAgentPreset;
                const info = await this.probePlayback(url, ua, diagnosticPlayId);
                this.assertPlaybackRequestCurrent(diagnosticPlayId);
                if (!info.error) {
                    this.currentStreamInfo = info;
                    this.updateQualityBadge();
                    this.applyProbeTracks(info, url);
                    if (keepSelectedAudio && this.hasKeptAudioSelection(info)) {
                        await this.startSelectedAudioPlayback(info, diagnosticPlayId);
                        return;
                    }
                }
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                this.assertPlaybackRequestCurrent(diagnosticPlayId);
                console.warn('[WatchPage] Optional track discovery failed:', error.message);
            }
        }

        // Priority 0: Auto Transcode (Smart) - probe first, then decide
        if (!forceDirectFallback && settings.autoTranscode && !skipProbe) {
            console.log('[WatchPage] Auto Transcode enabled. Probing stream...');
            try {
                const ua = settings.userAgentPreset === 'custom' ? settings.userAgentCustom : settings.userAgentPreset;
                const info = await this.probePlayback(url, ua, diagnosticPlayId);
                this.assertPlaybackRequestCurrent(diagnosticPlayId);
                if (info.error) {
                    throw new Error(info.error);
                }
                console.log(`[WatchPage] Probe result: video=${info.video}, audio=${info.audio}, ${info.width}x${info.height}, compatible=${info.compatible}`);

                // Store early probe info for quality display
                this.currentStreamInfo = info;
                this.updateQualityBadge();
                this.applyProbeTracks(info, url);
                if (keepSelectedAudio && this.hasKeptAudioSelection(info)) {
                    await this.startSelectedAudioPlayback(info, diagnosticPlayId);
                    return;
                }

                const globalResolution = settings.maxResolution || '1080p';
                const globalHeight = PlaybackQuality.getHeight(globalResolution);
                if (this.playbackQuality === 'auto' && globalHeight > 0 && !(info.height > 0)) {
                    this.qualityCapPending = true;
                }
                if (this.playbackQuality === 'auto' && globalHeight > 0 && info.height > globalHeight) {
                    try {
                        await this.startQualityPlayback(url, globalResolution, info, diagnosticPlayId);
                        return;
                    } catch (qualityError) {
                        if (qualityError?.name === 'AbortError') throw qualityError;
                        const label = PlaybackQuality.getLabel(globalResolution);
                        const originalLabel = this.getQualityLabel(info.height) || 'original quality';
                        console.warn(`[WatchPage] ${label} global quality cap unavailable; continuing direct playback:`, qualityError.message);
                        this.qualityCapWarning = `${label} limit unavailable · Playing original at ${originalLabel}`;
                    }
                }

                if (this.playbackQuality !== 'auto') {
                    await this.startQualityPlayback(url, this.playbackQuality, info, diagnosticPlayId);
                    return;
                } else if (info.needsTranscode || settings.upscaleEnabled || settings.forceVideoTranscode) {
                    // Force Video Transcode takes priority over the automatic copy and remux paths.
                    const shouldEncode = settings.upscaleEnabled || settings.forceVideoTranscode;
                    console.log(`[WatchPage] Auto: Using HLS transcode session (${settings.upscaleEnabled ? 'Upscaling' : shouldEncode ? 'Force Video Transcode' : 'Incompatible audio/video'})`);

                    // Heuristic: If video is h264/compat, copy video. Usage: Audio fix. 
                    // BUT: If upscaling or Force Video Transcode is enabled, we MUST encode.
                    const videoMode = (info.video && info.video.includes('h264') && !shouldEncode) ? 'copy' : 'encode';
                    const statusText = videoMode === 'copy' ? 'Transcoding (Audio)' : (settings.upscaleEnabled ? 'Upscaling' : 'Transcoding (Video)');
                    const statusMode = settings.upscaleEnabled ? 'upscaling' : 'transcoding';

                    this.updateTranscodeStatus(statusMode, statusText);
                    const playlistUrl = await this.startTranscodeSession(url, {
                        videoMode,
                        seekOffset: this.resumeTime, // Ensure seekOffset is passed
                        videoCodec: info.video,
                        audioCodec: info.audio,
                        audioChannels: info.audioChannels,
                        videoHeight: info.height,
                        // Sending the probed audio codec enables the server's
                        // smart copy, so keep Force Audio Transcode explicit.
                        ...(settings.forceTranscode ? { forceAudioTranscode: true } : {}),
                        ...this.getSelectedAudioOptions(info)
                    }, diagnosticPlayId);
                    this.assertPlaybackRequestCurrent(diagnosticPlayId);
                    this.playHls(playlistUrl, { playId: diagnosticPlayId });
                    this.setVolumeFromStorage();
                    return;
                } else if (info.needsRemux) {
                    if (NodeCastUrl.prefersHlsRemuxFallback()) {
                        console.log('[WatchPage] Auto: Using compatible HLS remux');
                        this.updateTranscodeStatus('remuxing', 'Remux (Compatible)');
                        const playlistUrl = await this.startTranscodeSession(url, {
                            videoMode: 'copy',
                            seekOffset: this.resumeTime,
                            videoCodec: info.video,
                            audioCodec: info.audio,
                            audioChannels: info.audioChannels,
                            forceAudioTranscode: true,
                            ...this.getSelectedAudioOptions(info)
                        }, diagnosticPlayId);
                        this.assertPlaybackRequestCurrent(diagnosticPlayId);
                        this.playHls(playlistUrl, { playId: diagnosticPlayId });
                        this.setVolumeFromStorage();
                        return;
                    }

                    // Remux (container swap) currently doesn't use session logic, uses direct stream
                    // TODO: Move remux to session logic if seeking is needed for TS files
                    console.log('[WatchPage] Auto: Using remux (.ts container)');
                    this.updateTranscodeStatus('remuxing', 'Remux (Auto)');
                    const finalUrl = NodeCastUrl.remux(url, info);
                    this.assertPlaybackRequestCurrent(diagnosticPlayId);
                    this.reportBrowserPlaybackPath('auto_remux', diagnosticPlayId);
                    this.video.src = finalUrl;
                    this.startMediaPlayback().catch(e => {
                        this.reportBrowserPlaybackFailure(e, diagnosticPlayId);
                        if (e.name !== 'AbortError') console.error('[WatchPage] Autoplay error:', e);
                    });
                    this.setVolumeFromStorage();
                    return;
                }
                // Compatible - fall through to normal playback
                console.log('[WatchPage] Auto: Using normal playback (compatible)');
            } catch (err) {
                if (err?.name === 'AbortError') throw err;
                this.assertPlaybackRequestCurrent(diagnosticPlayId);
                console.warn('[WatchPage] Probe failed, using normal playback:', err.message);
                this.qualityCapPending = this.playbackQuality === 'auto';
                // Continue with normal playback on probe failure
            }
        }

        if (!forceDirectFallback && this.playbackQuality !== 'auto') {
            await this.startQualityPlayback(url, this.playbackQuality, null, diagnosticPlayId);
            return;
        }

        // Priority 1: Force Video Transcode (Full) or Upscaling
        if (!forceDirectFallback && (settings.forceVideoTranscode || settings.upscaleEnabled)) {
            const statusText = settings.upscaleEnabled ? 'Upscaling' : 'Transcoding (Video)';
            const statusMode = settings.upscaleEnabled ? 'upscaling' : 'transcoding';
            console.log(`[WatchPage] ${statusText} enabled. Starting session (encode)...`);
            this.updateTranscodeStatus(statusMode, statusText);
            const playlistUrl = await this.startTranscodeSession(url, {
                videoMode: 'encode',
                seekOffset: this.resumeTime,
                // Lets the server keep a lower-resolution source below Max Resolution.
                videoHeight: Number(this.currentStreamInfo?.height) || undefined,
                ...this.getSelectedAudioOptions()
            }, diagnosticPlayId);
            this.assertPlaybackRequestCurrent(diagnosticPlayId);
            this.playHls(playlistUrl, { playId: diagnosticPlayId });
            this.setVolumeFromStorage();
            return;
        }

        if (!forceDirectFallback && settings.forceTranscode) {
            console.log('[WatchPage] Force Audio Transcode enabled. Starting session (copy)...');
            this.updateTranscodeStatus('transcoding', 'Transcoding (Audio)');

            // Probe to get video codec for HEVC tag handling
            let videoCodec = 'unknown';
            try {
                const ua = settings.userAgentPreset === 'custom' ? settings.userAgentCustom : settings.userAgentPreset;
                const info = await this.probePlayback(url, ua, diagnosticPlayId);
                this.assertPlaybackRequestCurrent(diagnosticPlayId);
                videoCodec = info.video;
                this.currentStreamInfo = info;
                this.applyProbeTracks(info, url);
            } catch (e) {
                if (e?.name === 'AbortError') throw e;
                this.assertPlaybackRequestCurrent(diagnosticPlayId);
                console.warn('Probe failed for force audio, assuming h264');
            }

            const playlistUrl = await this.startTranscodeSession(url, {
                videoMode: 'copy',
                videoCodec,
                seekOffset: this.resumeTime,
                ...this.getSelectedAudioOptions()
            }, diagnosticPlayId);
            this.assertPlaybackRequestCurrent(diagnosticPlayId);
            this.playHls(playlistUrl, { playId: diagnosticPlayId });
            this.setVolumeFromStorage();
            return;
        }

        // Priority 2: Force Remux for raw TS streams
        if (!forceDirectFallback && settings.forceRemux && isRawTs) {
            console.log('[WatchPage] Force Remux enabled');

            if (NodeCastUrl.prefersHlsRemuxFallback()) {
                this.updateTranscodeStatus('remuxing', 'Remux (Compatible)');
                const playlistUrl = await this.startTranscodeSession(url, {
                    videoMode: 'copy',
                    seekOffset: this.resumeTime,
                    videoCodec: this.currentStreamInfo?.video || 'h264',
                    audioCodec: this.currentStreamInfo?.audio,
                    audioChannels: this.currentStreamInfo?.audioChannels,
                    forceAudioTranscode: true,
                    ...this.getSelectedAudioOptions(this.currentStreamInfo)
                }, diagnosticPlayId);
                this.assertPlaybackRequestCurrent(diagnosticPlayId);
                this.playHls(playlistUrl, { playId: diagnosticPlayId });
                this.setVolumeFromStorage();
                return;
            }

            this.updateTranscodeStatus('remuxing', 'Remux (Force)');
            const finalUrl = NodeCastUrl.remux(url, this.currentStreamInfo);
            this.assertPlaybackRequestCurrent(diagnosticPlayId);
            this.reportBrowserPlaybackPath('forced_remux', diagnosticPlayId);
            this.video.src = finalUrl;
            this.startMediaPlayback().catch(e => {
                this.reportBrowserPlaybackFailure(e, diagnosticPlayId);
                if (e.name !== 'AbortError') console.error('[WatchPage] Autoplay error:', e);
            });
            this.setVolumeFromStorage();
            return;
        }

        // Determine if proxy is needed
        const proxyRequiredDomains = ['pluto.tv'];
        const needsProxy = settings.forceProxy || proxyRequiredDomains.some(domain => url.includes(domain));
        const finalUrl = needsProxy ? NodeCastUrl.resolve(`/api/proxy/stream?url=${encodeURIComponent(url)}`) : url;

        console.log('[WatchPage] Playing:', { url, needsProxy, looksLikeHls });
        this.assertPlaybackRequestCurrent(diagnosticPlayId);

        // Use HLS.js for HLS streams
        if (looksLikeHls && Hls.isSupported()) {
            this.updateTranscodeStatus('direct', 'Direct HLS');
            this.reportBrowserPlaybackPath(needsProxy ? 'proxied_hls' : 'direct_hls', diagnosticPlayId);
            this.playHls(finalUrl, { playId: diagnosticPlayId });
        } else {
            // Direct playback for mp4/mkv/avi
            this.updateTranscodeStatus('direct', 'Direct Play');
            this.reportBrowserPlaybackPath(looksLikeHls ? 'native_hls' : 'direct_media', diagnosticPlayId);
            this.video.src = finalUrl;
            this.startMediaPlayback().catch(e => {
                this.reportBrowserPlaybackFailure(e, diagnosticPlayId);
                if (e.name !== 'AbortError') console.error('[WatchPage] Autoplay error:', e);
            });
        }

        this.setVolumeFromStorage();
        if (this.qualityCapWarning) {
            this.updateTranscodeStatus('warning', this.qualityCapWarning);
        }
    }

    // Start the media element unless this load was asked to stay paused.
    startMediaPlayback() {
        if (this.startPaused) return Promise.resolve();
        return this.video.play();
    }

    canPlayNativeHls() {
        const support = this.video?.canPlayType?.('application/vnd.apple.mpegurl');
        return support === 'probably' || support === 'maybe';
    }

    /**
     * Play HLS stream using Hls.js, or natively where HLS.js is unsupported
     */
    playHls(url, { autoPlay = !this.startPaused, playId = this._diagnosticPlayId } = {}) {
        this.assertPlaybackRequestCurrent(playId);
        clearTimeout(this.hlsRecoveryTimer);
        this.hlsRecoveryTimer = null;
        this.hlsRecoveryCount = 0;
        this.subtitleMediaTimeOffset = 0;
        this.subtitleMediaTimeOffsetResolved = false;

        this.audioRecovery?.dispose();
        this.audioRecovery = null;
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }

        // iOS before 17.1 has no Media Source Extensions, so HLS.js cannot run,
        // but WebKit plays HLS playlists natively.
        if (!Hls.isSupported() && this.canPlayNativeHls()) {
            this.video.src = url;
            if (autoPlay) {
                this.video.play().catch(e => {
                    this.reportBrowserPlaybackFailure(e, playId);
                    if (e.name !== 'AbortError') console.error('[WatchPage] Autoplay error:', e);
                });
            } else {
                this.hideLoading();
                this.showOverlay();
            }
            this.renderProbeSubtitleTracks();
            this.scheduleSelectedSubtitleRestore();
            return;
        }

        this.hls = new Hls({
            maxBufferLength: 30,
            maxMaxBufferLength: 60,
            maxBufferHole: 1,
            startLevel: -1,
            enableWorker: true,
            fragLoadingMaxRetry: 3,
            fragLoadingRetryDelay: 500,
            fragLoadingMaxRetryTimeout: 4000,
            manifestLoadingMaxRetry: 3,
            levelLoadingMaxRetry: 3,
            nudgeMaxRetry: 6,
            lowLatencyMode: false,
        });

        const activeHls = this.hls;
        this.audioRecovery = new HlsAudioRecovery(activeHls, this.video, Hls.Events,
            () => this.hls === activeHls && this._diagnosticPlayId === playId, {
                beforeRecovery: () => {
                    const selected = this.activeSubtitleTrack;
                    const mode = selected?.mode;
                    const cues = Array.from(selected?.cues || []);
                    return () => {
                        if (this.activeSubtitleTrack !== selected) return;
                        if (selected) {
                            selected.mode = 'hidden';
                            const key = cue => JSON.stringify([cue.id, cue.startTime, cue.endTime, cue.text]);
                            const present = new Set(Array.from(selected.cues || [], key));
                            for (const cue of cues) {
                                const id = key(cue);
                                if (present.has(id)) continue;
                                selected.addCue(cue);
                                present.add(id);
                            }
                            selected.mode = mode;
                        }
                        this.scheduleSelectedSubtitleRestore();
                    };
                }
            });

        this.hls.loadSource(url);
        this.hls.attachMedia(this.video);

        this.hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (event, data) => {
            if (!this.currentSessionId) {
                this.applyHlsAudioTracks(data.audioTracks || []);
            }
        });

        this.hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (event, data) => {
            if (!this.currentSessionId) {
                this.selectedHlsAudioTrack = Number(data.id);
                this.updateAudioTracks();
            }
        });

        // Listen for subtitle track updates
        this.hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (event, data) => {
            if (this.hls !== activeHls) return;
            console.log('[WatchPage] Subtitle tracks updated:', data.subtitleTracks);
            // Wait a moment for native text tracks to populate
            setTimeout(() => {
                if (this.hls !== activeHls) return;
                this.applyAutomaticSubtitlePreference();
                this.updateCaptionsTracks();
            }, 100);
        });

        this.hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, (event, data) => {
            console.log('[WatchPage] Subtitle track switched:', data);
        });

        this.hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (!this.currentSessionId && Array.isArray(this.hls?.audioTracks)) {
                this.applyHlsAudioTracks(this.hls.audioTracks);
            }
            if (!this.currentSessionId && this.playbackQuality !== 'auto') {
                this.applyAdaptiveQuality(this.playbackQuality);
            }
            if (autoPlay) {
                this.video.play().catch(e => {
                    this.reportBrowserPlaybackFailure(e, playId);
                    if (e.name !== 'AbortError') console.error('[WatchPage] Autoplay error:', e);
                });
            } else {
                this.hideLoading();
                this.showOverlay();
            }
            this.renderProbeSubtitleTracks();
            this.scheduleSelectedSubtitleRestore();
        });

        this.hls.on(Hls.Events.FRAG_LOADED, () => {
            if (activeHls !== this.hls) return;
            this.hlsRecoveryCount = 0;
            this.hideLoading();
        });

        this.hls.on(Hls.Events.BUFFER_APPENDED, (event, data) => {
            if (activeHls !== this.hls) return;
            this.skipToFirstPicture();
            if (this.subtitleMediaTimeOffsetResolved) return;
            const fragment = data?.frag;
            const playlistTime = Number(fragment?.start);
            const mediaTime = Number(fragment?.elementaryStreams?.video?.startPTS);
            if (!Number.isFinite(playlistTime) || !Number.isFinite(mediaTime)) return;
            this.subtitleMediaTimeOffsetResolved = true;
            this.setSubtitleMediaTimeOffset(mediaTime - playlistTime);
        });

        this.hls.on(Hls.Events.LEVEL_SWITCHED, (event, data) => {
            const height = Number(this.hls?.levels?.[data.level]?.height) || 0;
            if (height > 0) {
                this.currentStreamInfo = { ...this.currentStreamInfo, height };
                this.updateQualityBadge();
                this.updatePendingQualityCapWarning(height);
            }
        });

        this.hls.on(Hls.Events.ERROR, (event, data) => {
            if (activeHls !== this.hls || this._diagnosticPlayId !== playId) return;
            if (this.audioRecovery.requestMediaError(data, Hls.ErrorTypes.MEDIA_ERROR) || !data.fatal) return;

            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                this.hlsRecoveryCount += 1;
                const manifestFailedBeforePlayback = this.video.currentTime === 0 && (
                    data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
                    data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT
                );
                const canTryProxy = !NodeCastUrl.isApi(url) && Boolean(this.currentUrl);

                if (manifestFailedBeforePlayback && canTryProxy) {
                    console.warn('[WatchPage] Direct HLS manifest failed; retrying through the stream proxy.');
                    this.reportBrowserPlaybackEvent('browser_proxy_retry', 'proxy_retry', playId);
                    this.reportBrowserPlaybackEvent('browser_path_selected', 'proxied_hls', playId);
                    this.playHls(NodeCastUrl.resolve(`/api/proxy/stream?url=${encodeURIComponent(this.currentUrl)}`), { playId });
                    return;
                }

                if (this.hlsRecoveryCount <= 3) {
                    const retryDelay = Math.min(this.hlsRecoveryCount * 1000, 3000);
                    console.warn(`[WatchPage] HLS network interruption; reconnecting in ${retryDelay}ms (${this.hlsRecoveryCount}/3).`);
                    this.showLoading();
                    this.hlsRecoveryTimer = setTimeout(() => {
                        if (activeHls === this.hls) activeHls.startLoad();
                    }, retryDelay);
                    return;
                }

                if (canTryProxy) {
                    console.warn('[WatchPage] Direct HLS recovery was exhausted; retrying through the stream proxy.');
                    this.reportBrowserPlaybackEvent('browser_proxy_retry', 'proxy_retry', playId);
                    this.reportBrowserPlaybackEvent('browser_path_selected', 'proxied_hls', playId);
                    this.playHls(NodeCastUrl.resolve(`/api/proxy/stream?url=${encodeURIComponent(this.currentUrl)}`), { playId });
                    return;
                }
            }

            console.error('[WatchPage] HLS playback could not recover:', data.type, data.details);
            this.reportBrowserPlaybackEvent('browser_playback_failed', 'hls_failed', playId);
            this.hideLoading();
            this.updateTranscodeStatus('warning', 'Playback stopped · Try again');
            activeHls.destroy();
            if (activeHls === this.hls) {
                this.hls = null;
                this.cancelProbeSubtitleLoads();
                void this.stopTranscodeSession();
            }
        });
    }

    setVolumeFromStorage() {
        // Keep the legacy storage key so upstream users retain their saved volume after upgrading.
        const savedVolume = localStorage.getItem('nodecast-volume') || '80';
        this.video.volume = parseInt(savedVolume) / 100;
        if (this.volumeSlider) this.volumeSlider.value = savedVolume;
    }

    stop({ saveHistory = true, reload = false } = {}) {
        // Stopping playback, other than to load the next stream, also cancels
        // catch-up seeks that are still waiting for the provider.
        if (!reload) this.beginCatchupRequest();
        this.playbackProbeController?.abort();
        this.playbackProbeController = null;
        this.audioRecovery?.dispose();
        this.audioRecovery = null;
        this.finishBrowserPlayback('browser_stopped');
        this._diagnosticPlayId += 1;
        clearTimeout(this.hlsRecoveryTimer);
        this.hlsRecoveryTimer = null;
        this.hlsRecoveryCount = 0;

        // Stop history tracking and save final progress
        this.stopHistoryTracking();
        if (saveHistory) {
            this.saveProgress();
        }

        // Cleanup transcode session if exists. Disable window loading before
        // resetting the media element so its final seeking event cannot start
        // a new subtitle extraction after the player has been closed.
        this.subtitleLoadingEnabled = false;
        this.setActiveSubtitleTrack(null);
        this.nativeSubtitleContexts.clear();
        this.stopTranscodeSession();
        this.cancelProbeSubtitleLoads();
        this.updateTranscodeStatus('hidden');

        // Hide quality badge
        this.currentStreamInfo = null;
        if (this.qualityBadgeEl) {
            this.qualityBadgeEl.classList.add('hidden');
        }

        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
        if (this.video) {
            this.video.pause();
            this.video.removeAttribute('src');
            this.video.load();
        }
        this.playbackTimeOffset = 0;
        this.sourceDuration = 0;
        this.resetDurationDisplay();
        this.currentTranscodeOptions = null;
        this.seekChanging = false;
        this.progressScrubbing = false;
        this.pendingSeekProgress = null;

        this.hideNowPlaying();
    }

    // === Playback Controls ===

    /** Whether playback should run, also while a reload replaces the stream. */
    isPlaybackIntended() {
        if (typeof this.playingIntent === 'boolean') return this.playingIntent;
        return Boolean(this.video && !this.video.paused);
    }

    togglePlay() {
        // While a reload replaces the stream there is nothing to play or
        // pause yet: the choice applies to the stream being loaded.
        if (typeof this.playingIntent === 'boolean' && !this.video.currentSrc) {
            this.playingIntent = !this.playingIntent;
            this.startPaused = !this.playingIntent;
            return;
        }
        // An explicit choice replaces any intent carried by a reload. While a
        // seek waits for the provider, it is also what the new stream starts
        // with, whether or not the old stream can still play.
        this.playingIntent = this.seekChanging ? this.video.paused : null;
        if (this.audioRecovery?.togglePendingPlayback()) return;
        if (this.video.paused) {
            this.video.play().catch(console.error);
        } else {
            this.video.pause();
        }
    }

    async skip(seconds) {
        const duration = this.getPlaybackDuration();
        if (!Number.isFinite(duration) || duration <= 0) return;
        await this.seekToContentTime(Math.max(0, Math.min(this.getCurrentPlaybackTime() + seconds, duration)));
    }

    getCurrentPlaybackTime() {
        const mediaTime = Number(this.video?.currentTime) || 0;
        return Math.max(0, this.catchupStreamOffset + this.playbackTimeOffset + mediaTime);
    }

    // Position within the current source stream, which a restarted session
    // resumes from. For catch-up this excludes the programme offset.
    getStreamPlaybackTime() {
        return Math.max(0, this.getCurrentPlaybackTime() - this.catchupStreamOffset);
    }

    getPlaybackDuration() {
        if (Number.isFinite(this.sourceDuration) && this.sourceDuration > 0) {
            return this.sourceDuration;
        }
        const mediaDuration = Number(this.video?.duration);
        if (!Number.isFinite(mediaDuration) || mediaDuration <= 0) return mediaDuration;
        return Math.max(0, this.catchupStreamOffset + this.playbackTimeOffset + mediaDuration);
    }

    setSourceDuration(value) {
        // A catch-up stream may hold only part of the programme; the guide's
        // programme length stays the timeline.
        if (this.catchup && this.sourceDuration > 0) {
            this.updateDurationDisplay();
            return;
        }
        const duration = VodDuration.parse(value);
        if (duration > 0) this.sourceDuration = duration;
        this.updateDurationDisplay();
    }

    resetDurationDisplay() {
        if (this.progressSlider) this.progressSlider.value = 0;
        if (this.timeCurrent) this.timeCurrent.textContent = '0:00';
        if (this.timeTotal) {
            this.timeTotal.textContent = '';
            this.timeTotal.classList.add('hidden');
        }
        if (this.durationEl) this.durationEl.textContent = '';
    }

    updateDurationDisplay() {
        const duration = this.getPlaybackDuration();
        const hasDuration = Number.isFinite(duration) && duration > 0;
        const label = hasDuration ? this.formatTime(duration) : '';
        if (this.timeTotal) {
            this.timeTotal.textContent = label;
            this.timeTotal.classList.toggle('hidden', !hasDuration);
        }
        if (this.durationEl) this.durationEl.textContent = label;
    }

    previewSeek(percent) {
        const duration = this.getPlaybackDuration();
        if (!Number.isFinite(duration) || duration <= 0) return;
        this.progressScrubbing = true;
        this.timeCurrent.textContent = this.formatTime((Number(percent) / 100) * duration);
    }

    async seek(percent) {
        const duration = this.getPlaybackDuration();
        try {
            if (Number.isFinite(duration) && duration > 0) {
                await this.seekToContentTime((Number(percent) / 100) * duration);
            }
        } finally {
            this.progressScrubbing = false;
            this.updateProgress();
        }
    }

    async seekToContentTime(requestedTime) {
        if (!this.video) return;
        // The latest catch-up seek supersedes any earlier one still pending.
        if (this.catchup) {
            await this.seekCatchup(requestedTime);
            return;
        }
        if (this.seekChanging) return;

        const operationPlayId = this._diagnosticPlayId;
        const duration = this.getPlaybackDuration();
        const target = Math.max(0, Math.min(Number(requestedTime) || 0, duration || 0));
        const mediaDuration = Number(this.video.duration);
        const sessionStart = this.playbackTimeOffset;
        const sessionEnd = sessionStart + (Number.isFinite(mediaDuration) ? mediaDuration : 0);
        const targetIsGenerated = !this.currentSessionId || (
            target >= sessionStart && target <= sessionEnd
        );
        this.pendingSeekProgress = target;

        if (targetIsGenerated) {
            this.video.currentTime = Math.max(0, Math.min(target - sessionStart, mediaDuration || 0));
            await this.saveProgress({
                allowPaused: true,
                progressOverride: target
            });
            return;
        }

        const sessionOptions = this.currentTranscodeOptions ? { ...this.currentTranscodeOptions } : null;
        if (!sessionOptions || !this.sourceUrl) {
            this.pendingSeekProgress = null;
            return;
        }

        const shouldResume = this.isPlaybackIntended();
        this.playingIntent = shouldResume;
        this.seekChanging = true;
        this.showLoading();
        this.stopHistoryTracking();

        try {
            await this.stopTranscodeSession();
            this.assertPlaybackRequestCurrent(operationPlayId);
            if (this.hls) {
                this.hls.destroy();
                this.hls = null;
            }
            this.video.pause();
            this.video.removeAttribute('src');
            this.video.load();

            // Starting FFmpeg exactly at end-of-file cannot produce a segment.
            const sessionTarget = duration > 0 && target >= duration
                ? Math.max(0, duration - 0.25)
                : target;
            const playlistUrl = await this.startTranscodeSession(this.sourceUrl, {
                ...sessionOptions,
                seekOffset: sessionTarget
            }, operationPlayId);
            this.assertPlaybackRequestCurrent(operationPlayId);
            this.playHls(playlistUrl, { autoPlay: shouldResume, playId: operationPlayId });
            this.setVolumeFromStorage();
            await this.saveProgress({
                allowPaused: true,
                progressOverride: sessionTarget
            });
        } catch (error) {
            this.pendingSeekProgress = null;
            if (error?.name === 'AbortError') return;
            console.warn('[WatchPage] Seek session failed:', error.message);
            this.updateTranscodeStatus('warning', 'Seek unavailable · Playback stopped');
        } finally {
            this.seekChanging = false;
            this.startHistoryTracking();
        }
    }

    toggleMute() {
        if (this.video) {
            this.video.muted = !this.video.muted;
            this.updateVolumeUI();
        }
    }

    setVolume(value) {
        if (this.video) {
            this.video.volume = value / 100;
            this.video.muted = false;
            localStorage.setItem('nodecast-volume', value);
            this.updateVolumeUI();
        }
    }

    toggleFullscreen() {
        const container = document.querySelector('.watch-video-section');
        const isFullscreen = document.fullscreenElement || document.webkitFullscreenElement;

        if (isFullscreen) {
            if (document.exitFullscreen) {
                document.exitFullscreen();
            } else if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            }
        } else {
            if (document.fullscreenEnabled !== false &&
                (document.fullscreenEnabled === true || !this.video?.webkitEnterFullscreen) && container?.requestFullscreen) {
                container.requestFullscreen().catch(error => console.warn('[WatchPage] Fullscreen unavailable:', error.name));
            } else if (document.webkitFullscreenEnabled !== false &&
                (document.webkitFullscreenEnabled === true || !this.video?.webkitEnterFullscreen) && container?.webkitRequestFullscreen) {
                container.webkitRequestFullscreen();
            } else if (this.video?.webkitEnterFullscreen) {
                // iOS Safari: use native video fullscreen
                this.setNativeSubtitleContext('ios-fullscreen', true);
                try {
                    this.video.webkitEnterFullscreen();
                } catch (error) {
                    this.setNativeSubtitleContext('ios-fullscreen', false);
                    console.warn('[WatchPage] Native fullscreen unavailable:', error.name);
                }
            }
        }
    }

    async togglePictureInPicture() {
        try {
            // Standard PiP API (Chrome, Edge, Firefox)
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else if (document.pictureInPictureEnabled && this.video.readyState >= 2) {
                await this.video.requestPictureInPicture();
            }
            // Safari fallback using webkitPresentationMode
            else if (typeof this.video.webkitSetPresentationMode === 'function') {
                const mode = this.video.webkitPresentationMode;
                this.video.webkitSetPresentationMode(mode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
            }
        } catch (err) {
            if (err.name !== 'NotAllowedError') {
                console.error('Picture-in-Picture error:', err);
            }
        }
    }

    /**
     * Copy current stream URL to clipboard
     */
    copyStreamUrl() {
        if (!this.currentUrl) {
            console.warn('[WatchPage] No stream URL to copy');
            return;
        }

        let streamUrl = this.currentUrl;

        // If it's a relative URL, make it absolute
        if (streamUrl.startsWith('/')) {
            streamUrl = NodeCastUrl.absolute(streamUrl);
        }

        const showPromptFallback = () => {
            prompt('Copy this URL:', streamUrl);
        };

        // navigator.clipboard is only available in secure contexts (HTTPS/localhost)
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(streamUrl).then(() => {
                // Show brief feedback
                const btn = document.getElementById('watch-copy-url');
                if (btn) {
                    btn.textContent = '✓ Copied!';
                    setTimeout(() => {
                        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg> Copy Stream URL`;
                    }, 1500);
                }
                console.log('[WatchPage] Stream URL copied:', streamUrl);
            }).catch(() => {
                showPromptFallback();
            });
        } else {
            // Fallback for insecure contexts (HTTP)
            showPromptFallback();
        }
    }

    // === UI Updates ===

    updateProgress() {
        if (!this.video) return;

        const currentTime = this.getCurrentPlaybackTime();
        if (Number.isFinite(this.pendingSeekProgress)
            && currentTime >= this.pendingSeekProgress - 0.5) {
            this.pendingSeekProgress = null;
        }
        const duration = this.getPlaybackDuration();
        const percent = Number.isFinite(duration) && duration > 0
            ? (currentTime / duration) * 100
            : 0;
        if (!this.progressScrubbing) {
            this.progressSlider.value = percent;
            this.timeCurrent.textContent = this.formatTime(currentTime);
        }
        this.updateDurationDisplay();

        // Show "Up Next" panel early for series (like streaming services do during credits)
        // Only show if auto-play next episode is enabled
        const autoPlayEnabled = this.app?.player?.settings?.autoPlayNextEpisode;
        if (autoPlayEnabled && this.contentType === 'series' && this.seriesInfo && !this.nextEpisodeShowing && !this.nextEpisodeDismissed) {
            // Only proceed if we have reliable duration data
            if (isFinite(duration) && duration >= 180 && currentTime >= 120) {
                const timeRemaining = duration - currentTime;
                const creditsThreshold = 10; // seconds before end to show "Up Next"

                if (timeRemaining <= creditsThreshold && timeRemaining > 0) {
                    const nextEp = this.getNextEpisode();
                    if (nextEp) {
                        this.nextEpisodeShowing = true;
                        this.showNextEpisodePanel(nextEp);
                    }
                }
            }
        }
    }

    onMetadataLoaded() {
        const browserDuration = VodDuration.parse(this.video?.duration);
        if (!this.currentSessionId && browserDuration > 0) {
            this.setSourceDuration(browserDuration);
        } else {
            this.updateDurationDisplay();
        }

        // Detect resolution
        if (this.video && this.video.videoHeight > 0) {
            this.currentStreamInfo = {
                ...this.currentStreamInfo,
                width: this.video.videoWidth,
                height: this.video.videoHeight
            };
            this.updateQualityBadge();
            this.updatePendingQualityCapWarning(this.video.videoHeight);
        }

        // Handle resumption
        if (this.resumeTime > 0 && this.video) {
            const duration = this.video.duration;
            // Only resume if not near the end (95%)
            if (!duration || this.resumeTime < duration * 0.95) {
                console.log(`[WatchPage] Resuming at ${this.resumeTime}s`);
                this.video.currentTime = this.resumeTime;
            }
            this.resumeTime = 0; // Reset after use
        }
    }

    onPlay() {
        // Update play/pause button icons
        this.playPauseBtn?.querySelector('.icon-play')?.classList.add('hidden');
        this.playPauseBtn?.querySelector('.icon-pause')?.classList.remove('hidden');
        this.centerPlayBtn?.classList.remove('show');

        // Start overlay auto-hide
        this.startOverlayTimer();
    }

    onPause() {
        this.playPauseBtn?.querySelector('.icon-play')?.classList.remove('hidden');
        this.playPauseBtn?.querySelector('.icon-pause')?.classList.add('hidden');
        this.centerPlayBtn?.classList.add('show');

        // Keep overlay visible when paused
        this.showOverlay();
        clearTimeout(this.overlayTimeout);
    }

    onEnded() {
        this.finishBrowserPlayback('browser_stopped');
        // For series, show next episode panel if not already showing and auto-play is enabled
        const autoPlayEnabled = this.app?.player?.settings?.autoPlayNextEpisode;
        if (autoPlayEnabled && this.contentType === 'series' && this.seriesInfo && !this.nextEpisodeShowing) {
            const nextEp = this.getNextEpisode();
            if (nextEp) {
                this.nextEpisodeShowing = true;
                this.showNextEpisodePanel(nextEp);
            }
        }
    }

    onError(e) {
        // Only log actual fatal errors, not benign stream recovery events
        const error = this.video?.error;
        if (error && error.code && this.video.currentSrc) {
            console.error('[WatchPage] Video error:', error.code, error.message);
        }
    }

    updateVolumeUI() {
        const isMuted = this.video?.muted || this.video?.volume === 0;
        this.muteBtn?.querySelector('.icon-vol')?.classList.toggle('hidden', isMuted);
        this.muteBtn?.querySelector('.icon-muted')?.classList.toggle('hidden', !isMuted);
    }

    formatTime(seconds) {
        seconds = Number(seconds);
        if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        if (h > 0) {
            return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        }
        return `${m}:${s.toString().padStart(2, '0')}`;
    }

    // === Loading Spinner ===

    showLoading() {
        this.loadingSpinner?.classList.add('show');
        this.centerPlayBtn?.classList.remove('show');
    }

    hideLoading() {
        this.loadingSpinner?.classList.remove('show');
    }

    // === Audio and subtitles ===

    usesNativeSubtitleRenderer() {
        return this.nativeSubtitleContexts.size > 0;
    }

    setNativeSubtitleContext(context, enabled) {
        if (enabled) {
            this.nativeSubtitleContexts.add(context);
        } else {
            this.nativeSubtitleContexts.delete(context);
        }
        this.applySubtitleRenderingMode();
    }

    setActiveSubtitleTrack(track) {
        if (this.activeSubtitleTrack !== track) {
            if (this.activeSubtitleTrack) this.activeSubtitleTrack.mode = 'hidden';
            this.activeSubtitleTrack?.removeEventListener?.('cuechange', this.subtitleCueChangeHandler);
            this.activeSubtitleTrack = track || null;
            this.subtitleOverlaySignature = '';
            this.activeSubtitleTrack?.addEventListener?.('cuechange', this.subtitleCueChangeHandler);
        }
        this.applySubtitleRenderingMode();
    }

    applySubtitleRenderingMode() {
        if (!this.activeSubtitleTrack) {
            this.clearSubtitleOverlay();
            return;
        }

        // Browser-managed video surfaces (notably iPhone native fullscreen
        // and Picture-in-Picture) cannot contain the HTML overlay. Only those
        // surfaces receive native cues; inline and desktop fullscreen keep the
        // track hidden while the shared overlay renders its active cues.
        this.activeSubtitleTrack.mode = this.usesNativeSubtitleRenderer() ? 'showing' : 'hidden';
        this.renderSubtitleOverlay();
    }

    clearSubtitleOverlay() {
        this.subtitleOverlaySignature = '';
        this.subtitleStack?.replaceChildren();
        this.subtitleOverlay?.classList.add('hidden');
    }

    getSubtitleAppearance() {
        return SubtitlePreferences.normalizeAppearance(
            this.app?.currentUser?.subtitlePreferences?.appearance
        );
    }

    applySubtitleAppearance() {
        return SubtitlePreferences.applyAppearanceStyles(
            this.subtitleOverlay,
            this.getSubtitleAppearance()
        );
    }

    appendSubtitleCueContent(container, cue) {
        // Text is assigned through textContent so provider-supplied subtitle
        // payloads cannot introduce HTML into the page. Line breaks remain
        // visible through the overlay's white-space rule.
        container.textContent = String(cue?.text || '');
    }

    renderSubtitleOverlay() {
        if (!this.subtitleOverlay || !this.subtitleStack || !this.activeSubtitleTrack
            || this.usesNativeSubtitleRenderer()) {
            this.clearSubtitleOverlay();
            return;
        }

        this.applySubtitleAppearance();

        const cues = Array.from(this.activeSubtitleTrack.activeCues || [])
            .filter(cue => String(cue?.text || '').length > 0)
            .sort((left, right) => (
                (Number(left.startTime) || 0) - (Number(right.startTime) || 0)
                || (Number(left.endTime) || 0) - (Number(right.endTime) || 0)
            ));
        const signature = cues.map(cue => (
            `${Number(cue.startTime) || 0}|${Number(cue.endTime) || 0}|${String(cue.text || '')}`
        )).join('\u001e');

        if (signature === this.subtitleOverlaySignature) return;
        this.subtitleOverlaySignature = signature;
        this.subtitleStack.replaceChildren();

        for (const cue of cues) {
            const cueElement = document.createElement('span');
            cueElement.className = 'watch-subtitle-cue';
            this.appendSubtitleCueContent(cueElement, cue);
            this.subtitleStack.appendChild(cueElement);
        }

        this.subtitleOverlay.classList.toggle('hidden', cues.length === 0);
        if (cues.length > 0) this.updateSubtitleOverlayGeometry();
    }

    updateSubtitleOverlayGeometry() {
        if (!this.video || !this.subtitleOverlay) return;
        const appearance = this.applySubtitleAppearance();
        const container = this.video.parentElement;
        const containerWidth = Number(container?.clientWidth) || Number(this.video.clientWidth) || 0;
        const containerHeight = Number(container?.clientHeight) || Number(this.video.clientHeight) || 0;
        if (containerWidth <= 0 || containerHeight <= 0) return;

        const videoWidth = Number(this.video.videoWidth) || 0;
        const videoHeight = Number(this.video.videoHeight) || 0;
        let renderedWidth = containerWidth;
        let renderedHeight = containerHeight;
        if (videoWidth > 0 && videoHeight > 0) {
            const scale = Math.min(containerWidth / videoWidth, containerHeight / videoHeight);
            renderedWidth = videoWidth * scale;
            renderedHeight = videoHeight * scale;
        }

        this.subtitleOverlay.style.left = `${Math.max(0, (containerWidth - renderedWidth) / 2)}px`;
        this.subtitleOverlay.style.top = `${Math.max(0, (containerHeight - renderedHeight) / 2)}px`;
        this.subtitleOverlay.style.width = `${renderedWidth}px`;
        this.subtitleOverlay.style.height = `${renderedHeight}px`;
        const positionRatio = appearance.verticalPosition / 100;
        const bottomOffset = Math.max(12, Math.min(renderedHeight * 0.3, renderedHeight * positionRatio));
        this.subtitleOverlay.style.setProperty('--subtitle-bottom-offset', `${bottomOffset}px`);
    }

    resetMediaTracks() {
        this.setActiveSubtitleTrack(null);
        this.nativeSubtitleContexts.clear();
        this.clearSubtitleRestoreTimers();
        this.cancelProbeSubtitleLoads();
        this.video?.querySelectorAll('track[data-nodecast-probe-track]').forEach(track => track.remove());
        this.availableAudioTracks = [];
        this.availableSubtitleTracks = [];
        this.subtitleStreamUrl = null;
        this.probeSubtitleCues = new WeakMap();
        this.probeSubtitleWindows = new WeakMap();
        this.probeSubtitleLoads = new WeakMap();
        this.probeSubtitleRenderedCues = new WeakMap();
        this.probeSubtitleRenderedOffsets = new WeakMap();
        this.subtitleMediaTimeOffset = 0;
        this.subtitleMediaTimeOffsetResolved = false;
        this.selectedSubtitleStreamIndex = null;
        this.subtitlePreferenceApplied = false;
        this.subtitleSelectionExplicit = false;
        this.audioTrackMode = 'none';
        this.selectedAudioTrackIndex = null;
        this.selectedHlsAudioTrack = -1;
        this.audioSelectionExplicit = false;
        this.updateAudioTracks();
        this.updateCaptionsTracks();
    }

    clearSubtitleRestoreTimers() {
        for (const timer of this.subtitleRestoreTimers || []) clearTimeout(timer);
        this.subtitleRestoreTimers = [];
    }

    cancelProbeSubtitleLoads() {
        for (const controller of this.subtitleLoadControllers || []) controller.abort();
        this.subtitleLoadControllers?.clear();
        this.probeSubtitleLoads = new WeakMap();
    }

    restoreSelectedSubtitleTrack() {
        if (!Number.isInteger(this.selectedSubtitleStreamIndex) || !this.video) return false;
        const trackElement = Array.from(this.video.querySelectorAll('track[data-nodecast-probe-track]'))
            .find(element => Number(element.dataset.nodecastSubtitleIndex) === this.selectedSubtitleStreamIndex);
        if (!trackElement || !this.probeSubtitleCues.has(trackElement)) return false;
        return this.activateProbeSubtitleTrack(trackElement);
    }

    scheduleSelectedSubtitleRestore() {
        this.clearSubtitleRestoreTimers();
        if (!Number.isInteger(this.selectedSubtitleStreamIndex)) return;
        for (const delay of [0, 150, 500, 1000, 2500]) {
            this.subtitleRestoreTimers.push(setTimeout(() => {
                this.restoreSelectedSubtitleTrack();
                this.updateCaptionsTracks();
            }, delay));
        }
    }

    setSubtitleMediaTimeOffset(offset) {
        const measuredOffset = Number(offset);
        if (!Number.isFinite(measuredOffset) || Math.abs(measuredOffset) > 30) return false;
        if (Math.abs(this.subtitleMediaTimeOffset - measuredOffset) < 0.001) return false;
        this.subtitleMediaTimeOffset = measuredOffset;
        return this.restoreSelectedSubtitleTrack();
    }

    getLanguageName(language) {
        const code = String(language || '').trim().toLowerCase();
        if (!code || code === 'und') return '';
        try {
            return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code.toUpperCase();
        } catch {
            return code.toUpperCase();
        }
    }

    getAudioTrackLabel(track, position) {
        const parts = [];
        const title = String(track?.title || track?.name || '').trim();
        const language = this.getLanguageName(track?.language || track?.lang);
        if (title) parts.push(title);
        if (language && !parts.some(part => part.toLowerCase() === language.toLowerCase())) {
            parts.push(language);
        }
        const codec = String(track?.codec || track?.audioCodec || '').trim().toUpperCase();
        if (codec) parts.push(codec);
        const channels = Number(track?.channels) || 0;
        if (channels === 1) parts.push('Mono');
        if (channels === 2) parts.push('Stereo');
        if (channels > 2) parts.push(`${channels} channels`);
        return parts.join(' · ') || `Audio ${position + 1}`;
    }

    applyProbeTracks(info, streamUrl) {
        this.setSourceDuration(info?.duration);
        const tracks = Array.isArray(info?.audioTracks)
            ? info.audioTracks.filter(track => Number.isInteger(Number(track.index)))
            : [];

        this.availableAudioTracks = tracks.map(track => ({
            ...track,
            index: Number(track.index)
        }));
        this.audioTrackMode = this.availableAudioTracks.length > 0 ? 'probe' : 'none';

        if (!this.availableAudioTracks.some(track => track.index === this.selectedAudioTrackIndex)) {
            const preferred = this.availableAudioTracks.find(track => track.default) || this.availableAudioTracks[0];
            this.selectedAudioTrackIndex = preferred?.index ?? null;
            this.audioSelectionExplicit = false;
        }

        this.availableSubtitleTracks = (Array.isArray(info?.subtitles) ? info.subtitles : [])
            .filter(subtitle => Number.isInteger(Number(subtitle.index)))
            .map(subtitle => ({ ...subtitle, index: Number(subtitle.index) }));
        this.subtitleStreamUrl = streamUrl;
        this.renderProbeSubtitleTracks();

        this.updateAudioTracks();
        setTimeout(() => {
            this.applyAutomaticSubtitlePreference();
            this.updateCaptionsTracks();
        }, 100);
    }

    renderProbeSubtitleTracks() {
        if (!this.video) return;
        // Reattaching HLS can recreate the media timeline. Cancel extraction
        // tied to the old track elements before replacing them.
        this.cancelProbeSubtitleLoads();
        const existingProbeTracks = Array.from(this.video.querySelectorAll('track[data-nodecast-probe-track]'));
        if (existingProbeTracks.some(track => track.track === this.activeSubtitleTrack)) {
            this.setActiveSubtitleTrack(null);
        }
        existingProbeTracks.forEach(track => track.remove());
        if (!this.subtitleStreamUrl || this.hls?.subtitleTracks?.length) {
            this.updateCaptionsTracks();
            return;
        }

        for (const subtitle of this.availableSubtitleTracks) {
            if (!Number.isInteger(Number(subtitle.index))) continue;
            const track = document.createElement('track');
            track.kind = 'subtitles';
            track.label = subtitle.title || this.getLanguageName(subtitle.language) || `Subtitle ${subtitle.index}`;
            track.srclang = subtitle.language || 'und';
            track.dataset.nodecastProbeTrack = 'true';
            track.dataset.nodecastSubtitleIndex = String(subtitle.index);
            this.video.appendChild(track);
        }

        // Embedded subtitle extraction scans the source. Do not start that
        // potentially expensive work until a language is selected. A selected
        // language is reloaded after an HLS session replacement so subtitles
        // survive seeks and audio changes.
        if (Number.isInteger(this.selectedSubtitleStreamIndex)) {
            const selectedTrack = Array.from(this.video.querySelectorAll('track[data-nodecast-probe-track]'))
                .find(track => Number(track.dataset.nodecastSubtitleIndex) === this.selectedSubtitleStreamIndex);
            if (selectedTrack) void this.loadProbeSubtitleTrack(selectedTrack, {
                windowStart: this.getSubtitleWindowStart(this.getStreamPlaybackTime())
            });
        }

        this.applyAutomaticSubtitlePreference();
        this.updateCaptionsTracks();
    }

    getSubtitlePreferences() {
        return SubtitlePreferences.normalizePreferences(this.app?.currentUser?.subtitlePreferences);
    }

    getSubtitleTrackDescriptors() {
        if (!this.video) return [];
        const hlsTracks = Array.isArray(this.hls?.subtitleTracks) ? this.hls.subtitleTracks : [];
        return Array.from(this.video.textTracks).map((track, position) => {
            const probeElement = Array.from(this.video.querySelectorAll('track[data-nodecast-probe-track]'))
                .find(element => element.track === track);
            const probeIndex = Number(probeElement?.dataset.nodecastSubtitleIndex);
            const probeTrack = Number.isInteger(probeIndex)
                ? this.availableSubtitleTracks.find(candidate => candidate.index === probeIndex)
                : null;
            const hlsTrack = !probeTrack ? hlsTracks.find(candidate => {
                const languageMatches = SubtitlePreferences.normalizeLanguage(candidate.lang || candidate.language)
                    === SubtitlePreferences.normalizeLanguage(track.language);
                const labelMatches = String(candidate.name || candidate.label || '').trim().toLowerCase()
                    === String(track.label || '').trim().toLowerCase();
                return languageMatches && (!track.label || !candidate.name || labelMatches);
            }) : null;
            return {
                position,
                kind: track.kind,
                language: probeTrack?.language || hlsTrack?.lang || hlsTrack?.language || track.language,
                label: probeTrack?.title || hlsTrack?.name || hlsTrack?.label || track.label,
                default: Boolean(probeTrack?.default || hlsTrack?.default),
                forced: Boolean(probeTrack?.forced || hlsTrack?.forced)
            };
        }).filter(track => track.kind === 'subtitles' || track.kind === 'captions');
    }

    applyAutomaticSubtitlePreference() {
        if (this.subtitleSelectionExplicit || this.subtitlePreferenceApplied || !this.video) return false;
        const tracks = this.getSubtitleTrackDescriptors();
        if (tracks.length === 0) return false;

        const selected = SubtitlePreferences.selectPreferredSubtitleTrack(
            tracks,
            this.getSubtitlePreferences()
        );
        this.subtitlePreferenceApplied = true;
        if (!selected) return false;
        this.selectCaptionTrack(selected.position, { automatic: true });
        return true;
    }

    parseWebVttTimestamp(value) {
        const parts = String(value || '').trim().split(':').map(Number);
        if (parts.some(part => !Number.isFinite(part)) || parts.length < 2 || parts.length > 3) return null;
        const seconds = parts.pop();
        const minutes = parts.pop();
        const hours = parts.pop() || 0;
        return (hours * 3600) + (minutes * 60) + seconds;
    }

    parseWebVtt(text) {
        const cues = [];
        const blocks = String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n{2,}/);
        for (const block of blocks) {
            const lines = block.split('\n').filter((line, index, all) => (
                index > 0 || line.trim() !== 'WEBVTT'
            ));
            const timingIndex = lines.findIndex(line => line.includes('-->'));
            if (timingIndex < 0) continue;
            const match = lines[timingIndex].match(/^\s*([^\s]+)\s+-->\s+([^\s]+)(?:\s+.*)?$/);
            if (!match) continue;
            const startTime = this.parseWebVttTimestamp(match[1]);
            const endTime = this.parseWebVttTimestamp(match[2]);
            if (startTime === null || endTime === null || endTime <= startTime) continue;
            const cueText = lines.slice(timingIndex + 1).join('\n').trim();
            if (cueText) cues.push({ startTime, endTime, text: cueText });
        }
        return cues;
    }

    getSubtitleWindowStart(contentTime) {
        const position = Math.max(0, Number(contentTime) || 0);
        const steppedStart = Math.floor(position / this.subtitleWindowStep) * this.subtitleWindowStep;
        return Math.max(0, steppedStart - this.subtitleWindowLookBehind);
    }

    subtitleWindowCovers(trackElement, contentTime) {
        const position = Math.max(0, Number(contentTime) || 0);
        return (this.probeSubtitleWindows.get(trackElement) || [])
            .some(window => position >= window.start && position < window.end - 5);
    }

    subtitleWindowLoaded(trackElement, windowStart) {
        const normalizedStart = Math.max(0, Number(windowStart) || 0);
        return (this.probeSubtitleWindows.get(trackElement) || [])
            .some(window => Math.abs(window.start - normalizedStart) < 0.001);
    }

    mergeProbeSubtitleCues(trackElement, cues) {
        if (!trackElement?.isConnected || !Array.isArray(cues) || cues.length === 0) return false;
        const existing = this.probeSubtitleCues.get(trackElement) || [];
        const merged = new Map(existing.map(cue => [
            `${cue.startTime.toFixed(3)}|${cue.endTime.toFixed(3)}|${cue.text}`,
            cue
        ]));
        for (const cue of cues) {
            merged.set(
                `${cue.startTime.toFixed(3)}|${cue.endTime.toFixed(3)}|${cue.text}`,
                cue
            );
        }
        this.probeSubtitleCues.set(
            trackElement,
            Array.from(merged.values()).sort((a, b) => a.startTime - b.startTime)
        );
        return true;
    }

    ensureSelectedSubtitleWindow({ prioritize = false } = {}) {
        if (!this.subtitleLoadingEnabled || !Number.isInteger(this.selectedSubtitleStreamIndex) || !this.video) return;
        const trackElement = Array.from(this.video.querySelectorAll('track[data-nodecast-probe-track]'))
            .find(element => Number(element.dataset.nodecastSubtitleIndex) === this.selectedSubtitleStreamIndex);
        if (!trackElement) return;

        // Subtitle windows follow the source stream's clock, like the cues.
        const contentTime = this.getStreamPlaybackTime();
        if (this.subtitleWindowCovers(trackElement, contentTime)) return;

        const requestedStart = this.getSubtitleWindowStart(contentTime);
        const currentLoad = this.probeSubtitleLoads.get(trackElement);
        if (currentLoad?.windowStart === requestedStart) return;
        if (currentLoad && !prioritize) return;
        if (currentLoad && prioritize) this.cancelProbeSubtitleLoads();

        void this.loadProbeSubtitleTrack(trackElement, { windowStart: requestedStart });
    }

    async loadProbeSubtitleTrack(trackElement, { windowStart = 0 } = {}) {
        if (!this.subtitleLoadingEnabled || !trackElement?.isConnected || !this.subtitleStreamUrl) return false;
        const normalizedStart = Math.max(0, Number(windowStart) || 0);
        if (this.subtitleWindowLoaded(trackElement, normalizedStart)) {
            this.activateProbeSubtitleTrack(trackElement);
            return true;
        }

        const existingLoad = this.probeSubtitleLoads.get(trackElement);
        if (existingLoad) return existingLoad.promise;

        const streamIndex = Number(trackElement.dataset.nodecastSubtitleIndex);
        const subtitleUrl = NodeCastUrl.resolve(
            `/api/subtitle?url=${encodeURIComponent(this.subtitleStreamUrl)}&index=${streamIndex}`
            + `&start=${encodeURIComponent(normalizedStart)}&duration=${encodeURIComponent(this.subtitleWindowDuration)}`
        );
        const controller = new AbortController();
        this.subtitleLoadControllers.add(controller);

        const load = (async () => {
        try {
            const response = await fetch(subtitleUrl, {
                credentials: 'same-origin',
                signal: controller.signal
            });
            if (!response.ok) throw new Error(`Subtitle request failed (${response.status})`);

            const reader = response.body?.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let receivedCues = false;

            if (reader) {
                while (true) {
                    const { value, done } = await reader.read();
                    buffer += decoder.decode(value || new Uint8Array(), { stream: !done }).replace(/\r/g, '');
                    const completeBoundary = buffer.lastIndexOf('\n\n');
                    if (completeBoundary >= 0) {
                        const completeText = buffer.slice(0, completeBoundary + 2);
                        buffer = buffer.slice(completeBoundary + 2);
                        const cues = this.parseWebVtt(completeText);
                        if (this.mergeProbeSubtitleCues(trackElement, cues)) {
                            receivedCues = true;
                            if (Number(trackElement.dataset.nodecastSubtitleIndex) === this.selectedSubtitleStreamIndex) {
                                this.activateProbeSubtitleTrack(trackElement);
                            }
                        }
                    }
                    if (done) break;
                }
            } else {
                buffer = await response.text();
            }

            const finalCues = this.parseWebVtt(buffer);
            if (this.mergeProbeSubtitleCues(trackElement, finalCues)) {
                receivedCues = true;
            }
            if (!trackElement.isConnected || !trackElement.track) return false;
            const windows = this.probeSubtitleWindows.get(trackElement) || [];
            windows.push({
                start: normalizedStart,
                end: normalizedStart + this.subtitleWindowDuration
            });
            this.probeSubtitleWindows.set(trackElement, windows);
            trackElement.track.mode = 'hidden';
            if (Number(trackElement.dataset.nodecastSubtitleIndex) === this.selectedSubtitleStreamIndex) {
                this.activateProbeSubtitleTrack(trackElement);
                this.scheduleSelectedSubtitleRestore();
            }
            this.updateCaptionsTracks();
            return receivedCues;
        } catch (error) {
            if (error.name === 'AbortError') return false;
            console.warn('[WatchPage] Subtitle track unavailable:', error.message);
            trackElement.remove();
            this.updateCaptionsTracks();
            return false;
        } finally {
            this.subtitleLoadControllers.delete(controller);
        }
        })();

        const loadState = { promise: load, windowStart: normalizedStart };
        this.probeSubtitleLoads.set(trackElement, loadState);
        try {
            return await load;
        } finally {
            if (this.probeSubtitleLoads.get(trackElement) === loadState) {
                this.probeSubtitleLoads.delete(trackElement);
            }
        }
    }

    activateProbeSubtitleTrack(trackElement) {
        const track = trackElement?.track;
        const cues = this.probeSubtitleCues.get(trackElement) || [];
        const Cue = window.VTTCue;
        if (!track || typeof Cue !== 'function') return false;

        const playbackOffset = Math.max(0, Number(this.playbackTimeOffset) || 0);
        const mediaTimeOffset = Number(this.subtitleMediaTimeOffset) || 0;
        const timelineKey = `${playbackOffset.toFixed(3)}|${mediaTimeOffset.toFixed(3)}`;
        let renderedCues = this.probeSubtitleRenderedCues.get(trackElement);
        const renderedOffset = this.probeSubtitleRenderedOffsets.get(trackElement);

        // Replacing an HLS media session can clear a TextTrack's native cue
        // list without replacing its <track> element. Reconcile that browser
        // state with NodeCast's parsed cue set so a later media-ready event can
        // restore the cues instead of treating them as already rendered.
        const nativeCueCount = Number(track.cues?.length || 0);
        if (!renderedCues || renderedOffset !== timelineKey || nativeCueCount !== renderedCues.size) {
            track.mode = 'hidden';
            for (const existingCue of Array.from(track.cues || [])) {
                track.removeCue(existingCue);
            }
            renderedCues = new Set();
            this.probeSubtitleRenderedCues.set(trackElement, renderedCues);
            this.probeSubtitleRenderedOffsets.set(trackElement, timelineKey);
        }

        for (const cue of cues) {
            const cueKey = `${cue.startTime.toFixed(3)}|${cue.endTime.toFixed(3)}|${cue.text}`;
            if (renderedCues.has(cueKey)) continue;

            const startTime = Math.max(0, cue.startTime - playbackOffset + mediaTimeOffset);
            const endTime = cue.endTime - playbackOffset + mediaTimeOffset;
            if (endTime <= 0) continue;
            const renderedCue = new Cue(startTime, endTime, cue.text);
            const overlappingCues = Array.from(track.cues || [])
                .filter(existingCue => (
                    existingCue.startTime < endTime
                    && existingCue.endTime > startTime
                ));

            // Percentage positioning is consistent across native WebVTT
            // engines. Reflow the overlapping group from bottom to top and
            // reserve seven percent per occupied line so browser collision
            // correction cannot reorder simultaneous speakers.
            const cueGroup = [...overlappingCues, renderedCue];
            let nextCueLine = 88;
            for (let index = cueGroup.length - 1; index >= 0; index -= 1) {
                const groupedCue = cueGroup[index];
                groupedCue.snapToLines = false;
                groupedCue.lineAlign = 'end';
                groupedCue.line = Math.max(10, nextCueLine);
                const groupedLineCount = Math.max(1, String(groupedCue.text || '').split('\n').length);
                nextCueLine -= groupedLineCount * 7;
            }
            track.addCue(renderedCue);
            renderedCues.add(cueKey);
        }

        this.setActiveSubtitleTrack(track);
        return cues.length > 0;
    }

    applyHlsAudioTracks(tracks) {
        if (!Array.isArray(tracks) || tracks.length === 0) return;
        this.availableAudioTracks = tracks.map((track, index) => ({
            ...track,
            index,
            language: track.lang || track.language,
            title: track.name || track.title,
            codec: track.audioCodec || track.codec
        }));
        this.audioTrackMode = 'hls';
        const activeIndex = Number(this.hls?.audioTrack);
        this.selectedHlsAudioTrack = activeIndex >= 0 ? activeIndex : 0;
        this.updateAudioTracks();
    }

    getSelectedAudioOptions(streamInfo = this.currentStreamInfo) {
        if (this.audioTrackMode !== 'probe' || !this.audioSelectionExplicit) return {};
        const track = (streamInfo?.audioTracks || this.availableAudioTracks || [])
            .find(candidate => Number(candidate.index) === this.selectedAudioTrackIndex);
        if (!track) return {};
        return {
            audioStreamIndex: Number(track.index),
            audioCodec: track.codec || streamInfo?.audio,
            audioChannels: Number(track.channels) || streamInfo?.audioChannels || 0
        };
    }

    updateAudioTracks() {
        if (!this.audioList) return;
        this.audioList.replaceChildren();

        if (this.availableAudioTracks.length === 0) {
            const defaultOption = document.createElement('button');
            defaultOption.type = 'button';
            defaultOption.className = 'captions-option active';
            defaultOption.textContent = 'Default';
            defaultOption.disabled = true;
            this.audioList.appendChild(defaultOption);
            return;
        }

        this.availableAudioTracks.forEach((track, position) => {
            const option = document.createElement('button');
            option.type = 'button';
            option.className = 'captions-option';
            option.textContent = this.getAudioTrackLabel(track, position);
            const isActive = this.audioTrackMode === 'hls'
                ? position === this.selectedHlsAudioTrack
                : Number(track.index) === this.selectedAudioTrackIndex;
            option.classList.toggle('active', isActive);
            option.disabled = this.audioTrackChanging;
            option.addEventListener('click', event => {
                event.stopPropagation();
                void this.selectAudioTrack(this.audioTrackMode === 'hls' ? position : Number(track.index));
            });
            this.audioList.appendChild(option);
        });
    }

    async selectAudioTrack(index) {
        if (this.audioTrackChanging) return;

        if (this.audioTrackMode === 'hls') {
            if (!this.hls || index < 0 || index >= this.availableAudioTracks.length) return;
            this.hls.audioTrack = index;
            this.selectedHlsAudioTrack = index;
            this.updateAudioTracks();
            this.closeCaptionsMenu();
            return;
        }

        const selectedTrack = this.availableAudioTracks.find(track => Number(track.index) === Number(index));
        if (!selectedTrack || Number(index) === this.selectedAudioTrackIndex) {
            this.closeCaptionsMenu();
            return;
        }

        const previousIndex = this.selectedAudioTrackIndex;
        const previousExplicit = this.audioSelectionExplicit;
        const operationPlayId = this._diagnosticPlayId;
        const resumeAt = this.getCurrentPlaybackTime();
        const streamInfo = this.currentStreamInfo ? { ...this.currentStreamInfo } : {};
        this.audioTrackChanging = true;
        this.selectedAudioTrackIndex = Number(index);
        this.audioSelectionExplicit = true;
        this.updateAudioTracks();
        this.closeCaptionsMenu();

        try {
            this.stopHistoryTracking();
            this.saveProgress();
            await this.stopTranscodeSession();
            this.assertPlaybackRequestCurrent(operationPlayId);
            if (this.hls) {
                this.hls.destroy();
                this.hls = null;
            }
            this.video.pause();
            this.video.removeAttribute('src');
            this.video.load();
            await this.resumeSourceAt(resumeAt);
            await new Promise(resolve => setTimeout(resolve, 250));
            this.assertPlaybackRequestCurrent(operationPlayId);
            await this.startSelectedAudioPlayback(streamInfo, operationPlayId);
        } catch (error) {
            if (error?.name === 'AbortError') return;
            console.warn('[WatchPage] Audio track switch failed; restoring previous playback:', error.message);
            this.selectedAudioTrackIndex = previousIndex;
            this.audioSelectionExplicit = previousExplicit;
            const restorePlayId = this._diagnosticPlayId;
            await this.resumeSourceAt(resumeAt);
            await new Promise(resolve => setTimeout(resolve, 500));
            this.assertPlaybackRequestCurrent(restorePlayId);
            await this.loadVideo(this.sourceUrl, { skipStop: true });
            this.updateTranscodeStatus('warning', 'Audio track unavailable · Restored previous audio');
        } finally {
            this.audioTrackChanging = false;
            this.updateAudioTracks();
            this.startHistoryTracking();
        }
    }

    /**
     * A reload that keeps the viewer's choices (a catch-up seek) plays an
     * explicitly chosen audio track through the same session as choosing it
     * does. A quality limit already carries the track with it.
     */
    hasKeptAudioSelection(streamInfo) {
        return this.playbackQuality === 'auto'
            && Number.isInteger(this.getSelectedAudioOptions(streamInfo).audioStreamIndex);
    }

    async startSelectedAudioPlayback(streamInfo, playId = this._diagnosticPlayId) {
        this.assertPlaybackRequestCurrent(playId);
        const selected = this.getSelectedAudioOptions(streamInfo);
        if (!Number.isInteger(selected.audioStreamIndex)) {
            throw new Error('Selected audio stream is no longer available');
        }

        const configuredResolution = this.playbackQuality !== 'auto'
            ? this.playbackQuality
            : this.settings.maxResolution;
        const configuredHeight = PlaybackQuality.getHeight(configuredResolution);
        const sourceHeight = Number(streamInfo?.height) || 0;
        const needsResolutionEncode = configuredHeight > 0 && sourceHeight > configuredHeight;
        const canCopyVideo = String(streamInfo?.video || '').toLowerCase().includes('h264');
        const mustEncodeVideo = this.settings.forceVideoTranscode || this.settings.upscaleEnabled ||
            needsResolutionEncode || !canCopyVideo;
        const selectedTrack = this.availableAudioTracks.find(track => track.index === selected.audioStreamIndex);
        const trackLabel = this.getAudioTrackLabel(selectedTrack, this.availableAudioTracks.indexOf(selectedTrack));

        this.updateTranscodeStatus('transcoding', `Switching audio · ${trackLabel}`);
        const playlistUrl = await this.startTranscodeSession(this.sourceUrl, {
            videoMode: mustEncodeVideo ? 'encode' : 'copy',
            videoCodec: streamInfo?.video,
            videoHeight: sourceHeight || undefined,
            maxResolution: needsResolutionEncode || this.playbackQuality !== 'auto'
                ? configuredResolution
                : undefined,
            ...selected
        }, playId);
        this.assertPlaybackRequestCurrent(playId);
        this.currentStreamInfo = streamInfo;
        this.playHls(playlistUrl, { playId });
        this.setVolumeFromStorage();
        this.updateTranscodeStatus('transcoding', `Audio · ${trackLabel}`);
    }

    toggleCaptionsMenu() {
        if (this.captionsMenuOpen) {
            this.closeCaptionsMenu();
        } else {
            this.updateAudioTracks();
            this.updateCaptionsTracks();
            this.captionsMenu?.classList.remove('hidden');
            this.captionsMenuOpen = true;
        }
    }

    closeCaptionsMenu() {
        this.captionsMenu?.classList.add('hidden');
        this.captionsMenuOpen = false;
    }

    updateCaptionsTracks() {
        if (!this.captionsList || !this.video) return;

        const tracks = this.video.textTracks;
        this.captionsList.replaceChildren();

        const offOption = document.createElement('button');
        offOption.type = 'button';
        offOption.className = 'captions-option';
        offOption.textContent = 'Off';
        offOption.addEventListener('click', () => this.selectCaptionTrack(-1));
        this.captionsList.appendChild(offOption);

        let anyActive = false;

        for (let i = 0; i < tracks.length; i++) {
            const track = tracks[i];
            if (track.kind === 'subtitles' || track.kind === 'captions') {
                const label = track.label || track.language || `Track ${i + 1}`;
                const probeTrack = Array.from(this.video.querySelectorAll('track[data-nodecast-probe-track]'))
                    .find(element => element.track === track);
                const isActive = track === this.activeSubtitleTrack || track.mode === 'showing' || (
                    probeTrack && Number(probeTrack.dataset.nodecastSubtitleIndex) === this.selectedSubtitleStreamIndex
                );
                const option = document.createElement('button');
                option.type = 'button';
                option.className = 'captions-option';
                option.classList.toggle('active', isActive);
                option.textContent = label;
                option.addEventListener('click', () => this.selectCaptionTrack(i));
                this.captionsList.appendChild(option);
                if (isActive) anyActive = true;
            }
        }

        offOption.classList.toggle('active', !anyActive);
    }

    selectCaptionTrack(index, { automatic = false } = {}) {
        if (!this.video) return;

        if (automatic) {
            this.subtitlePreferenceApplied = true;
        } else {
            this.subtitleSelectionExplicit = true;
        }

        const tracks = this.video.textTracks;

        // A language change or Off selection supersedes any extraction that
        // has not finished yet. Keep at most one subtitle scan active.
        this.cancelProbeSubtitleLoads();
        this.setActiveSubtitleTrack(null);

        // Disable all tracks
        for (let i = 0; i < tracks.length; i++) {
            if (tracks[i].kind === 'subtitles' || tracks[i].kind === 'captions') {
                tracks[i].mode = index < 0 ? 'disabled' : 'hidden';
            }
        }

        // Enable selected track. Embedded subtitles are populated after the
        // active HLS session settles so the media engine cannot clear them.
        if (index >= 0 && index < tracks.length) {
            const probeTrack = Array.from(this.video.querySelectorAll('track[data-nodecast-probe-track]'))
                .find(element => element.track === tracks[index]);
            if (probeTrack) {
                this.selectedSubtitleStreamIndex = Number(probeTrack.dataset.nodecastSubtitleIndex);
                if (this.subtitleWindowCovers(probeTrack, this.getStreamPlaybackTime())) {
                    this.activateProbeSubtitleTrack(probeTrack);
                    this.scheduleSelectedSubtitleRestore();
                } else {
                    void this.loadProbeSubtitleTrack(probeTrack, {
                        windowStart: this.getSubtitleWindowStart(this.getStreamPlaybackTime())
                    });
                }
            } else {
                this.clearSubtitleRestoreTimers();
                this.selectedSubtitleStreamIndex = null;
                this.setActiveSubtitleTrack(tracks[index]);
            }
        } else {
            this.clearSubtitleRestoreTimers();
            this.selectedSubtitleStreamIndex = null;
        }

        // Update UI
        this.updateCaptionsTracks();
        this.closeCaptionsMenu();
    }

    // === Overlay Auto-Hide ===

    showOverlay() {
        this.overlay?.classList.remove('hidden');
        this.overlayVisible = true;
        this.startOverlayTimer();
    }

    hideOverlay() {
        if (!this.video?.paused) {
            this.overlay?.classList.add('hidden');
            this.overlayVisible = false;
        }
    }

    startOverlayTimer() {
        clearTimeout(this.overlayTimeout);
        this.overlayTimeout = setTimeout(() => this.hideOverlay(), 3000);
    }

    // === Keyboard Shortcuts ===

    handleKeyboard(e) {
        // Only handle when watch page is active
        const watchPage = document.getElementById('page-watch');
        if (!watchPage?.classList.contains('active')) return;

        // Don't handle if typing in input
        if (['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;

        switch (e.key) {
            case ' ':
            case 'k':
                e.preventDefault();
                this.togglePlay();
                break;
            case 'ArrowLeft':
                e.preventDefault();
                this.skip(-10);
                this.showOverlay();
                break;
            case 'ArrowRight':
                e.preventDefault();
                this.skip(10);
                this.showOverlay();
                break;
            case 'ArrowUp':
                e.preventDefault();
                this.setVolume(Math.min(100, parseInt(this.volumeSlider.value) + 10));
                this.volumeSlider.value = Math.min(100, parseInt(this.volumeSlider.value) + 10);
                this.showOverlay();
                break;
            case 'ArrowDown':
                e.preventDefault();
                this.setVolume(Math.max(0, parseInt(this.volumeSlider.value) - 10));
                this.volumeSlider.value = Math.max(0, parseInt(this.volumeSlider.value) - 10);
                this.showOverlay();
                break;
            case 'f':
                e.preventDefault();
                this.toggleFullscreen();
                break;
            case 'm':
                e.preventDefault();
                this.toggleMute();
                this.showOverlay();
                break;
            case 'Escape':
                if (document.fullscreenElement) {
                    document.exitFullscreen();
                } else {
                    this.goBack();
                }
                break;
        }
    }

    // === Details Section ===

    renderDetails() {
        if (!this.content) return;

        const isChannel = ['channel', 'catchup'].includes(this.content.type) || !this.content.type; // Default to channel if unknown
        const fallback = isChannel ? 'img/placeholder.png' : 'img/poster-placeholder.jpg';

        this.posterEl.onerror = () => {
            this.posterEl.onerror = null;
            this.posterEl.src = fallback;
        };
        this.posterEl.src = this.content.poster || fallback;
        this.posterEl.alt = this.content.title || '';
        this.contentTitleEl.textContent = this.content.title || '';
        this.yearEl.textContent = this.content.year || '';
        this.ratingEl.textContent = this.content.rating ? `★ ${this.content.rating}` : '';
        this.descriptionEl.textContent = this.content.description || '';
        this.updateDurationDisplay();

        // Update play button text
        if (this.playBtnText) {
            this.playBtnText.textContent = 'Play';
        }
    }

    async checkFavorite() {
        if (!this.content) return;

        try {
            const itemId = this.contentType === 'movie' ? this.content.id : this.content.seriesId;
            const itemType = this.contentType === 'movie' ? 'movie' : 'series';
            const result = await API.favorites.check(this.content.sourceId, itemId, itemType);
            this.isFavorite = result?.isFavorite || false;
            this.updateFavoriteUI();
        } catch (e) {
            console.warn('Could not check favorite status');
        }
    }

    async toggleFavorite() {
        if (!this.content) return;

        const itemId = this.contentType === 'movie' ? this.content.id : this.content.seriesId;
        const itemType = this.contentType === 'movie' ? 'movie' : 'series';

        try {
            if (this.isFavorite) {
                await API.favorites.remove(this.content.sourceId, itemId, itemType);
                this.isFavorite = false;
            } else {
                await API.favorites.add(this.content.sourceId, itemId, itemType);
                this.isFavorite = true;
            }
            this.updateFavoriteUI();
        } catch (e) {
            console.error('Error toggling favorite:', e);
        }
    }

    updateFavoriteUI() {
        const outlineIcon = this.favoriteBtn?.querySelector('.icon-fav-outline');
        const filledIcon = this.favoriteBtn?.querySelector('.icon-fav-filled');

        outlineIcon?.classList.toggle('hidden', this.isFavorite);
        filledIcon?.classList.toggle('hidden', !this.isFavorite);
    }

    scrollToVideo() {
        document.getElementById('page-watch')?.scrollTo({ top: 0, behavior: 'smooth' });
        if (this.video?.paused) {
            this.video.play().catch(console.error);
        }
    }

    // === Recommended Movies ===

    async loadRecommended(sourceId, categoryId) {
        if (!sourceId || !categoryId) {
            this.recommendedSection?.classList.add('hidden');
            return;
        }

        try {
            const movies = await API.proxy.xtream.vodStreams(sourceId, categoryId);
            if (!movies || movies.length === 0) {
                this.recommendedSection?.classList.add('hidden');
                return;
            }

            // Filter out current movie, take first 12
            const filtered = movies
                .filter(m => m.stream_id !== this.content?.id)
                .slice(0, 12);

            this.renderRecommendedGrid(filtered, sourceId);
        } catch (e) {
            console.error('Error loading recommended:', e);
            this.recommendedSection?.classList.add('hidden');
        }
    }

    renderRecommendedGrid(movies, sourceId) {
        if (!this.recommendedGrid) return;

        this.recommendedGrid.innerHTML = movies.map(movie => `
            <div class="watch-recommended-card" data-id="${escapeHtml(movie.stream_id)}" data-source="${escapeHtml(sourceId)}">
                <img src="${escapeHtml(movie.stream_icon || movie.cover || 'img/placeholder.png')}"
                     alt="${escapeHtml(movie.name)}" 
                     onerror="this.onerror=null;this.src='img/placeholder.png'" loading="lazy">
                <p>${escapeHtml(movie.name)}</p>
            </div>
        `).join('');

        // Click handlers
        this.recommendedGrid.querySelectorAll('.watch-recommended-card').forEach(card => {
            card.addEventListener('click', () => this.playRecommendedMovie(card.dataset.id, parseInt(card.dataset.source)));
        });
    }

    async playRecommendedMovie(streamId, sourceId) {
        try {
            // Fetch movie details
            const movies = await API.proxy.xtream.vodStreams(sourceId);
            const movie = movies?.find(m => m.stream_id == streamId);

            if (!movie) return;

            const container = movie.container_extension || 'mp4';
            const result = await API.proxy.xtream.getStreamUrl(sourceId, streamId, 'movie', container);

            if (result?.url) {
                this.play({
                    type: 'movie',
                    id: movie.stream_id,
                    title: movie.name,
                    poster: movie.stream_icon || movie.cover,
                    description: movie.plot || '',
                    year: movie.year,
                    rating: movie.rating,
                    sourceId: sourceId,
                    categoryId: movie.category_id,
                    containerExtension: container,
                    duration: movie.duration_secs ?? movie.duration
                }, result.url);
            }
        } catch (e) {
            console.error('Error playing recommended movie:', e);
        }
    }

    // === Series Episodes ===

    renderEpisodes() {
        if (!this.seriesInfo?.episodes || !this.seasonsContainer) return;

        const seasons = Object.keys(this.seriesInfo.episodes).sort((a, b) => parseInt(a) - parseInt(b));

        this.seasonsContainer.innerHTML = seasons.map(seasonNum => {
            const episodes = this.seriesInfo.episodes[seasonNum];
            const isCurrentSeason = parseInt(seasonNum) === parseInt(this.currentSeason);

            return `
                <div class="watch-season-group">
                    <div class="watch-season-header ${isCurrentSeason ? '' : 'collapsed'}">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon">
                            <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"/>
                        </svg>
                        <span class="watch-season-name">Season ${escapeHtml(seasonNum)}</span>
                        <span class="watch-season-count">${escapeHtml(episodes.length)} episodes</span>
                    </div>
                    <div class="watch-episode-list">
                        ${episodes.map(ep => {
                const isActive = parseInt(seasonNum) === parseInt(this.currentSeason) &&
                    parseInt(ep.episode_num) === parseInt(this.currentEpisode);
                return `
                                <div class="watch-episode-item ${isActive ? 'active' : ''}" 
                                     data-episode-id="${escapeHtml(ep.id)}" 
                                     data-season="${escapeHtml(seasonNum)}"
                                     data-episode="${escapeHtml(ep.episode_num)}"
                                     data-container="${escapeHtml(ep.container_extension || 'mp4')}">
                                    <span class="watch-episode-num">E${escapeHtml(ep.episode_num)}</span>
                                    <span class="watch-episode-title">${escapeHtml(ep.title || `Episode ${ep.episode_num}`)}</span>
                                    <span class="watch-episode-duration">${escapeHtml(ep.duration || '')}</span>
                                </div>
                            `;
            }).join('')}
                    </div>
                </div>
            `;
        }).join('');

        // Season header toggle
        this.seasonsContainer.querySelectorAll('.watch-season-header').forEach(header => {
            header.addEventListener('click', () => {
                header.classList.toggle('collapsed');
            });
        });

        // Episode click handlers
        this.seasonsContainer.querySelectorAll('.watch-episode-item').forEach(ep => {
            ep.addEventListener('click', () => this.playEpisodeFromList(ep));
        });
    }

    async playEpisodeFromList(episodeEl) {
        const episodeId = episodeEl.dataset.episodeId;
        const seasonNum = episodeEl.dataset.season;
        const episodeNum = episodeEl.dataset.episode;
        const container = episodeEl.dataset.container || 'mp4';
        const episode = this.seriesInfo?.episodes?.[seasonNum]?.find(ep => (
            String(ep.id) === String(episodeId)
        ));

        try {
            const result = await API.proxy.xtream.getStreamUrl(this.content.sourceId, episodeId, 'series', container);

            if (result?.url) {
                const episodeTitle = episodeEl.querySelector('.watch-episode-title')?.textContent || `Episode ${episodeNum}`;

                this.play({
                    type: 'series',
                    id: episodeId,
                    title: this.content.title,
                    subtitle: `S${seasonNum} E${episodeNum} - ${episodeTitle}`,
                    poster: this.content.poster,
                    description: this.content.description,
                    year: this.content.year,
                    rating: this.content.rating,
                    sourceId: this.content.sourceId,
                    seriesId: this.content.seriesId,
                    seriesInfo: this.seriesInfo,
                    currentSeason: seasonNum,
                    currentEpisode: episodeNum,
                    containerExtension: container,
                    duration: episode?.duration_secs ?? episode?.duration
                }, result.url);
            }
        } catch (e) {
            console.error('Error playing episode:', e);
        }
    }

    // === Next Episode ===

    getNextEpisode() {
        if (!this.seriesInfo?.episodes || !this.currentSeason || !this.currentEpisode) return null;

        const seasons = Object.keys(this.seriesInfo.episodes).sort((a, b) => parseInt(a) - parseInt(b));
        const currentSeasonEpisodes = this.seriesInfo.episodes[this.currentSeason] || [];

        // Find next episode in current season
        const currentEpIndex = currentSeasonEpisodes.findIndex(ep =>
            parseInt(ep.episode_num) === parseInt(this.currentEpisode)
        );

        if (currentEpIndex >= 0 && currentEpIndex < currentSeasonEpisodes.length - 1) {
            return {
                ...currentSeasonEpisodes[currentEpIndex + 1],
                seasonNum: this.currentSeason
            };
        }

        // Try next season
        const currentSeasonIndex = seasons.indexOf(String(this.currentSeason));
        if (currentSeasonIndex >= 0 && currentSeasonIndex < seasons.length - 1) {
            const nextSeason = seasons[currentSeasonIndex + 1];
            const nextSeasonEpisodes = this.seriesInfo.episodes[nextSeason];
            if (nextSeasonEpisodes?.length > 0) {
                return {
                    ...nextSeasonEpisodes[0],
                    seasonNum: nextSeason
                };
            }
        }

        return null;
    }

    showNextEpisodePanel(nextEp) {
        if (!this.nextEpisodePanel) return;

        this.nextEpisodeTitle.textContent = `S${nextEp.seasonNum} E${nextEp.episode_num} - ${nextEp.title || `Episode ${nextEp.episode_num}`}`;
        this.nextEpisodePanel.classList.remove('hidden');
        this.nextEpisodePanel.nextEpisodeData = nextEp;

        // Start countdown
        this.nextEpisodeCountdown = 10;
        this.nextCountdown.textContent = this.nextEpisodeCountdown;

        this.nextEpisodeInterval = setInterval(() => {
            this.nextEpisodeCountdown--;
            this.nextCountdown.textContent = this.nextEpisodeCountdown;

            if (this.nextEpisodeCountdown <= 0) {
                this.playNextEpisode();
            }
        }, 1000);
    }

    async playNextEpisode() {
        // Save next episode data BEFORE canceling (cancel clears the data)
        const nextEp = this.nextEpisodePanel?.nextEpisodeData;

        this.cancelNextEpisode();

        if (!nextEp) return;

        try {
            const container = nextEp.container_extension || 'mp4';
            const result = await API.proxy.xtream.getStreamUrl(this.content.sourceId, nextEp.id, 'series', container);

            if (result?.url) {
                this.play({
                    type: 'series',
                    id: nextEp.id,
                    title: this.content.title,
                    subtitle: `S${nextEp.seasonNum} E${nextEp.episode_num} - ${nextEp.title || `Episode ${nextEp.episode_num}`}`,
                    poster: this.content.poster,
                    description: this.content.description,
                    year: this.content.year,
                    rating: this.content.rating,
                    sourceId: this.content.sourceId,
                    seriesId: this.content.seriesId,
                    seriesInfo: this.seriesInfo,
                    currentSeason: nextEp.seasonNum,
                    currentEpisode: nextEp.episode_num,
                    containerExtension: container,
                    duration: nextEp.duration_secs ?? nextEp.duration
                }, result.url);
            }
        } catch (e) {
            console.error('Error playing next episode:', e);
        }
    }

    cancelNextEpisode() {
        clearInterval(this.nextEpisodeInterval);
        this.nextEpisodePanel?.classList.add('hidden');
        this.nextEpisodeShowing = false;
        this.nextEpisodeDismissed = true; // Prevent re-triggering
        if (this.nextEpisodePanel) {
            this.nextEpisodePanel.nextEpisodeData = null;
        }
    }

    // === Catch-up ===

    /**
     * Resolve the provider recording of a past programme on an
     * archive-enabled channel, starting `offset` seconds into it. Throws when
     * the provider's guide says it did not keep the programme, before
     * anything is stopped.
     */
    async prepareCatchup(channel, programme, { offset = 0, returnPage = null } = {}) {
        const programmeStart = Date.parse(programme?.start);
        const programmeStop = Date.parse(programme?.stop);
        if (!channel || !Number.isFinite(programmeStart) || !Number.isFinite(programmeStop)) {
            throw new Error('This programme cannot be played from the archive.');
        }
        const requestedStart = programmeStart + Math.max(0, Number(offset) || 0) * 1000;
        const result = await API.proxy.xtream.getCatchupUrl(
            channel.sourceId,
            channel.streamId,
            new Date(requestedStart).toISOString(),
            new Date(programmeStop).toISOString()
        );
        const providerStart = Date.parse(result?.providerStart);
        if (!result?.url || !Number.isFinite(providerStart)) {
            throw new Error('The provider archive did not return a stream.');
        }

        const startLabel = new Date(programmeStart).toLocaleString([], {
            weekday: 'short', hour: '2-digit', minute: '2-digit'
        });
        return {
            url: result.url,
            content: {
                type: 'catchup',
                id: `catchup:${channel.sourceId}:${channel.streamId}:${programmeStart}`,
                title: programme.title || 'Programme',
                subtitle: `${channel.name || 'Channel'} · ${startLabel}`,
                description: programme.description || '',
                poster: channel.tvgLogo
                    ? (window.app?.epgGuide?.getProxiedImageUrl?.(channel.tvgLogo) || channel.tvgLogo)
                    : null,
                sourceId: channel.sourceId,
                containerExtension: 'ts',
                durationSeconds: (programmeStop - programmeStart) / 1000,
                // Providers address whole minutes and cannot seek within a
                // recording, so playback begins at the minute that holds the
                // requested position.
                catchupStreamOffset: (providerStart - programmeStart) / 1000,
                returnPage: returnPage || this.catchup?.returnPage || 'guide',
                catchup: { channel, programme, returnPage: returnPage || this.catchup?.returnPage || 'guide' }
            }
        };
    }

    /**
     * Stop the managed sessions of both players and wait until the server
     * has closed them, and with them their provider connections. Starting
     * the next stream first can be refused by a provider account limited to
     * one stream. Direct and remux streams close with their browser request.
     */
    async releaseProviderStreams({ isCurrent = () => true } = {}) {
        const livePlayer = this.app?.player;
        const release = async () => {
            if (livePlayer?.currentSessionId) {
                livePlayer.stop?.({ skipSessionCleanup: true });
            }
            await Promise.all([
                this.stopTranscodeSession(),
                livePlayer?.stopTranscodeSession?.(),
                // Deletions started earlier, by an overlapping seek or a stop.
                ...(this.pendingSessionTeardowns || []),
                ...(livePlayer?.pendingSessionTeardowns || [])
            ]);
        };
        await release();
        // A session start still waiting for the server already holds a
        // provider connection: wait for it, then close what it opened. A
        // superseded start deletes its own session before it settles.
        // The caller's action may have been replaced while waiting; its
        // follow-up cleanup must then not stop the newer playback.
        for (let round = 0; round < 5; round++) {
            const starts = [...(this.pendingSessionStarts || []), ...(livePlayer?.pendingSessionStarts || [])];
            if (starts.length === 0) break;
            await Promise.all(starts);
            if (!isCurrent()) return;
            await release();
        }
    }

    /**
     * A recording can start seconds before its first keyframe, and the
     * browser waits at the empty start of the stream. Begin at the picture.
     */
    skipToFirstPicture() {
        const { video } = this;
        if (!this.catchup || !video?.buffered.length) return;
        const start = video.buffered.start(0);
        if (video.currentTime < start && video.readyState < 2) video.currentTime = start;
    }

    /**
     * Continue the current source at a content position when its stream is
     * restarted. A recording is requested again from that position.
     */
    async resumeSourceAt(position) {
        this.resumeTime = Math.max(0, position - this.catchupStreamOffset);
        if (!this.catchup || this.resumeTime === 0) return;
        const { channel, programme } = this.catchup;
        const playId = this._diagnosticPlayId;
        try {
            const { url, content } = await this.prepareCatchup(channel, programme, { offset: position });
            if (this._diagnosticPlayId !== playId) return;
            this.sourceUrl = url;
            this.catchupStreamOffset = content.catchupStreamOffset;
            this.resumeTime = 0;
        } catch (error) {
            // The server can still read the current recording up to there.
            console.warn('[WatchPage] Could not request the recording again:', error.message);
        }
    }

    /**
     * Playback starts on whole minutes. A short skip forward must not land
     * before the current position, so it moves on to the next minute.
     */
    catchupSeekTarget(target, limit) {
        const minute = 60;
        const start = Date.parse(this.catchup.programme.start) / 1000;
        const current = this.getCurrentPlaybackTime();
        const begin = Math.floor((start + target) / minute) * minute - start;
        if (target <= current || begin > current) return target;
        return begin + minute <= limit ? begin + minute : target;
    }

    async playCatchup(channel, programme, options = {}) {
        const prepared = await this.prepareCatchup(channel, programme, options);
        await this.play(prepared.content, prepared.url);
    }

    async seekCatchup(requestedTime) {
        const duration = this.getPlaybackDuration();
        const { channel, programme } = this.catchup;
        // An ongoing programme is only archived up to the present.
        const archivedUntil = (Date.now() - Date.parse(programme.start)) / 1000 - 60;
        // The archive is requested up to the programme's end, so a request
        // must start before it: the end itself plays the final second.
        const limit = Math.max(0, Math.min((duration || 0) - 1, archivedUntil));
        const target = Math.max(0, Math.min(Number(requestedTime) || 0, limit));
        // Only the latest request may go on to replace playback or clear the
        // seek state; see beginCatchupRequest().
        let request = this.beginCatchupRequest();
        const latestSeek = () => this.catchupRequest === request;

        // Positions the current stream already holds are seeked in place,
        // unless that stream's session is already being deleted.
        const streamStart = this.catchupStreamOffset + this.playbackTimeOffset;
        const mediaTarget = target - streamStart;
        const seekable = this.sessionRetired ? null : this.video.seekable;
        for (let index = 0; seekable && index < seekable.length; index++) {
            if (mediaTarget >= seekable.start(index) && mediaTarget <= seekable.end(index)) {
                // This replaces any earlier seek still waiting for the provider.
                this.seekChanging = false;
                this.pendingSeekProgress = null;
                this.hideLoading();
                this.video.currentTime = mediaTarget;
                return;
            }
        }

        // Anything else is requested from the provider at the new position.
        // A reload still in flight has paused the element; its intent counts.
        this.playingIntent = this.isPlaybackIntended();
        this.seekChanging = true;
        this.pendingSeekProgress = target;
        this.showLoading();
        // Before the current stream is released, a newer request (another
        // seek, a guide start, Watch live, or a stop such as Back), another
        // programme or leaving the Watch page cancels the seek. An older
        // committed reload of the same programme does not: it only fills the
        // gap until this one is ready. Once this seek commits, only a newer
        // committed transition or another playback replaces it.
        let commit = null;
        let committedPlayId = null;
        const replaced = () => (commit === null
            ? !latestSeek()
            : this.catchupCommit !== commit || this._diagnosticPlayId !== committedPlayId)
            || this.catchup?.programme !== programme;
        const superseded = () => replaced() || this.app?.currentPage !== 'watch';
        try {
            let prepared;
            try {
                prepared = await this.prepareCatchup(channel, programme, {
                    offset: this.catchupSeekTarget(target, limit)
                });
            } catch (error) {
                if (superseded()) {
                    // Cancelled before anything changed: the current stream
                    // plays on, so its loading indicator goes, unless a newer
                    // operation owns it.
                    if (latestSeek()) this.hideLoading();
                    return;
                }
                console.warn('[WatchPage] Catch-up seek failed:', error.message);
                this.hideLoading();
                this.updateTranscodeStatus('warning', 'Seek unavailable in the provider archive');
                return;
            }
            if (superseded()) {
                if (latestSeek()) this.hideLoading();
                return;
            }
            // Releasing stops the current stream, so from here the reload is
            // completed even if the viewer leaves the Watch page meanwhile:
            // playback continues in the background as it would have.
            ({ request, commit } = this.commitCatchupTransition());
            committedPlayId = this._diagnosticPlayId;
            await this.releaseProviderStreams({ isCurrent: () => !replaced() });
            if (replaced()) return;
            // Play/Pause and track or quality choices made while the provider
            // answered apply: read them when the new stream is committed.
            const selections = {
                playbackQuality: this.playbackQuality,
                audioTrackIndex: this.selectedAudioTrackIndex,
                audioSelectionExplicit: this.audioSelectionExplicit,
                subtitleStreamIndex: this.selectedSubtitleStreamIndex,
                subtitleSelectionExplicit: this.subtitleSelectionExplicit,
                subtitlePreferenceApplied: this.subtitlePreferenceApplied
            };
            await this.play(prepared.content, prepared.url, {
                autoPlay: this.isPlaybackIntended(),
                selections,
                navigate: this.app?.currentPage === 'watch'
            });
        } catch (error) {
            if (error?.name !== 'AbortError') {
                console.warn('[WatchPage] Catch-up playback failed after seeking:', error.message);
            }
        } finally {
            if (latestSeek()) {
                this.seekChanging = false;
                this.pendingSeekProgress = null;
            }
        }
    }

    /**
     * Catch-up seeks, guide starts and Watch live can overlap while the
     * provider answers or a session closes. A request counter decides which
     * pending answer is still wanted: only the latest request goes on. A
     * commit counter is taken once a transition starts closing the current
     * stream: an earlier commit then yields to it, but not to a request that
     * fails before committing, so a failed newer seek cannot leave nothing
     * playing.
     */
    beginCatchupRequest() {
        this.catchupRequest = (this.catchupRequest || 0) + 1;
        return this.catchupRequest;
    }

    commitCatchupTransition() {
        const request = this.beginCatchupRequest();
        this.catchupCommit = (this.catchupCommit || 0) + 1;
        return { request, commit: this.catchupCommit };
    }

    /** Leave the recording and play the same channel live. */
    async watchCatchupChannelLive() {
        const channel = this.catchup?.channel;
        if (!channel) return;
        // Start closing a managed archive session now and wait for it before
        // live playback opens the account's stream; stop() still cancels a
        // pending seek at once.
        let selection;
        let watchPlayback;
        // Watch live commits at once: it replaces pending seeks and earlier
        // committed transitions, and a later committed one replaces it.
        const { commit } = this.commitCatchupTransition();
        // Any channel selection or other playback meanwhile wins, also when
        // it selects the channel that was already current. Leaving Live TV
        // does not: the archive is already stopped, and live playback then
        // continues in the background like other playback.
        const isCurrent = () => this.catchupCommit === commit
            && this.app.channelList?.selectionGeneration === selection
            && this._diagnosticPlayId === watchPlayback;
        const released = this.releaseProviderStreams({ isCurrent });
        this.stop({ saveHistory: false });
        watchPlayback = this._diagnosticPlayId;
        this.app.navigateTo('live');
        selection = this.app.channelList?.selectionGeneration;
        await released;
        if (!isCurrent()) return;
        try {
            await this.app.channelList?.playChannelRecord(channel);
        } catch (error) {
            console.error('[WatchPage] Could not start the live channel:', error);
        }
    }

    // === Navigation ===

    async goBack() {
        this.stopHistoryTracking();
        await this.saveProgress({ allowPaused: true });
        this.stop({ saveHistory: false });
        this.cancelNextEpisode();

        // Navigate to the page we came from (stored in returnPage)
        // We don't use history.back() because we used replaceHistory when navigating here
        this.app.navigateTo(this.returnPage || 'movies');
    }

    show() {
        // Called when page becomes visible
    }

    hide() {
        // Called when page becomes hidden
        // Don't stop playback here - allow background playback
        this.cancelNextEpisode();
    }
    // ============================================================
    // Watch History Tracking
    // ============================================================

    startHistoryTracking() {
        this.stopHistoryTracking(); // Clear existing if any
        this.historyInterval = setInterval(() => this.saveProgress(), 10000); // 10s
    }

    stopHistoryTracking() {
        if (this.historyInterval) {
            clearInterval(this.historyInterval);
            this.historyInterval = null;
        }
    }

    async saveProgress({ allowPaused = false, progressOverride = null } = {}) {
        if (!this.content || !this.video || (!allowPaused && this.video.paused)) return;
        // Archive recordings are not part of the watch history.
        if (this.catchup) return;

        const effectiveOverride = progressOverride ?? this.pendingSeekProgress;
        const hasProgressOverride = effectiveOverride !== null
            && effectiveOverride !== undefined
            && Number.isFinite(Number(effectiveOverride));
        const progress = Math.floor(hasProgressOverride
            ? Math.max(0, Number(effectiveOverride))
            : this.getCurrentPlaybackTime());
        const duration = Math.floor(this.getPlaybackDuration());

        if (isNaN(progress) || isNaN(duration) || duration <= 0) return;

        try {
            const data = {
                title: this.content.title || 'Unknown Title',
                subtitle: this.content.subtitle || (this.content.type === 'movie' ? 'Movie' : 'Series'),
                poster: this.content.poster,
                sourceId: this.content.sourceId,
                containerExtension: this.containerExtension,
                // Series-specific fields for next episode functionality
                seriesId: this.content.seriesId || null,
                currentSeason: this.currentSeason || null,
                currentEpisode: this.currentEpisode || null
            };

            await window.API.request('POST', '/history', {
                id: this.content.id,
                type: this.content.type === 'movie' ? 'movie' : 'episode',
                sourceId: this.content.sourceId,
                progress,
                duration,
                data
            });
        } catch (err) {
            console.warn('[History] Failed to save progress:', err);
        }
    }
}

window.WatchPage = WatchPage;
