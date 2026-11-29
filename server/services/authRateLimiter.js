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
            if (recent.length === 0 && (!entry.blockedUntil || entry.blockedUntil <= now)) {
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
    })
};
