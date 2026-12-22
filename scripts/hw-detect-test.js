const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findIntelRenderDevice } = require('../server/services/hwDetect');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-hw-detect-'));
const drmRoot = path.join(testRoot, 'sys', 'class', 'drm');
const deviceRoot = path.join(testRoot, 'dev', 'dri');

function addRenderNode(name, vendorId, mapped = true) {
    fs.mkdirSync(path.join(drmRoot, name, 'device'), { recursive: true });
    fs.writeFileSync(path.join(drmRoot, name, 'device', 'vendor'), `${vendorId}\n`);
    if (mapped) {
        fs.mkdirSync(deviceRoot, { recursive: true });
        fs.writeFileSync(path.join(deviceRoot, name), '');
    }
}

test('QSV detection requires a mapped Intel render node', async () => {
    try {
        addRenderNode('renderD128', '0x1002');
        assert.equal(
            await findIntelRenderDevice({ drmRoot, deviceRoot }),
            null,
            'AMD render nodes must not be reported as Intel QSV devices.'
        );

        addRenderNode('renderD129', '0x8086', false);
        assert.equal(
            await findIntelRenderDevice({ drmRoot, deviceRoot }),
            null,
            'An Intel render node that is not mapped into the container must not enable QSV.'
        );

        addRenderNode('renderD129', '0x8086');
        assert.equal(
            await findIntelRenderDevice({ drmRoot, deviceRoot }),
            path.join(deviceRoot, 'renderD129'),
            'A mapped Intel render node should enable QSV detection.'
        );
    } finally {
        fs.rmSync(testRoot, { recursive: true, force: true });
    }
});

function fakeWindowsProbe() {
    const filename = require.resolve('../server/services/hwDetect');
    const serviceRequire = createRequire(filename);
    const module = { exports: {} };
    const commands = [];
    const overrides = {
        os: { platform: () => 'win32' },
        'node:child_process': {
            execFile(binary, args, options, callback) {
                commands.push({ binary, args, options, callback });
            }
        }
    };
    runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module, require: id => overrides[id] ?? serviceRequire(id), console: { log() {} }
    }, { filename });
    return { detector: module.exports, commands };
}

test('startup and refresh share an in-flight non-blocking probe, then cache the result', async () => {
    const { detector, commands } = fakeWindowsProbe();
    const initial = detector.detect();
    assert.equal(detector.detect(), initial);
    assert.equal(detector.refresh(), initial);
    assert.equal(detector.getCapabilities(), null);
    assert.deepEqual(commands.map(command => command.binary).sort(), ['nvidia-smi', 'wmic']);

    // The event loop remains available while the simulated device tools are still running.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(detector.getCapabilities(), null);
    for (const command of commands) {
        assert.equal(command.options.timeout, 5000);
        assert.equal(command.options.shell, undefined);
        if (command.binary === 'wmic') command.callback(null, 'Name\r\nIntel UHD\r\nAMD Radeon\r\n');
        else command.callback(null, 'NVIDIA Test GPU, 8.6\n');
    }
    const result = await initial;
    assert.equal(result.recommended, 'nvenc');
    assert.equal(result.qsv.available, true);
    assert.equal(result.amf.available, true);
    assert.equal(await detector.detect(), result);
    assert.equal(commands.length, 2);

    const refresh = detector.refresh();
    assert.equal(commands.length, 4);
    for (const command of commands.slice(2)) command.callback(new Error('Synthetic unavailable device'));
    assert.equal((await refresh).recommended, 'software');
});
