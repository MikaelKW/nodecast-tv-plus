const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');

test('the application remains inside its configured reverse-proxy path', async ({ page, request }) => {
    const configuredPathResponse = await request.get('http://127.0.0.1:3210/nodecast/api/version');
    expect(configuredPathResponse.ok()).toBe(true);
    expect((await configuredPathResponse.json()).version).toMatch(/^\d+\.\d+\.\d+$/);

    const trailingSlashResponse = await request.get('http://127.0.0.1:3210/nodecast', {
        maxRedirects: 0
    });
    expect(trailingSlashResponse.status()).toBe(308);
    expect(trailingSlashResponse.headers().location).toBe('/nodecast/');

    const localRequestsOutsideBasePath = [];
    page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin === 'http://127.0.0.1:3212' &&
            url.pathname !== '/nodecast' &&
            !url.pathname.startsWith('/nodecast/')) {
            localRequestsOutsideBasePath.push(url.pathname);
        }
    });

    const password = crypto.randomBytes(24).toString('base64url');
    await page.goto('/nodecast');
    await expect(page).toHaveURL(/\/nodecast\/login\.html$/);
    await expect(page.locator('#setup-message')).toHaveClass(/show/);
    await page.locator('#username').fill('subpath-admin');
    await page.locator('#password').fill(password);
    await page.locator('#confirm-password').fill(password);
    await page.getByRole('button', { name: 'Create Account', exact: true }).click();

    await page.waitForURL(url => url.pathname === '/nodecast/');
    await expect(page).toHaveURL(/\/nodecast\/#mfa-onboarding$/);
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await page.getByRole('button', { name: 'Continue to NodeCast' }).click();
    await expect(page).toHaveURL(/\/nodecast\/#home$/);
    await expect(page.getByText('NodeCast TV Plus', { exact: true }).first()).toBeVisible();
    await expect.poll(() => page.evaluate(() => ({
        basePath: window.NodeCastUrl?.basePath,
        user: window.app?.currentUser?.username
    }))).toEqual({ basePath: '/nodecast', user: 'subpath-admin' });

    // The navbar brand returns to Home without leaving the configured path.
    const brand = page.getByRole('link', { name: 'NodeCast TV Plus – Home' });
    expect(await brand.evaluate(element => element.href)).toBe('http://127.0.0.1:3212/nodecast/#home');
    await page.locator('.nav-link[data-page="movies"]').click();
    await expect(page).toHaveURL(/\/nodecast\/#movies$/);
    await brand.click();
    await expect(page).toHaveURL(/\/nodecast\/#home$/);
    await expect(page.locator('#page-home')).toHaveClass(/active/);
    await expect(page.locator('.nav-link.active')).toHaveAttribute('data-page', 'home');

    const version = await page.evaluate(async () => {
        const response = await fetch(NodeCastUrl.resolve('/api/version'));
        return response.json();
    });
    expect(version.version).toMatch(/^\d+\.\d+\.\d+$/);

    const rewrittenManifest = await page.evaluate(async () => {
        const upstreamUrl = 'http://127.0.0.1:3211/recoverable-hls/playlist.m3u8';
        const sourceResponse = await fetch(NodeCastUrl.resolve('/api/sources'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'm3u',
                name: 'Controlled subpath media origin',
                url: upstreamUrl
            })
        });
        if (!sourceResponse.ok) throw new Error(`Source setup failed: ${sourceResponse.status}`);
        const response = await fetch(NodeCastUrl.resolve(`/api/proxy/stream?url=${encodeURIComponent(upstreamUrl)}`));
        if (!response.ok) throw new Error(`Manifest proxy failed: ${response.status}`);
        return response.text();
    });
    const mediaUrls = rewrittenManifest.split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));
    expect(mediaUrls.length).toBeGreaterThan(0);
    // Playlist URLs are rewritten as root-relative paths that must stay inside
    // the configured reverse-proxy path; the browser resolves them against the
    // manifest URL, so segment requests remain on this origin under /nodecast/.
    expect(mediaUrls.every(url => (
        url.startsWith('/nodecast/api/proxy/stream?url=')
    ))).toBe(true);

    await page.locator('.nav-link[data-page="settings"]').click();
    await expect(page.locator('#page-settings')).toHaveClass(/active/);
    await page.locator('.tab[data-tab="interface"]').click();
    await page.locator('[data-navigation-page="home"]').uncheck();
    await page.locator('#setting-landing-page').selectOption('series');
    await page.getByRole('button', { name: 'Save interface settings' }).click();
    await expect(page.locator('#interface-settings-status')).toHaveText('Interface settings saved.');
    await page.goto('/nodecast/');
    await expect(page).toHaveURL(/\/nodecast\/#series$/);
    await expect(page.locator('#page-series')).toHaveClass(/active/);
    expect(localRequestsOutsideBasePath).toEqual([]);

    await page.locator('.nav-link[data-page="settings"]').click();
    await page.locator('#account-menu-trigger').click();
    await expect(page.locator('#account-menu-popover')).toBeVisible();
    await page.locator('#logout-btn').click();
    await expect(page).toHaveURL(/\/nodecast\/login\.html\?signed_out=1$/);

    expect(localRequestsOutsideBasePath).toEqual([]);
});
