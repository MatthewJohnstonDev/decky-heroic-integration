import { findModuleExport, findVar } from "@decky/ui";

// The Vite Steam client can keep singletons local to a chunk. Decky 4
// exposes these via findVar. Match by methods, never minified identifiers.
function findSteamObject(methods: string[]): object | undefined {
  const matches = (value: Record<string, unknown> | null) =>
    !!value && methods.every((name) => typeof value[name] === "function");
  for (const lookup of [findModuleExport, findVar]) {
    try {
      const result = lookup?.(matches);
      if (result) return result;
    } catch {
      // Missing or inaccessible module scopes disable just this lookup.
    }
  }
}

export const findInstallManager = () =>
  findSteamObject([
    "InstallApp",
    "ResetInstallState",
    "CancelRequestedInstall",
  ]);
export const findStoreBuilder = () =>
  findSteamObject(["BuildStoreAppURL", "BuildStoreAppDlcURL"]);
