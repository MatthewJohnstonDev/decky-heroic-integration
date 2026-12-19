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
- Native **Add to queue** must recheck the live shortcut at confirmation.
  Keep the first queued item visible and removable while checking the store
  and drive. Publish the job and queue in one `download_queue` response so
  polling continues through the handoff. After asynchronous validation,
  recheck duplicates and capacity, then start the queue if the transfer ended.
  Between queued games no transfer runs, but the queue still accepts games and
  the install dialog offers **Add to queue**, because Install is refused then.
  If shutdown cancels a reservation, wait for its filesystem worker and
  roll back only a newly created, unchanged, empty directory.
  If polling skips a completion, reconcile the previous key against live
  registrations when the job ID changes. Keep the normal ownership checks.
  Native Install must pass the refreshed game to the dialog so a newly
  detected repair cannot launch the ordinary installation fallback.
- Epic updates must still match the confirmed path, device, inode, installed version and
  target build after the Heroic process check and again before launching
  Legendary. Run Legendary info to refresh the assets and obtain the live
  manifest version and build ID before confirmation. Legendary fetches its
  own manifest again during update. Keep the check in `EPIC_UPDATE` inside
  the Heroic Flatpak, before the CLI receives that manifest. This adapter
  targets Legendary 0.21.1. Verify its manifest and downloader call order
  before supporting another version. Exit codes 42 and 43 indicate a changed
  build or unsupported runner. Code 44 indicates a startup or requirements
  failure before any patching. Restore the previous recovery state for these
  codes and a failed spawn, including an earlier interruption on retry.
  Legendary can remove untagged files immediately after a zero-byte analysis.
  For other downloads it can write after installation requirements pass.
  An unknown exit or missing progress output does not prove files are safe.
  After Legendary exits, reread the registration and
  require the target build in the same nonempty folder with no pending
  verification. An exit code alone cannot confirm an update.
  Refuse a registration path that goes through a symlink, and say so: the
  dialog then offers Heroic. Never report it as a missing folder.
  Block Play for that key in both browsers during startup, running and
  cancellation. Recheck the job before launching. A Legendary registration
  with `needs_verification` must show repair, including after a reload.
  Before launching a patch, persist the installed version and directory
  identity under `blocked` in downloads.json. Mixed-version files can remain
  even without a verification flag. Keep Play disabled across dismissal and
  reload. Allow **Retry update** only for interrupted patches with a valid
  update. A verified retry or a changed, healthy version in the same folder
  restores Play. When idle, retire verified external repairs from the journal
  on a library or installation refresh. For a replacement folder, require
  a changed version matching the current Windows asset, a nonempty directory
  without symlinks in its path and no verification flag.
  Treat a fresh install with this flag as incomplete even after a successful exit.
  Keep it visible to the raw registration checks that protect files.
  Apply early GOG check results after the in-flight library scan publishes its games.
  Retry GOG checks every 30 minutes and on manual refresh. The backend
  limits requests per build to six hours after success and 30 minutes after failure.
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
  The journal tracks one partial per game. Restrict queue choices to its
  original drive, and recheck the exact path at reservation for both queued
  and direct installs. Never replace that record with a different destination.
  Before treating a missing folder as manually removed, match the parent
  device and recorded filesystem ID. A different card may use the same mount
  path and device number. Older records gain the filesystem ID on retry.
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
  A reinstall may reuse them. Even if a failed retry also records the same
  directory under `partials`, exclude it from space credits and deletion.
  Pin the original directory across the Heroic process check. Revalidate
  the device, inode, registrations and queues before deleting through an
  open directory descriptor. Never follow symlinks to remove their targets.
  Only newly created partial folders receive a random ownership marker in
  the `user.decky-heroic-integration.partial` extended attribute. Require the
  journal's marker on the opened directory. Old records and filesystems
  without extended attributes remain eligible for retry only.
  Record newly created GOG support folders separately in `support_partials`.
  Partial cleanup must preserve pre-existing, replaced and unmarked support
  folders. Check both locations against all live registrations and recheck
  before descending into either directory.
  Check Linux mountinfo for the whole tree before deletion, including GOG
  support files. Verify mount IDs when descending through open directories,
  including during GOG uninstall. Refuse bind mounts even on the same device.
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
- **Remove Uninstalled Synced** excludes games awaiting repair. Check this when counting, after refresh and again when Steam returns the shortcut details.
- Duplicate review requires a matching catalogue AppID, an alternative copy and explicit confirmation. Recheck the selected shortcut and the retained copy after refreshing. Bulk sync never removes entries or redirects one store's shortcut to another store.
- The plugin cannot distinguish a replacement that reuses the same ID and identical launch details, or reconstruct ownership already misrecorded in older builds. Check old managed entries before using cleanup.
- Explicit sync exclusions apply to both bulk modes, including installed games. An explicit allow bypasses the extra-title filter. Both flags default to false for undecided games. Older databases retain skips and gain `allow_sync` with a default of 0. Catalogue responses, including delayed Match Library batches, must preserve current manual matches and sync preferences.
- Match backups (`MatchBackups` in `py_modules/backups.py`, `Storage.restore_matches`) hold manual matches, “no Steam match”, automatic matches and explicit sync preferences. Never write or restore shortcut IDs or `managed_by_plugin` from a file. Restore keeps current manual and sync choices, fills only unchecked games with automatic matches and stops if the safety backup fails. Both backup formats check the encoded size against the reader's limit before writing or pruning.
- Automatic match backups need the home Decky reports (`_known_user_home`). They run at startup, a minute after a foreground decision changes, when the Match Library worker finishes even with no UI polling, and on unload if a save is pending.
- Keep backup filenames ordered across backwards clock changes. Read the new safety backup before restoring. The payload records the real save time.
- Re-match limits both phases to current ambiguous and unmatched games without a sync exclusion. Refresh their Steam search queries and keep previous decisions on failure or cancellation.
  Check sync exclusions in the database write itself and again before each details request, including retries.
  Reject malformed Steam search responses before caching them. Check cancellation
  after each search and before saving a match, including the last game.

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
9. Queue a second game from Steam. Verify it stays in Quick Access through preparation, then has progress and cancellation controls. Repeat and remove the waiting item. Confirm it never starts. With a disposable Epic game, check that a successful update installs the version shown in the dialog.
10. Skip an installed game and allow an uninstalled soundtrack during Match Library. Wait for matching to finish, refresh and run both sync modes. Verify the choices persist, including after restoring an older match backup. Check that existing shortcut IDs and launch options are unchanged.
11. During an Epic update, check Play in both browsers for the updating game and an unrelated game. Confirm only the updating game is blocked. Check repair and recovery with a disposable registration that requires verification.
12. Cancel a disposable install, reload the plugin and check partial cleanup on the original drive. Replacing that folder or adding a nested mount must hide cleanup. Use only empty test mounts. Verify a queued failure leaves the previous successful game's managed shortcut with `--no-gui`.
13. Cancel a disposable Epic update after progress begins. Dismiss the message and reload. Both browsers must offer **Retry update** and keep Play unavailable. Finish the update and check that Play returns.
14. Cancel a disposable install on microSD. During another transfer, queue the cancelled game. Only the original drive should be offered. With the card disconnected, queuing must be unavailable. Reconnect it and check that the same folder can still be retried.
15. Interrupt a disposable Epic update, complete it in Heroic and refresh. Move the game in Heroic, refresh and reload. Play should remain available. Repeat with a fresh installation of the current version in another folder.
16. Disconnect the network after opening an Epic update confirmation. A refusal before patching should leave a previously playable game playable. Repeat during a retry and confirm the earlier repair warning remains.
17. If available, swap the card from step 14 for a different card with the same mount name. Check that neither direct nor queued retries can replace the partial. Reinsert the original and check retry and cleanup.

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
