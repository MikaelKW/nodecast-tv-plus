<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/img/logo-banner.png" />
    <source media="(prefers-color-scheme: light)" srcset="public/img/logo-banner-light.png" />
    <img src="public/img/logo-banner-light.png" alt="NodeCast TV Plus" height="80" />
  </picture>
</p>

<p align="center">
  <a href="https://github.com/MikaelKW/nodecast-tv-plus/actions/workflows/ci.yml"><img src="https://github.com/MikaelKW/nodecast-tv-plus/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status" /></a>
  <a href="https://github.com/MikaelKW/nodecast-tv-plus/releases"><img src="https://img.shields.io/github/v/release/MikaelKW/nodecast-tv-plus?display_name=tag" alt="Latest release" /></a>
  <a href="https://hub.docker.com/r/mikaelkw/nodecast-tv-plus"><img src="https://img.shields.io/badge/Docker%20Hub-nodecast--tv--plus-2496ED?logo=docker&logoColor=white" alt="Docker Hub" /></a>
  <a href="https://github.com/MikaelKW/nodecast-tv-plus/pkgs/container/nodecast-tv-plus"><img src="https://img.shields.io/badge/GHCR-nodecast--tv--plus-2496ED?logo=docker&logoColor=white" alt="GitHub Container Registry" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-blue" alt="GPL-3.0 license" /></a>
</p>

# NodeCast TV Plus

