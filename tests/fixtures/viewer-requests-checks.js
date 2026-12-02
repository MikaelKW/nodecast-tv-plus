const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const publicRoot = path.resolve(__dirname, '../../public');

for (const base of ['', '/nodecast']) {
    test(`Viewer volume and administrator polling stay role-aware below ${base || '/'}`, async ({ page }) => {
        const calls = [];
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        // Keep the real page's markup, but load application scripts explicitly
        // below. Parsing the trusted fixture avoids filtering HTML with a regex.
        const index = await page.evaluate(html => {
            const fixtureDocument = new DOMParser().parseFromString(html, 'text/html');
            fixtureDocument.querySelectorAll('script').forEach(script => script.remove());
            return '<!doctype html>' + fixtureDocument.documentElement.outerHTML;
        }, fs.readFileSync(path.join(publicRoot, 'index.html'), 'utf8'));
        await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.pathname === `${base}/js/basePath.js`) {
                return route.fulfill({ contentType: 'application/javascript',
                    body: fs.readFileSync(path.join(publicRoot, 'js/basePath.js'), 'utf8') });
            }
            if (url.pathname === `${base}/api/settings`) {
                calls.push({ path: '/settings', method: route.request().method() });
                return route.fulfill({ json: { rememberVolume: true, lastVolume: 80, defaultVolume: 80 } });
            }
            if (url.pathname === `${base}/api/sources/status`) {
                calls.push({ path: '/status', method: route.request().method() });
                return route.fulfill({ json: [] });
            }
            return route.fulfill({ contentType: 'text/html', body: index });
        });
        async function signIn(role, id) {
            await page.goto(`https://viewer.test${base}/role-harness`);
            await expect(page.locator('script')).toHaveCount(0);
            for (const file of ['basePath.js', 'htmlEscape.js', 'icons.js', 'api.js', 'components/VideoPlayer.js', 'components/SourceManager.js']) {
                if (file === 'basePath.js') await page.addScriptTag({ url: `https://viewer.test${base}/js/${file}` });
                else await page.addScriptTag({ content: fs.readFileSync(path.join(publicRoot, 'js', file), 'utf8') });
            }
            await page.evaluate(({ role, id }) => {
                window.app = { currentUser: { role, id } };
                app.sourceManager = new SourceManager(app);
                app.player = new VideoPlayer(app);
            }, { role, id, base });
            await expect.poll(() => page.evaluate(() => app.player.settingsLoaded)).toBe(true);
            await expect.poll(() => page.evaluate(() => document.getElementById('video-player').volume)).toBe(0.8);
        }
        async function volume(value, muted) {
            await page.evaluate(({ value, muted }) => {
                const video = document.getElementById('video-player');
                video.volume = value;
                video.muted = muted;
                video.dispatchEvent(new Event('volumechange'));
            }, { value, muted });
        }
        await signIn('viewer', 'a');
        await volume(0.34, true);
        await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('nodecast_tv_player_volume:a'))?.lastVolume)).toBe(34);
        await page.clock.install();
        await page.clock.fastForward(10000);
        expect(calls.filter(call => call.path === '/status' || call.method === 'PUT')).toEqual([]);
        // A reload/sign-in reconstructs the real components with the same account.
        await signIn('viewer', 'b');
        await volume(0.57, false);
        await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('nodecast_tv_player_volume:b'))?.lastVolume)).toBe(57);
        // The first account's saved value must not leak to the second account.
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem('nodecast_tv_player_volume:a')).lastVolume)).toBe(34);
        await page.goto(`https://viewer.test${base}/role-harness`);
        await expect(page.locator('script')).toHaveCount(0);
        for (const file of ['basePath.js', 'icons.js', 'api.js', 'components/VideoPlayer.js']) {
            if (file === 'basePath.js') await page.addScriptTag({ url: `https://viewer.test${base}/js/${file}` });
            else await page.addScriptTag({ content: fs.readFileSync(path.join(publicRoot, 'js', file), 'utf8') });
        }
        await page.evaluate(() => {
            window.app = { currentUser: { role: 'viewer', id: 'a' } };
            app.player = new VideoPlayer(app);
        }, base);
        await expect.poll(() => page.evaluate(() => document.getElementById('video-player').volume)).toBe(0.34);
        expect(await page.evaluate(() => document.getElementById('video-player').muted)).toBe(true);
        expect(calls.filter(call => call.path === '/status' || call.method === 'PUT')).toEqual([]);
        await signIn('admin', 'admin');
        await expect.poll(() => calls.filter(call => call.path === '/status').length).toBeGreaterThanOrEqual(1);
        await volume(0.62, false);
        await expect.poll(() => calls.some(call => call.path === '/settings' && call.method === 'PUT')).toBe(true);
        await page.evaluate(() => { app.sourceManager.stopSyncStatusPolling(); app.currentUser = null; });
        const polls = calls.filter(call => call.path === '/status').length;
        await page.clock.fastForward(10000);
        expect(calls.filter(call => call.path === '/status').length).toBe(polls);
        expect(errors).toEqual([]);
    });
}
