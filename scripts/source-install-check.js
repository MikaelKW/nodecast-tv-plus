const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const Database = require('better-sqlite3');

function checkBundledBinary(name, binaryPath) {
    assert.ok(typeof binaryPath === 'string' && path.isAbsolute(binaryPath), `${name} has no bundled binary for this platform`);
    const result = spawnSync(binaryPath, ['-version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (result.error) throw new Error(`Could not run bundled ${name}`, { cause: result.error });
    assert.equal(result.status, 0, `Bundled ${name} failed: ${result.stderr}`);
    assert.ok(result.stdout.startsWith(`${name} version `), `Bundled ${name} did not report its version`);
    console.log(`Bundled ${name} runs`);
}

const db = new Database(':memory:');
try {
    assert.equal(db.prepare('SELECT 1 AS result').get().result, 1);
    console.log('SQLite query passed');
} finally {
    db.close();
}

checkBundledBinary('ffmpeg', require('ffmpeg-static'));
checkBundledBinary('ffprobe', require('@ffprobe-installer/ffprobe').path);
