const crypto = require('node:crypto');
const { test, expect, devices } = require('@playwright/test');
const OTPAuth = require('otpauth');

const fixtureBaseUrl = 'http://127.0.0.1:3211';

async function waitForSync(page, sourceId) {
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch('/api/sources/status');
        if (!response.ok) return `http-${response.status}`;
        const statuses = await response.json();
        return statuses.find(status => status.source_id === id && status.type === 'all')?.status || 'pending';
    }, sourceId), { timeout: 30_000 }).toBe('success');
}

async function scrollToBottom(page, selector) {
    return page.locator(selector).evaluate(element => {
        element.scrollTop = element.scrollHeight;
        return {
            clientHeight: element.clientHeight,
            scrollHeight: element.scrollHeight,
            scrollTop: element.scrollTop
        };
    });
}

async function expectInsideScroller(page, itemSelector, scrollerSelector) {
    const bounds = await page.evaluate(({ itemSelector, scrollerSelector }) => {
        const item = document.querySelector(itemSelector);
        const scroller = document.querySelector(scrollerSelector);
        if (!item || !scroller) return null;
        const itemRect = item.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        return {
            itemTop: itemRect.top,
            itemBottom: itemRect.bottom,
            scrollerTop: scrollerRect.top,
            scrollerBottom: scrollerRect.bottom
        };
    }, { itemSelector, scrollerSelector });

    expect(bounds).toBeTruthy();
    expect(bounds.itemTop).toBeGreaterThanOrEqual(bounds.scrollerTop - 1);
    expect(bounds.itemBottom).toBeLessThanOrEqual(bounds.scrollerBottom + 1);
}

async function expectFinalCardReachable(page, gridSelector, cardSelector) {
    const layout = await page.evaluate(({ gridSelector, cardSelector }) => {
        const grid = document.querySelector(gridSelector);
        const sourceCard = grid?.querySelector(cardSelector);
        if (!grid || !sourceCard) return null;

        while (grid.querySelectorAll(cardSelector).length < 5) {
            const clone = sourceCard.cloneNode(true);
            const title = clone.querySelector('.movie-title, .series-title');
            if (title) {
                title.textContent = `Controlled catalogue item ${grid.querySelectorAll(cardSelector).length + 1}`;
            }
            grid.appendChild(clone);
        }

        grid.scrollTop = grid.scrollHeight;
        const lastCard = grid.querySelector(`${cardSelector}:last-child`);
        const gridRect = grid.getBoundingClientRect();
        const cardRect = lastCard.getBoundingClientRect();
        return {
            scrollTop: grid.scrollTop,
            gridBottom: gridRect.bottom,
            cardBottom: cardRect.bottom,
            viewportBottom: window.innerHeight
        };
    }, { gridSelector, cardSelector });

    expect(layout).toBeTruthy();
    expect(layout.scrollTop).toBeGreaterThan(0);
    expect(layout.gridBottom).toBeLessThanOrEqual(layout.viewportBottom + 1);
    expect(layout.cardBottom).toBeLessThanOrEqual(layout.viewportBottom + 1);
}

