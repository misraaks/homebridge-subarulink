---
name: sync-subarulink
description: >-
  Audits upstream G-Two/subarulink releases or release candidates against
  src/subarulink/, ports applicable MySubaru API fixes while preserving
  Homebridge TypeScript divergences, and applies the repo's RC-to-beta /
  stable-to-full release versioning convention. Use when checking for or
  backporting upstream subarulink updates. Don't use for unrelated HomeKit UI
  changes, CI/Dependabot chores, or general AI doc audits.
---

# Sync Upstream `G-Two/subarulink`

Compare upstream [G-Two/subarulink](https://github.com/G-Two/subarulink) against the currently ported version (`SUBARULINK_PORT_VERSION` in `src/subarulink/controller.ts`), port applicable protocol and controller fixes, and cut the matching package release channel.

## 1. Diff Upstream Against Current Port

Read `SUBARULINK_PORT_VERSION` in `src/subarulink/controller.ts`, then inspect upstream releases and commits since `v<SUBARULINK_PORT_VERSION>`:

```bash
gh api repos/G-Two/subarulink/releases --jq '.[0:6] | map({tag_name, prerelease, published_at, body})'
gh api repos/G-Two/subarulink/compare/v<current>...<target_tag> --jq '.files[] | select(.filename | startswith("subarulink/")) | "=== " + .filename + " ===\n" + (.patch // "")'
```

## 2. Filter Against Intentional Divergences

Skip Python-only changes (`Pipfile*`, `pyproject.toml`, `subarulink/app/cli.py`, PyPI publish workflows, `.devcontainer`). Preserve these intentional Homebridge TypeScript divergences when porting:

- **Soft-poll efficiency:** `Controller.fetchStatus()` intentionally skips `locate` and `vehicleHealth` calls and caches climate presets unless empty or `force=true`.
- **Homebridge command layer:** Fire-and-forget `IntentRunner` (`src/intentRunner.ts`) and account-wide priority `CommandQueue` (`src/commandQueue.ts`) stay separate from `src/subarulink/`.
- **Error & log hygiene:** Keep `sanitizeResponseText()` in `src/subarulink/connection.ts` and `formatLogError()` in `src/settings.ts` so raw `Cookie` headers and HTML bodies never leak.
- **Zero-dependency packaging:** Keep `src/subarulink/` free of runtime npm dependencies, `process.env`, and dynamic `require(...)`.

## 3. Lockstep Files & Release-Channel Convention

Update these files together on a new branch off `main` (never push directly to `main`):

- **`src/subarulink/`**: Port changes and update `SUBARULINK_PORT_VERSION` in `src/subarulink/controller.ts` plus port-version header comments in modified `src/subarulink/*.ts` files.
- **`NOTICE`**: Update the `G-Two/subarulink (v...)` attribution line to match `SUBARULINK_PORT_VERSION`.
- **`scripts/smoke-test.mjs`**: Add offline unit/integration coverage for every backported behavior.
- **`package.json` & `CHANGELOG.md` (release-channel rule)**:
  - **Upstream pre-release (e.g., `v0.7.22rc2`):** Track the exact pre-release string in `SUBARULINK_PORT_VERSION` (`'0.7.22rc2'`) and cut a beta release in `package.json` (`X.Y.Z-beta.N`, e.g., `2.0.1-beta.1`) with a matching `## [X.Y.Z-beta.N]` section in `CHANGELOG.md`. Merging to `main` triggers `.github/workflows/publish.yml` to publish to npm `--tag beta` and create a GitHub `--prerelease`.
  - **Upstream full release (e.g., `v0.7.22`):** Update `SUBARULINK_PORT_VERSION` to the stable tag (`'0.7.22'`) and promote `package.json` to the full `X.Y.Z` release with a matching `## [X.Y.Z]` section in `CHANGELOG.md` (publishes to npm `--tag latest`).

## 4. Verify Before Opening a PR

```bash
pnpm run fmt:check && pnpm run typecheck && pnpm run lint && pnpm run build && pnpm test
```
