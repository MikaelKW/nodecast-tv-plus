const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

const publicRoot = path.resolve(__dirname, '../../public');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

for (const base of ['', '/nodecast']) {
    test(`catalogue covers use the application proxy below ${base || '/'}`, async ({ page }) => {
        const requests = [];
        await page.route('**/*', async route => {
            const url = new URL(route.request().url());
            requests.push(url.href);
            if (url.origin !== 'https://catalogue.test') return route.abort();
            const relative = url.pathname.slice(base.length);
            if (relative.startsWith('/js/')) {
                return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(path.join(publicRoot, relative)) });
            }
            if (relative === '/api/proxy/image' && url.searchParams.get('url').endsWith('/gone.png')) {
                return route.fulfill({ status: 404, body: '' });
            }
            if (relative === '/api/proxy/image' || relative.startsWith('/img/')) {
                return route.fulfill({ contentType: 'image/png', body: png });
            }
            return route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>
                <div id="movies"></div><div id="series"></div><div id="home"></div>
                <div id="details"><img id="poster"><h2 id="title"></h2><p id="plot"></p><div id="seasons"></div></div>
                </body>` });
        });
        await page.goto(`https://catalogue.test${base}/covers-harness`);
        for (const file of ['basePath.js', 'htmlEscape.js', 'icons.js', 'pages/MoviesPage.js', 'pages/SeriesPage.js', 'pages/HomePage.js']) {
            await page.addScriptTag({ url: `https://catalogue.test${base}/js/${file}` });
        }

        for (const artwork of [
            'http://provider.test/poster%20one.png?x=a%26b&k=%25',
            'https://provider.test/poster.png',
            'HTTP://provider.test/poster.png',
            'img/placeholder.png',
            ''
        ]) {
            const state = await page.evaluate(async artwork => {
                const movie = { stream_id: '1', sourceId: 1, name: 'Fixture movie', stream_icon: artwork };
                const series = { series_id: '2', sourceId: 1, name: 'Fixture series', cover: artwork };
                let favourites = 0;
                const make = (Type, container, values) => Object.assign(Object.create(Type.prototype), {
                    container, currentBatch: 0, batchSize: 24, favoriteIds: new Set(),
                    toggleFavorite: () => { favourites++; }, ...values
                });
                const movies = document.getElementById('movies');
                const seriesGrid = document.getElementById('series');
                movies.replaceChildren(); seriesGrid.replaceChildren();
                make(MoviesPage, movies, { filteredMovies: [movie] }).renderNextBatch();
                const controller = make(SeriesPage, seriesGrid, { filteredSeries: [series] });
                controller.renderNextBatch();
                Object.assign(controller, {
                    detailsPanel: document.getElementById('details'), detailsPoster: document.getElementById('poster'),
                    detailsTitle: document.getElementById('title'), detailsPlot: document.getElementById('plot'),
                    seasonsContainer: document.getElementById('seasons')
                });
                window.API = { proxy: { xtream: { seriesInfo: async () => ({ episodes: {} }) } } };
                await controller.showSeriesDetails(series);
                const home = Object.create(HomePage.prototype);
                const host = document.getElementById('home');
                host.innerHTML = home.createRecentCard({ item_id: '1', name: 'Fixture', type: 'movie', stream_icon: artwork, data: {} })
                    + home.createCard({ item_id: '1', name: 'Fixture', type: 'movie', progress: 1, duration: 10, data: { poster: artwork } }, 0);
                movies.querySelector('.favorite-btn').click();
                return {
                    sources: [...document.querySelectorAll('img')].map(img => img.getAttribute('src')),
                    lazy: movies.querySelector('img').loading,
                    favourites, title: document.getElementById('title').textContent,
                    base: NodeCastUrl.basePath
                };
            }, artwork);
            expect(state.base).toBe(base);
            expect(state.title).toBe('Fixture series');
            expect(state.lazy).toBe('lazy');
            expect(state.favourites).toBe(1);
            for (const src of state.sources) {
                if (/^https?:\/\//i.test(artwork)) {
                    const url = new URL(src, 'https://catalogue.test');
                    expect(url.pathname).toBe(`${base}/api/proxy/image`);
                    expect(url.searchParams.get('url')).toBe(artwork);
                } else expect(src).toMatch(/^img\//);
            }
        }

        await page.evaluate(() => {
            const movie = { stream_id: '3', sourceId: 1, name: 'Missing image', cover: 'http://provider.test/gone.png' };
            const container = document.getElementById('movies'); container.replaceChildren();
            Object.assign(Object.create(MoviesPage.prototype), { container, currentBatch: 0, batchSize: 24,
                filteredMovies: [movie], favoriteIds: new Set() }).renderNextBatch();
        });
        await expect(page.locator('#movies img')).toHaveAttribute('src', 'img/placeholder.png');
        expect(requests.filter(url => /^https?:\/\/provider\.test/i.test(url))).toEqual([]);
    });
}
