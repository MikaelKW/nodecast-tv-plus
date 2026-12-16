/**
 * Shared harness for single sign-on tests: a minimal OpenID Connect provider,
 * an isolated application process and helpers that follow the sign-in flow
 * one redirect at a time.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const projectRoot = path.join(__dirname, '..', '..');
const CLIENT_ID = 'nodecast-test-client';
const CLIENT_SECRET = crypto.randomBytes(24).toString('hex');

class CookieJar {
    constructor() { this.cookies = new Map(); }
    absorb(response) {
        for (const header of response.headers.getSetCookie()) {
            const pair = header.split(';', 1)[0];
            const separator = pair.indexOf('=');
            const name = pair.slice(0, separator);
            const value = pair.slice(separator + 1);
            if (value) this.cookies.set(name, value);
            else this.cookies.delete(name);
        }
    }
    header() { return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '); }
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

/**
 * Sends a request without following redirects, so each step of the sign-in
 * flow can be inspected.
 */
async function request(url, { method = 'GET', body, jar = new CookieJar(), headers = {} } = {}) {
    const allHeaders = { ...headers };
    if (body !== undefined) allHeaders['Content-Type'] = 'application/json';
    if (jar.header()) allHeaders.Cookie = jar.header();
    const response = await fetch(url, {
        method,
        headers: allHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual'
    });
    jar.absorb(response);
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
    return { response, payload, jar };
}

