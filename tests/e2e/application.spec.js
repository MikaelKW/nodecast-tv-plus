const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { test, expect } = require('@playwright/test');
const OTPAuth = require('otpauth');

const fixtureBaseUrl = 'http://127.0.0.1:3211';

function isIgnorableGoogleFont404(text, resourceUrl) {
    if (!/Failed to load resource:.*status of 404/i.test(text)) return false;

    try {
        const url = new URL(resourceUrl);
        return url.protocol === 'https:' &&
            url.hostname === 'fonts.gstatic.com' &&
            /\.(?:woff2?|ttf|otf)$/i.test(url.pathname);
    } catch (error) {
        return false;
    }
}

async function waitForSync(page, sourceId) {
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch('/api/sources/status');
        if (!response.ok) return `http-${response.status}`;
        const statuses = await response.json();
        return statuses.find(status => status.source_id === id && status.type === 'all')?.status || 'pending';
    }, sourceId), { timeout: 30_000 }).toBe('success');
}

async function openQualityMenu(page) {
    const button = page.locator('#player-quality-btn');
    await page.locator('#video-player').hover();
    // Dismiss the transient information panel using the supported shortcut,
    // then keep the real pointer click and normal actionability checks. Without
    // this preparation the panel can intercept the click until controls hide.
    if (!(await page.locator('#now-playing').getAttribute('class')).split(/\s+/).includes('hidden')) {
        await button.focus();
        await page.keyboard.press('i');
        await expect(page.locator('#now-playing')).toHaveClass(/hidden/);
    }
    await button.click();
}

