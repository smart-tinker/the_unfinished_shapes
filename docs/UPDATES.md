# In-app updates

TUS checks public releases for Stable only. A candidate must be non-draft, have GitHub's `prerelease` flag set to false, and use a supported stable SemVer tag; drafts, flagged prereleases, and prerelease tags are ignored even if the flag disagrees. The newest Stable is selected by numeric version. Equal or older versions are not updates, and the app never installs a downgrade automatically.

The release channel selector and saved channel preference have been removed. Legacy `updateChannel` values are tolerated on load, ignored, and omitted when settings are next saved. Startup checking is bounded and does not block the world or Codex connection. The UI requires a manual check, a user-started download, and an explicit launch confirmation.

Before a package can be opened, TUS checks its published SHA-256 digest and GitHub build provenance. The provenance must identify this repository's `.github/workflows/stage-release.yml`, the release branch for the selected tag, and the same asset digest. Only supported platform/package pairs are offered:

- Windows x64: NSIS installer or portable ZIP.
- Linux x64: tar.gz archive.
- macOS arm64: ZIP application bundle.

Portable/archive packages are extracted to a user-selected directory with path and size limits. The application asks before quitting and launching the verified installer or extracted executable. It does not silently replace a running executable. Release metadata is fetched without GitHub credentials.

## Packaged CI acceptance

`scripts/updater-release-smoke.mjs` runs in the existing standard Linux, Windows, and macOS validation jobs. Before packaging, each disposable runner checkout sets its package metadata to `0.1.0-rc.1` as an older installed baseline. This changes only runner-local package files; it does not change product source or release metadata and does not make an RC eligible for update.

The smoke test drives the packaged UI and checks the live release catalog. When a successful catalog response has no eligible Stable, startup and manual checks must both report no Stable, preserve the isolated version/settings/world, and perform no download, extraction, or relaunch; the smoke records `publicInstall=not-run`. If a newer supported Stable exists, the smoke uses its exact manifest asset and requires digest/provenance verification, download, extraction, explicit cancel/launch, and preserved data before reporting a public install pass. Linux and macOS exercise the archive path; Windows runs independent portable and installed-source installer scenarios. A separate package test selects Stable from a mixed Stable/RC fixture and calls the real verified-download and archive-extraction functions with isolated fake-fetch and signature-verifier seams. That synthetic package fixture checks code-path integration, not a public Stable installation. Public installation against the exact final artifact is tracked under #129. No Codex profile, model turn, Actions artifact, cache, or release mutation is used.
