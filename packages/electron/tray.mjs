// Native tray/menu bar controller.
//
// Surfaces a glanceable, always-visible view of OpenChamber's live state:
//  1. an aggregate activity indicator (idle / busy / error+retry) in the icon
//     title, rendered as a monochrome template image plus a text counter so it
//     adapts to light/dark menu bars (colour can't be shown in template mode);
//  2. pending approvals (permission + question requests) that block agents,
//     with inline Allow/Deny actions;
//  3. the list of active sessions with status + branch, click to focus;
//  4. quick actions (new session, show window, quit).
//
// The live state lives in the renderer (Zustand). It is pushed here over the
// existing IPC bridge via the `desktop_tray_update` command; this module owns
// only presentation. Tray clicks call back through `onAction`, which main.mjs
// routes to the renderer (focus-session, respond-permission, …) or handles
// natively (show-main-window, quit).

import { Tray, Menu, nativeImage } from 'electron';

const isMac = process.platform === 'darwin';

const MAX_SESSIONS = 8;
const MAX_APPROVALS = 10;

const truncate = (value, max) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
};

// Which status icon key a session maps to. 'blank' (a transparent image)
// reserves the same left gutter for idle rows so every row aligns.
const statusIconKey = (session) => {
  if (session.status === 'busy') return 'busy';
  if (session.status === 'retry') return 'retry';
  if (session.hasError) return 'error';
  if (session.unseen > 0) return 'unseen';
  return 'blank';
};

const sessionLabel = (session) => {
  // The status is a native left icon (the ✓ already signals unread), so the
  // label is just the session title.
  return truncate(session.title || 'Untitled session', 40);
};

const approvalLabel = (approval) => {
  const icon = approval.kind === 'permission' ? '⛔' : '❓';
  const who = truncate(approval.sessionTitle || 'Session', 24);
  const what = truncate(approval.label || (approval.kind === 'permission' ? 'Permission request' : 'Question'), 34);
  return `${icon} ${who} — ${what}`;
};

// Text shown next to the icon — reserved for the two states where a precise
// count is actionable: pending approvals and errors. Busy and unread are
// conveyed by the icon itself (animated / filled faces), so they add no text.
// Glyphs come from the Geometric Shapes block so macOS renders them monochrome
// (not colour emoji) and tints them with the menu bar like the template icon.
const computeTitle = (counts) => {
  if (counts.approvals > 0) return `◆ ${counts.approvals}`; // decision needed
  if (counts.error > 0) return `▲ ${counts.error}`;         // problem
  return '';
};

// Which icon variant to show. Busy work animates a "breathing" fill; unread
// (with nothing active) holds a static filled cube until the state clears;
// otherwise the plain outline.
const computeIconState = (counts) => {
  if (counts.busy > 0) return 'busy';
  if (counts.unseen > 0) return 'unseen';
  return 'idle';
};

const computeTooltip = (counts, sessionCount) => {
  if (sessionCount === 0) return 'OpenChamber — no active sessions';
  const bits = [];
  if (counts.approvals > 0) bits.push(`${counts.approvals} awaiting approval`);
  if (counts.error > 0) bits.push(`${counts.error} with errors`);
  if (counts.busy > 0) bits.push(`${counts.busy} working`);
  if (counts.unseen > 0) bits.push(`${counts.unseen} unread`);
  const suffix = bits.length ? ` · ${bits.join(', ')}` : ' · idle';
  return `OpenChamber — ${sessionCount} session${sessionCount === 1 ? '' : 's'}${suffix}`;
};

// A stable, semantic fingerprint of everything buildMenu() actually renders, so
// the native context menu is only rebuilt when a user-visible change occurred.
// Rebuilding + setContextMenu on every snapshot is a per-frame NSStatusItem
// mutation — each one a synchronous FrontBoardServices transaction on macOS 26 —
// and a primary contributor to the main-thread freeze. dockBadgeCount is
// intentionally excluded (it does not affect the menu). Click closures are
// regenerated when the menu is rebuilt, so they need not be part of the key.
const computeMenuSignature = (snapshot) => {
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const approvals = Array.isArray(snapshot.approvals) ? snapshot.approvals : [];
  const usage = snapshot.usage && typeof snapshot.usage === 'object' ? snapshot.usage : null;
  const usageGroups = usage && Array.isArray(usage.groups) ? usage.groups : [];
  return JSON.stringify({
    header: typeof snapshot.instanceName === 'string' ? snapshot.instanceName.trim() : '',
    approvals: approvals.map((a) => [a.kind, a.id, a.sessionId, a.sessionTitle || '', a.label || '', a.directory || '']),
    // statusIconKey folds status/hasError/unseen into exactly the value the menu
    // row renders, so it is the right granularity for the fingerprint.
    sessions: sessions.map((s) => [s.id, s.title || '', s.subtitle || '', statusIconKey(s), s.directory || '']),
    usage: usage
      ? { mode: usage.mode, groups: usageGroups.map((g) => [g.provider, g.status || '', (Array.isArray(g.rows) ? g.rows : []).map((r) => [r.label, r.value])]) }
      : null,
  });
};

