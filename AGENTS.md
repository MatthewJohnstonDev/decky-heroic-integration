# Agent instructions: Heroic Integration

<!-- decky-kit:begin — managed by decky-plugin-kit. Edit templates/agents-shared.md in the kit, then run `npx decky-kit agents`. -->
## How to work on this plugin

Heroic Integration is a [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader) plugin. It has a React frontend
(`src/` → `dist/index.js`, built with `@decky/rollup`) and a Python backend (`main.py` and `py_modules/`) that runs
inside Decky on a Steam Deck. Shared tooling comes from `decky-plugin-kit` (`npx decky-kit --help`).

### The loop for every change

1. **Read first.** Read the plugin-specific section below and the code you are about to change. Follow the existing
   patterns. If the request is ambiguous or needs a product decision, ask before building.
2. **Implement** the smallest change that does the job, with tests: frontend tests in `tests/*.test.mjs` or
   `tests/*.mjs`, backend tests in `tests/`. For a bug fix, add a test that fails without the fix where practical.
3. **Run `npm run check` and fix until it passes.** It typechecks, checks the Python, builds, packages
   `build/decky-heroic-integration.zip`, verifies the ZIP and runs every test. It stops at the first failing step. Fix the cause, then
   re-run the whole command. **The change is not done until `npm run check` passes.**
4. **Deploy to the Deck** with `npm run deploy` (see *Deploying* below). It installs a verified test build, restarts
   Decky and prints errors from the backend's new log. If it reports errors, fix them and go back to step 3.
5. **Hand over** with the report below. The user then tests by hand in Gaming Mode. When they report a problem, start
   again at step 1.

### Deploying

`~/homebrew/plugins` belongs to root, so deploy needs the user's sudo password.

- If you have a private secret prompt that saves the value to a file, ask for the sudo password that way and run
  `npm run deploy -- --sudo-password-file <file>`. Never ask for the password in chat, print it, or save it in the repo.
- Otherwise don't try to get around sudo. Run `npx decky-kit package --test --label <short-change-name>`, then ask the
  user to run `npm run deploy` themselves, or to install that ZIP from Decky → Settings → Developer → Install Plugin from
  ZIP File.
- If the user says the new build is broken, `npx decky-kit rollback` puts back the copy deploy replaced.

### Report at the end of every change

- **Changed:** what you changed and why, with the main files.
- **Check:** whether `npm run check` passed, or exactly which step fails and why you stopped.
- **Build:** whether it is deployed, or the path of the test ZIP.
- **Test on the Deck:** a short numbered checklist for *this* change. Say what to do in Gaming Mode, what "working"
  looks like, and which edge cases to try, including anything you could not check automatically.

### Guardrails

- **Don't weaken the checks to get a pass.** Don't delete, skip or loosen tests, and don't hide real type errors with
  `@ts-ignore` or `any`. Don't change `decky.strict`, `decky.policy` or the kit's `policy.json` unless asked. If a check
  looks wrong, stop and explain why.
- Don't edit or commit build output: `dist/`, `build/`, `test-builds/`.
- Change dependencies only with npm, never by editing `package-lock.json`, and say why you added one. Frontend
  dependencies are bundled into `dist/index.js`, so keep it small. React and `@decky/ui` come from Steam at runtime and
  must stay external.
- **Backend:** there is no pip on the Deck. Code may use only the standard library, `decky`, and modules shipped in
  `py_modules/`. It must parse as Python 3.11, and `main.py` must keep `class Plugin`. Log with `decky.logger`. Never log
  tokens, API keys or personal data.
- **User data:** settings live in `~/homebrew/settings/decky-heroic-integration/` and data in `~/homebrew/data/decky-heroic-integration/`. Never lose
  them. When a stored format changes, migrate the old one.
- Leave other plugins in `~/homebrew/plugins` alone. Restart Decky only through `npm run deploy` or `rollback`.
- **Git:** commit only when asked, following the style of `git log`. Never push, tag, release or bump the version
  unless asked.
- **Releases (only when asked):**
  1. Run `npm version <x.y.z> --no-git-tag-version` and update the CHANGELOG if there is one.
  2. Run `npm run check`.
  3. Commit as `vX.Y.Z: <summary>`.
  4. Create an annotated tag `vX.Y.Z` whose message is the user-facing release notes. CI publishes them as the GitHub
     release and rejects a tag that doesn't match `package.json`.

### Debugging

- Backend log: the newest file in `~/homebrew/logs/decky-heroic-integration/`.
- Frontend: turn on Decky → Settings → Developer → Allow Remote CEF Debugging, then open `chrome://inspect` against the
  Deck on port 8081.
- `npx decky-kit verify` explains packaging problems.
<!-- decky-kit:end -->

## This plugin

Heroic Integration (`decky-heroic-integration`) brings Heroic Games Launcher (Flatpak) games into Steam Gaming Mode
as shortcuts. It patches native Steam UI, backs up collections, and runs background installs through Heroic's bundled
Legendary, Nile and GOGDL. Targets: Decky Loader 4.0.0, Heroic Flatpak 2.22.4. It is an alpha (`0.1.0-alpha.N`).

**Read [MAINTENANCE.md](MAINTENANCE.md) before changing Steam hooks, shortcuts, installs, uninstalls or collections.**
It says where each kind of change belongs, how each native hook must fail, the shortcut-safety rules and the device
checks. Its rules come from real bugs, so follow them exactly, and update it when you change one of those areas.

- **Layout:**
  - `src/index.tsx`: lifecycle. Hooks install independently and are removed in reverse order.
  - `src/native/*`: Steam internals.
  - `src/QuickAccess.tsx`, `HeroicLibraryPage.tsx`, `GameDetailView.tsx`: UI.
  - `py_modules/`: backend. `heroic.py` reads Heroic data, `matcher.py` matches games, `downloads.py`/`installers.py`
    handle installs, `backups.py` backups and `storage.py` SQLite.
- **Steam internals:** find objects by their methods, never by minified names or chunk IDs. When you change which
  Steam APIs the plugin uses, update `CHECKS` in `scripts/check_steam.py` and ask the user to run
  `npm run check:steam` on the Deck.
- **Safety:** never delete or rewrite a user's own shortcuts, launch options, Heroic registrations or game files beyond
  what MAINTENANCE.md allows. Changes must be verified against Steam's live state, not cached rows. Never send raw CLI
  output or credentials to the frontend.
- **Tests:**
  - Python: `tests/test_*.py`.
  - JavaScript: `tests/*.mjs` (`collections`, `panel`, `steam`), run with `node --experimental-strip-types`.
  - `tests/panel.mjs` loads the compiled bundle from `build/decky-heroic-integration.zip`, so `npm test` builds and
    packages first.
- **Test on the Deck:** use disposable shortcuts and say so in the checklist. Pick the relevant steps from
  MAINTENANCE.md → *Device checks*, and the GOG/Amazon launch checks for installer changes.
