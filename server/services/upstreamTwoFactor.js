const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const OTPAuth = require('otpauth');
const db = require('../db');
const securityConfig = require('../config/security');
const totpService = require('./totpService');

// NodeCast TV 2.2.8 encrypts each authenticator-app secret with AES-256-GCM
// as "enc:<iv>:<tag>:<ciphertext>" (hex). Its key is TOTP_ENCRYPTION_KEY when
// that is 64 hexadecimal characters, otherwise the totp.key file it creates
// in the data directory.
const UPSTREAM_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const UPSTREAM_SECRET_PATTERN = /^enc:([0-9a-f]{24}):([0-9a-f]{32}):([0-9a-f]+)$/i;
const BASE32_PATTERN = /^[A-Z2-7]{16,}=*$/;

const REASON_TEXT = {
    plus_key_missing: 'TOTP_ENCRYPTION_KEY is not set',
    previous_key_missing: 'the encryption key of NodeCast TV was not found (TOTP_ENCRYPTION_KEY or totp.key in the data directory)',
    previous_key_mismatch: 'the encryption key of NodeCast TV does not match the stored record',
    invalid_record: 'the stored record is not valid'
};

function upstreamKeys({ dataDir = db.dataDir, configuredKey = securityConfig.totpEncryptionSecret } = {}) {
    const keys = [];
    if (typeof configuredKey === 'string' && UPSTREAM_KEY_PATTERN.test(configuredKey)) {
        keys.push(Buffer.from(configuredKey, 'hex'));
    }
    try {
        const stored = fs.readFileSync(path.join(dataDir, 'totp.key'), 'utf8').trim();
        if (UPSTREAM_KEY_PATTERN.test(stored)) keys.push(Buffer.from(stored, 'hex'));
    } catch {
        // No key file: the record may still use TOTP_ENCRYPTION_KEY.
    }
    return keys;
}

function validSecret(secret) {
    const normalized = String(secret || '').replace(/\s/g, '').toUpperCase();
    if (!BASE32_PATTERN.test(normalized)) return null;
    try {
        OTPAuth.Secret.fromBase32(normalized);
        return normalized;
    } catch {
        return null;
    }
}

/** Return the plain secret of a NodeCast TV 2.2.8 record, or { reason }. */
function readUpstreamSecret(stored, keys) {
    if (typeof stored !== 'string' || !stored) return { reason: 'invalid_record' };
    const match = UPSTREAM_SECRET_PATTERN.exec(stored);
    if (!match) {
        // NodeCast TV accepts secrets stored before encryption was enabled.
        const secret = validSecret(stored);
        return secret ? { secret } : { reason: 'invalid_record' };
    }
    if (!keys.length) return { reason: 'previous_key_missing' };
    const [, ivHex, tagHex, ciphertextHex] = match;
    for (const key of keys) {
        try {
            const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
            decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
            const plain = Buffer.concat([decipher.update(Buffer.from(ciphertextHex, 'hex')), decipher.final()]).toString('utf8');
            const secret = validSecret(plain);
            return secret ? { secret } : { reason: 'invalid_record' };
        } catch {
            // The authentication tag rejects a wrong key; try the next one.
        }
    }
    return { reason: 'previous_key_mismatch' };
}

function convertAccount(user, keys) {
    const read = readUpstreamSecret(user.totpSecret, keys);
    if (!read.secret) return { reason: read.reason };
    if (!totpService.isAvailable()) return { reason: 'plus_key_missing' };
    return { encryptedSecret: totpService.encryptSecret(read.secret, user.id) };
}

/**
 * Carry authenticator apps from NodeCast TV 2.2.8 over to this format at
 * startup. Accounts that cannot be carried over keep requiring a second step
 * and are reported in the server log.
 */
async function carryOverUpstreamTwoFactor({ log = console, ...options } = {}) {
    const keys = upstreamKeys(options);
    const outcomes = await db.users.carryOverUpstreamTotp(user => convertAccount(user, keys));
    const carried = outcomes.filter(outcome => outcome.carriedOver);
    if (carried.length) {
        log.log(`[Security] Carried over the authenticator app of ${carried.length} account${carried.length === 1 ? '' : 's'} from NodeCast TV.`);
    }
    for (const outcome of outcomes.filter(item => !item.carriedOver)) {
        log.warn(`[Security] The authenticator app of account "${outcome.username}" from NodeCast TV could not be carried over: `
            + `${REASON_TEXT[outcome.reason] || REASON_TEXT.invalid_record}. Until it is carried over, the account signs in `
            + 'only with one of its recovery codes or after an administrator resets its two-factor authentication. '
            + 'The next start tries again.');
    }
    return outcomes;
}

module.exports = {
    carryOverUpstreamTwoFactor,
    readUpstreamSecret,
    upstreamKeys
};
