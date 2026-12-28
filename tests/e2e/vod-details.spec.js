const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

const publicDir = path.join(__dirname, '../../public');

// Use the real Movies and Series markup so the harness follows index.html.
function pageMarkup() {
    const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    const start = html.indexOf('<!-- Movies Page -->');
    const end = html.indexOf('<!-- Settings Page -->');
    if (start < 0 || end < 0) throw new Error('Movies/Series markup not found in index.html');
    return html.slice(start, end);
}

const HOSTILE = '<img src=x onerror="window.__injected=1">';

async function openHarness(page) {
    await page.route('**/vod-details-harness', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
            <body><div id="app"><main class="main-content" style="height:100vh">${pageMarkup()}</main></div></body></html>`
    }));
    await page.goto('/vod-details-harness');
    await page.addStyleTag({ path: path.join(publicDir, 'css/main.css') });
    await page.evaluate(() => {
        const harness = window.harness = {
            plays: [],
            streamRequests: [],
            vodInfoRequests: [],
            vodInfoDelay: {},
            vodInfoFailure: false,
            vodInfoEmpty: false,
            extraMovies: 0,
            favorites: [],
            documentKeys: []
        };
        // Stand-in for the global player shortcuts, which listen on document.
        document.addEventListener('keydown', event => harness.documentKeys.push(event.key));

        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const movies = [
            { num: 1, name: 'The Chronicles of Riddick (2004)', stream_id: 41877, stream_icon: '', rating: 6.5, rating_5based: 3.3, category_id: '1', container_extension: 'mkv' },
            { num: 2, name: 'Second Movie', stream_id: 500, stream_icon: '', rating: 0, rating_5based: 0, category_id: '1', container_extension: 'mp4' }
        ];
        const vodInfo = {
            41877: {
                info: {
                    name: 'The Chronicles of Riddick',
                    plot: 'Escaped convict Riddick is caught between opposing forces.',
                    cast: 'Vin Diesel, Thandie Newton',
                    director: 'David Twohy',
                    genre: 'Action, Science Fiction',
                    releasedate: '2004-06-11',
                    duration_secs: 8046,
                    rating: 6.5,
                    country: 'United States of America',
                    tmdb_id: 2789,
                    youtube_trailer: 'cSqQxoT3wMQ',
                    backdrop_path: ['https://image.example.test/riddick-backdrop.jpg']
                },
                movie_data: { stream_id: 41877, container_extension: 'mkv' }
            },
            500: { info: { name: 'Second Movie', plot: 'The second plot.' }, movie_data: { stream_id: 500 } }
        };
        const series = [{
            num: 1,
            name: 'Controlled Series',
            series_id: 17,
            cover: '',
            plot: 'A controlled series plot.',
            cast: 'Walker Boone',
            genre: 'Family, Animation',
            releaseDate: '1990-09-08',
            rating: '8',
            episode_run_time: '11',
            category_id: '2'
        }];

        window.API = {
            sources: {
                getAll: async () => [{ id: 1, type: 'xtream', enabled: true, name: 'Harness source' }],
                isVisibleIn: () => true
            },
            channels: { getHidden: async () => [] },
            favorites: {
                getAll: async () => [],
                add: async (sourceId, itemId, type) => { harness.favorites.push(['add', sourceId, itemId, type]); },
                remove: async (sourceId, itemId, type) => { harness.favorites.push(['remove', sourceId, itemId, type]); }
            },
            proxy: {
                xtream: {
                    vodCategories: async () => [{ category_id: '1', category_name: 'Movies' }],
                    vodStreams: async () => [
                        ...movies.map(movie => ({ ...movie })),
                        ...Array.from({ length: harness.extraMovies }, (_, index) => ({
                            num: index + 3, name: `Filler Movie ${index + 1}`, stream_id: 10000 + index,
                            stream_icon: '', category_id: '1', container_extension: 'mp4'
                        }))
                    ],
                    vodInfo: async (sourceId, vodId) => {
                        harness.vodInfoRequests.push([sourceId, vodId]);
                        if (harness.vodInfoDelay[vodId]) await wait(harness.vodInfoDelay[vodId]);
                        if (harness.vodInfoFailure) throw new Error('Upstream error');
                        if (harness.vodInfoEmpty) return { info: [], movie_data: [] };
                        return vodInfo[vodId] || { info: [], movie_data: [] };
                    },
                    seriesCategories: async () => [{ category_id: '2', category_name: 'Series' }],
                    series: async () => series.map(item => ({ ...item })),
                    seriesInfo: async () => ({
                        info: { name: 'Controlled Series', genre: 'Family, Animation', episode_run_time: '11' },
                        episodes: {
                            1: [
                                { id: '1701', episode_num: 1, title: 'Episode One', duration: '00:11:05', container_extension: 'mkv' },
                                { id: '1702', episode_num: 2, title: window.harnessHostile, duration: '00:11:05', container_extension: 'mkv' }
                            ],
                            2: [
                                { id: '1801', episode_num: 1, title: 'Season Two Opener', container_extension: 'mkv',
                                    info: { plot: 'The second season begins.', duration_secs: 1500, movie_image: 'javascript:alert(1)' } }
                            ]
                        }
                    }),
                    getStreamUrl: async (sourceId, streamId, type, container) => {
                        harness.streamRequests.push([sourceId, streamId, type, container]);
                        return { url: `https://stream.example.test/${type}/${streamId}.${container}` };
                    }
                }
            }
        };

        window.app = {
            pages: {
                watch: {
                    content: null,
                    play(content, url) {
                        this.content = content;
                        harness.plays.push({ content, url });
                    }
                }
            },
            navigateTo: () => {}
        };
    });
    await page.evaluate(hostile => { window.harnessHostile = hostile; }, HOSTILE);
    for (const script of ['js/htmlEscape.js', 'js/basePath.js', 'js/icons.js', 'js/components/VodDuration.js', 'js/components/VodDetails.js',
        'js/pages/MoviesPage.js', 'js/pages/SeriesPage.js']) {
        await page.addScriptTag({ path: path.join(publicDir, script) });
    }
}

