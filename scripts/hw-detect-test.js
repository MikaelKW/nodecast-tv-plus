const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectRockchipMpp, findIntelRenderDevice } = require('../server/services/hwDetect');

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

async function rockchipTests() {
    const calls = [];
    const fakeRun = ({ encoders = '', encodersOk = true, probeOk = true }) => async (_path, args) => {
        calls.push(args);
        if (args.includes('-encoders')) return { ok: encodersOk, stdout: encoders, stderr: '' };
        return { ok: probeOk, stdout: '', stderr: probeOk ? '' : 'mpp_create failed' };
    };
    const encoderList = ' V....D h264_rkmpp           Rockchip MPP (Media Process Platform) H264 encoder\n';

    let result = await detectRockchipMpp({ platform: 'win32', run: fakeRun({}) });
    assert.equal(result.available, false, 'Rockchip MPP is Linux-only.');

    result = await detectRockchipMpp({ platform: 'linux', deviceExists: () => false, run: fakeRun({}) });
    assert.equal(result.available, false, 'No /dev/mpp_service means no Rockchip MPP.');

    result = await detectRockchipMpp({
        platform: 'linux', deviceExists: () => true, run: fakeRun({ encoders: ' V..... libx264\n' })
    });
    assert.equal(result.available, false, 'An FFmpeg build without h264_rkmpp must not report Rockchip MPP.');

    calls.length = 0;
    result = await detectRockchipMpp({
        platform: 'linux', deviceExists: () => true, fileReadable: () => true,
        run: fakeRun({ encoders: encoderList, probeOk: false })
    });
    assert.equal(result.available, false, 'A failing test encode must not report Rockchip MPP.');
    assert.equal(result.reason, 'Rockchip MPP test encode failed');
    const probeArgs = calls.find(args => args.includes('h264_rkmpp'));
    assert.ok(probeArgs, 'Detection runs a functional h264_rkmpp test encode.');
    assert.ok(probeArgs.includes('lavfi') && probeArgs.includes('null'),
        'The test encode uses a generated local source and discards the output.');
    assert.equal(probeArgs[probeArgs.indexOf('-abort_on') + 1], 'empty_output',
        'The test encode fails when the encoder produces no output.');

    // Containers hide the chip name, so a failure without it names the remedy.
    const checked = [];
    result = await detectRockchipMpp({
        platform: 'linux', deviceExists: () => true,
        fileReadable: candidate => { checked.push(candidate); return false; },
        run: fakeRun({ encoders: encoderList, probeOk: false })
    });
    assert.equal(result.available, false);
    assert.equal(result.reason, 'Rockchip chip name is not shared with the container');
    assert.deepEqual(checked, ['/proc/device-tree/compatible', '/run/rockchip/compatible']);

    result = await detectRockchipMpp({
        platform: 'linux', deviceExists: () => true, fileReadable: () => false,
        run: fakeRun({ encoders: encoderList })
    });
    assert.deepEqual(result, { available: true, device: '/dev/mpp_service', encoder: 'h264_rkmpp' });
}

try {
    addRenderNode('renderD128', '0x1002');
    assert.equal(
        findIntelRenderDevice({ drmRoot, deviceRoot }),
        null,
        'AMD render nodes must not be reported as Intel QSV devices.'
    );

    addRenderNode('renderD129', '0x8086', false);
    assert.equal(
        findIntelRenderDevice({ drmRoot, deviceRoot }),
        null,
        'An Intel render node that is not mapped into the container must not enable QSV.'
    );

    addRenderNode('renderD129', '0x8086');
    assert.equal(
        findIntelRenderDevice({ drmRoot, deviceRoot }),
        path.join(deviceRoot, 'renderD129'),
        'A mapped Intel render node should enable QSV detection.'
    );

} finally {
    fs.rmSync(testRoot, { recursive: true, force: true });
}

rockchipTests().then(() => {
    console.log('Hardware detection tests passed.');
}).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
