const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const passport = require('passport');
const { withBasePath } = require('./config/basePath');
const { Strategy: JwtStrategy, ExtractJwt } = require('passport-jwt');
const { Strategy: LocalStrategy } = require('passport-local');
const securityConfig = require('./config/security');
const { resolveOidcEndpoints } = require('./services/oidcDiscovery');

/**
 * Authentication and Authorization Module
 * Handles user authentication, session management, and role-based access control
 * Using Passport.js with JWT tokens
 */

const JWT_SECRET = securityConfig.jwtSecret;
const JWT_EXPIRY = '24h';

function parseCookies(req) {
    const header = req?.headers?.cookie;
    if (!header) return new Map();

    return header.split(';').reduce((cookies, part) => {
        const separator = part.indexOf('=');
        if (separator === -1) return cookies;

        const key = part.slice(0, separator).trim();
        if (!key || ['__proto__', 'prototype', 'constructor'].includes(key)) return cookies;
        const rawValue = part.slice(separator + 1).trim();
        try {
            cookies.set(key, decodeURIComponent(rawValue));
        } catch {
            cookies.set(key, rawValue);
        }
        return cookies;
    }, new Map());
}

function extractJwtFromCookie(req) {
    const cookies = parseCookies(req);
    return cookies.get(securityConfig.authCookieName)
        || cookies.get(securityConfig.legacyAuthCookieName)
        || null;
}

function useSecureCookie(req) {
    if (process.env.AUTH_COOKIE_SECURE === 'true') return true;
    if (process.env.AUTH_COOKIE_SECURE === 'false') return false;
    return Boolean(req.secure);
}

function getAuthCookieOptions(req) {
    return {
        httpOnly: true,
        sameSite: 'lax',
        secure: useSecureCookie(req),
        maxAge: securityConfig.authCookieMaxAgeMs,
        path: '/'
    };
}

function setAuthCookie(req, res, token) {
    res.cookie(securityConfig.authCookieName, token, getAuthCookieOptions(req));
}

function clearAuthCookie(req, res) {
    const options = getAuthCookieOptions(req);
    delete options.maxAge;
    res.clearCookie(securityConfig.authCookieName, options);
    res.clearCookie(securityConfig.legacyAuthCookieName, options);
}

function migrateLegacyAuthCookie(req, res, next) {
    const cookies = parseCookies(req);
    const currentToken = cookies.get(securityConfig.authCookieName);
    const legacyToken = cookies.get(securityConfig.legacyAuthCookieName);
    if (
        !currentToken
        && legacyToken
        && verifyToken(legacyToken)
    ) {
        setAuthCookie(req, res, legacyToken);
    }
    next();
}

/**
 * Hash password using bcrypt
 */
async function hashPassword(password) {
    const salt = await bcrypt.genSalt(10);
    return bcrypt.hash(password, salt);
}

/**
 * Verify password against hash
 */
async function verifyPassword(password, hash) {
    return bcrypt.compare(password, hash);
}

function newSessionId() {
    return crypto.randomBytes(18).toString('base64url');
}

/**
 * Generate a session token for the stored account record. The token carries
 * the account's current security epoch and a session ID, so the session ends
 * when the epoch advances or when that ID is signed out. Pass the session ID
 * to renew an existing session after a change made on the same device.
 *
 * `signInMethod` 'sso' marks a session that was started through single
 * sign-on. Policies that only apply to password sign-ins, such as a required
 * second factor, use it; other sessions carry no marker.
 */
function generateToken(user, { sessionId = newSessionId(), signInMethod = null } = {}) {
    return jwt.sign(
        {
            id: user.id,
            username: user.username,
            role: user.role,
            sid: sessionId,
            authEpoch: Number(user.authEpoch) || 0,
            ...(signInMethod === 'sso' ? { signIn: 'sso' } : {})
        },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRY }
    );
}

/**
 * Verify JWT token
 */
function verifyToken(token) {
    try {
        return jwt.verify(token, JWT_SECRET);
    } catch (err) {
        return null;
    }
}

/**
 * Return the verified token payload from the auth cookie or bearer header,
 * or null. Used where a route must identify the caller without requiring
 * authentication, such as sign-out.
 */
