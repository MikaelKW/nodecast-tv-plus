const express = require('express');
const router = express.Router();
const db = require('../db');
const auth = require('../auth');
const totpService = require('../services/totpService');
const recoveryCodes = require('../services/recoveryCodes');
const passkeyService = require('../services/passkeyService');
const twoFactorAuth = require('../services/twoFactorAuth');
const { renewCurrentSession } = require('../services/sessionRenewal');
const {
    passwordIdentityLimiter,
    passwordIpLimiter,
    secondFactorAccountLimiter,
    twoFactorLimiter
} = require('../services/authRateLimiter');
const authAudit = require('../services/authAudit');
const mfaRequirement = require('../services/mfaRequirement');
const {
    REAUTH_PASSKEY_PURPOSE,
    createSecurityRequestLimiter,
    enforceLimiter,
    noStore,
    respondError,
    startAttempt,
    verifyExistingFactor,
    verifyPasswordReauthentication
} = require('./securityChecks');

const SIGN_IN_PASSKEY_PURPOSE = 'sign-in-second-factor';

const limitSecurityRequests = createSecurityRequestLimiter();

router.use(noStore);

async function pendingChallengeUser(req) {
    const challenge = twoFactorAuth.getChallenge(req);
    if (!challenge) return { challenge: null, user: null };
    const user = await db.users.getById(challenge.userId);
    return { challenge, user: twoFactorAuth.challengeMatchesUser(challenge, user) ? user : null };
}

router.get('/challenge', limitSecurityRequests, async (req, res) => {
    try {
        const { challenge, user } = await pendingChallengeUser(req);
        if (!challenge || !user) return res.json({ required: false, methods: [] });
        res.json({ required: true, methods: twoFactorAuth.availableMethods(user) });
    } catch {
        res.json({ required: false, methods: [] });
    }
});

/**
 * Passkey options for the second step of password sign-in. Only the
 * passkeys of the account that passed the password step are allowed.
 */
router.post('/passkey-options', limitSecurityRequests, async (req, res) => {
    try {
        const { challenge, user } = await pendingChallengeUser(req);
        if (!challenge) return res.status(401).json({ error: 'The two-factor challenge has expired. Sign in again.' });
        if (!user) {
            await twoFactorAuth.clearChallenge(req);
            return res.status(401).json({ error: 'The two-factor challenge is no longer valid.' });
        }
        if (!enforceLimiter(res, twoFactorLimiter, `login:${challenge.userId}:${challenge.challengeId}`)) return;
        if (!enforceLimiter(res, secondFactorAccountLimiter, `account:${challenge.userId}`)) return;
        if (!twoFactorAuth.availableMethods(user).includes('passkey')) {
            return res.status(400).json({ error: 'Passkeys cannot be used for this sign-in.' });
        }

        const options = await passkeyService.authenticationOptions({
            passkeys: passkeyService.userPasskeys(user),
            userVerification: 'preferred'
        });
        challenge.passkeyChallengeId = passkeyService.issueChallenge(SIGN_IN_PASSKEY_PURPOSE, options.challenge, {
            userId: user.id,
            authEpoch: challenge.authEpoch
        });
        res.json({ options });
    } catch (error) {
        respondError(res, error, 'Could not start passkey verification.');
    }
});

