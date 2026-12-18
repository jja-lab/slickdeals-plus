# Slickdeals+

Tampermonkey userscript that enhances the Slickdeals frontpage with deal filtering, sorting, price highlighting, ad removal, and redirect bypass.

## Architecture

Single-file userscript (`slickdeals-plus-v33.0.0.js`). No build system, no dependencies, no framework — vanilla ES6+ JavaScript in a single IIFE with named inner modules wired via a shared `context` object.

**Module order:** suppressAdErrors → log → safeExecute → ToastModule → ConstantsModule → ValidationModule → UtilsModule → LinkResolutionModule → DataModule → SettingsModule → MenuModule → StylesModule → ProcessingModule → GlitchAlertModule → SortingModule → init()

**Key rules:**
- All DOM selectors live in `ConstantsModule.SELECTORS` — never hard-code selectors elsewhere
- All setting defaults live in `ConstantsModule.DEFAULTS` — new settings must also be added to ValidationModule and MenuModule
- Settings use dual storage (GM_setValue + localStorage) — maintain both writes until consolidation
- The processing pipeline order in ProcessingModule must be preserved
- MutationObserver must not re-trigger on the script's own DOM mutations

## Releasing

Each version lives in a `slickdeals-plus-vX.Y.Z.js` file at repo root; the prior one is moved to `archived files/`. Auto-update (v32.3.9+) is served from a tagged GitHub Release asset named `slickdeals-plus.user.js` via the `/releases/latest/download/` redirect that `@updateURL` points at.

1. Start on clean `main`. Run `./release.sh prep X.Y.Z --dry-run` to preview, then `./release.sh prep X.Y.Z`. Set `RELEASE_DATE=YYYY-MM-DD` to override the local date. Prep copies the current file, bumps `@name`, `@version` and `const VERSION`, archives the old file and updates the README and CLAUDE references.
2. Review `docs/CHANGELOG.md`. Prep keeps the `[Unreleased]` heading and preamble, moving everything from the first `### ` subsection through the end of that block into the dated `[X.Y.Z]` section below it. If there are no subsections, fill in the TODO stub. If there is no `[Unreleased]` heading, the stub goes above the first version. Always fill in the new script's `CHANGELOG vX.Y.Z` block by hand.
3. Create a branch with `git switch -c release/vX.Y.Z`, stage and commit the prepared release, push the branch, then open and merge a PR into protected `main`.
4. Fast-forward local `main` with `git switch main && git pull --ff-only`. Run `./release.sh publish` to validate the version and notes, tag, upload `slickdeals-plus.user.js` and verify the live URL.

If prep fails after starting edits, review the changes before discarding them. Run the two commands printed by prep from the repo root. Use the exact new version and temporary filename it prints in place of the placeholders below. The reset discards all staged and unstaged tracked changes.

```sh
git reset --hard HEAD
rm -f slickdeals-plus-vX.Y.Z.js docs/.sdp-prep.XXXXXX
```

`@version` and `@name` in the `==UserScript==` header are literals (Tampermonkey parses them statically) — `release.sh` bumps them; never rely on `const VERSION` for the header.
