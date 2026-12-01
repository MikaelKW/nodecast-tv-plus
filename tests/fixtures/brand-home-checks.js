// Shared checks for the navbar brand link: renders the shipped navbar with
// the application stylesheet, wires it with the real App.init() and
// App.navigateTo(), and replaces the page controllers with recorders.
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

const root = path.join(__dirname, '..', '..');
const indexHtml = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const navbarStart = indexHtml.indexOf('<nav class="navbar">');
const navbarMarkup = indexHtml.slice(navbarStart, indexHtml.indexOf('</nav>', navbarStart) + '</nav>'.length);

const pageNames = ['home', 'live', 'guide', 'movies', 'series', 'settings', 'account', 'watch'];
// Pages with a navigation item, plus the separate movie/series player.
const startPages = ['live', 'guide', 'movies', 'series', 'settings', 'watch'];

async function openBrandHarness(page, harnessPath, startPage, { landingPage = 'home', mfaPending = false, autoPlay = false, reload = false } = {}) {
    await page.route('**/api/startup', route => route.fulfill({ json: { state: 'ready' } }));
    await page.route(`**${harnessPath}`, route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1"></head>
            <body><div id="app">${navbarMarkup}
            <main class="main-content">${pageNames.map(name => (
                `<div id="page-${name}" class="page">${name}</div>`
            )).join('')}<div id="page-mfa-onboarding" class="page">mfa-onboarding</div></main>
            <button id="toggle-groups" hidden>Groups</button></div></body></html>`
    }));
    // Start from a fresh document even when only the hash differs.
    await page.goto('about:blank');
    await page.goto(`${harnessPath}#${startPage}`);
    if (reload) await page.reload();
    await page.addStyleTag({ path: path.join(root, 'public/css/main.css') });
    for (const file of ['basePath.js', 'startup.js', 'pages/WatchPage.js', 'pages/MfaOnboarding.js', 'app.js']) {
        await page.addScriptTag({ path: path.join(root, 'public/js', file) });
    }
    await page.evaluate(async ({ pageNames, landingPage, mfaPending, autoPlay }) => {
        window.brandTest = { events: [], stops: 0, nextEpisodeCancels: 0, mfaPromptsCompleted: 0, startupPlays: 0 };
        window.NodeCastOnboarding = {
            isMfaPending: () => mfaPending,
            completeMfaPrompt: () => brandTest.mfaPromptsCompleted++
        };
        const recorder = name => ({
            init: async () => {},
            show: () => brandTest.events.push(`show:${name}`),
            hide: () => brandTest.events.push(`hide:${name}`)
        });
        const pages = Object.fromEntries(pageNames.map(name => [name, recorder(name)]));
        pages.live.ensureReady = async () => {};
        // The player keeps the real WatchPage.hide(); stopping playback is
        // recorded so the test can compare it with the Home tab.
        pages.watch = Object.assign(Object.create(WatchPage.prototype), {
            show: () => brandTest.events.push('show:watch'),
            cancelNextEpisode: () => brandTest.nextEpisodeCancels++,
            stop: () => brandTest.stops++
        });
        // The first-run MFA prompt keeps its real show()/hide().
        pages['mfa-onboarding'] = Object.assign(Object.create(MfaOnboardingPage.prototype), {
            dialog: null
        });
        for (const method of ['show', 'hide']) {
            const original = MfaOnboardingPage.prototype[method];
            pages['mfa-onboarding'][method] = function () {
                brandTest.events.push(`${method}:mfa-onboarding`);
                return original.call(this);
            };
        }
        const watchHide = pages.watch.hide;
        pages.watch.hide = function () {
            brandTest.events.push('hide:watch');
            return watchHide.call(this);
        };
        const app = Object.assign(Object.create(App.prototype), {
            checkAuth: async () => true,
            loadNavigationSettings: async () => {},
            initializeComponents() {},
            currentPage: 'home',
            navigationSettings: { ...App.prototype.getDefaultNavigationSettings(), landingPage },
            liveTvSettings: { ...App.prototype.getDefaultLiveTvSettings(), autoPlayOnStartup: autoPlay },
            pages,
            channelList: {
                toggleAllGroups() {},
                clearProgramInfoCache() {},
                playStartupChannel: async () => { brandTest.startupPlays++; }
            },
            epgGuide: { fetchNowPlaying: async () => {}, startBackgroundRefresh() {} }
        });
        window.app = app;
        pages['mfa-onboarding'].app = app;
        await app.init();
        brandTest.events = [];
        // Record whether the application handled the brand click itself
        // instead of leaving it to the browser's hash navigation.
        window.brandClickHandled = null;
        document.addEventListener('click', event => {
            if (event.target.closest('#navbar-brand')) window.brandClickHandled = event.defaultPrevented;
        });
    }, { pageNames, landingPage, mfaPending, autoPlay });
    await expect(page.locator(`#page-${autoPlay && (reload || startPage === 'live') ? 'live' : startPage}`)).toHaveClass(/active/);
}

async function expectHome(page, harnessPath) {
    expect(await page.evaluate(() => history.state)).toEqual({ page: 'home' });
    await expect(page.locator('#page-home')).toHaveClass(/active/);
    await expect(page.locator('.nav-link.active')).toHaveCount(1);
    await expect(page.locator('.nav-link.active')).toHaveAttribute('data-page', 'home');
    expect(new URL(page.url()).pathname).toBe(harnessPath);
    expect(new URL(page.url()).hash).toBe('#home');
}

function registerBrandHomeChecks({ harnessPath = '/brand-home-harness', mobile = false } = {}) {
    test('the brand is a named link to Home inside the configured path', async ({ page, baseURL }) => {
        await openBrandHarness(page, harnessPath, 'live');
        const brand = page.getByRole('link', { name: 'NodeCast TV Plus – Home' });
        await expect(brand).toBeVisible();
        expect(await brand.evaluate(element => element.href))
            .toBe(new URL(`${harnessPath}#home`, baseURL).href);
        expect(await brand.evaluate(element => getComputedStyle(element).cursor)).toBe('pointer');
        // The version badge stays part of the link instead of covering it.
        await expect(brand.locator('#version-badge')).toHaveCount(1);
    });

    for (const startPage of startPages) {
        test(`the brand opens Home from ${startPage}`, async ({ page }) => {
            await openBrandHarness(page, harnessPath, startPage);
            const brand = page.locator('#navbar-brand');
            const before = await brand.boundingBox();
            if (mobile) await brand.tap();
            else await brand.click();
            await expectHome(page, harnessPath);
            expect(await page.evaluate(() => brandTest.events)).toEqual([`hide:${startPage}`, 'show:home']);
            // The application handled the click; the document was not reloaded.
            expect(await page.evaluate(() => window.brandClickHandled)).toBe(true);
            expect(await brand.boundingBox()).toEqual(before);

            // Back returns to the page the brand was used from.
            await page.goBack();
            await expect(page.locator(`#page-${startPage}`)).toHaveClass(/active/);
        });
    }

    test('the brand opens Home when another page is the starting page', async ({ page }) => {
        await openBrandHarness(page, harnessPath, 'settings', { landingPage: 'series' });
        await page.locator('#navbar-brand').click();
        await expectHome(page, harnessPath);
        expect(await page.evaluate(() => window.brandClickHandled)).toBe(true);
    });

    test('Enter on the focused brand opens Home with a visible focus ring', async ({ page }) => {
        await openBrandHarness(page, harnessPath, 'movies');
        const brand = page.locator('#navbar-brand');
        if (mobile) {
            // WebKit skips links when tabbing unless the platform option is set.
            await brand.focus();
        } else {
            await page.keyboard.press('Tab');
            await expect(brand).toBeFocused();
            expect(await brand.evaluate(element => element.matches(':focus-visible'))).toBe(true);
            expect(await brand.evaluate(element => getComputedStyle(element).outlineStyle)).toBe('solid');
        }
        await page.keyboard.press('Enter');
        await expectHome(page, harnessPath);
        expect(await page.evaluate(() => window.brandClickHandled)).toBe(true);
    });

    test('Home opened in a new document stays on Home with startup playback enabled', async ({ page }) => {
        // A modified or middle click on the brand opens a new document at #home.
        await openBrandHarness(page, harnessPath, 'home', { autoPlay: true });
        await expectHome(page, harnessPath);
        expect(await page.evaluate(() => brandTest.startupPlays)).toBe(0);
    });

    test('a reload still starts Live TV playback when it is enabled', async ({ page }) => {
        await openBrandHarness(page, harnessPath, 'home', { autoPlay: true, reload: true });
        expect(new URL(page.url()).hash).toBe('#live');
        expect(await page.evaluate(() => brandTest.startupPlays)).toBe(1);
    });

    test('the brand does not leave the pending first-run MFA prompt', async ({ page }) => {
        await openBrandHarness(page, harnessPath, 'mfa-onboarding', { mfaPending: true });
        const brand = page.locator('#navbar-brand');
        // Not a link while the prompt is open: no href, no pointer cursor.
        await expect(brand).not.toHaveAttribute('href', /.*/);
        await expect(page.getByRole('link', { name: 'NodeCast TV Plus – Home' })).toHaveCount(0);
        expect(await brand.evaluate(element => getComputedStyle(element).cursor)).toBe('default');
        if (mobile) await brand.tap();
        else await brand.click();
        await expect(page.locator('#page-mfa-onboarding')).toHaveClass(/active/);
        await expect(page.locator('#page-home')).not.toHaveClass(/active/);
        expect(await page.evaluate(() => brandTest)).toMatchObject({ events: [], mfaPromptsCompleted: 0 });
        expect(new URL(page.url()).hash).toBe('#mfa-onboarding');

        // Finishing the prompt through Skip makes the brand a link to Home again.
        await page.evaluate(() => app.pages['mfa-onboarding'].finishSkip());
        await expectHome(page, harnessPath);
        await expect(brand).toHaveAttribute('href', '#home');
        await page.evaluate(() => app.navigateTo('movies'));
        if (mobile) await brand.tap();
        else await brand.click();
        await expectHome(page, harnessPath);
        expect(await page.evaluate(() => brandTest.mfaPromptsCompleted)).toBe(1);
    });

    test('leaving the player through the brand matches the Home tab', async ({ page }) => {
        const leaveWatch = async action => {
            await openBrandHarness(page, harnessPath, 'watch');
            await action();
            await expectHome(page, harnessPath);
            return page.evaluate(() => brandTest);
        };
        const throughHomeTab = await leaveWatch(() => page.evaluate(() => {
            document.querySelector('.nav-link[data-page="home"]').click();
        }));
        const throughBrand = await leaveWatch(() => page.locator('#navbar-brand').click());
        expect(throughBrand).toEqual(throughHomeTab);
        // Like the Home tab, the brand runs the real WatchPage.hide(): a pending
        // next episode is cancelled and playback continues in the background,
        // reachable through the Now Playing indicator.
        expect(throughBrand).toEqual({
            events: ['hide:watch', 'show:home'],
            stops: 0,
            nextEpisodeCancels: 1,
            mfaPromptsCompleted: 0,
            startupPlays: 0
        });
    });

    if (mobile) {
        test('the brand closes the open mobile menu', async ({ page }) => {
            await openBrandHarness(page, harnessPath, 'series');
            await page.locator('#mobile-menu-toggle').tap();
            await expect(page.locator('#navbar-menu')).toHaveClass(/active/);
            await page.locator('#navbar-brand').tap();
            await expectHome(page, harnessPath);
            await expect(page.locator('#navbar-menu')).not.toHaveClass(/active/);
            await expect(page.locator('#mobile-menu-toggle')).not.toHaveClass(/active/);
        });
    } else {
        test('a modified click leaves the brand to the browser', async ({ page }) => {
            await openBrandHarness(page, harnessPath, 'guide');
            const defaultPrevented = await page.evaluate(() => {
                const event = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
                // Keep the harness tab in place; only the app's decision matters.
                document.addEventListener('click', e => {
                    window.brandAppDecision = e.defaultPrevented;
                    e.preventDefault();
                }, { once: true });
                document.getElementById('navbar-brand').dispatchEvent(event);
                return window.brandAppDecision;
            });
            expect(defaultPrevented).toBe(false);
            await expect(page.locator('#page-guide')).toHaveClass(/active/);
            expect(await page.evaluate(() => brandTest.events)).toEqual([]);
        });
    }
}

module.exports = { registerBrandHomeChecks };
