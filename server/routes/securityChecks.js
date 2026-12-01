const { rateLimit } = require('express-rate-limit');
const auth = require('../auth');
const twoFactorAuth = require('../services/twoFactorAuth');
const {
    passwordIdentityLimiter,
    twoFactorLimiter
} = require('../services/authRateLimiter');

const REAUTH_PASSKEY_PURPOSE = 'reauthentication';

function noStore(req, res, next) {
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    res.set('Referrer-Policy', 'no-referrer');
    next();
}

/**
 * A coarse per-client request budget for account-security endpoints. The
 * per-account attempt limiters below still bound guessing; this caps the
 * overall request volume, including endpoints that create challenges.
 */
function createSecurityRequestLimiter() {
    return rateLimit({
        limit: 300,
        windowMs: 15 * 60 * 1000,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: { error: 'Too many account security requests. Try again shortly.' }
    });
}

function enforceLimiter(res, limiter, key) {
    const state = limiter.check(key);
    if (state.allowed) return true;
    res.set('Retry-After', String(Math.max(1, Math.ceil(state.retryAfterMs / 1000))));
    res.status(429).json({ error: 'Too many authentication attempts. Try again later.' });
    return false;
}

function respondError(res, error, fallback) {
    const status = error.statusCode || 500;
    if (status === 500) return res.status(status).json({ error: fallback });
    const body = { error: error.message };
    if (typeof error.code === 'string') body.code = error.code;
    return res.status(status).json(body);
}

async function verifyPasswordReauthentication(req, res, user) {
    const key = `reauth:${user.id}`;
    if (!enforceLimiter(res, passwordIdentityLimiter, key)) return false;
    if (!user.passwordHash || !await auth.verifyPassword(String(req.body.password || ''), user.passwordHash)) {
        passwordIdentityLimiter.recordFailure(key);
        res.status(401).json({ error: 'Password verification failed.' });
        return false;
    }
    passwordIdentityLimiter.reset(key);
    return true;
}

/**
 * Sensitive account changes require one of the account's current second
 * factors in addition to the password, whenever any second factor exists.
 * A passkey assertion must answer the challenge from /2fa/reauth/passkey-options.
 */
async function verifyExistingFactor(req, res, user) {
    if (!twoFactorAuth.hasSecondFactor(user)) return true;
    const key = `factor:${user.id}`;
    if (!enforceLimiter(res, twoFactorLimiter, key)) return false;

    let challengeId = null;
    if (req.body.credentialType === 'passkey' && req.session) {
        challengeId = req.session.passkeyReauthChallengeId || null;
        delete req.session.passkeyReauthChallengeId;
    }
    const valid = await twoFactorAuth.verifyCredential(user, {
        type: req.body.credentialType,
        credential: req.body.credential,
        challengeId,
        purpose: REAUTH_PASSKEY_PURPOSE
    });
    if (!valid) {
        twoFactorLimiter.recordFailure(key);
        res.status(401).json({ error: 'Two-factor verification failed.' });
        return false;
    }
    twoFactorLimiter.reset(key);
    return true;
}

module.exports = {
    REAUTH_PASSKEY_PURPOSE,
    createSecurityRequestLimiter,
    enforceLimiter,
    noStore,
    respondError,
    verifyExistingFactor,
    verifyPasswordReauthentication
};
