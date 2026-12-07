// Frontend wrapper around the Rust update-check commands. The renderer never
// contacts GitHub or a browser itself: `check_for_update` does the HTTP in
// Rust, `open_releases_page` opens the fixed releases-page URL there. Also
// holds the version comparison used at startup so the persisted
// `knownLatestVersion` flag can short-circuit the network check.

import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";

/** The `check_for_update` reply: the latest release version when strictly
 *  newer than the running build, else `null`. Validated — the Rust payload
 *  crosses the IPC trust boundary like any other. */
const UpdateReplySchema = z.string().nullable();

/** Ask Rust whether a newer release exists. Network errors propagate; the
 *  startup caller silences them (a failed check must not disturb the UI). */
export async function checkForUpdate(): Promise<string | null> {
  return UpdateReplySchema.parse(await invoke<string | null>("check_for_update"));
}

/** Open the GitHub releases page in the user's default browser (Rust-side,
 *  fixed URL). */
export function openReleasesPage(): Promise<void> {
  return invoke<void>("open_releases_page");
}

/** Parse a plain three-part version (a leading `v` is allowed); `null` when
 *  unparseable — a malformed value must never flag or clear an update. */
export function parseVersion(raw: string): { major: number; minor: number; patch: number } | null {
  const m = raw.trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/** True when the known latest release is strictly newer than the installed
 *  version — the badge condition. Mirrors `is_newer` in
 *  `src-tauri/src/update_check.rs`: both sides must parse, else false. */
export function updateIsNewer(knownLatest: string, currentVersion: string): boolean {
  const a = parseVersion(knownLatest);
  const b = parseVersion(currentVersion);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  return a.patch > b.patch;
}
