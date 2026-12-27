const assert = require('node:assert/strict');
const VodDetails = require('../public/js/components/VodDetails');

// Movie: catalogue item enriched with a get_vod_info response.
const movieItem = {
    name: 'The Chronicles of Riddick (2004)',
    stream_id: 41877,
    stream_icon: 'https://image.example.test/list-poster.jpg',
    rating: 6.5,
    rating_5based: 3.3
};
const vodInfo = {
    info: {
        name: 'The Chronicles of Riddick',
        o_name: 'The Chronicles of Riddick',
        cover_big: 'https://image.example.test/w600/poster.jpg',
        backdrop_path: ['https://image.example.test/w1280/backdrop.jpg'],
        plot: '  After years of outrunning\u202E bounty hunters,\n escaped convict Riddick...  ',
        cast: 'Vin Diesel, Thandie Newton',
        director: 'David Twohy',
        genre: 'Action, Science Fiction, action',
        releasedate: '2004-06-11',
        duration_secs: 8046,
        duration: '02:14:06',
        country: 'United States of America',
        rating: '6.5',
        tmdb_id: 2789,
        kinopoisk_url: 'https://www.themoviedb.org/movie/2789',
        youtube_trailer: 'cSqQxoT3wMQ'
    },
    movie_data: { stream_id: 41877, container_extension: 'mkv' }
};

const movie = VodDetails.normalize('movie', movieItem, vodInfo);
assert.equal(movie.kind, 'movie');
assert.equal(movie.title, 'The Chronicles of Riddick');
assert.equal(movie.originalTitle, '', 'identical original title is not repeated');
assert.equal(movie.year, '2004');
assert.equal(movie.runtimeSeconds, 8046);
assert.equal(VodDetails.formatRuntime(movie.runtimeSeconds), '2h 14m');
assert.equal(movie.ratingTen, 6.5);
assert.equal(movie.ratingFive, null);
assert.deepEqual(movie.genres, ['Action', 'Science Fiction'], 'genres are split and de-duplicated');
assert.equal(movie.plot, 'After years of outrunning bounty hunters, escaped convict Riddick...',
    'control and bidirectional characters are removed');
assert.equal(movie.cast, 'Vin Diesel, Thandie Newton');
assert.equal(movie.director, 'David Twohy');
assert.equal(movie.poster, 'https://image.example.test/w600/poster.jpg');
assert.equal(movie.backdrop, 'https://image.example.test/w1280/backdrop.jpg');
assert.equal(movie.tmdbId, '2789');
assert.equal(movie.imdbId, '');
assert.equal(movie.trailerId, 'cSqQxoT3wMQ');

const movieLinks = VodDetails.links(movie);
assert.deepEqual(movieLinks.map(link => link.id), ['imdb', 'tmdb', 'trailer']);
assert.equal(movieLinks[0].url, 'https://www.imdb.com/find/?q=The%20Chronicles%20of%20Riddick%202004&s=tt&ttype=ft',
    'without an IMDb ID the link searches IMDb by title and year');
assert.equal(movieLinks[0].label, 'Search IMDb', 'a search is labelled as a search');
assert.equal(movieLinks[0].exact, false);
assert.equal(movieLinks[1].url, 'https://www.themoviedb.org/movie/2789');
assert.equal(movieLinks[2].url, 'https://www.youtube.com/watch?v=cSqQxoT3wMQ');

// A provider-supplied IMDb ID links to the title page.
const withImdb = VodDetails.normalize('movie', { name: 'Example' }, { info: { imdb_id: 'tt0296572' } });
assert.equal(VodDetails.links(withImdb)[0].url, 'https://www.imdb.com/title/tt0296572/');
assert.equal(VodDetails.links(withImdb)[0].label, 'IMDb', 'an exact ID opens the title page');
assert.equal(VodDetails.links(withImdb)[0].exact, true);
assert.equal(VodDetails.links(VodDetails.normalize('movie', { name: 'Example', imdb: 'https://www.imdb.com/title/tt0111161/' }))[0].url,
    'https://www.imdb.com/title/tt0111161/', 'a catalogue IMDb URL is reduced to its ID');

