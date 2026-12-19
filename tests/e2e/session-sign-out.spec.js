const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

// Render the shipped markup and drive the real page code with a stand-in API.
const indexHtml = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const between = (start, end) => indexHtml.slice(indexHtml.indexOf(start), indexHtml.indexOf(end));
const editUserModal = between('<div class="modal-overlay" id="edit-user-modal">', '<!-- JavaScript -->');
const accountPage = between('<!-- Account Page -->', '<!-- First-run MFA Onboarding Page -->');

async function openHarness(page, markup, script) {
    await page.route('**/session-harness', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head></head><body>${markup}</body></html>`
    }));
    await page.goto('/session-harness');
    await page.addStyleTag({ path: path.join(__dirname, '../../public/css/main.css') });
    await page.addScriptTag({ path: path.join(__dirname, `../../public/js/pages/${script}`) });
}

async function openEditUser(page, user, currentUserId) {
    await openHarness(page, editUserModal, 'Settings.js');
    await page.evaluate(({ target, currentUserId }) => {
        window.endRequests = [];
        window.API = { users: { endSessions: async id => { window.endRequests.push(id); return { success: true }; } } };
        const settings = Object.create(window.SettingsPage.prototype);
        settings.app = { currentUser: { id: currentUserId } };
        settings.users = [target];
        settings.loadUsers = () => {};
        settings.openEditUserModal(target.id);
    }, { target: user, currentUserId });
}

async function collectDialog(page, action, answer) {
    const messages = [];
    page.once('dialog', dialog => {
        messages.push(dialog.message());
        return answer ? dialog.accept() : dialog.dismiss();
    });
    await action();
    await expect.poll(() => messages.length).toBe(1);
    return messages[0];
}

test('administrators can sign out every device of an account after confirming', async ({ page }) => {
    await openEditUser(page, { id: 7, username: 'family-tv', role: 'viewer', oidcId: null, email: null }, 1);
    const button = page.locator('#edit-user-end-sessions');
    await expect(button).toBeVisible();

    const cancelled = await collectDialog(page, () => button.click(), false);
    expect(cancelled).toContain('"family-tv" on every device');
    expect(await page.evaluate(() => window.endRequests)).toEqual([]);

    await collectDialog(page, () => button.click(), true);
    await expect.poll(() => page.evaluate(() => window.endRequests)).toEqual([7]);
    await expect(page.locator('#edit-user-sessions-status')).toHaveText('This account is now signed out on every device.');
    await expect(page.locator('#edit-user-modal')).toHaveClass(/active/);
});

test('administrators signing out their own account are told this browser stays signed in', async ({ page }) => {
    await openEditUser(page, { id: 1, username: 'admin', role: 'admin', oidcId: null, email: null }, 1);
    const message = await collectDialog(page, () => page.locator('#edit-user-end-sessions').click(), true);
    expect(message).toContain('This browser stays signed in.');
    await expect.poll(() => page.evaluate(() => window.endRequests)).toEqual([1]);
    await expect(page.locator('#edit-user-sessions-status')).toHaveText('Every other device of this account is signed out.');
});

test('the account page signs out other devices after confirming', async ({ page }) => {
    await openHarness(page, accountPage, 'Account.js');
    await page.evaluate(() => {
        document.getElementById('page-account').classList.add('active');
        window.endOtherRequests = 0;
        window.API = { account: { endOtherSessions: async () => {
            window.endOtherRequests += 1;
            return { success: true, currentSessionKept: true };
        } } };
        const account = new window.AccountPage({});
        account.bindSessionActions();
        account.bindSessionActions();
    });
    const button = page.locator('#sign-out-other-devices');
    await expect(button).toBeVisible();

    const message = await collectDialog(page, () => button.click(), false);
    expect(message).toContain('This browser stays signed in.');
    expect(await page.evaluate(() => window.endOtherRequests)).toBe(0);

    await collectDialog(page, () => button.click(), true);
    await expect(page.locator('#sessions-message')).toHaveText('Every other device is signed out. This browser is still signed in.');
    expect(await page.evaluate(() => window.endOtherRequests), 'Binding twice must not send two requests.').toBe(1);
    await expect(button).toBeEnabled();
    await expect(button).toHaveText('Sign out other devices');
});
