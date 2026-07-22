# Pending re-engineering (do NOT auto-apply)

These patches target upstream code that was substantially rewritten and can no
longer be applied mechanically. The release workflow only globs `patches/*.diff`
(top level), so anything here is intentionally excluded from auto-apply.

## patch-B-prefetch.diff (#2102 / #2096 prefetch cap)
Retired as of upstream v1.16.3.

- v1.16.3 shipped `#2360 "overhaul session loading, caching, and runtime
  isolation"`, which rewrote `use-sync.ts` (-434 lines). B's target
  (`setSessionPrefetch({ limit: committed.messages.length })`) no longer exists;
  the logic moved to `session-message-loader.ts` (`persistCoverage` ->
  `setSessionPrefetch`), still persisting the unbounded `committed.messages.length`.
- The #2096 *symptom* (background-prefetch request storm / event-loop starvation)
  is already mitigated upstream by `#1332` (`shouldSkipSessionPrefetch` skips
  prefetch when the persisted limit exceeds the page size).
- Residual (a single heavy session still refetches its full page on cold open) is
  a minor UX cost, not the original perf bug. If wanted, re-engineer as a 1-line
  cap in `session-message-loader.ts` `persistCoverage`:
  `limit: Math.min(state.limit, 150)`.

## patch-D-tray-frontboard-deadlock-hardening.diff (electron tray)
Needs re-engineering against v1.16.3.

- v1.16.3's `main.mjs` already contains `trayFocusListener` (state + add/remove),
  so parts of D landed/overlap upstream.
- Only the still-missing pieces (e.g. the `lastDockBadgeCount` dock-badge diffing)
  should be re-ported; the tray listener parts must not be duplicated.