test('setup, source import, EPG, navigation, and playback work together', async ({ page }) => {
    // This scenario intentionally covers setup, source synchronization, media
    // processing, responsive layouts, and the bounded catalogue contract in a
    // single-use environment. Keep enough headroom for slower Windows runners
    // without reducing any individual assertion timeout.
    test.setTimeout(210_000);
    expect(isIgnorableGoogleFont404(
        'Failed to load resource: the server responded with a status of 404 ()',
        'https://fonts.gstatic.com/s/inter/v20/example.woff2'
    )).toBe(true);
    expect(isIgnorableGoogleFont404(
        'Failed to load resource: the server responded with a status of 404 ()',
        'http://127.0.0.1:3210/missing.woff2'
    )).toBe(false);
    expect(isIgnorableGoogleFont404(
        'Failed to load resource: the server responded with a status of 404 ()',
        'https://fonts.gstatic.com/missing.js'
    )).toBe(false);

    const browserErrors = [];
    const qualityLogs = [];
    const qualitySessionSources = [];
    const subtitleRequests = [];
    let expectedRejectedResourceErrors = 0;
    let expectedAuthenticationErrors = 0;
    page.on('pageerror', error => browserErrors.push(`pageerror: ${error.message}`));
    page.on('console', message => {
        if (message.text().includes('[Player]') && /quality|restor/i.test(message.text())) {
            qualityLogs.push(message.text());
        }
        if (message.type() !== 'error') return;
        if (expectedRejectedResourceErrors > 0 && message.text().includes('Failed to load resource')) {
            expectedRejectedResourceErrors -= 1;
            return;
        }
        if (expectedAuthenticationErrors > 0 && message.text().includes('Failed to load resource')) {
            expectedAuthenticationErrors -= 1;
            return;
        }
        if (isIgnorableGoogleFont404(message.text(), message.location().url)) return;
        browserErrors.push(`console: ${message.text()}`);
    });
    page.on('request', request => {
        if (request.method() === 'GET' && request.url().includes('/api/subtitle?')) {
            subtitleRequests.push(request.url());
            return;
        }
        if (request.method() !== 'POST' || !request.url().endsWith('/api/transcode/session')) return;
        const sourceUrl = request.postDataJSON()?.url;
        if (!sourceUrl) return;
        const sourcePath = new URL(sourceUrl).pathname;
        qualitySessionSources.push(sourcePath);
        if (sourcePath === '/browser-only.mp4') expectedRejectedResourceErrors += 1;
    });

    const password = crypto.randomBytes(24).toString('base64url');
    await page.goto('/login.html');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme-preference', 'dark');
    await expect(page.locator('#setup-message')).toHaveClass(/show/);
    await expect(page.locator('#sso-login-section')).toBeHidden();
    await expect(page.locator('#confirm-password-group')).toBeVisible();
    await expect(page.locator('#confirm-password')).toBeEnabled();
    const setupPasswordToggle = page.locator('.password-visibility-toggle[aria-controls="password"]');
    await expect(setupPasswordToggle).toHaveAttribute('aria-label', 'Show password');
    await setupPasswordToggle.click();
    await expect(page.locator('#password')).toHaveAttribute('type', 'text');
    await expect(setupPasswordToggle).toHaveAttribute('aria-label', 'Hide password');
    await setupPasswordToggle.click();
    await expect(page.locator('#password')).toHaveAttribute('type', 'password');
    await expect(page.locator('.password-visibility-toggle[aria-controls="confirm-password"]')).toBeVisible();
    await page.locator('#username').fill('e2e-admin');
    await page.locator('#password').fill(password);
    await expect(page.locator('#confirm-password')).toBeVisible();
    await page.locator('#confirm-password').fill(`${password}-different`);
    await page.getByRole('button', { name: 'Create Account', exact: true }).click();
    await expect(page.locator('#error-message')).toHaveText('Passwords do not match');
    await expect(page).toHaveURL(/\/login\.html$/);
    await page.locator('#confirm-password').fill(password);
    await page.getByRole('button', { name: 'Create Account', exact: true }).click();
    await expect(page).toHaveURL(/\/#mfa-onboarding$/);
    await expect(page.getByText('NodeCast TV Plus', { exact: true }).first()).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean(
        window.app?.currentUser && window.app?.sourceManager && window.app?.channelList
    ))).toBe(true);
    await expect(page.locator('#page-mfa-onboarding')).toHaveClass(/active/);
    await expect(page.getByRole('heading', { name: 'Protect your account with MFA' })).toBeVisible();
    await expect(page.getByText('MFA is recommended but optional.')).toBeVisible();

    // An unfinished prompt survives refresh, but Continue replaces it in
    // history and opens Account security, where the available methods are
    // offered. Passkeys need a host name, so only the authenticator app is
    // offered at this IP address; the passkey suite covers both choices.
    await page.reload();
    await expect(page).toHaveURL(/\/#mfa-onboarding$/);
    await expect(page.locator('#page-mfa-onboarding')).toHaveClass(/active/);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page).toHaveURL(/\/#account$/);
    await expect(page.locator('#page-account')).toHaveClass(/active/);
    await expect(page.getByRole('button', { name: 'Enable two-factor authentication' })).toBeFocused();
    await expect(page.locator('#two-factor-flow')).toBeHidden();
    expect(await page.evaluate(() => NodeCastOnboarding.isMfaPending())).toBe(false);

    // Subtitle preferences live under Settings > Preferences, clearly state
    // their account-specific scope, persist on the server, and default to the
    // historical behavior of starting with subtitles off.
    await page.locator('.nav-link[data-page="settings"]').click();
    await expect(page.locator('#page-settings')).toHaveClass(/active/);
    await page.locator('#diagnostics-tab').click();
    await expect(page.locator('#tab-diagnostics')).toHaveClass(/active/);
    await expect(page.locator('#diagnostics-content')).toContainText('Application and resources');
    await expect(page.locator('#diagnostics-content')).toContainText('Managed playback sessions');
    await expect(page.locator('#diagnostics-status')).toContainText('Updated');
    await page.locator('#diagnostics-refresh').click();
    await expect(page.locator('#diagnostics-status')).toContainText('Updated');
    await expect(page.locator('#diagnostics-download-button')).toBeDisabled();
    await page.locator('#diagnostics-preview-button').click();
    await expect(page.locator('#diagnostics-preview')).toBeVisible();
    await expect(page.locator('#diagnostics-preview-status')).toContainText('Review this snapshot');
    await expect(page.locator('#diagnostics-download-button')).toBeEnabled();
    const reviewedSnapshot = await page.locator('#diagnostics-preview').textContent();
    expect(JSON.parse(reviewedSnapshot).schemaVersion).toBe(1);
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#diagnostics-download-button').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('nodecast-support-snapshot.json');
    expect(await fs.readFile(await download.path(), 'utf8')).toBe(reviewedSnapshot);
    await page.evaluate(async () => {
        const panel = window.app.pages.settings.diagnosticsPanel;
        const original = window.API.diagnostics.getSummary;
        window.API.diagnostics.getSummary = async () => { throw new Error('Synthetic access change'); };
        try {
            await panel.load();
        } finally {
            window.API.diagnostics.getSummary = original;
        }
    });
    await expect(page.locator('#diagnostics-content')).toBeEmpty();
    await expect(page.locator('#diagnostics-preview')).toBeEmpty();
    await expect(page.locator('#diagnostics-download-button')).toBeDisabled();
    await page.getByRole('button', { name: 'Preferences', exact: true }).click();
    await expect(page.locator('#tab-preferences')).toHaveClass(/active/);
    await expect(page.locator('#diagnostics-content')).toBeEmpty();
    await expect(page.locator('#diagnostics-preview')).toBeEmpty();
    await expect(page.locator('#diagnostics-download-button')).toBeDisabled();
    await expect(page.locator('.preference-scope-note')).toContainText('currently signed-in account');
    await expect(page.locator('.preference-scope-note')).toContainText('not change the global settings');
    await expect(page.locator('#setting-live-tv-layout')).toHaveValue('grouped');
    await expect(page.locator('#setting-live-tv-order')).toHaveValue('channel-number');
    await expect(page.locator('#setting-live-tv-order')).toBeDisabled();
    await expect(page.locator('#flat-list-order-group')).toHaveClass(/is-disabled/);
    await expect(page.locator('#setting-live-tv-order')).toHaveCSS('opacity', '0.45');
    await expect(page.locator('#flat-list-order-requirement')).toHaveText(
        'Choose Flat channel list to enable flat list ordering.'
    );
    await expect(page.locator('#flat-list-order-requirement')).toBeVisible();
    await expect(page.locator('#preferred-subtitle-language')).toHaveValue('');
    await expect(page.locator('#automatic-subtitle-mode')).toHaveValue('off');
    await expect(page.locator('#automatic-subtitle-mode option[value="preferred"]')).toBeDisabled();
    await expect(page.locator('#preferred-subtitle-language-requirement')).toContainText(
        'Choose a preferred language to enable Always preferred.'
    );
    await expect(page.locator('#preferred-subtitle-language-requirement')).toBeVisible();
    await expect(page.locator('#subtitle-text-scale')).toHaveValue('100');
    await expect(page.locator('#subtitle-background-opacity')).toHaveValue('0');
    await expect(page.locator('#subtitle-edge-style')).toHaveValue('outline');
    await expect(page.locator('#subtitle-vertical-position')).toHaveValue('7');
    await expect(page.locator('#subtitle-appearance-preview')).toBeVisible();

    const customSubtitleAppearance = {
        textScale: 125,
        textColor: '#000000',
        backgroundColor: '#123456',
        backgroundOpacity: 60,
        edgeStyle: 'shadow',
        verticalPosition: 18
    };
    const setAppearanceControl = (selector, value) => page.locator(selector).evaluate((element, nextValue) => {
        element.value = String(nextValue);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    await setAppearanceControl('#subtitle-text-scale', customSubtitleAppearance.textScale);
    await setAppearanceControl('#subtitle-text-color', customSubtitleAppearance.textColor);
    await setAppearanceControl('#subtitle-background-color', customSubtitleAppearance.backgroundColor);
    await setAppearanceControl('#subtitle-background-opacity', customSubtitleAppearance.backgroundOpacity);
    await page.locator('#subtitle-edge-style').selectOption(customSubtitleAppearance.edgeStyle);
    await setAppearanceControl('#subtitle-vertical-position', customSubtitleAppearance.verticalPosition);
    await expect(page.locator('#subtitle-text-scale-value')).toHaveText('125%');
    await expect(page.locator('#subtitle-background-opacity-value')).toHaveText('60%');
    await expect(page.locator('#subtitle-vertical-position-value')).toHaveText('18% from bottom');
    expect(await page.locator('#subtitle-appearance-preview').evaluate(element => ({
        textColor: element.style.getPropertyValue('--subtitle-text-color'),
        background: element.style.getPropertyValue('--subtitle-background-color'),
        edge: element.style.getPropertyValue('--subtitle-text-shadow'),
        position: element.style.getPropertyValue('--subtitle-position-percent')
    }))).toEqual({
        textColor: '#000000',
        background: 'rgba(18, 52, 86, 0.6)',
        edge: expect.stringContaining('255, 255, 255'),
        position: '18%'
    });
    await page.getByRole('button', { name: 'Reset appearance' }).click();
    await expect(page.locator('#subtitle-text-scale')).toHaveValue('100');
    await expect(page.locator('#subtitle-background-opacity')).toHaveValue('0');
    await expect(page.locator('#subtitle-edge-style')).toHaveValue('outline');
    await expect(page.locator('#subtitle-vertical-position')).toHaveValue('7');
    await expect(page.locator('#subtitle-preferences-status')).toContainText('Save subtitle preferences');

    await setAppearanceControl('#subtitle-text-scale', customSubtitleAppearance.textScale);
    await setAppearanceControl('#subtitle-text-color', customSubtitleAppearance.textColor);
    await setAppearanceControl('#subtitle-background-color', customSubtitleAppearance.backgroundColor);
    await setAppearanceControl('#subtitle-background-opacity', customSubtitleAppearance.backgroundOpacity);
    await page.locator('#subtitle-edge-style').selectOption(customSubtitleAppearance.edgeStyle);
    await setAppearanceControl('#subtitle-vertical-position', customSubtitleAppearance.verticalPosition);
    await page.locator('#preferred-subtitle-language').selectOption('no');
    await expect(page.locator('#automatic-subtitle-mode option[value="preferred"]')).toBeEnabled();
    await expect(page.locator('#preferred-subtitle-language-requirement')).toBeVisible();
    await page.locator('#automatic-subtitle-mode').selectOption('preferred');
    await page.getByRole('button', { name: 'Save subtitle preferences' }).click();
    await expect(page.locator('#subtitle-preferences-status')).toHaveText('Subtitle preferences saved.');
    await expect.poll(() => page.evaluate(() => window.app.currentUser.subtitlePreferences)).toEqual({
        language: 'no',
        mode: 'preferred',
        appearance: customSubtitleAppearance
    });
    await page.locator('#preferred-subtitle-language').selectOption('');
    await expect(page.locator('#automatic-subtitle-mode')).toHaveValue('off');
    await expect(page.locator('#automatic-subtitle-mode option[value="preferred"]')).toBeDisabled();
    await expect(page.locator('#preferred-subtitle-language-requirement')).toBeVisible();
    await page.getByRole('button', { name: 'Save subtitle preferences' }).click();
    await expect.poll(() => page.evaluate(() => window.app.currentUser.subtitlePreferences)).toEqual({
        language: '',
        mode: 'off',
        appearance: customSubtitleAppearance
    });

    // Without a second factor of their own, administrators cannot require one.
    await page.locator('#users-tab').click();
    await expect(page.locator('#mfa-requirement-status')).toContainText('Add a passkey or an authenticator app');
    await expect(page.locator('#mfa-requirement-toggle')).toBeDisabled();

    await page.locator('#account-menu-trigger').click();
    await page.locator('#account-security-link').click();
    await expect(page).toHaveURL(/\/#account$/);
    await expect(page.locator('#page-account')).toHaveClass(/active/);

    // Enroll through the same guided flow presented to local accounts, then
    // prove password sign-in stops at the server-side challenge until a fresh
    // authenticator code is supplied.
    await expect(page.locator('#account-menu-initial')).toHaveText('E');
    await expect(page.locator('#two-factor-status-badge')).toHaveText('Not enabled');
    await page.getByRole('button', { name: 'Enable two-factor authentication' }).click();
    await expect(page.locator('#account-enroll-start-form')).toBeVisible();
    await page.locator('#account-password').fill(password);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.locator('#totp-qr-image')).toBeVisible();
    const enrollmentSecret = await page.locator('#totp-manual-secret').textContent();
    const authenticator = new OTPAuth.TOTP({
        issuer: 'NodeCast TV Plus',
        label: 'e2e-admin',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(enrollmentSecret)
    });
    const initialAuthenticatorCode = authenticator.generate();
    const wrongAuthenticatorCode = `${initialAuthenticatorCode.slice(0, -1)}${(Number(initialAuthenticatorCode.at(-1)) + 1) % 10}`;
    await page.locator('#account-confirm-code').fill(wrongAuthenticatorCode);
    expectedAuthenticationErrors += 1;
    await page.getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(page.locator('.account-flow-error')).toHaveText('Invalid authentication code.');
    await expect(page.getByRole('button', { name: 'Enable', exact: true })).toBeEnabled();
    await page.locator('#account-confirm-code').fill(authenticator.generate());
    await page.getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(page.locator('#account-recovery-codes')).toBeVisible();
    await expect(page.locator('#account-recovery-codes')).toContainText('-');
    const adminRecoveryCodes = (await page.locator('#account-recovery-codes').textContent())
        .split('\n').map(code => code.trim()).filter(Boolean);
    await page.getByRole('button', { name: 'I have saved them' }).click();
    await expect(page.locator('#two-factor-status-badge')).toHaveText('Enabled');
    expect(await page.evaluate(() => Object.keys(localStorage).filter(key => /totp|factor|recovery/i.test(key)))).toEqual([]);
    await expect(page.locator('#totp-manual-secret')).toHaveCount(0);
    await expect(page.locator('#account-recovery-codes')).toHaveCount(0);

    // Returning to Settings, which reopens on the users tab, reflects the new
    // factor without switching tabs or reloading.
    await page.locator('.nav-link[data-page="settings"]').click();
    await expect(page.locator('#tab-users')).toHaveClass(/active/);
    await expect(page.locator('#mfa-requirement-toggle')).toBeEnabled();
    await expect(page.locator('#mfa-requirement-status')).toContainText('Not required.');

    await page.locator('#account-menu-trigger').click();
    await page.locator('#logout-btn').click();
    await expect(page).toHaveURL(/\/login\.html\?signed_out=1$/);
    await page.goto('/login.html');
    await expect(page.locator('#confirm-password-group')).toBeHidden();
    await expect(page.locator('#confirm-password')).toBeDisabled();
    await page.locator('#username').fill('e2e-admin');
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page.locator('#two-factor-form')).toBeVisible();
    await expect(page).toHaveURL(/\/login\.html$/);
    const nextAuthenticatorCode = authenticator.generate({ timestamp: Date.now() + 30_000 });
    await page.locator('#two-factor-code').fill(nextAuthenticatorCode);
    await page.getByRole('button', { name: 'Verify', exact: true }).click();
    await expect(page).toHaveURL(/\/(?:#home)?$/);
    await expect.poll(() => page.evaluate(() => window.app?.currentUser?.twoFactorEnabled)).toBe(true);
    await expect(page.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    expect(await page.evaluate(() => NodeCastOnboarding.isMfaPending())).toBe(false);

    // An existing installation cannot reopen first-run onboarding by using
    // its internal hash directly.
    await page.goto('/?existing-installation-check=1#mfa-onboarding');
    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#home');
    await expect(page.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);

    await page.locator('.nav-link[data-page="settings"]').click();
    await expect(page.locator('#page-settings')).toHaveClass(/active/);
    await page.locator('#users-tab').click();
    await expect(page.locator('#tab-users')).toHaveClass(/active/);
    const newPassword = `${password}-viewer`;
    await page.locator('#new-username').fill('confirmed-viewer');
    await page.locator('#new-password').fill(newPassword);
    await page.locator('#new-password-confirmation').fill(`${newPassword}-different`);
    const newPasswordToggle = page.locator('.password-visibility-toggle[aria-controls="new-password"]');
    await newPasswordToggle.click();
    await expect(page.locator('#new-password')).toHaveAttribute('type', 'text');
    await expect(newPasswordToggle).toHaveAttribute('aria-label', 'Hide password');
    await page.getByRole('button', { name: 'Add User', exact: true }).click();
    await expect(page.locator('#new-password-error')).toBeVisible();
    await expect(page.locator('#new-password-error')).toHaveText('Passwords do not match.');
    await expect(page.locator('#user-list')).not.toContainText('confirmed-viewer');

    await page.locator('#new-password-confirmation').fill(newPassword);
    const createdDialog = page.waitForEvent('dialog');
    await page.getByRole('button', { name: 'Add User', exact: true }).click();
    const dialog = await createdDialog;
    expect(dialog.message()).toBe('User created successfully!');
    await dialog.accept();
    await expect(page.locator('#user-list')).toContainText('confirmed-viewer');
    await expect(page.locator('#new-password')).toHaveValue('');
    await expect(page.locator('#new-password-confirmation')).toHaveValue('');
    await expect(page.locator('#new-password')).toHaveAttribute('type', 'password');
    await expect(page.locator('#new-password-confirmation')).toHaveAttribute('type', 'password');
    await expect(newPasswordToggle).toHaveAttribute('aria-label', 'Show password');
    await expect(page.locator('.password-visibility-toggle[aria-controls="new-password-confirmation"]'))
        .toHaveAttribute('aria-label', 'Show password');

    // Viewer accounts must be able to manage their own Preferences without
    // exposing administrator-only source, interface, playback, transcoding,
    // content, user, or server-information controls.
    const viewerContext = await page.context().browser().newContext({
        baseURL: new URL(page.url()).origin
    });
    const viewerPage = await viewerContext.newPage();
    await viewerPage.goto('/login.html');
    await viewerPage.locator('#username').fill('confirmed-viewer');
    await viewerPage.locator('#password').fill(newPassword);
    await viewerPage.getByRole('button', { name: 'Sign In', exact: true }).click();
    await viewerPage.waitForURL(url => !url.pathname.endsWith('/login.html'));
    await viewerPage.waitForFunction(() => window.app?.currentUser?.role === 'viewer');
    // A newly created local viewer is offered MFA once. Skipping explains
    // where to enable it later, then opens the application normally, and the
    // choice is stored for the account rather than in this browser.
    await expect(viewerPage).toHaveURL(/\/#mfa-onboarding$/);
    await expect(viewerPage.locator('#page-mfa-onboarding')).toHaveClass(/active/);
    await expect(viewerPage.locator('.mfa-onboarding-intro')).toContainText('protect your account');
    expect(await viewerPage.evaluate(() => NodeCastOnboarding.isMfaPending())).toBe(false);
    await viewerPage.reload();
    await expect(viewerPage.locator('#page-mfa-onboarding')).toHaveClass(/active/);
    await viewerPage.getByRole('button', { name: 'Skip for now' }).click();
    await expect(viewerPage.getByRole('dialog', { name: 'Set up MFA later' })).toBeVisible();
    await viewerPage.getByRole('button', { name: 'Go back' }).click();
    await expect(viewerPage.locator('#mfa-onboarding-skip-dialog')).toBeHidden();
    await viewerPage.getByRole('button', { name: 'Skip for now' }).click();
    await viewerPage.getByRole('button', { name: 'Continue to NodeCast' }).click();
    await expect(viewerPage).toHaveURL(/\/#home$/);
    await expect(viewerPage.locator('#page-home')).toHaveClass(/active/);
    await viewerPage.evaluate(() => localStorage.clear());
    await viewerPage.evaluate(() => sessionStorage.clear());
    await viewerPage.reload();
    await viewerPage.waitForFunction(() => window.app?.ready);
    await viewerPage.evaluate(() => window.app.ready);
    await expect(viewerPage).toHaveURL(/\/#home$/);
    await expect(viewerPage.locator('#page-home')).toHaveClass(/active/);
    expect(await viewerPage.evaluate(() => window.app.currentUser.mfaOnboardingPending)).toBe(false);
    await expect(viewerPage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    const viewerSettingsLink = viewerPage.locator('.nav-link[data-page="settings"]');
    await expect(viewerSettingsLink).toBeVisible();
    await viewerSettingsLink.click();
    await expect(viewerPage.locator('#page-settings')).toHaveClass(/active/);
    await expect(viewerPage.locator('#tab-preferences')).toHaveClass(/active/);
    await expect(viewerPage.locator('.tab[data-tab="preferences"]')).toBeVisible();
    for (const tabName of ['sources', 'interface', 'player', 'transcode', 'content', 'users', 'diagnostics', 'about']) {
        await expect(viewerPage.locator(`.tab[data-tab="${tabName}"]`)).toBeHidden();
    }
    await expect(viewerPage.locator('#setting-live-tv-layout')).toHaveValue('grouped');
    await expect(viewerPage.locator('#setting-live-tv-autoplay')).not.toBeChecked();
    await expect(viewerPage.locator('#setting-live-tv-startup-mode')).toBeDisabled();
    await viewerPage.locator('#setting-live-tv-layout').selectOption('flat');
    await expect(viewerPage.locator('#setting-live-tv-order')).toBeEnabled();
    await viewerPage.locator('#setting-live-tv-order').selectOption('alphabetical');
    await viewerPage.locator('#setting-live-tv-autoplay').check();
    await expect(viewerPage.locator('#setting-live-tv-startup-mode')).toBeEnabled();
    await viewerPage.locator('#setting-live-tv-startup-mode').selectOption('first-channel');
    await viewerPage.getByRole('button', { name: 'Save Live TV preferences' }).click();
    await expect(viewerPage.locator('#live-tv-preferences-status')).toHaveText('Live TV preferences saved.');
    await expect.poll(() => viewerPage.evaluate(() => window.app.currentUser.liveTvPreferences)).toEqual({
        layout: 'flat',
        order: 'alphabetical',
        autoPlayOnStartup: true,
        startupChannelMode: 'first-channel'
    });
    await viewerPage.locator('#preferred-subtitle-language').selectOption('en');
    await viewerPage.locator('#automatic-subtitle-mode').selectOption('preferred');
    await viewerPage.getByRole('button', { name: 'Save subtitle preferences' }).click();
    await expect(viewerPage.locator('#subtitle-preferences-status')).toHaveText('Subtitle preferences saved.');
    await expect.poll(() => viewerPage.evaluate(() => window.app.currentUser.subtitlePreferences)).toEqual({
        language: 'en',
        mode: 'preferred',
        appearance: {
            textScale: 100,
            textColor: '#ffffff',
            backgroundColor: '#000000',
            backgroundOpacity: 0,
            edgeStyle: 'outline',
            verticalPosition: 7
        }
    });
    await viewerContext.close();

    // A second, separately created account still receives its own prompt.
    // Continue records the choice and opens the existing enrollment flow;
    // leaving enrollment unfinished does not bring the prompt back on
    // refresh, on another device, or through the internal hash.
    const continuePassword = `${password}-continue`;
    const continueAccount = await page.request.post('/api/auth/users', {
        data: {
            username: 'continue-admin',
            password: continuePassword,
            passwordConfirmation: continuePassword,
            role: 'admin'
        }
    });
    expect(continueAccount.status()).toBe(201);
    const signInContinueAdmin = async () => {
        const context = await page.context().browser().newContext({ baseURL: new URL(page.url()).origin });
        const continuePage = await context.newPage();
        await continuePage.goto('/login.html');
        await continuePage.locator('#username').fill('continue-admin');
        await continuePage.locator('#password').fill(continuePassword);
        await continuePage.getByRole('button', { name: 'Sign In', exact: true }).click();
        await continuePage.waitForURL(url => !url.pathname.endsWith('/login.html'));
        await continuePage.waitForFunction(() => window.app?.currentUser?.username === 'continue-admin');
        await continuePage.evaluate(() => window.app.ready);
        return { context, continuePage };
    };
    const firstDevice = await signInContinueAdmin();
    await expect(firstDevice.continuePage).toHaveURL(/\/#mfa-onboarding$/);
    await expect(firstDevice.continuePage.locator('#page-mfa-onboarding')).toHaveClass(/active/);
    await firstDevice.continuePage.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(firstDevice.continuePage).toHaveURL(/\/#account$/);
    await expect(firstDevice.continuePage.locator('#page-account')).toHaveClass(/active/);
    await firstDevice.continuePage.getByRole('button', { name: 'Enable two-factor authentication' }).click();
    await expect(firstDevice.continuePage.locator('#account-enroll-start-form')).toBeVisible();
    await firstDevice.continuePage.reload();
    await firstDevice.continuePage.waitForFunction(() => window.app?.ready);
    await firstDevice.continuePage.evaluate(() => window.app.ready);
    await expect(firstDevice.continuePage).toHaveURL(/\/#account$/);
    await expect(firstDevice.continuePage.locator('#page-account')).toHaveClass(/active/);
    await expect(firstDevice.continuePage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    await firstDevice.context.close();
    const secondDevice = await signInContinueAdmin();
    await expect(secondDevice.continuePage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    expect(await secondDevice.continuePage.evaluate(() => window.app.currentUser.mfaOnboardingPending)).toBe(false);
    await secondDevice.continuePage.goto('/?interrupted-enrollment-check=1#mfa-onboarding');
    await expect.poll(() => secondDevice.continuePage.evaluate(() => window.location.hash)).not.toBe('#mfa-onboarding');
    await expect(secondDevice.continuePage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    await secondDevice.context.close();

    // Administrators can require two-factor authentication. Changing the
    // setting asks for the password and a current second factor; accounts
    // without one can then only reach the prompt and Account security.
    const setRequirement = async (required, recoveryCode) => {
        await page.locator('.nav-link[data-page="settings"]').click();
        await page.locator('#users-tab').click();
        const toggle = page.locator('#mfa-requirement-toggle');
        await expect(toggle).toBeEnabled();
        await expect(toggle).toBeChecked({ checked: !required });
        await page.locator('#mfa-requirement-card .setting-toggle').click();
        const dialog = page.getByRole('dialog', {
            name: required ? 'Require two-factor authentication' : 'Stop requiring two-factor authentication'
        });
        await dialog.locator('#mfa-requirement-password').fill(password);
        await dialog.locator('#mfa-requirement-factor-type').selectOption('recovery');
        await dialog.locator('#mfa-requirement-factor').fill(recoveryCode);
        await dialog.getByRole('button', { name: required ? 'Require 2FA' : 'Stop requiring 2FA' }).click();
        await expect(dialog).toBeHidden();
        await expect(toggle).toBeChecked({ checked: required });
    };
    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('#users-tab').click();
    await expect(page.locator('#mfa-requirement-status')).toContainText('Not required.');
    await page.locator('#mfa-requirement-card .setting-toggle').click();
    const wrongPasswordDialog = page.getByRole('dialog', { name: 'Require two-factor authentication' });
    await wrongPasswordDialog.locator('#mfa-requirement-password').fill(`${password}-wrong`);
    await wrongPasswordDialog.locator('#mfa-requirement-factor-type').selectOption('recovery');
    await wrongPasswordDialog.locator('#mfa-requirement-factor').fill(adminRecoveryCodes[0]);
    expectedAuthenticationErrors += 1;
    await wrongPasswordDialog.getByRole('button', { name: 'Require 2FA' }).click();
    await expect(wrongPasswordDialog.locator('.account-flow-error')).toHaveText('Password verification failed.');
    await wrongPasswordDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#mfa-requirement-toggle')).not.toBeChecked();
    await setRequirement(true, adminRecoveryCodes[0]);
    await expect(page.locator('#mfa-requirement-status')).toContainText('Required.');

    const requiredPassword = `${password}-required`;
    const requiredAccount = await page.request.post('/api/auth/users', {
        data: {
            username: 'required-viewer',
            password: requiredPassword,
            passwordConfirmation: requiredPassword,
            role: 'viewer'
        }
    });
    expect(requiredAccount.status()).toBe(201);
    const requiredContext = await page.context().browser().newContext({ baseURL: new URL(page.url()).origin });
    const requiredPage = await requiredContext.newPage();
    await requiredPage.goto('/login.html');
    await requiredPage.locator('#username').fill('required-viewer');
    await requiredPage.locator('#password').fill(requiredPassword);
    await requiredPage.getByRole('button', { name: 'Sign In', exact: true }).click();
    await requiredPage.waitForURL(url => !url.pathname.endsWith('/login.html'));
    await requiredPage.waitForFunction(() => window.app?.enrollmentOnly === true);
    await expect(requiredPage).toHaveURL(/\/#mfa-onboarding$/);
    await expect(requiredPage.locator('.mfa-onboarding-eyebrow')).toHaveText('Required by your administrator');
    await expect(requiredPage.getByRole('button', { name: 'Skip for now' })).toBeHidden();
    // Application links are hidden, but the account menu keeps Logout reachable.
    for (const link of await requiredPage.locator('#navbar-menu .nav-link').all()) await expect(link).toBeHidden();
    await expect(requiredPage.locator('#account-menu-trigger')).toBeVisible();
    await requiredPage.locator('#account-menu-trigger').click();
    await expect(requiredPage.locator('#logout-btn')).toBeVisible();
    await requiredPage.keyboard.press('Escape');
    await expect(requiredPage.locator('#account-menu-popover')).toBeHidden();
    // Reloading on another page's address still leads to the prompt.
    await requiredPage.goto('/?required-check=1#live');
    await requiredPage.waitForFunction(() => window.app?.enrollmentOnly === true);
    await expect(requiredPage).toHaveURL(/#mfa-onboarding$/);
    await requiredPage.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(requiredPage).toHaveURL(/#account$/);
    await expect(requiredPage.locator('#account-mfa-required')).toBeVisible();
    await expect(requiredPage.locator('#account-menu-trigger')).toBeVisible();
    await requiredPage.getByRole('button', { name: 'Enable two-factor authentication' }).click();
    await requiredPage.locator('#account-password').fill(requiredPassword);
    await requiredPage.locator('#account-enroll-start-form').getByRole('button', { name: 'Continue' }).click();
    await expect(requiredPage.locator('#totp-qr-image')).toBeVisible();
    const requiredSecret = await requiredPage.locator('#totp-manual-secret').textContent();
    await requiredPage.locator('#account-confirm-code').fill(new OTPAuth.TOTP({
        issuer: 'NodeCast TV Plus',
        label: 'required-viewer',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(requiredSecret)
    }).generate());
    await requiredPage.getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(requiredPage.locator('#account-recovery-codes')).toBeVisible();
    const requiredRecoveryCodes = (await requiredPage.locator('#account-recovery-codes').textContent())
        .split('\n').map(code => code.trim()).filter(Boolean);
    await requiredPage.getByRole('button', { name: 'I have saved them' }).click();
    await requiredPage.waitForFunction(() => window.app?.ready && window.app.enrollmentOnly !== true);
    await requiredPage.evaluate(() => window.app.ready);
    await expect(requiredPage.locator('#navbar-menu')).toBeVisible();
    await expect(requiredPage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    // An account that lost its only authenticator app can replace it in
    // place with a recovery code while the requirement refuses removal.
    await requiredPage.locator('#account-menu-trigger').click();
    await requiredPage.locator('#account-security-link').click();
    await expect(requiredPage.locator('#page-account')).toHaveClass(/active/);
    await requiredPage.getByRole('button', { name: 'Replace authenticator app' }).click();
    await requiredPage.locator('#account-password').fill(requiredPassword);
    await requiredPage.locator('#account-factor-type').selectOption('recovery');
    await requiredPage.locator('#account-factor').fill(requiredRecoveryCodes[0]);
    await requiredPage.locator('#account-enroll-start-form').getByRole('button', { name: 'Continue' }).click();
    await expect(requiredPage.locator('#totp-qr-image')).toBeVisible();
    const replacementSecret = await requiredPage.locator('#totp-manual-secret').textContent();
    expect(replacementSecret).not.toBe(requiredSecret);
    await requiredPage.locator('#account-confirm-code').fill(new OTPAuth.TOTP({
        issuer: 'NodeCast TV Plus',
        label: 'required-viewer',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(replacementSecret)
    }).generate());
    await requiredPage.getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(requiredPage.getByRole('heading', { name: 'Authenticator app replaced' })).toBeVisible();
    await requiredPage.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(requiredPage.locator('#two-factor-status-badge')).toHaveText('Enabled');
    await requiredContext.close();

    // A factor added in another tab ends required enrollment in this one as
    // soon as Account loads the status, without a manual reload.
    const otherTabPassword = `${password}-other-tab`;
    expect((await page.request.post('/api/auth/users', {
        data: {
            username: 'required-other-tab',
            password: otherTabPassword,
            passwordConfirmation: otherTabPassword,
            role: 'viewer'
        }
    })).status()).toBe(201);
    const otherTabContext = await page.context().browser().newContext({ baseURL: new URL(page.url()).origin });
    const otherTabPage = await otherTabContext.newPage();
    await otherTabPage.goto('/login.html');
    await otherTabPage.locator('#username').fill('required-other-tab');
    await otherTabPage.locator('#password').fill(otherTabPassword);
    await otherTabPage.getByRole('button', { name: 'Sign In', exact: true }).click();
    await otherTabPage.waitForURL(url => !url.pathname.endsWith('/login.html'));
    await otherTabPage.waitForFunction(() => window.app?.enrollmentOnly === true);
    await expect(otherTabPage).toHaveURL(/#mfa-onboarding$/);
    const otherTabEnrollment = await otherTabContext.request.post('/api/auth/2fa/enroll', {
        data: { password: otherTabPassword }
    });
    expect(otherTabEnrollment.status()).toBe(200);
    const otherTabConfirmation = await otherTabContext.request.post('/api/auth/2fa/confirm', {
        data: {
            code: new OTPAuth.TOTP({
                issuer: 'NodeCast TV Plus',
                label: 'required-other-tab',
                algorithm: 'SHA1',
                digits: 6,
                period: 30,
                secret: OTPAuth.Secret.fromBase32((await otherTabEnrollment.json()).manualSecret)
            }).generate()
        }
    });
    expect(otherTabConfirmation.status()).toBe(200);
    await otherTabPage.getByRole('button', { name: 'Continue', exact: true }).click();
    await otherTabPage.waitForFunction(() => window.app?.ready && window.app.enrollmentOnly !== true);
    await otherTabPage.evaluate(() => window.app.ready);
    await expect(otherTabPage.locator('#navbar-menu')).toBeVisible();
    await expect(otherTabPage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    await otherTabContext.close();

    // Turning the requirement off also releases a tab that is still on the
    // required prompt, without a reload or an enrollment.
    const policyOffPassword = `${password}-policy-off`;
    expect((await page.request.post('/api/auth/users', {
        data: {
            username: 'required-policy-off',
            password: policyOffPassword,
            passwordConfirmation: policyOffPassword,
            role: 'viewer'
        }
    })).status()).toBe(201);
    const policyOffContext = await page.context().browser().newContext({ baseURL: new URL(page.url()).origin });
    const policyOffPage = await policyOffContext.newPage();
    await policyOffPage.goto('/login.html');
    await policyOffPage.locator('#username').fill('required-policy-off');
    await policyOffPage.locator('#password').fill(policyOffPassword);
    await policyOffPage.getByRole('button', { name: 'Sign In', exact: true }).click();
    await policyOffPage.waitForURL(url => !url.pathname.endsWith('/login.html'));
    await policyOffPage.waitForFunction(() => window.app?.enrollmentOnly === true);
    await expect(policyOffPage).toHaveURL(/#mfa-onboarding$/);

    await setRequirement(false, adminRecoveryCodes[1]);
    await policyOffPage.getByRole('button', { name: 'Continue', exact: true }).click();
    await policyOffPage.waitForFunction(() => window.app?.ready && window.app.enrollmentOnly !== true);
    await policyOffPage.evaluate(() => window.app.ready);
    await expect(policyOffPage.locator('#navbar-menu')).toBeVisible();
    expect(await policyOffPage.evaluate(() => window.app.currentUser.mfaEnrollmentRequired)).toBe(false);
    await policyOffContext.close();
    await expect(page.locator('#mfa-requirement-status')).toContainText('Not required.');
    await expect.poll(() => page.evaluate(() => window.app.currentUser.liveTvPreferences)).toEqual({
        layout: 'grouped',
        order: 'channel-number',
        autoPlayOnStartup: false,
        startupChannelMode: 'last-active'
    });
    await expect.poll(() => page.evaluate(() => window.app.currentUser.subtitlePreferences)).toEqual({
        language: '',
        mode: 'off',
        appearance: customSubtitleAppearance
    });

    // About uses a fixed server-side GitHub endpoint. Keep the browser test
    // deterministic while covering current, update-available, and disabled UI states.
    let automaticUpdateChecks = true;
    let manualUpdateChecks = 0;
    page.on('request', request => {
        if (request.method() !== 'PUT' || !request.url().endsWith('/api/settings')) return;
        const requested = request.postDataJSON()?.automaticUpdateChecks;
        if (typeof requested === 'boolean') automaticUpdateChecks = requested;
    });
    await page.route('**/api/settings/about**', async route => {
        const manual = route.request().method() === 'POST';
        if (manual) manualUpdateChecks += 1;
        const latestVersion = manual ? '2.5.3' : '2.5.2';
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                currentVersion: '2.5.2',
                latestVersion,
                releaseUrl: `https://github.com/MikaelKW/nodecast-tv-plus/releases/tag/v${latestVersion}`,
                publishedAt: '2026-08-01T08:00:00.000Z',
                lastCheckedAt: '2026-08-01T09:00:00.000Z',
                lastErrorAt: null,
                automaticChecksEnabled: automaticUpdateChecks,
                updateAvailable: manual,
                state: automaticUpdateChecks || manual
                    ? (manual ? 'update-available' : 'up-to-date')
                    : 'disabled'
            })
        });
    });

    await page.locator('#about-tab').click();
    await expect(page.locator('#tab-about')).toHaveClass(/active/);
    await expect(page.locator('#about-current-version')).toHaveText('2.5.2');
    await expect(page.locator('#about-update-badge')).toHaveText('Up to date');
    await expect(page.locator('#about-latest-version')).toHaveText('2.5.2');
    await expect(page.locator('#about-release-link'))
        .toHaveAttribute('href', 'https://github.com/MikaelKW/nodecast-tv-plus/releases/tag/v2.5.2');

    await page.locator('#about-check-updates').click();
    await expect(page.locator('#about-update-badge')).toHaveText('Update available');
    await expect(page.locator('#about-latest-version')).toHaveText('2.5.3');
    await expect(page.locator('#about-release-link')).toHaveText('View release');
    expect(manualUpdateChecks).toBe(1);

    await page.locator('#setting-automatic-update-checks + .toggle-slider').click();
    await expect(page.locator('#setting-automatic-update-checks')).not.toBeChecked();
    await expect(page.locator('#about-update-badge')).toHaveText('Automatic checks off');
    await expect(page.locator('#about-preference-status')).toHaveText(
        'Automatic update checks disabled. Manual checks remain available.'
    );
    expect(await page.evaluate(async () => (await API.settings.get()).automaticUpdateChecks)).toBe(false);
    await page.locator('#setting-automatic-update-checks + .toggle-slider').click();
    await expect(page.locator('#setting-automatic-update-checks')).toBeChecked();
    await expect(page.locator('#about-preference-status')).toHaveText('Automatic update checks enabled.');
    expect(await page.evaluate(async () => (await API.settings.get()).automaticUpdateChecks)).toBe(true);

    await page.locator('.tab[data-tab="sources"]').click();
    await expect(page.locator('#tab-sources')).toHaveClass(/active/);
    await page.locator('#add-m3u').click();
    await page.locator('#source-name').fill('Controlled M3U');
    await page.locator('#source-url').fill(`${fixtureBaseUrl}/delayed-playlist.m3u`);
    await page.evaluate(() => {
        const addButton = document.getElementById('modal-save');
        addButton.click();
        addButton.click();
        addButton.click();
    });
    await expect(page.locator('#modal-save')).toBeDisabled();
    await expect(page.locator('#modal-save')).toContainText('Adding source');
    const m3uRow = page.locator('#m3u-list .source-item', { hasText: 'Controlled M3U' });
    await expect(m3uRow).toBeVisible();
    await expect(m3uRow.locator('.source-sync-status')).toContainText('Synchronizing source data');
    await expect(m3uRow.locator('.source-sync-status')).toHaveText('Initial sync completed', { timeout: 30_000 });

    const m3uSourceResult = await page.evaluate(async () => {
        const response = await fetch('/api/sources');
        const matches = (await response.json()).filter(source => source.name === 'Controlled M3U');
        return { count: matches.length, source: matches[0] };
    });
    expect(m3uSourceResult.count).toBe(1);
    expect(m3uSourceResult.source).toBeTruthy();
    const m3uSource = m3uSourceResult.source;
    await waitForSync(page, m3uSource.id);

    // Search text entered while Manage Content is loading must remain queued
    // behind the active request, then filter the completed catalogue.
    await page.locator('.tab[data-tab="content"]').click();
    await expect(page.locator('#tab-content')).toHaveClass(/active/);
    let releaseManagedContent;
    const managedContentGate = new Promise(resolve => { releaseManagedContent = resolve; });
    let managedContentRequestSeen;
    const managedContentRequest = new Promise(resolve => { managedContentRequestSeen = resolve; });
    await page.route(`**/api/proxy/xtream/${m3uSource.id}/live_categories?includeHidden=true`, async route => {
        managedContentRequestSeen();
        await managedContentGate;
        await route.continue();
    });
    await page.locator('#content-source-select').selectOption(String(m3uSource.id));
    await managedContentRequest;
    await page.locator('#content-search').fill('NodeCast Test Pattern');
    await expect(page.locator('#content-tree')).toHaveText('Loading...');
    await expect(page.locator('#content-tree')).not.toContainText('No matches found');
    releaseManagedContent();
    await expect(page.locator('#content-tree')).toContainText('Local Test (1)');
    await expect(page.locator('#content-tree')).not.toContainText('Secondary Test');
    await expect(page.locator('#content-search')).toHaveValue('NodeCast Test Pattern');
    await page.unroute(`**/api/proxy/xtream/${m3uSource.id}/live_categories?includeHidden=true`);
    await page.locator('#content-search').fill('');
    await page.locator('.tab[data-tab="sources"]').click();

    // A slow large-playlist estimate must keep the refresh action locked even
    // while the three-second status poll reports no backend sync yet.
    let refreshEstimateRequests = 0;
    await page.route(`**/api/sources/${m3uSource.id}/estimate`, async route => {
        refreshEstimateRequests += 1;
        await new Promise(resolve => setTimeout(resolve, 3500));
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ count: 120000, needsWarning: true })
        });
    });
    const m3uRefreshButton = m3uRow.locator('[data-action="refresh"]');
    await m3uRefreshButton.click();
    await expect(m3uRefreshButton).toBeDisabled();
    await page.waitForTimeout(3200);
    await expect(m3uRefreshButton).toBeDisabled();
    await expect(m3uRefreshButton).toHaveAttribute('title', 'Preparing refresh...');
    await page.evaluate(id => window.app.sourceManager.refreshSource(id, 'm3u'), m3uSource.id);
    await expect(page.locator('#modal-title')).toHaveText(/Large Playlist Warning/);
    expect(refreshEstimateRequests).toBe(1);
    await page.locator('#warning-cancel').click();
    await expect(m3uRefreshButton).toBeEnabled();
    await page.unroute(`**/api/sources/${m3uSource.id}/estimate`);

    const variantSource = await page.evaluate(async url => {
        const response = await fetch('/api/sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'm3u',
                name: 'Controlled Quality Variants',
                url
            })
        });
        if (!response.ok) throw new Error(`Variant source creation failed: ${response.status}`);
        return response.json();
    }, `${fixtureBaseUrl}/variant-playlist.m3u`);
    await waitForSync(page, variantSource.id);

    // Search-scoped visibility changes affect only the filtered results and
    // remain staged until the existing Save Changes action is used.
    await page.locator('.tab[data-tab="content"]').click();
    await expect(page.locator('#tab-content')).toHaveClass(/active/);
    await page.locator('#content-source-select').selectOption(String(variantSource.id));
    await expect(page.locator('.content-group')).toContainText('Quality Variants');
    await page.locator('.content-group-header').click();
    const qualityVariantsGroupCheckbox = page.locator('.group-checkbox');
    await expect(qualityVariantsGroupCheckbox).toBeChecked();
    await expect(qualityVariantsGroupCheckbox).toHaveJSProperty('indeterminate', false);
    await expect(qualityVariantsGroupCheckbox).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('#content-show-results')).toBeDisabled();
    await expect(page.locator('#content-hide-results')).toBeDisabled();

    await page.locator('#content-search').fill('FHD');
    await expect(page.locator('#content-show-results')).toBeEnabled();
    await expect(page.locator('#content-hide-results')).toBeEnabled();
    await expect(page.locator('.channel-checkbox')).toHaveCount(1);
    await expect(page.locator('.channel-checkbox')).toBeChecked();
    await page.locator('#content-hide-results').click();
    await expect(page.locator('.channel-checkbox')).not.toBeChecked();
    await expect(qualityVariantsGroupCheckbox).not.toBeChecked();
    await expect(qualityVariantsGroupCheckbox).toHaveJSProperty('indeterminate', true);
    await expect(qualityVariantsGroupCheckbox).toHaveAttribute('aria-checked', 'mixed');
    await page.locator('#content-save').click();
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(1);

    await page.locator('#content-search').fill('Quality Variant');
    await expect(page.locator('.channel-checkbox')).toHaveCount(4);
    await expect(page.locator('.channel-checkbox:checked')).toHaveCount(3);
    await expect(qualityVariantsGroupCheckbox).not.toBeChecked();
    await expect(qualityVariantsGroupCheckbox).toHaveJSProperty('indeterminate', true);
    await page.locator('#content-show-results').click();
    await expect(page.locator('.channel-checkbox:checked')).toHaveCount(4);
    await expect(qualityVariantsGroupCheckbox).toBeChecked();
    await expect(qualityVariantsGroupCheckbox).toHaveJSProperty('indeterminate', false);
    await expect(qualityVariantsGroupCheckbox).toHaveAttribute('aria-checked', 'true');
    await page.locator('#content-save').click();
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(0);

    await page.locator('#content-search').locator('..').locator('.search-clear').click();
    await expect(page.locator('#content-show-results')).toBeDisabled();
    await expect(page.locator('#content-hide-results')).toBeDisabled();

    // Whole-source actions follow the same staged workflow: the UI changes
    // immediately, but the server is unchanged until Save Changes is clicked.
    await page.locator('#content-hide-all').click();
    await expect(page.locator('.channel-checkbox:checked')).toHaveCount(0);
    await expect(qualityVariantsGroupCheckbox).not.toBeChecked();
    await expect(qualityVariantsGroupCheckbox).toHaveJSProperty('indeterminate', false);
    await expect(qualityVariantsGroupCheckbox).toHaveAttribute('aria-checked', 'false');
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(0);
    await page.locator('#content-save').click();
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(4);

    await page.locator('#content-show-all').click();
    await expect(page.locator('.channel-checkbox:checked')).toHaveCount(4);
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(4);
    await expect(page.locator('#content-save')).toBeEnabled();
    await page.locator('#content-save').click();
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(0);

    // A specific checkbox edit after Hide All remains a compact exception to
    // the whole-source operation and preserves that exception when saved.
    await page.locator('#content-hide-all').click();
    await page.locator('.channel-checkbox').first().check();
    await expect(qualityVariantsGroupCheckbox).not.toBeChecked();
    await expect(qualityVariantsGroupCheckbox).toHaveJSProperty('indeterminate', true);
    await expect(qualityVariantsGroupCheckbox).toHaveAttribute('aria-checked', 'mixed');
    await expect(page.locator('#content-save')).toBeEnabled();
    await page.locator('#content-save').click();
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(3);

    await page.evaluate(id => window.app.sourceManager.loadContentTree(String(id)), variantSource.id);
    await expect(page.locator('.content-group')).toContainText('Quality Variants');
    await expect(page.locator('.group-checkbox')).not.toBeChecked();
    await expect(page.locator('.group-checkbox')).toHaveJSProperty('indeterminate', true);
    await expect(page.locator('.group-checkbox')).toHaveAttribute('aria-checked', 'mixed');
    await page.locator('.content-group-header').click();

    // A later, separate Save that enables one channel after Hide All must also
    // restore its parent category so the channel is available in Live TV.
    await page.locator('#content-hide-all').click();
    await page.locator('#content-save').click();
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(4);
    await page.locator('.channel-checkbox').first().check();
    await page.locator('#content-save').click();
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/proxy/xtream/${id}/live_streams`);
        const streams = await response.json();
        return streams.length;
    }, variantSource.id)).toBe(1);

    await page.locator('#content-show-all').click();
    await expect(page.locator('#content-save')).toBeEnabled();
    await page.locator('#content-save').click();
    await expect.poll(async () => page.evaluate(async id => {
        const response = await fetch(`/api/channels/hidden?sourceId=${id}`);
        const hidden = await response.json();
        return hidden.filter(item => item.item_type === 'channel').length;
    }, variantSource.id)).toBe(0);

    // A slower response from a previously selected content type must not
    // replace the current Channels view with an obsolete Movies message.
    let sourceRequestCount = 0;
    let firstSourceRequestSeen;
    const firstSourceRequest = new Promise(resolve => { firstSourceRequestSeen = resolve; });
    await page.route(`**/api/sources/${variantSource.id}`, async route => {
        sourceRequestCount += 1;
        const requestNumber = sourceRequestCount;
        if (requestNumber === 1) firstSourceRequestSeen();
        const response = await route.fetch();
        if (requestNumber === 1) await new Promise(resolve => setTimeout(resolve, 500));
        await route.fulfill({ response });
    });
    await page.locator('#content-type-movies').click();
    await firstSourceRequest;
    await page.locator('#content-type-channels').click();
    await expect(page.locator('.content-group')).toContainText('Quality Variants');
    await page.waitForTimeout(600);
    await expect(page.locator('#content-type-channels')).toHaveClass(/active/);
    await expect(page.locator('#content-tree')).not.toContainText('Movie categories are only available');
    await page.unroute(`**/api/sources/${variantSource.id}`);
    await expect(page.locator('#content-save')).toHaveText('Save Changes');

    await page.locator('.tab[data-tab="sources"]').click();

    // One unavailable provider must not prevent later healthy providers from
    // appearing in Live TV. This protects fresh sessions from retaining a
    // partially loaded channel list when an earlier source fails.
    const healthyAfterFailureSource = await page.evaluate(async url => {
        const response = await fetch('/api/sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'm3u',
                name: 'Healthy Source After Failure',
                url
            })
        });
        if (!response.ok) throw new Error(`Healthy source creation failed: ${response.status}`);
        return response.json();
    }, `${fixtureBaseUrl}/playlist.m3u`);
    await waitForSync(page, healthyAfterFailureSource.id);

    const retainedSourceLoad = await page.evaluate(async ({ failedId, healthyId }) => {
        const originalSummary = API.proxy.catalogue.liveSummary;
        const originalConsoleError = console.error;
        const errors = [];
        const groupsForSource = sourceId => window.app.channelList.boundedGroups.filter(group =>
            group.parts.some(part => String(part.source.id) === String(sourceId))
        ).length;
        const failedGroupsBefore = groupsForSource(failedId);

        API.proxy.catalogue.liveSummary = sourceId => (
            String(sourceId) === String(failedId)
                ? Promise.reject(new Error('Controlled provider failure'))
                : originalSummary(sourceId)
        );
        console.error = (...args) => errors.push(args.map(String).join(' '));

        try {
            await window.app.channelList.loadSources();
            window.app.channelList.sourceSelect.value = '';
            await window.app.channelList.loadChannels();
            return {
                failedGroupsBefore,
                failedGroups: groupsForSource(failedId),
                healthyGroups: groupsForSource(healthyId),
                errors
            };
        } finally {
            API.proxy.catalogue.liveSummary = originalSummary;
            console.error = originalConsoleError;
        }
    }, { failedId: m3uSource.id, healthyId: healthyAfterFailureSource.id });

    expect(retainedSourceLoad.failedGroupsBefore).toBeGreaterThan(0);
    expect(retainedSourceLoad.failedGroups).toBe(retainedSourceLoad.failedGroupsBefore);
    expect(retainedSourceLoad.healthyGroups).toBeGreaterThan(0);
    expect(retainedSourceLoad.errors.some(message =>
        message.includes(`Error loading source ${m3uSource.id}`)
    )).toBe(true);

    const transientSourceLoad = await page.evaluate(async ({ recoveredId, healthyId }) => {
        const originalSummary = API.proxy.catalogue.liveSummary;
        let summaryAttempts = 0;

        API.proxy.catalogue.liveSummary = sourceId => {
            if (String(sourceId) === String(recoveredId) && summaryAttempts++ === 0) {
                return Promise.reject(new Error('Controlled transient summary failure'));
            }
            return originalSummary(sourceId);
        };

        try {
            await window.app.channelList.loadSources();
            window.app.channelList.sourceSelect.value = '';
            await window.app.channelList.loadChannels();
            const groupsForSource = sourceId => window.app.channelList.boundedGroups.filter(group =>
                group.parts.some(part => String(part.source.id) === String(sourceId))
            ).length;
            return {
                recoveredGroups: groupsForSource(recoveredId),
                healthyGroups: groupsForSource(healthyId),
                summaryAttempts
            };
        } finally {
            API.proxy.catalogue.liveSummary = originalSummary;
        }
    }, { recoveredId: m3uSource.id, healthyId: healthyAfterFailureSource.id });

    expect(transientSourceLoad.recoveredGroups).toBeGreaterThan(0);
    expect(transientSourceLoad.healthyGroups).toBeGreaterThan(0);
    expect(transientSourceLoad.summaryAttempts).toBe(2);

    await page.evaluate(async id => {
        const response = await fetch(`/api/sources/${id}`, { method: 'DELETE' });
        if (!response.ok) throw new Error(`Healthy source cleanup failed: ${response.status}`);
        await window.app.channelList.loadSources();
        await window.app.channelList.loadChannels();
    }, healthyAfterFailureSource.id);

    await page.locator('#add-epg').click();
    await page.locator('#source-name').fill('Controlled EPG');
    await page.locator('#source-url').fill(`${fixtureBaseUrl}/guide.xml`);
    await page.locator('#modal-save').click();
    const epgRow = page.locator('#epg-list .source-item', { hasText: 'Controlled EPG' });
    await expect(epgRow.locator('.source-sync-status')).toHaveText('Initial sync completed', { timeout: 30_000 });

    const epgSource = await page.evaluate(async () => {
        const response = await fetch('/api/sources');
        return (await response.json()).find(source => source.name === 'Controlled EPG');
    });
    expect(epgSource).toBeTruthy();
    await waitForSync(page, epgSource.id);

    const epg = await page.evaluate(async id => {
        const response = await fetch(`/api/proxy/epg/${id}`);
        return response.json();
    }, epgSource.id);
    expect(epg.programmes).toHaveLength(1);
    expect(epg.programmes[0].title).toBe('Controlled Test Programme');

    const lightweightEpg = await page.evaluate(async id => {
        const response = await fetch(`/api/proxy/epg/${id}/now`);
        return response.json();
    }, epgSource.id);
    expect(lightweightEpg.programmes).toHaveLength(1);
    expect(lightweightEpg.programmes[0].title).toBe('Controlled Test Programme');
    expect(lightweightEpg.programmes[0]).not.toHaveProperty('description');
    expect(await page.evaluate(() => window.app.epgGuide.fullEpgLoaded)).toBe(false);

    const visibilityRefresh = await page.evaluate(async () => {
        const guide = window.app.epgGuide;
        const originalFetch = guide.fetchNowPlaying;
        let calls = 0;
        guide.fetchNowPlaying = async () => { calls += 1; };

        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        const hiddenResult = await guide.refreshNowPlayingIfVisible();
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        const visibleResult = await guide.refreshNowPlayingIfVisible();

        delete document.hidden;
        guide.fetchNowPlaying = originalFetch;
        return { calls, hiddenResult, visibleResult };
    });
    expect(visibilityRefresh).toEqual({
        calls: 1,
        hiddenResult: false,
        visibleResult: true
    });

    await page.locator('#add-epg').click();
    await page.locator('#source-name').fill('Recoverable Initial Sync');
    await page.locator('#source-url').fill(`${fixtureBaseUrl}/retry-guide.xml?access_token=sensitive-query-value`);
    await page.locator('#modal-save').click();
    const retryRow = page.locator('#epg-list .source-item', { hasText: 'Recoverable Initial Sync' });
    const retryStatus = retryRow.locator('.source-sync-status');
    await expect(retryStatus).toContainText('Initial sync failed', { timeout: 30_000 });
    await expect(retryStatus).not.toContainText('sensitive-query-value');
    await retryStatus.getByRole('button', { name: 'Retry' }).click();
    await expect(retryStatus).toHaveText('Initial sync completed', { timeout: 30_000 });

    const retrySource = await page.evaluate(async () => {
        const response = await fetch('/api/sources');
        return (await response.json()).find(source => source.name === 'Recoverable Initial Sync');
    });
    expect(retrySource).toBeTruthy();
    await page.evaluate(async id => {
        const response = await fetch(`/api/sources/${id}`, { method: 'DELETE' });
        if (!response.ok) throw new Error(`Retry source cleanup failed: ${response.status}`);
        window.app.sourceManager.initialSyncStates.delete(id);
        await window.app.sourceManager.loadSources();
    }, retrySource.id);

    // XMLTV allows reduced timestamp precision. Valid minute-precision entries
    // must sync, while malformed entries are skipped without aborting the source.
    const reducedPrecisionSource = await page.evaluate(async url => {
        const response = await fetch('/api/sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'epg', name: 'Reduced Precision EPG', url })
        });
        if (!response.ok) throw new Error(`Reduced-precision EPG source creation failed: ${response.status}`);
        return response.json();
    }, `${fixtureBaseUrl}/reduced-precision-guide.xml`);
    await waitForSync(page, reducedPrecisionSource.id);

    const reducedPrecisionEpg = await page.evaluate(async id => {
        const response = await fetch(`/api/proxy/epg/${id}`);
        return response.json();
    }, reducedPrecisionSource.id);
    expect(reducedPrecisionEpg.programmes).toHaveLength(2);
    expect(reducedPrecisionEpg.programmes.map(programme => programme.title)).toEqual([
        'Full precision start',
        'Minute precision'
    ]);
    expect(reducedPrecisionEpg.programmes.every(programme => (
        Number.isFinite(Date.parse(programme.start)) && Number.isFinite(Date.parse(programme.stop))
    ))).toBe(true);

    await page.evaluate(async id => {
        const response = await fetch(`/api/sources/${id}`, { method: 'DELETE' });
        if (!response.ok) throw new Error(`Reduced-precision EPG cleanup failed: ${response.status}`);
    }, reducedPrecisionSource.id);

    // A live channel, movie and series share provider ID 1901, and their
    // categories share ID 19. Each keeps its own catalogue entry, favourite
    // and visibility across a repeated synchronization.
    const collisionSource = await page.evaluate(async url => window.API.request('POST', '/sources', {
        type: 'xtream',
        name: 'Controlled ID Collision',
        url,
        username: 'collision-user',
        password: 'collision-password'
    }), `${fixtureBaseUrl}/xtream-collision`);
    await waitForSync(page, collisionSource.id);
    const readCollisionCatalogue = () => page.evaluate(async id => {
        const names = items => items.map(item => item.name || item.category_name).sort();
        const xtream = window.API.proxy.xtream;
        return {
            live: names(await xtream.liveStreams(id)),
            movies: names(await xtream.vodStreams(id)),
            series: names(await xtream.series(id)),
            liveGroups: names(await xtream.liveCategories(id)),
            movieGroups: names(await xtream.vodCategories(id)),
            seriesGroups: names(await xtream.seriesCategories(id))
        };
    }, collisionSource.id);
    expect(await readCollisionCatalogue()).toEqual({
        live: ['Collision News Channel'],
        movies: ['Collision Documentary', 'Collision Feature Film'],
        series: ['Collision Drama Series'],
        liveGroups: ['Collision Live Group'],
        movieGroups: ['Collision Movie Group'],
        seriesGroups: ['Collision Series Group']
    });

    await page.evaluate(async id => {
        await window.API.favorites.add(id, '1901', 'channel');
        await window.API.channels.hide(id, 'movie', '1901');
        await window.API.channels.hide(id, 'series_category', '19');
        const { syncRequestedAt } = await window.API.request('POST', `/sources/${id}/sync`);
        window.collisionResyncRequestedAt = syncRequestedAt;
    }, collisionSource.id);
    await expect.poll(() => page.evaluate(async id => {
        const statuses = await window.API.request('GET', '/sources/status');
        const status = statuses.find(entry => entry.source_id === id && entry.type === 'all');
        return status?.status === 'success' && status.last_sync >= window.collisionResyncRequestedAt;
    }, collisionSource.id), { timeout: 30_000 }).toBe(true);
    expect(await readCollisionCatalogue()).toEqual({
        live: ['Collision News Channel'],
        movies: ['Collision Documentary'],
        series: [],
        liveGroups: ['Collision Live Group'],
        movieGroups: ['Collision Movie Group'],
        seriesGroups: []
    });

    await page.evaluate(() => window.app.navigateTo('home'));
    await expect(page.locator('#favorite-channels-list .channel-tile', { hasText: 'Collision News Channel' }))
        .toBeVisible();
    await page.evaluate(async () => {
        await window.app.channelList.loadSources();
        await window.app.channelList.loadChannels();
        window.app.navigateTo('live');
    });
    await page.locator('#source-select').selectOption(`xtream:${collisionSource.id}`);
    await page.locator('#channel-list .group-header', { hasText: 'Collision Live Group' }).click();
    // Listed once under Favorites and once in its own live group.
    await expect(page.locator('#channel-list .channel-name', { hasText: 'Collision News Channel' })).toHaveCount(2);
    await page.evaluate(() => window.app.navigateTo('movies'));
    await page.locator('#movies-source-select').selectOption(String(collisionSource.id));
    await expect(page.locator('.movie-card', { hasText: 'Collision Documentary' })).toBeVisible();
    await expect(page.locator('.movie-card', { hasText: 'Collision Feature Film' })).toHaveCount(0);
    await page.evaluate(() => window.app.navigateTo('series'));
    await page.locator('#series-source-select').selectOption(String(collisionSource.id));
    await expect(page.locator('#series-grid')).not.toContainText('Collision Drama Series');

    await page.evaluate(async id => {
        await window.API.request('DELETE', `/sources/${id}`);
        await window.app.sourceManager.loadSources();
        await window.app.channelList.loadSources();
    }, collisionSource.id);
    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('.tab[data-tab="sources"]').click();

    const seriesCredentials = {
        username: crypto.randomBytes(18).toString('base64url'),
        password: crypto.randomBytes(24).toString('base64url')
    };
    await page.locator('#add-xtream').click();
    await page.locator('#source-name').fill('Controlled Safari Series');
    await page.locator('#source-url').fill(`${fixtureBaseUrl}/xtream`);
    await page.locator('#source-username').fill(seriesCredentials.username);
    await page.locator('#source-password').fill(seriesCredentials.password);
    await page.locator('#modal-save').click();
    const seriesSourceRow = page.locator('#xtream-list .source-item', { hasText: 'Controlled Safari Series' });
    await expect(seriesSourceRow.locator('.source-sync-status')).toHaveText('Initial sync completed', { timeout: 30_000 });

    const seriesSource = await page.evaluate(async () => {
        const response = await fetch('/api/sources');
        return (await response.json()).find(source => source.name === 'Controlled Safari Series');
    });
    expect(seriesSource).toBeTruthy();
    expect(seriesSource.contentVisibility).toEqual({ live: true, movies: true, series: true });
    await waitForSync(page, seriesSource.id);

    // Source-level visibility is independent for Live TV, Movies, and Series.
    // Existing and newly created sources default to visible everywhere.
    await seriesSourceRow.locator('[data-action="edit"]').click();
    await expect(page.locator('#source-visible-live')).toBeChecked();
    await expect(page.locator('#source-visible-movies')).toBeChecked();
    await expect(page.locator('#source-visible-series')).toBeChecked();
    await page.locator('#source-visible-live').uncheck();
    await page.locator('#source-visible-movies').uncheck();
    await page.locator('#modal-save').click();
    await expect(seriesSourceRow.locator('.source-visibility-summary')).toHaveText('Shown in: Series');

    const restrictedVisibility = await page.evaluate(async id => {
        const response = await fetch(`/api/sources/${id}`);
        return (await response.json()).contentVisibility;
    }, seriesSource.id);
    expect(restrictedVisibility).toEqual({ live: false, movies: false, series: true });

    // Start a fresh browser lifecycle on Settings, then synchronize before the
    // first Live visit. A successful refresh must not cache an empty catalogue
    // merely because the sidebar has not initialized its source list yet.
    await page.reload();
    await expect.poll(() => page.evaluate(() => Boolean(window.app?.currentUser))).toBe(true);
    expect(await page.evaluate(() => window.app.channelList.sources.length)).toBe(0);
    const sourceRefreshDialog = page.waitForEvent('dialog');
    const sourceRefresh = page.evaluate(id => window.app.sourceManager.refreshSource(id, 'm3u'), m3uSource.id);
    const refreshedSourceNotice = await sourceRefreshDialog;
    expect(refreshedSourceNotice.message()).toBe('M3U playlist synced & refreshed!');
    await refreshedSourceNotice.accept();
    await sourceRefresh;
    expect(await page.evaluate(() => window.app.channelList.boundedGroups.length)).toBeGreaterThan(0);

    await page.evaluate(() => window.app.navigateTo('live'));
    await expect(page.locator('#channel-list .group-header').first()).toBeVisible();
    await expect(page.locator('#source-select')).not.toContainText('Controlled Safari Series');
    await expect(page.locator('.channel-name', { hasText: 'Controlled Visibility Channel' })).toHaveCount(0);

    await page.evaluate(() => window.app.navigateTo('movies'));
    await expect(page.locator('#movies-source-select')).not.toContainText('Controlled Safari Series');
    await expect(page.locator('.movie-card', { hasText: 'Controlled Visibility Movie' })).toHaveCount(0);

    await page.evaluate(() => window.app.navigateTo('series'));
    await expect(page.locator('#page-series')).toHaveClass(/active/);
    await expect(page.locator('#series-source-select')).toContainText('Controlled Safari Series');
    const controlledSeries = page.locator('.series-card', { hasText: 'Controlled Safari Series' });
    await expect(controlledSeries).toBeVisible();
    await controlledSeries.click();

    const seriesDetails = page.locator('#series-details');
    await expect(seriesDetails).toBeVisible();
    await expect(seriesDetails).toHaveAttribute('aria-hidden', 'false');
    await expect(page.locator('#series-title')).toHaveText('Controlled Safari Series');
    await expect(page.locator('#series-plot')).toContainText('Safari layout testing');
    await expect(page.locator('.season-name')).toHaveText('Season 1 (2 episodes)');
    await expect(page.locator('.episode-item')).toHaveCount(2);

    // Real iOS Safari can fail to lay out an absolutely positioned child of
    // this flex container. Keep the details view in normal flow with a real,
    // scrollable height so tapping a card cannot leave a blank content area.
    const seriesLayout = await seriesDetails.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return {
            position: getComputedStyle(element).position,
            height: rect.height,
            scrollTop: element.scrollTop,
            gridHidden: document.getElementById('series-grid').classList.contains('hidden')
        };
    });
    expect(seriesLayout.position).toBe('relative');
    expect(seriesLayout.height).toBeGreaterThan(0);
    expect(seriesLayout.scrollTop).toBe(0);
    expect(seriesLayout.gridHidden).toBe(true);

    await page.locator('.series-back-btn').click();
    await expect(controlledSeries).toBeVisible();
    await expect(seriesDetails).toBeHidden();

    // Leaving Settings while its sync-status request is pending must cancel
    // the request without reporting an application error during navigation.
    const syncStatusErrorsBefore = browserErrors.length;
    let releaseSyncStatusRequest;
    let markSyncStatusStarted;
    const syncStatusStarted = new Promise(resolve => {
        markSyncStatusStarted = resolve;
    });
    await page.route('**/api/settings/sync-status', async route => {
        markSyncStatusStarted();
        await new Promise(resolve => {
            releaseSyncStatusRequest = resolve;
        });
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ lastSyncTime: null })
        }).catch(() => {});
    });
    await page.locator('.nav-link[data-page="settings"]').click();
    await syncStatusStarted;
    await page.evaluate(() => window.app.navigateTo('series'));
    await expect(page.locator('#page-series')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(
        () => window.app.pages.settings.syncStatusRequest === null
    )).toBe(true);
    releaseSyncStatusRequest();
    await page.unroute('**/api/settings/sync-status');
    await page.waitForTimeout(100);
    expect(browserErrors.slice(syncStatusErrorsBefore)).toEqual([]);

    // Invert the choices to prove Series can be hidden independently while
    // the same source remains available in Live TV and Movies.
    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('.tab[data-tab="interface"]').click();
    await expect(page.locator('#tab-interface')).toHaveClass(/active/);

    // Appearance is browser-scoped, applies immediately, and is initialized
    // before the stylesheet on both the app and sign-in pages.
    await expect(page.locator('input[name="theme-preference"][value="dark"]')).toBeChecked();
    await page.locator('label.theme-option:has(input[value="light"])').click();
    await expect(page.locator('input[name="theme-preference"][value="light"]')).toBeChecked();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('#theme-settings-status')).toContainText('Light is active. Saved in this browser.');
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(247, 247, 251)');
    const lightLogoStyle = await page.evaluate(() => {
        const logo = document.createElement('img');
        logo.className = 'channel-logo';
        document.body.appendChild(logo);
        const style = getComputedStyle(logo);
        const result = { backgroundColor: style.backgroundColor, filter: style.filter };
        logo.remove();
        return result;
    });
    expect(lightLogoStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(lightLogoStyle.filter).not.toBe('none');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.goto('/login.html');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.goto('/#settings');
    await expect(page.locator('#page-settings')).toHaveClass(/active/);
    await page.locator('.tab[data-tab="interface"]').click();

    await page.emulateMedia({ colorScheme: 'light' });
    await page.locator('label.theme-option:has(input[value="system"])').click();
    await expect(page.locator('input[name="theme-preference"][value="system"]')).toBeChecked();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await page.evaluate(() => {
        const logo = document.createElement('img');
        logo.className = 'channel-logo';
        document.body.appendChild(logo);
        const filter = getComputedStyle(logo).filter;
        logo.remove();
        return filter;
    })).toBe('none');
    await expect(page.locator('html')).toHaveAttribute('data-theme-preference', 'system');
    await expect(page.locator('#theme-settings-status')).toContainText('System is active and currently using dark.');
    await page.locator('label.theme-option:has(input[value="dark"])').click();
    await expect(page.locator('input[name="theme-preference"][value="dark"]')).toBeChecked();

    // The server repairs an invalid request so viewers can never be left with
    // no accessible primary page.
    const repairedNavigation = await page.evaluate(async () => {
        const settings = await window.API.settings.update({
            navigation: {
                landingPage: 'series',
                visibleTabs: {
                    home: false,
                    live: false,
                    guide: false,
                    movies: false,
                    series: false
                }
            }
        });
        await window.API.settings.update({
            navigation: {
                landingPage: 'home',
                visibleTabs: {
                    home: true,
                    live: true,
                    guide: true,
                    movies: true,
                    series: true
                }
            }
        });
        return settings.navigation;
    });
    expect(repairedNavigation.landingPage).toBe('home');
    expect(repairedNavigation.visibleTabs.home).toBe(true);

    await page.locator('[data-navigation-page="home"]').uncheck();
    await page.locator('[data-navigation-page="guide"]').uncheck();
    await page.locator('[data-navigation-page="movies"]').uncheck();
    await page.locator('[data-navigation-page="series"]').uncheck();
    await page.locator('[data-navigation-page="live"]').click();
    await expect(page.locator('[data-navigation-page="live"]')).toBeChecked();
    await expect(page.locator('#interface-settings-status')).toHaveText('Keep at least one main navigation page visible.');
    await page.locator('#setting-landing-page').selectOption('live');
    await page.getByRole('button', { name: 'Save interface settings' }).click();
    await expect(page.locator('#interface-settings-status')).toHaveText('Interface settings saved.');
    await expect(page.locator('.nav-link[data-page="home"]')).toBeHidden();
    await expect(page.locator('.nav-link[data-page="movies"]')).toBeHidden();
    await expect(page.locator('.nav-link[data-page="settings"]')).toBeVisible();

    await page.evaluate(() => window.app.navigateTo('movies'));
    await expect(page).toHaveURL(/#live$/);
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    await page.goto('/');
    await expect(page).toHaveURL(/\/#live$/);
    await expect(page.locator('#page-live')).toHaveClass(/active/);

    // Restore the default navigation so the remainder of this broad workflow
    // continues to exercise every destination.
    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('.tab[data-tab="interface"]').click();
    for (const pageName of ['home', 'guide', 'movies', 'series']) {
        await page.locator(`[data-navigation-page="${pageName}"]`).check();
    }
    await page.locator('#setting-landing-page').selectOption('home');
    await page.getByRole('button', { name: 'Save interface settings' }).click();
    await expect(page.locator('.nav-link[data-page="home"]')).toBeVisible();

    // Flat Live TV remains on the compact catalogue API, renders channels
    // without category headers, and keeps server-side search bounded.
    const flatCatalogueRequests = [];
    const captureFlatCatalogueRequest = request => {
        const url = new URL(request.url());
        if (url.pathname.includes('/proxy/catalogue/') && url.pathname.endsWith('/live/channels')) {
            flatCatalogueRequests.push(url);
        }
    };
    page.on('request', captureFlatCatalogueRequest);
    await page.locator('.tab[data-tab="preferences"]').click();
    await expect(page.locator('#setting-live-tv-order')).toHaveValue('channel-number');
    await expect(page.locator('#setting-live-tv-order')).toBeDisabled();
    await page.locator('#setting-live-tv-layout').selectOption('flat');
    await expect(page.locator('#setting-live-tv-order')).toBeEnabled();
    await expect(page.locator('#flat-list-order-group')).not.toHaveClass(/is-disabled/);
    await expect(page.locator('#setting-live-tv-order')).toHaveCSS('opacity', '1');
    await page.locator('#setting-live-tv-order').selectOption('channel-number');
    await page.getByRole('button', { name: 'Save Live TV preferences' }).click();
    await expect(page.locator('#live-tv-preferences-status')).toHaveText('Live TV preferences saved.');
    await expect.poll(() => page.evaluate(() => window.app.currentUser.liveTvPreferences)).toEqual({
        layout: 'flat',
        order: 'channel-number',
        autoPlayOnStartup: false,
        startupChannelMode: 'last-active'
    });
    await page.locator('.nav-link[data-page="live"]').click();
    await expect(page.locator('#toggle-groups')).toBeHidden();
    await expect(page.locator('#channel-list .group-header')).toHaveCount(0);
    await expect(page.locator('#channel-list .channel-item').first()).toBeVisible();
    const firstFlatChannel = await page.locator('#channel-list .channel-item').first().evaluate(item => ({
        sourceId: Number(item.dataset.sourceId),
        itemId: String(item.dataset.streamId)
    }));
    await expect.poll(() => flatCatalogueRequests.some(url => url.searchParams.get('sort') === 'number')).toBe(true);
    await page.locator('#channel-search').fill('Quality Variant HD');
    const flatQualityVariant = page.locator('#channel-list .channel-item', { hasText: 'Quality Variant HD' });
    await expect(flatQualityVariant).toBeVisible();
    await expect(flatQualityVariant.locator('.channel-number')).toHaveText('30');
    await expect(page.locator('#channel-list .group-header')).toHaveCount(0);
    await expect.poll(() => flatCatalogueRequests.some(url =>
        url.searchParams.get('query') === 'Quality Variant HD'
        && url.searchParams.get('limit') === '500'
        && url.searchParams.get('group_counts') === 'false'
    )).toBe(true);
    await page.locator('#channel-search').fill('');
    page.off('request', captureFlatCatalogueRequest);
    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('.tab[data-tab="preferences"]').click();

    // Startup playback is account-specific. First-channel mode follows the
    // active flat-list ordering, while last-active mode resolves the stored
    // identity from the current catalogue. A missing stored channel leaves
    // the app on the usable Live TV list without selecting a replacement.
    await page.locator('#setting-live-tv-autoplay').check();
    await page.locator('#setting-live-tv-startup-mode').selectOption('first-channel');
    await page.getByRole('button', { name: 'Save Live TV preferences' }).click();
    await page.reload();
    await expect(page).toHaveURL(/#live$/);
    await expect.poll(() => page.evaluate(() => ({
        sourceId: window.app?.player?.currentChannel?.sourceId,
        itemId: String(window.app?.player?.currentChannel?.streamId || '')
    }))).toEqual(firstFlatChannel);
    await expect.poll(() => page.evaluate(() => window.app.currentUser.lastLiveChannel))
        .toEqual(firstFlatChannel);

    // A new document opened at another page, such as the brand's Home link
    // in a new tab, keeps that page instead of starting playback.
    await page.goto('about:blank');
    await page.goto('/#home');
    await expect(page.locator('#page-home')).toHaveClass(/active/);
    await expect(page).toHaveURL(/#home$/);
    await expect(page.locator('#page-live')).not.toHaveClass(/active/);
    expect(await page.evaluate(() => window.app?.player?.currentChannel || null)).toBeNull();

    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('.tab[data-tab="preferences"]').click();
    await page.locator('#setting-live-tv-startup-mode').selectOption('last-active');
    await page.getByRole('button', { name: 'Save Live TV preferences' }).click();
    await page.reload();
    await expect.poll(() => page.evaluate(() => ({
        sourceId: window.app?.player?.currentChannel?.sourceId,
        itemId: String(window.app?.player?.currentChannel?.streamId || '')
    }))).toEqual(firstFlatChannel);

    await page.route('**/api/proxy/catalogue/*/live/channels/*', route =>
        route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Channel not found"}' })
    );
    expectedRejectedResourceErrors += 1;
    await page.reload();
    await expect(page).toHaveURL(/#live$/);
    await expect.poll(() => page.evaluate(() => window.app?.channelList?.isCatalogueReady)).toBe(true);
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => window.app?.player?.currentChannel || null)).toBeNull();
    await page.unroute('**/api/proxy/catalogue/*/live/channels/*');

    // Browsers such as Firefox may reject unattended playback with sound.
    // The startup-only policy fallback retries muted instead of leaving the
    // selected channel paused.
    const mutedStartupFallback = await page.evaluate(async () => {
        const player = window.app.player;
        const video = player.video;
        const ownPlay = Object.getOwnPropertyDescriptor(video, 'play');
        const originalMuted = video.muted;
        const muteButton = document.getElementById('btn-mute');
        const originalTitle = muteButton?.title || '';
        const originalAriaLabel = muteButton?.getAttribute('aria-label');
        const attempts = [];
        const playId = player._playId;

        Object.defineProperty(video, 'play', {
            configurable: true,
            value: () => {
                attempts.push(video.muted);
                return video.muted
                    ? Promise.resolve()
                    : Promise.reject(new DOMException('Blocked by autoplay policy', 'NotAllowedError'));
            }
        });
        video.muted = false;
        player._startupPlaybackId = playId;

        try {
            await player.startVideoPlayback(playId);
            return {
                attempts,
                muted: video.muted,
                title: muteButton?.title || '',
                fallbackCleared: player._startupPlaybackId === null
            };
        } finally {
            if (ownPlay) Object.defineProperty(video, 'play', ownPlay);
            else delete video.play;
            video.muted = originalMuted;
            if (muteButton) {
                muteButton.title = originalTitle;
                if (originalAriaLabel === null) muteButton.removeAttribute('aria-label');
                else muteButton.setAttribute('aria-label', originalAriaLabel);
            }
            player._startupPlaybackId = null;
        }
    });
    expect(mutedStartupFallback).toEqual({
        attempts: [false, true],
        muted: true,
        title: 'Unmute — the browser blocked startup playback with sound',
        fallbackCleared: true
    });

    // A successful manual play after an autoplay rejection must repair the
    // same diagnostic trace. The media element's playing event is authoritative
    // and duplicate start notifications remain suppressed.
    const manualRecoveryTrace = await page.evaluate(async () => {
        const player = window.app.player;
        const video = player.video;
        const ownPlay = Object.getOwnPropertyDescriptor(video, 'play');
        const playId = player._playId;
        player.reportBrowserPlaybackPath('direct_media', playId);
        const attempt = player.browserPlaybackAttempt;
        const traceId = await attempt.tracePromise;
        let blocked = true;
        Object.defineProperty(video, 'play', {
            configurable: true,
            value: () => {
                if (blocked) return Promise.reject(new DOMException('Blocked', 'NotAllowedError'));
                video.dispatchEvent(new Event('playing'));
                return Promise.resolve();
            }
        });
        try {
            await player.startVideoPlayback(playId).catch(error => player.reportBrowserPlaybackFailure(error, playId));
            blocked = false;
            player.handleKeyboard({ key: ' ', preventDefault() {} });
            await Promise.resolve();
            await attempt.queue;
            return traceId;
        } finally {
            player.finishBrowserPlayback('browser_stopped');
            await attempt.queue;
            if (ownPlay) Object.defineProperty(video, 'play', ownPlay);
            else delete video.play;
        }
    });
    expect(manualRecoveryTrace).toBeTruthy();
    await expect.poll(() => page.evaluate(async traceId => {
        const response = await fetch('/api/diagnostics/events');
        const data = await response.json();
        const related = data.events.filter(event => event.traceId === traceId);
        return {
            blocked: related.filter(event => event.reason === 'start_blocked').length,
            started: related.filter(event => event.event === 'browser_playback_started').length
        };
    }, manualRecoveryTrace)).toEqual({ blocked: 1, started: 1 });

    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('.tab[data-tab="preferences"]').click();
    await page.locator('#setting-live-tv-autoplay').uncheck();
    await page.locator('#setting-live-tv-order').selectOption('alphabetical');
    await page.locator('#setting-live-tv-layout').selectOption('grouped');
    await expect(page.locator('#setting-live-tv-order')).toBeDisabled();
    await page.getByRole('button', { name: 'Save Live TV preferences' }).click();
    await expect(page.locator('#live-tv-preferences-status')).toHaveText('Live TV preferences saved.');

    await page.locator('.tab[data-tab="sources"]').click();
    await seriesSourceRow.locator('[data-action="edit"]').click();
    await page.locator('#source-visible-live').check();
    await page.locator('#source-visible-movies').check();
    await page.locator('#source-visible-series').uncheck();
    await page.locator('#modal-save').click();
    await expect(seriesSourceRow.locator('.source-visibility-summary')).toHaveText('Shown in: Live TV, Movies');

    await page.evaluate(() => window.app.navigateTo('movies'));
    await expect(page.locator('#movies-source-select')).toContainText('Controlled Safari Series');
    await expect(page.locator('.movie-card', { hasText: 'Controlled Visibility Movie' })).toHaveCount(1);
    await expect(page.locator('#movies-category-select option', { hasText: 'Visibility Movie Test' })).toHaveCount(1);
    await page.locator('#movies-source-select').selectOption(String(seriesSource.id));
    await expect(page.locator('.movie-card', { hasText: 'Controlled Visibility Movie' })).toHaveCount(1);

    const overlappingMovieLoads = await page.evaluate(async () => {
        const moviesPage = window.app.pages.movies;
        const originalVodStreams = API.proxy.xtream.vodStreams;
        let releaseFirst;
        let signalFirstStarted;
        const firstStarted = new Promise(resolve => { signalFirstStarted = resolve; });
        const holdFirst = new Promise(resolve => { releaseFirst = resolve; });
        let calls = 0;

        API.proxy.xtream.vodStreams = async (...args) => {
            const result = await originalVodStreams(...args);
            if (++calls === 1) {
                signalFirstStarted();
                await holdFirst;
            }
            return result;
        };

        try {
            const firstLoad = moviesPage.loadMovies();
            await firstStarted;
            const secondLoad = moviesPage.loadMovies();
            await secondLoad;
            releaseFirst();
            await firstLoad;
            return {
                catalogCount: moviesPage.movies.length,
                cardCount: document.querySelectorAll('#movies-grid .movie-card').length
            };
        } finally {
            releaseFirst();
            API.proxy.xtream.vodStreams = originalVodStreams;
        }
    });
    expect(overlappingMovieLoads).toEqual({ catalogCount: 1, cardCount: 1 });

    await page.evaluate(() => window.app.navigateTo('series'));
    await expect(page.locator('#series-source-select')).not.toContainText('Controlled Safari Series');
    await expect(page.locator('.series-card', { hasText: 'Controlled Safari Series' })).toHaveCount(0);

    // Hiding a source leaves its synchronized data intact. Keep the controlled
    // Live source hidden for the remaining fixed-geometry channel scenarios.
    const retainedLiveStreams = await page.evaluate(async id => API.proxy.xtream.liveStreams(id), seriesSource.id);
    expect(retainedLiveStreams.map(stream => stream.name)).toContain('Controlled Visibility Channel');
    await page.evaluate(async id => {
        await API.sources.update(id, { contentVisibility: { live: false, movies: true, series: false } });
        await window.app.channelList.loadSources();
        await window.app.channelList.loadChannels();
    }, seriesSource.id);

    await page.locator('.nav-link[data-page="live"]').click();
    await expect(page.locator('#page-live')).toHaveClass(/active/);
    let releaseLiveChannels;
    const liveChannelsGate = new Promise(resolve => { releaseLiveChannels = resolve; });
    let liveChannelsRequestSeen;
    const liveChannelsRequest = new Promise(resolve => { liveChannelsRequestSeen = resolve; });
    await page.route(`**/api/proxy/catalogue/${variantSource.id}/live/summary`, async route => {
        liveChannelsRequestSeen();
        await liveChannelsGate;
        await route.continue();
    });
    await page.locator('#source-select').selectOption(`m3u:${variantSource.id}`);
    await liveChannelsRequest;
    await page.locator('#channel-search').fill('Quality Variant HD');
    await page.waitForTimeout(350);
    await expect(page.locator('#channel-list .loading')).toBeVisible();
    await expect(page.locator('#channel-list')).not.toContainText('No channels match your search');
    releaseLiveChannels();
    await expect(page.locator('.group-header', { hasText: 'Quality Variants' })).toContainText('1');
    await expect(page.locator('#channel-search')).toHaveValue('Quality Variant HD');
    await page.unroute(`**/api/proxy/catalogue/${variantSource.id}/live/summary`);
    await page.locator('#channel-search').fill('');
    const variantGroup = page.locator('.group-header', { hasText: 'Quality Variants' });
    await expect(variantGroup).toContainText('4');
    await variantGroup.click();
    for (const name of ['Quality Variant 4K', 'Quality Variant FHD', 'Quality Variant HD', 'Quality Variant SD']) {
        await expect(page.locator('.channel-name', { hasText: name, exact: true })).toBeVisible();
    }
    await variantGroup.click();
    await expect(variantGroup).toHaveClass(/collapsed/);

    // A search that matches a very large group must discover the complete
    // count without walking every global result page while the group remains
    // collapsed. Expanding it fetches one bounded category page instead.
    const syntheticSearchRequests = [];
    await page.route(`**/api/proxy/catalogue/${variantSource.id}/live/channels**`, async route => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('query') !== 'Nordic Synthetic') {
            await route.continue();
            return;
        }
        syntheticSearchRequests.push(url.toString());
        const categoryId = url.searchParams.get('category_id');
        const items = categoryId
            ? Array.from({ length: 500 }, (_, index) => ({
                stream_id: `synthetic-${index}`,
                name: `Nordic Synthetic ${String(index).padStart(3, '0')}`,
                category_id: categoryId,
                category_name: 'Quality Variants',
                stream_icon: '',
                container_extension: 'ts'
            }))
            : [{
                stream_id: 'synthetic-discovery',
                name: 'Nordic Synthetic discovery item',
                category_id: '1',
                category_name: 'Quality Variants',
                stream_icon: '',
                container_extension: 'ts'
            }];
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                schemaVersion: 1,
                revision: 1,
                sourceId: variantSource.id,
                contentType: 'live',
                categoryId,
                query: 'Nordic Synthetic',
                matchGroups: categoryId ? undefined : [{ name: 'Quality Variants', count: 24000 }],
                items,
                hasMore: true,
                nextCursor: 'synthetic-next-page'
            })
        });
    });
    await page.locator('#channel-search').fill('Nordic Synthetic');
    const syntheticGroup = page.locator('.group-header', { hasText: 'Quality Variants' });
    await expect(syntheticGroup).toContainText('24000');
    await expect(syntheticGroup).toHaveClass(/collapsed/);
    await expect(page.locator('.channel-item')).toHaveCount(0);
    await page.waitForTimeout(750);
    expect(syntheticSearchRequests).toHaveLength(1);
    expect(new URL(syntheticSearchRequests[0]).searchParams.get('limit')).toBe('1');
    expect(new URL(syntheticSearchRequests[0]).searchParams.has('category_id')).toBe(false);
    await syntheticGroup.click();
    await expect.poll(() => syntheticSearchRequests.length).toBe(2);
    expect(new URL(syntheticSearchRequests[1]).searchParams.has('category_id')).toBe(true);
    await expect(page.locator('.channel-item')).toHaveCount(500);
    await syntheticGroup.click();
    await page.locator('#channel-search').fill('');
    await page.unroute(`**/api/proxy/catalogue/${variantSource.id}/live/channels**`);

    await page.locator('#channel-search').fill('Quality Variant');
    const searchGroup = page.locator('.group-header', { hasText: 'Quality Variants' });
    await expect(searchGroup).toContainText('4');
    await expect(searchGroup).toHaveClass(/collapsed/);
    await expect(page.locator('.channel-item')).toHaveCount(0);
    await searchGroup.click();
    await expect(searchGroup).not.toHaveClass(/collapsed/);
    await expect(page.locator('.channel-item')).toHaveCount(4);
    await searchGroup.click();
    await expect(searchGroup).toHaveClass(/collapsed/);
    await page.locator('#channel-search').fill('');
    await page.locator('#source-select').selectOption('');
    await page.locator('.group-header', { hasText: 'Local Test' }).click();
    await expect(page.locator('.channel-name', { hasText: 'NodeCast Test Pattern' })).toBeVisible();
    await page.locator('.channel-item', { hasText: 'NodeCast Test Pattern' }).click();

    const video = page.locator('#video-player');
    await expect.poll(async () => video.evaluate(element => element.readyState), { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => video.evaluate(element => element.currentTime), { timeout: 15_000 }).toBeGreaterThan(0);
    expect(await video.evaluate(element => element.paused)).toBe(false);
    await expect(page.locator('.channel-item.active .channel-name')).toContainText('NodeCast Test Pattern');

    // Selecting a visible channel must preserve both the expanded groups and
    // the sidebar position instead of applying the former focus-mode reset.
    const secondaryGroup = page.locator('.group-header', { hasText: 'Secondary Test' });
    await secondaryGroup.click();
    await expect(secondaryGroup).not.toHaveClass(/collapsed/);
    const primaryGroup = page.locator('.group-header', { hasText: 'Local Test' });
    await expect(primaryGroup).not.toHaveClass(/collapsed/);
    const backupChannel = page.locator('.channel-item', { hasText: 'NodeCast Test Backup' });
    const scrollBeforeSelection = await page.locator('#channel-list').evaluate(element => {
        element.style.height = '90px';
        element.style.flex = 'none';
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
    });
    expect(scrollBeforeSelection).toBeGreaterThan(0);
    await backupChannel.click();
    await expect(primaryGroup).not.toHaveClass(/collapsed/);
    await expect(secondaryGroup).not.toHaveClass(/collapsed/);
    await page.waitForTimeout(100);
    expect(await page.locator('#channel-list').evaluate(element => element.scrollTop)).toBe(scrollBeforeSelection);
    await page.locator('#channel-list').evaluate(element => {
        element.style.height = '';
        element.style.flex = '';
    });

    // A fixed-resolution source should restart through the local FFmpeg session
    // when the user applies a lower session-only quality cap.
    await expect.poll(() => page.evaluate(() => (
        window.app?.player?.qualityBtn === document.getElementById('player-quality-btn')
    ))).toBe(true);
    await video.hover();
    await expect(page.locator('#player-quality-btn')).toBeVisible();
    await openQualityMenu(page);
    await expect(page.locator('#player-quality-btn')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#player-quality-menu')).toBeVisible();
    await page.locator('#player-quality-menu [data-quality="480p"]').click();
    await expect(page.locator('#player-quality-btn')).toHaveText('480p');
    await expect(page.locator('#player-transcode-status')).toContainText('Transcoding (Video)');
    await expect.poll(() => page.evaluate(() => Boolean(window.app?.player?.currentSessionId)), {
        timeout: 30_000
    }).toBe(true);
    await expect.poll(async () => video.evaluate(element => element.videoHeight), {
        timeout: 30_000
    }).toBe(480);
    await expect(page.locator('#player-quality-badge')).toHaveText('480p');
    const managedTraceId = await page.evaluate(async () => {
        const response = await fetch('/api/diagnostics/summary');
        const summary = await response.json();
        return summary.playback.managedSessions[0]?.traceId || null;
    });
    expect(managedTraceId).toBeTruthy();
    await expect.poll(() => page.evaluate(async traceId => {
        const response = await fetch('/api/diagnostics/events');
        const data = await response.json();
        const related = data.events.filter(event => event.traceId === traceId);
        return related.some(event => event.event === 'path_selected')
            && related.some(event => event.event === 'browser_playback_started');
    }, managedTraceId)).toBe(true);

    // Returning to Auto stops the temporary session and restores the provider's
    // original stream without changing the saved global transcoding setting.
    await video.hover();
    await openQualityMenu(page);
    await page.locator('#player-quality-menu [data-quality="auto"]').click();
    await expect(page.locator('#player-quality-btn')).toHaveText('Auto');
    await expect.poll(() => page.evaluate(() => window.app?.player?.currentSessionId || null), {
        timeout: 30_000
    }).toBeNull();
    await expect.poll(() => page.evaluate(async traceId => {
        const response = await fetch('/api/diagnostics/events');
        const data = await response.json();
        return data.events.some(event => event.traceId === traceId
            && event.event === 'browser_playback_stopped'
            && event.reason === 'browser_replaced');
    }, managedTraceId)).toBe(true);
    await expect.poll(async () => video.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    await expect.poll(() => page.evaluate(async () => {
        const response = await fetch('/api/diagnostics/events');
        const data = await response.json();
        return data.events.some(event => event.event === 'browser_path_selected'
            && event.reason === 'direct_media'
            && data.events.some(related => related.traceId === event.traceId
                && related.event === 'browser_playback_started'));
    })).toBe(true);
    const directPlaybackTrace = await page.evaluate(async () => {
        const response = await fetch('/api/diagnostics/events');
        const data = await response.json();
        return data.events.find(event => event.event === 'browser_path_selected'
            && event.reason === 'direct_media')?.traceId;
    });
    expect(directPlaybackTrace).toBeTruthy();

    // A cap matching the original fixed-resolution stream must preserve its
    // remux path. After a lower cap encodes video, raising the cap back to the
    // source resolution must restore remux rather than keep the 480p session.
    await page.evaluate(async url => {
        await window.app.player.play({ name: 'Remux quality restoration' }, url);
    }, `${fixtureBaseUrl}/sample.ts`);
    await expect.poll(() => page.evaluate(async traceId => {
        const response = await fetch('/api/diagnostics/events');
        const data = await response.json();
        return data.events.some(event => event.traceId === traceId
            && event.event === 'browser_playback_stopped'
            && event.reason === 'browser_replaced');
    }, directPlaybackTrace)).toBe(true);
    await expect(page.locator('#player-transcode-status')).toHaveText('Remux (Auto)');
    await expect.poll(() => page.evaluate(async () => {
        const response = await fetch('/api/diagnostics/events');
        const data = await response.json();
        return data.events.some(event => event.event === 'browser_path_selected'
            && event.reason === 'auto_remux'
            && data.events.some(related => related.traceId === event.traceId
                && related.event === 'browser_playback_started'));
    })).toBe(true);
    await expect.poll(async () => video.evaluate(element => element.videoHeight), {
        timeout: 30_000
    }).toBe(720);
    await page.locator('#video-container').dispatchEvent('mousemove');
    await openQualityMenu(page);
    await page.locator('#player-quality-menu [data-quality="720p"]').click();
    await expect(page.locator('#player-quality-btn')).toHaveText('720p');
    await expect(page.locator('#player-transcode-status')).toHaveText('Remux (Auto)');
    expect(await page.evaluate(() => window.app?.player?.currentSessionId || null)).toBeNull();

    await openQualityMenu(page);
    await page.locator('#player-quality-menu [data-quality="480p"]').click();
    await expect(page.locator('#player-transcode-status')).toHaveText('Transcoding (Video)');
    await expect.poll(() => page.evaluate(() => Boolean(window.app?.player?.currentSessionId)), {
        timeout: 30_000
    }).toBe(true);
    await expect.poll(async () => video.evaluate(element => element.videoHeight), {
        timeout: 30_000
    }).toBe(480);

    await page.evaluate(() => window.app.player.hideNowPlayingOverlay());
    await page.locator('#video-container').dispatchEvent('mousemove');
    await openQualityMenu(page);
    await page.locator('#player-quality-menu [data-quality="720p"]').click();
    await expect(page.locator('#player-quality-btn')).toHaveText('720p');
    await expect(page.locator('#player-transcode-status')).toHaveText('Remux (Auto)');
    await expect.poll(() => page.evaluate(() => window.app?.player?.currentSessionId || null), {
        timeout: 30_000
    }).toBeNull();
    await expect.poll(async () => video.evaluate(element => element.videoHeight), {
        timeout: 30_000
    }).toBe(720);
    await expect(page.locator('#player-quality-badge')).toHaveText('720p');

    // A browser-only provider must not leave the player stuck when FFmpeg is
    // rejected. The previous direct stream and Auto selection are restored.
    await page.evaluate(async url => {
        window.app.player.settings.autoTranscode = false;
        await window.app.player.play({ name: 'Browser-only provider' }, url);
    }, `${fixtureBaseUrl}/browser-only.mp4`);
    expect(await page.evaluate(() => window.app.player.settings.maxResolution)).toBe('1080p');
    expect(await page.evaluate(() => window.app.player.playbackQuality)).toBe('auto');
    await expect.poll(async () => video.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    await page.evaluate(() => { window.app.player.settings.forceVideoTranscode = true; });
    await video.hover();
    await openQualityMenu(page);
    await page.locator('#player-quality-menu [data-quality="480p"]').click();
    await expect.poll(() => page.locator('#player-quality-btn').textContent(), {
        timeout: 30_000
    }).toBe('Auto');
    await expect.poll(() => page.evaluate(() => window.app?.player?.currentSessionId || null), {
        timeout: 30_000
    }).toBeNull();
    await expect.poll(async () => video.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    await expect(page.locator('#player-transcode-status')).toContainText('480p unavailable');

    // A cap above the source is a direct-play no-op. If a later lower cap is
    // rejected, recovery must restore that direct stream rather than attempt
    // to transcode to the previous cap.
    await openQualityMenu(page);
    await page.locator('#player-quality-menu [data-quality="4k"]').click();
    await expect(page.locator('#player-quality-btn')).toHaveText('4K');
    await expect(page.locator('#player-transcode-status')).toHaveText('Direct Play');
    await openQualityMenu(page);
    await page.locator('#player-quality-menu [data-quality="480p"]').click();
    await expect.poll(() => page.locator('#player-quality-btn').textContent(), {
        timeout: 30_000
    }).toBe('4K');
    await expect.poll(async () => video.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    await expect(page.locator('#player-transcode-status')).toContainText('Restored Up to 4K');
    await expect(page.locator('#player-overlay')).toHaveClass(/hidden/);
    await page.locator('#video-container').dispatchEvent('mousemove');
    await openQualityMenu(page);
    await page.locator('#player-quality-menu [data-quality="auto"]').click();
    await expect(page.locator('#player-quality-btn')).toHaveText('Auto');
    await expect(page.locator('#player-transcode-status')).toHaveText('Direct Play');
    await expect(page.locator('#player-overlay')).toHaveClass(/hidden/);
    expect(
        qualitySessionSources.filter(path => path === '/browser-only.mp4'),
        qualityLogs.join('\n')
    ).toHaveLength(2);
    await page.evaluate(() => {
        window.app.player.settings.autoTranscode = true;
        window.app.player.settings.forceVideoTranscode = false;
    });

    // A provider that rejects the global cap must continue at its original
    // resolution and clearly explain that the configured limit is best-effort.
    await page.evaluate(async url => {
        await window.API.settings.update({ maxResolution: '480p' });
        window.app.player.settings.maxResolution = '480p';
        await window.app.player.play({ name: 'Rejected global quality cap' }, url);
    }, `${fixtureBaseUrl}/browser-only.mp4`);
    await expect.poll(async () => video.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    await expect.poll(() => page.evaluate(() => window.app?.player?.currentSessionId || null), {
        timeout: 30_000
    }).toBeNull();
    await expect(page.locator('#player-transcode-status')).toContainText(
        '480p limit unavailable · Playing original at 720p'
    );

    // Auto now honors the global max-resolution setting even for a compatible
    // source that would otherwise use direct playback.
    await page.evaluate(async url => {
        await window.API.settings.update({ maxResolution: '480p' });
        window.app.player.settings.maxResolution = '480p';
        await window.app.player.play({ name: 'Global quality cap' }, url);
    }, `${fixtureBaseUrl}/sample.mp4`);
    await expect(page.locator('#player-quality-btn')).toHaveText('Auto');
    await expect.poll(async () => Boolean(await page.evaluate(() => window.app?.player?.currentSessionId)), {
        timeout: 30_000
    }).toBe(true);
    await expect.poll(async () => video.evaluate(element => element.videoHeight), {
        timeout: 30_000
    }).toBe(480);
    expect(qualitySessionSources.at(-1)).toBe('/sample.mp4');
    await page.evaluate(async () => {
        await window.API.settings.update({ maxResolution: '1080p' });
        window.app.player.settings.maxResolution = '1080p';
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await video.hover();
    const mobileQualityBounds = await page.locator('#player-quality-btn').boundingBox();
    expect(mobileQualityBounds).toBeTruthy();
    expect(mobileQualityBounds.x).toBeGreaterThanOrEqual(0);
    expect(mobileQualityBounds.x + mobileQualityBounds.width).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Exercise the separate movie/series player and verify that a quality
    // restart preserves the current playback position.
    await page.evaluate(async ({ url, sourceId }) => {
        await window.app.pages.watch.play({
            id: 'controlled-movie',
            type: 'movie',
            title: 'Controlled Movie',
            sourceId,
            categoryId: 'controlled'
        }, url);
    }, { url: `${fixtureBaseUrl}/sample.mp4`, sourceId: m3uSource.id });
    const watchVideo = page.locator('#watch-video');
    await expect.poll(async () => watchVideo.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    await expect(page.locator('#watch-time-total')).toHaveText('0:08');
    await expect(page.locator('#watch-time-total')).toBeVisible();
    await expect(page.locator('#watch-duration')).toHaveText('0:08');
    expect(subtitleRequests).toHaveLength(0);
    await watchVideo.evaluate(element => { element.currentTime = 2; });
    await page.locator('.watch-video-section').hover();
    await page.locator('#watch-quality-btn').click();
    await page.locator('#watch-quality-menu [data-quality="480p"]').click();
    await expect(page.locator('#watch-quality-btn')).toHaveText('480p');
    await expect.poll(() => page.evaluate(() => Boolean(window.app?.pages?.watch?.currentSessionId)), {
        timeout: 30_000
    }).toBe(true);
    await expect.poll(async () => watchVideo.evaluate(element => element.currentTime), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(1.5);
    await expect.poll(async () => watchVideo.evaluate(element => element.videoHeight), {
        timeout: 30_000
    }).toBe(480);
    await page.locator('.watch-video-section').hover();
    await page.locator('#watch-quality-btn').click();
    await page.locator('#watch-quality-menu [data-quality="auto"]').click();
    await expect.poll(() => page.evaluate(() => window.app?.pages?.watch?.currentSessionId || null), {
        timeout: 30_000
    }).toBeNull();

    // Embedded movie tracks are discovered from the original container. Audio
    // switches restart only the playback session at the current position, while
    // subtitle choices use authenticated WebVTT extraction.
    await page.evaluate(async () => {
        await window.API.settings.update({ autoTranscode: true, maxResolution: '1080p' });
    });
    await page.evaluate(async ({ url, sourceId }) => {
        await window.app.pages.watch.play({
            id: 'controlled-multi-track-movie',
            type: 'movie',
            title: 'Controlled Multi-track Movie',
            sourceId,
            categoryId: 'controlled'
        }, url);
    }, { url: `${fixtureBaseUrl}/multi-track.mkv`, sourceId: m3uSource.id });
    await expect.poll(() => page.evaluate(() => Boolean(window.app?.pages?.watch?.currentSessionId)), {
        timeout: 30_000
    }).toBe(true);
    await expect.poll(async () => watchVideo.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    await page.setViewportSize({ width: 1180, height: 720 });
    const playbackNavbarLayout = await page.locator('.navbar').evaluate(element => ({
        height: element.getBoundingClientRect().height,
        scrollHeight: element.scrollHeight,
        nowPlayingWidth: document.getElementById('now-playing-indicator')?.getBoundingClientRect().width || 0,
        labelsHidden: Array.from(document.querySelectorAll('.navbar-menu .nav-link span:not(.nav-icon)'))
            .every(label => getComputedStyle(label).display === 'none')
    }));
    expect(playbackNavbarLayout.height).toBeLessThanOrEqual(60);
    expect(playbackNavbarLayout.scrollHeight).toBeLessThanOrEqual(60);
    expect(playbackNavbarLayout.nowPlayingWidth).toBeGreaterThan(0);
    expect(playbackNavbarLayout.labelsHidden).toBe(true);
    const playbackOverlayLayout = await page.evaluate(() => {
        const overlay = document.querySelector('.watch-overlay');
        const topBar = document.querySelector('.watch-top-bar');
        const bottomBar = document.querySelector('.watch-bottom-bar');
        return {
            overlayBackground: getComputedStyle(overlay).backgroundImage,
            overlayContain: getComputedStyle(overlay).contain,
            topBackground: getComputedStyle(topBar).backgroundImage,
            bottomBackground: getComputedStyle(bottomBar).backgroundImage
        };
    });
    expect(playbackOverlayLayout.overlayBackground).toBe('none');
    expect(playbackOverlayLayout.overlayContain).toContain('paint');
    expect(playbackOverlayLayout.topBackground).not.toBe('none');
    expect(playbackOverlayLayout.bottomBackground).not.toBe('none');
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator('.watch-video-section').hover();
    await page.locator('#watch-captions-btn').click();
    await expect(page.locator('#watch-audio-list .captions-option')).toHaveCount(2);
    await expect(page.locator('#watch-audio-list')).toContainText('English 440 Hz');
    await expect(page.locator('#watch-audio-list')).toContainText('Norwegian 880 Hz');
    await expect(page.locator('#watch-captions-list')).toContainText('English');
    await expect(page.locator('#watch-captions-list')).toContainText('Norwegian');
    expect(subtitleRequests).toHaveLength(0);

    await watchVideo.evaluate(element => { element.currentTime = 5; });
    const contentPositionBeforeAudioSwitch = await page.evaluate(() => (
        window.app.pages.watch.getCurrentPlaybackTime()
    ));
    const defaultAudioSession = await page.evaluate(() => window.app.pages.watch.currentSessionId);
    await page.locator('#watch-audio-list .captions-option', { hasText: 'Norwegian 880 Hz' }).click();
    await expect.poll(() => page.evaluate(previousSessionId => {
        const currentSessionId = window.app.pages.watch.currentSessionId;
        return currentSessionId && currentSessionId !== previousSessionId
            ? currentSessionId
            : null;
    }, defaultAudioSession), { timeout: 30_000 }).not.toBeNull();
    await expect.poll(() => page.evaluate(() => {
        const watch = window.app.pages.watch;
        const selected = watch.availableAudioTracks.find(track => track.index === watch.selectedAudioTrackIndex);
        return selected?.title || '';
    }), { timeout: 30_000 }).toBe('Norwegian 880 Hz');
    await expect.poll(async () => watchVideo.evaluate(element => element.currentTime), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(1.5);
    const resumedAudioClock = await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const contentTime = watch.getCurrentPlaybackTime();
        return {
            offset: watch.playbackTimeOffset,
            contentTime,
            displayedTime: document.getElementById('watch-time-current')?.textContent,
            allowedDisplayedTimes: [
                watch.formatTime(contentTime),
                watch.formatTime(Math.max(0, contentTime - 1))
            ]
        };
    });
    expect(resumedAudioClock.offset).toBeGreaterThanOrEqual(0);
    expect(resumedAudioClock.offset).toBeLessThan(contentPositionBeforeAudioSwitch);
    expect(resumedAudioClock.contentTime).toBeGreaterThan(contentPositionBeforeAudioSwitch);
    expect(resumedAudioClock.allowedDisplayedTimes).toContain(resumedAudioClock.displayedTime);

    await page.locator('.watch-video-section').hover();
    await page.locator('#watch-captions-btn').click();
    await page.locator('#watch-captions-list .captions-option', { hasText: 'English' }).click();
    await expect.poll(() => subtitleRequests.length, { timeout: 10_000 }).toBe(1);
    expect(new URL(subtitleRequests[0]).searchParams.get('start')).toBe('0');
    expect(new URL(subtitleRequests[0]).searchParams.get('duration')).toBe('60');
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.selectedSubtitleStreamIndex), {
        timeout: 10_000
    }).not.toBeNull();

    // A growing transcode playlist must not redefine the full VOD duration.
    // Seeking behind a session offset starts a replacement session at the
    // requested source position instead of clamping to the current window.
    const durationState = await page.evaluate(() => {
        const watch = window.app.pages.watch;
        return {
            sourceDuration: watch.sourceDuration,
            playbackDuration: watch.getPlaybackDuration(),
            generatedDuration: watch.video.duration
        };
    });
    expect(durationState.sourceDuration).toBeGreaterThan(19);
    expect(durationState.sourceDuration).toBeLessThan(21);
    expect(durationState.playbackDuration).toBeCloseTo(durationState.sourceDuration, 3);
    await expect(page.locator('#watch-time-total')).toHaveText('0:20');
    await expect(page.locator('#watch-time-total')).toBeVisible();
    const offsetAudioSession = await page.evaluate(() => window.app.pages.watch.currentSessionId);
    await page.evaluate(() => window.app.pages.watch.seek(0));
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.currentSessionId), {
        timeout: 30_000
    }).not.toBe(offsetAudioSession);
    await expect.poll(() => page.evaluate(() => window.app.pages.watch.playbackTimeOffset), {
        timeout: 30_000
    }).toBe(0);
    await expect.poll(async () => watchVideo.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => watchVideo.evaluate(element => Array.from(element.textTracks).some(track => (
        track.mode === 'hidden' && Array.from(track.cues || []).some(cue => cue.text.includes('English controlled subtitle'))
    ))), { timeout: 30_000 }).toBe(true);
    expect(subtitleRequests).toHaveLength(2);
    expect(subtitleRequests.every(requestUrl => (
        new URL(requestUrl).searchParams.get('duration') === '60'
    ))).toBe(true);
    await watchVideo.evaluate(element => { element.currentTime = 2; });
    await expect.poll(() => page.evaluate(() => ({
        hiddenTrackActive: Array.from(window.app.pages.watch.video.textTracks).some(track => (
            track.mode === 'hidden' && Array.from(track.activeCues || []).some(cue => (
                cue.text.includes('English controlled subtitle')
            ))
        )),
        overlayVisible: !window.app.pages.watch.subtitleOverlay.classList.contains('hidden'),
        overlayText: window.app.pages.watch.subtitleStack.textContent
    })), { timeout: 10_000 }).toMatchObject({
        hiddenTrackActive: true,
        overlayVisible: true,
        overlayText: expect.stringContaining('English controlled subtitle')
    });
    const playbackSubtitleAppearance = await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const cue = watch.subtitleStack.querySelector('.watch-subtitle-cue');
        const cueStyle = getComputedStyle(cue);
        const stackStyle = getComputedStyle(watch.subtitleStack);
        return {
            textColor: stackStyle.color,
            backgroundColor: cueStyle.backgroundColor,
            textShadow: stackStyle.textShadow,
            minimumSize: watch.subtitleOverlay.style.getPropertyValue('--subtitle-font-min-size'),
            position: watch.subtitleOverlay.style.getPropertyValue('--subtitle-position-percent'),
            bottomOffset: parseFloat(watch.subtitleOverlay.style.getPropertyValue('--subtitle-bottom-offset'))
        };
    });
    expect(playbackSubtitleAppearance).toMatchObject({
        textColor: 'rgb(0, 0, 0)',
        backgroundColor: 'rgba(18, 52, 86, 0.6)',
        textShadow: expect.stringContaining('rgba(255, 255, 255'),
        minimumSize: '25px',
        position: '18%'
    });
    expect(playbackSubtitleAppearance.bottomOffset).toBeGreaterThan(12);
    await page.evaluate(() => {
        const watch = window.app.pages.watch;
        watch.video.currentTime = 2 + watch.subtitleMediaTimeOffset;
    });
    const overlappingSubtitleTexts = [
        '[Controlled background sound]',
        'First controlled speaker\nSecond controlled speaker'
    ];
    await expect.poll(() => page.evaluate(() => ({
        activeText: Array.from(window.app.pages.watch.video.textTracks)
            .filter(track => track.mode === 'hidden')
            .flatMap(track => Array.from(track.activeCues || [], cue => cue.text)),
        overlayText: window.app.pages.watch.subtitleStack.textContent
    })), { timeout: 10_000 }).toMatchObject({
        activeText: expect.arrayContaining(overlappingSubtitleTexts),
        overlayText: expect.stringContaining('[Controlled background sound]')
    });
    const stableSubtitleCues = await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const trackElement = Array.from(watch.video.querySelectorAll('track[data-nodecast-probe-track]'))
            .find(element => Number(element.dataset.nodecastSubtitleIndex) === watch.selectedSubtitleStreamIndex);
        const track = trackElement.track;
        const originalCues = Array.from(track.cues || []);
        watch.activateProbeSubtitleTrack(trackElement);
        // Playback can advance past the short overlapping cues after the poll.
        // Verify the preserved cue set without depending on the current time.
        const cueText = Array.from(track.cues || []).map(cue => cue.text);
        return {
            originalCount: originalCues.length,
            repeatedCount: track.cues?.length || 0,
            preservedObjects: originalCues.every((cue, index) => track.cues[index] === cue),
            timelineOffset: watch.subtitleMediaTimeOffset,
            timelineResolved: watch.subtitleMediaTimeOffsetResolved,
            cueText
        };
    });
    expect(stableSubtitleCues.originalCount).toBeGreaterThanOrEqual(3);
    expect(stableSubtitleCues.repeatedCount).toBe(stableSubtitleCues.originalCount);
    expect(stableSubtitleCues.preservedObjects).toBe(true);
    expect(stableSubtitleCues.timelineResolved).toBe(true);
    expect(stableSubtitleCues.timelineOffset).toBeGreaterThan(0);
    expect(stableSubtitleCues.timelineOffset).toBeLessThan(3);
    expect(stableSubtitleCues.cueText).toEqual(expect.arrayContaining(overlappingSubtitleTexts));

    // Chromium may clear a hidden TextTrack's native cues while replacing an
    // HLS media timeline. NodeCast must reconcile that browser-owned state
    // with its parsed cue cache instead of treating the cues as still present.
    const restoredClearedSubtitleCues = await page.evaluate(() => {
        const watch = window.app.pages.watch;
        const trackElement = Array.from(watch.video.querySelectorAll('track[data-nodecast-probe-track]'))
            .find(element => Number(element.dataset.nodecastSubtitleIndex) === watch.selectedSubtitleStreamIndex);
        const track = trackElement.track;
        for (const cue of Array.from(track.cues || [])) track.removeCue(cue);
        const restored = watch.activateProbeSubtitleTrack(trackElement);
        return {
            restored,
            cueCount: track.cues?.length || 0,
            cueText: Array.from(track.cues || []).map(cue => cue.text)
        };
    });
    expect(restoredClearedSubtitleCues.restored).toBe(true);
    expect(restoredClearedSubtitleCues.cueCount).toBeGreaterThanOrEqual(3);
    expect(restoredClearedSubtitleCues.cueText).toContain('English controlled subtitle');

    await page.locator('.watch-video-section').hover();
    await page.locator('#watch-captions-btn').click();
    await page.locator('#watch-captions-list .captions-option', { hasText: 'Norwegian' }).click();
    await expect.poll(() => subtitleRequests.length, { timeout: 10_000 }).toBe(3);
    expect(new URL(subtitleRequests[2]).searchParams.get('start')).toBe('0');
    await expect.poll(() => watchVideo.evaluate(element => Array.from(element.textTracks).some(track => (
        track.mode === 'hidden' && Array.from(track.cues || []).some(cue => cue.text.includes('Norsk kontrollert undertekst'))
    ))), { timeout: 30_000 }).toBe(true);

    // Seeking and then leaving immediately while paused must persist the seek
    // destination. Continue Watching must resume from that saved content time
    // instead of the last naturally played interval checkpoint.
    const seekHistory = await page.evaluate(async () => {
        const watch = window.app.pages.watch;
        const itemId = watch.content.id;
        await watch.seekToContentTime(12);
        watch.video.pause();
        await watch.goBack();
        const history = await window.API.request('GET', '/history?limit=20');
        const item = history.find(entry => String(entry.item_id) === String(itemId));
        return item ? { progress: item.progress, duration: item.duration } : null;
    });
    expect(seekHistory).toBeTruthy();
    expect(seekHistory.progress).toBeGreaterThanOrEqual(11);
    expect(seekHistory.progress).toBeLessThanOrEqual(12);
    expect(seekHistory.duration).toBeGreaterThan(19);

    // An episode that shares the movie's provider ID and source is stored as a
    // separate record, so it cannot replace the movie's resume position.
    const sharedIdHistory = await page.evaluate(async sourceId => {
        const itemId = 'controlled-multi-track-movie';
        await window.API.request('POST', '/history', {
            id: itemId,
            type: 'episode',
            sourceId,
            progress: 3,
            duration: 40,
            data: { title: 'Controlled shared-ID episode' }
        });
        const records = (await window.API.request('GET', '/history?limit=20'))
            .filter(entry => entry.item_id === itemId && entry.source_id === sourceId)
            .map(entry => ({ type: entry.item_type, progress: entry.progress, title: entry.data.title }));
        await window.API.request('DELETE', `/history/${itemId}?type=episode&sourceId=${sourceId}`);
        const remaining = (await window.API.request('GET', '/history?limit=20'))
            .filter(entry => entry.item_id === itemId)
            .map(entry => entry.item_type);
        return { records, remaining };
    }, m3uSource.id);
    expect(sharedIdHistory.records).toHaveLength(2);
    expect(sharedIdHistory.records).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'movie', progress: seekHistory.progress }),
        { type: 'episode', progress: 3, title: 'Controlled shared-ID episode' }
    ]));
    expect(sharedIdHistory.remaining).toEqual(['movie']);
    await expect(page.locator('#watch-time-total')).toBeHidden();
    await expect(page.locator('#watch-time-total')).toHaveText('');

    await page.evaluate(async ({ url, sourceId, resumeTime }) => {
        await window.app.pages.watch.play({
            id: 'controlled-multi-track-movie',
            type: 'movie',
            title: 'Controlled Multi-track Movie',
            sourceId,
            categoryId: 'controlled',
            resumeTime
        }, url);
    }, {
        url: `${fixtureBaseUrl}/multi-track.mkv`,
        sourceId: m3uSource.id,
        resumeTime: seekHistory.progress
    });
    await expect.poll(() => page.evaluate(() => (
        window.app.pages.watch.getCurrentPlaybackTime()
    )), { timeout: 30_000 }).toBeGreaterThanOrEqual(11);

    // The movie/series player uses the same transactional fallback when a
    // provider permits browser playback but rejects FFmpeg.
    await page.evaluate(async () => {
        await window.API.settings.update({ maxResolution: '480p' });
    });
    await page.evaluate(async ({ url, sourceId }) => {
        const watch = window.app.pages.watch;
        watch.stop();
        watch.content = {
            id: 'browser-only-movie',
            type: 'movie',
            title: 'Browser-only Movie',
            sourceId,
            categoryId: 'controlled'
        };
        watch.contentType = 'movie';
        watch.sourceUrl = url;
        watch.currentUrl = url;
        watch.playbackQuality = 'auto';
        watch.resumeTime = 0;
        watch.updateQualityMenu();
        window.app.navigateTo('watch', true);
        await watch.loadVideo(url);
    }, { url: `${fixtureBaseUrl}/browser-only.mp4`, sourceId: m3uSource.id });
    await expect.poll(async () => watchVideo.evaluate(element => element.readyState), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(2);
    const watchDirectTrace = await page.evaluate(() => (
        window.app.pages.watch.browserPlaybackAttempt?.tracePromise || null
    ));
    expect(watchDirectTrace).toBeTruthy();
    await expect.poll(() => page.evaluate(async traceId => {
        const response = await fetch('/api/diagnostics/events');
        const data = await response.json();
        return data.events.some(event => event.traceId === traceId
            && event.event === 'browser_path_selected'
            && event.reason === 'direct_media'
            && data.events.some(related => related.traceId === traceId
                && related.event === 'browser_playback_started'));
    }, watchDirectTrace)).toBe(true);
    await expect(page.locator('#watch-transcode-status')).toContainText(
        '480p limit unavailable · Playing original at 720p'
    );
    await page.evaluate(async () => {
        await window.API.settings.update({ maxResolution: '1080p' });
        window.app.pages.watch.settings.maxResolution = '1080p';
    });
    await watchVideo.evaluate(element => { element.currentTime = 2; });
    await page.locator('.watch-video-section').hover();
    await page.locator('#watch-quality-btn').click();
    await page.locator('#watch-quality-menu [data-quality="480p"]').click();
    await expect.poll(() => page.locator('#watch-quality-btn').textContent(), {
        timeout: 30_000
    }).toBe('Auto');
    await expect.poll(() => page.evaluate(() => window.app?.pages?.watch?.currentSessionId || null), {
        timeout: 30_000
    }).toBeNull();
    await expect.poll(async () => watchVideo.evaluate(element => element.currentTime), {
        timeout: 30_000
    }).toBeGreaterThanOrEqual(1.5);
    await expect(page.locator('#watch-transcode-status')).toContainText('480p unavailable');
    expect(qualitySessionSources.filter(path => path === '/browser-only.mp4')).toHaveLength(3);

    // A transient HLS segment outage after playback begins must reconnect
    // instead of leaving the movie/series player black and silent.
    expectedRejectedResourceErrors += 4;
    await page.evaluate(async ({ url, sourceId }) => {
        await window.API.settings.update({ autoTranscode: false, maxResolution: '1080p' });
        const watch = window.app.pages.watch;
        watch.stop();
        watch.content = {
            id: 'recoverable-hls-movie',
            type: 'movie',
            title: 'Recoverable HLS Movie',
            sourceId,
            categoryId: 'controlled'
        };
        watch.contentType = 'movie';
        watch.sourceUrl = url;
        watch.currentUrl = url;
        watch.playbackQuality = 'auto';
        watch.resumeTime = 0;
        window.app.navigateTo('watch', true);
        await watch.loadVideo(url);
    }, { url: `${fixtureBaseUrl}/recoverable-hls/playlist.m3u8`, sourceId: m3uSource.id });
    await expect.poll(async () => watchVideo.evaluate(element => element.currentTime), {
        timeout: 30_000
    }).toBeGreaterThan(5);
    expect(await watchVideo.evaluate(element => element.paused)).toBe(false);
    const recoverableStats = await (await fetch(`${fixtureBaseUrl}/recoverable-hls/stats`)).json();
    expect(recoverableStats.failedRequests).toBe(4);
    expect(recoverableStats.segmentRequests).toBeGreaterThan(4);
    expect(await page.evaluate(() => window.app.pages.watch.hlsRecoveryCount)).toBe(0);
    // Chromium may coalesce identical failed-resource console messages. The
    // fixture counters above are the authoritative outage assertion.
    expectedRejectedResourceErrors = 0;

    const reset = await fetch(`${fixtureBaseUrl}/connection-stats/reset`, { method: 'POST' });
    expect(reset.status).toBe(204);

    await page.evaluate(async url => {
        const firstPlay = window.app.player.play({ name: 'First test channel' }, url);
        await new Promise(resolve => setTimeout(resolve, 100));
        const secondPlay = window.app.player.play({ name: 'Second test channel' }, url);
        await Promise.allSettled([firstPlay, secondPlay]);
    }, `${fixtureBaseUrl}/slow-sample.mp4`);

    await expect.poll(async () => {
        const response = await fetch(`${fixtureBaseUrl}/connection-stats`);
        const current = await response.json();
        return current.total >= 2 && current.active <= 1;
    }, { timeout: 15_000 }).toBe(true);

    const stats = await (await fetch(`${fixtureBaseUrl}/connection-stats`)).json();
    expect(stats.total).toBeGreaterThanOrEqual(2);
    expect(stats.aborted).toBeGreaterThanOrEqual(1);
    expect(stats.maxActive).toBe(1);

    // The setup screen hides SSO, while a configured provider is offered on
    // subsequent login visits.
    await page.goto('/login.html');
    await expect(page.locator('#sso-login-section')).toBeVisible();

    const oidcStatusRoute = '**/api/auth/oidc/status';
    const setupRequiredRoute = '**/api/auth/setup-required';
    const oidcLoginRoute = '**/api/auth/oidc/login';
    const fulfillJson = (route, payload) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload)
    });

    // SSO-only mode hides every local-login control, while an OIDC callback
    // error remains on the page for a deliberate retry instead of looping.
    await page.route(oidcStatusRoute, route => fulfillJson(route, {
        enabled: true,
        localAuthEnabled: false,
        autoRedirect: true
    }));
    await page.goto('/login.html?error=SSO%20Failed');
    await expect(page.locator('#login-form')).toBeHidden();
    await expect(page.locator('#sso-login-section')).toBeVisible();
    await expect(page.locator('#sso-divider')).toBeHidden();
    await expect(page.locator('#error-message')).toHaveText('SSO Failed');
    await page.unroute(oidcStatusRoute);

    // Automatic redirect remains optional, and local=1 provides an explicit
    // escape only while password sign-in is still enabled.
    await page.route(oidcStatusRoute, route => fulfillJson(route, {
        enabled: true,
        localAuthEnabled: true,
        autoRedirect: true
    }));
    await page.route(oidcLoginRoute, route => route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<title>Controlled OIDC redirect</title>'
    }));
    await page.goto('/login.html');
    await expect(page).toHaveURL(/\/api\/auth\/oidc\/login$/);
    await page.goto('/login.html?local=1');
    await expect(page.locator('#login-form')).toBeVisible();
    await expect(page.locator('#sso-login-section')).toBeVisible();
    await expect(page.locator('#sso-divider')).toBeVisible();
    await page.unroute(oidcStatusRoute);
    await page.route(oidcStatusRoute, route => fulfillJson(route, {
        enabled: true,
        localAuthEnabled: false,
        autoRedirect: true
    }));
    await page.goto('/login.html?local=1');
    await expect(page).toHaveURL(/\/api\/auth\/oidc\/login$/);
    await page.unroute(oidcLoginRoute);
    await page.unroute(oidcStatusRoute);

    // A deliberate logout suppresses automatic redirect once, including in
    // SSO-only mode, so the user is not immediately signed back in.
    await page.route(oidcStatusRoute, route => fulfillJson(route, {
        enabled: true,
        localAuthEnabled: false,
        autoRedirect: true
    }));
    await page.goto('/login.html?signed_out=1');
    await expect(page.locator('#setup-message')).toHaveText('You have been signed out.');
    await expect(page.locator('#sso-login-section')).toBeVisible();
    await expect(page.locator('#login-form')).toBeHidden();
    await page.unroute(oidcStatusRoute);

    // Misconfigured SSO-only mode fails closed with a useful explanation.
    await page.route(oidcStatusRoute, route => fulfillJson(route, {
        enabled: false,
        localAuthEnabled: false,
        autoRedirect: false
    }));
    await page.goto('/login.html');
    await expect(page.locator('#login-form')).toBeHidden();
    await expect(page.locator('#sso-login-section')).toBeHidden();
    await expect(page.locator('#error-message')).toHaveText(
        'Single sign-on is unavailable. Check the server OIDC configuration.'
    );
    await page.unroute(oidcStatusRoute);

    // The empty-database bootstrap form remains available even when the
    // eventual sign-in mode will be SSO-only.
    await page.route(setupRequiredRoute, route => fulfillJson(route, { setupRequired: true }));
    await page.goto('/login.html');
    await expect(page.locator('#login-form')).toBeVisible();
    await expect(page.locator('#setup-message')).toHaveText(
        'Welcome! Please create your admin account to get started.'
    );
    await expect(page.locator('#sso-login-section')).toBeHidden();
    await page.unroute(setupRequiredRoute);

    expect(expectedRejectedResourceErrors).toBe(0);
    expect(expectedAuthenticationErrors).toBe(0);
    expect(browserErrors, browserErrors.join('\n')).toEqual([]);
});
