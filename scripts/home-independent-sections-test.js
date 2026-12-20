const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function fixture() {
    const errors = [];
    const requests = [];
    const window = { API: { request: () => {
        const request = deferred();
        requests.push(request);
        return request.promise;
    } } };
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/pages/HomePage.js'), 'utf8'), {
        window, console: { error(...args) { errors.push(args); } }
    });
    return { errors, requests, home: new window.HomePage({}) };
}

test('slow or failed favourites do not hold up other Home sections', async () => {
    const { home, requests, errors } = fixture();
    const visits = [];
    const fav = deferred();
    const historyRendered = deferred();
    Object.assign(home, {
        container: {}, renderFavoriteChannels: () => fav.promise,
        renderRecentMovies: async () => { visits.push('movies'); },
        renderRecentSeries: async () => { visits.push('series'); },
        renderHistory: () => { visits.push('history'); historyRendered.resolve(); }
    });
    const pending = home.loadDashboardData();
    assert.equal(requests.length, 1);
    assert.deepEqual(visits, ['movies', 'series']);
    requests[0].resolve([]);
    await historyRendered.promise;
    assert.deepEqual(visits, ['movies', 'series', 'history']);
    fav.reject(new Error('Synthetic favourites failure'));
    await pending;
    assert.equal(errors.length, 1);
});

test('reopening Home starts a new load and ignores the previous history result', async () => {
    const { home, requests } = fixture();
    const history = [];
    Object.assign(home, {
        container: {}, renderFavoriteChannels: async () => {}, renderRecentMovies: async () => {},
        renderRecentSeries: async () => {}, renderHistory: items => history.push(...items)
    });
    const old = home.loadDashboardData();
    home.hide();
    home.container = {};
    const current = home.loadDashboardData();
    requests[0].resolve(['old']);
    requests[1].resolve(['current']);
    await Promise.all([old, current]);
    assert.deepEqual(history, ['current']);
});
