const express = require('express');
const { rateLimit } = require('express-rate-limit');
const router = express.Router();
const db = require('../db');
const auth = require('../auth');
const authenticationConfig = require('../config/authentication');
const { requestBasePath, withBasePath } = require('../config/basePath');
const twoFactorAuth = require('../services/twoFactorAuth');
const mfaOnboarding = require('../services/mfaOnboarding');
const mfaRequirement = require('../services/mfaRequirement');
const authAudit = require('../services/authAudit');
const { normalizePreferences } = require('../../public/js/components/SubtitlePreferences');
const {
    passwordAttemptKeys,
    passwordIdentityLimiter,
    passwordIpLimiter,
    passwordProxyIdentityLimiter
} = require('../services/authRateLimiter');

const limitOidcAuthorization = rateLimit({
    limit: 60,
    windowMs: 15 * 60 * 1000,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many single sign-on requests. Try again shortly.' }
});

// Startup checks share an allowance across browsers on the same client IP.
const limitSessionStatus = rateLimit({
    limit: 120,
    windowMs: 60 * 1000,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => res.set('Cache-Control', 'no-store').status(429).json({
        error: 'Too many session checks. Try again shortly.'
    })
});

// Recording the MFA onboarding choice writes to the user store, so each
// client gets a request budget. It runs before authentication, so the
// budget also covers requests that fail to authenticate.
const limitMfaOnboardingUpdates = rateLimit({
    limit: 60,
    windowMs: 60 * 1000,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many MFA onboarding updates. Try again shortly.' }
});

function userMutationErrorStatus(error) {
    if (error?.code === 'USERNAME_EXISTS') return 409;
    if (error?.code === 'LAST_ADMIN') return 400;
    return 500;
}

function attemptedUsername(req) {
    return typeof req.body?.username === 'string' ? req.body.username : null;
}

function rejectRateLimited(res, states) {
    const blocked = states.filter(state => !state.allowed);
    if (blocked.length === 0) return false;
    const retryAfterMs = Math.max(...blocked.map(state => state.retryAfterMs));
    res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    res.status(429).json({ error: 'Too many authentication attempts. Try again later.' });
    return true;
}

// Configure Passport strategies
auth.configureLocalStrategy(
    async (username) => await db.users.getByUsername(username),
    async (password, hash) => await auth.verifyPassword(password, hash)
);

auth.configureJwtStrategy(
    async (id) => await db.users.getById(id),
    {
        describeAccess: async user => ({
            mfaEnrollmentRequired: await mfaRequirement.isEnrollmentRequired(user)
        })
    }
);
auth.setAccessPolicy(mfaRequirement.accessPolicy);

async function ownAccount(user) {
    return {
        ...mfaOnboarding.toOwnAccount(user),
        mfaEnrollmentRequired: await mfaRequirement.isEnrollmentRequired(user)
    };
}

// Configure Passport session serialization (required for OIDC)
auth.configureSessionSerialization(
    async (id) => await db.users.getById(id)
);

// Configure OIDC Strategy. Discovery can require a network request, so OIDC
// routes wait for this promise before asking Passport to authenticate.
const oidcReady = auth.configureOidcStrategy(
    async (oidcId) => await db.users.getByOidcId(oidcId),
    async (email) => await db.users.getByEmail(email),
    async (userData) => await db.users.create(userData)
);

oidcReady.then(enabled => {
    if (!authenticationConfig.localAuthEnabled && !enabled) {
        console.error('[Auth] Local sign-in is disabled, but single sign-on is unavailable. Check the OIDC configuration before ending the bootstrap administrator session.');
    }
}).catch(() => {
    if (!authenticationConfig.localAuthEnabled) {
        console.error('[Auth] Local sign-in is disabled, but single sign-on could not be initialized.');
    }
});

function authenticateOidc(options) {
    return async (req, res, next) => {
        try {
            const enabled = await oidcReady;
            if (!enabled) {
                return res.status(503).json({ error: 'Single sign-on is not available.' });
            }
            return auth.passport.authenticate('openidconnect', options)(req, res, next);
        } catch (error) {
            console.error('[OIDC] Authentication initialization failed:', error.message);
            return res.status(503).json({ error: 'Single sign-on is not available.' });
        }
    };
}

