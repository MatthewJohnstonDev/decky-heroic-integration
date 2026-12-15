# decky-heroic-integration
Seamlessly integrate Heroic Games Launcher into Steam Gaming Mode, with native library browsing, enriched game metadata and unified game management. Make games owned through Epic, GOG and Amazon feel like native Steam games, whilst retaining Heroic as the underlying launcher and source of truth.

## Alpha 2 · Quick Access library

This alpha adds a Quick Access panel. It reads the Heroic Flatpak's local
Epic, GOG and Amazon snapshots, with installed games first. It never reads
storefront credentials or edits Heroic data. The date shown is the cache
file's modification date. Refresh rereads disk, so refresh Heroic first
if a title or installation is missing. A cache can outlive the launcher.

[Download the Alpha 2 plugin ZIP](https://github.com/MatthewJohnstonDev/decky-heroic-integration/releases/download/v0.1.0-alpha.2/decky-heroic-integration.zip)
or [check all releases](https://github.com/MatthewJohnstonDev/decky-heroic-integration/releases)
for newer builds. GitHub's `latest` link skips prereleases. In **Assets**, choose
`decky-heroic-integration.zip` and leave it zipped for Decky. The automatic
source code archives lack the compiled panel.

### Try one installed game

1. On a Steam Deck or SteamOS PC with Decky Loader, launch a game from the
   Heroic Flatpak once. Close it. Note its existing Steam shortcuts and artwork.
2. In Decky's developer settings, install the local
   `decky-heroic-integration.zip`. Open **Heroic Integration** in Quick Access.
3. Search for a title, filter by store and installation status, and try A–Z or
   Z–A sorting. Results appear eight at a time. Select a game and choose
   **Back to library** to return to the same page. Browsing should create
   zero shortcuts. Try Refresh with networking disabled.
4. Choose **Find Steam shortcut**. If none matches, check Steam for an existing
   custom launcher before choosing **Add non-Steam shortcut**. That button
   adds a real entry to your current Steam library. Matching recognises
   Flatpak Heroic query URLs by runner and product ID. Wrapper scripts,
   older path URLs and customised flags before the Flatpak ID may be missed.
5. Choose **Open Steam game page**. Verify the correct non-Steam game opens.
   Find its card under Library → Non-Steam and check focus, A and Back.
   This tests Steam's own card and page. Embedding a native card inside the
   plugin remains a separate experiment.
6. Choose **Play through Heroic**. Confirm the game starts without another
   sign-in, open the Steam overlay and test controller input. A launch request
   alone does not confirm the game started.
7. Restart Steam, repeat the lookup and verify there is still one shortcut.
   Confirm custom art and controller settings survived. If lookup fails,
   inspect the existing entry before adding another. Removing this plugin
   leaves shortcuts intact. Remove only test entries manually in Steam.

### Build and test

Use Node 24, npm and Python 3.10+. Run `npm ci` then `npm test` to build the ZIP and run
the Python, shortcut and packaged React panel tests. Use `npm run bundle`
for a build only.
Tests use synthetic caches and a simulated Steam client. Live Steam APIs,
Flatpak launch, overlay, native cards and restart persistence need device testing.

### Feasibility notes

- [Heroic protocol](https://github.com/Heroic-Games-Launcher/HeroicGamesLauncher/blob/949e7cb/src/backend/protocol.ts)
  handles launch requests and can hand an uninstalled title to Heroic's
  installation UI. This handler offers no external progress or queue control.
  Keep management in Heroic pending a supported control interface.
- [Heroic shortcuts](https://github.com/Heroic-Games-Launcher/HeroicGamesLauncher/blob/949e7cb/src/backend/shortcuts/nonesteamgame/nonesteamgame.ts)
  informed the Flatpak arguments. New entries omit the sandbox-disabling flag.
  [Decky Heroic](https://github.com/fmenezes/decky-heroic/tree/e467045)
  was a reference for cache layouts and Steam runtime calls.
- No Steam Store matching, bulk import, direct shortcuts.vdf writes, global
  library patches or installation controls in this build.

## Releases

Push an annotated tag matching the package version (for example,
`v0.1.0-alpha.2`) to build, test and publish the ZIP. The tag message becomes
the release notes. Versions with a hyphen are marked as prereleases. The
manual workflow accepts an existing tag to rebuild its asset.
