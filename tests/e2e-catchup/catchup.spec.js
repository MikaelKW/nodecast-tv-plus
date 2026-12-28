const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');

const fixtureBaseUrl = `http://127.0.0.1:${process.env.NODECAST_TEST_FIXTURE_PORT || 3231}`;
const providerTimeZone = 'Europe/Amsterdam';
// Fixed for the fixture server's lifetime: Playwright starts a new worker,
// and so reloads this file, after a failed test.
const adminPassword = 'catchup-fixture-admin-password';

function providerTime(date) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: providerTimeZone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}:${parts.hour}-${parts.minute}`;
}

async function catchupRequests() {
    return (await fetch(`${fixtureBaseUrl}/catchup-requests`)).json();
}

async function singleStreamConnections(username) {
    const query = new URLSearchParams({ username });
    return (await fetch(`${fixtureBaseUrl}/single-stream-connections?${query}`)).json();
}

async function signIn(page) {
    const setup = await page.request.post('/api/auth/setup', {
        data: { username: 'catchup-admin', password: adminPassword, passwordConfirmation: adminPassword }
    });
    if (setup.status() !== 201) {
        const login = await page.request.post('/api/auth/login', {
            data: { username: 'catchup-admin', password: adminPassword }
        });
        expect(login.ok()).toBe(true);
    }
    await page.goto('/');
}

async function addArchiveSource(page, username) {
    const source = await page.evaluate(async values => {
        const response = await fetch('/api/sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'xtream', name: 'Archive Provider', ...values })
        });
        if (!response.ok) throw new Error(`Source creation failed: ${response.status}`);
        return response.json();
    }, {
        url: `${fixtureBaseUrl}/xtream`,
        username,
        password: crypto.randomBytes(16).toString('base64url')
    });
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch('/api/sources/status');
        if (!response.ok) return `http-${response.status}`;
        const statuses = await response.json();
        return statuses.find(status => status.source_id === id && status.type === 'all')?.status || 'pending';
    }, source.id), { timeout: 45_000 }).toBe('success');
    return source;
}

async function removeSource(page, id) {
    const status = await page.evaluate(async sourceId => (
        await fetch(`/api/sources/${sourceId}`, { method: 'DELETE' })
    ).status, id);
    expect(status).toBeLessThan(300);
}

// The guide two hours back, where the archived programme is in view.
async function openGuideInThePast(page) {
    await page.evaluate(() => window.app.navigateTo('guide'));
    await page.locator('#guide-prev').click();
    await page.locator('#guide-prev').click();
}

test('a past programme plays from the provider archive and can be sought', async ({ page }) => {
    const browserErrors = [];
    page.on('pageerror', error => browserErrors.push(error.message));

    await signIn(page);
    const source = await addArchiveSource(page, `catchup-${crypto.randomBytes(8).toString('hex')}`);
    await page.reload();
    await openGuideInThePast(page);

    const archived = page.locator('.epg-program.catchup', { hasText: 'Archived Test Programme' });
    await expect(archived).toBeVisible();
    await expect(archived.locator('.epg-catchup-badge')).toBeVisible();
    const programmeStart = new Date(await archived.getAttribute('data-start'));

    // Watch on one programme, then closing its dialog and opening another
    // before the server answers: the late answer neither starts the first
    // programme nor closes the second dialog.
    const current = page.locator('.epg-program.catchup', { hasText: 'Current Test Programme' });
    let releaseWatch;
    const watchHeld = new Promise(resolve => { releaseWatch = resolve; });
    let heldWatchRequests = 0;
    await page.route('**/api/proxy/xtream/*/catchup/**', async route => {
        heldWatchRequests += 1;
        await watchHeld;
        await route.continue();
    });
    await archived.click();
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => heldWatchRequests).toBe(1);
    await page.locator('#modal-close').click();
    await expect(page.locator('#modal')).not.toHaveClass(/active/);
    await current.click();
    await expect(page.locator('#modal-title')).toHaveText('Current Test Programme');
    releaseWatch();
    await page.waitForTimeout(2000);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');
    await expect(page.locator('#modal')).toHaveClass(/active/);
    await expect(page.locator('#modal-title')).toHaveText('Current Test Programme');
    await expect(page.locator('#modal-catchup-watch')).toBeEnabled();
    await expect(page.locator('#page-guide')).toHaveClass(/active/);
    await expect(page.locator('#page-watch')).not.toHaveClass(/active/);
    expect(await catchupRequests()).toEqual([]);
    await page.locator('#modal-close').click();

    // Leaving the guide, as browser Back does, while the answer is pending
    // also cancels the start, even though the shared dialog stays open.
    let releaseLeave;
    const leaveHeld = new Promise(resolve => { releaseLeave = resolve; });
    heldWatchRequests = 0;
    await page.route('**/api/proxy/xtream/*/catchup/**', async route => {
        heldWatchRequests += 1;
        await leaveHeld;
        await route.continue();
    });
    await archived.click();
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => heldWatchRequests).toBe(1);
    await page.evaluate(() => window.app.navigateTo('live'));
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    releaseLeave();
    await page.waitForTimeout(2000);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    await expect(page.locator('#page-watch')).not.toHaveClass(/active/);
    expect(await catchupRequests()).toEqual([]);
    await page.evaluate(() => document.getElementById('modal').classList.remove('active'));
    await openGuideInThePast(page);

    // Two starts committed while the same session deletion is pending: the
    // later choice plays, whichever finishes waiting first.
    await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const release = watch.releaseProviderStreams.bind(watch);
        window.__commitReleases = 0;
        watch.releaseProviderStreams = (...args) => {
            window.__commitReleases += 1;
            return release(...args);
        };
        watch.pendingSessionTeardowns.add(new Promise(resolve => { window.__finishSharedTeardown = resolve; }));
    });
    await archived.click();
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => page.evaluate(() => window.__commitReleases)).toBe(1);
    await current.click();
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => page.evaluate(() => window.__commitReleases)).toBe(2);
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishSharedTeardown();
    });
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.content?.title)).toBe('Current Test Programme');
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => window.app.pages.watch.content?.title)).toBe('Current Test Programme');

    // A seek and then a guide start waiting behind the same deletion: the
    // guide start is the later choice and plays.
    await expect(page.locator('#page-watch')).toHaveClass(/active/);
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.add(new Promise(resolve => { window.__finishSeekStartTeardown = resolve; }));
    });
    const releasesBeforeSeek = await page.evaluate(() => window.__commitReleases);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(300); });
    await expect.poll(() => page.evaluate(() => window.__commitReleases)).toBe(releasesBeforeSeek + 1);
    await openGuideInThePast(page);
    await archived.click();
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => page.evaluate(() => window.__commitReleases)).toBe(releasesBeforeSeek + 2);
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishSeekStartTeardown();
    });
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.content?.title)).toBe('Archived Test Programme');
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => window.app.pages.watch.content?.title)).toBe('Archived Test Programme');
    await page.evaluate(() => window.app.pages.watch.stop({ saveHistory: false }));
    await openGuideInThePast(page);

    // A newer guide choice still waiting for the provider while an older
    // committed start finishes: the older one loads in the background and
    // the newer one then plays.
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.add(new Promise(resolve => { window.__finishOlderStart = resolve; }));
    });
    const releasesBeforeOlder = await page.evaluate(() => window.__commitReleases);
    await archived.click();
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => page.evaluate(() => window.__commitReleases)).toBe(releasesBeforeOlder + 1);
    let releaseNewerStart;
    const newerStartHeld = new Promise(resolve => { releaseNewerStart = resolve; });
    let newerStartRequests = 0;
    await page.route('**/api/proxy/xtream/*/catchup/**', async route => {
        newerStartRequests += 1;
        await newerStartHeld;
        await route.continue();
    });
    await current.click();
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => newerStartRequests).toBe(1);
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishOlderStart();
    });
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.content?.title)).toBe('Archived Test Programme');
    await expect(page.locator('#page-guide')).toHaveClass(/active/);
    await expect(page.locator('#modal-title')).toHaveText('Current Test Programme');
    releaseNewerStart();
    await expect(page.locator('#page-watch')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.content?.title)).toBe('Current Test Programme');
    await page.unroute('**/api/proxy/xtream/*/catchup/**');
    await page.evaluate(() => window.app.pages.watch.stop({ saveHistory: false }));
    await openGuideInThePast(page);

    await archived.click();
    await expect(page.locator('#modal')).toContainText('The provider keeps 2 days of this channel.');
    // Once the current stream is being closed for the start, closing the
    // dialog no longer cancels it: a pending session deletion holds the
    // start while the viewer closes the dialog.
    await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const release = watch.releaseProviderStreams.bind(watch);
        window.__releasing = 0;
        watch.releaseProviderStreams = (...args) => {
            window.__releasing += 1;
            return release(...args);
        };
        watch.pendingSessionTeardowns.add(new Promise(resolve => { window.__finishStartTeardown = resolve; }));
    });
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => page.evaluate(() => window.__releasing)).toBe(1);
    // Closing the dialog and even leaving the guide no longer cancel it: the
    // programme starts in the background, as other playback continues there.
    await page.evaluate(() => document.getElementById('modal').classList.remove('active'));
    await page.evaluate(() => window.app.navigateTo('home'));
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishStartTeardown();
    });
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.content?.title)).toBe('Archived Test Programme');
    await expect.poll(() => page.evaluate(() => document.querySelector('#watch-video')?.currentTime || 0)).toBeGreaterThan(1);
    expect(await page.evaluate(() => window.app.currentPage)).toBe('home');
    await page.evaluate(() => window.app.navigateTo('watch'));

    await expect(page.locator('#page-watch')).toHaveClass(/active/);
    await expect(page.locator('#watch-title')).toHaveText('Archived Test Programme');
    await expect(page.locator('#watch-live-btn')).toBeVisible();
    await expect(page.locator('#watch-favorite-btn')).toBeHidden();
    await expect.poll(() => page.evaluate(() => document.querySelector('#watch-video')?.currentTime || 0)).toBeGreaterThan(1);

    // The provider is asked for the programme in its own time zone.
    let requests = await catchupRequests();
    expect(requests.some(path => path.endsWith(`/60/${providerTime(programmeStart)}/1501.ts`))).toBe(true);
    // The programme's full length is shown, not the length of the stream.
    expect(await page.evaluate(() => window.app.pages.watch.getPlaybackDuration())).toBe(3600);

    // Seeking past what the stream holds requests the archive from there.
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(1800));
    const seekStart = providerTime(new Date(programmeStart.getTime() + 30 * 60 * 1000));
    await expect.poll(async () => (await catchupRequests())
        .some(path => path.endsWith(`/30/${seekStart}/1501.ts`))).toBe(true);
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThanOrEqual(1800);
    await expect(page.locator('#watch-title')).toHaveText('Archived Test Programme');

    // A seek while paused keeps playback paused on the new stream.
    await page.evaluate(() => document.querySelector('#watch-video').pause());
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(2400));
    const pausedSeekStart = providerTime(new Date(programmeStart.getTime() + 40 * 60 * 1000));
    await expect.poll(async () => (await catchupRequests())
        .some(path => path.endsWith(`/20/${pausedSeekStart}/1501.ts`))).toBe(true);
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThanOrEqual(2400);
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => document.querySelector('#watch-video').paused)).toBe(true);

    // A second paused seek while the first is still loading stays paused,
    // also when the first, superseded load finishes after it.
    let releaseFirstProbe;
    const firstProbeHeld = new Promise(resolve => { releaseFirstProbe = resolve; });
    let probes = 0;
    await page.route('**/api/probe?**', async route => {
        probes += 1;
        if (probes === 1) await firstProbeHeld;
        await route.continue();
    });
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(1500); });
    await expect.poll(() => probes).toBe(1);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(2100); });
    await expect.poll(() => probes).toBe(2);
    releaseFirstProbe();
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThanOrEqual(2100);
    await page.waitForTimeout(2000);
    await page.unroute('**/api/probe?**');
    expect(await page.evaluate(() => document.querySelector('#watch-video').paused)).toBe(true);
    await page.evaluate(() => document.querySelector('#watch-video').play());
    await expect.poll(() => page.evaluate(() => document.querySelector('#watch-video').paused)).toBe(false);

    // The same while playing: the reload in flight has paused the element,
    // but the second seek keeps the viewer's intent and playback resumes.
    let releasePlayingProbe;
    const playingProbeHeld = new Promise(resolve => { releasePlayingProbe = resolve; });
    let playingProbes = 0;
    await page.route('**/api/probe?**', async route => {
        playingProbes += 1;
        if (playingProbes === 1) await playingProbeHeld;
        await route.continue();
    });
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(1500); });
    await expect.poll(() => playingProbes).toBe(1);
    expect(await page.evaluate(() => document.querySelector('#watch-video').paused)).toBe(true);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(2100); });
    await expect.poll(() => playingProbes).toBe(2);
    releasePlayingProbe();
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThan(2102);
    await page.unroute('**/api/probe?**');
    await expect.poll(() => page.evaluate(() => document.querySelector('#watch-video').paused)).toBe(false);

    // Holds selected requests to an endpoint until released, counting all.
    const holdRequests = async (pattern, heldNumbers) => {
        const state = { count: 0, releases: {} };
        await page.route(pattern, async route => {
            state.count += 1;
            const number = state.count;
            if (heldNumbers.includes(number)) {
                await new Promise(resolve => { state.releases[number] = resolve; });
            }
            await route.continue();
        });
        return state;
    };
    const watchState = () => page.evaluate(() => ({
        time: window.app.pages.watch.getCurrentPlaybackTime(),
        paused: document.querySelector('#watch-video').paused
    }));

    // Pause pressed while the provider prepares a seek is kept.
    let prepare = await holdRequests('**/api/proxy/xtream/*/catchup/**', [1]);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(2700); });
    await expect.poll(() => prepare.count).toBe(1);
    await page.evaluate(() => window.app.pages.watch.togglePlay());
    prepare.releases[1]();
    await expect.poll(async () => (await watchState()).time).toBeGreaterThanOrEqual(2700);
    await page.waitForTimeout(2000);
    expect((await watchState()).paused).toBe(true);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');

    // Play pressed while a paused seek is prepared is kept as well, also
    // when the old stream can no longer play (for example, it has ended).
    prepare = await holdRequests('**/api/proxy/xtream/*/catchup/**', [1]);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(1200); });
    await expect.poll(() => prepare.count).toBe(1);
    await page.evaluate(() => {
        const video = document.querySelector('#watch-video');
        video.play = () => Promise.reject(new DOMException('The old stream has ended', 'NotSupportedError'));
        try {
            window.app.pages.watch.togglePlay();
        } finally {
            delete video.play;
        }
    });
    prepare.releases[1]();
    // The playback time already counts from the new position while the new
    // stream loads, so wait for it to play rather than reading it once.
    await expect.poll(async () => (await watchState()).time).toBeGreaterThan(1202);
    await expect.poll(async () => (await watchState()).paused).toBe(false);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');

    // Three overlapping seeks: the latest position wins, even when an older
    // seek finishes in between and an older answer arrives last but one.
    const probesHeld = await holdRequests('**/api/probe?**', [1]);
    prepare = await holdRequests('**/api/proxy/xtream/*/catchup/**', [2, 3]);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(1500); });
    await expect.poll(() => probesHeld.count).toBe(1);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(2100); });
    await expect.poll(() => prepare.count).toBe(2);
    probesHeld.releases[1]();
    await page.waitForTimeout(1000);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(2700); });
    await expect.poll(() => prepare.count).toBe(3);
    prepare.releases[2]();
    await page.waitForTimeout(1000);
    prepare.releases[3]();
    await expect.poll(async () => (await watchState()).time).toBeGreaterThanOrEqual(2700);
    await page.waitForTimeout(2000);
    expect((await watchState()).time).toBeGreaterThanOrEqual(2700);
    await page.unroute('**/api/probe?**');
    await page.unroute('**/api/proxy/xtream/*/catchup/**');

    // Leaving the Watch page while the provider answers a paused seek
    // cancels it and clears its loading indicator for the stream that stays.
    await page.evaluate(() => document.querySelector('#watch-video').pause());
    const spinnerSeek = await holdRequests('**/api/proxy/xtream/*/catchup/**', [1]);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(600); });
    await expect.poll(() => spinnerSeek.count).toBe(1);
    await expect(page.locator('#watch-loading')).toHaveClass(/show/);
    await page.evaluate(() => window.app.navigateTo('home'));
    spinnerSeek.releases[1]();
    await expect(page.locator('#watch-loading')).not.toHaveClass(/show/);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');
    await page.evaluate(() => window.app.navigateTo('watch'));
    await page.evaluate(() => document.querySelector('#watch-video').play());
    await expect.poll(async () => (await watchState()).paused).toBe(false);

    // Leaving the Watch page while a seek waits for the current stream to
    // close completes the seek in the background instead of abandoning it.
    await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const release = watch.releaseProviderStreams.bind(watch);
        window.__seekReleasing = 0;
        watch.releaseProviderStreams = (...args) => {
            window.__seekReleasing += 1;
            return release(...args);
        };
        watch.pendingSessionTeardowns.add(new Promise(resolve => { window.__finishSeekTeardown = resolve; }));
    });
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(1800); });
    await expect.poll(() => page.evaluate(() => window.__seekReleasing)).toBe(1);
    await page.evaluate(() => window.app.navigateTo('home'));
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishSeekTeardown();
    });
    await expect.poll(async () => (await watchState()).time).toBeGreaterThanOrEqual(1800);
    await expect.poll(async () => (await watchState()).time).toBeLessThan(2700);
    await expect.poll(async () => (await watchState()).paused).toBe(false);
    expect(await page.evaluate(() => window.app.currentPage)).toBe('home');
    await page.evaluate(() => window.app.navigateTo('watch'));

    // A newer seek that fails before it closes anything does not cancel a
    // seek that is already closing the current stream: that one still plays.
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.add(new Promise(resolve => { window.__finishCommittedTeardown = resolve; }));
    });
    const releasesBeforeFailure = await page.evaluate(() => window.__seekReleasing);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(900); });
    await expect.poll(() => page.evaluate(() => window.__seekReleasing)).toBe(releasesBeforeFailure + 1);
    let failedAnswers = 0;
    await page.route('**/api/proxy/xtream/*/catchup/**', async route => {
        failedAnswers += 1;
        await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Temporarily unavailable' }) });
    });
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(1500); });
    await expect.poll(() => failedAnswers).toBe(1);
    await page.waitForTimeout(500);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishCommittedTeardown();
    });
    await expect.poll(async () => (await watchState()).time).toBeGreaterThanOrEqual(900);
    await expect.poll(async () => (await watchState()).time).toBeLessThan(1500);
    await expect.poll(async () => (await watchState()).paused).toBe(false);

    // A newer seek still waiting for the provider while an older committed
    // seek fills the gap is not cancelled by it: the newer position wins.
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.add(new Promise(resolve => { window.__finishGapTeardown = resolve; }));
    });
    const releasesBeforeGap = await page.evaluate(() => window.__seekReleasing);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(600); });
    await expect.poll(() => page.evaluate(() => window.__seekReleasing)).toBe(releasesBeforeGap + 1);
    const newerSeek = await holdRequests('**/api/proxy/xtream/*/catchup/**', [1]);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(2000); });
    await expect.poll(() => newerSeek.count).toBe(1);
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishGapTeardown();
    });
    await expect.poll(async () => (await watchState()).time).toBeGreaterThanOrEqual(600);
    await expect.poll(async () => (await watchState()).time).toBeLessThan(2000);
    newerSeek.releases[1]();
    // The remux starts at the whole minute before the requested position.
    await expect.poll(async () => (await watchState()).time).toBeGreaterThanOrEqual(1980);
    await page.waitForTimeout(1500);
    expect((await watchState()).time).toBeGreaterThanOrEqual(1980);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');
    await expect.poll(async () => (await watchState()).paused).toBe(false);

    // The end of the programme is requested just before its stop, which the
    // server accepts, instead of an empty range.
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(3600));
    const endSeekStart = providerTime(new Date(programmeStart.getTime() + 59 * 60 * 1000));
    await expect.poll(async () => (await catchupRequests())
        .some(path => path.endsWith(`/1/${endSeekStart}/1501.ts`))).toBe(true);
    // Playback starts at the final minute, which holds that position.
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThanOrEqual(3540);
    await expect(page.locator('#watch-transcode-status')).not.toContainText('Seek unavailable');

    // A seek keeps the chosen quality limit, audio track and subtitles.
    const sessionRequests = [];
    await page.route('**/api/transcode/session', async route => {
        sessionRequests.push(route.request().postDataJSON());
        await route.continue();
    });
    const chooseSelections = quality => page.evaluate(value => {
        const watch = window.app.pages.watch;
        watch.playbackQuality = value;
        watch.audioSelectionExplicit = true;
        watch.subtitleSelectionExplicit = true;
        return watch.selectedAudioTrackIndex;
    }, quality);
    const selections = () => page.evaluate(() => {
        const watch = window.app.pages.watch;
        return {
            quality: watch.playbackQuality,
            audio: watch.selectedAudioTrackIndex,
            audioExplicit: watch.audioSelectionExplicit,
            subtitlesExplicit: watch.subtitleSelectionExplicit
        };
    });
    const audioTrack = await chooseSelections('480p');
    expect(Number.isInteger(audioTrack)).toBe(true);
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(1200));
    await expect.poll(() => sessionRequests.length).toBe(1);
    expect(sessionRequests[0]).toMatchObject({ maxResolution: '480p', audioStreamIndex: audioTrack });
    expect(sessionRequests[0].url).toContain(`/40/${providerTime(new Date(programmeStart.getTime() + 20 * 60 * 1000))}/1501.ts`);
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThanOrEqual(1200);
    expect(await selections()).toEqual({ quality: '480p', audio: audioTrack, audioExplicit: true, subtitlesExplicit: true });

    // Without a quality limit, the chosen audio track still gets its session.
    await chooseSelections('auto');
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(600));
    await expect.poll(() => sessionRequests.length).toBe(2);
    expect(sessionRequests[1]).toMatchObject({ audioStreamIndex: audioTrack });
    expect(sessionRequests[1].url).toContain(`/50/${providerTime(new Date(programmeStart.getTime() + 10 * 60 * 1000))}/1501.ts`);
    expect(sessionRequests[1].maxResolution).toBeUndefined();
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThanOrEqual(600);
    expect(await selections()).toEqual({ quality: 'auto', audio: audioTrack, audioExplicit: true, subtitlesExplicit: true });
    await page.unroute('**/api/transcode/session');

    // Watch live and then a guide start waiting behind the same deletion:
    // the guide start is the later choice and plays, live does not start.
    await page.evaluate(() => {
        const channelList = window.app.channelList;
        const play = channelList.playChannelRecord.bind(channelList);
        window.__liveStarts = 0;
        channelList.playChannelRecord = (...args) => {
            window.__liveStarts += 1;
            return play(...args);
        };
        window.app.pages.watch.pendingSessionTeardowns.add(new Promise(resolve => { window.__finishLiveTeardown = resolve; }));
    });
    const releasesBeforeLive = await page.evaluate(() => window.__commitReleases);
    await page.locator('#watch-live-btn').click();
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => window.__commitReleases)).toBe(releasesBeforeLive + 1);
    await openGuideInThePast(page);
    await archived.click();
    await page.locator('#modal-catchup-watch').click();
    await expect.poll(() => page.evaluate(() => window.__commitReleases)).toBe(releasesBeforeLive + 2);
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishLiveTeardown();
    });
    await expect(page.locator('#page-watch')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.content?.title)).toBe('Archived Test Programme');
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => window.__liveStarts)).toBe(0);
    await expect(page.locator('#page-watch')).toHaveClass(/active/);
    await expect.poll(async () => (await watchState()).paused).toBe(false);

    // Watch live while a seek waits for the provider wins over the seek.
    let releaseSeek;
    const seekHeld = new Promise(resolve => { releaseSeek = resolve; });
    await page.route('**/api/proxy/xtream/*/catchup/**', async route => {
        await seekHeld;
        await route.continue();
    });
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(3000); });
    // A selection made while Watch live waits for the archive to close wins,
    // also when it selects the channel that is already current. A pending
    // session deletion keeps Watch live waiting here.
    await page.evaluate(sourceId => {
        const channelList = window.app.channelList;
        // Live TV was on this channel before the archive started.
        channelList.currentChannel = channelList.currentChannel
            || (channelList.guideChannels || channelList.channels)
                .find(item => String(item.sourceId) === String(sourceId) && String(item.streamId) === '1501');
        const play = channelList.playChannelRecord.bind(channelList);
        window.__liveSelections = 0;
        channelList.playChannelRecord = (...args) => {
            window.__liveSelections += 1;
            return play(...args);
        };
        window.app.pages.watch.pendingSessionTeardowns.add(new Promise(resolve => {
            window.__finishTeardown = resolve;
        }));
        // A session start the server has not answered yet.
        window.app.pages.watch.pendingSessionStarts.add(new Promise(resolve => {
            window.__finishStart = resolve;
        }));
    }, source.id);
    await page.locator('#watch-live-btn').click();
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    await page.evaluate(async () => {
        const channelList = window.app.channelList;
        // Reselect the channel that is already current.
        await channelList.playChannelRecord(channelList.currentChannel);
        // The viewer's new live playback runs in a managed session.
        window.app.player.currentSessionId = 'viewer-live-session';
    });
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionTeardowns.clear();
        window.__finishTeardown();
    });
    await page.waitForTimeout(500);
    // Once the pending start settles, the cleanup for the replaced Watch
    // live must not stop the viewer's newer playback.
    await page.evaluate(() => {
        window.app.pages.watch.pendingSessionStarts.clear();
        window.__finishStart();
    });
    await page.waitForTimeout(1000);
    expect(await page.evaluate(() => window.app.player.currentSessionId)).toBe('viewer-live-session');
    await page.evaluate(() => { window.app.player.currentSessionId = null; });
    releaseSeek();
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => window.__liveSelections)).toBe(1);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    await expect(page.locator('#page-watch')).not.toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => String(window.app.channelList.currentChannel?.streamId))).toBe('1501');

    // The archive is not part of the watch history.
    const history = await page.evaluate(async () => (await fetch('/api/history')).json());
    expect(JSON.stringify(history)).not.toContain('catchup:');

    requests = await catchupRequests();
    expect(requests.every(path => !path.includes('undefined'))).toBe(true);
    expect(browserErrors).toEqual([]);

    await page.evaluate(() => window.app.player?.stop?.());
    await removeSource(page, source.id);
});

test('catch-up starts and seeks on a provider account limited to one stream', async ({ page }) => {
    const browserErrors = [];
    page.on('pageerror', error => browserErrors.push(error.message));
    // The fixture refuses a second concurrent stream for catchup-single-*.
    const username = `catchup-single-${crypto.randomBytes(8).toString('hex')}`;

    await signIn(page);
    // MPEG-TS live streams hold one provider connection while they play.
    await page.evaluate(async () => {
        const response = await fetch('/api/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ streamFormat: 'ts' })
        });
        if (!response.ok) throw new Error(`Settings update failed: ${response.status}`);
    });
    const source = await addArchiveSource(page, username);
    await page.reload();

    // Live TV takes the account's only stream.
    await page.evaluate(() => window.app.navigateTo('guide'));
    await expect.poll(() => page.evaluate(sourceId => (
        (window.app?.channelList?.guideChannels || window.app?.channelList?.channels || [])
            .some(item => String(item.sourceId) === String(sourceId) && String(item.streamId) === '1501')
    ), source.id)).toBe(true);
    await page.evaluate(async sourceId => {
        const channel = (window.app.channelList.guideChannels || window.app.channelList.channels)
            .find(item => String(item.sourceId) === String(sourceId) && String(item.streamId) === '1501');
        await window.app.epgGuide.playChannel(channel.id, channel.sourceId);
    }, source.id);
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    await expect.poll(async () => (await singleStreamConnections(username)).active).toBe(1);
    await expect.poll(() => page.evaluate(() => document.querySelector('#video-player')?.currentTime || 0))
        .toBeGreaterThan(1);

    // Catch-up started while live playback holds the stream.
    await openGuideInThePast(page);
    await page.locator('.epg-program.catchup', { hasText: 'Archived Test Programme' }).click();
    await page.locator('#modal-catchup-watch').click();
    await expect(page.locator('#page-watch')).toHaveClass(/active/);
    await expect(page.locator('#watch-title')).toHaveText('Archived Test Programme');
    await expect.poll(() => page.evaluate(() => document.querySelector('#watch-video')?.currentTime || 0))
        .toBeGreaterThan(1);

    // A seek beyond the current stream while it is still playing.
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(1800));
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThan(1801);
    await expect(page.locator('#watch-title')).toHaveText('Archived Test Programme');

    // Seeks between managed sessions (a quality limit) wait until the old
    // session has closed its provider connection, even when that is slow.
    await page.evaluate(() => { window.app.pages.watch.playbackQuality = '480p'; });
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(2400));
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.currentSessionId)).toBeTruthy();
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThan(2401);
    let slowDeletes = 0;
    await page.route('**/api/transcode/*', async route => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        slowDeletes += 1;
        await new Promise(resolve => setTimeout(resolve, 1500));
        await route.continue();
    });
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(1200));
    await expect.poll(() => slowDeletes).toBeGreaterThanOrEqual(1);
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThan(1201);

    let archiveRequests = 0;
    await page.route('**/api/proxy/xtream/*/catchup/**', async route => {
        archiveRequests += 1;
        await route.continue();
    });

    // A second seek while the first one's session deletion is still pending
    // waits for that deletion as well.
    const deletesBefore = slowDeletes;
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(1800); });
    await expect.poll(() => slowDeletes).toBe(deletesBefore + 1);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(3000); });
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThan(3001);
    expect((await singleStreamConnections(username)).refused).toEqual([]);

    // A seek into the loaded part while that stream's session is already
    // being deleted reloads the archive instead of seeking a retired stream.
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.currentSessionId)).toBeTruthy();
    const requestsBefore = archiveRequests;
    const deletesBeforeRetire = slowDeletes;
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(600); });
    await expect.poll(() => slowDeletes).toBe(deletesBeforeRetire + 1);
    const inPlaceTarget = await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const video = document.querySelector('#watch-video');
        const start = watch.catchupStreamOffset + watch.playbackTimeOffset;
        return start + Math.max(0, video.seekable.length ? video.seekable.start(0) : 0) + 1;
    });
    await page.evaluate(target => { void window.app.pages.watch.seekToContentTime(target); }, inPlaceTarget);
    await expect.poll(() => archiveRequests).toBe(requestsBefore + 2);
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()))
        .toBeGreaterThan(inPlaceTarget + 1);
    await page.unroute('**/api/proxy/xtream/*/catchup/**');

    // Session starts the server has begun but not yet answered already hold
    // the provider connection: the server starts FFmpeg before it replies.
    const slowStarts = { answered: 0, received: 0 };
    await page.route('**/api/transcode/session', async route => {
        if (route.request().method() !== 'POST') return route.fallback();
        const response = await route.fetch();
        slowStarts.received += 1;
        await new Promise(resolve => setTimeout(resolve, 2000));
        await route.fulfill({ response });
        slowStarts.answered += 1;
    });
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.currentSessionId)).toBeTruthy();
    // A second seek while the first seek's session start is pending.
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(1500); });
    await expect.poll(() => slowStarts.received).toBe(1);
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(2100); });
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime()), { timeout: 30_000 })
        .toBeGreaterThan(2101);
    expect((await singleStreamConnections(username)).refused).toEqual([]);
    // Watch live while a seek's session start is pending.
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.currentSessionId)).toBeTruthy();
    const receivedBeforeLive = slowStarts.received;
    await page.evaluate(() => { void window.app.pages.watch.seekToContentTime(900); });
    await expect.poll(() => slowStarts.received).toBe(receivedBeforeLive + 1);
    // Watch live from a managed archive session waits until the session has
    // closed its provider connection.
    await page.locator('#watch-live-btn').click();
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    // Leaving Live TV while Watch live waits does not cancel it: the archive
    // is already stopped, and live playback continues in the background.
    await page.evaluate(() => window.app.navigateTo('home'));
    await expect.poll(() => slowDeletes).toBeGreaterThanOrEqual(2);
    await expect.poll(() => page.evaluate(() => document.querySelector('#video-player')?.currentTime || 0))
        .toBeGreaterThan(1);
    expect(await page.evaluate(() => window.app.currentPage)).toBe('home');
    await page.unroute('**/api/transcode/*');
    await page.unroute('**/api/transcode/session');

    const connections = await singleStreamConnections(username);
    expect(connections.refused).toEqual([]);
    expect(connections.maxActive).toBe(1);
    // Live, the recording, the recording from each seek position, and live.
    expect(connections.total).toBeGreaterThanOrEqual(6);
    expect(browserErrors).toEqual([]);

    await page.evaluate(() => window.app.player?.stop?.());
    await removeSource(page, source.id);
});

test('a broadcast recording starts at its first picture and can be sought', async ({ page }) => {
    const username = `catchup-broadcast-${crypto.randomBytes(8).toString('hex')}`;
    const saveSettings = values => page.evaluate(async body => {
        const response = await fetch('/api/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        if (!response.ok) throw new Error(`Settings update failed: ${response.status}`);
    }, values);
    const position = () => page.evaluate(() => window.app.pages.watch.getCurrentPlaybackTime());
    // Playing within the given minute, instead of only showing its position.
    const expectPlayingFrom = async start => {
        await expect.poll(() => page.evaluate(() => {
            const { video, seekChanging } = window.app.pages.watch;
            return !seekChanging && !video.paused && video.readyState >= 3 && video.videoWidth > 0;
        })).toBe(true);
        const before = await position();
        expect(before).toBeGreaterThanOrEqual(start);
        expect(before).toBeLessThan(start + 60);
        await expect.poll(position).toBeGreaterThan(before + 1);
    };

    await signIn(page);
    await saveSettings({ forceVideoTranscode: true });
    const source = await addArchiveSource(page, username);
    await page.reload();
    await openGuideInThePast(page);
    await page.evaluate(() => {
        const { video } = window.app.pages.watch;
        video.requestVideoFrameCallback((now, frame) => { window.__firstFrame = frame.mediaTime; });
    });
    await page.locator('.epg-program.catchup', { hasText: 'Archived Test Programme' }).click();
    await page.locator('#modal-catchup-watch').click();
    await expectPlayingFrom(0);
    // The first keyframe comes more than four seconds into the recording. The
    // picture must not stand still until then.
    expect(await page.evaluate(() => window.__firstFrame)).toBeGreaterThan(4);

    // Minutes count from the programme's start, which is a whole minute.
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(1225));
    await expectPlayingFrom(1200);
    // A short skip past the loaded part never lands before the current position.
    await page.evaluate(() => {
        const watch = window.app.pages.watch;
        Object.defineProperty(watch.video, 'seekable', { configurable: true, value: { length: 0 } });
        const skipped = watch.seekToContentTime(watch.getCurrentPlaybackTime() + 10);
        delete watch.video.seekable;
        return skipped;
    });
    await expectPlayingFrom(1260);

    // Changing quality requests the recording again from the current minute.
    const sessions = [];
    await page.route('**/api/transcode/session', async route => {
        sessions.push(route.request().postDataJSON());
        await route.continue();
    });
    await page.evaluate(() => window.app.pages.watch.seekToContentTime(1800));
    await expectPlayingFrom(1800);
    const requestsBefore = (await catchupRequests()).length;
    await page.evaluate(() => {
        const watch = window.app.pages.watch;
        // As if the recording has been playing for five minutes.
        watch.getCurrentPlaybackTime = () => 2115;
        const changed = watch.changePlaybackQuality('480p');
        delete watch.getCurrentPlaybackTime;
        return changed;
    });
    await expectPlayingFrom(2100);
    expect(sessions.at(-1)).toMatchObject({ maxResolution: '480p', seekOffset: 0 });
    expect((await catchupRequests()).length).toBeGreaterThan(requestsBefore);

    await saveSettings({ forceVideoTranscode: false });
    await removeSource(page, source.id);
});