router.post('/verify', limitSecurityRequests, async (req, res) => {
    let challenge = null;
    let user = null;
    let attempt = null;
    let claimed = null;
    let consumed = false;
    const credentialType = req.body?.credentialType || 'totp';
    const secondFactor = credentialType === 'recovery' ? 'recovery_code'
        : credentialType === 'passkey' ? 'passkey' : 'totp';
    // Capture the context now: clearing the challenge regenerates the session.
    const context = authAudit.contextFromRequest(req);
    const audit = (entry) => {
        const firstFactor = challenge?.firstFactor === 'sso' ? 'sso' : 'password';
        authAudit.record({
            event: 'sign_in',
            method: challenge ? `${firstFactor}+${secondFactor}` : null,
            flowId: challenge?.flowId || null,
            verifiedChallenge: Boolean(challenge?.challengeId),
            challengeKey: challenge?.challengeId || null,
            context,
            ...entry
        });
    };

    // getChallenge() deletes an expired challenge, so keep its non-secret
    // metadata to attribute the failure to the account and sign-in flow.
    const stored = req.session?.twoFactorChallenge;
    const storedMetadata = stored && typeof stored === 'object'
        ? { userId: stored.userId, firstFactor: stored.firstFactor, flowId: stored.flowId, challengeId: stored.challengeId }
        : null;

    try {
        challenge = twoFactorAuth.getChallenge(req);
        if (!challenge) {
            let expiredUser = null;
            if (storedMetadata) {
                challenge = storedMetadata;
                expiredUser = await db.users.getById(storedMetadata.userId).catch(() => null)
                    || (Number.isSafeInteger(Number(storedMetadata.userId)) ? { id: storedMetadata.userId } : null);
            }
            audit({ outcome: 'failure', reason: 'mfa_challenge_expired', user: expiredUser });
            return res.status(401).json({ error: 'The two-factor challenge has expired. Sign in again.' });
        }

        // One verification per challenge at a time: simultaneous requests for
        // the same sign-in could otherwise each spend a credential or each
        // pass the limit check before any failure is recorded.
        if (!twoFactorAuth.claimChallenge(challenge)) {
            const busyUser = await db.users.getById(challenge.userId).catch(() => null);
            audit({ outcome: 'failure', reason: 'mfa_challenge_in_use', user: busyUser || { id: challenge.userId } });
            return res.status(409).json({ error: 'This sign-in is already being verified. Wait for it to finish.' });
        }
        claimed = challenge;

        const key = `login:${challenge.userId}:${challenge.challengeId}`;
        const accountKey = `account:${challenge.userId}`;
        attempt = startAttempt(res, [[twoFactorLimiter, key], [secondFactorAccountLimiter, accountKey]]);
        if (!attempt) {
            const blockedUser = await db.users.getById(challenge.userId).catch(() => null);
            audit({ outcome: 'failure', reason: 'mfa_rate_limited', user: blockedUser || { id: challenge.userId } });
            return;
        }

        user = await db.users.getById(challenge.userId);
        if (!twoFactorAuth.challengeMatchesUser(challenge, user)) {
            audit({ outcome: 'failure', reason: 'mfa_challenge_invalid', user: user || { id: challenge.userId } });
            await twoFactorAuth.clearChallenge(req);
            return res.status(401).json({ error: 'The two-factor challenge is no longer valid.' });
        }

        const type = credentialType;
        let valid = false;
        if (twoFactorAuth.availableMethods(user).includes(type)) {
            const challengeId = type === 'passkey' ? challenge.passkeyChallengeId : null;
            if (type === 'passkey') delete challenge.passkeyChallengeId;
            valid = await twoFactorAuth.verifyCredential(user, {
                type,
                credential: req.body.credential,
                challengeId,
                purpose: SIGN_IN_PASSKEY_PURPOSE
            });
        }
        attempt.finish({ failed: !valid });
        if (!valid) {
            const reason = secondFactor === 'recovery_code' ? 'invalid_recovery_code'
                : secondFactor === 'passkey' ? 'invalid_passkey' : 'invalid_mfa_code';
            audit({ outcome: 'failure', reason, user });
            if (!twoFactorLimiter.check(key).allowed || !secondFactorAccountLimiter.check(accountKey).allowed) {
                await twoFactorAuth.clearChallenge(req);
            }
            return res.status(401).json({
                error: type === 'passkey' ? 'The passkey could not be verified.' : 'Invalid authentication code.'
            });
        }

        consumed = true;
        twoFactorLimiter.reset(key);
        secondFactorAccountLimiter.reset(accountKey);
        // A completed password sign-in clears earlier password failures, as
        // it does for accounts without a second factor.
        const passwordKeys = challenge.passwordLimitKeys;
        if (typeof passwordKeys?.identityKey === 'string') passwordIdentityLimiter.reset(passwordKeys.identityKey);
        if (typeof passwordKeys?.ipKey === 'string') passwordIpLimiter.reset(passwordKeys.ipKey);
        await twoFactorAuth.clearChallenge(req);
        const token = auth.generateToken(user, { signInMethod: challenge.firstFactor });
        auth.setAuthCookie(req, res, token);
        audit({ outcome: 'success', user });
        res.json({ user: db.users.toPublic(user) });
    } catch (error) {
        audit({ outcome: 'failure', reason: 'server_error', user });
        respondError(res, error, 'Two-factor verification failed.');
    } finally {
        attempt?.finish({ failed: false });
        if (claimed) twoFactorAuth.settleChallengeClaim(claimed, { consumed });
    }
});

