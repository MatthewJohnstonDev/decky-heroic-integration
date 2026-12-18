import { api, type BackupSummary } from "./api";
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
