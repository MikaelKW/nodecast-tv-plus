const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

// Render the shipped Edit User dialog and drive the real Settings page code.
const indexHtml = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const editUserModal = indexHtml.slice(
    indexHtml.indexOf('<div class="modal-overlay" id="edit-user-modal">'),
    indexHtml.indexOf('<!-- JavaScript -->')
);

async function openEditUser(page, user) {
    await page.route('**/edit-user-harness', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head></head><body>${editUserModal}</body></html>`
    }));
    await page.goto('/edit-user-harness');
    await page.addStyleTag({ path: path.join(__dirname, '../../public/css/main.css') });
    await page.addScriptTag({ path: path.join(__dirname, '../../public/js/pages/Settings.js') });
    await page.evaluate(target => {
        window.unlinkRequests = [];
        window.reloads = 0;
        window.API = { users: { unlinkSso: async id => { window.unlinkRequests.push(id); return { unlinked: true }; } } };
        const settings = Object.create(window.SettingsPage.prototype);
        settings.users = [target];
        settings.loadUsers = () => { window.reloads += 1; };
        settings.openEditUserModal(target.id);
    }, user);
}

test('administrators can remove a single sign-on link after confirming', async ({ page }) => {
    await openEditUser(page, { id: 7, username: 'sso-person', role: 'admin', oidcId: 'subject-7', email: 'person@example.test' });
    const unlink = page.locator('#edit-user-unlink-sso');
    await expect(unlink).toBeVisible();

    const messages = [];
    page.once('dialog', dialog => { messages.push(dialog.message()); dialog.dismiss(); });
    await unlink.click();
    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0]).toContain('sso-person');
    expect(messages[0]).toContain('person@example.test');
    expect(await page.evaluate(() => window.unlinkRequests)).toEqual([]);
    await expect(page.locator('#edit-user-modal')).toHaveClass(/active/);

    page.once('dialog', dialog => dialog.accept());
    await unlink.click();
    await expect.poll(() => page.evaluate(() => window.unlinkRequests)).toEqual([7]);
    await expect(page.locator('#edit-user-modal')).not.toHaveClass(/active/);
    expect(await page.evaluate(() => window.reloads)).toBe(1);
});

test('the unlink action is hidden for accounts without single sign-on', async ({ page }) => {
    await openEditUser(page, { id: 8, username: 'local-person', role: 'viewer', oidcId: null, email: null });
    await expect(page.locator('#edit-user-modal')).toHaveClass(/active/);
    await expect(page.locator('#edit-user-unlink-sso')).toBeHidden();
});
