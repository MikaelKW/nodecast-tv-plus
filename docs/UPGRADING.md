# Upgrade, backup and rollback

Back up before every upgrade. A release can change how data in `/app/data` is stored, and a newer data volume is not guaranteed to work with an older image.

## Before upgrading

1. Stop the container so the SQLite database and its write-ahead log are copied together.
2. Back up the complete `/app/data` volume. It contains `db.json` (accounts with their passkeys and two-factor settings, sources and settings), `content.db` with its `-wal` and `-shm` files (catalogue, guide, favorites, watch history and the sign-in log) and the installation identifier.
3. Back up the deployment secrets: `JWT_SECRET`, `SESSION_SECRET` and, when authenticator-app 2FA is in use or recovery codes were created before v2.8.0, `TOTP_ENCRYPTION_KEY`. When passkeys are used, also note the `APP_ORIGIN` value. They are usually in `.env` or the container platform's configuration.
4. Record the image tag or digest that is currently running.

Then pull the new image and recreate the container with the same data volume and secrets, as described under [Updating](../README.md#updating).

## Upgrading to v2.8.0

v2.7.2 is the previous stable release and the main migration baseline for v2.8.0. Earlier supported baselines remain covered by the release gate.

### Automatic conversion on the first start

Catalogue items and categories are now identified by source, content type and provider ID, so Xtream Live TV channels, movies and series with the same provider ID no longer overwrite each other. Watch history is now identified by account, source, content type and provider ID, so a movie and an episode with the same ID keep separate progress.

Both conversions run automatically on the first start. No manual migration is required. Favorites, visibility settings, watch history and guide references are kept.

- **Time.** The catalogue conversion runs before the application finishes starting and can take several minutes on large catalogues or slow storage. The log shows `Updating catalogue storage` when it starts and `Catalogue storage update done in … seconds` with the converted and removed-duplicate counts when it finishes. Later starts do not repeat it.
- **Disk space.** The conversion temporarily needs extra free space on the data volume for the SQLite write-ahead log. The log is normally emptied afterwards. If the database is busy, cleanup is deferred and retried on a later start. The main `content.db` file can remain larger than before. Check free space before upgrading.
- **Health checks.** The server does not answer requests, including `/api/health`, while the conversion runs. The image's health check allows a 20-second start period and then marks the container unhealthy after three failed checks at 30-second intervals. Docker's restart policy does not restart an unhealthy container by itself, but tools and orchestrators that restart unhealthy containers can interrupt the conversion. Give them a longer initial grace period for the first start after upgrading. An interrupted conversion is rolled back and runs again on the next start.

After the conversion, the application continues with [startup readiness](STARTUP_READINESS.md): the sign-in page shows “Server is starting. Please wait.” until required catalogue preparation is complete.

### Refresh sources after upgrading

Older versions could overwrite a catalogue entry with another entry of a different content type that had the same provider ID. Refreshing the source restores those entries when the provider still supplies them. Enabled sources are refreshed at startup; a source can also be refreshed manually under **Settings > Sources**.

Watch progress that an older version had already overwritten cannot be recovered.

### Passkeys

v2.8.0 adds passkeys for local accounts, both for signing in without a password and as a second step after the password. They are optional: existing passwords, authenticator apps and recovery codes keep working without changes.

Passkeys are only offered when `APP_ORIGIN` is set to the HTTPS address used to open NodeCast TV Plus, such as `APP_ORIGIN=https://tv.example.com`. The host name in that address is the passkey relying-party ID, and browsers only allow passkeys in a secure context. An IP address or plain HTTP address, such as `http://192.168.1.20:3000`, cannot be used; `http://localhost` is accepted for local testing. `NODECAST_BASE_PATH` does not affect passkeys. Changing the host name later means passkeys must be registered again. See [two-factor authentication and passkeys](../README.md#two-factor-authentication-and-passkeys).

Recovery codes created before v2.8.0 keep working and still require the same `TOTP_ENCRYPTION_KEY`. Codes created or regenerated in v2.8.0 do not depend on that key.

### Rolling back from v2.8.0

The supported rollback is:

1. Stop the v2.8.0 container.
2. Restore the `/app/data` backup made before the upgrade.
3. Recreate the container with the earlier image (for example `2.7.2`) and the original deployment secrets.

Do not start v2.7.2 directly against data that v2.8.0 has converted. Such an in-place downgrade can create duplicate catalogue or Continue Watching entries and reset individual item or category visibility. Starting v2.8.0 again repairs old-format catalogue keys and duplicate categories, but cannot restore settings or progress lost while the older version ran.

Restoring the backup also discards changes made after the upgrade, including new watch progress, settings, sign-in log entries, passkeys, and authenticator-app and recovery-code changes. v2.7.2 does not support passkeys: an account that relied only on a passkey as its second step could sign in with its password alone. After a security change in v2.8.0, such as adding a passkey or regenerating recovery codes, existing recovery codes may no longer be recognized by v2.7.2. This is another reason not to run v2.7.2 against converted data.

### Configuration

v2.8.0 updates the configuration loader. Standard Docker and `npm start` deployments need no changes. Installations that customize dotenv loading, such as encrypted `.env.vault` files or preload arguments, should review the [configuration notes](CONFIGURATION.md) before upgrading.

### New data after upgrading

v2.8.0 starts recording sign-in activity in `content.db`, kept for 90 days or up to 50,000 entries by default. Review the retention under **Settings > Logs**. See [sign-in activity and retention](SIGN_IN_ACTIVITY.md).