NodeCast TV Plus is a modern, self-hosted IPTV player for Live TV, programme guides, movies, and series. It is an independent, enhanced fork of [NodeCast TV](https://github.com/technomancer702/nodecast-tv).

NodeCast TV Plus is a player only. It does not include, sell, or provide television channels or other media. Use it only with sources you are legally entitled to access.

## Highlights

- Live TV with categories, favorites, fast channel changes, an interactive TV guide, progressive catalogue loading, and complete server-side search designed for very large providers.
- Movies and series with posters, metadata, seasons, episodes, favorites, watch progress, and total duration when available.
- Xtream Codes, M3U playlists, and separate XMLTV/EPG sources.
- Smart direct play, remuxing, and FFmpeg transcoding for browser compatibility.
- In-player quality limits, audio-track selection, preferred subtitle languages, and automatic subtitle modes.
- Consistent subtitle rendering with customizable size, colors, background opacity, edge style, and vertical position, including a live appearance preview.
- NVIDIA NVENC, AMD AMF, Intel Quick Sync, and VAAPI hardware acceleration where supported by the host.
- Local accounts with administrator/viewer roles, account-specific preferences, passkeys, TOTP two-factor authentication, recovery codes, and password safeguards.
- Standards-based OIDC single sign-on with optional SSO-only mode.
- Per-source visibility controls, configurable navigation, and light/dark/system themes.
- Multi-architecture Docker images for `linux/amd64` and `linux/arm64`.

## Interface

<p align="center">
  <img src="public/img/screenshots/screenshot-dashboard.png" width="49%" alt="NodeCast TV dashboard" />
  <img src="public/img/screenshots/screenshot-2.png" width="49%" alt="NodeCast TV programme guide" />
  <img src="public/img/screenshots/screenshot-3.png" width="49%" alt="NodeCast TV movie library" />
  <img src="public/img/screenshots/screenshot-settings.png" width="49%" alt="NodeCast TV transcoding settings" />
</p>

These screenshots were inherited from upstream NodeCast TV. Some will be replaced as the NodeCast TV Plus interface and themes evolve.

## Quick start with Docker Compose

### Requirements

- Docker Engine
- Docker Compose v2 (`docker compose`)

### 1. Create `compose.yml`

The file below is an example deployment:

```yaml
services:
  nodecast-tv-plus:
    image: mikaelkw/nodecast-tv-plus:latest
    container_name: nodecast-tv-plus
    restart: unless-stopped
    ports:
      - "3000:3000"
    env_file:
      - .env
    volumes:
      - nodecast-tv-plus-data:/app/data
    security_opt:
      - no-new-privileges:true

volumes:
  nodecast-tv-plus-data:
    name: nodecast-tv-plus-data
```

This example reads its environment variables from `.env`. An environment file is not strictly required—variables can instead be configured directly through Docker or another container platform—but it is recommended because it keeps security secrets separate from `compose.yml`.

The example uses [Docker Hub](https://hub.docker.com/r/mikaelkw/nodecast-tv-plus). The equivalent GitHub Container Registry image is `ghcr.io/mikaelkw/nodecast-tv-plus:latest`.

`latest` follows the newest stable release. For controlled upgrades, replace it with an exact version tag from the [Releases](https://github.com/MikaelKW/nodecast-tv-plus/releases) page.

### 2. Generate the security secrets

Generate three different random values:

```bash
openssl rand -hex 48
openssl rand -hex 48
openssl rand -hex 48
```

Create `.env` and paste a different generated value after each security variable:

```env
NODE_ENV=production
JWT_SECRET=replace-with-the-first-generated-value
SESSION_SECRET=replace-with-the-second-generated-value
TOTP_ENCRYPTION_KEY=replace-with-the-third-generated-value
TZ=YOUR_REGION/YOUR_CITY
```

`NODE_ENV=production` makes the container refuse to start if `JWT_SECRET` or `SESSION_SECRET` is missing or weak. This prevents a production installation from silently using temporary development secrets.

`TZ` is optional. Replace `YOUR_REGION/YOUR_CITY` with the appropriate [IANA time zone](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones), such as `America/New_York`, or remove the line if the default UTC time zone is suitable.

Restrict the file so that only its owner can read or modify it:

```bash
chmod 600 .env
```

These values protect logins, sessions, and local-account two-factor authentication. Preserve the same values across container upgrades and restores. Changing `TOTP_ENCRYPTION_KEY` makes existing TOTP enrollments unusable.

See [configuration loading](docs/CONFIGURATION.md) for environment/file precedence and compatibility notes for custom dotenv settings.

<details>
<summary><strong>Generate the complete .env file automatically with Docker</strong></summary>

If OpenSSL is unavailable, this command creates `.env` with three independent random secrets:

```bash
docker run --rm node:24-alpine node -e "const c=require('crypto'); console.log('NODE_ENV=production'); for (const n of ['JWT_SECRET','SESSION_SECRET','TOTP_ENCRYPTION_KEY']) console.log(n+'='+c.randomBytes(48).toString('hex'))" > .env
chmod 600 .env
```

Add an optional `TZ` line afterward if required.

</details>

### 3. Start NodeCast TV Plus

```bash
docker compose up -d
```

Open `http://YOUR-SERVER-IP:3000` and create the initial administrator account. Usernames retain their chosen capitalization for display but are case-insensitive when signing in. If an upstream installation migrated to this fork already contains names that differ only by capitalization, those accounts continue to require their exact spelling until an administrator renames them uniquely.

Check the container:

```bash
docker compose ps
```

The container reports `healthy` when its local health checks pass. The lightweight `/api/health` endpoint does not contact IPTV providers or expose configuration. Sign-in readiness is tracked separately: an initial catalogue import can show “Server is starting. Please wait.” while the container remains healthy. Existing usable catalogues do not wait for an ordinary provider refresh. See [application startup readiness](docs/STARTUP_READINESS.md) for waiting limits and upgrade behavior.

<details>
<summary><strong>Docker run alternative</strong></summary>

The same installation can be started without Compose:

```bash
docker run -d \
  --name nodecast-tv-plus \
  --restart unless-stopped \
  --env-file .env \
  --security-opt no-new-privileges:true \
  -p 3000:3000 \
  -v nodecast-tv-plus-data:/app/data \
  mikaelkw/nodecast-tv-plus:latest
```

Use `docker ps` to check the container and `docker logs nodecast-tv-plus` to view its logs.

</details>

## Updating

Back up the persistent data volume and `.env` file before upgrading. Then pull and recreate the container:

When using `latest`, run:

```bash
docker compose pull
docker compose up -d
```

When using an exact version tag, first change the `image` value in `compose.yml` to the intended new version, then run the same commands.

The `/app/data` volume contains users, sources, settings, favorites, and watch history. Recreating the container is safe when this volume and `.env` are preserved.

To roll back, restore the pre-upgrade data backup and use the previous image tag. Downgrading a data volume already modified by a newer release is not guaranteed.

See [upgrade, backup and rollback](docs/UPGRADING.md) for backup steps and version-specific notes. v2.8.0 converts catalogue and watch-history data automatically on its first start, so that start can take longer than usual and temporarily needs extra free disk space.

<details>
<summary><strong>Updating a container created with Docker run</strong></summary>

Pull the intended image, stop and remove the old container, then repeat the Docker Run command from the installation section:

```bash
docker pull mikaelkw/nodecast-tv-plus:latest
docker stop nodecast-tv-plus
docker rm nodecast-tv-plus
```

The named `nodecast-tv-plus-data` volume and `.env` file are not removed by these commands. Reusing both preserves the installation.

</details>

## Configuration

Settings that are not listed below are normally managed inside the application.

### Security variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `JWT_SECRET` | Yes | Protects authentication tokens. Use a unique random value of at least 32 characters. |
| `SESSION_SECRET` | Yes | Protects login sessions. It must be different from `JWT_SECRET`. |
| `TOTP_ENCRYPTION_KEY` | For local-account MFA | Encrypts authenticator-app secrets. Preserve it across upgrades and restores. |

The quick-start command generates all three values securely.

### Common optional variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | Not set | Set to `production` to make startup fail when `JWT_SECRET` or `SESSION_SECRET` is missing or weak instead of using temporary development secrets. Recommended as an additional production safeguard. |
| `APP_ORIGIN` | Automatic | Public origin, such as `https://tv.example.com`, when automatic reverse-proxy detection is unsuitable. Also required for passkeys. |
| `AUTH_COOKIE_SECURE` | Automatic | Force secure cookies with `true`, or disable them with `false`. Normally leave unset. |
| `TRUST_PROXY` | `loopback, linklocal, uniquelocal` | Express `trust proxy` setting: which proxy hops may set `X-Forwarded-*` headers. |
| `TZ` | `Etc/UTC` | Container time zone using an IANA name such as `Europe/Oslo`. |
| `NODECAST_BASE_PATH` | Empty | Public subpath when hosting below a path, for example `/nodecast`. |
| `NODECAST_INSTANCE_ID` | Automatic | Distinguishes cloned installations that share a hostname. Ordinary installations do not need this. |
| `ALLOW_LOCAL_MEDIA_URLS` | `false` | Allows loopback sources such as `http://127.0.0.1`. Private LAN addresses do not require it. |
| `TRANSCODE_START_TIMEOUT_SECONDS` | `15` | Seconds to wait per transcode startup attempt. Accepts `1` to `300`. |

Add optional values on new lines in `.env`, then apply them with:

```bash
docker compose up -d
```

Provider requests follow one address policy, including redirects and HLS playlist entries such as variants, segments and keys: public addresses are allowed, while private LAN and loopback addresses are reached only when they belong to a configured source. This applies equally to FFmpeg and FFprobe, which reach the network through an internal checkpoint on the loopback interface. Proxy settings such as `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` in the container environment do not apply to them.

Each installation stores a stable identifier in `/app/data`. This keeps separate NodeCast TV Plus containers on different ports of the same hostname signed in independently. When cloning an existing data volume, set a different stable `NODECAST_INSTANCE_ID` for each clone.

<details>
<summary><strong>OIDC single sign-on</strong></summary>

Add these values to `.env`:

```env
OIDC_ISSUER_URL=https://identity.example.com/application/o/nodecast/
OIDC_CLIENT_ID=your-client-id
OIDC_CLIENT_SECRET=your-client-secret
OIDC_CALLBACK_URL=https://tv.example.com/api/auth/oidc/callback
```

NodeCast TV Plus uses the provider's standard OIDC discovery document. Authentik, Keycloak, and other standards-compliant providers do not need provider-specific endpoint configuration.

OIDC URLs must use HTTPS except when testing through localhost.

New SSO accounts receive the Viewer role. An administrator can promote them under **Settings > Users**.

To use SSO-only sign-in:

```env
DISABLE_LOCAL_AUTH=true
OIDC_AUTO_REDIRECT=true
```

Before disabling local sign-in:

1. Complete the initial local administrator setup.
2. Confirm that an SSO account can sign in.
3. Promote the intended SSO account to Administrator.
4. Back up `/app/data` and `.env`.
5. Enable SSO-only mode, restart, and verify administrator access.

If local sign-in remains enabled, `login.html?local=1` bypasses automatic SSO redirect for that visit.

For unusual providers without discovery, `OIDC_AUTH_URL`, `OIDC_TOKEN_URL`, and `OIDC_USERINFO_URL` can override the individual endpoints.

</details>

<details>
<summary><strong>Reverse proxy and subpath notes</strong></summary>

Forward the original host and protocol, allow streaming responses, and disable proxy buffering. For HTTPS deployments, enabling **Force Backend Proxy** under **Settings > Transcoding** can resolve mixed-content or provider CORS restrictions.

The backend trusts `X-Forwarded-*` headers from loopback and private-network proxies. When TLS terminates further upstream — for example, a CDN or tunnel that connects to the container over plain HTTP from a public address — the backend may still treat requests as HTTP. Typical symptoms are `Cross-site request blocked` during local sign-in and `http://` stream URLs on an `https://` page, which browsers block as mixed content.

- Route through at least one proxy hop on a private address that forwards the original scheme (`X-Forwarded-Proto: https`), or
- Pin the public origin in `.env`:

```env
APP_ORIGIN=https://tv.example.com
```

`APP_ORIGIN` fixes the same-origin check for local sign-in. HLS playlists rewritten by the backend proxy use root-relative URLs, so stream requests inherit the page scheme and work over HTTP and HTTPS alike. For advanced topologies, `TRUST_PROXY` overrides which proxy hops are trusted: `false` disables header trust, a number from 0 to 10 sets the maximum proxy hop count, and a comma-separated subnet list names trusted hops explicitly. The value `true` is rejected and falls back to the default private-network list.

Password and passwordless passkey sign-in use the same address policy, with separate failed-attempt allowances. Forwarded client addresses are used only with an explicit `TRUST_PROXY` configuration that differs from the default private-network list and is not `false` or `0`. An omitted setting or `true` keeps that default connecting-address policy for these limits. IPv4-mapped addresses are normalized to IPv4, and IPv6 addresses in one `/56` share an allowance. A separate password allowance caps failures for one account across clients of the same proxy at 25 per 15 minutes; a successful sign-in does not clear that shared count.

The second sign-in step allows five failed attempts per sign-in and ten per account in 15 minutes, counted across all sign-ins and client addresses. Attempts that are still being checked count toward these allowances, and each sign-in is verified one request at a time. A correct password that still requires a second step does not clear earlier password failures on its own; they are cleared once the second step succeeds, or expire with their period.

For per-client sign-in allowances behind a reverse proxy, configure only verified proxy hops. Prefer a stable proxy address, or a dedicated proxy-only network range if container addresses change on recreation. A general LAN/Docker subnet or a gateway address shared with direct connections is not a proxy-only boundary. This topology requires access to NodeCast's backend port to be restricted to the proxy, and the proxy must replace incoming forwarding headers with the client information it verifies. Trusting a hop count requires the same controlled network path, including any shorter routes. The password account cap is not a replacement for these deployment boundaries. The address that delivered a request in Settings > Logs helps identify the path, but that address alone does not establish that it is safe to trust.

When publishing at a subpath such as `https://tv.example.com/nodecast/`:

```env
NODECAST_BASE_PATH=/nodecast
```

The reverse proxy must strip that prefix before forwarding requests. Preserve the trailing slash. When using SSO, register and configure the complete callback URL:

```env
OIDC_CALLBACK_URL=https://tv.example.com/nodecast/api/auth/oidc/callback
```

</details>

## Add content

1. Open **Settings > Sources**.
2. Add an Xtream Codes connection, M3U playlist, or separate EPG source.
3. Wait for the initial synchronization to finish.
4. Browse the available content under **Live TV**, **TV Guide**, **Movies**, or **Series**.

Source settings can control whether content appears in Live TV, Movies, or Series. The **Manage Content** tab controls individual groups and channels.

For Xtream sources, administrators see the provider-reported account status below each source: active, trial, expired or another provider status, the end date, and connection usage when the provider reports it. **Test** refreshes the status; otherwise it is cached for 30 seconds. The values are a snapshot from the provider, not a live connection counter. Provider credentials are not included in the response, and source management remains available when the provider does not return account information.

<p align="center">
  <img src="docs/images/xtream-account-status.png" width="70%" alt="Xtream account status below a source in Settings" />
</p>

## Live TV channel list

On desktop-width windows (769 pixels and wider), the Live TV channel list can be resized while a channel is playing:

- Drag the edge between the channel list and the player with a mouse, pen or touch.
- Focus the edge with <kbd>Tab</kbd> and use <kbd>Left</kbd>/<kbd>Right</kbd> to resize. Hold <kbd>Shift</kbd> for larger steps. <kbd>Home</kbd> and <kbd>End</kbd> select the narrowest and widest size.
- Double-click the edge or press <kbd>Escape</kbd> while it is focused to return to the default width.

The width ranges from 220 to 640 pixels and never exceeds 60% of the window. It is saved per browser, not per account. Narrow windows and phones keep the existing channel drawer.

<p align="center">
  <img src="docs/images/live-tv-resizable-channel-list.png" width="70%" alt="Live TV with a widened channel list" />
</p>

## Playback and transcoding

Keep **Auto Transcode (Smart)** enabled unless troubleshooting a specific provider. NodeCast TV Plus probes each stream and chooses direct playback, remuxing, audio conversion, or full transcoding as needed.

During playback:

- **Auto** uses the normal best-effort quality behavior.
- A resolution limit can be selected without leaving the player.
- Available audio and subtitle tracks can be changed for movies and episodes.
- A provider may prevent a requested quality limit; playback then returns to the original stream with a clear notice.

Common adjustments under **Settings > Transcoding**:

| Problem | Adjustment |
| --- | --- |
| Browser reports CORS or mixed-content errors | Enable **Force Backend Proxy**. |
| Video plays without audio | Enable **Force Audio Transcode**. |
| Browser cannot decode the video | Enable **Force Video Transcode**. |
| Provider startup is unusually slow | Increase `TRANSCODE_START_TIMEOUT_SECONDS` in `.env`. |
| Constant buffering | Lower the maximum resolution or quality preset, check available CPU/GPU and network capacity, and compare HLS with MPEG-TS output when the Xtream provider offers both. |

HLS is preferred. Raw MPEG-TS streams are automatically remuxed when required. RTMP and RTSP cannot be played directly by web browsers.

### Mobile playback, audio recovery and subtitle selection

- **Fullscreen on phones.** The Watch player fits short portrait and landscape screens below the navigation bar. When the browser cannot put the whole player in fullscreen, as on iPhone, the video's native fullscreen is used instead. Playback and the selected subtitles continue when entering and leaving fullscreen.
- **HLS audio recovery.** In Chromium-based browsers, some HLS streams lose audio after a discontinuity, such as an advertising break. Live TV and the Watch player then refresh the browser's media decoder on the same stream, keeping the playback position, pause state and selected subtitles. Recovery also handles media errors, is limited to three attempts within 30 seconds and is cancelled when another stream starts. It does not resolve every provider-related audio interruption. Native HLS playback, such as in Safari, is unchanged.
- **Subtitle selection.** The Live TV subtitle menu lists only subtitle and caption tracks of the current stream; metadata tracks and tracks left over from a previous stream are not shown. Forced and SDH variants are labelled, and identically named tracks are numbered. **Off** and a manual choice are kept during audio recovery.

### Personal subtitle preferences

Open **Settings > Preferences** to choose a preferred subtitle language and automatic mode for Movies and Series: **No subtitles**, **Default**, **Forced only**, or **Always preferred**. Select a language to enable **Always preferred**; tracks can still be changed manually during playback.

Subtitle appearance controls include text size and color, background color and opacity, edge style, and vertical position, with a live preview. These settings apply only to the signed-in account, including viewer accounts; they do not change global server settings.

The HTML subtitle overlay uses these controls during ordinary playback and web fullscreen. iPhone/iPad native fullscreen and other browser-controlled playback surfaces use native subtitle rendering, which may not honor the same appearance settings.

<details>
<summary><strong>Browser codec support and stream types</strong></summary>

Browser codec support depends on the browser, operating system, device hardware, and installed media components. NodeCast TV Plus probes streams and converts unsupported media when smart transcoding is enabled.

| Codec | Typical browser behavior |
| --- | --- |
| H.264 / AVC video | Broad native support and normally played directly. |
| H.265 / HEVC video | Native support varies; otherwise video is transcoded. |
| AV1 video | Native support varies by browser and hardware; otherwise video is transcoded. |
| AAC audio | Broad native support and normally played directly. |
| AC3 / EAC3 audio | Support varies; audio is converted to AAC when required. |

On Windows, Microsoft provides the [HEVC Video Extensions](https://apps.microsoft.com/detail/9nmzlz57r3t7) for applications and browsers that use the system's HEVC support. Native playback still depends on the browser, Windows version, hardware, and media format.

[WebKit documents AV1 support](https://webkit.org/blog/14445/webkit-features-in-safari-17-0/#av1) in Safari on devices with AV1 hardware decoding. On other Apple devices, smart transcoding provides the compatibility fallback.

Supported input and delivery types:

| Stream type | Support |
| --- | --- |
| HLS (`.m3u8`) | Preferred for Live TV and adaptive streaming. |
| MPEG-TS (`.ts`) | Supported through automatic or forced remuxing/transcoding. |
| Progressive VOD files | Supported when the provider exposes a browser-compatible or processable media URL. |
| RTMP / RTSP | Not played directly because web browsers do not support these protocols natively. |

</details>

<details>
<summary><strong>Transcoding settings reference</strong></summary>

All stream-processing options are under **Settings > Transcoding**.

| Setting | Options | Purpose |
| --- | --- | --- |
| **Hardware Encoder** | Auto, NVENC, AMF, QSV, VAAPI, Software | Selects GPU or software encoding. Auto uses the best detected option. |
| **Max Resolution** | 4K, 1080p, 720p, 480p | Best-effort upper limit for transcoded output. Lower values reduce processing and bandwidth. |
| **Quality Preset** | High, Medium, Low | Balances picture quality against CPU/GPU work and bandwidth. |
| **Audio Mix Preset** | Auto, ITU, Night Mode, Cinematic, Passthrough | Controls how multi-channel audio is converted for browser playback. |

Audio mix presets:

| Preset | Behavior |
| --- | --- |
| **Auto (Smart)** | Copies compatible stereo AAC and uses a balanced downmix for multi-channel audio. |
| **ITU-R BS.775** | Standard balanced surround-to-stereo downmix. |
| **Night Mode** | Emphasizes dialogue and reduces loud bass or effects. |
| **Cinematic** | Preserves a wider, more spacious presentation. |
| **Passthrough** | Avoids audio processing when the browser and source are already compatible. |

Stream-processing controls:

| Setting | Purpose |
| --- | --- |
| **Auto Transcode (Smart)** | Probes each stream and chooses direct playback, remuxing, audio conversion, or full transcoding. Recommended for most installations. |
| **Force Audio Transcode** | Converts audio to AAC while preserving compatible video. Useful when video works but audio does not. |
| **Force Video Transcode** | Converts both video and audio for sources a browser cannot decode. |
| **Force Remux** | Forces a container conversion without re-encoding compatible audio/video tracks. |
| **Stream Output Format** | Chooses the HLS or MPEG-TS format requested from an Xtream provider. |
| **Force Backend Proxy** | Sends provider media through NodeCast TV Plus to handle CORS, mixed-content, or provider-access restrictions. |

</details>

<details>
<summary><strong>Hardware acceleration</strong></summary>

Hardware acceleration requires compatible host drivers and access to the GPU from the container.

For Intel Quick Sync or VAAPI devices, add this to the service in `compose.yml`:

```yaml
    devices:
      - /dev/dri:/dev/dri
```

For NVIDIA NVENC, install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) and add:

```yaml
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: 1
              capabilities: [gpu, utility, video, compute]
```

Recreate the container, then check **Settings > Transcoding** for detected hardware. Availability depends on the host, drivers, container runtime, and codecs involved.

</details>

<details>
<summary><strong>IPTV middleware, TVHeadend, and Acestream</strong></summary>

### IPTV middleware

Middleware such as Dispatcharr, Threadfin, xTeVe, or m3u-editor may expose streams without browser-compatible CORS headers or as raw MPEG-TS.

Recommended starting point:

1. Keep **Auto Transcode (Smart)** enabled.
2. Enable **Force Backend Proxy** if the browser reports CORS, HTTPS mixed-content, or provider-access errors.
3. Prefer HLS output from the middleware when it is available.

### TVHeadend

The simplest option is to enable **Force Backend Proxy** under **Settings > Transcoding**.

Alternatively, configure the NodeCast TV Plus origin in TVHeadend's CORS settings. Include the complete protocol, hostname, and port, for example `http://192.168.1.100:3000`.

If authentication fails, confirm that the M3U URL and TVHeadend authentication mode are compatible. Different TVHeadend stream profiles may also produce different browser results.

### Acestream and other P2P gateways

HLS output is recommended:

```text
http://gateway:6878/ace/manifest.m3u8?id=STREAM_ID
```

Raw MPEG-TS output can also be processed, but requires backend remuxing and may place more load on the server:

```text
http://gateway:6878/ace/getstream?id=STREAM_ID
```

Stream availability and legality depend on the configured source. NodeCast TV Plus does not provide Acestream IDs or media.

</details>

## Two-factor authentication and passkeys

Local accounts manage their sign-in protection from the username menu under **Account security**:

- **Passkeys** sign in with the device's fingerprint, face, or screen lock through **Sign in with a passkey** on the login page, without a password. Passkeys can be stored by the operating system (such as Windows Hello or iCloud Keychain), a password manager, or a security key, and a phone can be used through the browser's QR-code option.
- **Authenticator-app TOTP** adds a six-digit code after the password.
- **Recovery codes** are created with the first passkey or authenticator app and work in place of either. Each code works once, and the codes are only shown when they are created or regenerated.

Once an account has a passkey or an authenticator app, signing in with its password always requires a second step: a passkey, an authenticator code, or a recovery code. Removing the last of these makes password-only sign-in available again and deletes the recovery codes. Adding or removing a factor requires the current password and, when one exists, a current factor.

Passkeys require `APP_ORIGIN` to be set to the HTTPS address used to open NodeCast TV Plus, for example:

```env
APP_ORIGIN=https://tv.example.com
```

Passkeys are tied to that host name. They cannot be used through an IP address or plain HTTP, such as `http://192.168.1.20:3000`; `http://localhost` is accepted for local testing. When the installation is opened through another address, password, TOTP, and recovery-code sign-in keep working, and the account page explains why passkeys are unavailable. Changing the host name in `APP_ORIGIN` means existing passkeys stop working and must be registered again; sign in with the password and a recovery code or authenticator code to do so. A `NODECAST_BASE_PATH` does not affect passkeys.

Keep both `/app/data` and `TOTP_ENCRYPTION_KEY` in the deployment backup. Passkeys and recovery codes are stored in `/app/data`; recovery codes created before passkey support continue to work, but still need the same `TOTP_ENCRYPTION_KEY`.

An administrator can reset another account's second factors under **Settings > Users**. The reset removes its authenticator app, all passkeys, and all recovery codes, and cancels pending sign-ins for that account. Changing an account's password also cancels its pending sign-ins and any passkey registration or authenticator-app enrollment that was started with the previous password.

Signing out ends that device's session on the server, so a copied session stops working. Changing a password or a second factor, or an administrator resetting second factors, signs the account out on every other device; the device that made the change stays signed in. **Account > Signed-in devices > Sign out other devices** does the same on request, and an administrator can sign an account out on every device from **Settings > Users > Edit**. Sessions created before v2.8.1 are not accepted after the update, so every account signs in once.

### Requiring two-factor authentication

Administrators can require a second factor for local accounts under **Settings > Users** with **Require two-factor authentication for local accounts**. The setting is off by default. Changing it requires the administrator's current password and second factor.

When it is on:

- Local accounts without a passkey or authenticator app, including existing accounts, see the MFA prompt without **Skip** after signing in and can only open **Account security** until they add one. The server refuses other requests from these accounts with the error code `MFA_ENROLLMENT_REQUIRED`; signing out keeps working.
- Accounts cannot remove their last passkey or authenticator app.
- After an administrator resets an account's second factors, that account has to add a new one at its next sign-in.
- Sign-ins through SSO are not affected and keep following the identity provider's policy. The exemption follows the sign-in, not the account: a password sign-in to a local account that is also linked to SSO is covered, and such an account keeps its last passkey or authenticator app.
- Only an account that is still an administrator when the change is saved can change the setting; removing the role ends that right for sessions that are already signed in.

To prevent lockouts, the setting can only be turned on when at least one method is available (`TOTP_ENCRYPTION_KEY` is set, or passkeys are available through `APP_ORIGIN`), and only by an administrator who already has a passkey or authenticator app. If the server later starts without any available method, the saved setting is kept but not enforced until a method is available again. Resetting the general settings does not change it.

An administrator who loses access can recover it:

- With a recovery code: sign in with the password and the recovery code, then replace the authenticator app under **Account security**, or turn the requirement off with the password and another recovery code.
- Without any factor or recovery code: another administrator resets the account's second factors under **Settings > Users**. At the next sign-in the account adds a new passkey or authenticator app and can then use the application, including turning the requirement off.

Changes to this setting are not yet recorded in the sign-in activity log.

SSO accounts use the identity provider's authentication and MFA policy.

## Sign-in activity log

Administrators can review sign-in activity under **Settings > Logs**. Each entry records the time, the account or attempted username, the event (sign-in, sign-out or initial setup), the outcome and reason, the method (password, SSO or passkey, with the authenticator code, recovery code or passkey used as a second step), the client IP address, the address that delivered the request, the trusted forwarding chain, the host name used, and the browser user agent. Both steps of a two-factor sign-in share a flow ID, and a successful sign-in is recorded only after every required step has completed.

Entries can be filtered by date, account, IP address, outcome and event. They are stored in `/app/data/content.db`, survive restarts, and are removed after a configurable retention period (default 90 days) or beyond a maximum number of entries (default 50,000). Password and verification-code fields, recovery-code fields, passkey responses, session cookies and authentication tokens are excluded from recording. Attempted usernames are recorded as entered, subject to length and character limits, and can contain sensitive information accidentally entered in that field.

Repeated activity and failures can be grouped into counted summaries. Successful activity, challenged two-factor evidence and ordinary failures have separate storage allowances, and protected activity is shared fairly between accounts. Pending counts are saved periodically and during shutdown, but an abrupt crash or storage failure can lose unsaved counts. See [sign-in activity and retention](docs/SIGN_IN_ACTIVITY.md) for grouping, filtering, retention limits and recovery behaviour.

The client IP address follows `TRUST_PROXY`: behind a trusted reverse proxy it is the forwarded client address, otherwise the direct connection address. Forwarded headers from untrusted addresses are ignored. Attempted usernames and IP addresses are personal data; choose a retention period that suits your privacy obligations.

## Migrating from upstream NodeCast TV

Downgrading from NodeCast TV Plus back to upstream NodeCast TV after Plus has opened the data volume is not supported. Returning to upstream requires restoring the complete backup created before migration.

The current release verifies upgrades from upstream NodeCast TV `v2.1.1`, internal version `2.1.4` and `v2.2.8`, and from NodeCast TV Plus `v2.8.0`. Other upstream versions after `v2.1.1`, including `v2.2.1`, are outside the verified migration scope for this release. The automated release gate checks that accounts, source configuration, settings, favorites, history, hidden content, and authentication data survive the upgrade.

Authenticator-app two-factor authentication from upstream `v2.2.8` is carried over when NodeCast TV Plus first starts: users keep their authenticator app, and their recovery codes stay valid until used. This needs `TOTP_ENCRYPTION_KEY` in `.env` and the upstream encryption key, which is the `totp.key` file in the existing storage. When upstream used its own `TOTP_ENCRYPTION_KEY` instead, keep that same value as `TOTP_ENCRYPTION_KEY`. An account whose authenticator app cannot be carried over cannot sign in with its password alone: it signs in with one of its recovery codes, or after an administrator resets its two-factor authentication under **Settings > Users**. The server log names such accounts at each start, and each start tries again.

Before migrating:

1. Stop the old container.
2. Back up the complete storage currently mounted at `/app/data`.
3. Create `compose.yml` and `.env` as described above.
4. Mount the **existing** upstream storage at `/app/data` instead of creating an empty volume.
5. Start NodeCast TV Plus and verify login, sources, favorites, history, and playback before removing the backup.

Migration support is version-specific. Future upstream or Plus versions are not assumed compatible until they pass the release gate. Configuration stored outside `/app/data`, including reverse-proxy, OIDC, device mappings, and custom integrations, must be migrated separately.

See the [changelog](https://github.com/MikaelKW/nodecast-tv-plus/blob/main/CHANGELOG.md) and [release notes](https://github.com/MikaelKW/nodecast-tv-plus/releases) for version-specific upgrade information.

## Troubleshooting

### Diagnostics and support snapshots

Administrators can open **Settings > Diagnostics** to review recent playback and synchronization events, correlate related events by trace ID, and prepare a bounded support snapshot. Nothing is uploaded automatically; review the preview before downloading or sharing it.

See [Diagnostics and support snapshots](docs/DIAGNOSTICS.md) for event explanations, retention limits, and safe-sharing guidance.

### Container does not become healthy

```bash
docker compose ps
docker compose logs --tail=200 nodecast-tv-plus
```

Confirm that `JWT_SECRET` and `SESSION_SECRET` are supplied through `.env`, the `environment` section of `compose.yml`, or the container platform, and that port `3000` is not already in use. `TOTP_ENCRYPTION_KEY` is additionally required when local accounts use authenticator-app MFA.

### Provider or playback problem

Test another known-working channel first, then review **Settings > Transcoding**. Provider outages, expired credentials, unsupported codecs, CORS restrictions, and insufficient transcoding resources can look similar in the player.

When reporting a problem, redact provider URLs, credentials, query tokens, and cookies from logs and screenshots.

### Preserve data before experimenting

Do not remove or replace the `/app/data` volume while troubleshooting. Make a backup before changing image versions or migration settings.

## Development and contributing

The normal Docker installation above uses a published image and does **not** build source code locally.

Installing or running from source requires Node.js 22 or newer. Node.js 24 is recommended for new source installations. Existing source installations on Node.js 20 or earlier need to upgrade Node.js before upgrading Plus. The official Docker images already include Node.js 24.

On Linux, source installs using npm older than 11.16 also require Python 3, make and a C++ compiler. This includes npm 10 bundled with Node.js 22 and older npm 11 versions bundled with earlier Node.js 24 releases. For example, Debian and Ubuntu provide these tools with `sudo apt-get install python3 make g++`. These npm versions ignore the install-script policy and run an inferred native build for SQLite, even though the package includes its binding. npm 11.16 and newer skip that unnecessary build through the policy in `package.json`. These source-install requirements do not apply when using the published Docker images.

On a Node.js version supported by npm 11, upgrading npm with `npm install -g npm@11` is an alternative to installing build tools. This route was tested on Node.js 22.24 with npm 11.21.3. The `npm@11` selector keeps this alternative on npm 11 rather than installing a newer major version.

After installing source dependencies, `node scripts/source-install-check.js` verifies a SQLite query and runs both bundled media tools, including generating and probing a short synthetic audio file. Source installs allow the bundled FFmpeg and FFprobe installer scripts; Docker builds skip those scripts because the image supplies its own media tools.

For development:

```bash
git clone https://github.com/MikaelKW/nodecast-tv-plus.git
cd nodecast-tv-plus
npm ci
npm run dev
```

For source installs, `npm ci` uses the project's install-script allowlist for the bundled FFmpeg and FFprobe fallbacks on npm versions that support it. SQLite ships its native binding for supported platforms without an install script. On platforms supported by the bundled tools, `npm run test:source-install` verifies that both binaries run, SQLite can execute a query, and the application starts.

The repository's `docker-compose.yml` is intended for contributors who need to build an image from their current source checkout. This is what “local build” means; ordinary installations do not need `docker compose up -d --build`.

Useful checks:

```bash
npm test                 # syntax, security, and server smoke tests
npm run test:e2e         # isolated browser, M3U, EPG, API, and playback tests
npm run test:e2e:mobile  # iPhone/WebKit layout and scrolling regression tests
npm run test:e2e:subpath # login, API, navigation, and logout below /nodecast/
npm run test:migration   # upgrades pinned upstream Docker baselines into the local image
```

Code changes normally target `develop` and pass automated and hands-on testing before promotion to `testing` and `main`.

## Security

Do not report suspected security vulnerabilities through the public issue tracker. Review the [security policy](SECURITY.md), then use GitHub's [private vulnerability reporting form](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/new) so the report can be investigated before technical details are disclosed.

## Project links

- [Releases](https://github.com/MikaelKW/nodecast-tv-plus/releases)
- [Changelog](https://github.com/MikaelKW/nodecast-tv-plus/blob/main/CHANGELOG.md)
- [Roadmap](https://github.com/users/MikaelKW/projects/1)
- [Report a bug](https://github.com/MikaelKW/nodecast-tv-plus/issues/new?template=bug_report.md)
- [Request a feature](https://github.com/MikaelKW/nodecast-tv-plus/issues/new?template=feature_request.md)
- [Report a security vulnerability](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/new)
- [Security policy](SECURITY.md)
- [Open issues](https://github.com/MikaelKW/nodecast-tv-plus/issues)
- [Pull requests](https://github.com/MikaelKW/nodecast-tv-plus/pulls)

## License

NodeCast TV Plus is distributed under the [GNU General Public License v3.0 only](LICENSE).