async function showMovies(page, cards = 2, { exact = true } = {}) {
    await page.evaluate(async () => {
        document.getElementById('page-movies').classList.add('page', 'active');
        window.moviesPage = new MoviesPage(window.app);
        await window.moviesPage.show();
    });
    if (exact) await expect(page.locator('.movie-card')).toHaveCount(cards);
    else await expect.poll(() => page.locator('.movie-card').count()).toBeGreaterThanOrEqual(cards);
}

async function showSeries(page) {
    await page.evaluate(async () => {
        document.getElementById('page-movies').classList.remove('active');
        document.getElementById('page-series').classList.add('page', 'active');
        window.seriesPage = new SeriesPage(window.app);
        await window.seriesPage.show();
    });
    await expect(page.locator('.series-card')).toHaveCount(1);
}

test.beforeEach(async ({ page }) => {
    await openHarness(page);
});

test('clicking a movie opens its details instead of starting playback', async ({ page }) => {
    await showMovies(page);
    await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();

    const details = page.locator('#movie-details');
    await expect(details).toBeVisible();
    await expect(details).toHaveAttribute('aria-hidden', 'false');
    await expect(page.locator('#movies-grid')).toBeHidden();
    // The title stays as the provider lists it, as on the grid card.
    await expect(page.locator('#movie-details-title')).toHaveText('The Chronicles of Riddick (2004)');
    await expect(page.locator('#movie-details .vod-fact-year')).toHaveText('2004');
    await expect(page.locator('#movie-details .vod-fact-runtime')).toHaveText('2h 14m');
    await expect(page.locator('#movie-details .vod-fact-rating')).toContainText('6.5/10');
    await expect(page.locator('#movie-details .vod-genre')).toHaveText(['Action', 'Science Fiction']);
    await expect(page.locator('#movie-details-plot')).toHaveText('Escaped convict Riddick is caught between opposing forces.');
    await expect(page.locator('#movie-details .vod-plot-more'), 'a short plot needs no toggle').toBeHidden();
    await expect(page.locator('#movie-details .vod-credit')).toHaveText([
        'DirectorDavid Twohy',
        'CastVin Diesel, Thandie Newton',
        'CountryUnited States of America'
    ]);

    // Without an IMDb ID the link is a search, and says so.
    const imdb = page.locator('#movie-details .vod-link-imdb');
    await expect(imdb).toHaveText('Search IMDb');
    await expect(imdb).toHaveAttribute('href', 'https://www.imdb.com/find/?q=The%20Chronicles%20of%20Riddick%202004&s=tt&ttype=ft');
    await expect(imdb).toHaveAttribute('target', '_blank');
    await expect(imdb).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(page.locator('#movie-details .vod-link')).toHaveText(['Search IMDb', 'Trailer']);
    await expect(page.locator('#movie-details .vod-link-trailer')).toHaveAttribute('href', 'https://www.youtube.com/watch?v=cSqQxoT3wMQ');

    // Nothing has been requested for playback yet.
    expect(await page.evaluate(() => harness.streamRequests.length)).toBe(0);
    expect(await page.evaluate(() => harness.plays.length)).toBe(0);

    await page.locator('#movie-details .vod-play-btn').click();
    await expect.poll(() => page.evaluate(() => harness.plays.length)).toBe(1);
    const played = await page.evaluate(() => harness.plays[0]);
    expect(played.url).toBe('https://stream.example.test/movie/41877.mkv');
    expect(played.content).toMatchObject({
        type: 'movie',
        id: 41877,
        sourceId: 1,
        description: 'Escaped convict Riddick is caught between opposing forces.',
        year: '2004',
        duration: 8046,
        containerExtension: 'mkv'
    });

    // Returning from playback of this movie keeps its details open...
    await page.evaluate(() => window.moviesPage.show());
    await expect(details).toBeVisible();
    // ...while arriving after other playback starts at the grid.
    await page.evaluate(() => { window.app.pages.watch.content = { type: 'movie', id: 999, sourceId: 1 }; });
    await page.evaluate(() => window.moviesPage.show());
    await expect(details).toBeHidden();
    await expect(page.locator('#movies-grid')).toBeVisible();
});

