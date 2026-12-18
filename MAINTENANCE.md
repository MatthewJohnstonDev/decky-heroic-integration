# Maintaining the Steam integration

## After Steam or Decky updates

1. Run `npm ci` with Node 24, then `npm run check`. The panel tests import the compiled JavaScript from the actual Decky ZIP. The Steam fixtures include module exports, scope-only objects, frozen methods and late-loading collections.
2. On a Deck, run `npm run check:steam`. For another Steam installation use `npm run check:steam -- /path/to/Steam`. This read-only check looks for API names in the JavaScript listed by the most recent client installation manifest. A missing name points to an adapter to inspect. Finding a name cannot establish that Decky can access it or that its arguments still work.
3. Check the loader's [frontend dependencies](https://github.com/SteamDeckHomebrew/decky-loader/blob/v4.0.0/frontend/package.json) against `npm ls @decky/ui @decky/api`. The development target is [Decky Loader 4.0.0](https://github.com/SteamDeckHomebrew/decky-loader/releases/tag/v4.0.0) with `@decky/ui` 5.0.4. Rollup uses the loader's runtime UI library. Decky's frontend library version and the Python plugin manifest API version are separate.
4. Run the device checks below before publishing a release. Record the client build, Steam channel and Decky version with the results.

## Where changes belong

| Area | Entry point | Responsibility |
| --- | --- | --- |
| Plugin lifecycle | `src/index.tsx` | Install each hook independently. Stop the session before removing hooks in reverse order. |
| Presentation | `src/QuickAccess.tsx`, `src/HeroicLibraryPage.tsx`, `src/GameDetailView.tsx` | Both browsers share search and ordering in `src/libraryFilter.ts`. |
| Backend calls and state | `src/api.ts`, `src/session.ts` | Typed Decky calls, in-flight refresh, live shortcut inventory, install state and notifications. |
| Shortcut operations | `src/shortcuts.ts`, `src/steam.ts` | Decide what may change, then perform verified Steam calls. `src/sync.ts` sequences bulk work. |
| Background installs and uninstalls | `py_modules/downloads.py`, `py_modules/installers.py` | Check library, queue, process ownership and drives. Run a single install or uninstall, parse progress, verify completion and persist recovery state. |
| Dialogs and progress | `src/modal.ts`, `src/InstallDialog.tsx`, `src/UninstallDialog.tsx`, `src/downloads.ts` | One controller dialog across all entry points. Poll active transfers without rebuilding Steam collections. |
| Heroic data and matching | `py_modules/heroic.py`, `matcher.py`, `metadata.py`, `storage.py` | Read local Heroic files, rank releases, fetch public metadata and persist plugin data. |
| Native Steam | `src/nativeSteam.ts` | Expose a small interface to the modules listed below. |

## Native hooks and failure behavior

| Module | What it touches | If the interface changes |
| --- | --- | --- |
| `native/discovery.ts` | Decky export lookup and scoped variable lookup | Match objects by their methods. Avoid chunk IDs and minified names. |
| `native/registry.ts` | Live shortcut IDs and optional Steam catalogue IDs | Disabling injection clears native lookup tables. An old SQLite row alone cannot activate a patch. |
| `native/ownership.ts` | Native games available in `appStore.allApps` | Include Steam Families. Exclude injected shortcuts, demos and tools. Rebuild the index when a new Steam inventory is scanned. |
| `releases.ts` | Heroic copies, Steam AppIDs and title comparisons | Seed from all live shortcuts. Prefer installed games, then Epic, GOG and Amazon. Title comparisons only prevent new shortcuts. |
| `native/collections.ts` | Collection getters, `UpdateAllApps` and overview subscriptions | Retry up to ten times if the collection store or individual collections load late. Skip locked descriptors and leave unrelated collections alone. |
| `native/overview.ts` | Installed state, platform filters, size, ratings and other metadata. Library tile refresh through `appStore.m_mapApps` | Use observable setters. Restore only values still owned by this plugin when a match changes, a Steam object is replaced or injection stops. Preserve the shortcut's 64-bit launch identity. Most overviews are plain objects (`BHasObservables()` is false), so mounted tiles ignore in-place edits. After a write, a timer restores Steam's values, copies the object as Steam does for custom sort names, patches the copy and swaps it into `m_mapApps`. Skip observable, Launching (1) and Running (4) overviews, and objects Steam has replaced since. If the map is missing or refuses the write, keep patching in place. |
| `native/hooks.ts`, `native/patch.ts` | Store URLs, descriptions, associations, install actions and return to game | Forward unrelated calls once. Skip unavailable methods. A later plugin's wrapper survives teardown. |
| `NativeGameInfo.tsx` | App-page route, compatibility details, ProtonDB and HLTB rows | Keep the original page when the expected React structure is absent. Only adapt existing companion widgets. |
| `install.ts` | Install manager and optional Steam wizard, Heroic queue and manifest polling | Reverify the shortcut before confirmation. `RunGame` is reserved for the explicit Heroic fallback. Quick Access can install without the native hook. |
| `collectionBackup.ts`, `py_modules/backups.py` | User collections, Favorites and Hidden through `collectionStore` | Restore only adds. Look up a collection by ID, then name, before creating one: `SaveCollection` deletes a same-named collection when saving a new one. Dynamic collections back up hand-added games only. |
| `native/downloadsPage.tsx` | Decky route patch on `/library/downloads` | Mount an independent transfer row. Never queue a shortcut as a Steam depot update. If the route changes, use Quick Access. |

