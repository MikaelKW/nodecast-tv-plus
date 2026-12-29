/**
 * Hardware Detection Service
 * 
 * Detects available hardware acceleration capabilities:
 * - NVIDIA GPU (NVENC/NVDEC via nvidia-smi)
 * - VAAPI (Linux integrated GPU acceleration)
 * - QuickSync (Intel GPU acceleration)
 * - Rockchip MPP (RK35xx hardware encoder, opt-in only)
 *
 * Results are cached at startup and exposed via API.
 */

const { execSync, exec, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Cache detection results
let hwCapabilities = null;

/**
 * NVIDIA GPU compute capability requirements for codec support
 * Source: https://developer.nvidia.com/video-encode-and-decode-gpu-support-matrix-new
 */
const NVDEC_MIN_COMPUTE = {
    h264: 3.0,   // Kepler+
    hevc: 5.0,   // Maxwell GM206+
    av1: 8.0,    // Ada Lovelace+
};

const INTEL_PCI_VENDOR_ID = '0x8086';

/**
 * Detect an accessible Intel DRM render node without depending on lspci.
 * Linux exposes the PCI vendor ID for each render node through sysfs, which
 * is available in containers when the corresponding /dev/dri node is mapped.
 */
function findIntelRenderDevice({
    drmRoot = '/sys/class/drm',
    deviceRoot = '/dev/dri'
} = {}) {
    try {
        const renderNodes = fs.readdirSync(drmRoot)
            .filter(entry => /^renderD\d+$/.test(entry));

        for (const renderNode of renderNodes) {
            const devicePath = path.join(deviceRoot, renderNode);
            if (!fs.existsSync(devicePath)) continue;

            const vendorPath = path.join(drmRoot, renderNode, 'device', 'vendor');
            const vendorId = fs.readFileSync(vendorPath, 'utf8').trim().toLowerCase();
            if (vendorId === INTEL_PCI_VENDOR_ID) return devicePath;
        }
    } catch {
        // Missing or unreadable sysfs data means QSV cannot be confirmed.
    }

    return null;
}

/**
 * Detect NVIDIA GPU and its capabilities
 */
async function detectNvidia() {
    try {
        // Query GPU info via nvidia-smi
        const result = execSync(
            'nvidia-smi --query-gpu=name,compute_cap --format=csv,noheader',
            { timeout: 5000, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
        );

        const lines = result.trim().split('\n');
        if (lines.length === 0 || !lines[0]) {
            return { available: false };
        }

        // Parse "NVIDIA GeForce RTX 3080, 8.6"
        const parts = lines[0].split(',');
        if (parts.length < 2) {
            return { available: false };
        }

        const gpuName = parts[0].trim();
        const computeCap = parseFloat(parts[1].trim());

        // Determine supported codecs based on compute capability
        const supportedCodecs = [];
        for (const [codec, minCap] of Object.entries(NVDEC_MIN_COMPUTE)) {
            if (computeCap >= minCap) {
                supportedCodecs.push(codec);
            }
        }

        console.log(`[HwDetect] NVIDIA GPU detected: ${gpuName} (compute ${computeCap})`);
        console.log(`[HwDetect] NVDEC supported codecs: ${supportedCodecs.join(', ')}`);

        return {
            available: true,
            name: gpuName,
            computeCap,
            supportedCodecs,
            encoder: 'h264_nvenc',
            decoder: 'h264_cuvid'
        };
    } catch (err) {
        // nvidia-smi not found or no GPU
        console.log('[HwDetect] No NVIDIA GPU detected');
        return { available: false };
    }
}

/**
 * Detect VAAPI support (Linux only)
 * Checks for /dev/dri/renderD* devices
 */
async function detectVAAPI() {
    if (os.platform() !== 'linux') {
        return { available: false, reason: 'VAAPI is Linux-only' };
    }

    try {
        // Check for render nodes
        const result = execSync('ls /dev/dri/renderD* 2>/dev/null', {
            timeout: 2000,
            encoding: 'utf-8',
            shell: true
        });

        const devices = result.trim().split('\n').filter(d => d);
        if (devices.length === 0) {
            return { available: false, reason: 'No render devices found' };
        }

        // Use first available device
        const device = devices[0];
        console.log(`[HwDetect] VAAPI device found: ${device}`);

        return {
            available: true,
            device,
            encoder: 'h264_vaapi',
            decoder: 'vaapi'
        };
    } catch (err) {
        console.log('[HwDetect] VAAPI not available');
        return { available: false };
    }
}

/**
 * Detect Intel QuickSync support
 * Checks if FFmpeg can use QSV
 */
async function detectQuickSync() {
    try {
        // Check if Intel GPU exists
        let hasIntelGpu = false;

        if (os.platform() === 'win32') {
            // Windows: Check via WMIC
            const result = execSync(
                'wmic path win32_VideoController get name',
                { timeout: 5000, encoding: 'utf-8', windowsHide: true }
            );
            hasIntelGpu = result.toLowerCase().includes('intel');
        } else if (os.platform() === 'linux') {
            // Linux/container: inspect the mapped DRM render node through sysfs.
            hasIntelGpu = Boolean(findIntelRenderDevice());
        }

        if (!hasIntelGpu) {
            return { available: false, reason: 'No Intel GPU found' };
        }

        console.log('[HwDetect] Intel GPU detected, QSV may be available');

        return {
            available: true,
            encoder: 'h264_qsv',
            decoder: 'h264_qsv'
        };
    } catch (err) {
        console.log('[HwDetect] QuickSync not available');
        return { available: false };
    }
}

/**
 * Detect AMD AMF support (Windows only)
 * Linux AMD uses VAAPI (detected separately)
 */
async function detectAMF() {
    if (os.platform() !== 'win32') {
        // On Linux, AMD GPUs use VAAPI which is detected separately
        return { available: false, reason: 'AMF is Windows-only (Linux uses VAAPI)' };
    }

    try {
        // Windows: Check via WMIC for AMD/Radeon
        const result = execSync(
            'wmic path win32_VideoController get name',
            { timeout: 5000, encoding: 'utf-8', windowsHide: true }
        );

        const lowerResult = result.toLowerCase();
        const hasAmdGpu = lowerResult.includes('amd') || lowerResult.includes('radeon');

        if (!hasAmdGpu) {
            return { available: false, reason: 'No AMD GPU found' };
        }

        // Extract GPU name for display
        const lines = result.trim().split('\n').filter(l => l.trim());
        let gpuName = 'AMD GPU';
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.toLowerCase().includes('amd') || trimmed.toLowerCase().includes('radeon')) {
                gpuName = trimmed;
                break;
            }
        }

        console.log(`[HwDetect] AMD GPU detected: ${gpuName}`);

        return {
            available: true,
            name: gpuName,
            encoder: 'h264_amf',
            decoder: 'h264'  // AMF has limited decode support, often uses software
        };
    } catch (err) {
        console.log('[HwDetect] AMF not available');
        return { available: false };
    }
}