test('mobile Safari can reach page content in portrait and landscape', async ({ page }) => {
    const password = crypto.randomBytes(24).toString('base64url');

    // A short landscape viewport must scroll before either field receives
    // focus. iOS previously inherited the app shell's body scroll lock here.
    await page.setViewportSize({ width: 874, height: 402 });
    await page.goto('/login.html');
    await expect(page.locator('#setup-message')).toHaveClass(/show/);
    await expect(page.locator('#username')).toHaveAttribute('autocapitalize', 'none');
    await expect(page.locator('#username')).toHaveAttribute('autocorrect', 'off');
    await expect(page.locator('#username')).toHaveAttribute('spellcheck', 'false');
    const loginLayout = await page.evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
        return {
            bodyOverflowY: getComputedStyle(document.body).overflowY,
            scrollHeight: document.documentElement.scrollHeight,
            innerHeight: window.innerHeight,
            scrollY: window.scrollY
        };
    });
    expect(loginLayout.bodyOverflowY).toBe('auto');
    expect(loginLayout.scrollHeight).toBeGreaterThan(loginLayout.innerHeight);
    expect(loginLayout.scrollY).toBeGreaterThan(0);
    await expect(page.locator('#password')).toBeInViewport();
    await expect(page.locator('#confirm-password')).toBeInViewport();

    await page.setViewportSize({ width: 402, height: 874 });
    const passwordToggle = page.locator('.password-visibility-toggle[aria-controls="password"]');
    await expect(passwordToggle).toBeVisible();
    await passwordToggle.click();
    await expect(page.locator('#password')).toHaveAttribute('type', 'text');
    await expect(passwordToggle).toHaveAttribute('aria-label', 'Hide password');
    await passwordToggle.click();
    await expect(page.locator('#password')).toHaveAttribute('type', 'password');
    await page.locator('#username').fill('mobile-layout-admin');
    await page.locator('#password').fill(password);
    await page.locator('#confirm-password').fill(password);
    await page.getByRole('button', { name: 'Create Account', exact: true }).click();
    await expect(page).toHaveURL(/\/#mfa-onboarding$/);
    await expect.poll(() => page.evaluate(() => Boolean(
        window.app?.currentUser && window.app?.pages?.series
    ))).toBe(true);
    await expect(page.locator('#page-mfa-onboarding')).toHaveClass(/active/);
    await expect(page.getByRole('heading', { name: 'Protect your account with MFA' })).toBeVisible();

    // The first-run prompt and its actions remain reachable in a short iPhone
    // landscape viewport before the optional Skip path is completed.
    await page.setViewportSize({ width: 874, height: 402 });
    const onboardingScroll = await scrollToBottom(page, '#page-mfa-onboarding');
    expect(onboardingScroll.scrollHeight).toBeGreaterThan(onboardingScroll.clientHeight);
    await expectInsideScroller(page, '#mfa-onboarding-skip', '#page-mfa-onboarding');
    await page.setViewportSize({ width: 402, height: 874 });

    await page.getByRole('button', { name: 'Skip for now' }).click();
    await expect(page.getByRole('dialog', { name: 'Set up MFA later' })).toBeVisible();
    await expect(page.locator('#mfa-onboarding-skip-description')).toContainText('Account');
    await page.getByRole('button', { name: 'Go back' }).click();
    await expect(page.locator('#mfa-onboarding-skip-dialog')).toBeHidden();
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await page.getByRole('button', { name: 'Continue to NodeCast' }).click();
    await expect(page).toHaveURL(/\/#home$/);
    expect(await page.evaluate(() => NodeCastOnboarding.isMfaPending())).toBe(false);
    await page.reload();
    await expect(page).toHaveURL(/\/#home$/);
    await expect(page.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);

    // A local viewer created later receives the same prompt once on its own
    // first sign-in, and Continue reaches enrollment in both orientations.
    const viewerPassword = crypto.randomBytes(24).toString('base64url');
    const createdViewer = await page.request.post('/api/auth/users', {
        data: {
            username: 'mobile-new-viewer',
            password: viewerPassword,
            passwordConfirmation: viewerPassword,
            role: 'viewer'
        }
    });
    expect(createdViewer.status()).toBe(201);
    const signInViewer = async () => {
        const context = await page.context().browser().newContext({
            ...devices['iPhone 17 Pro'],
            baseURL: new URL(page.url()).origin
        });
        const viewerPage = await context.newPage();
        await viewerPage.goto('/login.html');
        await viewerPage.locator('#username').fill('mobile-new-viewer');
        await viewerPage.locator('#password').fill(viewerPassword);
        await viewerPage.getByRole('button', { name: 'Sign In', exact: true }).click();
        await viewerPage.waitForURL(url => !url.pathname.endsWith('/login.html'));
        await viewerPage.waitForFunction(() => window.app?.ready);
        await viewerPage.evaluate(() => window.app.ready);
        return { context, viewerPage };
    };
    const viewerDevice = await signInViewer();
    await expect(viewerDevice.viewerPage).toHaveURL(/\/#mfa-onboarding$/);
    await expect(viewerDevice.viewerPage.locator('#page-mfa-onboarding')).toHaveClass(/active/);
    await viewerDevice.viewerPage.setViewportSize({ width: 874, height: 402 });
    await scrollToBottom(viewerDevice.viewerPage, '#page-mfa-onboarding');
    await expectInsideScroller(viewerDevice.viewerPage, '#mfa-onboarding-continue', '#page-mfa-onboarding');
    await viewerDevice.viewerPage.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(viewerDevice.viewerPage).toHaveURL(/\/#account$/);
    await viewerDevice.viewerPage.getByRole('button', { name: 'Enable two-factor authentication' }).click();
    await expect(viewerDevice.viewerPage.locator('#account-enroll-start-form')).toBeVisible();
    await viewerDevice.viewerPage.setViewportSize({ width: 402, height: 874 });
    await expect(viewerDevice.viewerPage.locator('#account-enroll-start-form')).toBeVisible();
    await viewerDevice.context.close();
    const laterViewerDevice = await signInViewer();
    await expect(laterViewerDevice.viewerPage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    expect(await laterViewerDevice.viewerPage.evaluate(() => window.app.currentUser.mfaOnboardingPending)).toBe(false);
    await laterViewerDevice.context.close();

    // Requiring two-factor authentication: the setting fits on a phone, and a
    // new account sees the prompt without Skip in both orientations. A second
    // administrator with an authenticator app changes the setting, so the
    // account checks further below still start without a second factor.
    const securityAdminPassword = crypto.randomBytes(24).toString('base64url');
    const securityAdmin = await page.request.post('/api/auth/users', {
        data: {
            username: 'mobile-security-admin',
            password: securityAdminPassword,
            passwordConfirmation: securityAdminPassword,
            role: 'admin'
        }
    });
    expect(securityAdmin.status()).toBe(201);
    const adminContext = await page.context().browser().newContext({
        ...devices['iPhone 17 Pro'],
        baseURL: new URL(page.url()).origin
    });
    const adminPage = await adminContext.newPage();
    const adminLogin = await adminPage.request.post('/api/auth/login', {
        data: { username: 'mobile-security-admin', password: securityAdminPassword }
    });
    expect(adminLogin.status()).toBe(200);
    const enrollment = await adminPage.request.post('/api/auth/2fa/enroll', { data: { password: securityAdminPassword } });
    expect(enrollment.status()).toBe(200);
    const adminSecret = (await enrollment.json()).manualSecret;
    const confirmed = await adminPage.request.post('/api/auth/2fa/confirm', {
        data: {
            code: new OTPAuth.TOTP({
                issuer: 'NodeCast TV Plus',
                label: 'mobile-admin',
                algorithm: 'SHA1',
                digits: 6,
                period: 30,
                secret: OTPAuth.Secret.fromBase32(adminSecret)
            }).generate()
        }
    });
    expect(confirmed.status()).toBe(200);
    const adminRecoveryCodes = (await confirmed.json()).recoveryCodes;
    await adminPage.goto('/');
    await adminPage.waitForFunction(() => window.app?.ready);
    await adminPage.evaluate(() => window.app.ready);
    await adminPage.evaluate(() => window.app.navigateTo('settings'));
    await adminPage.locator('#users-tab').click();
    await expect(adminPage.locator('#mfa-requirement-card')).toBeVisible();
    await expect(adminPage.locator('#mfa-requirement-toggle')).toBeEnabled();
    const requirementBox = await adminPage.locator('#mfa-requirement-card').boundingBox();
    expect(requirementBox.x).toBeGreaterThanOrEqual(0);
    expect(requirementBox.x + requirementBox.width).toBeLessThanOrEqual(402);
    await adminPage.locator('#mfa-requirement-card .setting-toggle').click();
    const requireDialog = adminPage.getByRole('dialog', { name: 'Require two-factor authentication' });
    await expect(requireDialog).toBeVisible();
    await requireDialog.locator('#mfa-requirement-password').fill(securityAdminPassword);
    await requireDialog.locator('#mfa-requirement-factor-type').selectOption('recovery');
    await requireDialog.locator('#mfa-requirement-factor').fill(adminRecoveryCodes[0]);
    await requireDialog.getByRole('button', { name: 'Require 2FA' }).click();
    await expect(requireDialog).toBeHidden();
    await expect(adminPage.locator('#mfa-requirement-toggle')).toBeChecked();
    await expect(adminPage.locator('#mfa-requirement-status')).toContainText('Required.');

    const requiredPassword = crypto.randomBytes(24).toString('base64url');
    const requiredViewer = await adminPage.request.post('/api/auth/users', {
        data: {
            username: 'mobile-required-viewer',
            password: requiredPassword,
            passwordConfirmation: requiredPassword,
            role: 'viewer'
        }
    });
    expect(requiredViewer.status()).toBe(201);
    const requiredContext = await page.context().browser().newContext({
        ...devices['iPhone 17 Pro'],
        baseURL: new URL(page.url()).origin
    });
    const requiredPage = await requiredContext.newPage();
    await requiredPage.goto('/login.html');
    await requiredPage.locator('#username').fill('mobile-required-viewer');
    await requiredPage.locator('#password').fill(requiredPassword);
    await requiredPage.getByRole('button', { name: 'Sign In', exact: true }).click();
    await requiredPage.waitForURL(url => !url.pathname.endsWith('/login.html'));
    await requiredPage.waitForFunction(() => window.app?.enrollmentOnly === true);
    await expect(requiredPage).toHaveURL(/\/#mfa-onboarding$/);
    await expect(requiredPage.locator('.mfa-onboarding-eyebrow')).toHaveText('Required by your administrator');
    await expect(requiredPage.locator('#mfa-onboarding-skip')).toBeHidden();
    // The menu only offers the account menu, so the account can still sign out.
    await expect(requiredPage.locator('#mobile-menu-toggle')).toBeVisible();
    await scrollToBottom(requiredPage, '#page-mfa-onboarding');
    await expect(requiredPage.locator('#mfa-onboarding-required-note')).toBeInViewport();
    await requiredPage.setViewportSize({ width: 874, height: 402 });
    await scrollToBottom(requiredPage, '#page-mfa-onboarding');
    await expectInsideScroller(requiredPage, '#mfa-onboarding-continue', '#page-mfa-onboarding');
    await requiredPage.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(requiredPage).toHaveURL(/\/#account$/);
    await expect(requiredPage.locator('#account-mfa-required')).toBeVisible();
    await requiredPage.setViewportSize({ width: 402, height: 874 });
    await expect(requiredPage.locator('#account-mfa-required')).toBeInViewport();
    await expect(requiredPage.getByRole('button', { name: 'Enable two-factor authentication' })).toBeVisible();
    await requiredPage.locator('#mobile-menu-toggle').click();
    for (const link of await requiredPage.locator('#navbar-menu .nav-link').all()) await expect(link).toBeHidden();
    await requiredPage.locator('#account-menu-trigger').click();
    await requiredPage.locator('#logout-btn').click();
    await requiredPage.waitForURL(url => url.pathname.endsWith('/login.html'));
    await requiredContext.close();

    // The first administrator has no second factor and still has the full
    // application open: its next refused request reloads it into enrollment.
    await page.evaluate(() => API.sources.getAll().catch(() => null));
    await page.waitForFunction(() => window.app?.enrollmentOnly === true);
    await expect(page).toHaveURL(/#mfa-onboarding$/);
    await expect(page.locator('#mfa-onboarding-skip')).toBeHidden();

    const turnedOff = await adminPage.request.put('/api/auth/2fa/requirement', {
        data: { required: false, password: securityAdminPassword, credentialType: 'recovery', credential: adminRecoveryCodes[1] }
    });
    expect(turnedOff.status()).toBe(200);
    await adminContext.close();
    // With the requirement off the first administrator gets the full
    // application again after a reload.
    await page.reload();
    await page.waitForFunction(() => window.app?.ready);
    await page.evaluate(() => window.app.ready);
    expect(await page.evaluate(() => window.app.enrollmentOnly === true)).toBe(false);

    const seriesSource = await page.evaluate(async values => {
        const response = await fetch('/api/sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'xtream',
                name: 'Controlled Mobile Layout',
                url: values.url,
                username: values.username,
                password: values.password
            })
        });
        if (!response.ok) throw new Error(`Series source creation failed: ${response.status}`);
        return response.json();
    }, {
        url: `${fixtureBaseUrl}/xtream`,
        username: crypto.randomBytes(18).toString('base64url'),
        password: crypto.randomBytes(24).toString('base64url')
    });
    await waitForSync(page, seriesSource.id);

    await page.evaluate(() => window.app.navigateTo('movies'));
    await expect(page.locator('.movie-card')).toHaveCount(1);
    await expectFinalCardReachable(page, '#movies-grid', '.movie-card');

    await page.evaluate(() => window.app.navigateTo('series'));
    await expect(page.locator('.series-card')).toHaveCount(2);
    await expectFinalCardReachable(page, '#series-grid', '.series-card');
    const controlledSeries = page.locator('.series-card', { hasText: 'Controlled Mobile Long Series' });
    await expect(controlledSeries).toBeVisible();
    await controlledSeries.click();
    await expect(page.locator('.episode-item')).toHaveCount(12);

    const seriesScroll = await scrollToBottom(page, '#series-details');
    expect(seriesScroll.scrollHeight).toBeGreaterThan(seriesScroll.clientHeight);
    expect(seriesScroll.scrollTop).toBeGreaterThan(0);
    await expectInsideScroller(page, '.episode-item:last-child', '#series-details');
    await page.locator('.series-back-btn').click();

    await page.evaluate(() => window.app.navigateTo('home'));
    await expect(page.locator('#page-home .dashboard-section').last()).toBeVisible();
    const homeScroll = await scrollToBottom(page, '#page-home');
    expect(homeScroll.scrollHeight).toBeGreaterThan(homeScroll.clientHeight);
    expect(homeScroll.scrollTop).toBeGreaterThan(0);
    await expectInsideScroller(page, '#page-home .dashboard-section:last-child', '#page-home');

    await page.evaluate(() => window.app.navigateTo('settings'));
    const settings = page.locator('.settings-container');
    await expect(settings).toBeVisible();
    await scrollToBottom(page, '.settings-container');
    await expectInsideScroller(page, '#tab-sources .source-section:last-child', '.settings-container');

    await page.locator('.tab[data-tab="interface"]').click();
    await settings.evaluate(element => { element.scrollTop = 0; });
    const interfaceHeadingTop = await page.locator('#tab-interface > .settings-section:first-child > h3')
        .evaluate(heading => heading.getBoundingClientRect().top);
    const interfaceDividerBottom = await page.locator('#tab-interface > .settings-section:first-child > h3')
        .evaluate(heading => heading.getBoundingClientRect().bottom);
    await page.locator('#diagnostics-tab').click();
    await settings.evaluate(element => { element.scrollTop = 0; });
    const diagnosticsHeadingTop = await page.locator('#tab-diagnostics > .settings-section:first-child > h3')
        .evaluate(heading => heading.getBoundingClientRect().top);
    const diagnosticsDividerBottom = await page.locator('#tab-diagnostics > .settings-section:first-child > h3')
        .evaluate(heading => heading.getBoundingClientRect().bottom);
    expect(Math.abs(diagnosticsHeadingTop - interfaceHeadingTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(diagnosticsDividerBottom - interfaceDividerBottom)).toBeLessThanOrEqual(1);
    await expect(page.locator('#diagnostics-content')).toContainText('Source synchronization');
    const diagnosticsIntroGap = await page.locator('#tab-diagnostics').evaluate(tab => {
        const header = tab.querySelector('.settings-section > h3');
        const intro = tab.querySelector('.settings-section > h3 + .hint');
        return intro.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
    });
    expect(diagnosticsIntroGap).toBeGreaterThanOrEqual(8);
    expect(diagnosticsIntroGap).toBeLessThanOrEqual(20);
    const diagnosticsStatusGap = await page.locator('#tab-diagnostics').evaluate(tab => {
        const intro = tab.querySelector('.settings-section > h3 + .hint');
        const status = tab.querySelector('#diagnostics-status');
        return status.getBoundingClientRect().top - intro.getBoundingClientRect().bottom;
    });
    expect(diagnosticsStatusGap).toBeGreaterThanOrEqual(12);
    expect(diagnosticsStatusGap).toBeLessThanOrEqual(20);
    const diagnosticsRefreshLayout = await page.locator('#tab-diagnostics').evaluate(tab => {
        const intro = tab.querySelector('.settings-section > h3 + .hint').getBoundingClientRect();
        const status = tab.querySelector('#diagnostics-status').getBoundingClientRect();
        const button = tab.querySelector('#diagnostics-refresh').getBoundingClientRect();
        const card = tab.querySelector('.diagnostics-card').getBoundingClientRect();
        const overlapsStatus = Math.max(status.left, button.left) < Math.min(status.right, button.right)
            && Math.max(status.top, button.top) < Math.min(status.bottom, button.bottom);
        return { introBottom: intro.bottom, buttonTop: button.top, buttonBottom: button.bottom, cardTop: card.top, overlapsStatus };
    });
    expect(diagnosticsRefreshLayout.buttonTop).toBeGreaterThanOrEqual(diagnosticsRefreshLayout.introBottom + 8);
    expect(diagnosticsRefreshLayout.cardTop).toBeGreaterThanOrEqual(diagnosticsRefreshLayout.buttonBottom + 8);
    expect(diagnosticsRefreshLayout.overlapsStatus).toBe(false);
    const diagnosticsLayout = await page.locator('.diagnostics-content').evaluate(section => ({
        viewportWidth: window.innerWidth,
        left: section.getBoundingClientRect().left,
        right: section.getBoundingClientRect().right,
        scrollWidth: section.scrollWidth,
        clientWidth: section.clientWidth
    }));
    expect(diagnosticsLayout.left).toBeGreaterThanOrEqual(0);
    expect(diagnosticsLayout.right).toBeLessThanOrEqual(diagnosticsLayout.viewportWidth + 1);
    expect(diagnosticsLayout.scrollWidth).toBeLessThanOrEqual(diagnosticsLayout.clientWidth + 1);
    await scrollToBottom(page, '.settings-container');
    await expectInsideScroller(page, '.diagnostics-card:last-child', '.settings-container');
    await expect(page.locator('#diagnostics-download-button')).toBeDisabled();
    await page.locator('#diagnostics-preview-button').click();
    await expect(page.locator('#diagnostics-preview')).toBeVisible();
    await expect(page.locator('#diagnostics-download-button')).toBeEnabled();
    const previewLayout = await page.locator('#diagnostics-preview').evaluate(element => ({
        left: element.getBoundingClientRect().left,
        right: element.getBoundingClientRect().right,
        viewportWidth: window.innerWidth
    }));
    expect(previewLayout.left).toBeGreaterThanOrEqual(0);
    expect(previewLayout.right).toBeLessThanOrEqual(previewLayout.viewportWidth + 1);

    await page.locator('.tab[data-tab="player"]').click();
    await scrollToBottom(page, '.settings-container');
    await expect(page.locator('.shortcuts-grid')).toBeVisible();
    await expectInsideScroller(page, '.shortcuts-grid', '.settings-container');

    await page.locator('.tab[data-tab="preferences"]').click();
    await expect(page.locator('#setting-live-tv-layout')).toHaveValue('grouped');
    await expect(page.locator('#setting-live-tv-order')).toBeDisabled();
    await expect(page.locator('#flat-list-order-requirement')).toBeVisible();
    await page.locator('#setting-live-tv-layout').selectOption('flat');
    await expect(page.locator('#setting-live-tv-order')).toBeEnabled();
    await page.locator('#live-tv-preferences-form .account-actions').scrollIntoViewIfNeeded();
    await expectInsideScroller(page, '#live-tv-preferences-form .account-actions', '.settings-container');
    await expect(page.locator('#subtitle-appearance-preview')).toBeVisible();
    const subtitleAppearanceLayout = await page.locator('.subtitle-appearance-settings').evaluate(section => ({
        viewportWidth: window.innerWidth,
        left: section.getBoundingClientRect().left,
        right: section.getBoundingClientRect().right,
        scrollWidth: section.scrollWidth,
        clientWidth: section.clientWidth
    }));
    expect(subtitleAppearanceLayout.left).toBeGreaterThanOrEqual(0);
    expect(subtitleAppearanceLayout.right).toBeLessThanOrEqual(subtitleAppearanceLayout.viewportWidth + 1);
    expect(subtitleAppearanceLayout.scrollWidth).toBeLessThanOrEqual(subtitleAppearanceLayout.clientWidth + 1);
    await scrollToBottom(page, '.settings-container');
    await expectInsideScroller(page, '#reset-subtitle-appearance', '.settings-container');
    await expectInsideScroller(page, '#subtitle-preferences-form .account-actions', '.settings-container');

    await page.locator('.tab[data-tab="interface"]').click();
    const themeCards = page.locator('.theme-option-content');
    await expect(themeCards).toHaveCount(3);
    const themeLayout = await page.evaluate(() => ({
        viewportWidth: window.innerWidth,
        cards: [...document.querySelectorAll('.theme-option-content')].map(card => ({
            left: card.getBoundingClientRect().left,
            right: card.getBoundingClientRect().right,
            width: card.getBoundingClientRect().width
        }))
    }));
    expect(themeLayout.cards.every(card => (
        card.left >= 0 && card.right <= themeLayout.viewportWidth + 1 && card.width > 0
    ))).toBe(true);
    await page.locator('label.theme-option:has(input[value="light"])').click();
    await expect(page.locator('input[name="theme-preference"][value="light"]')).toBeChecked();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('label.theme-option:has(input[value="system"])').click();
    await expect(page.locator('input[name="theme-preference"][value="system"]')).toBeChecked();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.locator('label.theme-option:has(input[value="dark"])').click();
    await expect(page.locator('input[name="theme-preference"][value="dark"]')).toBeChecked();
    await scrollToBottom(page, '.settings-container');
    await expectInsideScroller(page, '.interface-settings-actions', '.settings-container');

    await page.locator('.tab[data-tab="content"]').click();
    await page.locator('#content-source-select').selectOption(String(seriesSource.id));
    const contentActionLayout = await page.locator('.content-actions').evaluate(actions => ({
        viewportWidth: window.innerWidth,
        scrollWidth: actions.scrollWidth,
        clientWidth: actions.clientWidth,
        buttons: [...actions.querySelectorAll('button')].map(button => ({
            left: button.getBoundingClientRect().left,
            right: button.getBoundingClientRect().right
        }))
    }));
    expect(contentActionLayout.scrollWidth).toBeLessThanOrEqual(contentActionLayout.clientWidth + 1);
    expect(contentActionLayout.buttons.every(button => (
        button.left >= 0 && button.right <= contentActionLayout.viewportWidth + 1
    ))).toBe(true);
    await scrollToBottom(page, '.settings-container');
    await expectInsideScroller(page, '#content-tree', '.settings-container');

    await page.route('**/api/settings/about**', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
            currentVersion: '2.5.2',
            latestVersion: null,
            releaseUrl: null,
            lastCheckedAt: null,
            automaticChecksEnabled: false,
            updateAvailable: null,
            state: 'disabled'
        })
    }));
    await page.locator('#about-tab').click();
    await expect(page.locator('#tab-about')).toHaveClass(/active/);
    await expect(page.locator('#about-update-badge')).toHaveText('Automatic checks off');
    await scrollToBottom(page, '.settings-container');
    await expectInsideScroller(page, '.about-project-links', '.settings-container');

    await page.locator('#mobile-menu-toggle').click();
    await page.locator('#account-menu-trigger').click();
    await expect(page.locator('#account-menu-popover')).toBeVisible();
    await page.locator('#account-security-link').click();
    await expect(page.locator('#page-account')).toHaveClass(/active/);
    await expect(page.locator('#two-factor-status-badge')).toHaveText('Not enabled');
    await expect(page.getByRole('button', { name: 'Enable two-factor authentication' })).toBeVisible();
    await page.getByRole('button', { name: 'Enable two-factor authentication' }).click();
    await page.locator('#account-password').fill(password);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.locator('#totp-qr-image')).toBeVisible();
    const accountScroll = await scrollToBottom(page, '#page-account');
    expect(accountScroll.scrollHeight).toBeGreaterThan(accountScroll.clientHeight);
    expect(accountScroll.scrollTop).toBeGreaterThan(0);
    await expectInsideScroller(page, '#account-enroll-confirm-form', '#page-account');

    // Compact landscape navigation must keep every destination and the
    // account menu inside the visible viewport.
    await page.setViewportSize({ width: 874, height: 402 });
    const navLayout = await page.evaluate(() => ({
        viewportWidth: window.innerWidth,
        links: [...document.querySelectorAll('.navbar-menu .nav-link, #account-menu-trigger')].map(link => ({
            id: link.id || link.dataset.page,
            left: link.getBoundingClientRect().left,
            right: link.getBoundingClientRect().right,
            visible: getComputedStyle(link).display !== 'none'
        }))
    }));
    expect(navLayout.links.find(link => link.id === 'account-menu-trigger')).toBeTruthy();
    expect(navLayout.links.every(link => (
        link.visible && link.left >= 0 && link.right <= navLayout.viewportWidth + 1
    ))).toBe(true);

    await page.evaluate(() => window.app.navigateTo('movies'));
    await expectFinalCardReachable(page, '#movies-grid', '.movie-card');
    await page.evaluate(() => window.app.navigateTo('series'));
    await expectFinalCardReachable(page, '#series-grid', '.series-card');

    await page.evaluate(() => {
        window.app.navigateTo('watch');
        window.app.pages.watch.showOverlay();
    });
    for (const viewport of [{ width: 402, height: 874 }, { width: 874, height: 320 }, { width: 874, height: 402 }]) {
        await page.setViewportSize(viewport);
        const layout = await page.locator('.watch-video-section').evaluate(section => {
            const bounds = section.getBoundingClientRect();
            const controls = section.querySelector('#watch-fullscreen').getBoundingClientRect();
            return { top: bounds.top, bottom: bounds.bottom, controlsTop: controls.top, controlsBottom: controls.bottom,
                viewportBottom: window.visualViewport.height + window.visualViewport.offsetTop };
        });
        expect(layout.bottom).toBeLessThanOrEqual(layout.viewportBottom + 1);
        expect(layout.controlsTop).toBeGreaterThanOrEqual(layout.top);
        expect(layout.controlsBottom).toBeLessThanOrEqual(layout.viewportBottom + 1);
    }

    // Some iPhone browsers expose the methods even though element fullscreen is disabled.
    // The Watch control should enter native video fullscreen and restore inline captions on exit.
    const watchFullscreen = await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const section = document.querySelector('.watch-video-section');
        Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false });
        Object.defineProperty(document, 'webkitFullscreenEnabled', { configurable: true, value: false });
        let elementCalls = 0, nativeCalls = 0;
        Object.defineProperty(section, 'requestFullscreen', { configurable: true, value: async () => { elementCalls++; } });
        Object.defineProperty(section, 'webkitRequestFullscreen', { configurable: true, value: () => { elementCalls++; } });
        Object.defineProperty(watch.video, 'webkitEnterFullscreen', { configurable: true, value: () => { nativeCalls++; } });
        const track = watch.video.addTextTrack('subtitles', 'Fullscreen test', 'en');
        watch.setActiveSubtitleTrack(track);
        const inlineMode = track.mode;
        document.getElementById('watch-fullscreen').click();
        const fullscreenMode = track.mode;
        watch.video.dispatchEvent(new Event('webkitendfullscreen'));
        const restoredMode = track.mode;
        watch.setActiveSubtitleTrack(null);
        delete document.fullscreenEnabled;
        delete document.webkitFullscreenEnabled;
        return { elementCalls, nativeCalls, inlineMode, fullscreenMode, restoredMode };
    });
    expect(watchFullscreen).toEqual({
        elementCalls: 0, nativeCalls: 1, inlineMode: 'hidden', fullscreenMode: 'showing', restoredMode: 'hidden'
    });

    // iPhone Safari does not expose the standard element fullscreen API for
    // the Live TV container. The custom control must fall back to native
    // video fullscreen instead of silently doing nothing.
    const nativeFullscreenCalls = await page.evaluate(() => {
        const player = window.app?.player;
        const fullscreenButton = document.getElementById('btn-fullscreen');
        if (!player?.container || !player?.video || !fullscreenButton) return -1;

        let calls = 0;
        Object.defineProperty(player.container, 'requestFullscreen', {
            configurable: true,
            value: undefined
        });
        Object.defineProperty(player.container, 'webkitRequestFullscreen', {
            configurable: true,
            value: undefined
        });
        Object.defineProperty(player.video, 'webkitEnterFullscreen', {
            configurable: true,
            value: () => { calls += 1; }
        });

        fullscreenButton.click();
        return calls;
    });
    expect(nativeFullscreenCalls).toBe(1);
});
