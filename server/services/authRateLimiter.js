const { ipKeyGenerator } = require('express-rate-limit');
const { DEFAULT_PROXY_TRUST } = require('../config/proxyTrust');

class AttemptLimiter {
    constructor({ maxAttempts, windowMs, blockMs = windowMs, maxEntries = 10000 }) {
        this.maxAttempts = maxAttempts;
        this.windowMs = windowMs;
        this.blockMs = blockMs;
        this.maxEntries = maxEntries;
        this.entries = new Map();
    }

    prune(now = Date.now()) {
        for (const [key, entry] of this.entries) {
            const recent = entry.failures.filter(timestamp => now - timestamp < this.windowMs);
            if (recent.length === 0 && !entry.pending && (!entry.blockedUntil || entry.blockedUntil <= now)) {
                this.entries.delete(key);
            } else {
                entry.failures = recent;
            }
        }

        while (this.entries.size > this.maxEntries) {
            this.entries.delete(this.entries.keys().next().value);
        }
    }

    check(key, now = Date.now()) {
        this.prune(now);
        const entry = this.entries.get(key);
        if (!entry?.blockedUntil || entry.blockedUntil <= now) {
            return { allowed: true, retryAfterMs: 0 };
        }

        return { allowed: false, retryAfterMs: entry.blockedUntil - now };
    }

    recordFailure(key, now = Date.now()) {
        this.prune(now);
        const entry = this.entries.get(key) || { failures: [], blockedUntil: 0 };
        entry.failures = entry.failures.filter(timestamp => now - timestamp < this.windowMs);
        entry.failures.push(now);
        if (entry.failures.length >= this.maxAttempts) {
            entry.blockedUntil = now + this.blockMs;
        }
        this.entries.set(key, entry);
        return this.check(key, now);
    }

    reset(key) {
        this.entries.delete(key);
    }

    /**
     * Reserve one attempt before an asynchronous credential check. Attempts
     * still in progress count against the limit, so simultaneous requests
     * cannot all pass the check before any failure is recorded. Every
     * successful begin() must be followed by exactly one finish().
     */
    begin(key, now = Date.now()) {
        const state = this.check(key, now);
        if (!state.allowed) return state;
        const entry = this.entries.get(key) || { failures: [], blockedUntil: 0, pending: 0 };
        if (entry.failures.length + (entry.pending || 0) >= this.maxAttempts) {
            return { allowed: false, retryAfterMs: IN_PROGRESS_RETRY_MS };
        }
        entry.pending = (entry.pending || 0) + 1;
        this.entries.set(key, entry);
        return { allowed: true, retryAfterMs: 0 };
    }

    finish(key, { failed }, now = Date.now()) {
        const entry = this.entries.get(key);
        if (entry?.pending > 0) entry.pending -= 1;
        return failed ? this.recordFailure(key, now) : this.check(key, now);
    }
}

// Retry hint while the remaining attempts are all in progress.
const IN_PROGRESS_RETRY_MS = 1000;

/**
 * Reserve an attempt in several limiters at once: either every reservation
 * is taken or none is. The returned finish() settles all of them, once.
 */
function beginAttempts(reservations, now = Date.now()) {
    const started = [];
    for (const [limiter, key] of reservations) {
        const state = limiter.begin(key, now);
        if (!state.allowed) {
            for (const [startedLimiter, startedKey] of started) startedLimiter.finish(startedKey, { failed: false });
            return { allowed: false, retryAfterMs: state.retryAfterMs, finish: () => {} };
        }
        started.push([limiter, key]);
    }
    let settled = false;
    return {
        allowed: true,
        retryAfterMs: 0,
        finish({ failed }) {
            if (settled) return;
            settled = true;
            for (const [limiter, key] of started) limiter.finish(key, { failed });
        }
    };
}

// IPv4-mapped addresses share the IPv4 key and IPv6 groups per /56, as
// express-rate-limit does.
function addressKey(address) {
    return address ? ipKeyGenerator(address) : 'unknown';
}

// The default trust list covers every private network, so on a direct LAN
// deployment the connecting client itself could rotate X-Forwarded-For to
// obtain fresh allowances. Forwarded addresses therefore key the sign-in
// limiters only when TRUST_PROXY names the trusted proxies explicitly;
// otherwise the connecting (peer) address is used, which cannot be spoofed.
function forwardedKeysTrusted(req) {
    const trust = req.app?.get?.('trust proxy');
    return trust !== undefined && trust !== false && trust !== 0 && trust !== DEFAULT_PROXY_TRUST;
}

function signInAddressKeys(req) {
    const peer = addressKey(req.socket?.remoteAddress);
    const client = forwardedKeysTrusted(req) ? addressKey(req.ip) : peer;
    return { peer, client };
}

function passwordAttemptKeys(req) {
    const { peer, client } = signInAddressKeys(req);
    const username = String(req.body?.username || '').trim().toLowerCase();
    return {
        identityKey: `${client}:${username}`,
        ipKey: client,
        proxyIdentityKey: client !== peer ? `${peer}:${username}` : null
    };
}

module.exports = {
    AttemptLimiter,
    beginAttempts,
    signInAddressKeys,
    passwordAttemptKeys,
    passwordIdentityLimiter: new AttemptLimiter({
        maxAttempts: 5,
        windowMs: 15 * 60 * 1000,
        blockMs: 15 * 60 * 1000
    }),
    // Caps failures per account across all clients of one proxy, so rotating
    // forwarded addresses can never grant unlimited guesses for an account.
    passwordProxyIdentityLimiter: new AttemptLimiter({
        maxAttempts: 25,
        windowMs: 15 * 60 * 1000,
        blockMs: 15 * 60 * 1000
    }),
    passwordIpLimiter: new AttemptLimiter({
        maxAttempts: 25,
        windowMs: 15 * 60 * 1000,
        blockMs: 15 * 60 * 1000
    }),
    twoFactorLimiter: new AttemptLimiter({
        maxAttempts: 5,
        windowMs: 10 * 60 * 1000,
        blockMs: 10 * 60 * 1000
    }),
    // Caps failed second sign-in steps per account across every challenge and
    // client address. Each password sign-in starts a new challenge, so the
    // per-challenge limit alone does not bound guessing by someone who
    // already knows the password.
    secondFactorAccountLimiter: new AttemptLimiter({
        maxAttempts: 10,
        windowMs: 15 * 60 * 1000,
        blockMs: 15 * 60 * 1000
    })
};