## After Heroic updates

- Target: x86_64 Flatpak v2.22.4. Verify `BIN` and runner arguments with
  `flatpak run --command=/app/bin/heroic/resources/app.asar.unpacked/build/bin/x64/linux/legendary com.heroicgameslauncher.hgl install --help`.
  Repeat for `legendary uninstall`, `nile install`, `nile uninstall` and `gogdl download`. Compare the config environment
  and output fields against Heroic’s `src/backend/storeManagers` implementations.
- `prepare_install` fetches sizes only. `start_install` consumes a five-minute
  plan and revalidates the game and storage. Paths and CLI arguments come from
  the backend. Never send raw CLI output or credentials to the frontend.
- Gaming Mode keeps a Heroic Flatpak alive for a game launched with `--no-gui`.
  `require_idle` checks the sandbox command and installed identity, allowing
  the game's portal helpers alongside it. Plain launcher sessions, standalone
  store tools and unidentified instances still block installs. Test with one
  game running, then with the full Heroic launcher open.
- `downloads.json` under plugin settings tracks the last transfer and partial
  directory identities. A frontend reload can reconnect to a live backend.
  Backend shutdown stops its own process group. Retries require user confirmation.
  Check the per-drive `spaceNeeded` estimate at preparation and again at start.
  Count allocated file data only in the recorded directory on the original
  device. The runner determines which files it can actually reuse.
- Epic and Amazon may write a registration before the runner exits. During
  transfer, the journal blocks that key from appearing playable. On failure it
  records a hash of the game's registration if present. If the manifest is
  unreadable, ignore cached flags until a live entry supplies an install path.
  Rewriting another game's entry or dismissing the banner cannot clear a
  known failed registration. A repair that leaves the entry identical requires
  re-registering the game in Heroic with updated details. Never delete a
  runner's registration to enable retry.
- Uninstall never trusts an exit code. Legendary and Nile drop a registration
  even if they couldn't delete the files, so `validate_removal` requires the
  game folder, or a non-empty parent if the folder is already gone. An empty
  parent may be the mount point of an unplugged drive. Heroic's install list
  decides the result.
- GOGDL has no uninstall command. `GOG.remove` follows Heroic's
  `storeManagers/gog/games.ts`: folder, GOGDL manifest, support files, then the
  `installed.json` row. It requires `goggame-<id>.info` in the folder, and deletes
  it last so an interrupted removal can be retried. Unlike Heroic, it doesn't run
  `unins000.exe` in the Wine prefix, so GOG registry entries stay there.
- `downloads.json` records folders with files left by an uninstall under `kept`.
  A reinstall may reuse them, but they don't count as a partial download.
