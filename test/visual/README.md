# Visual editor tests (Playwright)

This package has one `test/visual/<registered-node-type>.spec.js` for each worker **and configuration node**. Playwright runs a real Chromium browser against a disposable Node-RED editor; no Selenium server, existing Node-RED installation or service credentials are needed.

## First run

From the package directory, with the Node.js version supported by the installed Node-RED release (Node.js 24 recommended):

```sh
npm ci
npm run test:visual:install
npm run test:visual:update
npm run test:visual:report
```

On Linux, Chromium may require OS libraries. If necessary, install them with `npx playwright install --with-deps chromium` in an appropriate development/CI environment. This may require administrator privileges; the tests never install system packages themselves.

**Review the generated screenshots before accepting them.** Baselines are deliberately not supplied from another machine's fonts/browser. Keep reviewed `test/visual/snapshots/` files in version control if you want regression checks. An update run establishes or replaces expectations; it is not proof that the UI is correct.

After establishing baselines:

```sh
npm run test:visual
npm run test:visual:report
```

A difference or missing baseline fails the comparison run. Failures include expected/actual/diff images and a Playwright trace. Do not routinely update snapshots just to make failures disappear.

## Selecting tests / interactive review

```sh
npm run test:visual -- --list
npm run test:visual -- --grep 'example:'
npm run test:visual -- --grep 'every editor'
npm run test:visual:ui
npm run test:visual -- --headed
```

To run one node, append its filename, for example `npm run test:visual -- file-read.spec.js` in the file package. The same filter works with `test:visual:update` and `test:visual:ui`. Use the filenames present in this package's `test/visual/` directory. Playwright's UI lets you select individual examples/settings tests, inspect steps and rerun them.

## What is exercised

- Every JSON flow in `examples/` is discovered automatically. Relevant per-node tests import it through Node-RED's real Import dialog, capture the flow canvas, and open every matching node instance. Configuration nodes are covered too.
- Every reachable editor text, numeric and password field receives a synthetic value. Checkboxes are toggled both ways; radio groups and selects exercise every offered choice. Multi-selects additionally exercise empty/all selections.
- Typed inputs exercise every offered type (`msg`, `flow`, `global`, string, JSON, JSONata, environment, etc., as actually offered by that field), including enumerated typed values. Changes use browser clicks/keyboard events, not direct assignment to stored node settings.
- Conditional controls are discovered while changing parent modes, actions, authentication, OCR, profiling and other selectors. Tests fail if a discovered editable control is never reached. Hidden backing fields such as `sourceType`, selected action and folder display names are exercised through their visible widgets, not edited directly.
- A representative final value for each non-button/non-password control is saved with **Done**, then checked after reopening. This is an editor save, **not Deploy**. Password widgets receive dummy strings; no real secrets are supplied or compared.
- Complete dialog screenshots include long forms: viewport height is expanded without changing width. Canvas captures exclude the unrelated sidebar. Transient Node-RED notifications, caret and animations are excluded from images; node fields and validation styling are not masked.
- Each test report contains screenshots, browser observations and, for settings tests, a machine-readable `settings-coverage` attachment listing controls, choices and activation paths.

This covers **individual settings and visibility branches**, not every Cartesian combination or arbitrary possible text value. Coverage targets the package-specific Properties forms, not Node-RED's common Appearance/Description tabs or whole-editor preferences. Core rich JSON/JSONata expression editors, every theme/viewport and provider-specific response permutations are not exhaustively tested. Add explicit scenarios to the relevant node spec when a combination needs a regression test. The helper reads widget metadata and opens editors through Node-RED APIs, so a Node-RED editor upgrade may require adapting the helper as well as reviewing changed screenshots.

## Safety and scope

The fixture starts its own loopback-only server on an ephemeral port, with an empty temporary user directory and safe mode. Server-side guards reject deployment, injection, runtime start/restart and package mutation requests. A browser network guard rejects external requests. Email folder-refresh controls receive synthetic local folder data; they never call Graph. Consumers/watchers are not deployed and cannot connect to services or touch the example paths.

These are **UI tests**, not a live-service validation or security audit. Use the existing `npm test` suites for runtime/message contracts. The visual suite stays separate from `npm test` and pre-commit checks because browsers and reviewed image baselines are additional prerequisites.

## Reproducibility and files

- Playwright is pinned in the development dependencies. Use its downloaded Chromium, the same OS/fonts, locale, viewport and package lockfile for baseline creation and comparison. Review baselines after upgrading Node-RED, Playwright or fonts.
- `test/visual/snapshots/`: reviewable image baselines, organized by platform, browser and node spec.
- `test/report/`: HTML report and attached screenshots from the latest run. Open it with `npm run test:visual:report`.
- `test/results/visual/`: raw test artifacts, including failure diagnostics and traces. Successful runs may leave only the hidden `.last-run.json` status file.
- Both output directories are disposable, ignored by Git/lint/formatting, and excluded from the published npm package. A new run replaces the previous output; copy reports elsewhere before rerunning if you want to keep them. Removing these directories does not remove reviewed baselines.
- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`: optional absolute path to a system Chromium for environments where the bundled browser cannot run. This changes the rendering environment; do not mix its baselines with a different browser build.
- `VISUAL_BASELINE_DIR`: optional absolute directory for an isolated baseline set, useful for disposable verification. Default is this package's `test/visual/snapshots/`.

The default is one worker with bounded action/startup/test timeouts. A full settings sweep takes longer than an example-only pass; use `--grep` or a node filename for quick iteration. Standard Playwright flags such as `--workers=2` can increase concurrency, but use a consistent resource budget for baseline review.