test('movie details work with the keyboard and keep keys from the player shortcuts', async ({ page }) => {
    await showMovies(page);
    const card = page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' });
    await card.focus();
    await page.keyboard.press('Enter');

    const play = page.locator('#movie-details .vod-play-btn');
    await expect(play).toBeFocused();
    await expect(page.locator('#movie-details .vod-fact-runtime')).toHaveText('2h 14m');
    await expect(play).toBeFocused();

    await page.evaluate(() => { harness.documentKeys = []; });
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => harness.plays.length)).toBe(1);
    expect(await page.evaluate(() => harness.documentKeys)).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(page.locator('#movie-details')).toBeHidden();
    await expect(card).toBeFocused();

    // Space opens the details too, and the back button returns focus.
    await page.keyboard.press(' ');
    await expect(page.locator('#movie-details')).toBeVisible();
    await page.locator('#movie-details .movie-back-btn').click();
    await expect(page.locator('#movie-details')).toBeHidden();
    await expect(card).toBeFocused();
});

test('favorites stay in sync between the details view and the grid', async ({ page }) => {
    await showMovies(page);
    const card = page.locator('.movie-card', { hasText: 'Second Movie' });
    await card.click();
    const favorite = page.locator('#movie-details .vod-favorite-btn');
    await expect(favorite).toHaveAttribute('aria-pressed', 'false');
    await favorite.click();
    await expect(favorite).toHaveAttribute('aria-pressed', 'true');
    await expect(favorite).toHaveText('In Favorites');
    await expect(card.locator('.favorite-btn')).toHaveClass(/active/);
    expect(await page.evaluate(() => harness.favorites)).toEqual([['add', 1, 500, 'movie']]);
});

test('provider failures and slow responses never replace the wrong details', async ({ page }) => {
    await showMovies(page);

    // A slow response for the first movie must not overwrite the second.
    await page.evaluate(() => { harness.vodInfoDelay[41877] = 500; });
    await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();
    await expect(page.locator('#movie-details .vod-details-status')).toHaveText('Loading details\u2026');
    await page.locator('#movie-details .movie-back-btn').click();
    await page.locator('.movie-card', { hasText: 'Second Movie' }).click();
    await expect(page.locator('#movie-details-plot')).toHaveText('The second plot.');
    await page.waitForTimeout(700);
    await expect(page.locator('#movie-details-title')).toHaveText('Second Movie');
    await expect(page.locator('#movie-details-plot')).toHaveText('The second plot.');

    // Without provider details the catalogue data and Play remain available.
    await page.locator('#movie-details .movie-back-btn').click();
    await page.evaluate(() => { harness.vodInfoFailure = true; });
    await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();
    await expect(page.locator('#movie-details .vod-details-status')).toHaveText('More details are not available from the provider right now.');
    await expect(page.locator('#movie-details-title')).toHaveText('The Chronicles of Riddick (2004)');
    await expect(page.locator('#movie-details .vod-fact-rating')).toContainText('6.5/10');
    await expect(page.locator('#movie-details .vod-link-imdb')).toHaveAttribute('href', /q=The%20Chronicles%20of%20Riddick%20\(2004\)/);
    await page.locator('#movie-details .vod-play-btn').click();
    await expect.poll(() => page.evaluate(() => harness.plays.length)).toBe(1);
});

