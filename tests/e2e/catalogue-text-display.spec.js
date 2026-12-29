const path = require('node:path');
const { test, expect } = require('@playwright/test');

// Catalogue, guide, source and account values are shown exactly as text. A
// value written to look like markup must not add elements or attributes in
// any view, whether it appears in element content, an attribute or an image
// address.
const SAMPLE = 'x" data-probe="attribute" onerror="window.displayProbe.push(1)" title="<img src=x data-probe="content" onerror="window.displayProbe.push(2)">&amp;';

const scripts = [
    'htmlEscape.js',
    'basePath.js',
    'icons.js',
    'components/VodDuration.js',
    'components/VodDetails.js',
    'pages/HomePage.js',
    'pages/MoviesPage.js',
    'pages/SeriesPage.js',
    'pages/WatchPage.js',
    'components/EpgGuide.js',
    'components/ChannelList.js',
    'components/SourceManager.js',
    'pages/Settings.js'
];

test.beforeEach(async ({ page }) => {
    await page.route('**/catalogue-text-harness', route => route.fulfill({
        contentType: 'text/html',
        body: `<main id="views"></main>
            <div id="modal"><div class="modal-close"></div><h3 id="modal-title"></h3><div id="modal-body"></div><div id="modal-footer"></div></div>
            <table><tbody id="user-list"></tbody></table>`
    }));
    await page.goto('/catalogue-text-harness');
    await page.evaluate(() => { window.displayProbe = []; });
    for (const file of scripts) {
        await page.addScriptTag({ path: path.join(__dirname, '../../public/js', file) });
    }
});

async function expectShownAsText(page, view) {
    // Give any injected image the chance to fail and run its handler.
    await page.waitForTimeout(300);
    const result = await page.evaluate(() => ({
        probes: document.querySelectorAll('[data-probe]').length,
        handlers: window.displayProbe.length,
        text: document.body.textContent.includes('<img src=x data-probe=')
    }));
    expect(result, view).toEqual({ probes: 0, handlers: 0, text: true });
}

function add(page, html) {
    return page.evaluate(markup => {
        const section = document.createElement('section');
        section.innerHTML = markup;
        document.getElementById('views').appendChild(section);
    }, html);
}

test('Home rows show channel and title values as text', async ({ page }) => {
    const html = await page.evaluate(value => {
        const home = Object.create(HomePage.prototype);
        return [
            home.createChannelTile({ id: value, sourceId: value, tvgLogo: value, name: value }),
            home.createCard({ data: { poster: value, title: value, subtitle: value }, progress: 1, duration: 2, item_id: value, item_type: 'movie', name: value }, 0),
            home.createRecentCard({ data: { poster: value, title: value, subtitle: value }, item_id: value, type: 'series', name: value, stream_icon: value })
        ].join('');
    }, SAMPLE);
    await add(page, html);
    await expectShownAsText(page, 'Home');
});

test('Movies and Series grids and episode lists show values as text', async ({ page }) => {
    await page.evaluate(value => {
        const item = { stream_id: value, series_id: value, sourceId: 1, stream_icon: value, cover: value, name: value, year: value, rating: value };
        for (const Page of [MoviesPage, SeriesPage]) {
            const view = Object.create(Page.prototype);
            Object.assign(view, {
                container: document.getElementById('views').appendChild(document.createElement('div')),
                filteredMovies: [item], filteredSeries: [item], currentBatch: 0, batchSize: 10, favoriteIds: new Set()
            });
            view.renderNextBatch();
        }
    }, SAMPLE);
    await page.evaluate(async value => {
        const info = {
            name: value, o_name: `${value} original`, plot: value, cast: value, director: value, genre: value,
            country: value, releasedate: value, mpaa_rating: value, cover_big: value, backdrop_path: [value],
            imdb_id: value, tmdb_id: value, youtube_trailer: value
        };
        window.API = {
            proxy: {
                xtream: {
                    seriesInfo: async () => ({ info, episodes: { [value]: [{ id: value, container_extension: value, episode_num: value, title: value, duration: value, info: { plot: value, movie_image: value } }] } }),
                    vodInfo: async () => ({ info })
                }
            }
        };
        const views = document.getElementById('views');
        const element = tag => views.appendChild(document.createElement(tag));
        const series = Object.create(SeriesPage.prototype);
        Object.assign(series, {
            container: element('div'), detailsPanel: element('div'), seasonsContainer: element('div'),
            detailsSummary: element('div'), detailsLoadId: 0, favoriteIds: new Set()
        });
        await series.showSeriesDetails({ series_id: value, sourceId: value, name: value, cover: 'img/placeholder.png', plot: value });
        const movies = Object.create(MoviesPage.prototype);
        Object.assign(movies, {
            container: element('div'), detailsPanel: element('div'), detailsSummary: element('div'),
            detailsLoadId: 0, favoriteIds: new Set()
        });
        await movies.showMovieDetails({ stream_id: value, sourceId: value, name: value, stream_icon: value, plot: value, rating: value });
    }, SAMPLE);
    await expectShownAsText(page, 'Movies and Series');
});

