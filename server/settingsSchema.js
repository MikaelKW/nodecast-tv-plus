const { validateHeaderValue } = require('node:http');
const {
    MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, MIN_MAX_ENTRIES, MAX_MAX_ENTRIES, normalizeRetentionSettings
} = require('./services/authAudit');

const NAVIGATION_PAGES = Object.freeze(['home', 'live', 'guide', 'movies', 'series']);
const HOUR_MS = 60 * 60 * 1000;
const MAX_SYNC_INTERVAL_HOURS = Math.floor((2 ** 31 - 1) / HOUR_MS);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isBoolean = value => typeof value === 'boolean';

function intervalHours(value) {
    const hours = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    return Number.isInteger(hours) && hours >= 0 && hours <= MAX_SYNC_INTERVAL_HOURS ? hours : null;
}

function isUserAgent(value) {
    if (typeof value !== 'string') return false;
    try {
        validateHeaderValue('User-Agent', value);
        return true;
    } catch {
        return false;
    }
}

function boolean() {
    return { accepts: isBoolean, description: 'must be true or false' };
}

function integer(min, max = Number.MAX_SAFE_INTEGER) {
    return {
        accepts: value => Number.isSafeInteger(value) && value >= min && value <= max,
        description: max === Number.MAX_SAFE_INTEGER
            ? `must be a whole number greater than or equal to ${min}`
            : `must be a whole number from ${min} to ${max}`
    };
}

function choice(values) {
    return { accepts: value => values.includes(value), description: `must be one of: ${values.join(', ')}` };
}

const fieldRules = Object.freeze({
    arrowKeysChangeChannel: boolean(),
    overlayDuration: integer(1, 30),
    defaultVolume: integer(0, 100),
    rememberVolume: boolean(),
    lastVolume: integer(0, 100),
    autoPlayNextEpisode: boolean(),
    forceProxy: boolean(),
    forceTranscode: boolean(),
    forceVideoTranscode: boolean(),
    forceRemux: boolean(),
    autoTranscode: boolean(),
    streamFormat: choice(['m3u8', 'ts']),
    epgRefreshInterval: {
        accepts: value => intervalHours(value) !== null,
        description: `must be a whole number of hours from 0 to ${MAX_SYNC_INTERVAL_HOURS}`
    },
    automaticUpdateChecks: boolean(),
    userAgentPreset: choice(['chrome', 'vlc', 'tivimate', 'custom']),
    userAgentCustom: { accepts: isUserAgent, description: 'must be a valid single-line User-Agent string' },
    hwEncoder: choice(['auto', 'nvenc', 'amf', 'qsv', 'vaapi', 'software']),
    maxResolution: choice(['480p', '720p', '1080p', '4k']),
    quality: choice(['low', 'medium', 'high']),
    audioMixPreset: choice(['auto', 'itu', 'night', 'cinematic', 'passthrough']),
    probeCacheTTL: integer(0),
    seriesProbeCacheDays: integer(0),
    // Retained for compatibility with data and clients from older releases.
    epgDays: integer(0),
    upscaleEnabled: boolean(),
    upscaleMethod: choice(['hardware', 'software']),
    upscaleTarget: choice(['720p', '1080p', '4k']),
    authLogRetentionDays: integer(MIN_RETENTION_DAYS, MAX_RETENTION_DAYS),
    authLogMaxEntries: integer(MIN_MAX_ENTRIES, MAX_MAX_ENTRIES)
});

// Stored settings that only a dedicated endpoint may change. They survive the
// startup repair. The generic settings endpoint still accepts a valid value,
// so the settings it returns can be sent back, but never applies it.
const protectedFieldRules = Object.freeze({
    requireLocalMfa: boolean()
});

class SettingsValidationError extends Error {
    constructor(setting, description) {
        super(`${setting} ${description}`);
        this.setting = setting;
    }
}

function validateNavigation(value) {
    if (!isRecord(value)) throw new SettingsValidationError('navigation', 'must be an object');
    for (const [key, field] of Object.entries(value)) {
        const name = `navigation.${key}`;
        if (key === 'landingPage') {
            if (!NAVIGATION_PAGES.includes(field)) {
                throw new SettingsValidationError(name, choice(NAVIGATION_PAGES).description);
            }
        } else if (key === 'visibleTabs') {
            if (!isRecord(field)) throw new SettingsValidationError(name, 'must be an object');
            for (const [tab, visible] of Object.entries(field)) {
                const tabName = `${name}.${tab}`;
                if (!NAVIGATION_PAGES.includes(tab)) throw new SettingsValidationError(tabName, 'is not a recognized setting');
                if (!isBoolean(visible)) throw new SettingsValidationError(tabName, 'must be true or false');
            }
        } else {
            throw new SettingsValidationError(name, 'is not a recognized setting');
        }
    }
}

function validateSettingsPatch(patch) {
    if (!isRecord(patch)) throw new SettingsValidationError('settings', 'must be an object');
    for (const [key, value] of Object.entries(patch)) {
        if (key === 'navigation') {
            validateNavigation(value);
            continue;
        }
        const rules = Object.hasOwn(fieldRules, key) ? fieldRules : protectedFieldRules;
        if (!Object.hasOwn(rules, key)) throw new SettingsValidationError(key, 'is not a recognized setting');
        const rule = rules[key];
        if (!rule.accepts(value)) throw new SettingsValidationError(key, rule.description);
    }
}

function repairNavigation(value) {
    const repaired = {};
    if (NAVIGATION_PAGES.includes(value.landingPage)) repaired.landingPage = value.landingPage;
    if (isRecord(value.visibleTabs)) {
        repaired.visibleTabs = Object.fromEntries(Object.entries(value.visibleTabs)
            .filter(([tab, visible]) => NAVIGATION_PAGES.includes(tab) && isBoolean(visible)));
    }
    return repaired;
}

function repairStoredSettings(stored, defaults) {
    if (!isRecord(stored)) return defaults;
    const repaired = {};
    for (const [key, value] of Object.entries(stored)) {
        if (key === 'navigation') {
            repaired.navigation = isRecord(value) ? repairNavigation(value) : defaults.navigation;
        } else if (Object.hasOwn(protectedFieldRules, key)) {
            repaired[key] = protectedFieldRules[key].accepts(value) ? value : defaults[key];
        } else if (Object.hasOwn(fieldRules, key)) {
            if (fieldRules[key].accepts(value)) {
                repaired[key] = value;
            } else if (
                (key === 'authLogRetentionDays' || key === 'authLogMaxEntries')
                && (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
            ) {
                // Preserve the effective retention policy old versions applied to numeric values.
                repaired[key] = normalizeRetentionSettings({ [key]: value })[key];
            } else if (Object.hasOwn(defaults, key)) {
                repaired[key] = defaults[key];
            }
        }
    }
    return repaired;
}

module.exports = {
    HOUR_MS, intervalHours, NAVIGATION_PAGES, SettingsValidationError, validateSettingsPatch, repairStoredSettings
};
