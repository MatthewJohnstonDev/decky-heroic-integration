import {
  api,
  type BackupSummary,
  type MatchBackupSummary,
  type MatchRestoreResult,
} from "./api";
import {
  countAssignments,
  describeRestore,
  readCollectionAssignments,
  restoreCollectionAssignments,
  type BackupHost,
} from "./collectionBackup";
import {
  getSession,
  isShortcutScanComplete,
  refreshLibrarySession,
} from "./session";
import { heroicKeyOf, type Host } from "./steam";
import type { IdentityMapping } from "./types";

type AnyHost = Host & BackupHost;

function currentAssignments(host: AnyHost) {
  const s = getSession();
  return readCollectionAssignments(
    host,
    s.games.map((g) => ({ key: heroicKeyOf(g), title: g.title })),
    s.liveShortcuts,
  );
}

function failure(res: unknown): string | null {
  return res && typeof res === "object" && "error" in res
    ? String((res as { error: unknown }).error)
    : null;
}

export async function backupCollections(host: AnyHost): Promise<string> {
  const backup = currentAssignments(host);
  if (!backup) return "Steam collections are not ready. Try again in a moment.";
  const count = countAssignments(backup);
  if (!count) return "No synced Heroic games are in a collection yet.";
  const res = await api.saveCollectionBackup(backup, false);
  const error = failure(res);
  if (error) return `Backup failed: ${error}`;
  if ("skipped" in res && res.skipped) return "Backup skipped.";
  const saved = res as BackupSummary;
  return `Saved ${saved.games} ${saved.games === 1 ? "game" : "games"} across ${saved.collections} ${saved.collections === 1 ? "collection" : "collections"} to ${saved.path}`;
}

// Runs quietly. A new file is written only when assignments changed since the
// newest backup, and only the ten most recent automatic backups are kept.
export async function autoBackupCollections(host: AnyHost): Promise<void> {
  try {
    if (!getSession().loaded || !isShortcutScanComplete()) return;
    const backup = currentAssignments(host);
    if (!backup || !countAssignments(backup)) return;
    const res = await api.saveCollectionBackup(backup, true);
    const error = failure(res);
    if (error)
      void api.logDiagnostic(`Automatic collection backup failed: ${error}`);
  } catch {
    void api
      .logDiagnostic("Automatic collection backup failed")
      .catch(() => {});
  }
}

export async function listCollectionBackups(): Promise<{
  directory: string;
  backups: BackupSummary[];
}> {
  const res = await api.listCollectionBackups();
  const error = failure(res);
  if (error) throw Error(error);
  return res as { directory: string; backups: BackupSummary[] };
}

export async function restoreCollections(
  host: AnyHost,
  location: string,
): Promise<string> {
  const res = await api.readCollectionBackup(location);
  const error = failure(res);
  if (error) return `Restore failed: ${error}`;
  // Match games against the shortcuts Steam has right now.
  const snapshot = await refreshLibrarySession(host);
  if (!snapshot?.scan.complete)
    return "Steam shortcut scan incomplete. Refresh, then restore again.";
  const { backup } = res as {
    backup: Parameters<typeof restoreCollectionAssignments>[1];
  };
  try {
    return describeRestore(
      await restoreCollectionAssignments(
        host,
        backup,
        getSession().liveShortcuts,
      ),
    );
  } catch (e) {
    return e instanceof Error ? e.message : "Restore failed.";
  }
}

export function formatBackupDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

// ---- Steam matches ----
// The backend reads and restores the database itself. Restoring only adds:
// a newer manual choice is kept, and shortcuts are never changed.

export type MatchCounts = {
  manual: number;
  noMatch: number;
  syncSkips: number;
  syncAllows: number;
  auto: number;
};

export function countMatchChoices(
  mappings: Record<string, IdentityMapping>,
): MatchCounts {
  const counts: MatchCounts = { manual: 0, noMatch: 0, syncSkips: 0, syncAllows: 0, auto: 0 };
  for (const m of Object.values(mappings)) {
    if (m.matchSource === "manual" && m.steamAppId) counts.manual++;
    else if (m.matchSource === "manual_unmatched") counts.noMatch++;
    else if (m.matchSource === "auto" && m.steamAppId) counts.auto++;
    if (m.skipSync) counts.syncSkips++;
    else if (m.allowSync) counts.syncAllows++;
  }
  return counts;
}

function plural(n: number, one: string, many: string) {
  return n ? `${n} ${n === 1 ? one : many}` : "";
}

function joinList(parts: string[]) {
  return parts.length > 1
    ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
    : parts.join("");
}

export function describeMatchCounts(c: MatchCounts): string {
  const parts = [
    plural(c.manual, "manual match", "manual matches"),
    plural(c.noMatch, "“no Steam match” choice", "“no Steam match” choices"),
    plural(c.syncSkips, "sync skip", "sync skips"),
    plural(c.syncAllows, "item allowed in sync", "items allowed in sync"),
    plural(c.auto, "automatic match", "automatic matches"),
  ].filter(Boolean);
  return parts.length ? joinList(parts) : "no Steam matches yet";
}

export async function backupMatches(): Promise<string> {
  const res = await api.saveMatchBackup();
  const error = failure(res);
  if (error) return `Backup failed: ${error}`;
  if ("skipped" in res && res.skipped) return "Backup skipped.";
  const saved = res as MatchBackupSummary;
  return saved.games
    ? `Saved ${describeMatchCounts(saved)} to ${saved.path}`
    : `Saved an empty backup to ${saved.path}. Match some games first.`;
}

export async function listMatchBackups(): Promise<{
  directory: string;
  backups: MatchBackupSummary[];
}> {
  const res = await api.listMatchBackups();
  const error = failure(res);
  if (error) throw Error(error);
  return res as { directory: string; backups: MatchBackupSummary[] };
}

export function describeMatchRestore(r: MatchRestoreResult): string {
  const restored = describeMatchCounts(r);
  let text =
    r.manual || r.noMatch || r.syncSkips || r.syncAllows || r.auto
      ? `Restored ${restored}.`
      : "Nothing new to restore.";
  if (r.kept)
    text += ` Kept ${r.kept} ${r.kept === 1 ? "choice" : "choices"} you changed since.`;
  if (r.needDetails)
    text += ` Steam details for ${plural(r.needDetails, "game", "games")} load when you open ${r.needDetails === 1 ? "it" : "them"}, or run Match Library.`;
  return text;
}

export async function restoreMatches(
  host: AnyHost,
  location: string,
): Promise<string> {
  const res = await api.restoreMatchBackup(location);
  const error = failure(res);
  if (error) return `Restore failed: ${error}`;
  // Library cards, filters and Steam pages read matches from the session.
  await refreshLibrarySession(host);
  return describeMatchRestore(res as MatchRestoreResult);
}