test('Play works while the provider is still answering', async ({ page }) => {
    await showMovies(page);
    await page.evaluate(() => { harness.vodInfoDelay[41877] = 1500; });
    await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();
    await expect(page.locator('#movie-details .vod-details-status')).toHaveText('Loading details\u2026');
    await expect(page.locator('#movie-details-title')).toHaveText('The Chronicles of Riddick (2004)');
    await page.locator('#movie-details .vod-play-btn').click();
    await expect.poll(() => page.evaluate(() => harness.plays.length)).toBe(1);
    expect(await page.evaluate(() => harness.plays[0].url)).toBe('https://stream.example.test/movie/41877.mkv');
});

test('an empty provider answer shows a short notice and keeps Play', async ({ page }) => {
    await showMovies(page);
    await page.evaluate(() => { harness.vodInfoEmpty = true; });
    await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();
    const status = page.locator('#movie-details .vod-details-status');
    await expect(status).toHaveText('The provider has no extra details for this movie.');
    await expect(status).toHaveAttribute('role', 'status');
    await expect(page.locator('#movie-details-title')).toHaveText('The Chronicles of Riddick (2004)');
    await expect(page.locator('#movie-details .vod-fact-rating')).toContainText('6.5/10');
    await expect(page.locator('#movie-details .vod-play-btn')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => harness.plays.length)).toBe(1);

    // A provider answer with details shows no notice.
    await page.evaluate(() => { harness.vodInfoEmpty = false; });
    await page.keyboard.press('Escape');
    await page.locator('.movie-card', { hasText: 'Second Movie' }).click();
    await expect(page.locator('#movie-details-plot')).toHaveText('The second plot.');
    await expect(status).toBeHidden();
});

test('an exact IMDb ID opens the title page', async ({ page }) => {
    await page.evaluate(() => {
        const original = API.proxy.xtream.vodInfo;
        API.proxy.xtream.vodInfo = async (...args) => {
            const result = await original(...args);
            return { ...result, info: { ...result.info, imdb_id: 'tt0296572' } };
        };
    });
    await showMovies(page);
    await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();
    const imdb = page.locator('#movie-details .vod-link-imdb');
    await expect(imdb).toHaveText('IMDb');
    await expect(imdb).toHaveAttribute('href', 'https://www.imdb.com/title/tt0296572/');
    await expect(imdb).toHaveAttribute('aria-label', 'Open The Chronicles of Riddick (2004) on IMDb (opens in a new tab)');
});

test('provider text is rendered as text in the details view', async ({ page }) => {
    await page.evaluate(hostile => {
        const list = API.proxy.xtream.vodStreams;
        API.proxy.xtream.vodStreams = async () => (await list()).map(movie => (
            movie.stream_id === 500 ? { ...movie, name: hostile } : movie
        ));
        const original = API.proxy.xtream.vodInfo;
        API.proxy.xtream.vodInfo = async (...args) => {
            const result = await original(...args);
            return { ...result, info: { ...result.info, name: hostile, o_name: `${hostile} original`, plot: hostile, cast: hostile, genre: hostile } };
        };
    }, HOSTILE);
    await showMovies(page);
    await page.locator('.movie-card', { hasText: HOSTILE }).click();
    await expect(page.locator('#movie-details-title')).toHaveText(HOSTILE);
    await expect(page.locator('#movie-details-plot')).toHaveText(HOSTILE);
    expect(await page.locator('#movie-details-summary img').evaluateAll(images =>
        images.filter(image => !image.classList.contains('vod-details-poster')).length)).toBe(0);
    expect(await page.evaluate(() => window.__injected)).toBeUndefined();
});

