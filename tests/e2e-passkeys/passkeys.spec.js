const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const OTPAuth = require('otpauth');

// The fixture server allows one first-run setup, so the tests below share
// the administrator it creates.
const adminPassword = crypto.randomBytes(24).toString('base64url');

// Chromium's virtual WebAuthn authenticator stands in for Windows Hello,
// Touch ID or a phone, with automatic user presence and verification.
async function addVirtualAuthenticator(page) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
            protocol: 'ctap2',
            transport: 'internal',
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            automaticPresenceSimulation: true
        }
    });
    return { cdp, authenticatorId };
}

async function signOut(page) {
    // Let the application's logout action own navigation rather than racing
    // its redirect with a second, test-initiated visit to the login page.
    await page.locator('#account-menu-trigger').click();
    await page.locator('#logout-btn').click();
    await page.waitForURL(/\/nodecast\/login\.html(?:[?#].*)?$/);
}

async function openAccountSecurity(page) {
    await page.goto('./');
    await page.locator('#account-menu-trigger').click();
    await page.locator('#account-security-link').click();
    await expect(page.locator('#page-account')).toHaveClass(/active/);
}

test('passkeys can be added, used for sign-in and removed', async ({ page }) => {
    const browserErrors = [];
    page.on('pageerror', error => browserErrors.push(error.message));

    const password = adminPassword;
    const setup = await page.request.post('api/auth/setup', {
        data: { username: 'passkey-admin', password, passwordConfirmation: password }
    });
    expect(setup.status()).toBe(201);

    const { cdp, authenticatorId } = await addVirtualAuthenticator(page);

    // Enroll the first passkey; recovery codes are issued with the first factor.
    await openAccountSecurity(page);
    await expect(page.locator('#passkeys-status-badge')).toHaveText('None');
    await page.getByRole('button', { name: 'Add a passkey' }).click();
    await expect(page.locator('#passkeys-flow')).toContainText('also requires a second step');
    await page.locator('#account-passkey-name').fill('Test laptop');
    await page.locator('#account-password').fill(password);
    await page.locator('#account-passkey-add-form').getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('#account-recovery-codes')).toBeVisible();
    await expect(page.locator('#account-recovery-codes')).toContainText('-');
    await page.getByRole('button', { name: 'I have saved them' }).click();
    await expect(page.locator('#passkeys-status-badge')).toHaveText('1 passkey');
    await expect(page.locator('.passkey-item')).toContainText('Test laptop');
    await expect(page.locator('.passkey-item')).toContainText('Not used yet');
    await expect(page.locator('#recovery-codes-card')).toBeVisible();
    await expect(page.locator('#recovery-codes-message')).toContainText('10 recovery codes remain');

    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    expect(credentials).toHaveLength(1);
    expect(credentials[0].isResidentCredential).toBe(true);
    expect(credentials[0].rpId).toBe('localhost');

    // Passwordless sign-in.
    await signOut(page);
    await expect(page.locator('#passkey-login-section')).toBeVisible();
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await expect(page).toHaveURL(/\/nodecast\/(?:#.*)?$/);
    await expect.poll(() => page.evaluate(() => window.app?.currentUser?.username)).toBe('passkey-admin');

    // From an address other than APP_ORIGIN the passkey cannot be verified, so
    // the second-factor step must not offer it, let alone default to it.
    await signOut(page);
    const { port } = new URL(page.url());
    await page.goto(`http://127.0.0.1:${port}/nodecast/login.html`);
    await page.locator('#username').fill('passkey-admin');
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page.locator('#two-factor-form')).toBeVisible();
    await expect(page.locator('#two-factor-code-panel')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use your passkey' })).toHaveCount(0);
    await expect(page.locator('#two-factor-alternatives')).not.toContainText('passkey');

    // The passkey as second factor after the password, at APP_ORIGIN.
    await page.goto('login.html');
    await page.locator('#username').fill('passkey-admin');
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page.locator('#two-factor-form')).toBeVisible();
    await expect(page.locator('#two-factor-alternatives')).toContainText('Use a recovery code');
    await expect(page.locator('#two-factor-code-panel')).toBeHidden();
    await page.getByRole('button', { name: 'Use your passkey' }).click();
    await expect(page).toHaveURL(/\/nodecast\/(?:#.*)?$/);
    await expect.poll(() => page.evaluate(() => window.app?.currentUser?.passkeyCount)).toBe(1);

    // The administrator's Reset 2FA verification offers the passkey only where
    // the server reports it usable for this page's origin.
    const resetMethods = async passkeyOrigin => page.evaluate(async origin => {
        const settings = window.app.pages.settings;
        const realList = API.passkeys.list;
        if (origin) API.passkeys.list = async () => ({ ...await realList(), origin });
        settings.users = [{ id: 999, username: 'reset-target', twoFactorEnabled: true }];
        try {
            await settings.openResetTwoFactorModal(999);
            return [...document.querySelectorAll('#reset-two-factor-factor-type option')].map(option => option.value);
        } finally {
            API.passkeys.list = realList;
            document.querySelector('#reset-two-factor-modal [data-close]')?.click();
        }
    }, passkeyOrigin);
    expect(await resetMethods(null)).toEqual(['passkey', 'recovery']);
    expect(await resetMethods('https://other.example')).toEqual(['recovery']);

    // Rename, then remove the last factor with the passkey as verification.
    await openAccountSecurity(page);
    await expect(page.locator('.passkey-item')).not.toContainText('Not used yet');
    await page.locator('.passkey-item').getByRole('button', { name: 'Rename' }).click();
    // A blank name passes the browser's required check but is rejected by the
    // server; the error must be shown and the form must stay usable.
    await page.locator('#account-passkey-new-name').fill('   ');
    await page.locator('#account-passkey-rename-form').getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#account-passkey-rename-form .account-flow-error')).toHaveText('Enter a name for the passkey.');
    await expect(page.locator('#account-passkey-rename-form').getByRole('button', { name: 'Save' })).toBeEnabled();
    await page.locator('#account-passkey-new-name').fill('Work laptop');
    await page.locator('#account-passkey-rename-form').getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('.passkey-item')).toContainText('Work laptop');

    await page.locator('.passkey-item').getByRole('button', { name: 'Remove' }).click();
    await expect(page.locator('#passkeys-flow')).toContainText('signing in with only your password is possible again');
    await expect(page.locator('#account-factor-type')).toHaveValue('passkey');
    await expect(page.locator('#account-factor')).toBeHidden();
    await page.locator('#account-password').fill(password);
    await page.getByRole('button', { name: 'Remove passkey' }).click();
    await expect(page.locator('#passkeys-status-badge')).toHaveText('None');
    await expect(page.locator('#recovery-codes-card')).toBeHidden();

    await signOut(page);
    await page.locator('#username').fill('passkey-admin');
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page).toHaveURL(/\/nodecast\/(?:#.*)?$/);

    expect(browserErrors).toEqual([]);
});


async function signInWithPassword(page, username, password) {
    await page.goto('login.html');
    await page.locator('#username').fill(username);
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.waitForURL(url => !url.pathname.endsWith('/login.html'));
    await page.waitForFunction(() => window.app?.ready);
    await page.evaluate(() => window.app.ready);
}

// Runs after the test above, which leaves passkey-admin without second factors.
test('new local accounts choose a passkey or an authenticator app from the MFA prompt', async ({ page, browser, baseURL }) => {
    const browserErrors = [];
    page.on('pageerror', error => browserErrors.push(error.message));

    await signInWithPassword(page, 'passkey-admin', adminPassword);
    await expect(page.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    const accounts = {};
    for (const [username, role] of [['onboarding-passkey', 'viewer'], ['onboarding-authenticator', 'admin']]) {
        const password = crypto.randomBytes(24).toString('base64url');
        const created = await page.request.post('api/auth/users', {
            data: { username, password, passwordConfirmation: password, role }
        });
        expect(created.status()).toBe(201);
        accounts[username] = password;
    }

    async function continueFromPrompt(username) {
        const context = await browser.newContext({ baseURL });
        const accountPage = await context.newPage();
        accountPage.on('pageerror', error => browserErrors.push(error.message));
        await signInWithPassword(accountPage, username, accounts[username]);
        await expect(accountPage).toHaveURL(/#mfa-onboarding$/);
        await expect(accountPage.locator('.mfa-onboarding-intro')).toContainText('passkey or an authenticator-app code');
        await accountPage.getByRole('button', { name: 'Continue', exact: true }).click();
        await expect(accountPage).toHaveURL(/#account$/);
        // Both methods are offered; neither enrollment is started for the user.
        await expect(accountPage.getByRole('button', { name: 'Add a passkey' })).toBeFocused();
        await expect(accountPage.getByRole('button', { name: 'Enable two-factor authentication' })).toBeVisible();
        await expect(accountPage.locator('#passkeys-flow')).toBeHidden();
        await expect(accountPage.locator('#two-factor-flow')).toBeHidden();
        return { context, accountPage };
    }

    async function expectNoPromptAfterReload(accountPage) {
        await accountPage.reload();
        await accountPage.waitForFunction(() => window.app?.ready);
        await accountPage.evaluate(() => window.app.ready);
        await expect(accountPage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
        expect(await accountPage.evaluate(() => window.app.currentUser.mfaOnboardingPending)).toBe(false);
    }

    // Choosing a passkey uses the existing passkey enrollment.
    const passkeyChoice = await continueFromPrompt('onboarding-passkey');
    await addVirtualAuthenticator(passkeyChoice.accountPage);
    await passkeyChoice.accountPage.getByRole('button', { name: 'Add a passkey' }).click();
    await passkeyChoice.accountPage.locator('#account-passkey-name').fill('Onboarding laptop');
    await passkeyChoice.accountPage.locator('#account-password').fill(accounts['onboarding-passkey']);
    await passkeyChoice.accountPage.locator('#account-passkey-add-form').getByRole('button', { name: 'Continue' }).click();
    await expect(passkeyChoice.accountPage.locator('#account-recovery-codes')).toBeVisible();
    await passkeyChoice.accountPage.getByRole('button', { name: 'I have saved them' }).click();
    await expect(passkeyChoice.accountPage.locator('#passkeys-status-badge')).toHaveText('1 passkey');
    await expectNoPromptAfterReload(passkeyChoice.accountPage);
    await passkeyChoice.context.close();

    // Choosing the authenticator app uses the existing TOTP enrollment.
    const authenticatorChoice = await continueFromPrompt('onboarding-authenticator');
    const { accountPage } = authenticatorChoice;
    await accountPage.getByRole('button', { name: 'Enable two-factor authentication' }).click();
    await accountPage.locator('#account-password').fill(accounts['onboarding-authenticator']);
    await accountPage.locator('#account-enroll-start-form').getByRole('button', { name: 'Continue' }).click();
    await expect(accountPage.locator('#totp-qr-image')).toBeVisible();
    const secret = await accountPage.locator('#totp-manual-secret').textContent();
    const code = new OTPAuth.TOTP({
        issuer: 'NodeCast TV Plus',
        label: 'onboarding-authenticator',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(secret)
    }).generate();
    await accountPage.locator('#account-confirm-code').fill(code);
    await accountPage.getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(accountPage.locator('#account-recovery-codes')).toBeVisible();
    await accountPage.getByRole('button', { name: 'I have saved them' }).click();
    await expect(accountPage.locator('#two-factor-status-badge')).toHaveText('Enabled');
    await expectNoPromptAfterReload(accountPage);
    await authenticatorChoice.context.close();

    expect(browserErrors).toEqual([]);
});

async function setRequirementFromSettings(page, required) {
    await page.goto('./');
    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('#users-tab').click();
    const toggle = page.locator('#mfa-requirement-toggle');
    await expect(toggle).toBeEnabled();
    await expect(toggle).toBeChecked({ checked: !required });
    await page.locator('#mfa-requirement-card .setting-toggle').click();
    const dialog = page.getByRole('dialog', {
        name: required ? 'Require two-factor authentication' : 'Stop requiring two-factor authentication'
    });
    await expect(dialog).toBeVisible();
    await dialog.locator('#mfa-requirement-password').fill(adminPassword);
    // The administrator's passkey is offered first and verified by the
    // virtual authenticator.
    await expect(dialog.locator('#mfa-requirement-factor-type')).toHaveValue('passkey');
    await dialog.getByRole('button', { name: required ? 'Require 2FA' : 'Stop requiring 2FA' }).click();
    await expect(dialog).toBeHidden();
    await expect(toggle).toBeChecked({ checked: required });
}

// Runs after the tests above, which leave passkey-admin without second factors.
test('administrators can require two-factor authentication for local accounts', async ({ page, browser, baseURL }) => {
    const browserErrors = [];
    page.on('pageerror', error => browserErrors.push(error.message));

    await signInWithPassword(page, 'passkey-admin', adminPassword);
    await addVirtualAuthenticator(page);

    // Without a second factor of their own, administrators cannot turn it on.
    await page.goto('./');
    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('#users-tab').click();
    await expect(page.locator('#mfa-requirement-toggle')).toBeDisabled();
    await expect(page.locator('#mfa-requirement-toggle')).not.toBeChecked();
    await expect(page.locator('#mfa-requirement-status')).toContainText('to your own account');

    await openAccountSecurity(page);
    await page.getByRole('button', { name: 'Add a passkey' }).click();
    await page.locator('#account-passkey-name').fill('Admin laptop');
    await page.locator('#account-password').fill(adminPassword);
    await page.locator('#account-passkey-add-form').getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('#account-recovery-codes')).toBeVisible();
    await page.getByRole('button', { name: 'I have saved them' }).click();
    await expect(page.locator('#passkeys-status-badge')).toHaveText('1 passkey');

    await setRequirementFromSettings(page, true);
    await expect(page.locator('#mfa-requirement-status')).toContainText('Required.');

    const password = crypto.randomBytes(24).toString('base64url');
    const created = await page.request.post('api/auth/users', {
        data: { username: 'required-viewer', password, passwordConfirmation: password, role: 'viewer' }
    });
    expect(created.status()).toBe(201);

    const context = await browser.newContext({ baseURL });
    const viewerPage = await context.newPage();
    viewerPage.on('pageerror', error => browserErrors.push(error.message));
    await viewerPage.goto('login.html');
    await viewerPage.locator('#username').fill('required-viewer');
    await viewerPage.locator('#password').fill(password);
    await viewerPage.getByRole('button', { name: 'Sign In', exact: true }).click();
    await viewerPage.waitForURL(url => !url.pathname.endsWith('/login.html'));
    await viewerPage.waitForFunction(() => window.app?.enrollmentOnly === true);

    // The prompt cannot be skipped, the navigation is hidden, other pages
    // lead back to it, and the server refuses other requests.
    await expect(viewerPage).toHaveURL(/\/nodecast\/#mfa-onboarding$/);
    await expect(viewerPage.locator('.mfa-onboarding-eyebrow')).toHaveText('Required by your administrator');
    await expect(viewerPage.locator('#mfa-onboarding-required-note')).toBeVisible();
    await expect(viewerPage.getByRole('button', { name: 'Skip for now' })).toBeHidden();
    await expect(viewerPage.getByText('MFA is recommended but optional.')).toBeHidden();
    // Only the account menu remains in the navigation.
    for (const link of await viewerPage.locator('#navbar-menu .nav-link').all()) await expect(link).toBeHidden();
    await expect(viewerPage.locator('#account-menu-trigger')).toBeVisible();
    await viewerPage.evaluate(() => window.app.navigateTo('settings'));
    await expect(viewerPage.locator('#page-mfa-onboarding')).toHaveClass(/active/);
    await expect(viewerPage.locator('#page-settings')).not.toHaveClass(/active/);
    const refused = await viewerPage.evaluate(async () => {
        const response = await fetch(NodeCastUrl.resolve('/api/sources'));
        return { status: response.status, body: await response.json() };
    });
    expect(refused).toEqual({
        status: 403,
        body: {
            code: 'MFA_ENROLLMENT_REQUIRED',
            error: 'Your administrator requires two-factor authentication. Add a passkey or an authenticator app to continue.'
        }
    });

    await viewerPage.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(viewerPage).toHaveURL(/#account$/);
    await expect(viewerPage.locator('#account-mfa-required')).toBeVisible();
    await expect(viewerPage.getByRole('button', { name: 'Add a passkey' })).toBeFocused();

    // Adding a passkey finishes enrollment; after the recovery codes are
    // saved the full application starts.
    await addVirtualAuthenticator(viewerPage);
    await viewerPage.getByRole('button', { name: 'Add a passkey' }).click();
    await viewerPage.locator('#account-passkey-name').fill('Viewer phone');
    await viewerPage.locator('#account-password').fill(password);
    await viewerPage.locator('#account-passkey-add-form').getByRole('button', { name: 'Continue' }).click();
    await expect(viewerPage.locator('#account-recovery-codes')).toBeVisible();
    await viewerPage.getByRole('button', { name: 'I have saved them' }).click();
    await viewerPage.waitForFunction(() => window.app?.ready && window.app.enrollmentOnly !== true);
    await viewerPage.evaluate(() => window.app.ready);
    await expect.poll(() => viewerPage.evaluate(() => window.app.currentUser.mfaEnrollmentRequired)).toBe(false);
    await expect(viewerPage.locator('#page-mfa-onboarding')).not.toHaveClass(/active/);
    await expect(viewerPage.locator('#navbar-menu')).toBeVisible();

    // The last passkey cannot be removed while the requirement applies.
    await viewerPage.locator('#account-menu-trigger').click();
    await viewerPage.locator('#account-security-link').click();
    await expect(viewerPage.locator('#account-mfa-required')).toBeHidden();
    await viewerPage.locator('.passkey-item').getByRole('button', { name: 'Remove' }).click();
    await viewerPage.locator('#account-password').fill(password);
    await viewerPage.getByRole('button', { name: 'Remove passkey' }).click();
    await expect(viewerPage.locator('.account-flow-error')).toContainText('requires two-factor authentication');
    await expect(viewerPage.locator('#passkeys-status-badge')).toHaveText('1 passkey');
    await context.close();

    await setRequirementFromSettings(page, false);
    await expect(page.locator('#mfa-requirement-status')).toContainText('Not required.');

    expect(browserErrors).toEqual([]);
});
