const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const publicRoot = path.resolve(__dirname, '../../public');

for (const base of ['', '/nodecast']) {
    test(`Favourites collapse, bulk actions and retained state below ${base || '/'}`, async ({ page }) => {
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
            <input id="channel-search"><select id="source-select"></select>
            <button id="toggle-groups"></button><div id="channel-list"></div><div id="context-menu"></div>` }));
        async function open() {
            await page.goto(`https://favourites.test${base}/favourites-harness`);
            await page.addScriptTag({ content: fs.readFileSync(path.join(publicRoot, 'js/htmlEscape.js'), 'utf8') });
            await page.addScriptTag({ content: fs.readFileSync(path.join(publicRoot, 'js/icons.js'), 'utf8') });
            await page.addScriptTag({ content: fs.readFileSync(path.join(publicRoot, 'js/components/ChannelList.js'), 'utf8') });
            await page.evaluate(() => {
                window.fixture = { loads: [], plays: 0 };
                window.API = { favorites: { add: async () => {}, remove: async () => {} } };
                const first = { id: 'first', sourceId: 1, name: 'First favourite', logo: '', url: 'controlled' };
                const second = { id: 'second', sourceId: 1, name: 'Second favourite', logo: '', url: 'controlled' };
                const ordinary = { id: 'ordinary', sourceId: 1, name: 'Ordinary channel', logo: '' };
                window.list = new ChannelList();
                list.favoriteChannels = [first, second];
                list.visibleFavorites = new Set(['1:first', '1:second']);
                list.boundedGroups = [{ name: 'Ordinary', count: 300000 }];
                list.boundedGroupPages.set('Ordinary', { channels: [ordinary], hasMore: false });
                list.collapsedGroups.add('Ordinary');
                list.currentChannel = first;
                list.loadBoundedGroup = async name => { fixture.loads.push(name); list.renderBounded(); };
                list.onChannelSelect = () => { fixture.plays++; };
                document.getElementById('toggle-groups').onclick = () => list.toggleAllGroups();
                list.renderBounded();
            });
        }
        await open();
        const header = page.locator('.favorites-group');
        const channels = page.locator('.channel-group').filter({ has: header }).locator('.channel-item');
        await expect(channels).toHaveCount(2);
        await header.click();
        await expect(header).toHaveClass(/collapsed/);
        await expect(channels).toHaveCount(0);
        await page.evaluate(() => list.renderBounded());
        await expect(header).toHaveClass(/collapsed/);
        // Adding/removing favourites updates the count without reopening it.
        await page.evaluate(() => list.updateFavoritesGroup({ id: 'third', sourceId: 1, name: 'Third favourite', logo: '' }, true));
        await expect(header.locator('.group-count')).toHaveText('3');
        await expect(channels).toHaveCount(0);
        await page.evaluate(() => list.updateFavoritesGroup({ id: 'third', sourceId: 1 }, false));
        await expect(header.locator('.group-count')).toHaveText('2');
        // The existing browser-level collapsed-group key survives a reload.
        await open();
        await expect(header).toHaveClass(/collapsed/);
        await header.locator('.group-toggle').click();
        await expect(channels).toHaveCount(2);
        expect(await page.evaluate(() => fixture.loads)).toEqual([]);
        await page.locator('.group-header[data-group="Ordinary"]').click();
        await expect(page.locator('.group-header.collapsed')).toHaveCount(0);
        await page.locator('#toggle-groups').click();
        await expect(page.locator('.group-header.collapsed')).toHaveCount(2);
        await expect(page.locator('.channel-item')).toHaveCount(0);
        await page.locator('#toggle-groups').click();
        await expect(page.locator('.group-header.collapsed')).toHaveCount(0);
        await expect(page.locator('.channel-item')).toHaveCount(3);
        expect(await page.evaluate(() => fixture.loads)).toEqual([]);
        expect(await page.evaluate(() => list.currentChannel.id)).toBe('first');
        expect(await page.evaluate(() => fixture.plays)).toBe(0);
        expect(await page.evaluate(() => [...list.visibleFavorites])).toEqual(['1:first', '1:second']);
        // Favourites alone still participates in both bulk actions.
        await page.evaluate(() => { list.boundedGroups = []; list.renderBounded(); });
        await expect(page.locator('#toggle-groups')).toBeEnabled();
        await page.locator('#toggle-groups').click();
        await expect(header).toHaveClass(/collapsed/);
        await page.evaluate(() => {
            for (const channel of [...list.favoriteChannels]) list.updateFavoritesGroup(channel, false);
        });
        await expect(header).toHaveCount(0);
        await expect(page.locator('#toggle-groups')).toBeDisabled();
        await page.evaluate(() => list.updateFavoritesGroup({ id: 'restored', sourceId: 1, name: 'Restored favourite', logo: '' }, true));
        await expect(header).toHaveClass(/collapsed/);
        await page.locator('#toggle-groups').click();
        await expect(channels).toHaveCount(1);
        expect(await page.evaluate(() => fixture.loads)).toEqual([]);
        expect(errors).toEqual([]);
    });
}