router.get('/status', limitSecurityRequests, auth.requireAuth, async (req, res) => {
    try {
        const user = await db.users.getById(req.user.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        const pending = user.totpPending?.expiresAt > Date.now();
        res.json({
            enabled: twoFactorAuth.hasEnabledTotp(user),
            secondFactorEnabled: twoFactorAuth.hasSecondFactor(user),
            passkeyCount: passkeyService.userPasskeys(user).length,
            enrollmentPending: Boolean(pending),
            recoveryCodesRemaining: twoFactorAuth.recoveryCodesRemaining(user),
            canEnroll: Boolean(user.passwordHash && totpService.isAvailable()),
            accountType: user.passwordHash ? 'local' : 'sso',
            // Lets an open enrollment-only tab notice that the requirement
            // no longer applies, for example after it was turned off.
            enrollmentRequired: await mfaRequirement.isEnrollmentRequired(user, req.authSession)
        });
    } catch {
        res.status(500).json({ error: 'Could not load two-factor status.' });
    }
});

/**
 * Passkey options used to confirm a sensitive account change. The resulting
 * assertion is submitted as credentialType "passkey" with that change.
 */
router.post('/reauth/passkey-options', limitSecurityRequests, auth.requireAuth, async (req, res) => {
    try {
        const user = await db.users.getById(req.user.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (!passkeyService.hasPasskeys(user)) return res.status(400).json({ error: 'This account has no passkeys.' });
        if (!enforceLimiter(res, twoFactorLimiter, `factor:${user.id}`)) return;

        const options = await passkeyService.authenticationOptions({
            passkeys: passkeyService.userPasskeys(user),
            userVerification: 'preferred'
        });
        req.session.passkeyReauthChallengeId = passkeyService.issueChallenge(REAUTH_PASSKEY_PURPOSE, options.challenge, {
            userId: user.id,
            authEpoch: db.userSecurity.authEpoch(user)
        });
        res.json({ options });
    } catch (error) {
        respondError(res, error, 'Could not start passkey verification.');
    }
});

router.post('/enroll', limitSecurityRequests, auth.requireAuth, async (req, res) => {
    try {
        if (!totpService.isAvailable()) throw totpService.unavailableError();
        const user = await db.users.getById(req.user.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (!user.passwordHash) return res.status(400).json({ error: 'Two-factor enrollment is available for local accounts only.' });
        const verifiedAuthEpoch = db.userSecurity.authEpoch(user);
        if (!await verifyPasswordReauthentication(req, res, user)) return;
        if (!await verifyExistingFactor(req, res, user)) return;

        const enrollment = await totpService.createEnrollment(user);
        await db.users.setTotpPending(user.id, enrollment, { expectedAuthEpoch: verifiedAuthEpoch });
        res.json({
            qrDataUrl: enrollment.qrDataUrl,
            manualSecret: enrollment.manualSecret,
            expiresAt: enrollment.expiresAt
        });
    } catch (error) {
        respondError(res, error, 'Could not start two-factor enrollment.');
    }
});

router.post('/confirm', limitSecurityRequests, auth.requireAuth, async (req, res) => {
    try {
        const user = await db.users.getById(req.user.id);
        const pending = user?.totpPending;
        if (!pending || pending.expiresAt <= Date.now()) {
            if (pending) await db.users.clearTotpPending(user.id, pending.enrollmentId);
            return res.status(400).json({ error: 'The enrollment has expired. Start again.' });
        }

        const key = `enroll:${user.id}`;
        if (!enforceLimiter(res, twoFactorLimiter, key)) return;
        const validation = totpService.validateToken(pending.encryptedSecret, user, req.body.code);
        if (!validation) {
            twoFactorLimiter.recordFailure(key);
            return res.status(401).json({ error: 'Invalid authentication code.' });
        }

        // Recovery codes are shared by all second factors. They are issued
        // with the first factor and kept when another factor is added.
        const recovery = recoveryCodes.generateRecoveryCodes();
        const activated = await db.users.activateTotp(
            user.id,
            pending.enrollmentId,
            recovery.hashes,
            validation.step
        );
        if (!activated) return res.status(409).json({ error: 'The enrollment changed or expired. Start again.' });
        twoFactorLimiter.reset(key);
        // Enabling a second factor signs out the account's other devices.
        await renewCurrentSession(req, res);
        res.json({ recoveryCodes: activated.recoveryCodesIssued ? recovery.codes : [] });
    } catch (error) {
        respondError(res, error, 'Could not enable two-factor authentication.');
    }
});

router.post('/recovery-codes', limitSecurityRequests, auth.requireAuth, async (req, res) => {
    try {
        const user = await db.users.getById(req.user.id);
        if (!user || !twoFactorAuth.hasSecondFactor(user)) return res.status(400).json({ error: 'Two-factor authentication is not enabled.' });
        const verifiedAuthEpoch = db.userSecurity.authEpoch(user);
        if (!await verifyPasswordReauthentication(req, res, user)) return;
        if (!await verifyExistingFactor(req, res, user)) return;
        const recovery = recoveryCodes.generateRecoveryCodes();
        if (!await db.users.replaceRecoveryCodes(user.id, recovery.hashes, { expectedAuthEpoch: verifiedAuthEpoch })) {
            return res.status(409).json({ error: 'Two-factor authentication changed. Reload and try again.' });
        }
        await renewCurrentSession(req, res);
        res.json({ recoveryCodes: recovery.codes });
    } catch (error) {
        respondError(res, error, 'Could not regenerate recovery codes.');
    }
});

router.post('/disable', limitSecurityRequests, auth.requireAuth, async (req, res) => {
    try {
        const user = await db.users.getById(req.user.id);
        if (!user || !twoFactorAuth.hasEnabledTotp(user)) return res.status(400).json({ error: 'Two-factor authentication is not enabled.' });
        const verifiedAuthEpoch = db.userSecurity.authEpoch(user);
        const requirementEnforceable = mfaRequirement.methodsAvailable();
        // Refuse before verifying, so a recovery code is not spent on a
        // removal that the requirement does not allow.
        db.userSecurity.assertTotpRemovable(user, await db.settings.getStrict(), requirementEnforceable);
        if (!await verifyPasswordReauthentication(req, res, user)) return;
        if (!await verifyExistingFactor(req, res, user)) return;
        const result = await db.users.disableTotp(user.id, {
            expectedAuthEpoch: verifiedAuthEpoch,
            requirementEnforceable
        });
        await renewCurrentSession(req, res);
        res.json({ success: true, secondFactorEnabled: Boolean(result?.secondFactorEnabled) });
    } catch (error) {
        respondError(res, error, 'Could not disable two-factor authentication.');
    }
});

router.delete('/admin/:id', limitSecurityRequests, auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const targetId = Number(req.params.id);
        if (!Number.isInteger(targetId)) return res.status(400).json({ error: 'Invalid user ID.' });
        if (targetId === req.user.id) return res.status(400).json({ error: 'Use the account security page to disable your own two-factor authentication.' });

        const admin = await db.users.getById(req.user.id);
        if (!admin) return res.status(404).json({ error: 'User not found' });
        // The saved role decides, not the role the session started with.
        if (admin.role !== 'admin') return res.status(403).json({ error: 'Forbidden - Admin access required' });
        const verifiedAuthEpoch = db.userSecurity.authEpoch(admin);
        if (!await verifyPasswordReauthentication(req, res, admin)) return;
        if (!await verifyExistingFactor(req, res, admin)) return;

        const target = await db.users.getById(targetId);
        if (!target) return res.status(404).json({ error: 'User not found' });
        await db.users.resetSecondFactors(targetId, { actorId: admin.id, actorAuthEpoch: verifiedAuthEpoch });
        passkeyService.revokeUserChallenges(targetId);
        res.json({ success: true });
    } catch (error) {
        respondError(res, error, 'Could not reset two-factor authentication.');
    }
});

/**
 * Administrator setting: require local accounts to add a passkey or an
 * authenticator app. SSO accounts rely on their identity provider.
 */
router.get('/requirement', limitSecurityRequests, auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        res.json(await mfaRequirement.describe());
    } catch {
        res.status(500).json({ error: 'Could not load the two-factor requirement.' });
    }
});

