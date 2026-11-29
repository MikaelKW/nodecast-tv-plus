const fs = require('fs/promises');
const path = require('path');
const { constants, existsSync, mkdirSync } = require('fs');
const { normalizePreferences } = require('../public/js/components/SubtitlePreferences');
const { normalizeRetentionSettings: normalizeAuthLogSettings } = require('./services/authAudit');

// Ensure data directory exists (sync is fine for startup)
const dataDir = process.env.NODECAST_DATA_DIR
  ? path.resolve(process.env.NODECAST_DATA_DIR)
  : path.join(__dirname, '..', 'data');
if (!existsSync(dataDir)) {
  mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'db.json');

function getEmptyDb() {
  return {
    sources: [],
    hiddenItems: [],
    favorites: [],
    settings: getDefaultSettings(),
    users: [],
    nextId: 1
  };
}

// Writes use this strict reader so a damaged or temporarily unreadable file
// cannot be replaced with an empty database after an apparently successful edit.
async function readDbForMutation() {
  try {
    const fileContent = await fs.readFile(dbPath, 'utf-8');
    const data = JSON.parse(fileContent);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid database document');
    }
    return {
      ...data,
      sources: data.sources || [],
      hiddenItems: data.hiddenItems || [],
      favorites: data.favorites || [],
      settings: data.settings || getDefaultSettings(),
      users: data.users || [],
      nextId: data.nextId || 1
    };
  } catch (error) {
    if (error.code === 'ENOENT') return getEmptyDb();
    throw error;
  }
}

// Preserve the existing read-only fallback behavior. Mutations never use it.
async function loadDb() {
  try {
    return await readDbForMutation();
  } catch (err) {
    console.error('Error loading database:', err);
    return getEmptyDb();
  }
}