- Check [Heroic’s GOG install schema](https://github.com/Heroic-Games-Launcher/HeroicGamesLauncher/blob/v2.22.4/src/backend/storeManagers/gog/games.ts#L408-L462)
  before enabling other builds. Verify GOGDL's completion manifest, the optional
  recovery backup and a cold Heroic launch. Heroic can rewrite identical GOG
  data when starting a game from another store. Compare the JSON across the
  transfer and check file identity and change time again during the final write.
- Verify the GOGDL manifest against the planned build, language and platform
  before every registration. GOGDL can select a different build when the
  requested one disappears. For failures check the plugin's `downloads.json` journal.
  Recovery needs the recorded folder identity, a complete GOGDL manifest and
  matching `goggame-<id>.info` for the selected build. It must never start
  another download or switch drives. Do not log raw GOGDL manifests.

## Shortcut safety

- The Heroic key identifies a store copy. A verified local shortcut ID controls launching and editing. A Steam catalogue ID supplies metadata and store links.
- Keep `shortcut_override_appid` under Steam's control. `EnsureCorrectComposition` uses it to choose the window ID's owning app in Gamescope. Only patch idle `display_status` values: Steam relies on Launching (1) and Running (4) to track the active app and navigate back to it.
- Quick Access uses `NavigateToRunningApp(true)` to replace the current route after web confirmation. Verify the active shortcut again at click time. Do not replay `RunGame` or inspect sign-in pages.
- A new shortcut gains ownership only after creation and verification. A scan can keep ownership for the same ID or drop it when the ID changes. Catalogue responses cannot assert ownership.
- A missing or timed-out details callback blocks creation and bulk work. Bulk sync rechecks Steam if new IDs appear outside the batch. Multiple shortcuts matching the same Heroic key are skipped. Refresh after resolving duplicates in Steam.
- Automatic launch-option edits require the exact command generated for the opposite installation state. Cleanup takes the intersection of the displayed and refreshed selections, verifies each shortcut again and skips customised commands. A user can still explicitly reapply artwork to a linked shortcut.
- Duplicate review requires a matching catalogue AppID, an alternative copy and explicit confirmation. Recheck the selected shortcut and the retained copy after refreshing. Bulk sync never removes entries or redirects one store's shortcut to another store.
- The plugin cannot distinguish a replacement that reuses the same ID and identical launch details, or reconstruct ownership already misrecorded in older builds. Check old managed entries before using cleanup.

## Device checks

Use disposable shortcuts. Note existing artwork, controller profiles and launch options first.

1. Start Gaming Mode without opening Quick Access. Check All Games, Installed, a normal Steam game and a hidden game. Open All Games before the plugin finishes loading: uninstalled Heroic tiles must gain Steam's install icon without leaving the page. Toggle native injection off and back on and check the icon follows each time.
2. Find an existing Heroic shortcut with custom flags. Sync twice. Verify no duplicate or flag change. Repeat with a new shortcut created from each browser.
3. On a matched shortcut, check Store Page, compatibility, ProtonDB and HLTB if installed. Launch in Gaming Mode, complete any account prompt, then use **Return to [game title]** with a controller. Check the game is visible and accepts input. Clear the match and check that the previous release's details disappear.
4. Test one small game per store. Confirm no Heroic window appears, select removable storage, check the separate Downloads row and cancel from Quick Access. Retry on the same drive. Verify Installed, Play, controller, overlay, and recognition by Heroic after restart. Test the explicit fallback separately. Uninstall each one, from the Steam page at least once. Check the folder is gone, the Steam page offers Install, Heroic agrees after a restart, and reinstalling works. Try once with the game running and once with its drive unplugged. Both must be refused.
5. Replace a disposable managed shortcut with a user shortcut for the same game. Refresh, then check cleanup skips the replacement. Test cleanup of one unchanged managed shortcut.
6. Reload the plugin and restart Steam. Check Home, both library collections, manual matches, launch options and a normal Steam game again.
7. Sync a Heroic game also owned on Steam with the Steam copy uninstalled. Repeat with Steam Families. Confirm the skip count, then explicitly add the Heroic version and confirm the next sync reuses it.
8. Sync two Heroic copies of one release twice. Confirm a single new shortcut. Explicitly add the other copy, open duplicate review and cancel. Repeat with a disposable shortcut and confirm only the selected entry disappears.

### GOG and Amazon launch checks

Use a small Windows base game from each store. For a game without a shortcut,
install from Quick Access and choose **Sync Installed to Steam** after completion.
Close and reopen Heroic after each test to check that it recognises the game.
Quit the launcher before the next install.

- **GOG:** Check that the selected language and install path match the dialog.
  Confirm the game appears once in Heroic and previously installed games remain.
  An unsupported build should offer the Heroic fallback before downloading.
- **Amazon:** Check the actual folder on the selected drive. Nile may report
  only a download estimate before installation. Verify that Play still works
  after restarting Steam and launches the Amazon copy.
