# Application startup readiness

The sign-in page shows “Server is starting. Please wait.” while required local preparation and initial catalogue imports are incomplete. Sign-in becomes available automatically. Existing authenticated sessions wait without being signed out.

Saved usable catalogues are available after local preparation, even if a later refresh failed or was interrupted. Ordinary background refreshes do not block sign-in. Guide-only sources and the optional Xtream programme-guide download are not conditions for sign-in readiness.

With scheduled refresh enabled, restarting can reuse a non-empty M3U catalogue if its latest import completed successfully within the refresh interval and the source connection has not changed. Its next refresh is still due at the original time, based on the saved import, not the restart. Stale, missing, interrupted and failed imports still refresh at startup. Manual refresh does not skip fresh catalogues. This does not change startup refreshes for Xtream, guide-only sources or manual-only mode.

## Waiting and background imports

The initial waiting period is limited to five minutes. When that limit expires, sign-in becomes available and a healthy import continues under its existing synchronization lock. A first import that stops making progress for 30 seconds is stopped. Network reads and database batches count as progress. These limits do not impose a minimum startup delay.

<p align="center">
  <img src="images/startup-waiting.png" width="70%" alt="Sign-in page showing Server is starting. Please wait." />
</p>

Existing source synchronization status remains available to administrators in Settings. Public startup information contains only the coarse application state, without provider information. Container health is separate from catalogue readiness.

Malformed provider data and temporary database contention can leave an import incomplete and the application usable in degraded mode. Critical local storage failures during required startup work, such as a full disk, a read-only or corrupt database, or an I/O or permission error, produce a failed startup state and an unavailable health response. A normal shutdown uses the generic waiting state rather than reporting a failed startup.

An optional startup guide refresh owns the same per-source synchronization lock as a full refresh. Concurrent manual or scheduled refreshes therefore cannot start another catalogue import for that source while its deferred guide is running.

## Health and readiness

`/api/health` and the startup state answer different questions:

- `/api/health` reports whether the process can serve requests and reach its local storage. It returns `200` with status `ok` and the application version, or `503` with status `unavailable` while plugins load, during shutdown, after a failed startup or when a storage check fails. It does not contact providers and does not wait for catalogue imports. The container health check uses this endpoint.
- `/api/startup` returns only the coarse application state: `starting`, `ready`, `degraded` or `failed`. `ready` and `degraded` both allow sign-in and normal use.

Until the application is usable, other API requests, apart from version and sign-out, return `503` with `Retry-After: 2`. The sign-in page and open application pages check the startup state every two seconds and continue automatically when it becomes `ready` or `degraded`. No manual page refresh is needed. In the `degraded` state, saved catalogues remain usable and an incomplete import continues in the background or is retried by a later scheduled or manual refresh. A `failed` state shows “The server could not finish starting. Please try again later.” and keeps checking. When the server cannot be reached, the page shows “Waiting for the server. Please wait.” and retries with increasing intervals of up to 30 seconds.

A one-time data conversion during an upgrade can prevent the server from answering any request, including `/api/health`. See [upgrade, backup and rollback](UPGRADING.md) for the health-check grace period.

## Existing installations

An automatic, one-time compatibility step handles catalogues created before import completion was tracked separately:

- A saved successful synchronization establishes a completed import, including a successful empty import.
- Existing catalogue rows without a successful latest status are assumed usable. This preserves access after an interrupted legacy refresh without claiming that the earlier import was verified complete.
- A source without either condition requires an initial import, subject to the bounded waiting period.

This compatibility step is not repeated for sources added after upgrading. Failed new imports cannot become completed imports merely because some rows were saved.

Changing a source's connection address or credentials increments a non-sensitive change counter and invalidates its completion record. Renaming a source or saving unchanged connection settings does not. An import started before a connection change cannot mark the replacement connection complete. No credential fingerprints are stored.

## Limits

Catalogue imports retain the existing batch-based storage behavior. Completed batches are not rolled back after an interrupted import. An incomplete M3U download does not trigger its final stale-item purge, and an incomplete guide is not activated.

Readiness does not eliminate every pause caused by synchronous database work or custom add-ons. General synchronization starvation and broader provider timeout behavior are separate from this startup feature.
