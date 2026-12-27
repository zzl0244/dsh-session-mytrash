# dsh-session-mytrash — session trash bin for DSH

Move sessions into a **trash that is independent of the native archive**: the retention
period is configurable (14 days by default), expired entries enter a grace window before
being deleted for good, a session that finished a **handoff** is adopted automatically, and a
session un-archived by hand in the native archive view is **never** deleted automatically.

[中文](README.md)

## Three layers

| Layer | What it is | Owner |
|---|---|---|
| State | DSH's native archive set (`workspaceRegistry.archivedSessionIds`) | **single source of truth** |
| Ledger | The plugin's own `$DSH_HOME/session-mytrash.json` | index (rebuildable) |
| Data | The session log directories | untouched, moved only on real deletion |

Invariant: **normal → archived → trashed → permanently deleted**. An archived session stays
recoverable for good and is not affected by the retention period.

## The four states of a trashed session

| State | Meaning | Deleted automatically? |
|---|---|---|
| `pending` | The session is **still running**; it is queued and waits for idle time | No; it becomes `trashed` once idle |
| `trashed` | In the trash, waiting for expiry | Becomes `expiring` after expiry |
| `expiring` | Expired, inside the **grace window** (24 h by default) | Only after the window; "restore" still works |
| `orphaned` | The user un-archived it in the **native archive view**, so it is back in the sidebar while the ledger still lists it | **Never**; only a manual `discard` removes the record |

## Automatic adoption after a handoff

1. The handoff tool confirms delivery and emits the one-way event
   `session-handoff-lite/handoff-completed`;
2. this plugin writes a `pending` ledger entry (`reason: "handoff"`), never forces anything
   and never interrupts the running turn;
3. **delay window**: the entry carries `notBefore = handoff time + handoffDelayMinutes`
   (60 minutes by default). Inside the window the session is not archived even when idle, so
   you can always go back and continue the conversation;
4. after the window, and once the session is idle, it is really archived (`trashed`) and then
   follows the retention period, the grace window and finally permanent deletion.

`handoffDelayMinutes` is configurable in the trash panel (0/15/30/60/120 or a custom value);
changing it recomputes the windows of queued handoff entries (manually trashed entries are
unaffected).

## Why the plugin keeps its own ledger

The official `defineDomain` needs a zod / schemastery schema, and a **local plugin cannot
import `@deepseek-ai/*` directly** (a profile links packages with pnpm `link:`, Node resolves
through the real path and finds no `node_modules` above it). ⇒ this plugin ships its own JSON
ledger with atomic writes and hand-written field validation.

A ledger read as `version: 1` is **migrated automatically** to `version: 2` (no data loss).

## Install

