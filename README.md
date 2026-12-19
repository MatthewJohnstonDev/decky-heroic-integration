# decky-heroic-integration
Seamlessly integrate Heroic Games Launcher into Steam Gaming Mode, with native library browsing, enriched game metadata and unified game management. Make games owned through Epic, GOG and Amazon feel like native Steam games, whilst retaining Heroic as the underlying launcher and source of truth.

## Alpha 8

This is a testing build. Native library integration and background installs
are new and experimental. It targets Decky Loader 4.0.0. Steam client updates can change
individual native features. See the [maintenance guide](MAINTENANCE.md)
for the compatibility check, module map and Gaming Mode test steps.

- **Heroic library**: Reads Epic, GOG and Amazon caches from Heroic Flatpak (or native config fallback). Store sign-in stays with Heroic. The plugin does not read storefront credentials or tokens.
- **Background install and uninstall (experimental)**: Uses Heroic Flatpak's bundled Legendary, Nile and GOGDL tools. Select storage and track progress in Gaming Mode. GOG registration also updates Heroic's install list as described below.
- **Collection backups**: Save and restore the Steam collections, Favorites and Hidden state of synced games. Steam keeps these on the device only. See [Back up your collections](#back-up-your-collections).
- **Match backups** save Steam matches, “no Steam match” choices and sync preferences automatically. See [Back up your Steam matches](#back-up-your-steam-matches).
- **Native Steam Library (test build)**
  Synced games appear in All Games. Installed follows Heroic’s install manifests.
  Steam’s Game Info uses the matched release for its Store Page and native
  compatibility dialog. Steam Deck, SteamOS, Steam Machine and Steam Frame
  each use Valve’s own rating and checks when available. Play still uses the
  local shortcut. Existing ProtonDB and HLTB widgets can use the matched ID.
  Match and artwork controls remain in the plugin.
- **Full-screen Gaming Mode Library (`/heroic-library`) & Quick Access panel**:
  - Open **Heroic Library** from the Quick Access panel for a controller-friendly portrait card grid, Installed / Not Installed / All tabs, store filter pills (Epic, GOG, Amazon), search, sorting (Installed first, A–Z, Z–A, Steam Reviews, ProtonDB), and rich Game Detail views.
  - Browse uninstalled games without shortcut spam; create or reuse non-Steam shortcuts explicitly by Heroic launch identity (`runner` + `appName`).
  - Optional automatic or on-demand Steam shortcut artwork sync (grid capsule, hero banner, logo, header) using feature-detected `SetCustomArtworkForApp`.
  - **Open Heroic** fallback for unsupported games and advanced installation options.
- **Steam identity matching & metadata enrichment**:
  - Keeps three identities strictly separate: **Heroic game key** (`runner:app_name`), local **Steam shortcut ID**, and optional public **Steam Store AppID**.
  - Conservative matching rejects DLC/demos/soundtracks and guards against silent remaster/VR/collection/sequel mismatches; ambiguous titles remain unresolved until confirmed manually.
  - **Manual Steam Match modal** lets you search the Steam catalogue, pick a release, or explicitly mark a title unmatched. Manual choices are persisted in SQLite and never overwritten on refresh.
  - Enriches matched titles with public Steam descriptions, screenshots, user review summaries, Steam Deck compatibility notes, and ProtonDB tiers in a bounded SQLite cache — clearly labeled as Steam-release information and never claiming Steam achievements or Steam cloud saves.
- **Read-only interoperability bridge**:
  - Exposes a frozen, non-invasive `window.__HEROIC_INTEGRATION__` API (`version: 1`) with `getSteamAppIdForShortcut(shortcutId)`, `getEntryForShortcut(shortcutId)`, `getAllShortcutMappings()`, and `subscribe(listener)` so companion Decky plugins can optionally look up Steam catalogue IDs for Heroic shortcuts without conflicting UI patches.

[Download the Alpha 8 plugin ZIP](https://github.com/MatthewJohnstonDev/decky-heroic-integration/releases/download/v0.1.0-alpha.8/decky-heroic-integration.zip)
or [check all releases](https://github.com/MatthewJohnstonDev/decky-heroic-integration/releases)
for newer builds. GitHub's `latest` link skips prereleases. In **Assets**, choose
`decky-heroic-integration.zip` and leave it zipped for Decky. The automatic
source code archives lack the compiled panel.

### Install a synced game from Steam

1. Sign in, refresh the library and configure your default Wine/Proton runner in
   Heroic Flatpak. Finish or clear its queue and close the launcher, including
   the tray window. You can leave an installed game running through a synced
   `--no-gui` shortcut in Gaming Mode while installing another game.
2. Select **Install** on a synced game's Steam page. You can also use Quick
   Access or the full-screen library without creating a shortcut. The dialog
   checks the storefront for sizes, then lets you choose internal storage or
   a writable drive mounted under `/run/media`. Check the path and select
   **Install** to start. The target is `Games/Heroic` on the selected drive.
3. Browse Steam while downloading. Check **Quick Access → Heroic Integration**
   for progress, speed, time remaining and cancellation. On compatible clients,
   the game page and Steam Downloads page show a separate Heroic row. Steam's
   queue controls do not manage these downloads. One transfer runs at a time.
   To install another game, select **Install**, choose the drive and select
   **Add to queue**. Quick Access lets you remove waiting games or see why a
   game was skipped. Restarting Decky clears the waiting list.
   Queued retries use the original drive. To start over elsewhere, remove
   the partial files first. Reconnect removable storage before retrying.
4. On completion the synced game should move into **Installed** and offer
   **Play**. Only unchanged plugin-created launch options switch to game mode.
   Cancellation and backend reload stop the transfer without deleting partial
   files. Retry **Install** on the same drive to see the estimated additional
   space needed. The estimate counts files in the original partial folder
   and reserves 256 MiB. The store tool decides which files it can reuse
   and may need more space.
   If Epic or Amazon registered the game before a transfer failed, check or
   repair it in Heroic. The plugin keeps that failed registration out of
   **Installed** until the game's entry changes. Dismissing the message keeps
   the partial files and recovery details.
   **Delete partial files** is available only for an eligible incomplete
   download. The plugin must find its original folder marker and no nested
   mounts. Older downloads and drives without extended attributes support
   retry only. Folders kept after uninstalling are protected, even if a
   reinstall fails.

The installer targets Windows base games. Amazon uses its reported download
size as a disk estimate. GOG supports generation 2 builds. To pick a language,
start the install directly when no transfer is running. For DLCs, Linux
builds, EA/Ubisoft launchers or advanced setup use **Open Heroic instead**.
Eligible Epic games offer **Update**. The plugin checks the live build
before confirmation and stops if Legendary selects a different build.
Both plugin browsers block Play during the update. If a transfer is
interrupted, choose **Retry update** to finish before playing. If
Legendary requires verification, repair the
game in Heroic and refresh the library. GOG update checks retry after an
offline start. Use Heroic for other updates, repairs and prerequisites.

Legendary and Nile register installations themselves. GOGDL does not: after
checking the downloaded manifest and folder, the plugin backs up
`gog_store/installed.json` to `gog-installed.backup.json` in the plugin settings
directory, then atomically adds the new entry. If the launcher is open or the
list contents changed, registration stops. Close Heroic, reconnect the original
drive and select **Install** again. If the plugin verifies the existing folder
and GOG build, choose **Finish installation** to register it without downloading
it again. Otherwise, use Heroic's import option on the folder shown in Quick Access.

### Uninstall a game

Choose **Uninstall** in Quick Access or the full-screen library. With native
integration and **Set Platform Metadata to Steam** enabled, you can also use
**Manage → Uninstall** on the Steam game page. The dialog shows the folder
before anything is deleted. Exit the game and close the Heroic launcher first.
An uninstall can't be cancelled once it starts.

- **Epic and Amazon**: Removes the files the store installed. Files added later,
  such as mods, stay in the folder. A later install on the same drive reuses it.
- **GOG**: Deletes the whole game folder, including any saves or mods inside it,
  as Heroic does. The plugin backs up Heroic's install list first. It refuses a
  folder it can't identify as that game, or one that could contain other files.

The Wine prefix, Heroic settings and Steam shortcut are kept. Saves stored in
the prefix survive, and a synced game returns to **Install**. If the game's drive
is disconnected, reconnect it first. Use Heroic for EA and Ubisoft titles.

### Avoid duplicate Steam games

Both bulk sync buttons automatically skip games already in your Steam library,
including uninstalled games and games available through Steam Families. Sync
checks the Steam AppID and can also recognise a unique matching library title
when the catalogue search misses. Manual matches and explicit rejections take
precedence.

Bulk sync keeps existing Heroic shortcuts. For a game with several Heroic
copies and no shortcut, sync prefers an installed copy. Ties go to Epic,
then GOG, then Amazon. You can still add another installed copy from its
game details.

**Skip in Steam sync** excludes a game from both bulk sync buttons, even
when installed. Existing shortcuts stay in place. Uninstalled extras such
as soundtracks are skipped by default. Choose **Allow in Steam sync** to
include one. Steam ownership and duplicate checks still apply.

To clean up older duplicates, choose **Review Duplicate Shortcuts** in Quick
Access. Check which copy will stay and confirm each removal. Only plugin-managed
shortcuts with a matching Steam AppID are eligible. Removing a shortcut leaves
the game files in place.

### Back up your collections

Steam stores the collections a non-Steam shortcut belongs to on the device
only. They don't sync with your Steam account and are lost when a shortcut is
removed. In Quick Access, choose **Back Up Collections** to save each synced
game's collections, Favorites and Hidden state to
`~/Documents/Heroic Collection Backups`.

The plugin also takes an automatic backup shortly after Steam starts and
before removing any shortcuts. It writes a new file only when something
changed and keeps the ten most recent automatic backups. Manual backups are
never deleted.

Choose **Restore Collections…** to pick a backup, or **Choose a file…** for one
stored elsewhere. Games are matched by their Heroic store copy, so restoring
works after a shortcut is recreated, on another device or after reinstalling
SteamOS. Restoring only adds games to collections and creates collections
that no longer exist. Games without a Steam shortcut are skipped, so sync
them first and restore again.

### Back up your Steam matches

**Re-match Unmatched & Ambiguous** requests fresh Steam results only for
those games, excluding games skipped from sync. A failed search leaves your
previous results intact.

Steam matches, “no Steam match” choices and sync preferences live in the plugin's
database, which a plugin reinstall can remove. The plugin saves them to
`~/Documents/Heroic Match Backups` when it starts, a minute after a match or
sync preference changes, and when **Match Library** finishes even if you
closed the page. This includes automatic matches made on opening a game. It writes a new
file only when something changed and keeps the ten most recent automatic
backups. To save one yourself, open **Settings & Diagnostics** and choose
**Back Up Matches**. Manual backups are never deleted.

Choose **Restore Matches…** to pick a backup, or **Choose a file…** for one
stored elsewhere. Restoring keeps your current manual matches and explicit
sync choices. Automatic matches only fill games that haven't been checked
yet. If the plugin can't back up your current matches, it stops the restore.
Backups never include Steam shortcuts, so restoring can't change which
shortcuts the plugin manages.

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
   Find the card under All Games and Installed with native integration enabled.
   Open Game Info and confirm that Store Page opens the matched game and
   Deck compatibility details show individual checks. Check focus, A and Back.
6. Choose **Play through Heroic**. Some games ask for a separate Epic account
   confirmation in Steam's browser. When the page says you can close it,
   open **Quick Access → Heroic Integration → Return to [game title]** to
   resume with the controller. Confirm you can see the game, open the Steam
   overlay and test controller input.
7. Restart Steam, repeat the lookup and verify there is still one shortcut.
   Confirm custom art and controller settings survived. If lookup fails,
   inspect the existing entry before adding another. Removing this plugin
   leaves shortcuts intact. Remove only test entries manually in Steam.

### Build and test

Use Node 24, npm and Python 3.10+. Run `npm ci` then `npm run check`. It typechecks,
builds `build/decky-heroic-integration.zip`, verifies the ZIP's contents and runs
the Python, shortcut and packaged React panel tests. CI runs the same command.
`npm run deploy` installs a test build on this Deck and restarts Decky
(`npx decky-kit rollback` undoes it).
After a Steam update, `npm run check:steam` checks the local client files for
the API names used by the plugin. It does not start Steam or modify the library.
Tests use synthetic caches and a simulated Steam client. Live Steam APIs,
Flatpak launch, overlay, native cards and restart persistence need device testing.

### Feasibility notes

- [Heroic protocol](https://github.com/Heroic-Games-Launcher/HeroicGamesLauncher/blob/949e7cb/src/backend/protocol.ts)
  handles launch requests and can hand an uninstalled title to Heroic's
  installation UI. This handler offers no external progress or queue control.
  The background installer instead invokes the Flatpak's bundled runners.
- [Heroic shortcuts](https://github.com/Heroic-Games-Launcher/HeroicGamesLauncher/blob/949e7cb/src/backend/shortcuts/nonesteamgame/nonesteamgame.ts)
  informed the Flatpak arguments. New entries omit the sandbox-disabling flag.
  [Decky Heroic](https://github.com/fmenezes/decky-heroic/tree/e467045)
  was a reference for cache layouts and Steam runtime calls.
- Bulk sync is opt-in. Creation requires Heroic Flatpak and a complete Steam
  shortcut scan. Cleanup checks ownership, the live ID and the current command.
  Changed commands and ambiguous duplicates are skipped. The plugin does
  not edit `shortcuts.vdf` directly.

## Releases

Push an annotated tag matching the package version (for example,
`v0.1.0-alpha.5`) to build, test and publish the ZIP. The tag message becomes
the release notes. Versions with a hyphen are marked as prereleases. The
manual workflow accepts an existing tag to rebuild its asset.
