const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

const publicRoot = path.resolve(__dirname, '../../public');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const components = ['ChannelList.js', 'EpgGuide.js'];

test('channel logo templates do not send the page address', () => {
    for (const file of components) {
        const source = fs.readFileSync(path.join(publicRoot, 'js/components', file), 'utf8');
        const logos = source.match(/<img class="(?:epg-)?channel-logo"[^>]*>/g) || [];
        expect(logos.length, file).toBeGreaterThan(0);
        for (const tag of logos) expect(tag, file).toContain('referrerpolicy="no-referrer"');
    }
});

// Some logo hosts (i.imgur.com) answer 403 when the referrer is http://127.0.0.1:<port>/.
test('sidebar and guide logos load from hosts that reject the page referrer', async ({ page }) => {
    const logoRequests = [];
    await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === 'https://logos.test') {
            const referer = (await request.allHeaders()).referer || null;
            logoRequests.push({ path: url.pathname, referer });
            return referer
                ? route.fulfill({ status: 403, body: '' })
                : route.fulfill({ contentType: 'image/png', body: png });
        }
        if (url.pathname.startsWith('/img/')) return route.fulfill({ contentType: 'image/png', body: png });
        return route.fulfill({ contentType: 'text/html', body: `
            <input id="channel-search"><select id="source-select"></select>
            <button id="toggle-groups"></button><div id="channel-list"></div><div id="context-menu"></div>
            <div id="epg-grid"></div>` });
    });
    await page.goto('http://127.0.0.1:3210/channel-logos-harness');
    for (const file of ['htmlEscape.js', ...components.map(file => `components/${file}`)]) {
        await page.addScriptTag({ content: fs.readFileSync(path.join(publicRoot, 'js', file), 'utf8') });
    }
    await page.evaluate(() => {
        window.Icons = new Proxy({}, { get: () => '' });
        window.NodeCastUrl = { resolve: value => value };
        const channel = (id, groupTitle) => ({ id, name: id, sourceId: 1, sourceType: 'm3u',
            url: '/controlled', groupTitle, tvgLogo: `https://logos.test/${id}.png` });
        const channels = [channel('favourite', 'Sports'), channel('grouped', 'Sports')];
        const list = new ChannelList();
        list.channels = channels;
        list.favoriteChannels = channels.slice(0, 1);
        list.visibleFavorites = new Set(['1:favourite']);
        list.boundedGroups = [{ name: 'Sports', count: 2 }];
        list.boundedGroupPages.set('Sports', { channels, hasMore: false });
        list.isCatalogueReady = true;
        list.renderBounded();

        const guide = Object.assign(Object.create(EpgGuide.prototype), {
            favorites: new Set(), rowHeight: 60, startTime: new Date(), endTime: new Date(),
            filteredChannels: [{ epgChannel: null, sourceChannel: channel('guide', 'Sports') }]
        });
        document.getElementById('epg-grid').appendChild(guide.createChannelRow(0));
    });

    const logos = page.locator('#channel-list img.channel-logo, #epg-grid img.epg-channel-logo');
    // Favourites row, both Sports rows and the guide row.
    await expect(logos).toHaveCount(4);
    await expect.poll(() => logos.evaluateAll(images => [...new Set(images.map(image =>
        `${image.referrerPolicy} ${image.complete && image.naturalWidth > 0} ${image.getAttribute('src')}`))].sort()
    )).toEqual([
        'no-referrer true https://logos.test/favourite.png',
        'no-referrer true https://logos.test/grouped.png',
        'no-referrer true https://logos.test/guide.png'
    ]);
    expect(logoRequests.length).toBeGreaterThan(0);
    expect(logoRequests.filter(request => request.referer)).toEqual([]);
});