const ROCKCHIP_MPP_DEVICE = '/dev/mpp_service';
// Rockchip MPP reads the chip name from the first readable file. Containers
// hide the first one, so the image also accepts a copy shared by the host.
const ROCKCHIP_CHIP_NAME_FILES = ['/proc/device-tree/compatible', '/run/rockchip/compatible'];

function isReadableFile(candidate) {
    try {
        fs.accessSync(candidate, fs.constants.R_OK);
        return fs.statSync(candidate).isFile();
    } catch {
        return false;
    }
}

function runFFmpeg(ffmpegPath, args, timeout) {
    // The image silences Rockchip MPP's own messages for ordinary media tool
    // runs. Detection re-enables them so a failed test encode shows the reason.
    const env = { ...process.env, mpp_syslog_perror: '1' };
    return new Promise(resolve => {
        execFile(ffmpegPath, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env },
            (error, stdout, stderr) => resolve({
                ok: !error,
                stdout: String(stdout || ''),
                stderr: String(stderr || '')
            }));
    });
}

/**
 * Detect Rockchip MPP hardware encoding (RK35xx boards with a vendor kernel).
 * The device node and the encoder name alone do not prove that encoding works,
 * so a short local test encode must also succeed.
 */
async function detectRockchipMpp({
    ffmpegPath = 'ffmpeg',
    platform = os.platform(),
    device = ROCKCHIP_MPP_DEVICE,
    deviceExists = candidate => fs.existsSync(candidate),
    fileReadable = isReadableFile,
    run = runFFmpeg
} = {}) {
    if (platform !== 'linux') {
        return { available: false, reason: 'Rockchip MPP is Linux-only' };
    }
    if (!deviceExists(device)) {
        return { available: false, reason: 'No Rockchip MPP device found' };
    }

    const encoders = await run(ffmpegPath, ['-hide_banner', '-encoders'], 5000);
    if (!encoders.ok || !/\bh264_rkmpp\b/.test(encoders.stdout)) {
        console.log('[HwDetect] Rockchip MPP device found, but FFmpeg has no h264_rkmpp encoder');
        return { available: false, device, reason: 'FFmpeg has no Rockchip MPP encoder' };
    }

    const probe = await run(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error',
        // Fail unless the encoder actually delivers packets: a clean exit
        // alone does not prove that hardware encoding works.
        '-abort_on', 'empty_output',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
        '-frames:v', '25', '-pix_fmt', 'nv12',
        '-c:v', 'h264_rkmpp', '-b:v', '1M',
        '-f', 'null', '-'
    ], 15000);
    if (!probe.ok) {
        const detail = probe.stderr.trim().split('\n').filter(Boolean).slice(-3).join(' | ') || 'no output';
        console.log(`[HwDetect] Rockchip MPP test encode failed: ${detail.slice(0, 500)}`);
        if (!ROCKCHIP_CHIP_NAME_FILES.some(fileReadable)) {
            console.log('[HwDetect] The container cannot read the Rockchip chip name. Add this read-only volume, as described under Hardware acceleration in the README: /sys/firmware/devicetree/base/compatible:/run/rockchip/compatible:ro');
            return { available: false, device, reason: 'Rockchip chip name is not shared with the container' };
        }
        return { available: false, device, reason: 'Rockchip MPP test encode failed' };
    }

    console.log(`[HwDetect] Rockchip MPP encoder available: ${device}`);
    return {
        available: true,
        device,
        encoder: 'h264_rkmpp'
    };
}