// Catalogue-only data (no vod_info, as for an unreachable provider).
const sparse = VodDetails.normalize('movie', { name: 'NL - Sparse Movie (1999)', rating: '0', rating_5based: 4 });
assert.equal(sparse.title, 'NL - Sparse Movie (1999)');
assert.equal(sparse.searchTitle, 'Sparse Movie', 'provider prefixes and year suffixes are not searched');
assert.equal(sparse.year, '1999', 'year falls back to the catalogue name');
assert.equal(sparse.ratingTen, null, 'a zero rating is treated as missing');
assert.equal(sparse.ratingFive, 4);
assert.deepEqual(VodDetails.facts(sparse).map(fact => fact.text), ['1999', '4/5']);
assert.equal(sparse.poster, '');
assert.equal(VodDetails.links(sparse)[0].url, 'https://www.imdb.com/find/?q=Sparse%20Movie%201999&s=tt&ttype=ft');
assert.equal(VodDetails.cleanTitle('|EN| [4K] Movie Title (2020)'), 'Movie Title');
assert.equal(VodDetails.cleanTitle('Splitting Up Together - 2018'), 'Splitting Up Together');
assert.equal(VodDetails.normalize('series', { name: 'Splitting Up Together - 2018' }).year, '2018');
assert.equal(VodDetails.cleanTitle('Blade Runner 2049'), 'Blade Runner 2049', 'a year that is part of the title is kept');
assert.equal(VodDetails.cleanTitle('Show \u2013 2019'), 'Show');
assert.equal(VodDetails.cleanTitle('Spider-2000'), 'Spider-2000', 'a hyphen inside the title is kept');

// Empty provider responses ({ info: [] }) are handled like missing details.
assert.equal(VodDetails.normalize('movie', { name: 'X' }, { info: [], movie_data: [] }).title, 'X');
assert.equal(VodDetails.normalize('movie', null, null).title, 'Untitled movie');

// Whether the provider returned anything beyond the catalogue entry.
assert.equal(VodDetails.hasDetails(vodInfo), true);
assert.equal(VodDetails.hasDetails({ info: { plot: 'A plot.' } }), true);
assert.equal(VodDetails.hasDetails({ info: { backdrop_path: ['https://image.example.test/b.jpg'] } }), true);
assert.equal(VodDetails.hasDetails({ info: [], movie_data: { stream_id: 1 } }), false, '{ info: [] } has no details');
assert.equal(VodDetails.hasDetails({ info: { plot: '', genre: '  ', backdrop_path: [], rating: null } }), false,
    'only empty fields');
assert.equal(VodDetails.hasDetails({}), false);
assert.equal(VodDetails.hasDetails(null), false);
assert.equal(VodDetails.hasDetails('error'), false);

// Series: list data plus get_series_info. Episode TMDB IDs are not series IDs.
const series = VodDetails.normalize('series', {
    name: 'Super Mario Bros. 3',
    cover: 'https://image.example.test/cover.jpg',
    releaseDate: '1990-09-08',
    rating: '8',
    episode_run_time: '11',
    backdrop_path: ['https://image.example.test/w1280/series.jpg']
}, {
    info: { genre: 'Family, Animation, Kids', cast: 'Walker Boone', episode_run_time: '11' },
    episodes: { 1: [{ id: '1', info: { tmdb_id: 518700 } }] }
});
assert.equal(series.kind, 'series');
assert.equal(series.year, '1990');
assert.equal(series.episodeRuntimeMinutes, 11);
assert.equal(series.tmdbId, '');
assert.deepEqual(VodDetails.facts(series).map(fact => fact.text), ['1990', '11 min per episode', '8/10']);
assert.equal(VodDetails.links(series)[0].url,
    'https://www.imdb.com/find/?q=Super%20Mario%20Bros.%203%201990&s=tt&ttype=tv');
const seriesWithTmdb = VodDetails.normalize('series', { name: 'S' }, { info: { tmdb: '1396' } });
assert.equal(seriesWithTmdb.tmdbId, '1396');
assert.equal(VodDetails.links(seriesWithTmdb)[1].url, 'https://www.themoviedb.org/tv/1396');