// Frame cadence for the "breathing" busy animation. Kept deliberately slow: on
// modern macOS every tray.setImage() is a SYNCHRONOUS cross-process
// FrontBoardServices transaction (NSStatusItem → NSStatusItemScene), so a tight
// cadence multiplies the odds of the main thread stalling inside one of those
// transactions. On macOS 26+ the animation is disabled outright (see
// createTrayController); on older macOS this slower tick still reads as a calm,
// continuous glow rather than a snappy blink.
const ANIM_INTERVAL_MS = 250;

const toTemplateImage = (p) => {
  const image = nativeImage.createFromPath(p);
  if (isMac) image.setTemplateImage(true);
  return image;
};

// idleIconPath: plain outline (calm state). unseenIconPath: statically filled
// (a finished session left unread). breathIconPaths: eased outline→fill frames
// the busy state ping-pongs through.
export const createTrayController = ({ idleIconPath, unseenIconPath, breathIconPaths, statusIconPaths, onAction }) => {
  let tray = null;
  let lastTitle = null;
  // Diff caches so we only touch a native NSStatusItem API when its value
  // actually changed — each setToolTip/setContextMenu/setImage on macOS 26 is a
  // synchronous FrontBoardServices transaction, and redundant calls are the bulk
  // of the freeze-inducing churn.
  let lastTooltip = null;
  let lastMenuSignature = null;
  let lastImage = null;

  // macOS auto-picks the @2x file next to each path and tints the alpha.
  // Windows uses the regular app icon and ignores template tinting.
  const idleFrame = toTemplateImage(idleIconPath);
  const unseenFrame = toTemplateImage(unseenIconPath);
  const breathFrames = breathIconPaths.map(toTemplateImage);
  // The most-filled breath frame, shown as a STATIC busy icon wherever the
  // animation is disabled (macOS 26+, or when too few frames were provided).
  const busyStaticFrame = breathFrames[breathFrames.length - 1] || breathFrames[0] || idleFrame;
  // Per-row status icons (template images, tinted + vertically centred by macOS).
  const statusIcons = {};
  for (const [key, p] of Object.entries(statusIconPaths || {})) {
    statusIcons[key] = toTemplateImage(p);
  }

  // macOS 26 moved NSStatusItem onto NSStatusItemScene + FrontBoardServices, so
  // each icon swap is a synchronous cross-process transaction. A ~4–13Hz
  // animation there is a main-thread-freeze hazard with no JS-side timeout or
  // recovery once a transaction stalls, so we disable the busy animation on 26+
  // and hold a single static busy frame instead. Older macOS keeps the (now
  // slower) glow; non-mac platforms use a single-frame icon and never animate.
  // A failed/unknown version parses to 0 → treated as "disable animation".
  const macMajor = isMac ? (parseInt(String(process.getSystemVersion?.() ?? '').split('.')[0], 10) || 0) : 0;
  const animateBusy = isMac && macMajor > 0 && macMajor < 26 && breathFrames.length > 1;

  let iconState = null;
  let animTimer = null;
  let animIndex = 0;
  let animDir = 1;

  // Single choke-point for every tray.setImage(): dedupe identical frames so a
  // redundant swap never triggers a needless FrontBoardServices transaction.
  const setTrayImage = (img) => {
    if (!tray || tray.isDestroyed?.()) return;
    if (img === lastImage) return;
    lastImage = img;
    tray.setImage(img);
  };

  const stopAnim = () => {
    if (animTimer) {
      clearInterval(animTimer);
      animTimer = null;
    }
  };

  const startAnim = () => {
    if (animTimer || !tray || tray.isDestroyed?.()) return;
    if (breathFrames.length < 2) return;
    animIndex = 0;
    animDir = 1;
    animTimer = setInterval(() => {
      if (!tray || tray.isDestroyed?.()) return;
      setTrayImage(breathFrames[animIndex] || idleFrame);
      // Ping-pong for a seamless, infinite in-and-out breath.
      animIndex += animDir;
      if (animIndex >= breathFrames.length - 1) { animIndex = breathFrames.length - 1; animDir = -1; }
      else if (animIndex <= 0) { animIndex = 0; animDir = 1; }
    }, ANIM_INTERVAL_MS);
  };

  const applyIconState = (nextState) => {
    if (nextState === iconState) return;
    iconState = nextState;
    if (!tray || tray.isDestroyed?.()) return;
    if (nextState === 'busy') {
      // Animate only on older macOS; on macOS 26+ (or too few frames) hold a
      // single static busy frame — no per-frame FrontBoardServices churn.
      if (animateBusy) startAnim();
      else { stopAnim(); setTrayImage(busyStaticFrame); }
    } else if (nextState === 'unseen') {
      stopAnim();
      setTrayImage(unseenFrame);
    } else {
      stopAnim();
      setTrayImage(idleFrame);
    }
  };

  const ensureTray = () => {
    if (tray && !tray.isDestroyed?.()) return tray;
    tray = new Tray(idleFrame);
    tray.setIgnoreDoubleClickEvents(true);
    if (!isMac) {
      tray.on('click', () => onAction({ type: 'show-main-window' }));
    }
    return tray;
  };

  const buildMenu = (snapshot) => {
    const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    const approvals = Array.isArray(snapshot.approvals) ? snapshot.approvals : [];
    const header = typeof snapshot.instanceName === 'string' && snapshot.instanceName.trim()
      ? snapshot.instanceName.trim()
      : 'OpenChamber';

    const template = [
      { label: header, enabled: false },
      { type: 'separator' },
    ];

    if (approvals.length > 0) {
      template.push({ label: 'Needs your attention', enabled: false });
      const approvalItem = (approval) => {
        if (approval.kind === 'permission') {
          return {
            label: approvalLabel(approval),
            submenu: [
              { label: 'Allow once', click: () => onAction({ type: 'respond-permission', sessionId: approval.sessionId, id: approval.id, response: 'once' }) },
              { label: 'Allow always', click: () => onAction({ type: 'respond-permission', sessionId: approval.sessionId, id: approval.id, response: 'always' }) },
              { type: 'separator' },
              { label: 'Deny', click: () => onAction({ type: 'respond-permission', sessionId: approval.sessionId, id: approval.id, response: 'reject' }) },
              { type: 'separator' },
              { label: 'Open in app', click: () => onAction({ type: 'focus-session', sessionId: approval.sessionId, directory: approval.directory || '' }) },
            ],
          };
        }
        return {
          label: approvalLabel(approval),
          click: () => onAction({ type: 'focus-session', sessionId: approval.sessionId, directory: approval.directory || '' }),
        };
      };
      for (const approval of approvals.slice(0, MAX_APPROVALS)) {
        template.push(approvalItem(approval));
      }
      const approvalOverflow = approvals.slice(MAX_APPROVALS);
      if (approvalOverflow.length > 0) {
        template.push({
          label: `${approvalOverflow.length} more…`,
          submenu: approvalOverflow.map(approvalItem),
        });
      }
      template.push({ type: 'separator' });
    }

    const sessionItem = (session) => ({
      label: sessionLabel(session),
      // Status icon on the left, centred across both lines; idle uses the blank
      // placeholder so every row keeps the same gutter.
      icon: statusIcons[statusIconKey(session)] || statusIcons.blank,
      // Secondary smaller line (macOS): project · branch.
      ...(session.subtitle ? { sublabel: truncate(session.subtitle, 48) } : {}),
      click: () => onAction({ type: 'focus-session', sessionId: session.id, directory: session.directory || '' }),
    });

    if (sessions.length > 0) {
      template.push({ label: 'Sessions', enabled: false });
      for (const session of sessions.slice(0, MAX_SESSIONS)) {
        template.push(sessionItem(session));
      }
      const overflow = sessions.slice(MAX_SESSIONS);
      if (overflow.length > 0) {
        template.push({
          label: `${overflow.length} more…`,
          submenu: overflow.map(sessionItem),
        });
      }
    } else {
      template.push({ label: 'No active sessions', enabled: false });
    }

    // Usage submenu — only when the user has enabled providers for the dropdown
    // (same "configured to show" rule as the header/mobile); omitted otherwise.
    const usage = snapshot.usage && typeof snapshot.usage === 'object' ? snapshot.usage : null;
    const usageGroups = usage && Array.isArray(usage.groups) ? usage.groups : [];
    if (usageGroups.length > 0) {
      const modeLabel = usage.mode === 'remaining' ? 'Remaining' : 'Used';
      const usageSubmenu = [];
      usageGroups.forEach((group, index) => {
        if (index > 0) usageSubmenu.push({ type: 'separator' });
        // Read-only info rows. NSMenu only offers greyed-out for non-clickable
        // items (no custom text contrast), so these render dimmed — at the mercy
        // of macOS's menu contrast choices. Provider flush, rows indented.
        usageSubmenu.push({ label: group.provider, enabled: false });
        if (group.status) {
          usageSubmenu.push({ label: `    ${truncate(group.status, 40)}`, enabled: false });
        }
        for (const row of (Array.isArray(group.rows) ? group.rows : [])) {
          usageSubmenu.push({ label: `    ${row.label}  —  ${row.value}`, enabled: false });
        }
      });
      template.push(
        { type: 'separator' },
        { label: `Usage (${modeLabel})`, submenu: usageSubmenu },
      );
    }

    template.push(
      { type: 'separator' },
      { label: 'New Session', click: () => onAction({ type: 'new-session' }) },
      { label: 'New Mini Chat', click: () => onAction({ type: 'new-mini-chat' }) },
      { label: 'Show OpenChamber', click: () => onAction({ type: 'show-main-window' }) },
      { type: 'separator' },
      { label: 'Quit OpenChamber', click: () => onAction({ type: 'quit' }) },
    );

    return Menu.buildFromTemplate(template);
  };

  // Apply a snapshot to the native tray, touching each NSStatusItem API only
  // when its value changed. This is the ONLY place native tray mutations happen.
  const applySnapshot = (snapshot) => {
    const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    const approvals = Array.isArray(snapshot.approvals) ? snapshot.approvals : [];

    const counts = {
      busy: sessions.filter((s) => s.status === 'busy' || s.status === 'retry').length,
      error: sessions.filter((s) => s.hasError).length,
      approvals: approvals.length,
      unseen: sessions.reduce((sum, s) => sum + (Number.isFinite(s.unseen) ? s.unseen : 0), 0),
    };

    const widget = ensureTray();

    const title = computeTitle(counts);
    if (title !== lastTitle) {
      widget.setTitle(title);
      lastTitle = title;
    }

    applyIconState(computeIconState(counts));

    const tooltip = computeTooltip(counts, sessions.length);
    if (tooltip !== lastTooltip) {
      widget.setToolTip(tooltip);
      lastTooltip = tooltip;
    }

    // Rebuilding the native menu is the single most expensive tray operation;
    // only do it when the menu's rendered content actually changed.
    const menuSignature = computeMenuSignature(snapshot);
    if (menuSignature !== lastMenuSignature) {
      widget.setContextMenu(buildMenu(snapshot));
      lastMenuSignature = menuSignature;
    }
  };

  // Coalescing gate. Renderers can push snapshots up to ~8Hz (and multiple
  // windows may push at once); each push would otherwise become a burst of
  // synchronous FrontBoardServices transactions on the main thread. Commit the
  // FIRST snapshot immediately (stay responsive), then collapse everything that
  // arrives within COMMIT_INTERVAL_MS into a single trailing commit of the
  // latest state. The per-field diffs in applySnapshot mean most commits issue
  // zero native calls.
  const COMMIT_INTERVAL_MS = 250;
  let pendingSnapshot = null;
  let hasPendingSnapshot = false;
  let commitTimer = null;

  const flushCommit = () => {
    commitTimer = null;
    if (!hasPendingSnapshot) return;
    hasPendingSnapshot = false;
    const snapshot = pendingSnapshot;
    pendingSnapshot = null;
    try {
      applySnapshot(snapshot);
    } finally {
      // Re-arm a quiet window so an immediate follow-up burst still coalesces.
      commitTimer = setTimeout(flushCommit, COMMIT_INTERVAL_MS);
    }
  };

  const update = (rawSnapshot) => {
    const snapshot = rawSnapshot && typeof rawSnapshot === 'object' ? rawSnapshot : {};
    if (commitTimer) {
      // Inside the throttle window: keep only the latest snapshot.
      pendingSnapshot = snapshot;
      hasPendingSnapshot = true;
      return;
    }
    // Leading edge: apply now, then open a coalescing window.
    applySnapshot(snapshot);
    commitTimer = setTimeout(flushCommit, COMMIT_INTERVAL_MS);
  };

  const destroy = () => {
    stopAnim();
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
    pendingSnapshot = null;
    hasPendingSnapshot = false;
    if (tray && !tray.isDestroyed?.()) {
      tray.destroy();
    }
    tray = null;
    lastTitle = null;
    lastTooltip = null;
    lastMenuSignature = null;
    lastImage = null;
    iconState = null;
  };

  return { update, destroy };
};