test('the title stays exactly as listed, with prefixes and symbols', async ({ page }) => {
    const listed = 'EN\u2503 Blue Planet III (2026)';
    await page.evaluate(name => {
        const list = API.proxy.xtream.vodStreams;
        API.proxy.xtream.vodStreams = async () => (await list()).map(movie => (
            movie.stream_id === 500 ? { ...movie, name } : movie
        ));
    }, listed);
    await showMovies(page);
    await page.locator('.movie-card', { hasText: 'Blue Planet' }).click();
    await expect(page.locator('#movie-details-plot')).toHaveText('The second plot.');
    expect(await page.locator('#movie-details-title').evaluate(el => el.textContent)).toBe(listed);
});

test('artwork the image proxy refuses falls back to the catalogue poster', async ({ page }) => {
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    await page.route('**/api/proxy/image?**', route => (
        route.request().url().includes('catalogue-poster')
            ? route.fulfill({ contentType: 'image/png', body: pixel })
            : route.fulfill({ status: 403, body: 'Media target is not authorized' })
    ));
    await page.evaluate(() => {
        const list = API.proxy.xtream.vodStreams;
        API.proxy.xtream.vodStreams = async () => (await list()).map(movie => ({
            ...movie, stream_icon: 'https://image.example.test/catalogue-poster.png'
        }));
        const original = API.proxy.xtream.vodInfo;
        API.proxy.xtream.vodInfo = async (...args) => {
            const result = await original(...args);
            return { ...result, info: { ...result.info, cover_big: 'https://elsewhere.example.test/large.jpg' } };
        };
    });
    await showMovies(page);
    await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();
    await expect(page.locator('#movie-details .vod-fact-runtime')).toHaveText('2h 14m');
    const loaded = selector => page.locator(selector).evaluate(image => (
        image.src.includes('catalogue-poster') && image.complete && image.naturalWidth > 0
    ));
    await expect.poll(() => loaded('#movie-details-poster')).toBe(true);
    await expect.poll(() => loaded('#movie-details .vod-hero-backdrop')).toBe(true);
    await expect(page.locator('#movie-details .vod-hero')).toHaveClass(/no-backdrop/);

    // Playback keeps the poster the application can load.
    await page.locator('#movie-details .vod-play-btn').click();
    await expect.poll(() => page.evaluate(() => harness.plays[0]?.content.poster))
        .toBe('https://image.example.test/catalogue-poster.png');
});

test('series details show metadata, keyboard-operable seasons and a play action', async ({ page }) => {
    await showSeries(page);
    const card = page.locator('.series-card', { hasText: 'Controlled Series' });
    await card.focus();
    await page.keyboard.press('Enter');

    await expect(page.locator('#series-details')).toBeVisible();
    await expect(page.locator('#series-title')).toHaveText('Controlled Series');
    await expect(page.locator('#series-plot')).toHaveText('A controlled series plot.');
    await expect(page.locator('#series-details .vod-fact-runtime')).toHaveText('11 min per episode');
    await expect(page.locator('#series-details .vod-genre')).toHaveText(['Family', 'Animation']);
    await expect(page.locator('#series-details .vod-link-imdb')).toHaveAttribute('href',
        'https://www.imdb.com/find/?q=Controlled%20Series%201990&s=tt&ttype=tv');
    await expect(page.locator('.episode-item')).toHaveCount(3);
    await expect(page.locator('.episode-item:visible')).toHaveCount(2);
    await expect(page.locator('.episode-item').nth(1).locator('.episode-title')).toHaveText(HOSTILE);
    expect(await page.evaluate(() => window.__injected)).toBeUndefined();

    // Seasons are tabs: arrow keys move between them and show their episodes.
    const tabs = page.locator('.season-tab');
    await expect(tabs).toHaveCount(2);
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(0).locator('.season-name')).toHaveText('Season 1');
    await tabs.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(0)).toHaveAttribute('tabindex', '-1');
    const seasonTwo = page.locator('.episode-item:visible');
    await expect(seasonTwo).toHaveCount(1);
    await expect(seasonTwo.locator('.episode-number')).toHaveText('S2 E1');
    await expect(seasonTwo.locator('.episode-plot')).toHaveText('The second season begins.');
    await expect(seasonTwo.locator('.episode-duration')).toHaveText('25 min');
    expect(await seasonTwo.locator('img').count(), 'unsafe episode images fall back to the series art').toBeLessThanOrEqual(1);
    expect(await seasonTwo.locator('img').evaluateAll(images => images.map(image => image.getAttribute('src'))))
        .not.toContainEqual(expect.stringContaining('javascript:'));
    await page.keyboard.press('Home');
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');

    const play = page.locator('#series-details .vod-play-btn');
    await expect(play).toHaveText('Play S1 E1');
    await play.click();
    await expect.poll(() => page.evaluate(() => harness.plays.length)).toBe(1);
    const played = await page.evaluate(() => harness.plays[0].content);
    expect(played).toMatchObject({ type: 'series', id: '1701', seriesId: 17, currentSeason: '1', currentEpisode: '1' });

    // Returning from an episode of this series keeps the details open.
    await page.evaluate(() => window.seriesPage.show());
    await expect(page.locator('#series-details')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('#series-details')).toBeHidden();
    await expect(card).toBeFocused();
});

