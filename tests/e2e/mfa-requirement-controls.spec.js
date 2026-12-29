const path = require('node:path');
const { test, expect } = require('@playwright/test');

// Drive the real Settings page code for administrators with different
// account types.
async function openUsersTab(page, currentUser) {
    await page.route('**/mfa-requirement-harness', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head></head><body>
            <input type="checkbox" id="mfa-requirement-toggle" disabled><p id="mfa-requirement-status"></p>
            <table><tbody id="user-list"></tbody></table></body></html>`
    }));
    await page.goto('/mfa-requirement-harness');
    await page.addScriptTag({ path: path.join(__dirname, '../../public/js/htmlEscape.js') });
    await page.addScriptTag({ path: path.join(__dirname, '../../public/js/pages/Settings.js') });
    await page.evaluate(async user => {
        const other = { id: 2, username: 'other-admin', role: 'admin', twoFactorEnabled: true, totpEnabled: true, passkeyCount: 0 };
        window.API = {
            users: { getAll: async () => [user, other] },
            twoFactor: { requirement: async () => ({ required: true, methodsAvailable: true, enforced: true }) }
        };
        const settings = Object.create(window.SettingsPage.prototype);
        settings.app = { currentUser: user };
        await settings.loadUsers();
        await settings.loadMfaRequirement();
    }, currentUser);
}

const administrator = { id: 1, username: 'admin', role: 'admin', twoFactorEnabled: true, totpEnabled: true, passkeyCount: 0 };

test('a local administrator linked to SSO can change the requirement and reset 2FA', async ({ page }) => {
    await openUsersTab(page, { ...administrator, oidcId: 'subject-1', accountType: 'local' });
    await expect(page.locator('#mfa-requirement-toggle')).toBeEnabled();
    await expect(page.locator('#mfa-requirement-status')).toContainText('Required.');
    await expect(page.getByRole('button', { name: 'Reset 2FA' })).toHaveCount(1);
});

test('an administrator without a password cannot change the requirement or reset 2FA', async ({ page }) => {
    await openUsersTab(page, { ...administrator, oidcId: 'subject-1', accountType: 'sso' });
    await expect(page.locator('#mfa-requirement-toggle')).toBeDisabled();
    await expect(page.locator('#mfa-requirement-status')).toContainText('Only local administrator accounts');
    await expect(page.getByRole('button', { name: 'Reset 2FA' })).toHaveCount(0);
});