test('Watch recommendations and episodes show values as text', async ({ page }) => {
    await page.evaluate(value => {
        const watch = Object.create(WatchPage.prototype);
        const views = document.getElementById('views');
        Object.assign(watch, {
            recommendedGrid: views.appendChild(document.createElement('div')),
            seasonsContainer: views.appendChild(document.createElement('div')),
            seriesInfo: { episodes: { [value]: [{ id: value, container_extension: value, episode_num: value, title: value, duration: value }] } },
            currentSeason: 1,
            currentEpisode: 1
        });
        watch.renderRecommendedGrid([{ stream_id: value, stream_icon: value, cover: value, name: value }], value);
        watch.renderEpisodes();
    }, SAMPLE);
    await expectShownAsText(page, 'Watch');
});

test('TV Guide rows and programme details show values as text', async ({ page }) => {
    await page.evaluate(value => {
        const guide = Object.create(EpgGuide.prototype);
        const now = Date.now();
        Object.assign(guide, {
            filteredChannels: [{ epgChannel: { id: 'guide', icon: value, name: value }, sourceChannel: { id: value, sourceId: value, name: value, tvgLogo: value } }],
            favorites: new Set(),
            startTime: new Date(now - 60 * 60 * 1000),
            endTime: new Date(now + 60 * 60 * 1000),
            pixelsPerMinute: 4,
            rowHeight: 60,
            getProgrammesForChannel: () => [{
                title: value,
                description: value,
                start: new Date(now - 10 * 60 * 1000).toISOString(),
                stop: new Date(now + 10 * 60 * 1000).toISOString()
            }]
        });
        document.getElementById('views').appendChild(guide.createChannelRow(0));
        guide.showProgramDetails({ title: value, description: value, start: new Date(now).toISOString(), stop: new Date(now).toISOString() });
    }, SAMPLE);
    await expectShownAsText(page, 'TV Guide');
});

test('Live TV channel views show values as text', async ({ page }) => {
    await page.evaluate(value => {
        const channel = { id: value, sourceId: value, sourceType: value, streamId: value, url: value, tvgLogo: value, tvgId: value, name: value, groupTitle: value };
        const views = document.getElementById('views');
        const list = Object.create(ChannelList.prototype);
        Object.assign(list, {
            channels: [channel],
            sortedGroups: [value],
            groupedChannels: { [value]: [channel] },
            currentBatch: 0,
            batchSize: 10,
            loader: views.appendChild(document.createElement('div')),
            listContainer: views.appendChild(document.createElement('div')),
            collapsedGroups: new Set(),
            _userExpandedGroups: new Set([value]),
            renderedChannels: [],
            visibleFavorites: new Set(),
            hiddenItems: new Set(),
            showHidden: false,
            liveTvSettings: { layout: 'grouped' }
        });
        list.renderNextBatch();
        list.renderGroupChannels(value, views.appendChild(document.createElement('div')));
        views.appendChild(list.createChannelElement(channel));
        const bounded = document.createElement('div');
        bounded.innerHTML = list._boundedChannelHtml(channel, value);
        views.appendChild(bounded);
        list.showEpgInfo(value, value, value);
    }, SAMPLE);
    await expectShownAsText(page, 'Live TV');

    // Selecting a channel looks it up by identifiers that can contain quotes.
    const selected = await page.evaluate(async value => {
        const channel = { id: value, sourceId: value, sourceType: value, streamId: value, url: value, tvgLogo: value, name: value };
        const list = Object.create(ChannelList.prototype);
        const container = document.createElement('div');
        document.getElementById('views').appendChild(container);
        Object.assign(list, { channels: [channel], container, renderedChannels: [], visibleFavorites: new Set(), liveTvSettings: { layout: 'grouped' } });
        container.innerHTML = list._boundedChannelHtml(channel, value);
        const item = container.querySelector('.channel-item');
        let error = null;
        try { await list.selectChannel({ ...item.dataset }); } catch (caught) { error = caught; }
        return { active: item.classList.contains('active'), selectorError: error instanceof DOMException };
    }, SAMPLE);
    expect(selected).toEqual({ active: true, selectorError: false });
});