test.describe('narrow screens', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

    test('movie details fit a phone screen without horizontal scrolling', async ({ page }) => {
        await showMovies(page);
        await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).tap();
        await expect(page.locator('#movie-details .vod-fact-runtime')).toHaveText('2h 14m');
        const layout = await page.evaluate(() => {
            const panel = document.getElementById('movie-details');
            const poster = panel.querySelector('.vod-details-poster').getBoundingClientRect();
            const title = panel.querySelector('.vod-details-title').getBoundingClientRect();
            const play = panel.querySelector('.vod-play-btn').getBoundingClientRect();
            return {
                overflow: panel.scrollWidth - panel.clientWidth,
                stacked: title.top >= poster.bottom,
                playVisible: play.width > 0 && play.right <= window.innerWidth
            };
        });
        expect(layout.overflow).toBeLessThanOrEqual(0);
        expect(layout.stacked).toBe(true);
        expect(layout.playVisible).toBe(true);
    });
});

test('Back returns to the same place in the grid', async ({ page }) => {
    await page.evaluate(() => { harness.extraMovies = 70; });
    await page.setViewportSize({ width: 1280, height: 720 });
    // Further batches may load at once while cards are still short.
    await showMovies(page, 24, { exact: false });
    const grid = page.locator('#movies-grid');
    // Scroll far enough that further batches load, then pick a card below the fold.
    for (let i = 0; i < 4; i += 1) {
        await grid.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await page.waitForTimeout(150);
    }
    await expect.poll(() => page.locator('.movie-card').count()).toBeGreaterThan(48);
    const card = page.locator('.movie-card', { hasText: 'Filler Movie 40' });
    await card.scrollIntoViewIfNeeded();
    const before = await grid.evaluate(el => el.scrollTop);
    expect(before).toBeGreaterThan(500);

    await card.click();
    await expect(page.locator('#movie-details')).toBeVisible();
    await expect(grid).toBeHidden();
    await page.locator('#movie-details .movie-back-btn').click();
    await expect(grid).toBeVisible();
    expect(await grid.evaluate(el => el.scrollTop)).toBe(before);
    await expect(card).toBeFocused();
    await expect(card).toBeInViewport();

    // The same holds after playback and with Escape.
    await card.press('Enter');
    await page.locator('#movie-details .vod-play-btn').click();
    await expect.poll(() => page.evaluate(() => harness.plays.length)).toBe(1);
    await page.evaluate(() => window.moviesPage.show());
    await expect(page.locator('#movie-details')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(grid).toBeVisible();
    expect(await grid.evaluate(el => el.scrollTop)).toBe(before);
    await expect(card).toBeFocused();
});

test('Back returns to the same place in the series grid', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => {
        const original = API.proxy.xtream.series;
        API.proxy.xtream.series = async (...args) => {
            const list = await original(...args);
            return [...list, ...Array.from({ length: 23 }, (_, index) => ({
                num: index + 2, name: `Filler Series ${index + 1}`, series_id: 9000 + index, cover: '', category_id: '2'
            }))];
        };
    });
    await page.evaluate(async () => {
        document.getElementById('page-series').classList.add('page', 'active');
        window.seriesPage = new SeriesPage(window.app);
        await window.seriesPage.show();
    });
    const grid = page.locator('#series-grid');
    const card = page.locator('.series-card', { hasText: 'Filler Series 22' });
    await card.scrollIntoViewIfNeeded();
    const before = await grid.evaluate(el => el.scrollTop);
    expect(before).toBeGreaterThan(200);
    await card.click();
    await expect(page.locator('#series-details')).toBeVisible();
    await page.locator('#series-details .series-back-btn').click();
    await expect(grid).toBeVisible();
    expect(await grid.evaluate(el => el.scrollTop)).toBe(before);
    await expect(card).toBeFocused();
});

