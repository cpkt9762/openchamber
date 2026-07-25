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
Re-engineered for upstream v1.16.3 and moved back to top-level auto-apply as
`patches/patch-D-tray-frontboard-deadlock-hardening.diff`.

- Re-ported only the still-missing tray protections: macOS 26+ static busy icon,
  older-macOS 250 ms animation cadence, `Tray.setImage()` identity dedupe,
  tooltip/menu semantic diffing, burst snapshot coalescing, dock badge dedupe,
  and timer/cache cleanup on destroy.
- Did not duplicate `trayFocusListener`; v1.16.3 already contains that lifecycle
  state and add/remove handling in `main.mjs`.
