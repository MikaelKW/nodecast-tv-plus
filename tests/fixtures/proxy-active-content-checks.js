const { test, expect } = require('@playwright/test');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { isApplicationReady } = require('../../scripts/helpers/applicationReadiness');

// A provider-controlled file opened directly through the media proxies must
// not run in the application's origin. Each active file marks the document
// if its script runs.
const projectRoot = path.resolve(__dirname, '../..');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const marker = "document.documentElement.setAttribute('data-ran', 'yes')";
const files = {
    '/active/page.html': ['text/html', `<!doctype html><html><body><p id="content">Provider page</p><script>${marker}</script></body></html>`],
    '/active/untyped.html': [null, `<!doctype html><html><body><script>${marker}</script></body></html>`],
    '/active/logo.svg': ['image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" onload="${marker}"><rect width="40" height="40" fill="#6941c6"/><script>${marker}</script></svg>`],
    '/active/logo.png': ['image/png', png]
};

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

async function waitForApp(baseUrl, child) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error('The application exited during startup');
        try {
            if (await isApplicationReady(baseUrl)) return;
        } catch {
            // Not listening yet.
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('The application did not start');
}

test.describe('media proxies and provider-controlled active content', () => {
    let upstream;
    let app;
    let directory;
    let appBase;
    let providerBase;
    let cookie;

    test.beforeAll(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-proxy-active-'));
        upstream = http.createServer((req, res) => {
            const entry = files[new URL(req.url, 'http://provider').pathname];
            if (!entry) {
                res.writeHead(404);
                return res.end();
            }
            const [type, body] = entry;
            res.writeHead(200, type ? { 'Content-Type': type } : {});
            res.end(body);
        });
        const providerPort = await freePort();
        await new Promise(resolve => upstream.listen(providerPort, '127.0.0.1', resolve));
        providerBase = `http://127.0.0.1:${providerPort}`;

        const appPort = await freePort();
        appBase = `http://127.0.0.1:${appPort}`;
        app = spawn(process.execPath, ['server/index.js'], {
            cwd: projectRoot,
            env: {
                ...process.env,
                NODE_ENV: 'test',
                PORT: String(appPort),
                NODECAST_DATA_DIR: path.join(directory, 'data'),
                NODECAST_CACHE_DIR: path.join(directory, 'cache'),
                NODECAST_DISABLE_BACKGROUND_JOBS: 'true',
                ALLOW_LOCAL_MEDIA_URLS: 'true',
                JWT_SECRET: crypto.randomBytes(48).toString('hex'),
                SESSION_SECRET: crypto.randomBytes(48).toString('hex'),
                TOTP_ENCRYPTION_KEY: crypto.randomBytes(48).toString('hex'),
                APP_ORIGIN: '',
                NODECAST_BASE_PATH: '',
                OIDC_ISSUER_URL: '',
                OIDC_AUTH_URL: '',
                OIDC_TOKEN_URL: '',
                OIDC_USERINFO_URL: '',
                DISABLE_LOCAL_AUTH: '',
                OIDC_AUTO_REDIRECT: ''
            },
            stdio: ['ignore', 'ignore', 'ignore']
        });
        await waitForApp(appBase, app);

        const password = crypto.randomBytes(24).toString('base64url');
        const setup = await fetch(`${appBase}/api/auth/setup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'proxy-admin', password, passwordConfirmation: password })
        });
        expect(setup.status).toBe(201);
        cookie = (setup.headers.get('set-cookie') || '').split(';', 1)[0];
        const source = await fetch(`${appBase}/api/sources`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'm3u', name: 'Controlled provider', url: `${providerBase}/playlist.m3u` })
        });
        expect(source.status).toBe(201);
    });

    test.afterAll(async () => {
        if (app && app.exitCode === null) {
            const exited = new Promise(resolve => app.once('exit', resolve));
            app.kill('SIGTERM');
            await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]);
        }
        await new Promise(resolve => upstream?.close(resolve) ?? resolve());
        if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    async function openDirectly(page, route, file) {
        const [name, value] = cookie.split('=');
        await page.context().addCookies([{ name, value, url: appBase }]);
        const url = `${appBase}/api/proxy/${route}?url=${encodeURIComponent(providerBase + file)}`;
        const checked = await page.request.get(url);
        const download = page.waitForEvent('download', { timeout: 5000 }).catch(() => null);
        const navigation = await page.goto(url).catch(() => null);
        let ran = null;
        if (navigation) {
            await page.waitForTimeout(300);
            ran = await page.evaluate(() => document.documentElement.getAttribute('data-ran')).catch(() => null);
        } else {
            await (await download)?.cancel?.();
        }
        return { status: checked.status(), headers: checked.headers(), ran, rendered: Boolean(navigation) };
    }

    for (const [route, file, type] of [
        ['stream', '/active/page.html', 'application/octet-stream'],
        ['stream', '/active/logo.svg', 'application/octet-stream'],
        ['image', '/active/logo.svg', 'image/svg+xml']
    ]) {
        test(`${file} opened through the ${route} proxy does not run`, async ({ page }) => {
            const result = await openDirectly(page, route, file);
            expect(result.ran).toBeNull();
            expect(result.status).toBe(200);
            expect(result.headers['x-content-type-options']).toBe('nosniff');
            expect(result.headers['content-security-policy']).toContain('sandbox');
            expect(result.headers['content-type']).toBe(type);
        });
    }

    for (const file of ['/active/page.html', '/active/untyped.html']) {
        test(`${file} is refused by the image proxy`, async ({ page }) => {
            const result = await openDirectly(page, 'image', file);
            expect(result.ran).toBeNull();
            expect(result.status).toBe(415);
            expect(result.headers['content-type']).toMatch(/^text\/plain/);
        });
    }

    test('proxied SVG and PNG images still display', async ({ page }) => {
        const [name, value] = cookie.split('=');
        await page.context().addCookies([{ name, value, url: appBase }]);
        await page.goto(`${appBase}/api/version`);
        const sizes = await page.evaluate(async ({ provider }) => {
            const load = file => new Promise(resolve => {
                const image = new Image();
                image.onload = () => resolve(image.naturalWidth);
                image.onerror = () => resolve(0);
                image.src = `/api/proxy/image?url=${encodeURIComponent(provider + file)}`;
            });
            return { svg: await load('/active/logo.svg'), png: await load('/active/logo.png') };
        }, { provider: providerBase });
        expect(sizes).toEqual({ svg: 40, png: 1 });
    });
});