function bearerTokenFromHeader(value) {
    if (typeof value !== 'string' || value.slice(0, 7).toLowerCase() !== 'bearer ') return null;
    return value.slice(7).trim() || null;
}

/**
 * Report the public sign-in methods. This deliberately exposes only booleans
 * so the login page never receives provider credentials or internal details.
 */
router.get('/oidc/status', async (req, res) => {
    try {
        res.json(authenticationConfig.publicLoginOptions(await oidcReady));
    } catch {
        res.json(authenticationConfig.publicLoginOptions(false));
    }
});

/**
 * Start OIDC Login
 * GET /api/auth/oidc/login
 */
router.get('/oidc/login', limitOidcAuthorization, authenticateOidc());

/**
 * Complete the OIDC callback and record failed provider responses in the
 * audit log before redirecting back to the sign-in page.
 */
function authenticateOidcCallback(req, res, next) {
    const failureRedirect = withBasePath('/login.html?error=SSO+Failed');
    oidcReady.then(enabled => {
        if (!enabled) {
            authAudit.recordRequest(req, {
                event: 'sign_in', outcome: 'failure', method: 'sso', reason: 'sso_unavailable'
            });
            return res.status(503).json({ error: 'Single sign-on is not available.' });
        }
        return auth.passport.authenticate('openidconnect', { session: false }, (err, user) => {
            if (err) {
                authAudit.recordRequest(req, {
                    event: 'sign_in', outcome: 'failure', method: 'sso', reason: 'server_error'
                });
                return next(err);
            }
            if (!user) {
                authAudit.recordRequest(req, {
                    event: 'sign_in', outcome: 'failure', method: 'sso', reason: 'sso_failed'
                });
                return res.redirect(failureRedirect);
            }
            req.user = user;
            return next();
        })(req, res, next);
    }).catch(error => {
        console.error('[OIDC] Authentication initialization failed:', error.message);
        authAudit.recordRequest(req, {
            event: 'sign_in', outcome: 'failure', method: 'sso', reason: 'sso_unavailable'
        });
        res.status(503).json({ error: 'Single sign-on is not available.' });
    });
}

/**
 * OIDC Callback
 * GET /api/auth/oidc/callback
 */
router.get('/oidc/callback',
    limitOidcAuthorization,
    authenticateOidcCallback,
    async (req, res) => {
        try {
            if (twoFactorAuth.hasSecondFactor(req.user)) {
                if (twoFactorAuth.availableMethods(req.user).length === 0) {
                    authAudit.recordRequest(req, {
                        event: 'sign_in', outcome: 'failure', method: 'sso', reason: 'mfa_unavailable', user: req.user
                    });
                    return res.status(503).send('Two-factor authentication is temporarily unavailable.');
                }
                auth.clearAuthCookie(req, res);
                const flowId = authAudit.createFlowId();
                await twoFactorAuth.beginChallenge(req, req.user, { firstFactor: 'sso', flowId });
                authAudit.recordRequest(req, {
                    event: 'sign_in', outcome: 'mfa_required', method: 'sso', user: req.user, flowId
                });
                return res.redirect(withBasePath('/login.html', requestBasePath(req)));
            }

            // Successful authentication
            const token = auth.generateToken(req.user);
            auth.setAuthCookie(req, res, token);
            authAudit.recordRequest(req, {
                event: 'sign_in', outcome: 'success', method: 'sso', user: req.user
            });

            // The HttpOnly cookie authenticates the app without exposing the token in the URL.
            res.redirect(withBasePath('/', requestBasePath(req)));
        } catch {
            authAudit.recordRequest(req, {
                event: 'sign_in', outcome: 'failure', method: 'sso', reason: 'server_error', user: req.user
            });
            res.status(500).send('Authentication could not be completed.');
        }
    }
);

/**
 * Check if initial setup is required
 * GET /api/auth/setup-required
 */
