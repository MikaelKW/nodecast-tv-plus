const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const publicRoot = path.resolve(__dirname, '../../public');

async function open(page, base, layout) {
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
        <style>#channel-list{height:160px;overflow:auto}.channel-item{height:40px}</style>
        <button id="home-one">Home first</button><button id="home-two">Home second</button>
        <button id="home-other">Home other source</button><button id="home-missing">Home outside filter</button>
        <input id="channel-search"><select id="source-select"></select>
        <button id="toggle-groups"></button><div id="channel-list"></div><div id="context-menu"></div>` }));
    await page.goto(`https://selection.test${base}/selection-harness`);
    for (const file of ['htmlEscape.js', 'components/ChannelList.js', 'pages/HomePage.js', 'pages/LivePage.js']) {
        await page.addScriptTag({ content: fs.readFileSync(path.join(publicRoot, 'js', file), 'utf8') });
    }
    await page.evaluate(layout => {
        window.Icons = new Proxy({}, { get: () => '' });
        window.NodeCastUrl = { resolve: value => value };
        const channel = (id, sourceId = 1) => ({ id, name: `${sourceId}:${id}`, sourceId,
            sourceType: 'm3u', url: '/controlled', tvgLogo: '' });
        const channels = [channel('one'), channel('two'), channel('three'), channel('one', 2)];
        window.fixture = { loads: 0, plays: [] };
        window.list = new ChannelList();
        list.channels = channels;
        list.liveTvSettings.layout = layout;
        list.favoriteChannels = channels.slice(0, 2);
        list.visibleFavorites = new Set(['1:one', '1:two']);
        list.boundedGroups = [{ name: 'Sports', count: 4 }, { name: 'Other', count: 300000 }];
        list.boundedGroupPages.set('Sports', { channels, hasMore: false });
        list.boundedFlatPage = { channels, hasMore: false };
        list.collapsedGroups.add('Sports');
        list.collapsedGroups.add('Other');
        list.isCatalogueReady = true;
        list.loadBoundedGroup = async () => { fixture.loads++; };
        list.renderBounded();
        window.app = { channelList: list, rememberLastLiveChannel() {}, pages: {},
            player: { settings: { arrowKeysChangeChannel: true }, play: async channel => {
                fixture.plays.push(`${channel.sourceId}:${channel.id}`);
            } } };
        app.pages.live = new LivePage(app);
        app.navigateTo = () => { fixture.navigation = app.pages.live.show(); };
        const home = Object.assign(Object.create(HomePage.prototype), { app });
        for (const [button, record] of [['one', channels[0]], ['two', channels[1]],
            ['other', channels[3]], ['missing', channel('outside')]]) {
            document.getElementById(`home-${button}`).onclick = () => home.playChannel(record);
        }
    }, layout);
}

const selected = page => page.locator('.channel-item.active').evaluateAll(rows =>
    rows.map(row => `${row.dataset.sourceId}:${row.dataset.channelId}`));

for (const base of ['', '/nodecast']) {
    test(`Home selection updates Favourites and expanded groups without redraw below ${base || '/'}`, async ({ page }) => {
        await open(page, base, 'grouped');
        await page.locator('#home-one').click();
        await expect.poll(() => selected(page)).toEqual(['1:one']);
        await expect(page.locator('.group-header[data-group="Sports"]')).toHaveClass(/collapsed/);
        await page.locator('.group-header[data-group="Sports"]').click();
        await expect.poll(() => selected(page)).toEqual(['1:one', '1:one']);
        // Establish a sidebar navigation instance before choosing another Home card.
        await page.locator('.channel-item[data-render-group="Sports"][data-channel-id="one"][data-source-id="1"]').click();
        await page.evaluate(() => {
            fixture.originalRow = list.container.querySelector('[data-render-group="Sports"]');
            list.container.scrollTop = 40;
            fixture.scrollTop = list.container.scrollTop;
        });
        await page.locator('#home-two').click();
        await expect.poll(() => selected(page)).toEqual(['1:two', '1:two']);
        expect(await page.evaluate(() => list.container.contains(fixture.originalRow))).toBe(true);
        expect(await page.evaluate(() => list.container.scrollTop)).toBe(await page.evaluate(() => fixture.scrollTop));
        await expect(page.locator('.group-header[data-group="Other"]')).toHaveClass(/collapsed/);
        expect(await page.evaluate(() => list.currentRenderGroup)).toBe('Sports');
        await page.keyboard.press('ArrowDown');
        await expect.poll(() => page.evaluate(() => fixture.plays.at(-1))).toBe('1:three');
        await expect.poll(() => selected(page)).toEqual(['1:three']);
        await page.locator('#home-other').click();
        await expect.poll(() => selected(page)).toEqual(['2:one']);
        // Hidden/collapsed matches are left closed and highlight when later rendered.
        await page.locator('.favorites-group').click();
        await page.locator('.group-header[data-group="Sports"]').click();
        await page.locator('#home-two').click();
        await expect.poll(() => selected(page)).toEqual([]);
        expect(await page.evaluate(() => list.currentRenderId)).toBe(null);
        await expect(page.locator('.favorites-group')).toHaveClass(/collapsed/);
        await expect(page.locator('.group-header[data-group="Sports"]')).toHaveClass(/collapsed/);
        await page.locator('.group-header[data-group="Sports"]').click();
        await expect.poll(() => selected(page)).toEqual(['1:two']);
        await page.locator('#home-missing').click();
        await expect.poll(() => selected(page)).toEqual([]);
        expect(await page.evaluate(() => list.currentRenderId)).toBe(null);
        expect(await page.evaluate(() => fixture.loads)).toBe(0);
        expect(await page.evaluate(() => [...list.visibleFavorites])).toEqual(['1:one', '1:two']);
    });

    test(`Home selection keeps flat-list navigation and source identity below ${base || '/'}`, async ({ page }) => {
        await open(page, base, 'flat');
        await page.locator('#home-two').click();
        await expect.poll(() => selected(page)).toEqual(['1:two']);
        await page.keyboard.press('ArrowDown');
        await expect.poll(() => page.evaluate(() => fixture.plays.at(-1))).toBe('1:three');
        await page.locator('#home-other').click();
        await expect.poll(() => selected(page)).toEqual(['2:one']);
        await page.locator('#home-one').click();
        await expect.poll(() => selected(page)).toEqual(['1:one']);
        expect(await page.evaluate(() => fixture.loads)).toBe(0);
    });
}