function getRequestTokenPayload(req) {
    const header = req?.headers?.authorization;
    const bearer = typeof header === 'string' && header.slice(0, 7).toLowerCase() === 'bearer '
        ? header.slice(7).trim()
        : null;
    // verifyToken() returns null for a missing, malformed, expired or forged
    // token, so every value is verified rather than pre-filtered.
    return verifyToken(bearer || extractJwtFromCookie(req));
}

/**
 * Configure Passport Local Strategy for username/password authentication
 */
function configureLocalStrategy(getUserByUsername, verifyUserPassword) {
    passport.use(new LocalStrategy(
        async (username, password, done) => {
            try {
                const user = await getUserByUsername(username);

                // The reason is only used for the administrator audit log.
                // Clients receive the same message for both cases.
                if (!user) {
                    return done(null, false, { message: 'Invalid credentials', reason: 'unknown_account' });
                }

                const isValid = await verifyUserPassword(password, user.passwordHash);

                if (!isValid) {
                    return done(null, false, { message: 'Invalid credentials', reason: 'invalid_password', user });
                }

                return done(null, user);
            } catch (err) {
                return done(err);
            }
        }
    ));
}

/**
 * Configure Passport JWT Strategy for token-based authentication
 */
function configureJwtStrategy(getUserById, isSessionCurrent, { describeAccess = null } = {}) {
    if (typeof isSessionCurrent !== 'function') {
        throw new TypeError('A session check is required.');
    }
    const options = {
        jwtFromRequest: ExtractJwt.fromExtractors([
            ExtractJwt.fromAuthHeaderAsBearerToken(),
            extractJwtFromCookie
        ]),
        secretOrKey: JWT_SECRET,
        passReqToCallback: true
    };

    passport.use(new JwtStrategy(options, async (req, payload, done) => {
        try {
            const user = await getUserById(payload.id);

            // Tokens issued before sessions carried an epoch and session ID
            // are rejected, as are sessions that were signed out or ended by
            // a security change.
            if (!user || !isSessionCurrent(user, payload)) {
                return done(null, false);
            }

            req.authSession = {
                sid: payload.sid,
                authEpoch: payload.authEpoch,
                signInMethod: payload.signIn === 'sso' ? 'sso' : null
            };
            const access = describeAccess ? await describeAccess(user, req.authSession) : {};
            return done(null, {
                ...access,
                id: user.id,
                username: user.username,
                role: user.role
            });
        } catch (err) {
            return done(err, false);
        }
    }));
}

/**
 * Configure Passport session serialization
 * Required for OIDC flow which uses sessions
 */
function configureSessionSerialization(getUserById) {
    passport.serializeUser((user, done) => {
        done(null, user.id);
    });

    passport.deserializeUser(async (id, done) => {
        try {
            const user = await getUserById(id);
            done(null, user);
        } catch (err) {
            done(err, null);
        }
    });
}

function idTokenClaims(idToken) {
    try {
        const payload = String(idToken || '').split('.')[1];
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return claims && typeof claims === 'object' ? claims : {};
    } catch {
        return {};
    }
}

/**
 * Configure Passport OpenID Connect Strategy
 */
