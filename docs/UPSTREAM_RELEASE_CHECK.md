# Upstream release checking

The maintenance workflow checks published, non-draft, non-prerelease upstream releases weekly and can also be run manually. It compares numeric release versions with the pinned upstream entries shared with `scripts/migration-test.js` in `scripts/helpers/upstreamMigrationBaselines.js`.

If the newest stable upstream release is newer than the highest pinned baseline, the scheduled run adds a review comment to #636. A release ID is recorded in the comment so later runs do not repeat that notification. Only the workflow bot's own markers count. A new release gets a new comment; a closed tracking issue is not reopened. Manual runs default to a read-only report; selecting `notify` enables the same deduplicated comment behavior.

Notifications run only on `main` in the project repository. Scheduled workflows use the default branch, so promotion into `main` is needed before the schedule is active. The workflow has repository-content read permission and issue-write permission, but no content-write permission. It does not build images or download or execute upstream application code.

## Local validation

```sh
node --test scripts/upstream-release-check-test.js
node scripts/upstream-release-check.js --dry-run
```

The tests use artificial GitHub responses and make no network requests or issue changes. The dry run reads public release and tracking-comment metadata, prints a report and never posts comments. API failures, incomplete pagination and unsupported stable-version tags fail the check rather than implying that everything is covered. Tags use the numeric `vMAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH` form; release titles and bodies are not used.

## Review boundary

A notification is not a compatibility result. New migration baselines still require a separate change with an exact upstream revision, representative migration checks and matching documentation. Existing upstream and Plus baselines are retained. This workflow changes neither pinned versions nor compatibility claims, and delivers only the monitoring slice of #636.