The regular path is `plugin_manager install_bundle` (Harness discipline: do not hand-write the
profile's `package.json`, do not run pnpm inside the profile directory, do not edit the
profile's `cordis.patch.yml` — `install_bundle` does all of that).

### From the GitHub repository (recommended)

```js
plugin_manager({
  action: "install_bundle",
  target: "git+https://github.com/zzl0244/dsh-session-mytrash.git",
})
```

Or with the CLI (it forwards to pnpm):

```bash
dsh plugin --profile web add git+https://github.com/zzl0244/dsh-session-mytrash.git
```

### From a local directory (development)

```js
plugin_manager({ action: "install_bundle", target: "/absolute/path/to/dsh-session-mytrash" })
```

The plugin only touches **one inserted row in its own `cordis.patch.yml`** (id
`session-mytrash`, name `dsh-session-mytrash`); it never edits the profile's
`cordis.patch.yml`.

⚠️ **Host-side changes need a DSH restart**; client-side changes arrive through HMR.


### LAN install (read-only package repository on the NAS)

On the same LAN you can pull the prebuilt package straight from the read-only repository on
the NAS (**no GitHub, no npm** involved):

```bash
dsh plugin --profile web add http://192.168.2.108:8901/dsh-session-mytrash-0.2.0.tgz
```

## Interface (client half)

- **Sidebar footer button** (`sidebar.footer.action` slot): wide mode shows "Trash" with the
  official bin icon, the narrow icon rail shows the icon only; the official collapsed state
  hides the whole footer ⇒ there is a **fallback path** (below).
- **Session ⋯ menu** (`contextMenus.register`, `target: "session"`): the entries sit after the
  official "Archive" — "Move to trash (deleted automatically after expiry)" / "Already in the
  trash" / "Open trash".
- **Trash panel**: retention period (1/7/14/30/90 days or forever), **handoff adoption delay**
  (0/15/30/60/120 minutes or custom), the entry list (state / time left / origin / note),
  restore / delete now / remove record, and a "archived natively only (never auto-deleted)"
  section.

## Routes (12)

| Route | Method | Purpose |
|---|---|---|
| `/dsh-session-mytrash/list` | GET/POST | Trash entries plus archived sessions that are not in the ledger |
| `/dsh-session-mytrash/config` | GET/POST | Retention / sweep interval / queue timeout / auto-adopt switch / **handoff delay minutes** |
| `/dsh-session-mytrash/retention` | POST | Change the retention period only |
| `/dsh-session-mytrash/inspect` | GET/POST | The list shown before a two-stage deletion (sessions + descendants + warnings) |
| `/dsh-session-mytrash/trash` | POST | `{ sessionId, reason?, retentionDays? }` — a busy session is queued as `pending` |
| `/dsh-session-mytrash/adopt` | POST | Take a **natively archived** session into the trash |
| `/dsh-session-mytrash/restore` | POST | `{ sessionId }` — restore (and re-pin from the snapshot) |
| `/dsh-session-mytrash/discard` | POST | Remove the ledger record only (the exit for `orphaned` entries) |
| `/dsh-session-mytrash/cancel` | POST | Cancel a queued entry (`pending` → cancelled) |
| `/dsh-session-mytrash/purge` | POST | Delete for good now (two stages: `inspect` then `purge`) |
| `/dsh-session-mytrash/empty` | POST | Empty the trash |
| `/dsh-session-mytrash/refresh` | POST | Force a rescan |

## The gate: why Origin alone is not enough

The plugin mounts its routes with `webServer.register`, which **bypasses** the host's
`/api/*` Connection trust model, and the **Origin header can be forged** ⇒ "same origin only"
is not a gate.

⇒ The decision order is:

1. **Script / operations channel**: a request carrying `X-DSH-Session-Mytrash-Token` (the value
   is in `$DSH_HOME/session-mytrash.token`) is let through;
2. **Host authentication**: the host's own `connection` service decides (`requestRejection` /
   `admit`) — a browser session with its cookie passes, one without it gets **401**;
3. only when the host has **no** connection service (embedded deployments) does the plugin fall
   back to the Origin same-origin rule.

Browser-side `fetch` always sends `credentials: "same-origin"` ⇒ the cookie arrives ✓.

## Two traps worth knowing

1. **`workspace/session-activity` returns an array**, and an empty array is truthy ⇒
   `if (activity)` is always true. Correct code: `Array.isArray(v) ? v : []` and then check
   `length > 0`.
2. **Archiving clears the pin** (pinning and archival are mutually exclusive) and
   `unarchiveSession` does **not** restore it ⇒ the plugin snapshots the pin before trashing
   and re-applies it on restore.

## Consistency gate

"Is this session in the trash?" has two sources of truth: the ledger and the native archive
set. The user can un-archive a session in the native archive view ⇒ it returns to the sidebar
while the ledger still says `trashed` ⇒ expiry would delete it for good (irreversible).

⇒ **a gate runs before every purge**: if the session is not in the archive set, the ledger marks
it `orphaned`, it is **never deleted automatically**, and a human decides ("remove record" in
the panel).

