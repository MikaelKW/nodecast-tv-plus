'use strict';

const db = require('../db');
const auth = require('../auth');

/**
 * Keep the requesting device signed in after a change that ended the
 * account's sessions, such as a new password, a second-factor change or
 * "sign out other devices". Call it after the change succeeded, from a route
 * protected by requireAuth.
 *
 * The device receives a renewed token with the same session ID. Every other
 * session of the account stays ended. Returns true when the device remains
 * signed in. A failure never undoes the change: the device is then simply
 * signed out like the others.
 */
async function renewCurrentSession(req, res) {
    const session = req.authSession;
    if (!session || !req.user) return false;
    try {
        const outcome = await db.users.renewSession(req.user.id, session);
        if (!outcome) return false;
        if (outcome.renewed) {
            auth.setAuthCookie(req, res, auth.generateToken(outcome.user, {
                sessionId: session.sid,
                signInMethod: session.signInMethod
            }));
        }
        return true;
    } catch (error) {
        console.error('[Auth] Could not keep the current session signed in:', error.message);
        return false;
    }
}

module.exports = { renewCurrentSession };
