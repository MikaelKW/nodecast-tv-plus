const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Run after a clean source install, not in the Docker runtime image, which
// deliberately uses system media tools and skips the bundled media installers.
const Database = require('better-sqlite3');
const database = new Database(':memory:');
try {
    database.exec('CREATE TABLE install_check (value TEXT NOT NULL)');
    database.prepare('INSERT INTO install_check (value) VALUES (?)').run('working');
    assert.equal(database.prepare('SELECT value FROM install_check').get().value, 'working');
} finally {
    database.close();
}

const ffmpeg = require('ffmpeg-static');
const ffprobe = require('@ffprobe-installer/ffprobe').path;
assert.equal(typeof ffmpeg, 'string', 'The bundled FFmpeg path must be available.');
assert.ok(path.isAbsolute(ffmpeg) && path.isAbsolute(ffprobe), 'Media tools must use bundled absolute paths.');
assert.ok(fs.existsSync(ffmpeg), 'The bundled FFmpeg binary must have been installed.');
assert.ok(fs.existsSync(ffprobe), 'The bundled FFprobe binary must have been installed.');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-source-install-'));
try {
    const options = { encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
    assert.match(execFileSync(ffmpeg, ['-version'], options), /ffmpeg version/);
    assert.match(execFileSync(ffprobe, ['-version'], options), /ffprobe version/);
    const media = path.join(directory, 'audio.wav');
    execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
        'sine=frequency=440:sample_rate=8000:duration=0.2', '-c:a', 'pcm_s16le', media], options);
    const result = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', media], options));
    assert.equal(result.streams[0].codec_name, 'pcm_s16le');
    assert.equal(result.streams[0].sample_rate, '8000');
    assert.equal(result.streams[0].channels, 1);
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
console.log('Source install: SQLite query and bundled FFmpeg/FFprobe media cycle passed.');
