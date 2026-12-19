# Changelog

All notable changes to NodeCast TV Plus are documented in this file.

The project follows [Semantic Versioning](https://semver.org/). Historical notes below distinguish upstream development from formal NodeCast TV Plus releases.

## [2.8.1] - 2026-12-18

This maintenance release contains security fixes, adds controls for signing out other devices, carries over authenticator-app two-factor authentication from upstream NodeCast TV v2.2.8, and improves artwork loading, Viewer playback preferences, the Live TV Favourites group and channel switching.

### Security

- Display provider catalogue titles and image addresses in the Movies, Series, Home and Watch views as text, so provider-supplied values cannot run as page code. [GHSA-9qfg-93j9-v244](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-9qfg-93j9-v244) Thanks to @StevenVBeek for the report.
- Display single sign-on profile values in administrator user management as text, so values supplied by an identity provider cannot run as page code. [GHSA-j8r5-gr25-g2cj](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-j8r5-gr25-g2cj)
- Serve proxied provider content only as media, so the media proxies no longer deliver provider-controlled HTML or SVG from the application's address. [GHSA-j425-rc34-2xmc](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-j425-rc34-2xmc)
- Match single sign-on sign-ins to accounts by provider identity, so a different identity with the same email address can no longer sign in to an existing account. [GHSA-f64v-qm7h-qhmx](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-f64v-qm7h-qhmx)
- Carry over authenticator-app two-factor authentication when migrating from upstream NodeCast TV v2.2.8, so migrated accounts no longer sign in with their password alone. [GHSA-fg8q-h9hf-9g7x](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-fg8q-h9hf-9g7x)
- End sessions on the server at sign-out, and sign out other devices after password and second-factor changes, so copied or earlier sessions stop working. [GHSA-938c-vrxx-88cv](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-938c-vrxx-88cv)
- Count second-step sign-in attempts per sign-in and per account, including restarted and overlapping sign-ins, so codes can no longer be tried beyond the attempt limit. The second step now allows five failed attempts per sign-in and ten per account within 15 minutes, counted across all sign-ins and client addresses. [GHSA-h4pv-hjww-q466](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-h4pv-hjww-q466)
- Route FFmpeg and FFprobe network access through the application's address checks, so provider redirects and playlist entries can no longer reach unintended local network addresses. [GHSA-q63f-xr3q-87r4](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-q63f-xr3q-87r4)

### Added

- Add **Account > Signed-in devices > Sign out other devices**, and **Sign out all devices** for administrators under **Settings > Users > Edit**. Both ask for confirmation, and the sign-in activity log records them as "Signed out everywhere".
- Add **Unlink single sign-on** for administrators under **Settings > Users > Edit**, for when an identity provider has issued a new identity for a person. Their next single sign-on with the account's verified email address reconnects the account.
- Carry over authenticator-app two-factor authentication from upstream NodeCast TV v2.2.8 on the first start. Users keep their authenticator app, and their recovery codes stay valid until used. See the [upgrade guide](docs/UPGRADING.md#migrating-from-upstream-nodecast-tv-v228) for the required encryption key.

### Changed

- Signing out ends that device's session on the server. Changing a password or a second factor, or an administrator resetting second factors, signs the account out on every other device; the device that made the change stays signed in.
- Connect single sign-on to accounts by the identity provider's issuer and subject. An email address connects single sign-on to an existing account only when that account has no single sign-on link and the identity provider marks the address as verified. Accounts that are already linked keep working.
- FFmpeg and FFprobe reach provider addresses through the application's own address checks, including redirects and HLS playlist entries. `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` in the container environment no longer apply to them.
- Extend automated migration coverage to the published Plus v2.8.0 baseline ([#670]) and to upstream NodeCast TV v2.2.8, while retaining the earlier baselines.
- Monitor upstream NodeCast TV releases for migration review ([#646]), run live account-management route tests with `node:test` ([#643]), and update CI workflow dependencies ([#560]).

### Fixed

- Load external Home, Movies and Series artwork, including the series detail cover, through the application's image proxy over HTTPS and reverse-proxy subpaths ([#628], [#661]).
- Index catalogue image lookups to avoid full catalogue scans. The index is created on existing databases without rewriting catalogue rows ([#624], [#661]).
- Stop Viewer sessions from requesting administrator-only source status or saving volume to global settings. Viewer volume and mute are remembered per account in the browser ([#629], [#662]).
- Let the Live TV Favourites group collapse and expand like other groups, including with the bulk controls, and remember the choice ([#634], [#662]).
- Pass the configured User-Agent to remux once instead of twice ([#626], [#662]).
- Update the Live TV sidebar highlight immediately when a channel is started from Home ([#663]).
- Create the first administrator in one database operation, so simultaneous setup requests create exactly one administrator ([#622], [#665]).
- Release HLS.js before ending the previous transcode session when switching Live TV channels to avoid stale playlist refreshes ([#668]).

### Upgrade notes

- Read the [upgrade, backup and rollback guide](docs/UPGRADING.md) before upgrading. Back up the existing `/app/data` volume and preserve the deployment secrets, including `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required.
- Every account signs in once after the update, because sessions created before v2.8.1 are not accepted. Passwords, authenticator apps, passkeys and recovery codes are unchanged.
- Deployments that relied on `HTTP_PROXY`, `HTTPS_PROXY` or `NO_PROXY` for FFmpeg or FFprobe traffic should check playback after upgrading.
- A local account without a single sign-on link is connected on its first single sign-on after the update only when the identity provider marks its email address as verified. Otherwise that sign-in creates a separate Viewer account. Check the provider's `email_verified` claim before upgrading. With `DISABLE_LOCAL_AUTH=true`, also confirm that a local administrator account with a working password exists, so local sign-in can be enabled temporarily if administrator access is lost.
- Migrating from upstream NodeCast TV v2.2.8 with authenticator-app 2FA needs `TOTP_ENCRYPTION_KEY` and the upstream encryption key. See the [upgrade guide](docs/UPGRADING.md#migrating-from-upstream-nodecast-tv-v228).
- To roll back, stop the upgraded container, restore the pre-upgrade data backup and recreate the container with v2.8.0 and the original deployment secrets.

## [2.8.0] - 2026-12-01

This release adds passkeys, an administrator sign-in activity log and a startup waiting screen, keeps catalogue entries and watch history with matching provider IDs separate, improves mobile playback and Live TV browsing, and includes dependency updates.

### Added

- Add passkeys for local accounts, both for passwordless sign-in and as a second step after password or SSO sign-in. Passkeys can be added, renamed and removed, and recovery codes are shared with authenticator-app two-factor authentication and remain single use. Passkeys are offered only when `APP_ORIGIN` is set to the HTTPS address used to open the application; `http://localhost` is accepted for local testing ([#545]). Thanks to @StevenVBeek.
- Add an administrator-only sign-in activity log under **Settings > Logs**. It records local, SSO and two-factor sign-in outcomes with the time, account or attempted username, address and sign-in method, with filters and configurable bounded retention. Password, verification-code and recovery-code fields, passkey responses, session cookies and authentication tokens are excluded from recording. Attempted usernames are recorded as entered and can contain sensitive information entered in that field by mistake. The log is not included in Diagnostics support snapshots ([#543]). Thanks to @StevenVBeek.
- Show "Server is starting. Please wait." on the sign-in page until required startup and catalogue preparation is complete, then continue automatically. The server enforces the same readiness check, slow or unavailable providers reach a bounded degraded state instead of blocking sign-in indefinitely, and later background synchronizations do not return the application to the waiting screen ([#572]).
- Make the Live TV channel sidebar resizable with the mouse or keyboard. The width is remembered per browser and can be reset to the default; the mobile channel drawer is unchanged ([#542]). Thanks to @StevenVBeek.
- Show administrator-only Xtream account status under **Settings > Sources**, including subscription status, expiry or trial information and provider-reported connection usage. Lookups are briefly cached, and missing usage information is shown as unknown ([#544]). Thanks to @StevenVBeek.
- Add the [upgrade, backup and rollback guide](docs/UPGRADING.md) and documentation for sign-in activity, startup readiness, passkeys, the resizable sidebar and Xtream account status, with feature screenshots ([#605]). Thanks to @StevenVBeek.

### Changed

- Update the request-limiter and authenticator-app libraries, and update the configuration loader to dotenv 18. Standard Docker and `npm start` deployments need no changes; custom dotenv loading is covered in the [configuration notes](docs/CONFIGURATION.md) ([#580], [#496]).
- Update browser-test tooling and CI workflow dependencies, update the CI security scanner, and let Dependabot open update pull requests for it ([#537], [#580], [#519], [#550], [#552]).
- Add regression coverage for request-limiter keying, proxy trust and startup validation ([#586]). Thanks to @StevenVBeek.
- Remove the unused historical `nodecast.patch` file from the repository and container build inputs ([#600]).
- Extend migration coverage to the published Plus v2.7.2 baseline while retaining earlier supported baselines.

### Fixed

- Keep Xtream Live TV channels, movies and series with the same provider ID separate, including their categories. Existing catalogue data is converted automatically on the first start, and refreshing a source restores entries that were previously overwritten when the provider still supplies them. Originally reported upstream in [technomancer702/nodecast-tv#172] ([#590]). Thanks to @StevenVBeek for the browser regression test and provider fixture.
- Keep watch history separate by account, source, content type and provider ID, so a movie and an episode with the same ID no longer share progress ([#584]). Thanks to @StevenVBeek.
- Resolve sign-in before protected pages start loading. Signed-out and expired-session visits go to sign-in without a burst of rejected data requests that reverse-proxy protection tools could count as failed sign-ins ([#571]). Thanks to @Bodgers for the report.
- Apply the same normalized client-address handling to password and passwordless passkey sign-in limits. Behind a reverse proxy named explicitly in `TRUST_PROXY`, each client has its own allowance, and failed password attempts for one account across clients of the same proxy are capped. Passwordless passkey sign-in keeps its separate per-address allowance. IPv4-mapped addresses are treated as IPv4 and IPv6 addresses are grouped per `/56` ([#589]). Thanks to @StevenVBeek.
- Reopen the Live TV channel list on iPhone Safari after it is collapsed during playback, including in Private Browsing, without leaving a blank overlay over the video ([#568]).
- Fit the Watch page to short portrait and landscape mobile screens, choose a usable fullscreen mode, keep captions and controls available, and stop mobile keyboards from capitalizing usernames ([#513]).
- Bind HLS audio recovery to the active player and limit and combine recovery attempts, preserving playback position, pause state and captions ([#514]).
- Remove retired or duplicate subtitle tracks and exclude metadata tracks while keeping language, Forced, SDH and CEA variants, Off and manual selections, and extraction offsets ([#515]).
- Preserve H.264 packet integrity during MP4 remuxing ([#508]).
- Cancel superseded Watch metadata requests so the latest Movie or Series selection stays current ([#517]).

### Upgrade notes

- Read the [upgrade, backup and rollback guide](docs/UPGRADING.md) before upgrading.
- Back up and preserve the existing `/app/data` volume and deployment secrets before upgrading from 2.7.2. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use or recovery codes were created before v2.8.0. When passkeys will be used, note the `APP_ORIGIN` value.
- No manual database migration is required. Catalogue and watch-history identities are converted automatically on the first start. The catalogue conversion can take several minutes on large catalogues or slow storage and temporarily needs extra free disk space. Tools that restart unhealthy containers may need a longer initial grace period so the catalogue conversion can finish.
- Refresh sources after upgrading to restore catalogue entries that an earlier version had overwritten. Watch progress that was already overwritten cannot be recovered.
- Sign-in activity is recorded from the first start, kept for 90 days or up to 50,000 entries by default. Review the retention under **Settings > Logs**.
- Reverse-proxy deployments that want separate sign-in allowances per client should set `TRUST_PROXY` to verified proxy addresses only. The default configuration keeps one allowance per connecting address.
- To roll back, stop the upgraded container, restore the pre-upgrade data backup, and recreate the container with 2.7.2 and the original deployment secrets. Do not start 2.7.2 against data that 2.8.0 has converted. After an account-security change in 2.8.0, such as adding a passkey or regenerating recovery codes, existing recovery codes may no longer work on 2.7.2.

## [2.7.2] - 2026-11-02

This maintenance release improves iPhone and iPad playback compatibility and updates dependencies to address security vulnerabilities.

### Security

- Update the `body-parser` dependency from `1.20.6` to `1.20.9`, fixing [CVE-2026-111181](https://github.com/advisories/GHSA-27r3-jxmh-p828).
- Update the `ip-address` dependency from `10.7.3` to `10.7.4`, fixing [CVE-2026-111997](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5).
- Update the `qs` dependency from `6.16.0` to `6.16.1`, fixing [CVE-2026-110816](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw).

### Fixed

- Use the compatible HLS remux session for channels that require remuxing on iPhone and iPad, including iPadOS desktop browsing. Play the generated playlist natively when HLS.js is unsupported, while retaining the existing HLS.js path on supported browsers and the direct remux path on macOS Safari ([#520]). Thanks to @StevenVBeek.

### Changed

- Extend migration coverage to the published Plus v2.7.1 baseline while retaining earlier supported baselines.

### Upgrade notes

- Back up and preserve the existing `/app/data` volume and deployment secrets before upgrading from 2.7.1. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required.
- To roll back, stop the upgraded container, restore the pre-upgrade data backup, and recreate the container with 2.7.1 and the original deployment secrets.

## [2.7.1] - 2026-10-16

This maintenance release improves administrator-account safety and Live TV catalogue refresh reliability, and includes dependency updates.

### Security

- Update the transitive `proxy-addr` dependency from `2.0.7` to `2.0.8`, fixing [CVE-2026-90711](https://github.com/advisories/GHSA-jqcg-44mw-7w3h). Under certain IPv4-mapped IPv6 trust-subnet configurations, the dependency could treat untrusted clients as trusted proxies and accept spoofed client-IP information.

### Fixed

- Preserve at least one administrator when account role changes and deletions overlap. Reject a conflicting change clearly without discarding other successful account updates ([#498]).
- Initialize Live TV sources before rebuilding the channel catalogue after a successful M3U or Xtream synchronization. Opening Live TV after synchronization no longer retains an empty catalogue merely because Live TV had not yet been visited. Preserve an available selected source filter during refresh ([#500]).

### Changed

- Extend migration coverage to the published Plus v2.7.0 baseline while retaining v2.6.2 and supported upstream baselines.

### Upgrade notes

- Back up and preserve the existing `/app/data` volume and deployment secrets before upgrading from 2.7.0. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required.
- The Live TV correction covers the reproduced source-synchronization path. Other intermittent empty-catalogue reports are not established as having the same cause ([#361]).
- To roll back, stop the upgraded container, restore the pre-upgrade data backup, and recreate the container with 2.7.0 and the original deployment secrets.

## [2.7.0] - 2026-10-04

This release adds administrator diagnostics and reviewed support snapshots, improves source-setting reliability, and includes dependency updates.

### Added

- Add an administrator-only Diagnostics page with application version/revision, process resources, managed playback sessions, source synchronization results, and bounded recent events ([#426]).
- Explain playback paths and lifecycle changes for Live TV, Movies, and Series with readable reasons and account-bound trace IDs. Keep events correlated through long playback, channel changes, and manual playback starts ([#426]).
- Add a bounded support snapshot with a preview and explicit download of the reviewed text. The fixed field allowlist excludes provider details, credentials, personal information, and raw logs; nothing is uploaded automatically ([#426]).
- Document event interpretation, retention, and safe snapshot sharing in the [Diagnostics guide](docs/DIAGNOSTICS.md) ([#426]).

### Changed

- Update dependencies while retaining protected application, browser, migration, and container validation.

### Fixed

- Prevent overlapping source-setting changes from silently replacing one another. Preserve successful changes and fail explicitly when a change cannot be applied ([#453]).
- Keep the latest Movie or Series selection active when earlier asynchronous playback requests finish later ([#426]).

### Upgrade notes

- Back up and preserve the existing `/app/data` volume and deployment secrets before upgrading from 2.6.2. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. Diagnostics history is held in memory and clears when the application restarts.
- Diagnostics and support snapshots are administrator-only. Always review a snapshot before sharing it; screenshots and separate logs need their own redaction.
- To roll back, stop the upgraded container, restore the pre-upgrade data backup, and recreate the container with 2.6.2 and the original deployment secrets.

## [2.6.2] - 2026-09-20

This release improves TV Guide refresh safety, proxied HLS compatibility, and current dependency maintenance.

### Changed

- Refresh compatible runtime compression and browser-test dependencies while retaining the existing supported runtime and protected validation paths ([#412]).

### Fixed

- Keep proxied HLS playlist URLs root-relative so playback inherits the browser-facing scheme and configured base path, including HTTPS deployments whose proxy or CDN connects to the application over plain HTTP ([#413]). (@smyrnode)
- Preserve the last complete TV Guide while downloading, parsing, and staging a replacement. Malformed or interrupted XMLTV refreshes now fail without erasing active guide data, while a valid empty feed remains an intentional clear ([#425]).

### Upgrade notes

- Back up and preserve the existing `/app/data` volume and deployment secrets before upgrading from 2.6.1. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. EPG replacement staging is temporary and does not add a persistent schema migration. The release migration gate covers supported upstream v2.1.1 and 2.1.4 baselines and the published Plus v2.6.1 image.
- Reverse-proxy deployments must still configure `APP_ORIGIN` and `TRUST_PROXY` appropriately for their topology; the playlist correction prevents generated media URLs from forcing the wrong browser-facing scheme.
- To roll back, restore the pre-upgrade data backup and recreate the container with 2.6.1 and the original deployment secrets.

## [2.6.1] - 2026-09-13

This release improves Live TV navigation, cross-host M3U playback, quality transitions, large-catalogue browsing options, startup playback, and current dependency and workflow maintenance.

### Added

- Add an account-specific flat Live TV channel-list option with bounded paging, progressive loading, complete-catalogue search, source filtering, favourites, and channel-number or alphabetical ordering ([#399]).
- Add opt-in startup playback using either the last active channel or the first available channel, with safe unavailable-channel fallback and a visible muted retry when browser autoplay policy blocks sound ([#401]).

### Changed

- Refresh current runtime, npm minor/patch, and pinned GitHub Actions dependencies while retaining the existing supported runtime and protected validation paths ([#383], [#376], [#391], [#392]).
- Allow clean-runner application checks enough time for slower dependency downloads and registry audit responses ([#385]).
- Update the README highlights for the current Live TV and large-catalogue capabilities ([#387]).

### Fixed

- Make TV Guide channel selection open Live TV and start the intended channel even when it is not already present in the bounded sidebar catalogue ([#389]).
- Preserve authorized playback when an M3U playlist and its media URLs use different hosts, while continuing to reject unrelated media URLs ([#394]).
- Restore the appropriate direct or remux path and accurate playback status after raising or removing a quality cap ([#397]).

### Upgrade notes

- Back up and preserve the existing `/app/data` volume and deployment secrets before upgrading from 2.6.0. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. The release migration gate covers supported upstream v2.1.1 and 2.1.4 baselines and the published Plus v2.6.0 image.
- Browser autoplay policy may require startup playback to begin muted. The player exposes that state so sound can be enabled manually.
- To roll back, restore the pre-upgrade data backup and recreate the container with 2.6.0 and the original deployment secrets.

## [2.6.0] - 2026-09-02

This release improves large-catalogue responsiveness, live-session reliability, subtitle presentation and preferences, and VOD timeline feedback.

### Added

- Add an account-specific preferred subtitle language and automatic selection modes for Movies and Series under Settings > Preferences, available to viewer accounts as well as administrators ([#344]).
- Add subtitle appearance controls for text size/color, background color/opacity, edge style, and vertical position, with a live preview ([#346]).
- Add a repeatable large-catalogue benchmark and bounded catalogue/favourite regression coverage ([#334]).

### Changed

- Resolve Home favourites without first loading the complete Live TV catalogue, and load Live TV groups through bounded server-side queries with progressive scrolling and prefetching ([#334]).
- Use a shared HTML subtitle overlay for consistent browser presentation while retaining native subtitles on platform-controlled fullscreen and picture-in-picture surfaces ([#341]).
- Show total Movie and Series duration using available media/provider metadata without exposing invalid values when duration is unknown ([#349]).
- Restore the adaptive README logo, configure weekly npm and GitHub Actions Dependabot updates, and clarify the release-validation requirement ([#355], [#357], [#359]).

### Fixed

- Preserve complete Live TV search counts and individual group expansion state; keep collapsed search groups unloaded and load expanded matches in bounded pages, including very large groups ([#365], [#367]).
- Replace superseded tab-owned live sessions, reopen interrupted provider inputs without ranged resume, and bound rapid reconnect failures. Reclaim abandoned playback leases while allowing intentionally paused open tabs to remain active ([#339]).
- Distinguish active video transcoding from the selected quality cap in the validated quality-change path ([#339]).
- Preserve subtitle cues across media replacement and prefer a full matching-language track over forced-only alternatives in Always preferred mode ([#341], [#344]).
- Report upstream byte-range capability accurately when a VOD provider ignores a range request, rather than advertising unsupported seeking. This does not make non-range media seekable ([#353]).

### Security

- Update the pinned runtime-image vulnerability scanner to Trivy 0.74.0 ([#351]).

### Upgrade notes

- Back up and preserve the existing `/app/data` volume and deployment secrets before upgrading from 2.5.4. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. The release migration gate covers supported upstream v2.1.1 and 2.1.4 baselines and the published Plus v2.5.4 image.
- Large sources may still require substantial startup or synchronization I/O; this release reduces repeated catalogue work during browsing, not all source-import work.
- iOS native fullscreen retains platform-controlled subtitle styling. Unsupported provider seeking and the deferred follow-ups are documented in the release notes.
- To roll back, restore the pre-upgrade data backup and recreate the container with 2.5.4 and the original deployment secrets.

## [2.5.4] - 2026-08-15

This focused stabilization release restores provider and browser compatibility, improves loading and content-visibility feedback, and strengthens route-specific request controls.

### Changed

- Show an indeterminate/minus state for partially visible Manage Content groups while preserving complete group state during filtered searches ([#295]).
- Resolve FFmpeg from the system first and use the optional bundled package only as a fallback, keeping application and browser-fixture startup reliable when the optional package is unavailable ([#316], [#318]).

### Fixed

- Restore compatibility with Xtream gateways that reject header-minimal API requests while retaining outbound destination, redirect, and protected-network validation ([#308]).
- Keep Live TV, Manage Content, Movies, Series, and TV Guide in their loading state while a search is entered, then apply the retained query when catalogue loading completes ([#305]).
- Load very large channel and EPG catalogues in Chromium without exceeding the JavaScript call stack; broader full-catalogue performance work remains tracked separately ([#326]).
- Restore audio for AAC MPEG-TS remux playback in Firefox while preserving the existing automatic remux path in Chromium ([#323]).
- Keep browser/media CI independent of external Google Fonts availability and optional bundled FFmpeg installation.

### Security

- Add route-specific per-account request limits to OIDC authorization, content-visibility operations, and administrative source status and testing endpoints ([#306]).

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.5.4`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. Migration from the published 2.5.3 container is covered by the automated release gate; supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Stable images are published to both `ghcr.io/mikaelkw/nodecast-tv-plus` and `mikaelkw/nodecast-tv-plus`; GHCR remains the canonical registry.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.5.3` and the existing deployment secrets.

## [2.5.3] - 2026-08-11

This maintenance release improves large-provider reliability, preserves distinct channel variants, adds release-update visibility, and reduces the production container footprint.

### Added

- Add a dedicated About tab with the installed version, privacy-preserving stable-release checks, a manual update action, and official repository and release links ([#4]).
- Add Show Results and Hide Results controls so filtered Manage Content matches can be staged together before explicitly saving the changes ([#3]).

### Changed

- Reduce the production container's runtime package and development-tool footprint while retaining Node.js, FFmpeg, Python, hardware detection, and health checks ([#283]).
- Refresh runtime base packages during release builds and keep the final image subject to the fixable High/Critical vulnerability gate ([#283]).
- Preserve source-wide Manage Content visibility choices as later synchronization adds or updates categories and channels ([#3]).

### Fixed

- Preserve independent 4K, FHD, HD, and SD Live TV streams when provider naming differs only by common quality suffixes ([#266]).
- Retain each source's last-known-good Live TV and EPG catalogue when a transient provider refresh still fails after its bounded retry ([#273]).
- Keep large-playlist manual refresh controls locked throughout estimation, warning confirmation or cancellation, synchronization, and cleanup so overlapping requests and duplicate dialogs cannot start ([#298]).
- Keep Manage Content response state consistent during rapid tab changes and preserve individually selected channels after source-wide visibility changes, synchronization, and container restart ([#3]).
- Cancel hidden Settings synchronization-status requests cleanly during navigation without reporting expected cancellations as application errors.

### Security

- Minimize unnecessary production-image packages and tools, refresh operating-system packages during release builds, and retain automated dependency, container, CodeQL, and runtime vulnerability checks ([#283]).
- Apply a dedicated per-account limit to administrative source deletion.

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.5.3`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. Migration from the published 2.5.2 container is covered by the automated release gate; supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Stable images are available from both `ghcr.io/mikaelkw/nodecast-tv-plus` and `mikaelkw/nodecast-tv-plus`; GHCR remains the canonical registry.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.5.2` and the existing deployment secrets.

## [2.5.2] - 2026-07-30

This focused patch release bounds authenticated history and provider-metadata work and makes Continue Watching preserve manually selected playback positions.

### Changed

- Bound authenticated history and recent-content requests, validate retained watch-history data, and limit stored history to a defined per-account maximum.
- Rate-limit history mutation and provider-metadata operations while coalescing identical concurrent Xtream authentication and metadata requests.
- Remove the obsolete dynamic Xtream catch-all route and avoid returning raw upstream error details.

### Fixed

- Persist forward and backward Movie or Series seeks immediately so Continue Watching does not fall back to the previous timed checkpoint ([#272]).
- Preserve the explicit seek destination while a replacement transcode session starts, preventing temporary keyframe preroll timestamps from overwriting saved progress ([#272]).
- Save the final playback position before Back navigation, including when playback is paused ([#272]).

### Security

- Strengthened authenticated resource controls around retained playback history and repeated provider metadata operations. [GHSA-hx3m-ggfm-hj5x](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-hx3m-ggfm-hj5x)

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.5.2`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. Migration from the published 2.5.1 container is covered by the automated release gate; supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Stable images are available from both `ghcr.io/mikaelkw/nodecast-tv-plus` and `mikaelkw/nodecast-tv-plus`; GHCR remains the canonical registry.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.5.1` and the existing deployment secrets.

## [2.5.1] - 2026-07-29

This patch release improves compatibility with AAC audio in MPEG-TS live streams, reduces startup and guide-loading work for large providers, and strengthens media, network, cache, session, and authentication boundaries.

### Changed

- Load lightweight current-programme data first, fetch the full TV guide only when requested, and process independent provider sources concurrently so large installations become usable sooner ([#261]).
- Bound transient source retries, defer hidden-tab refresh work, and add database indexes and response compression for large channel and EPG catalogues ([#261]).
- Pin third-party GitHub Actions to reviewed commit identifiers and keep release validation aligned across GHCR and Docker Hub.

### Fixed

- Apply FFmpeg's AAC ADTS-to-ASC conversion when remuxing compatible AAC-in-MPEG-TS streams to fragmented MP4, without unnecessarily re-encoding audio ([#258]).
- Retry an Xtream live channel with MPEG-TS output when that channel's HLS response is incompatible, while keeping the fallback isolated to the affected channel ([#258]).
- Keep later provider sources available when an earlier source fails or times out during startup ([#261]).

### Security

- Tightened media-proxy and playback destination validation, including redirect checks and restrictions around local or otherwise unintended network targets. [GHSA-fvg4-p7ph-7pcf](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-fvg4-p7ph-7pcf)
- Strengthened cache-directory containment so administrative cleanup remains confined to application cache storage. [GHSA-r779-m9mv-pjqf](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-r779-m9mv-pjqf)
- Strengthened transcode-segment path containment so authenticated requests remain confined to their intended session directory. [GHSA-93v6-vvxj-2f97](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-93v6-vvxj-2f97)
- Restricted proxy-trust handling and strengthened account- and challenge-bound TOTP attempt limits. [GHSA-6m25-cj9x-gf5p](https://github.com/MikaelKW/nodecast-tv-plus/security/advisories/GHSA-6m25-cj9x-gf5p)
- Added media-process limits and strengthened session lifecycle controls.

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.5.1`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. Migration from the published 2.5.0 container is covered by the automated release gate; supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Stable images are available from both `ghcr.io/mikaelkw/nodecast-tv-plus` and `mikaelkw/nodecast-tv-plus`; GHCR remains the canonical registry.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.5.0` and the existing deployment secrets.

## [2.5.0] - 2026-07-27

This feature release adds audio-track and subtitle selection for Movies and Series, strengthens long-form VOD playback, improves mobile and cross-browser presentation, isolates authentication cookies between installations, and mirrors stable images to Docker Hub.

### Added

- Added in-player audio-track and subtitle selection for supported Movie and Series streams, including named language choices and a clear Off option for subtitles ([#213]).
- Added stable multi-architecture Docker Hub publication from the same release build as GitHub Container Registry, with aligned exact-version, compatible-minor, and `latest` tags ([#248]).

### Changed

- Embedded subtitles are extracted on demand in bounded windows for long-form VOD instead of blocking playback while processing the complete source ([#224], [#226]).
- Subtitle cues are preserved and restored across unbuffered seeks, audio changes, and replacement HLS sessions while keeping their source timing ([#221], [#230]).
- The Movie and Series scroll-for-details hint is hidden during web and native fullscreen playback ([#244]).

### Fixed

- Preserved the active VOD position when changing audio tracks instead of visually restarting the player timeline ([#216]).
- Stabilized the VOD scrubber against a growing HLS buffer and restored accurate seeking after the requested position falls outside the generated window ([#219]).
- Kept seeked audio aligned with stream-copied video and reduced Firefox playback overhead while player controls are visible ([#228]).
- Made long-form subtitle startup and far-seek recovery complete promptly without blocking the application or leaving media processes behind ([#226]).
- Corrected subtitle flicker, blank bracketed cues, overlapping-dialogue replacement, and seek-session timing across Chromium, Firefox, and iPhone Safari ([#230]).
- Made every Movie and Series card reachable in iPhone Safari portrait and landscape layouts ([#233]).
- Normalized subtitle font, responsive size, transparent cue background, outline, and placement across supported browsers while retaining native-platform fullscreen behavior ([#242]).

### Security

- Isolated JWT and session cookie names per installation so multiple NodeCast TV Plus containers on one hostname no longer overwrite or sign out each other's browser sessions ([#246]).

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.5.0`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. Migration from the published 2.4.0 container is covered by the automated release gate; supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Stable images are available from both `ghcr.io/mikaelkw/nodecast-tv-plus` and `mikaelkw/nodecast-tv-plus`; GHCR remains the canonical registry.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.4.0` and the existing deployment secrets.
- Far seeking in iPhone Safari's native fullscreen player remains limited by WebKit's view of the generated HLS window and is tracked separately in [#235](https://github.com/MikaelKW/nodecast-tv-plus/issues/235).

## [2.4.0] - 2026-07-18

This feature release adds deployment-level sign-in controls, guided first-run account protection, configurable content and navigation visibility, and browser theme selection.

### Added

- Added optional SSO-only authentication and automatic identity-provider redirection, with deliberate logout and failed-callback safeguards that prevent redirect loops ([#193]).
- Added a first-run MFA recommendation after initial administrator setup, including guided enrollment and a clear path for postponing setup until later ([#195]).
- Added per-source controls for showing Xtream content in Live TV, Movies, and Series, plus the applicable Live TV and TV Guide control for M3U sources ([#197]).
- Added a configurable starting page and independent visibility controls for Home, Live TV, TV Guide, Movies, and Series, while ensuring at least one primary page remains available ([#199]).
- Added browser-scoped Dark, Light, and System theme preferences, with System mode following operating-system changes without a page refresh ([#201]).

### Changed

- Source visibility now controls presentation without deleting or stopping synchronization of provider data ([#197]).
- The sign-in page reports the available authentication methods without exposing provider credentials or internal OIDC configuration ([#193]).

### Fixed

- Improved the contrast of pale and transparent provider artwork across Live TV, Home, and TV Guide in Light mode without changing Dark mode rendering ([#203]).
- Kept successful migration gates successful when optional image cleanup encounters a retained local container that still references a prepared baseline image ([#206]).

### Security

- SSO-only mode hides the local sign-in form and rejects direct local password-login requests while preserving the initial administrator bootstrap safeguard and a documented recovery path ([#193]).

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.4.0`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values. Preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- `DISABLE_LOCAL_AUTH` and `OIDC_AUTO_REDIRECT` remain optional and default to `false`. Verify SSO administrator access before disabling local sign-in.
- No manual database migration is required. Migration from the published 2.3.1 container is covered by the automated release gate; supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.3.1` and the existing deployment secrets.

## [2.3.1] - 2026-07-16

This patch release improves media-proxy efficiency, deployment health visibility, account-creation safeguards, and Live TV channel browsing.

### Added

- Added a lightweight application readiness endpoint and Docker health checks that verify the local data stores without contacting IPTV providers or exposing configuration details ([#176]).
- Added accessible show/hide controls for password fields during sign-in, initial setup, and local-user creation, with passwords concealed again after form reset ([#186]).
- Added matching password confirmation when creating the initial administrator and when administrators create additional local users, enforced in both the browser and server APIs ([#175], [#186]).

### Changed

- Streamed non-HLS media through the authenticated proxy as bytes arrive, preserving range responses and backpressure while cancelling upstream work after client disconnects; HLS manifest rewriting now uses a bounded buffer ([#174]).

### Fixed

- Kept the setup-only confirmation field hidden during ordinary sign-in after an initial account has already been created ([#178]).
- Preserved expanded channel groups and the Live TV sidebar position when selecting channels already visible in the list ([#181]).

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.3.1`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values and preserve `TOTP_ENCRYPTION_KEY` when authenticator-app 2FA is in use.
- No manual database migration is required. Migration from the published 2.3.0 container is covered by the automated release gate; supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.3.0` and the existing deployment secrets.

## [2.3.0] - 2026-07-16

This feature release adds secure optional authenticator-app protection for local accounts and makes newly added sources usable without a separate manual refresh.

### Added

- Added automatic initial synchronization for M3U, standalone EPG, and Xtream sources, with visible progress, recoverable failures, and duplicate-submission prevention ([#158]).
- Added optional per-account authenticator-app two-factor authentication for local accounts, with guided QR enrollment, single-use recovery codes, replay protection, attempt limits, and administrator reset controls ([#165]).

### Changed

- Replaced the separate Account and Logout navigation destinations with a username-initial menu containing Account security and Logout ([#165]).

### Fixed

- Kept Account Security, enrollment controls, and the account menu reachable at constrained desktop and mobile viewport sizes ([#165]).
- Restored enrollment and protected-action controls after rejected authentication input instead of leaving the action indefinitely busy ([#165]).

### Security

- TOTP secrets are encrypted at rest with a dedicated deployment key, recovery codes are stored only as keyed hashes, and the password step uses a short-lived server-side challenge instead of exposing temporary authentication tokens to browser storage or URLs ([#165]).

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.3.0`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values.
- `TOTP_ENCRYPTION_KEY` is optional. Configure a third independent strong value to allow local accounts to enable authenticator-app 2FA, then preserve it across upgrades and include it in secure deployment backups.
- No manual database migration is required. Migration from the published 2.2.2 container is covered by the automated release gate; supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.2.2` and the existing deployment secrets.

## [2.2.2] - 2026-07-15

This patch release improves XMLTV compatibility, iPhone and mobile-browser usability, and deployments served beneath a reverse-proxy subpath.

### Changed

- Added `NODECAST_BASE_PATH` for optional deployments beneath a path such as `/nodecast/`, while preserving existing root-path behavior ([#139], [#142]).
- Extended the migration release gate to verify upgrades from the published NodeCast TV Plus 2.2.1 image in addition to the supported upstream baselines.

### Fixed

- Accepted standards-valid reduced-precision XMLTV timestamps, validated calendar and timezone fields, and skipped malformed programme entries without failing the complete EPG synchronization ([#128]).
- Made Series details render reliably in Safari and other WebKit browsers instead of opening a blank page on iPhone ([#132]).
- Restored access to content below the mobile viewport across Home, Series, Settings, and Login, and kept every navigation destination reachable in landscape orientation ([#136]).
- Kept pages, assets, authentication, APIs, media requests, OIDC callbacks, and server-rewritten HLS manifest URLs within the configured reverse-proxy subpath ([#139], [#142]).
- Restored Live TV fullscreen on iPhone Safari through the native video-player fallback without changing Movies or Series fullscreen behavior ([#146]).

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.2.2`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values. Changing them signs existing browser sessions out but does not remove accounts or application data.
- No manual database migration is required.
- Root-path deployments require no configuration change. Set `NODECAST_BASE_PATH=/nodecast` only when the reverse proxy publishes the application at that path, and configure the proxy to remove the prefix before forwarding requests.
- Migration from the published 2.2.1 container is covered by the automated release gate. Supported upstream v2.1.1 and 2.1.4 baselines remain covered.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.2.1` and the existing deployment secrets.

## [2.2.1] - 2026-07-14

This patch release improves provider-data integrity, login usability, transcode startup flexibility, and movie/series playback recovery. It also formalizes verified migration guidance for supported upstream installations.

### Changed

- Added `TRANSCODE_START_TIMEOUT_SECONDS` as an optional 1–300 second per-attempt limit for providers that need longer than the unchanged 15-second default to begin transcoding ([#114]).
- Documented the supported upstream migration paths and added a deterministic release gate that validates preservation of accounts, provider configuration, settings, categories, content, favorites, history, hidden items, and authentication state ([#106]).
- Corrected release-note traceability, version-lineage references, and section layout for the first formal Plus release ([#103]).

### Fixed

- Prevented overlapping XMLTV/EPG identifiers from replacing Xtream channel names and logos, including automatic repair during the next source synchronization ([#111]).
- Made local usernames case-insensitive for login and duplicate detection while preserving their stored display spelling and exact-case access for legacy conflicts ([#117]).
- Added bounded network reconnection and media recovery for interrupted movie and series HLS playback, with stream-proxy fallback and an actionable message when recovery is exhausted ([#120]).

### Upgrade notes

- Preserve and back up the existing `/app/data` volume before recreating the container with `2.2.1`.
- Keep the existing strong, distinct `JWT_SECRET` and `SESSION_SECRET` values. Changing them signs existing browser sessions out but does not remove accounts or application data.
- No manual database migration is required.
- `TRANSCODE_START_TIMEOUT_SECONDS` is optional; installations that omit it retain the existing 15-second behavior.
- Migration from the published `2.2.0` container was validated with a persistent data volume. Automated migration gates also continue to cover supported upstream v2.1.1 and 2.1.4 baselines.
- Roll back by restoring the pre-upgrade data backup and recreating the container with `2.2.0` and the existing deployment secrets.

## [2.2.0] - 2026-07-13

This is the first formal NodeCast TV Plus release. It includes the relevant work completed since the repository was forked from NodeCast TV.

### Added

- In-player quality controls for Live TV, movies, and series, with session-only Auto, 4K, 1080p, 720p, and 480p limits ([#88]).
- Actual playback-resolution indicators and best-effort resolution-limit explanations ([#88], [#96]).
- Standards-based OIDC discovery for Authentik, Keycloak, and other compliant providers, with optional endpoint overrides ([#74]).
- Controlled browser, media, hardware-detection, OIDC, transcoding, security, smoke, and real-world playlist tests ([#54], [#64], [#67]).
- Stable multi-architecture container release publishing for `linux/amd64` and `linux/arm64` ([#100]).

### Changed

- Established the NodeCast TV Plus identity while preserving upstream attribution and compatibility-sensitive storage keys ([#1], [#53]).
- Maximum resolution now acts as a ceiling and does not upscale lower-resolution sources ([#78]).
- The SSO option appears only when single sign-on is configured and available ([#81]).
- Container publishing now separates moving development images from immutable release versions ([#100]).
- Refreshed installation, security, testing, legal-use, support, and contribution documentation ([#84]).

### Fixed

- Restored active playback and the previous quality selection when a provider rejects a quality change ([#92]).
- Added non-fatal fallback messaging when provider restrictions prevent a requested or global resolution limit ([#92], [#96]).
- Reduced stale probes, overlapping provider connections, transcode-session races, and cleanup failures during rapid channel changes ([#78]).
- Added retry and reconnection handling for selected transient provider failures ([#78]).
- Corrected Intel Quick Sync Video detection in containers without requiring `lspci` ([#70]).
- Fixed OIDC login failures caused by assuming Keycloak-specific endpoint paths ([#74]).
- Fixed browser-test timing and isolated disposable test state ([#67]).
- Fixed empty EPG startup errors, empty-source VOD errors, and incorrect native-HLS handling for MP4 streams ([#64]).
- Kept large Live TV channel lists within the visible player layout ([#78]).

### Security

- Moved browser authentication to HttpOnly cookies and removed credentials from URLs and browser storage ([#60]).
- Added authorization checks to playback and management APIs, plus cross-site request protections ([#60]).
- Required separate strong JWT and session secrets for production deployments ([#60]).
- Restricted media input protocols and sensitive network targets, constrained FFmpeg protocols, and redacted provider URLs from logs ([#60]).
- Resolved inherited dependency advisories and added a CI gate for high and critical production advisories ([#57]).

### Upgrade notes

- Production deployments must set different strong values for `JWT_SECRET` and `SESSION_SECRET`; see [`.env.example`](.env.example) and [#60].
- Preserve the existing `/app/data` volume when replacing a container. A data backup is recommended before every upgrade.
- No manual database migration is expected for this release.
- Existing compatibility-sensitive browser storage keys remain unchanged.

## Historical lineage (not NodeCast TV Plus releases)

The fork inherited an upstream codebase whose package metadata had advanced beyond the last published upstream tag, `v2.1.1`. Versions [`2.1.2`](https://github.com/technomancer702/nodecast-tv/commit/13badd249ea5af75993d3b3e4fbe2c9abdfd0679), [`2.1.3`](https://github.com/technomancer702/nodecast-tv/commit/ea4a0a4577e635f3bfe19e3c8f0355eb6d04ac0f), and [`2.1.4`](https://github.com/technomancer702/nodecast-tv/commit/4e116d864b497d778db21af9f44be7e8320590d0) were internal upstream development versions; they were never tagged or published as GitHub Releases in either repository. They are recorded here only to explain the version sequence.

Inherited work after upstream `v2.1.1` included:

- Safari/WebKit fullscreen and picture-in-picture support, mobile safe-area handling, and dynamic viewport sizing.
- Movie and series resume, next-episode, and up-next timing corrections.
- Channel-list completeness fixes.

For older published history, see the [upstream NodeCast TV releases](https://github.com/technomancer702/nodecast-tv/releases).

[2.6.2]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.6.1...v2.6.2
[2.6.1]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.5.4...v2.6.0
[2.5.4]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.5.3...v2.5.4
[2.5.3]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.5.2...v2.5.3
[2.5.2]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.5.1...v2.5.2
[2.5.1]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.3.1...v2.4.0
[2.3.1]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.2.2...v2.3.0
[2.2.2]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/MikaelKW/nodecast-tv-plus/compare/v2.1.1...v2.2.0
[#1]: https://github.com/MikaelKW/nodecast-tv-plus/pull/1
[#53]: https://github.com/MikaelKW/nodecast-tv-plus/pull/53
[#54]: https://github.com/MikaelKW/nodecast-tv-plus/pull/54
[#57]: https://github.com/MikaelKW/nodecast-tv-plus/pull/57
[#60]: https://github.com/MikaelKW/nodecast-tv-plus/pull/60
[#64]: https://github.com/MikaelKW/nodecast-tv-plus/pull/64
[#67]: https://github.com/MikaelKW/nodecast-tv-plus/pull/67
[#70]: https://github.com/MikaelKW/nodecast-tv-plus/pull/70
[#74]: https://github.com/MikaelKW/nodecast-tv-plus/pull/74
[#78]: https://github.com/MikaelKW/nodecast-tv-plus/pull/78
[#81]: https://github.com/MikaelKW/nodecast-tv-plus/pull/81
[#84]: https://github.com/MikaelKW/nodecast-tv-plus/pull/84
[#88]: https://github.com/MikaelKW/nodecast-tv-plus/pull/88
[#92]: https://github.com/MikaelKW/nodecast-tv-plus/pull/92
[#96]: https://github.com/MikaelKW/nodecast-tv-plus/pull/96
[#100]: https://github.com/MikaelKW/nodecast-tv-plus/pull/100
[#103]: https://github.com/MikaelKW/nodecast-tv-plus/pull/103
[#106]: https://github.com/MikaelKW/nodecast-tv-plus/pull/106
[#111]: https://github.com/MikaelKW/nodecast-tv-plus/pull/111
[#114]: https://github.com/MikaelKW/nodecast-tv-plus/pull/114
[#117]: https://github.com/MikaelKW/nodecast-tv-plus/pull/117
[#120]: https://github.com/MikaelKW/nodecast-tv-plus/pull/120
[#128]: https://github.com/MikaelKW/nodecast-tv-plus/pull/128
[#132]: https://github.com/MikaelKW/nodecast-tv-plus/pull/132
[#136]: https://github.com/MikaelKW/nodecast-tv-plus/pull/136
[#139]: https://github.com/MikaelKW/nodecast-tv-plus/pull/139
[#142]: https://github.com/MikaelKW/nodecast-tv-plus/pull/142
[#146]: https://github.com/MikaelKW/nodecast-tv-plus/pull/146
[#158]: https://github.com/MikaelKW/nodecast-tv-plus/pull/158
[#165]: https://github.com/MikaelKW/nodecast-tv-plus/pull/165
[#174]: https://github.com/MikaelKW/nodecast-tv-plus/pull/174
[#175]: https://github.com/MikaelKW/nodecast-tv-plus/pull/175
[#176]: https://github.com/MikaelKW/nodecast-tv-plus/pull/176
[#178]: https://github.com/MikaelKW/nodecast-tv-plus/pull/178
[#181]: https://github.com/MikaelKW/nodecast-tv-plus/pull/181
[#186]: https://github.com/MikaelKW/nodecast-tv-plus/pull/186
[#193]: https://github.com/MikaelKW/nodecast-tv-plus/pull/193
[#195]: https://github.com/MikaelKW/nodecast-tv-plus/pull/195
[#197]: https://github.com/MikaelKW/nodecast-tv-plus/pull/197
[#199]: https://github.com/MikaelKW/nodecast-tv-plus/pull/199
[#201]: https://github.com/MikaelKW/nodecast-tv-plus/pull/201
[#203]: https://github.com/MikaelKW/nodecast-tv-plus/pull/203
[#206]: https://github.com/MikaelKW/nodecast-tv-plus/pull/206
[#213]: https://github.com/MikaelKW/nodecast-tv-plus/pull/213
[#216]: https://github.com/MikaelKW/nodecast-tv-plus/pull/216
[#219]: https://github.com/MikaelKW/nodecast-tv-plus/pull/219
[#221]: https://github.com/MikaelKW/nodecast-tv-plus/pull/221
[#224]: https://github.com/MikaelKW/nodecast-tv-plus/pull/224
[#226]: https://github.com/MikaelKW/nodecast-tv-plus/pull/226
[#228]: https://github.com/MikaelKW/nodecast-tv-plus/pull/228
[#230]: https://github.com/MikaelKW/nodecast-tv-plus/pull/230
[#233]: https://github.com/MikaelKW/nodecast-tv-plus/pull/233
[#235]: https://github.com/MikaelKW/nodecast-tv-plus/issues/235
[#242]: https://github.com/MikaelKW/nodecast-tv-plus/pull/242
[#244]: https://github.com/MikaelKW/nodecast-tv-plus/pull/244
[#246]: https://github.com/MikaelKW/nodecast-tv-plus/pull/246
[#248]: https://github.com/MikaelKW/nodecast-tv-plus/pull/248
[#258]: https://github.com/MikaelKW/nodecast-tv-plus/issues/258
[#261]: https://github.com/MikaelKW/nodecast-tv-plus/pull/261
[#272]: https://github.com/MikaelKW/nodecast-tv-plus/issues/272
[#3]: https://github.com/MikaelKW/nodecast-tv-plus/issues/3
[#4]: https://github.com/MikaelKW/nodecast-tv-plus/issues/4
[#266]: https://github.com/MikaelKW/nodecast-tv-plus/issues/266
[#273]: https://github.com/MikaelKW/nodecast-tv-plus/issues/273
[#283]: https://github.com/MikaelKW/nodecast-tv-plus/issues/283
[#298]: https://github.com/MikaelKW/nodecast-tv-plus/issues/298
[#295]: https://github.com/MikaelKW/nodecast-tv-plus/issues/295
[#305]: https://github.com/MikaelKW/nodecast-tv-plus/issues/305
[#306]: https://github.com/MikaelKW/nodecast-tv-plus/issues/306
[#308]: https://github.com/MikaelKW/nodecast-tv-plus/issues/308
[#316]: https://github.com/MikaelKW/nodecast-tv-plus/pull/316
[#318]: https://github.com/MikaelKW/nodecast-tv-plus/pull/318
[#323]: https://github.com/MikaelKW/nodecast-tv-plus/issues/323
[#326]: https://github.com/MikaelKW/nodecast-tv-plus/pull/326
[#334]: https://github.com/MikaelKW/nodecast-tv-plus/pull/334
[#339]: https://github.com/MikaelKW/nodecast-tv-plus/pull/339
[#341]: https://github.com/MikaelKW/nodecast-tv-plus/pull/341
[#344]: https://github.com/MikaelKW/nodecast-tv-plus/pull/344
[#346]: https://github.com/MikaelKW/nodecast-tv-plus/pull/346
[#349]: https://github.com/MikaelKW/nodecast-tv-plus/pull/349
[#351]: https://github.com/MikaelKW/nodecast-tv-plus/pull/351
[#353]: https://github.com/MikaelKW/nodecast-tv-plus/pull/353
[#355]: https://github.com/MikaelKW/nodecast-tv-plus/pull/355
[#357]: https://github.com/MikaelKW/nodecast-tv-plus/pull/357
[#359]: https://github.com/MikaelKW/nodecast-tv-plus/pull/359
[#365]: https://github.com/MikaelKW/nodecast-tv-plus/pull/365
[#367]: https://github.com/MikaelKW/nodecast-tv-plus/pull/367
[#376]: https://github.com/MikaelKW/nodecast-tv-plus/pull/376
[#383]: https://github.com/MikaelKW/nodecast-tv-plus/pull/383
[#385]: https://github.com/MikaelKW/nodecast-tv-plus/pull/385
[#387]: https://github.com/MikaelKW/nodecast-tv-plus/pull/387
[#389]: https://github.com/MikaelKW/nodecast-tv-plus/pull/389
[#391]: https://github.com/MikaelKW/nodecast-tv-plus/pull/391
[#392]: https://github.com/MikaelKW/nodecast-tv-plus/pull/392
[#394]: https://github.com/MikaelKW/nodecast-tv-plus/pull/394
[#397]: https://github.com/MikaelKW/nodecast-tv-plus/pull/397
[#399]: https://github.com/MikaelKW/nodecast-tv-plus/pull/399
[#401]: https://github.com/MikaelKW/nodecast-tv-plus/pull/401
[#412]: https://github.com/MikaelKW/nodecast-tv-plus/pull/412
[#413]: https://github.com/MikaelKW/nodecast-tv-plus/pull/413
[#425]: https://github.com/MikaelKW/nodecast-tv-plus/issues/425
[#426]: https://github.com/MikaelKW/nodecast-tv-plus/issues/426
[#453]: https://github.com/MikaelKW/nodecast-tv-plus/issues/453
[#361]: https://github.com/MikaelKW/nodecast-tv-plus/issues/361
[#498]: https://github.com/MikaelKW/nodecast-tv-plus/pull/498
[#500]: https://github.com/MikaelKW/nodecast-tv-plus/pull/500
[#520]: https://github.com/MikaelKW/nodecast-tv-plus/pull/520
[#496]: https://github.com/MikaelKW/nodecast-tv-plus/pull/496
[#508]: https://github.com/MikaelKW/nodecast-tv-plus/pull/508
[#513]: https://github.com/MikaelKW/nodecast-tv-plus/pull/513
[#514]: https://github.com/MikaelKW/nodecast-tv-plus/pull/514
[#515]: https://github.com/MikaelKW/nodecast-tv-plus/pull/515
[#517]: https://github.com/MikaelKW/nodecast-tv-plus/pull/517
[#519]: https://github.com/MikaelKW/nodecast-tv-plus/pull/519
[#537]: https://github.com/MikaelKW/nodecast-tv-plus/pull/537
[#542]: https://github.com/MikaelKW/nodecast-tv-plus/pull/542
[#543]: https://github.com/MikaelKW/nodecast-tv-plus/pull/543
[#544]: https://github.com/MikaelKW/nodecast-tv-plus/pull/544
[#545]: https://github.com/MikaelKW/nodecast-tv-plus/pull/545
[#550]: https://github.com/MikaelKW/nodecast-tv-plus/pull/550
[#552]: https://github.com/MikaelKW/nodecast-tv-plus/pull/552
[#568]: https://github.com/MikaelKW/nodecast-tv-plus/pull/568
[#571]: https://github.com/MikaelKW/nodecast-tv-plus/pull/571
[#572]: https://github.com/MikaelKW/nodecast-tv-plus/pull/572
[#580]: https://github.com/MikaelKW/nodecast-tv-plus/pull/580
[#584]: https://github.com/MikaelKW/nodecast-tv-plus/pull/584
[#586]: https://github.com/MikaelKW/nodecast-tv-plus/pull/586
[#589]: https://github.com/MikaelKW/nodecast-tv-plus/pull/589
[#590]: https://github.com/MikaelKW/nodecast-tv-plus/pull/590
[#600]: https://github.com/MikaelKW/nodecast-tv-plus/pull/600
[#605]: https://github.com/MikaelKW/nodecast-tv-plus/pull/605
[#560]: https://github.com/MikaelKW/nodecast-tv-plus/pull/560
[#622]: https://github.com/MikaelKW/nodecast-tv-plus/issues/622
[#624]: https://github.com/MikaelKW/nodecast-tv-plus/issues/624
[#626]: https://github.com/MikaelKW/nodecast-tv-plus/issues/626
[#628]: https://github.com/MikaelKW/nodecast-tv-plus/issues/628
[#629]: https://github.com/MikaelKW/nodecast-tv-plus/issues/629
[#634]: https://github.com/MikaelKW/nodecast-tv-plus/issues/634
[#643]: https://github.com/MikaelKW/nodecast-tv-plus/pull/643
[#646]: https://github.com/MikaelKW/nodecast-tv-plus/pull/646
[#661]: https://github.com/MikaelKW/nodecast-tv-plus/pull/661
[#662]: https://github.com/MikaelKW/nodecast-tv-plus/pull/662
[#663]: https://github.com/MikaelKW/nodecast-tv-plus/pull/663
[#665]: https://github.com/MikaelKW/nodecast-tv-plus/pull/665
[#668]: https://github.com/MikaelKW/nodecast-tv-plus/pull/668
[#670]: https://github.com/MikaelKW/nodecast-tv-plus/pull/670
[technomancer702/nodecast-tv#172]: https://github.com/technomancer702/nodecast-tv/issues/172