test('the plot is clamped with a More toggle', async ({ page }) => {
    await page.evaluate(() => {
        const original = API.proxy.xtream.vodInfo;
        API.proxy.xtream.vodInfo = async (...args) => {
            const result = await original(...args);
            return { ...result, info: { ...result.info, plot: 'A long plot sentence. '.repeat(60) } };
        };
    });
    await showMovies(page);
    await page.locator('.movie-card', { hasText: 'Second Movie' }).click();
    const more = page.locator('#movie-details .vod-plot-more');
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#movie-details-plot')).toHaveClass(/is-clamped/);
    const clamped = await page.locator('#movie-details-plot').evaluate(el => el.clientHeight);
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(more).toHaveText('Less');
    expect(await page.locator('#movie-details-plot').evaluate(el => el.clientHeight)).toBeGreaterThan(clamped);
    expect(await page.evaluate(() => VodDetails.trackedPlotCount())).toBe(1);

    // Closing the panel releases its plot toggle...
    await page.locator('#movie-details .movie-back-btn').click();
    expect(await page.evaluate(() => VodDetails.trackedPlotCount())).toBe(0);

    // ...and replacing it keeps only the toggle that is shown.
    await page.locator('.movie-card', { hasText: 'Second Movie' }).click();
    await expect(page.locator('#movie-details-plot')).toContainText('A long plot sentence.');
    expect(await page.evaluate(() => VodDetails.trackedPlotCount())).toBe(1);
    await page.locator('#movie-details .movie-back-btn').click();
    await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();
    await expect(page.locator('#movie-details .vod-fact-runtime')).toHaveText('2h 14m');
    expect(await page.evaluate(() => VodDetails.trackedPlotCount())).toBe(1);
    await expect(page.locator('#movie-details .vod-plot-more')).toHaveAttribute('aria-expanded', 'false');

    // The series panel releases its toggle when it closes too.
    await page.keyboard.press('Escape');
    await showSeries(page);
    await page.locator('.series-card', { hasText: 'Controlled Series' }).click();
    await expect(page.locator('#series-details .vod-play-btn')).toHaveText('Play S1 E1');
    expect(await page.evaluate(() => VodDetails.trackedPlotCount())).toBe(1);
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => VodDetails.trackedPlotCount())).toBe(0);
});

for (const width of [320, 768, 1280, 1920, 2560]) {
    test(`details hero scales without horizontal overflow at ${width}px`, async ({ page }) => {
        const height = width <= 400 ? 740 : (width >= 1920 ? 1080 : 900);
        await page.setViewportSize({ width, height });
        await showMovies(page);
        await page.locator('.movie-card', { hasText: 'The Chronicles of Riddick' }).click();
        await expect(page.locator('#movie-details .vod-fact-runtime')).toHaveText('2h 14m');
        const layout = await page.evaluate(() => {
            const panel = document.getElementById('movie-details');
            const hero = panel.querySelector('.vod-hero').getBoundingClientRect();
            const title = panel.querySelector('.vod-details-title').getBoundingClientRect();
            const play = panel.querySelector('.vod-play-btn').getBoundingClientRect();
            return {
                pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
                panelOverflow: panel.scrollWidth - panel.clientWidth,
                heroHeight: hero.height,
                heroWidth: hero.width,
                panelWidth: panel.clientWidth,
                titleRight: title.right,
                playRight: play.right,
                titleSize: parseFloat(getComputedStyle(panel.querySelector('.vod-details-title')).fontSize),
                viewportHeight: window.innerHeight,
                viewportWidth: window.innerWidth
            };
        });
        expect(layout.pageOverflow).toBeLessThanOrEqual(0);
        expect(layout.panelOverflow).toBeLessThanOrEqual(0);
        expect(layout.heroWidth).toBeGreaterThanOrEqual(layout.panelWidth - 1);
        expect(layout.titleRight).toBeLessThanOrEqual(layout.viewportWidth);
        expect(layout.playRight).toBeLessThanOrEqual(layout.viewportWidth);
        if (width > 700) {
            // A cinematic hero: most of the viewport, never more than all of it.
            expect(layout.heroHeight).toBeGreaterThanOrEqual(layout.viewportHeight * 0.6);
            expect(layout.heroHeight).toBeLessThanOrEqual(layout.viewportHeight);
        }
        if (width >= 1920) expect(layout.titleSize).toBeGreaterThanOrEqual(48);
    });
}