/**
 * Detect all hardware capabilities
 * Results are cached for performance
 */
async function detect({ ffmpegPath = 'ffmpeg' } = {}) {
    if (hwCapabilities !== null) {
        return hwCapabilities;
    }

    console.log('[HwDetect] Probing hardware acceleration capabilities...');

    const [nvidia, vaapi, qsv, amf, rkmpp] = await Promise.all([
        detectNvidia(),
        detectVAAPI(),
        detectQuickSync(),
        detectAMF(),
        detectRockchipMpp({ ffmpegPath })
    ]);

    // Determine recommended encoder (priority: NVENC > AMF > QSV > VAAPI > Software)
    let recommended = 'software';
    if (nvidia.available) {
        recommended = 'nvenc';
    } else if (amf.available) {
        recommended = 'amf';
    } else if (qsv.available) {
        recommended = 'qsv';
    } else if (vaapi.available) {
        recommended = 'vaapi';
    }

    // Rockchip MPP is reported but never recommended: it is selected explicitly
    // under Settings > Transcoding while support is limited to tested boards.
    hwCapabilities = {
        nvidia,
        amf,
        vaapi,
        qsv,
        rkmpp,
        recommended,
        platform: os.platform(),
        detectedAt: new Date().toISOString()
    };

    console.log(`[HwDetect] Recommended encoder: ${recommended}`);

    return hwCapabilities;
}

/**
 * Get cached capabilities (or detect if not cached)
 */
function getCapabilities() {
    return hwCapabilities;
}

/**
 * Force re-detection (clears cache)
 */
async function refresh(options) {
    hwCapabilities = null;
    return detect(options);
}

module.exports = {
    detect,
    getCapabilities,
    refresh,
    detectNvidia,
    detectAMF,
    detectVAAPI,
    detectQuickSync,
    detectRockchipMpp,
    findIntelRenderDevice
};