function base64url(value) {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/**
 * A minimal OpenID Connect provider. The test decides which identity each
 * authorization code belongs to and can make the token endpoint fail.
 */
async function startProvider() {
    const codes = new Map();
    const accessTokens = new Map();
    const tokenRequests = [];
    let issuer;
    let tokenFailure = null;

    const send = (res, status, value) => {
        const body = JSON.stringify(value);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
    };

    const server = http.createServer((req, res) => {
        const url = new URL(req.url, issuer);
        if (url.pathname === '/.well-known/openid-configuration') {
            return send(res, 200, {
                issuer,
                authorization_endpoint: `${issuer}/authorize`,
                token_endpoint: `${issuer}/token`,
                userinfo_endpoint: `${issuer}/userinfo`
            });
        }
        if (url.pathname === '/token' && req.method === 'POST') {
            let raw = '';
            req.on('data', chunk => { raw += chunk; });
            req.on('end', () => {
                const form = new URLSearchParams(raw);
                tokenRequests.push(Object.fromEntries(form));
                if (tokenFailure) return send(res, tokenFailure.status, tokenFailure.body);
                const authorization = req.headers.authorization || '';
                const [basicId, basicSecret] = authorization.startsWith('Basic ')
                    ? Buffer.from(authorization.slice(6), 'base64').toString().split(':').map(decodeURIComponent)
                    : [form.get('client_id'), form.get('client_secret')];
                if (basicId !== CLIENT_ID || basicSecret !== CLIENT_SECRET) {
                    return send(res, 401, { error: 'invalid_client' });
                }
                const grant = codes.get(form.get('code'));
                codes.delete(form.get('code'));
                if (!grant || form.get('grant_type') !== 'authorization_code') {
                    return send(res, 400, { error: 'invalid_grant' });
                }
                const now = Math.floor(Date.now() / 1000);
                const claims = {
                    iss: issuer,
                    sub: grant.sub,
                    aud: CLIENT_ID,
                    iat: now,
                    exp: now + 300,
                    ...grant.profile,
                    ...grant.claims
                };
                const accessToken = crypto.randomBytes(16).toString('hex');
                accessTokens.set(accessToken, grant);
                return send(res, 200, {
                    access_token: accessToken,
                    token_type: 'Bearer',
                    expires_in: 300,
                    id_token: `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url(claims)}.signature`
                });
            });
            return undefined;
        }
        if (url.pathname === '/userinfo') {
            const token = (req.headers.authorization || '').replace(/^Bearer /, '');
            const grant = accessTokens.get(token);
            if (!grant) return send(res, 401, { error: 'invalid_token' });
            return send(res, 200, { sub: grant.sub, ...grant.profile });
        }
        res.writeHead(404).end();
        return undefined;
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    issuer = `http://127.0.0.1:${server.address().port}`;

    return {
        issuer,
        tokenRequests,
        issueCode(sub, profile = {}, claims = {}) {
            const code = crypto.randomBytes(16).toString('hex');
            codes.set(code, { sub, profile, claims });
            return code;
        },
        failTokenRequests(status, body) { tokenFailure = { status, body }; },
        restoreTokenRequests() { tokenFailure = null; },
        close: () => new Promise(resolve => server.close(resolve))
    };
}

async function waitForServer(baseUrl, child, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`Server exited with code ${child.exitCode}.`);
        try {
            if (await require('./applicationReadiness').isApplicationReady(baseUrl)) return;
        } catch {
            // The server may still be starting.
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('Server did not become ready.');
}

async function startServer(dataDirectory, secrets, provider) {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    let output = '';
    const child = spawn(process.execPath, ['server/index.js'], {
        cwd: projectRoot,
        env: {
            ...process.env,
            NODE_ENV: 'test',
            NODECAST_DATA_DIR: dataDirectory,
            NODECAST_DISABLE_BACKGROUND_JOBS: 'true',
            PORT: String(port),
            APP_ORIGIN: baseUrl,
            JWT_SECRET: secrets.jwt,
            SESSION_SECRET: secrets.session,
            TOTP_ENCRYPTION_KEY: secrets.totp,
            OIDC_ISSUER_URL: provider ? provider.issuer : '',
            OIDC_CLIENT_ID: provider ? CLIENT_ID : '',
            OIDC_CLIENT_SECRET: provider ? CLIENT_SECRET : '',
            OIDC_AUTH_URL: '',
            OIDC_TOKEN_URL: '',
            OIDC_USERINFO_URL: '',
            OIDC_CALLBACK_URL: `${baseUrl}/api/auth/oidc/callback`,
            DISABLE_LOCAL_AUTH: '',
            TRUST_PROXY: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    try {
        await waitForServer(baseUrl, child);
        if (provider) {
            // Discovery runs in the background after start-up.
            const deadline = Date.now() + 15000;
            while (!(await request(`${baseUrl}/api/auth/oidc/status`)).payload?.enabled) {
                if (Date.now() > deadline) throw new Error('Single sign-on did not become available.');
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        }
    } catch (error) {
        console.error(output);
        throw error;
    }
    return { baseUrl, child, output: () => output };
}

async function stopServer(child) {
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
        new Promise(resolve => child.once('exit', resolve)),
        new Promise(resolve => setTimeout(resolve, 5000))
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
}

/**
 * Starts single sign-on in a fresh browser session and returns the state the
 * provider must send back, as the browser would receive it.
 */
async function beginSso(baseUrl, issuer) {
    const jar = new CookieJar();
    const start = await request(`${baseUrl}/api/auth/oidc/login`, { jar });
    assert.equal(start.response.status, 302);
    const authorize = new URL(start.response.headers.get('location'));
    assert.equal(authorize.origin + authorize.pathname, `${issuer}/authorize`);
    assert.equal(authorize.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(authorize.searchParams.get('redirect_uri'), `${baseUrl}/api/auth/oidc/callback`);
    assert.match(authorize.searchParams.get('scope'), /\bopenid\b/);
    const state = authorize.searchParams.get('state');
    assert.ok(state, 'The authorization request carries a state value.');
    return { jar, state };
}

async function callback(baseUrl, jar, params) {
    return request(`${baseUrl}/api/auth/oidc/callback?${new URLSearchParams(params)}`, { jar });
}

// The instance-specific authentication cookie (nodecast_auth_<suffix>).
function authCookie(jar) {
    return [...jar.cookies.keys()].find(name => name.startsWith('nodecast_auth_'));
}

module.exports = {
    CLIENT_ID,
    CLIENT_SECRET,
    CookieJar,
    authCookie,
    beginSso,
    callback,
    getFreePort,
    request,
    startProvider,
    startServer,
    stopServer
};