// Untrusted URLs and identifiers are rejected rather than linked.
for (const unsafe of [
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    '//cdn.example.test/a.jpg',
    'https://image.example.test/a.jpg" onerror="x',
    'ftp://example.test/a.jpg',
    'https://image.tmdb.org/t/p/w600_and_h900_bestv2'
]) {
    assert.equal(VodDetails.safeImageUrl(unsafe), '', `Expected ${unsafe} to be rejected`);
}
assert.equal(VodDetails.safeImageUrl([' ', 'https://image.example.test/b.jpg']), 'https://image.example.test/b.jpg');
assert.equal(VodDetails.parseTmdbId('movie', 'https://evil.example.test/movie/12'), '');
assert.equal(VodDetails.parseTmdbId('movie', 'https://www.themoviedb.org/tv/12'), '', 'TMDB URL type must match');
assert.equal(VodDetails.parseTmdbId('movie', '12abc'), '');
assert.equal(VodDetails.parseImdbId('tt123'), '');
assert.equal(VodDetails.parseImdbId('https://www.imdb.com/title/tt0111161/'), 'tt0111161');
assert.equal(VodDetails.parseImdbId('https://evil.example.test/title/tt0111161/'), '');
assert.equal(VodDetails.parseTrailerId('"><script>'), '');
assert.equal(VodDetails.parseTrailerId('https://youtu.be/cSqQxoT3wMQ'), 'cSqQxoT3wMQ');
const hostile = VodDetails.normalize('movie', { name: 'A & B <img src=x onerror=alert(1)>' });
assert.ok(VodDetails.links(hostile)[0].url.startsWith('https://www.imdb.com/find/?q=A%20%26%20B%20%3Cimg'),
    'search text is URL encoded');
assert.equal(VodDetails.text('x'.repeat(10), 5), 'xxxx\u2026');

assert.equal(VodDetails.formatRuntime(45 * 60), '45 min');
assert.equal(VodDetails.formatRuntime(2 * 3600), '2h');
assert.equal(VodDetails.formatRuntime(0), '');

console.log('VOD details tests passed.');

// Runtime formats seen in real get_vod_info responses.
const runtime = info => VodDetails.formatRuntime(VodDetails.runtimeSeconds(info));
assert.equal(runtime({ duration_secs: 7160, duration: '01:59:20', episode_run_time: 119 }), '1h 59m', 'seconds that agree with the clock');
assert.equal(runtime({ duration_secs: '120', duration: '01:59:00', episode_run_time: 119 }), '1h 59m',
    'duration_secs sent in minutes is overruled by the clock value');
assert.equal(runtime({ duration_secs: '59', duration: '00:58:11', episode_run_time: 59, runtime: '59' }), '58 min');
assert.equal(runtime({ duration_secs: 6055, duration: '01:40:55', episode_run_time: '' }), '1h 41m');
assert.equal(runtime({ duration_secs: 2446, duration: '00:40:46', episode_run_time: 40 }), '41 min');
assert.equal(runtime({ duration: '00:24:00' }), '24 min', 'clock only (episodes)');
assert.equal(runtime({ episode_run_time: '96' }), '1h 36m', 'minutes only');
assert.equal(runtime({ duration_secs: '120', episode_run_time: 120 }), '2h', 'seconds field in minutes without a clock value');
assert.equal(runtime({ duration: 5400 }), '1h 30m', 'numeric duration in seconds');
assert.equal(runtime({}), '');
assert.equal(VodDetails.normalize('movie', { name: 'Street Fighter' },
    { info: { duration_secs: '120', duration: '01:59:00', episode_run_time: 119 } }).runtimeSeconds, 7140);
assert.equal(VodDetails.normalize('movie', { name: 'Listed', trailer: '_H5PUPpmFcY', tmdb: '1153576' }).trailerId, '_H5PUPpmFcY',
    'catalogue rows can carry trailer and tmdb fields');

// Artwork goes through the image proxy, never straight to the provider.
assert.deepEqual(VodDetails.imageCandidates('https://image.example.test/a.jpg'),
    ['/api/proxy/image?url=https%3A%2F%2Fimage.example.test%2Fa.jpg']);
assert.deepEqual(VodDetails.imageCandidates('javascript:alert(1)'), []);

console.log('Runtime tests passed.');