router.put('/requirement', limitSecurityRequests, auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        if (typeof req.body?.required !== 'boolean') {
            return res.status(400).json({ error: 'required must be true or false.' });
        }
        // Report a requirement that could never be met before asking for credentials.
        if (req.body.required && !mfaRequirement.methodsAvailable()) {
            return res.status(409).json({
                code: 'MFA_METHODS_UNAVAILABLE',
                error: 'Two-factor authentication cannot be required because no method is available on this server. Configure TOTP_ENCRYPTION_KEY or passkeys first.'
            });
        }
        const admin = await db.users.getById(req.user.id);
        if (!admin) return res.status(404).json({ error: 'User not found' });
        // The saved role decides, not the role the session started with.
        if (admin.role !== 'admin') return res.status(403).json({ error: 'Forbidden - Admin access required' });
        if (!admin.passwordHash) {
            return res.status(400).json({ error: 'Only local administrator accounts can change this setting.' });
        }
        const verifiedAuthEpoch = db.userSecurity.authEpoch(admin);
        if (!await verifyPasswordReauthentication(req, res, admin)) return;
        if (!await verifyExistingFactor(req, res, admin)) return;

        await db.settings.setLocalMfaRequired(req.body.required, {
            actorId: admin.id,
            actorAuthEpoch: verifiedAuthEpoch,
            methodsAvailable: mfaRequirement.methodsAvailable()
        });
        res.json(await mfaRequirement.describe());
    } catch (error) {
        if (error.code === 'MFA_METHODS_UNAVAILABLE' || error.code === 'ADMIN_SECOND_FACTOR_REQUIRED') {
            return res.status(409).json({ code: error.code, error: error.message });
        }
        respondError(res, error, 'Could not change the two-factor requirement.');
    }
});

module.exports = router;