router.get('/setup-required', async (req, res) => {
    try {
        const userCount = await db.users.count();
        res.json({ setupRequired: userCount === 0 });
    } catch (err) {
        console.error('Error in /setup-required:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * Initial setup - Create admin user
 * POST /api/auth/setup
 */
router.post('/setup', async (req, res) => {
    try {
        const userCount = await db.users.count();

        // Check if setup already done
        if (userCount > 0) {
            return res.status(400).json({ error: 'Setup already completed' });
        }

        const { username, password, passwordConfirmation } = req.body;

        if (!username || !password) {
            return res.status(400).json({ error: 'Username and password required' });
        }

        if (!passwordConfirmation) {
            return res.status(400).json({ error: 'Password confirmation required' });
        }

        if (password !== passwordConfirmation) {
            return res.status(400).json({ error: 'Passwords do not match' });
        }

        if (password.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        // Create admin user
        const passwordHash = await auth.hashPassword(password);
        const adminUser = await db.users.create({
            username,
            passwordHash,
            role: 'admin'
        });

        // Generate token for immediate login
        const token = auth.generateToken(adminUser);
        auth.setAuthCookie(req, res, token);
        authAudit.recordRequest(req, {
            event: 'setup', outcome: 'success', method: 'password', user: adminUser
        });

        res.status(201).json({
            message: 'Admin user created successfully',
            user: adminUser,
            onboarding: {
                mfaEnrollmentRecommended: true
            }
        });
    } catch (err) {
        console.error('Error in /setup:', err);
        res.status(userMutationErrorStatus(err)).json({ error: err.message || 'Server error' });
    }
});

/**
 * Login with Passport Local Strategy
 * POST /api/auth/login
 */
router.post('/login', (req, res, next) => {
    const username = attemptedUsername(req);
    const audit = (entry) => authAudit.recordRequest(req, {
        event: 'sign_in', method: 'password', username, ...entry
    });

    if (!authenticationConfig.localAuthEnabled) {
        audit({ outcome: 'failure', reason: 'local_sign_in_disabled' });
        return res.status(403).json({ error: 'Local sign-in is disabled. Use single sign-on.' });
    }

    // A forwarded client also shares a per-account cap on the proxy address.
    // It expires with its window and is not reset by a successful sign-in, so
    // the owner signing in does not clear failures counted from other clients.
    const { identityKey, ipKey, proxyIdentityKey } = passwordAttemptKeys(req);
    if (rejectRateLimited(res, [
        passwordIdentityLimiter.check(identityKey),
        passwordIpLimiter.check(ipKey),
        ...(proxyIdentityKey ? [passwordProxyIdentityLimiter.check(proxyIdentityKey)] : [])
    ])) {
        audit({ outcome: 'failure', reason: 'rate_limited' });
        return;
    }

    auth.passport.authenticate('local', { session: false }, async (err, user, info) => {
        try {
            if (err) {
                console.error('Login error:', err);
                audit({ outcome: 'failure', reason: 'server_error' });
                return res.status(500).json({ error: 'Server error' });
            }

            if (!user) {
                passwordIdentityLimiter.recordFailure(identityKey);
                passwordIpLimiter.recordFailure(ipKey);
                if (proxyIdentityKey) passwordProxyIdentityLimiter.recordFailure(proxyIdentityKey);
                const reason = info?.reason
                    || (info?.message === 'Missing credentials' ? 'missing_credentials' : null);
                audit({ outcome: 'failure', reason, user: info?.user || null });
                return res.status(401).json({ error: info?.message || 'Invalid credentials' });
            }

            passwordIdentityLimiter.reset(identityKey);
            passwordIpLimiter.reset(ipKey);

            // Any enrolled second factor, TOTP or passkey, makes password
            // sign-in a two-step process.
            if (twoFactorAuth.hasSecondFactor(user)) {
                if (twoFactorAuth.availableMethods(user).length === 0) {
                    audit({ outcome: 'failure', reason: 'mfa_unavailable', user });
                    return res.status(503).json({ error: 'Two-factor authentication is temporarily unavailable.' });
                }
                auth.clearAuthCookie(req, res);
                const flowId = authAudit.createFlowId();
                await twoFactorAuth.beginChallenge(req, user, { firstFactor: 'password', flowId });
                audit({ outcome: 'mfa_required', user, flowId });
                return res.json({ requiresTwoFactor: true, methods: twoFactorAuth.availableMethods(user) });
            }

            // Generate JWT token
            const token = auth.generateToken(user);
            auth.setAuthCookie(req, res, token);
            audit({ outcome: 'success', user });

            res.json({ user: db.users.toPublic(user) });
        } catch {
            audit({ outcome: 'failure', reason: 'server_error', user });
            if (!res.headersSent) res.status(500).json({ error: 'Authentication could not be completed.' });
        }
    })(req, res, next);
});

/**
 * Logout (client-side handles token removal)
 * POST /api/auth/logout
 */
router.post('/logout', (req, res) => {
    const signedIn = auth.getRequestTokenPayload(req);
    if (signedIn) {
        authAudit.recordRequest(req, {
            event: 'sign_out', outcome: 'success', user: { id: signedIn.id, username: signedIn.username }
        });
    }
    auth.clearAuthCookie(req, res);
    if (req.session) delete req.session.twoFactorChallenge;
    res.json({ success: true, message: 'Logged out successfully' });
});

/**
 * Check the browser session without treating signed-out visits as failures.
 * Protected routes, including /me, retain their existing unauthorized response.
 */
router.get('/session', limitSessionStatus, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    auth.passport.authenticate('jwt', { session: false }, async (error, identity) => {
        if (error) return next(error);
        if (!identity) return res.json({ authenticated: false });

        try {
            const user = await db.users.getById(identity.id);
            if (!user) return res.json({ authenticated: false });

            // Preserve migration from legacy browser-stored bearer tokens.
            const bearerToken = bearerTokenFromHeader(req.get('authorization'));
            if (bearerToken) auth.setAuthCookie(req, res, bearerToken);
            return res.json({ authenticated: true, user: await ownAccount(user) });
        } catch (error) {
            return next(error);
        }
    })(req, res, next);
});

/**
 * Get current user
 * GET /api/auth/me
 */
router.get('/me', auth.requireAuth, async (req, res) => {
    try {
        const user = await db.users.getById(req.user.id);

        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        // Seamlessly migrate existing installations from localStorage-only tokens.
        const bearerToken = bearerTokenFromHeader(req.get('authorization'));
        if (bearerToken) {
            auth.setAuthCookie(req, res, bearerToken);
        }

        res.json(await ownAccount(user));
    } catch (err) {
        console.error('Error in /me:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * Update subtitle preferences for the signed-in account.
 * PUT /api/auth/me/subtitle-preferences
 */
router.put('/me/subtitle-preferences', auth.requireAuth, async (req, res) => {
    try {
        const subtitlePreferences = normalizePreferences(req.body);
        const user = await db.users.update(req.user.id, { subtitlePreferences });
        res.json({ subtitlePreferences: user.subtitlePreferences });
    } catch (err) {
        console.error('Error updating subtitle preferences:', err.message);
        res.status(500).json({ error: 'Unable to save subtitle preferences' });
    }
});

/**
 * Update Live TV preferences for the signed-in account.
 * PUT /api/auth/me/live-tv-preferences
 */
router.put('/me/live-tv-preferences', auth.requireAuth, async (req, res) => {
    try {
        const liveTvPreferences = db.normalizeLiveTvPreferences(req.body);
        const user = await db.users.update(req.user.id, { liveTvPreferences });
        res.json({ liveTvPreferences: user.liveTvPreferences });
    } catch (err) {
        console.error('Error updating Live TV preferences:', err.message);
        res.status(500).json({ error: 'Unable to save Live TV preferences' });
    }
});

/**
 * Remember the most recently tuned Live TV channel for this account.
 * PUT /api/auth/me/last-live-channel
 */
router.put('/me/last-live-channel', auth.requireAuth, async (req, res) => {
    try {
        const lastLiveChannel = db.normalizeLastLiveChannel(req.body);
        if (!lastLiveChannel) {
            return res.status(400).json({ error: 'Valid Live TV channel required' });
        }
        const user = await db.users.update(req.user.id, { lastLiveChannel });
        res.json({ lastLiveChannel: user.lastLiveChannel });
    } catch (err) {
        console.error('Error updating last Live TV channel:', err.message);
        res.status(500).json({ error: 'Unable to remember Live TV channel' });
    }
});

/**
 * Record that the signed-in account has handled its MFA onboarding prompt,
 * whether it continued to Account security or skipped. Only the caller's own
 * account can be changed, and repeating the request is harmless.
 * PUT /api/auth/me/mfa-onboarding
 */
router.put('/me/mfa-onboarding', limitMfaOnboardingUpdates, auth.requireAuth, async (req, res) => {
    try {
        await db.users.completeMfaOnboarding(req.user.id);
        res.json({ mfaOnboardingPending: false });
    } catch (err) {
        if (err.message === 'User not found') return res.status(404).json({ error: 'User not found' });
        console.error('Error updating MFA onboarding state:', err.message);
        res.status(500).json({ error: 'Unable to save MFA onboarding state' });
    }
});

/**
 * Get all users (admin only)
 * GET /api/auth/users
 */
router.get('/users', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const allUsers = await db.users.getAll();

        res.json(allUsers.map(db.users.toPublic));
    } catch (err) {
        console.error('Error fetching users:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * Create a new user (admin only)
 * POST /api/auth/users
 */
router.post('/users', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const { username, password, passwordConfirmation, role } = req.body;

        if (!username || !password || !role) {
            return res.status(400).json({ error: 'Username, password, and role are required' });
        }

        if (!passwordConfirmation) {
            return res.status(400).json({ error: 'Password confirmation required' });
        }

        if (password !== passwordConfirmation) {
            return res.status(400).json({ error: 'Passwords do not match' });
        }

        if (password.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        if (!['admin', 'viewer'].includes(role)) {
            return res.status(400).json({ error: 'Role must be either "admin" or "viewer"' });
        }

        const passwordHash = await auth.hashPassword(password);
        const newUser = await db.users.create({
            username,
            passwordHash,
            role,
            mfaOnboardingPending: true
        });

        res.status(201).json(newUser);
    } catch (err) {
        console.error('Error creating user:', err);
        res.status(userMutationErrorStatus(err)).json({ error: err.message || 'Server error' });
    }
});

/**
 * Update a user (admin only)
 * PUT /api/auth/users/:id
 */
router.put('/users/:id', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { username, password, role } = req.body;

        const updates = {};

        if (username) {
            updates.username = username;
        }

        if (password) {
            if (password.length < 6) {
                return res.status(400).json({ error: 'Password must be at least 6 characters' });
            }
            updates.passwordHash = await auth.hashPassword(password);
        }

        if (role) {
            if (!['admin', 'viewer'].includes(role)) {
                return res.status(400).json({ error: 'Role must be either "admin" or "viewer"' });
            }

            updates.role = role;
        }

        const updatedUser = await db.users.update(id, updates);
        res.json(updatedUser);
    } catch (err) {
        console.error('Error updating user:', err);
        res.status(userMutationErrorStatus(err)).json({ error: err.message || 'Server error' });
    }
});

/**
 * Delete a user (admin only)
 * DELETE /api/auth/users/:id
 */
router.delete('/users/:id', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;

        // Prevent deleting yourself
        if (parseInt(id) === req.user.id) {
            return res.status(400).json({ error: 'Cannot delete your own account' });
        }

        await db.users.delete(id);
        res.json({ success: true, message: 'User deleted successfully' });
    } catch (err) {
        console.error('Error deleting user:', err);
        res.status(userMutationErrorStatus(err)).json({ error: err.message || 'Server error' });
    }
});

router.use('/2fa', require('./totp'));
router.use('/passkeys', require('./passkeys'));

module.exports = router;