async function configureOidcStrategy(resolveSignIn) {
    if (!process.env.OIDC_ISSUER_URL || !process.env.OIDC_CLIENT_ID || !process.env.OIDC_CLIENT_SECRET) {
        console.warn('OIDC configuration missing - SSO disabled');
        return false;
    }

    const { Strategy: OpenIDConnectStrategy } = require('passport-openidconnect');

    let endpoints;
    try {
        endpoints = await resolveOidcEndpoints({
            issuerUrl: process.env.OIDC_ISSUER_URL,
            authorizationUrl: process.env.OIDC_AUTH_URL,
            tokenUrl: process.env.OIDC_TOKEN_URL,
            userInfoUrl: process.env.OIDC_USERINFO_URL
        });
    } catch (error) {
        console.error(`[OIDC] Configuration failed - SSO disabled: ${error.message}`);
        return false;
    }

    passport.use(new OpenIDConnectStrategy({
        issuer: process.env.OIDC_ISSUER_URL,
        authorizationURL: endpoints.authorizationURL,
        tokenURL: endpoints.tokenURL,
        userInfoURL: endpoints.userInfoURL,
        clientID: process.env.OIDC_CLIENT_ID,
        clientSecret: process.env.OIDC_CLIENT_SECRET,
        callbackURL: process.env.OIDC_CALLBACK_URL || withBasePath('/api/auth/oidc/callback'),
        scope: ['openid', 'profile', 'email']
    },
        // Five parameters select the library's (issuer, profile, context,
        // idToken, done) form. The ID token has already been checked for
        // issuer, audience and expiry; its claims carry email_verified.
        async (issuer, profile, _context, idToken, done) => {
            try {
                const claims = idTokenClaims(idToken);
                const subject = typeof claims.sub === 'string' && claims.sub ? claims.sub : profile?.id;
                if (typeof subject !== 'string' || !subject) {
                    return done(new Error('Could not identify the single sign-on subject.'));
                }
                const email = typeof claims.email === 'string' && claims.email
                    ? claims.email
                    : (profile?.emails?.[0]?.value || null);
                const username = profile?.username || profile?.displayName
                    || (email ? email.split('@')[0] : `user_${subject.substring(0, 8)}`);

                const user = await resolveSignIn({
                    issuer,
                    subject,
                    email,
                    emailVerified: claims.email_verified === true,
                    username
                });
                return done(null, user);
            } catch (err) {
                return done(err);
            }
        }));

    console.log(`[OIDC] Strategy configured using ${endpoints.source} endpoints`);
    return true;
}

/**
 * Middleware: Require authentication using Passport JWT
 */
const authenticateJwt = passport.authenticate('jwt', { session: false });
let accessPolicy = null;

/**
 * Install a policy that can refuse authenticated requests, for example while
 * an account must add a second factor. It returns null to continue or
 * { status, body } to refuse.
 */
function setAccessPolicy(policy) {
    accessPolicy = typeof policy === 'function' ? policy : null;
}

function enforceAccessPolicy(req, res, next) {
    const denial = accessPolicy ? accessPolicy(req) : null;
    if (!denial) return next();
    return res.status(denial.status).json(denial.body);
}

// Express accepts an array wherever a middleware is expected, so routes keep
// using requireAuth as before: Passport authenticates, then the policy runs.
const requireAuth = Object.freeze([authenticateJwt, enforceAccessPolicy]);

/**
 * Middleware: Require admin role
 */
function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Forbidden - Admin access required' });
    }
    next();
}

/**
 * Block cross-site browser requests that could otherwise reuse the auth cookie.
 * Requests without browser origin headers remain available to trusted API clients.
 */
function requireSameOrigin(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

    const fetchSite = req.get('sec-fetch-site');
    const origin = req.get('origin');
    if (!origin) {
        return fetchSite === 'cross-site'
            ? res.status(403).json({ error: 'Cross-site request blocked' })
            : next();
    }

    try {
        const requestOrigin = new URL(origin).origin.toLowerCase();
        const forwardedHost = req.get('x-forwarded-host')?.split(',')[0].trim().toLowerCase();
        const requestHost = req.get('host')?.toLowerCase();
        const configuredOrigin = process.env.APP_ORIGIN
            ? new URL(process.env.APP_ORIGIN).origin.toLowerCase()
            : null;
        const allowedOrigins = [forwardedHost, requestHost]
            .filter(Boolean)
            .map(host => `${req.protocol}://${host}`.toLowerCase());
        if (configuredOrigin) allowedOrigins.push(configuredOrigin);

        if (allowedOrigins.includes(requestOrigin)) return next();
    } catch {
        // Invalid origins are rejected below.
    }

    return res.status(403).json({ error: 'Cross-site request blocked' });
}

/**
 * Middleware: Check for specific role
 */
function requireRole(role) {
    return (req, res, next) => {
        if (!req.user || req.user.role !== role) {
            return res.status(403).json({ error: `Forbidden - ${role} access required` });
        }
        next();
    };
}

module.exports = {
    passport,
    hashPassword,
    verifyPassword,
    generateToken,
    verifyToken,
    getRequestTokenPayload,
    setAuthCookie,
    clearAuthCookie,
    migrateLegacyAuthCookie,
    configureLocalStrategy,
    configureJwtStrategy,
    configureSessionSerialization,
    configureOidcStrategy,
    requireAuth,
    setAccessPolicy,
    requireAdmin,
    requireSameOrigin,
    requireRole
};
