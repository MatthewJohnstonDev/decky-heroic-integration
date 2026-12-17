import type { Game, IdentityMapping, SteamMetadataSummary } from "./types";
import type { NativeSteamHost } from "./native/host";
import { replaceRegistry } from "./native/registry.ts";
import { syncAllPatchedOverviews } from "./native/collections.ts";

export type { NativeSteamHost } from "./native/host";
export { indexSteamLibrary } from "./native/ownership.ts";
export { installNativeCollectionPatch } from "./native/collections.ts";
export {
  runningAppId,
  returnToRunningApp,
  hasNativeInstallHandoff,
  installNativeInstallWizardPatch,
  installNativeStoreLinkPatch,
  installNativeAppDetailsPatch,
  installStoreBuilderPatch,
} from "./native/hooks.ts";
export {
  getHeroicGameByShortcutId,
  getSteamAppIdByShortcutId,
  getNativeRegistrySnapshot,
  setNativeDiagnosticLogger,
} from "./native/registry.ts";

export function updateNativeLibraryRegistry(
  games: Game[],
  mappings: Record<string, IdentityMapping>,
  liveShortcuts: Record<string, number>,
  enabled: boolean,
  host?: NativeSteamHost,
  options?: {
    treatAsSteamPlatform?: boolean;
    metadataSummaries?: Record<string, SteamMetadataSummary>;
  },
): void {
  const changed = replaceRegistry(
    games,
    mappings,
    liveShortcuts,
    enabled,
    options,
  );
  syncAllPatchedOverviews(host, changed);
}