async function checkHealth() {
  await fs.access(dataDir, constants.R_OK | constants.W_OK);
  try {
    const fileContent = await fs.readFile(dbPath, 'utf-8');
    JSON.parse(fileContent);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return true;
}

// Default settings
function getDefaultSettings() {
  return {
    // Require local accounts to add a passkey or authenticator app. Changed
    // only through the dedicated administrator endpoint, never the generic one.
    requireLocalMfa: false,
    arrowKeysChangeChannel: true,
    overlayDuration: 5,
    defaultVolume: 80,
    rememberVolume: true,
    lastVolume: 80,
    autoPlayNextEpisode: false,
    forceProxy: false,
    forceTranscode: false, // Force Audio Transcode
    forceVideoTranscode: false, // Force Video Transcode
    forceRemux: false,
    autoTranscode: true,
    streamFormat: 'm3u8',
    epgRefreshInterval: '24',
    automaticUpdateChecks: true,
    // User-Agent settings
    userAgentPreset: 'chrome',    // chrome | vlc | tivimate | custom
    userAgentCustom: '',          // Custom UA string when preset is 'custom'
    // Transcoding settings
    hwEncoder: 'auto',            // auto | nvenc | amf | qsv | vaapi | software
    maxResolution: '1080p',       // 4k | 1080p | 720p | 480p
    quality: 'medium',            // high | medium | low
    audioMixPreset: 'auto',       // auto | itu | night | cinematic | passthrough
    // Probe cache settings  
    probeCacheTTL: 300,           // 5 minutes for URL probe cache
    seriesProbeCacheDays: 7,       // 7 days for series episode probe cache
    // Upscaling settings
    upscaleEnabled: false,
    upscaleMethod: 'hardware',    // hardware | software
    upscaleTarget: '1080p',       // 1080p | 4k | 720p
    // Authentication audit log retention
    authLogRetentionDays: 90,     // 1-3650
    authLogMaxEntries: 50000,     // 1000-1000000
    navigation: getDefaultNavigationSettings()
  };
}

const NAVIGATION_PAGES = Object.freeze(['home', 'live', 'guide', 'movies', 'series']);

function getDefaultNavigationSettings() {
  return {
    landingPage: 'home',
    visibleTabs: Object.fromEntries(NAVIGATION_PAGES.map(page => [page, true]))
  };
}

function normalizeNavigationSettings(navigation = {}) {
  const defaults = getDefaultNavigationSettings();
  const requestedVisibility = navigation?.visibleTabs || {};
  const visibleTabs = Object.fromEntries(NAVIGATION_PAGES.map(page => [
    page,
    requestedVisibility[page] === undefined
      ? defaults.visibleTabs[page]
      : requestedVisibility[page] !== false
  ]));

  // Keep at least one primary destination available, including for viewers
  // who do not have access to the Settings page.
  if (!NAVIGATION_PAGES.some(page => visibleTabs[page])) {
    visibleTabs.home = true;
  }

  const requestedLandingPage = NAVIGATION_PAGES.includes(navigation?.landingPage)
    ? navigation.landingPage
    : defaults.landingPage;
  const landingPage = visibleTabs[requestedLandingPage]
    ? requestedLandingPage
    : NAVIGATION_PAGES.find(page => visibleTabs[page]);

  return { landingPage, visibleTabs };
}

// User-Agent presets
const USER_AGENT_PRESETS = {
  chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  vlc: 'VLC/3.0.20 LibVLC/3.0.20',
  tivimate: 'TiviMate/4.7.0',
};

function getUserAgent(settings) {
  if (settings.userAgentPreset === 'custom' && settings.userAgentCustom) {
    return settings.userAgentCustom;
  }
  return USER_AGENT_PRESETS[settings.userAgentPreset] || USER_AGENT_PRESETS.chrome;
}

// Queue the entire read-modify-write transaction, not only the file write.
let mutationQueue = Promise.resolve();
const tmpPath = dbPath + '.tmp';

async function writeDb(data) {
  try {
    const jsonString = JSON.stringify(data, null, 2);
    // Rename keeps readers from observing a partially written JSON file.
    await fs.writeFile(tmpPath, jsonString);
    // Windows can briefly lock the destination while another request reads it.
    // Retry only transient rename errors; persistent failures still reach the caller.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tmpPath, dbPath);
        break;
      } catch (error) {
        if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 10 * (2 ** attempt)));
      }
    }
  } catch (err) {
    console.error('Error writing database:', err);
    try { await fs.unlink(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function queueMutation(operation) {
  const result = mutationQueue.then(operation);
  // A rejected operation must not poison later writes, but its own caller
  // must receive the error instead of an incorrect success response.
  mutationQueue = result.catch(() => {});
  return result;
}

async function mutateDb(mutator) {
  return queueMutation(async () => {
    const data = await readDbForMutation();
    const outcome = await mutator(data);
    if (outcome?.changed !== false) await writeDb(data);
    return outcome?.result;
  });
}

const DEFAULT_SOURCE_CONTENT_VISIBILITY = Object.freeze({
  live: true,
  movies: true,
  series: true
});

function normalizeSourceContentVisibility(visibility = {}) {
  return {
    live: visibility.live === undefined ? DEFAULT_SOURCE_CONTENT_VISIBILITY.live : visibility.live !== false,
    movies: visibility.movies === undefined ? DEFAULT_SOURCE_CONTENT_VISIBILITY.movies : visibility.movies !== false,
    series: visibility.series === undefined ? DEFAULT_SOURCE_CONTENT_VISIBILITY.series : visibility.series !== false
  };
}

function normalizeSource(source) {
  if (!source) return source;
  return {
    ...source,
    contentVisibility: normalizeSourceContentVisibility(source.contentVisibility)
  };
}

function sourceConnectionRevision(source) {
  return Number.isSafeInteger(source?.connectionRevision) && source.connectionRevision >= 0
    ? source.connectionRevision : 0;
}

// Source CRUD operations
const sources = {
  async getAll() {
    const db = await loadDb();
    return db.sources.map(normalizeSource);
  },

  async getById(id) {
    const db = await loadDb();
    return normalizeSource(db.sources.find(s => s.id === parseInt(id)));
  },

  async getByType(type) {
    const db = await loadDb();
    return db.sources.filter(s => s.type === type && s.enabled).map(normalizeSource);
  },

  async create(source) {
    return mutateDb(db => {
      const newSource = {
        id: db.nextId++,
        ...source,
        connectionRevision: 0,
        contentVisibility: normalizeSourceContentVisibility(source.contentVisibility),
        enabled: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      db.sources.push(newSource);
      return { result: newSource };
    });
  },

  async update(id, updates) {
    return mutateDb(db => {
      const index = db.sources.findIndex(s => s.id === parseInt(id));
      if (index === -1) return { changed: false, result: null };

      const previous = db.sources[index];
      const connectionChanged = ['type', 'url', 'username', 'password'].some(key => (
        Object.hasOwn(updates, key) && String(updates[key] ?? '') !== String(previous[key] ?? '')
      ));
      const revision = sourceConnectionRevision(previous);
      if (connectionChanged && revision === Number.MAX_SAFE_INTEGER) throw new Error('Source revision exhausted');

      const contentVisibility = updates.contentVisibility
        ? normalizeSourceContentVisibility({
            ...db.sources[index].contentVisibility,
            ...updates.contentVisibility
          })
        : normalizeSourceContentVisibility(db.sources[index].contentVisibility);

      db.sources[index] = {
        ...db.sources[index],
        ...updates,
        connectionRevision: revision + (connectionChanged ? 1 : 0),
        catalogueBaseline: connectionChanged ? undefined : previous.catalogueBaseline,
        contentVisibility,
        updated_at: new Date().toISOString()
      };
      return { result: normalizeSource(db.sources[index]) };
    });
  },

  async recordCatalogueImport(id, revision) {
    return mutateDb(db => {
      const source = db.sources.find(item => item.id === Number(id));
      if (!source || sourceConnectionRevision(source) !== revision) return { changed: false, result: false };
      source.catalogueBaseline = { connectionRevision: revision, completedAt: Date.now() };
      return { result: true };
    });
  },

  async delete(id) {
    return mutateDb(db => {
      db.sources = db.sources.filter(s => s.id !== parseInt(id));
      // Also delete related hidden items and favorites.
      db.hiddenItems = db.hiddenItems.filter(h => h.source_id !== parseInt(id));
      db.favorites = db.favorites.filter(f => f.source_id !== parseInt(id));
    });
  },

  async toggleEnabled(id) {
    return mutateDb(db => {
      const source = db.sources.find(s => s.id === parseInt(id));
      if (!source) return { changed: false, result: undefined };
      source.enabled = !source.enabled;
      source.updated_at = new Date().toISOString();
      return { result: normalizeSource(source) };
    });
  }
};

// Hidden items operations
const hiddenItems = {
  async getAll(sourceId = null) {
    const db = await loadDb();
    if (sourceId) {
      return db.hiddenItems.filter(h => h.source_id === parseInt(sourceId));
    }
    return db.hiddenItems;
  },

  async hide(sourceId, itemType, itemId) {
    return mutateDb(db => {
      const exists = db.hiddenItems.find(
        h => h.source_id === parseInt(sourceId) && h.item_type === itemType && h.item_id === itemId
      );
      if (exists) return { changed: false };
      db.hiddenItems.push({
        id: db.nextId++,
        source_id: parseInt(sourceId),
        item_type: itemType,
        item_id: itemId
      });
    });
  },

  async show(sourceId, itemType, itemId) {
    return mutateDb(db => {
      const originalLength = db.hiddenItems.length;
      db.hiddenItems = db.hiddenItems.filter(
        h => !(h.source_id === parseInt(sourceId) && h.item_type === itemType && h.item_id === itemId)
      );
      return { changed: db.hiddenItems.length !== originalLength };
    });
  },

  async isHidden(sourceId, itemType, itemId) {
    const db = await loadDb();
    return db.hiddenItems.some(
      h => h.source_id === parseInt(sourceId) && h.item_type === itemType && h.item_id === itemId
    );
  },

  async bulkHide(items) {
    return mutateDb(db => {
      let modified = false;
      items.forEach(item => {
        const { sourceId, itemType, itemId } = item;
        const exists = db.hiddenItems.find(
          h => h.source_id === parseInt(sourceId) && h.item_type === itemType && h.item_id === itemId
        );

        if (!exists) {
          db.hiddenItems.push({
            id: db.nextId++,
            source_id: parseInt(sourceId),
            item_type: itemType,
            item_id: itemId
          });
          modified = true;
        }
      });
      return { changed: modified, result: true };
    });
  },

  async bulkShow(items) {
    return mutateDb(db => {
      const initialLength = db.hiddenItems.length;
      const toRemove = new Set(items.map(i => `${i.sourceId}:${i.itemType}:${i.itemId}`));
      db.hiddenItems = db.hiddenItems.filter(h =>
        !toRemove.has(`${h.source_id}:${h.item_type}:${h.item_id}`)
      );
      return { changed: db.hiddenItems.length !== initialLength, result: true };
    });
  }
};

// Favorites operations
const favorites = {
  async getAll(sourceId = null, itemType = null) {
    const db = await loadDb();
    let results = db.favorites;
    if (sourceId) {
      results = results.filter(f => f.source_id === parseInt(sourceId));
    }
    if (itemType) {
      results = results.filter(f => f.item_type === itemType);
    }
    return results;
  },

  async add(sourceId, itemId, itemType = 'channel') {
    return mutateDb(db => {
      const exists = db.favorites.find(
        f => f.source_id === parseInt(sourceId) && f.item_id === String(itemId) && f.item_type === itemType
      );
      if (exists) return { changed: false, result: true };
      db.favorites.push({
        id: db.nextId++,
        source_id: parseInt(sourceId),
        item_id: String(itemId),
        item_type: itemType, // 'channel', 'movie', 'series'
        created_at: new Date().toISOString()
      });
      return { result: true };
    });
  },

  async remove(sourceId, itemId, itemType = 'channel') {
    return mutateDb(db => {
      const originalLength = db.favorites.length;
      db.favorites = db.favorites.filter(
        f => !(f.source_id === parseInt(sourceId) && f.item_id === String(itemId) && f.item_type === itemType)
      );
      return { changed: db.favorites.length !== originalLength, result: true };
    });
  },

  async isFavorite(sourceId, itemId, itemType = 'channel') {
    const db = await loadDb();
    return db.favorites.some(
      f => f.source_id === parseInt(sourceId) && f.item_id === String(itemId) && f.item_type === itemType
    );
  }
};

// Settings operations
const settings = {
  async get() {
    const db = await loadDb();
    const currentSettings = { ...getDefaultSettings(), ...db.settings };
    currentSettings.navigation = normalizeNavigationSettings(db.settings?.navigation);
    return currentSettings;
  },

  /**
   * Like get(), but rejects when db.json exists and cannot be read or parsed
   * instead of falling back to defaults. Use it before destructive actions
   * that depend on a saved setting, such as pruning by retention.
   */
  async getStrict() {
    const db = await readDbForMutation();
    return { ...getDefaultSettings(), ...db.settings };
  },

  async update(newSettings) {
    return mutateDb(db => {
      const updates = { ...newSettings };
      if (Object.prototype.hasOwnProperty.call(updates, 'automaticUpdateChecks')) {
        updates.automaticUpdateChecks = updates.automaticUpdateChecks === true;
      }
      // The MFA requirement has its own endpoint with lockout safeguards.
      delete updates.requireLocalMfa;
      for (const key of ['authLogRetentionDays', 'authLogMaxEntries']) {
        if (Object.prototype.hasOwnProperty.call(updates, key)) {
          updates[key] = normalizeAuthLogSettings({ ...db.settings, ...updates })[key];
        }
      }
      if (Object.prototype.hasOwnProperty.call(updates, 'navigation')) {
        updates.navigation = normalizeNavigationSettings({
          ...normalizeNavigationSettings(db.settings?.navigation),
          ...updates.navigation,
          visibleTabs: {
            ...normalizeNavigationSettings(db.settings?.navigation).visibleTabs,
            ...(updates.navigation?.visibleTabs || {})
          }
        });
      }
      db.settings = { ...db.settings, ...updates };
      const currentSettings = { ...getDefaultSettings(), ...db.settings };
      currentSettings.navigation = normalizeNavigationSettings(db.settings?.navigation);
      return { result: currentSettings };
    });
  },

  async reset() {
    return mutateDb(db => {
      // Resetting preferences never silently lifts a security requirement.
      const requireLocalMfa = db.settings?.requireLocalMfa === true;
      db.settings = { ...getDefaultSettings(), requireLocalMfa };
      return { result: db.settings };
    });
  },

  /**
   * Turn the local-account MFA requirement on or off. Turning it on needs at
   * least one available method, and the administrator making the change must
   * already have a second factor, so the change never shuts its author out.
   * The administrator's security state must still be the one they verified.
   */
  async setLocalMfaRequired(required, { actorId, actorAuthEpoch, methodsAvailable = false } = {}) {
    return mutateDb(db => {
      const enable = required === true;
      if (enable) {
        if (!methodsAvailable) {
          throw createRequirementError(
            'Two-factor authentication cannot be required because no method is available on this server. Configure TOTP_ENCRYPTION_KEY or passkeys first.',
            'MFA_METHODS_UNAVAILABLE'
          );
        }
      }
      const actor = db.users.find(candidate => candidate.id === actorId);
      if (!actor) throw createSecurityStateChangedError();
      requireVerifiedAuthEpoch(actor, actorAuthEpoch);
      if (enable) {
        if (!hasSecondFactor(actor)) {
          throw createRequirementError(
            'Add a passkey or an authenticator app to your own account before requiring two-factor authentication.',
            'ADMIN_SECOND_FACTOR_REQUIRED'
          );
        }
      }
      const changed = (db.settings?.requireLocalMfa === true) !== enable;
      db.settings = { ...db.settings, requireLocalMfa: enable };
      return { changed, result: { required: enable } };
    });
  }
};

function getUsernameKey(username) {
  return typeof username === 'string' ? username.toLowerCase() : null;
}

function createUsernameConflictError() {
  const error = new Error('Username already exists');
  error.code = 'USERNAME_EXISTS';
  return error;
}

function createLastAdminError(message) {
  const error = new Error(message);
  error.code = 'LAST_ADMIN';
  return error;
}

function normalizeLiveTvPreferences(value = {}) {
  return {
    layout: value?.layout === 'flat' ? 'flat' : 'grouped',
    order: value?.order === 'alphabetical' ? 'alphabetical' : 'channel-number',
    autoPlayOnStartup: value?.autoPlayOnStartup === true,
    startupChannelMode: value?.startupChannelMode === 'first-channel'
      ? 'first-channel'
      : 'last-active'
  };
}

function normalizeLastLiveChannel(value) {
  const sourceId = Number(value?.sourceId);
  const itemId = typeof value?.itemId === 'string' ? value.itemId.trim() : '';
  if (!Number.isSafeInteger(sourceId) || sourceId < 1 || !itemId || itemId.length > 512) {
    return null;
  }
  return { sourceId, itemId };
}

function userPasskeys(user) {
  return Array.isArray(user?.passkeys) ? user.passkeys : [];
}

function hasTotpFactor(user) {
  return Boolean(user?.totp?.enabled && user.totp.encryptedSecret);
}

function hasSecondFactor(user) {
  return hasTotpFactor(user) || userPasskeys(user).length > 0;
}

// Recovery codes were originally stored inside the TOTP record. They are now
// independent of any single factor; older records are read in place and moved
// on the next security change, so upgrading needs no manual migration.
function recoveryCodeHashes(user) {
  if (Array.isArray(user?.recoveryCodes?.hashes)) return user.recoveryCodes.hashes;
  if (Array.isArray(user?.totp?.recoveryCodeHashes)) return user.totp.recoveryCodeHashes;
  return [];
}

function migrateLegacyRecoveryCodes(user) {
  if (!user.totp || !Object.hasOwn(user.totp, 'recoveryCodeHashes')) return;
  if (!Array.isArray(user.recoveryCodes?.hashes)) {
    user.recoveryCodes = {
      hashes: Array.isArray(user.totp.recoveryCodeHashes) ? [...user.totp.recoveryCodeHashes] : [],
      createdAt: user.totp.enabledAt || new Date().toISOString()
    };
  }
  delete user.totp.recoveryCodeHashes;
}

function setRecoveryCodesIfMissing(user, hashes) {
  if (!Array.isArray(hashes) || hashes.length === 0 || recoveryCodeHashes(user).length > 0) return false;
  user.recoveryCodes = { hashes: [...hashes], createdAt: new Date().toISOString() };
  return true;
}

function removeOrphanedRecoveryCodes(user) {
  if (!hasSecondFactor(user)) delete user.recoveryCodes;
}

// Pending sign-in, re-authentication and registration challenges record this
// value and are rejected once it changes.
function advanceAuthEpoch(user) {
  user.authEpoch = (Number(user.authEpoch) || 0) + 1;
}

function authEpoch(user) {
  return Number(user?.authEpoch) || 0;
}

// Re-entering the password authorizes pending steps such as adding a passkey,
// enrolling an authenticator app or a protected change. Replacing the
// password voids those steps, so someone who only knew the previous password
// cannot complete them. Signed-in sessions are not affected.
function replacePasswordHash(user, passwordHash) {
  if (user.passwordHash === passwordHash) return;
  user.passwordHash = passwordHash;
  advanceAuthEpoch(user);
}

// Protected account changes pass the epoch of the security state they
// verified. The check runs inside the queued mutation, so a factor that is
// added, removed or reset after verification voids the change instead of
// letting it apply to a state that was never verified.
function requireVerifiedAuthEpoch(user, expectedAuthEpoch) {
  if (!Number.isInteger(expectedAuthEpoch)) {
    throw new TypeError('The verified authentication epoch is required.');
  }
  if (authEpoch(user) !== expectedAuthEpoch) throw createSecurityStateChangedError();
}

function createSecurityStateChangedError() {
  const error = new Error('Account security changed. Start again.');
  error.code = 'SECURITY_STATE_CHANGED';
  error.statusCode = 409;
  return error;
}

const SECOND_FACTOR_REQUIRED_MESSAGES = {
  passkey: 'Your administrator requires two-factor authentication. Add another passkey or an authenticator app before removing this one.',
  totp: 'Your administrator requires two-factor authentication. Replace your authenticator app, or add a passkey before disabling it.'
};

function createSecondFactorRequiredError(factor) {
  const error = new Error(SECOND_FACTOR_REQUIRED_MESSAGES[factor]);
  error.code = 'SECOND_FACTOR_REQUIRED';
  error.statusCode = 409;
  return error;
}

// While the administrator requires MFA, a local account cannot remove its
// last second factor. The mutations check this inside the queued update, so
// two concurrent removals cannot together leave the account without a factor.
// Routes run the same check before verifying credentials, so a refused
// removal never consumes a one-time recovery code.
function requireRemainingFactor(user, settings, remainsProtected, enforceable, factor) {
  if (!enforceable || remainsProtected) return;
  if (settings?.requireLocalMfa !== true) return;
  if (!user.passwordHash || user.oidcId) return;
  throw createSecondFactorRequiredError(factor);
}

function assertTotpRemovable(user, settings, enforceable) {
  requireRemainingFactor(user, settings, userPasskeys(user).length > 0, enforceable, 'totp');
}

function assertPasskeyRemovable(user, credentialId, settings, enforceable) {
  const remainsProtected = userPasskeys(user).some(passkey => passkey.id !== credentialId) || hasTotpFactor(user);
  requireRemainingFactor(user, settings, remainsProtected, enforceable, 'passkey');
}

function createRequirementError(message, code) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 409;
  return error;
}

function createPasskeyConflictError() {
  const error = new Error('This passkey is already registered.');
  error.code = 'PASSKEY_EXISTS';
  return error;
}

function toPublicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    oidcId: user.oidcId || null,
    email: user.email || null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    twoFactorEnabled: hasSecondFactor(user),
    totpEnabled: hasTotpFactor(user),
    passkeyCount: userPasskeys(user).length,
    subtitlePreferences: normalizePreferences(user.subtitlePreferences),
    liveTvPreferences: normalizeLiveTvPreferences(user.liveTvPreferences),
    lastLiveChannel: normalizeLastLiveChannel(user.lastLiveChannel)
  };
}

function mutateUserSecurity(id, mutator) {
  return mutateDb(async db => {
    const userIndex = db.users?.findIndex(u => u.id === parseInt(id));
    if (userIndex === -1 || userIndex === undefined) throw new Error('User not found');

    const user = db.users[userIndex];
    migrateLegacyRecoveryCodes(user);
    const outcome = await mutator(user, db);
    if (outcome?.changed !== false) {
      user.updatedAt = new Date().toISOString();
      // Adding any second factor completes MFA onboarding, so removing that
      // factor later does not bring the prompt back.
      if (hasSecondFactor(user)) delete user.mfaOnboardingPending;
    }
    return outcome;
  });
}

// User operations
const users = {
  toPublic: toPublicUser,

  async getAll() {
    const db = await loadDb();
    return db.users || [];
  },

  async getById(id) {
    const db = await loadDb();
    return db.users?.find(u => u.id === parseInt(id));
  },

  async getByUsername(username) {
    const db = await loadDb();
    const usernameKey = getUsernameKey(username);
    if (usernameKey === null) return undefined;

    const matches = (db.users || []).filter(u => getUsernameKey(u.username) === usernameKey);

    if (matches.length === 1) return matches[0];

    // Older databases may already contain names that differ only by case.
    // Preserve exact-case access so administrators can resolve the conflict,
    // but never guess which account was intended for a mixed-case login.
    return matches.find(u => u.username === username);
  },

  async getByOidcId(oidcId) {
    const db = await loadDb();
    return db.users?.find(u => u.oidcId === oidcId);
  },

  async getByEmail(email) {
    const db = await loadDb();
    return db.users?.find(u => u.email === email);
  },

  async create(userData) {
    return mutateDb(db => {
      const usernameKey = getUsernameKey(userData.username);
      if (db.users.some(u => getUsernameKey(u.username) === usernameKey)) {
        throw createUsernameConflictError();
      }

      const newUser = {
        id: db.nextId++,
        username: userData.username,
        // For OIDC users, passwordHash is optional.
        passwordHash: userData.passwordHash || null,
        role: userData.role || 'viewer',
        oidcId: userData.oidcId || null,
        email: userData.email || null,
        subtitlePreferences: normalizePreferences(userData.subtitlePreferences),
        liveTvPreferences: normalizeLiveTvPreferences(userData.liveTvPreferences),
        lastLiveChannel: normalizeLastLiveChannel(userData.lastLiveChannel),
        createdAt: new Date().toISOString()
      };
      // Only accounts created with this marker are offered MFA onboarding.
      // Accounts stored before the marker existed are treated as handled.
      if (userData.mfaOnboardingPending === true) newUser.mfaOnboardingPending = true;

      db.users.push(newUser);
      return { result: toPublicUser(newUser) };
    });
  },

  async update(id, updates) {
    return mutateDb(db => {
      const userIndex = db.users?.findIndex(u => u.id === parseInt(id));
      if (userIndex === -1 || userIndex === undefined) throw new Error('User not found');

      // Check the current queued snapshot so overlapping role changes and
      // deletions cannot each remove what they believe is an extra admin.
      if (db.users[userIndex].role === 'admin' && Object.hasOwn(updates, 'role') && updates.role !== 'admin') {
        const adminCount = db.users.filter(u => u.role === 'admin').length;
        if (adminCount <= 1) {
          throw createLastAdminError('Cannot remove admin role from the last admin user');
        }
      }

      if (updates.username && updates.username !== db.users[userIndex].username) {
        const usernameKey = getUsernameKey(updates.username);
        if (db.users.some((u, index) => index !== userIndex && getUsernameKey(u.username) === usernameKey)) {
          throw createUsernameConflictError();
        }
      }

      const { passwordHash, ...otherUpdates } = updates;
      db.users[userIndex] = {
        ...db.users[userIndex],
        ...otherUpdates,
        updatedAt: new Date().toISOString()
      };
      if (Object.hasOwn(updates, 'passwordHash')) replacePasswordHash(db.users[userIndex], passwordHash);
      return { result: toPublicUser(db.users[userIndex]) };
    });
  },

  async delete(id) {
    return mutateDb(db => {
      const userIndex = db.users?.findIndex(u => u.id === parseInt(id));
      if (userIndex === -1 || userIndex === undefined) throw new Error('User not found');

      const user = db.users[userIndex];
      if (user.role === 'admin') {
        const adminCount = db.users.filter(u => u.role === 'admin').length;
        if (adminCount <= 1) throw createLastAdminError('Cannot delete the last admin user');
      }

      db.users.splice(userIndex, 1);
      return { result: true };
    });
  },

  async count() {
    const db = await loadDb();
    return db.users?.length || 0;
  },

  async setTotpPending(id, pending, { expectedAuthEpoch } = {}) {
    return mutateUserSecurity(id, user => {
      requireVerifiedAuthEpoch(user, expectedAuthEpoch);
      user.totpPending = {
        enrollmentId: pending.enrollmentId,
        encryptedSecret: pending.encryptedSecret,
        expiresAt: pending.expiresAt,
        // Confirmation only succeeds while the account is still in the
        // security state that authorized the enrollment.
        authEpoch: expectedAuthEpoch,
        createdAt: new Date().toISOString()
      };
      return { result: true };
    });
  },

  async clearTotpPending(id, enrollmentId = null) {
    return mutateUserSecurity(id, user => {
      if (!user.totpPending || (enrollmentId && user.totpPending.enrollmentId !== enrollmentId)) {
        return { changed: false, result: false };
      }
      delete user.totpPending;
      return { result: true };
    });
  },

  async activateTotp(id, enrollmentId, recoveryCodeHashes, lastUsedStep) {
    return mutateUserSecurity(id, user => {
      const pending = user.totpPending;
      if (!pending || pending.enrollmentId !== enrollmentId || pending.expiresAt <= Date.now()) {
        return { changed: false, result: false };
      }
      if (pending.authEpoch !== authEpoch(user)) {
        delete user.totpPending;
        return { result: false };
      }

      user.totp = {
        enabled: true,
        encryptedSecret: pending.encryptedSecret,
        enabledAt: new Date().toISOString(),
        lastUsedStep
      };
      delete user.totpPending;
      const recoveryCodesIssued = setRecoveryCodesIfMissing(user, recoveryCodeHashes);
      advanceAuthEpoch(user);
      return { result: { recoveryCodesIssued } };
    });
  },

  async consumeTotpStep(id, step) {
    return mutateUserSecurity(id, user => {
      if (!user.totp?.enabled || (user.totp.lastUsedStep !== null && user.totp.lastUsedStep !== undefined && step <= user.totp.lastUsedStep)) {
        return { changed: false, result: false };
      }
      user.totp.lastUsedStep = step;
      return { result: true };
    });
  },

  async consumeRecoveryCode(id, recoveryCodeHash) {
    return mutateUserSecurity(id, user => {
      if (!hasSecondFactor(user)) return { changed: false, result: false };
      const hashes = user.recoveryCodes?.hashes || [];
      const index = hashes.indexOf(recoveryCodeHash);
      if (index === -1) return { changed: false, result: false };
      hashes.splice(index, 1);
      return { result: true };
    });
  },

  async replaceRecoveryCodes(id, recoveryCodeHashes, { expectedAuthEpoch } = {}) {
    return mutateUserSecurity(id, user => {
      requireVerifiedAuthEpoch(user, expectedAuthEpoch);
      if (!hasSecondFactor(user)) return { changed: false, result: false };
      user.recoveryCodes = { hashes: [...recoveryCodeHashes], createdAt: new Date().toISOString() };
      // The previous codes are revoked, so steps that one of them authorized
      // must not complete.
      advanceAuthEpoch(user);
      return { result: true };
    });
  },

  async completeMfaOnboarding(id) {
    return mutateUserSecurity(id, user => {
      if (!user.mfaOnboardingPending) return { changed: false, result: false };
      delete user.mfaOnboardingPending;
      return { result: true };
    });
  },

  /**
   * Remove the authenticator app. Recovery codes stay valid while passkeys
   * remain and are removed with the last second factor.
   */
  async disableTotp(id, { expectedAuthEpoch, requirementEnforceable = false } = {}) {
    return mutateUserSecurity(id, (user, db) => {
      requireVerifiedAuthEpoch(user, expectedAuthEpoch);
      if (!user.totp && !user.totpPending) return { changed: false, result: false };
      assertTotpRemovable(user, db.settings, requirementEnforceable);
      delete user.totp;
      delete user.totpPending;
      removeOrphanedRecoveryCodes(user);
      advanceAuthEpoch(user);
      return { result: { secondFactorEnabled: hasSecondFactor(user) } };
    });
  },

  /**
   * Administrator reset: removes every second factor and recovery code. The
   * administrator's own security state must still be the one they verified.
   */
  async resetSecondFactors(id, { actorId, actorAuthEpoch } = {}) {
    return mutateUserSecurity(id, (user, db) => {
      const actor = db.users.find(candidate => candidate.id === actorId);
      if (!actor) throw createSecurityStateChangedError();
      requireVerifiedAuthEpoch(actor, actorAuthEpoch);
      delete user.totp;
      delete user.totpPending;
      delete user.passkeys;
      delete user.recoveryCodes;
      advanceAuthEpoch(user);
      return { result: true };
    });
  },

  async getByPasskeyCredentialId(credentialId) {
    if (typeof credentialId !== 'string' || !credentialId) return undefined;
    const db = await loadDb();
    return db.users?.find(user => userPasskeys(user).some(passkey => passkey.id === credentialId));
  },

  /** Return the account's stable random WebAuthn user handle, creating it once. */
  async ensureWebauthnUserId(id, generate) {
    return mutateUserSecurity(id, (user, db) => {
      if (typeof user.webauthnUserId === 'string' && user.webauthnUserId) {
        return { changed: false, result: user.webauthnUserId };
      }
      let candidate;
      do {
        candidate = generate();
      } while (db.users.some(other => other.webauthnUserId === candidate));
      user.webauthnUserId = candidate;
      return { result: candidate };
    });
  },

  async addPasskey(id, passkey, { expectedAuthEpoch, webauthnUserId, recoveryCodeHashes: newRecoveryCodeHashes, maxPasskeys }) {
    return mutateUserSecurity(id, (user, db) => {
      if (!user.passwordHash || authEpoch(user) !== expectedAuthEpoch || user.webauthnUserId !== webauthnUserId) {
        return { changed: false, result: null };
      }
      if (db.users.some(other => userPasskeys(other).some(existing => existing.id === passkey.id))) {
        throw createPasskeyConflictError();
      }
      const passkeys = userPasskeys(user);
      if (passkeys.length >= maxPasskeys) return { changed: false, result: null };

      const stored = {
        id: passkey.id,
        publicKey: passkey.publicKey,
        counter: passkey.counter,
        transports: [...passkey.transports],
        deviceType: passkey.deviceType,
        backedUp: passkey.backedUp,
        name: passkey.name,
        createdAt: new Date().toISOString(),
        lastUsedAt: null
      };
      user.passkeys = [...passkeys, stored];
      const recoveryCodesIssued = setRecoveryCodesIfMissing(user, newRecoveryCodeHashes);
      advanceAuthEpoch(user);
      return { result: { passkey: stored, recoveryCodesIssued } };
    });
  },

  async renamePasskey(id, credentialId, name) {
    return mutateUserSecurity(id, user => {
      const passkey = userPasskeys(user).find(candidate => candidate.id === credentialId);
      if (!passkey) return { changed: false, result: null };
      if (passkey.name === name) return { changed: false, result: passkey };
      passkey.name = name;
      return { result: passkey };
    });
  },

  async removePasskey(id, credentialId, { expectedAuthEpoch, requirementEnforceable = false } = {}) {
    return mutateUserSecurity(id, (user, db) => {
      requireVerifiedAuthEpoch(user, expectedAuthEpoch);
      const passkeys = userPasskeys(user);
      const remaining = passkeys.filter(passkey => passkey.id !== credentialId);
      if (remaining.length === passkeys.length) return { changed: false, result: null };
      assertPasskeyRemovable(user, credentialId, db.settings, requirementEnforceable);
      if (remaining.length > 0) user.passkeys = remaining;
      else delete user.passkeys;
      removeOrphanedRecoveryCodes(user);
      advanceAuthEpoch(user);
      return {
        result: {
          remainingPasskeys: remaining.length,
          totpEnabled: hasTotpFactor(user),
          secondFactorEnabled: hasSecondFactor(user)
        }
      };
    });
  },

  /**
   * Verify an assertion and record its use in one queued transaction, so
   * concurrent sign-ins always compare against the latest signature counter.
   */
  async usePasskey(id, credentialId, verify, { expectedAuthEpoch = null } = {}) {
    return mutateUserSecurity(id, async user => {
      if (expectedAuthEpoch !== null && authEpoch(user) !== expectedAuthEpoch) {
        return { changed: false, result: false };
      }
      const passkey = userPasskeys(user).find(candidate => candidate.id === credentialId);
      if (!passkey) return { changed: false, result: false };
      const info = await verify(passkey);
      if (!info) return { changed: false, result: false };
      passkey.counter = info.newCounter;
      passkey.backedUp = Boolean(info.credentialBackedUp);
      passkey.deviceType = info.credentialDeviceType;
      passkey.lastUsedAt = new Date().toISOString();
      return { result: true };
    });
  }
};

module.exports = {
  loadDb,
  checkHealth,
  mutateDb,
  sources,
  sourceConnectionRevision,
  hiddenItems,
  favorites,
  settings,
  users,
  getDefaultSettings,
  getUserAgent,
  USER_AGENT_PRESETS,
  normalizeLiveTvPreferences,
  normalizeLastLiveChannel,
  userSecurity: {
    assertPasskeyRemovable,
    assertTotpRemovable,
    authEpoch,
    hasSecondFactor,
    hasTotpFactor,
    recoveryCodeHashes,
    replacePasswordHash,
    userPasskeys
  }
};
