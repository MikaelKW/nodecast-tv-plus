const db = require('../db');
const twoFactorAuth = require('./twoFactorAuth');
const mfaOnboarding = require('./mfaOnboarding');

const ENROLLMENT_REQUIRED_CODE = 'MFA_ENROLLMENT_REQUIRED';

/**
 * Requests an account may still make while it must add a second factor:
 * reading its own account, choosing in the onboarding prompt, and the
 * authenticator-app and passkey enrollment steps. Session status and sign-out
 * do not require authentication and are always available.
 */
const ENROLLMENT_ROUTES = Object.freeze([
    ['GET', '/api/auth/me'],
    ['PUT', '/api/auth/me/mfa-onboarding'],
    ['GET', '/api/auth/2fa/status'],
    ['POST', '/api/auth/2fa/enroll'],
    ['POST', '/api/auth/2fa/confirm'],
    ['POST', '/api/auth/2fa/reauth/passkey-options'],
    ['GET', '/api/auth/passkeys'],
    ['POST', '/api/auth/passkeys/registration/options'],
    ['POST', '/api/auth/passkeys/registration/verify']
]);

/**
 * The requirement covers password sign-ins, so it applies to every account
 * with a password, including local accounts linked to SSO.
 */
function isLocalAccount(user) {
    return Boolean(user?.passwordHash);
}

/**
 * The requirement only applies while at least one method can be added. If
 * TOTP_ENCRYPTION_KEY is removed and passkeys become unavailable, enforcement
 * stops instead of locking accounts out.
 */
function methodsAvailable() {
    return mfaOnboarding.canAddSecondFactor();
}

/**
 * Read the setting with the strict loader: a storage error must surface as an
 * error, not as the default settings, or the requirement would silently stop
 * applying while the file cannot be read.
 */
async function settingEnabled() {
    const current = await db.settings.getStrict();
    return current.requireLocalMfa === true;
}

/** Whether the administrator setting is on and can currently be enforced. */
async function isEnforced() {
    return methodsAvailable() && await settingEnabled();
}

/**
 * A local account without a passkey or authenticator app must add one before
 * it can use the application. The exemption for SSO follows the sign-in, not
 * the account: a session started through SSO relies on the identity
 * provider, while a password sign-in to the same linked account does not.
 */
async function isEnrollmentRequired(user, session = null) {
    if (session?.signInMethod === 'sso') return false;
    if (!isLocalAccount(user) || twoFactorAuth.hasSecondFactor(user)) return false;
    return isEnforced();
}

function requestPath(req) {
    return `${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, '') || '/';
}

function isEnrollmentRoute(req) {
    const path = requestPath(req);
    return ENROLLMENT_ROUTES.some(([method, route]) => method === req.method && route === path);
}

/**
 * Access policy applied after authentication. Returns a denial for accounts
 * that must enroll first, or null to continue.
 */
function accessPolicy(req) {
    if (req.user?.mfaEnrollmentRequired !== true || isEnrollmentRoute(req)) return null;
    return {
        status: 403,
        body: {
            code: ENROLLMENT_REQUIRED_CODE,
            error: 'Your administrator requires two-factor authentication. Add a passkey or an authenticator app to continue.'
        }
    };
}

/** Requirement state for the administrator settings page. */
async function describe() {
    const required = await settingEnabled();
    const available = methodsAvailable();
    return { required, methodsAvailable: available, enforced: required && available };
}

module.exports = {
    ENROLLMENT_REQUIRED_CODE,
    ENROLLMENT_ROUTES,
    accessPolicy,
    describe,
    isEnforced,
    isEnrollmentRequired,
    isLocalAccount,
    methodsAvailable
};