## DSH 0.3.0 compatibility

Since DSH 0.2.2-rc.2, routes registered with `webServer.register` default to
`auth: "required"` (upgrade guide v0.2.2-rc.2/connection-page-peer), and 0.3.0 keeps that.
Two consequences for this plugin:

1. **The script channel would die**: a token request without a cookie is rejected with 401
   (plain `unauthorized`) by the host's admission layer before the plugin's own guard runs. ⇒
   the routes declare `auth: "anonymous"` explicitly; the host keeps only its Host/Origin
   fence and the credential decision goes back to the plugin guard (token / host admit /
   Origin fallback, see `http-guard.js`).
2. **The browser channel would die**: `connection.admit(request)` throws
   `cannot get property "connection.authentication" without inject` — the newer cordis
   traceable proxy redirects `this.authentication` inside `admit` to the **calling** fiber's
   service lookup, and this plugin's fiber does not inject it. ⇒ `rawOf()` unwraps the service
   with `Symbol.for("cordis.original")` before calling the method (so `this` is the service
   itself). When the connection service cannot be reached (headless / unresolved fiber), the
   plugin falls back to the Origin same-origin rule.

The ledger data (`$DSH_HOME/session-mytrash.json`) is unaffected throughout; an empty panel or
a failed "move" after an upgrade is a 403 from the gate, not data loss.

## Standalone deletion chain

The plugin ships its own complete deletion chain and **needs no external delete plugin at
runtime**: `package.json` declares no `@deepseek-ai/*` or third-party delete-plugin dependency
(those are only mentioned in the MIT attribution headers), and every deletion goes through
official DSH services:

- delete the session directory (located with `sessionPersistence.locate`);
- remove it from every `workspaceRegistry` workspace's bookkeeping and un-pin it;
- delete its `session_projcache` projection cache record;
- close the terminals the session owns;
- emit `api-session/removed` so the sidebar drops the row immediately.

Key corrections:

1. `family.js` reads `projections.values.subagentCatalog` in the DSH 0.3.0 `observeSession`
   shape (the older `projection` shape still works) and releases the observation lease through
   `Symbol.dispose` in a `finally` block — that is what merges subagent discovery with the
   ancestry walk.
2. `remove-session.js` detects whether the session is still live (`ctx.sessions` /
   `ctx.agents`). A live session keeps its archive marker after the files are deleted and is
   not un-archived, so it does not fall into "ungrouped" as an undeletable ghost (it disappears
   naturally after the Host restarts); a non-live session is un-archived as usual.
3. Deleting also un-pins the session and closes the terminals it owns.

So "delete now" in the panel and the expiry sweep both work on their own.

## DSH 0.4.0 compatibility (2026-12-27)

- **No private API dependency**: `remove-session.js` no longer calls the JSONL backend's private `sessionPersistence.locate()`; it uses the public `stat(id).location.path` (`SessionPersistenceSnapshot.location`, available since 0.3.0). A failed lookup still fails fast and changes no state.
- **Leftover directory cleanup**: when the session record is already gone, the ledger's new `artifactDirectory` field (captured at adoption time from the public location) locates the leftover directory; it is removed only when the directory name equals the session id. Older ledgers without the field are treated as idempotent `not-found`.
- `sanitizeEntry()` keeps `artifactDirectory` (empty string by default); the ledger version stays 2 and remains backward compatible.
- `engines.dsh`: `>=0.3.0-rc.1 <0.5.0-0`; version `0.2.2 → 0.2.3`.
- Verified: `node --test test/*.test.mjs` **38/38** (fixtures moved to `stat().location`; added G10d/G10e/G10f).

## License

MIT. `remove-session.js` / `family.js` / `http-guard.js` are adapted from
**better-dsh-session-deletetool** (MIT, Copyright (c) 2026 陆知辰 Lzcdebear); each file
carries the full MIT text and copyright line in its header.