test('selector values match identifiers containing quotes, with or without CSS.escape', async ({ page }) => {
    const result = await page.evaluate(value => {
        const element = document.createElement('div');
        element.dataset.probeId = value + '\\ \n';
        document.getElementById('views').appendChild(element);
        const find = () => document.querySelector(`[data-probe-id="${escapeSelectorValue(element.dataset.probeId)}"]`) === element;
        const native = find();
        const original = window.CSS.escape;
        window.CSS.escape = undefined;
        try {
            return { native, fallback: find() };
        } finally {
            window.CSS.escape = original;
        }
    }, SAMPLE);
    expect(result).toEqual({ native: true, fallback: true });
});

test('Source settings show source and catalogue values as text', async ({ page }) => {
    await page.evaluate(value => {
        window.API = { sources: { isVisibleIn: () => true } };
        const views = document.getElementById('views');
        const manager = Object.create(SourceManager.prototype);
        Object.assign(manager, {
            renderInitialSyncState() {},
            loadAccountStatus: async () => {},
            expandedGroups: new Set([value]),
            hiddenSet: new Set(),
            treeData: { sourceId: value }
        });
        manager.renderSourceList(views.appendChild(document.createElement('div')), [{ id: value, name: value, url: value, enabled: true, contentVisibility: {} }], 'xtream');
        const form = views.appendChild(document.createElement('div'));
        form.innerHTML = manager.getSourceForm('xtream', { name: value, url: value, username: value, password: value })
            + manager.getGroupHtml({ id: value, name: value, items: [{ type: value, id: value, name: value }] });
    }, SAMPLE);
    await expectShownAsText(page, 'Sources');
    await expect(page.locator('#source-name')).toHaveValue(SAMPLE);
    await expect(page.locator('#source-username')).toHaveValue(SAMPLE);
});

test('Settings user list shows account values as text and acts on the account ID', async ({ page }) => {
    await page.evaluate(async value => {
        window.deletedUsers = [];
        window.confirmTexts = [];
        window.confirm = text => { window.confirmTexts.push(text); return true; };
        window.API = {
            users: {
                getAll: async () => [{ id: 7, username: value, email: value, role: 'viewer', oidcId: value, twoFactorEnabled: true, totpEnabled: true, passkeyCount: 0, createdAt: value }],
                delete: async id => { window.deletedUsers.push(id); }
            }
        };
        const settings = Object.create(SettingsPage.prototype);
        settings.app = { currentUser: { id: 1 } };
        await settings.loadUsers();
        window.settingsUnderTest = settings;
    }, SAMPLE);
    await expectShownAsText(page, 'Users');
    await expect(page.locator('#user-list button[onclick]')).toHaveCount(0);

    await page.evaluate(() => { window.settingsUnderTest.loadUsers = async () => {}; });
    await page.locator('#user-list [data-user-action="delete"]').click();
    await expect.poll(() => page.evaluate(() => window.deletedUsers)).toEqual([7]);
    expect(await page.evaluate(() => window.confirmTexts)).toEqual([`Are you sure you want to delete user "${SAMPLE}"?`]);
    expect(await page.evaluate(() => window.displayProbe.length)).toBe(0);
});
