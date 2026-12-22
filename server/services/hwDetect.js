/**
 * Hardware Detection Service
 * 
 * Detects available hardware acceleration capabilities:
 * - NVIDIA GPU (NVENC/NVDEC via nvidia-smi)
 * - VAAPI (Linux integrated GPU acceleration)
 * - QuickSync (Intel GPU acceleration)
 * 
 * Results are cached at startup and exposed via API.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('os');
const path = require('path');

// Cache detection results
let hwCapabilities = null;
let pendingDetection = null;

function queryDevice(binary, args) {
    return new Promise((resolve, reject) => {
        execFile(binary, args, {
            timeout: 5000, maxBuffer: 128 * 1024, encoding: 'utf8', windowsHide: true
        }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
}

function queryVideoControllers() {
    return queryDevice('wmic', ['path', 'win32_VideoController', 'get', 'name']);
}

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
async function findIntelRenderDevice({
    drmRoot = '/sys/class/drm',
    deviceRoot = '/dev/dri'
} = {}) {
    try {
        const renderNodes = (await fs.readdir(drmRoot)).filter(entry => /^renderD\d+$/.test(entry));

        for (const renderNode of renderNodes) {
            const devicePath = path.join(deviceRoot, renderNode);
            try {
                await fs.access(devicePath);
                const vendorPath = path.join(drmRoot, renderNode, 'device', 'vendor');
                const vendorId = (await fs.readFile(vendorPath, 'utf8')).trim().toLowerCase();
                if (vendorId === INTEL_PCI_VENDOR_ID) return devicePath;
            } catch {
                // Unmapped or unreadable render nodes do not rule out another device.
            }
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
        const result = await queryDevice('nvidia-smi', ['--query-gpu=name,compute_cap', '--format=csv,noheader']);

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
        const devices = (await fs.readdir('/dev/dri')).filter(entry => /^renderD\d+$/.test(entry)).sort();
        if (devices.length === 0) {
            return { available: false, reason: 'No render devices found' };
        }

        // Use first available device
        const device = `/dev/dri/${devices[0]}`;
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
async function detectQuickSync(videoControllers) {
    try {
        // Check if Intel GPU exists
        let hasIntelGpu = false;

        if (os.platform() === 'win32') {
            // Windows: Check via WMIC
            const result = await (videoControllers ?? queryVideoControllers());
            hasIntelGpu = result.toLowerCase().includes('intel');
        } else if (os.platform() === 'linux') {
            // Linux/container: inspect the mapped DRM render node through sysfs.
            hasIntelGpu = Boolean(await findIntelRenderDevice());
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
async function detectAMF(videoControllers) {
    if (os.platform() !== 'win32') {
        // On Linux, AMD GPUs use VAAPI which is detected separately
        return { available: false, reason: 'AMF is Windows-only (Linux uses VAAPI)' };
    }

    try {
        // Windows: Check via WMIC for AMD/Radeon
        const result = await (videoControllers ?? queryVideoControllers());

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

/**
 * Detect all hardware capabilities
 * Results are cached for performance
 */
function detect() {
    if (pendingDetection) return pendingDetection;
    if (hwCapabilities !== null) return Promise.resolve(hwCapabilities);
    pendingDetection = probeHardware().finally(() => {
        pendingDetection = null;
    });
    return pendingDetection;
}

async function probeHardware() {
    console.log('[HwDetect] Probing hardware acceleration capabilities...');

    const videoControllers = os.platform() === 'win32' ? queryVideoControllers() : undefined;
    const [nvidia, vaapi, qsv, amf] = await Promise.all([
        detectNvidia(),
        detectVAAPI(),
        detectQuickSync(videoControllers),
        detectAMF(videoControllers)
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

    hwCapabilities = {
        nvidia,
        amf,
        vaapi,
        qsv,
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
function refresh() {
    hwCapabilities = null;
    return detect();
}

module.exports = {
    detect,
    getCapabilities,
    refresh,
    detectNvidia,
    detectAMF,
    detectVAAPI,
    detectQuickSync,
    findIntelRenderDevice
};
