# Agent Guidelines (`homebridge-subarulink`)

## Architecture Overview

- `src/subarulink/`: Zero-dependency TypeScript port of `G-Two/subarulink` (`v0.7.21`, Apache-2.0) — `connection.ts`, `controller.ts`, `cookieJar.ts`, `mutex.ts`, `const.ts`, `apiConst.ts`, `exceptions.ts`.
- `src/`: Homebridge dynamic platform (`platform.ts`), accessory mapping (`platformAccessory.ts`), high-level MySubaru client & 2FA/storage manager (`subaruClient.ts`), and HAP/log helpers (`settings.ts`).
- `scripts/smoke-test.mjs`: 100% offline end-to-end verification suite covering `CookieJar`, `Connection`/`Controller` protocol behavior, `SubaruClient` 2FA/telemetry/retry flows, Homebridge v2 cached accessory validation, and real-Homebridge startup/shutdown verification checks.
- `scripts/interactive-auth.mjs`: Optional interactive CLI setup helper (uses `dist/subaruClient.js`).
- `scripts/test-2fa-live.mjs`: Dev-only manual interactive 2FA harness against live MySubaru servers (excluded from npm package).
- `config.schema.json`: Homebridge UI configuration schema.

## Git & Pull Request Workflow

1. **Never push directly to `main`.** `main` is protected by a GitHub Ruleset requiring pull requests, passing Node 22/24/26 CI checks, linear history, and clean CodeQL results.
2. **Branch naming:** Create short-lived branches off `main` (`fix/<topic>`, `feat/<topic>`, `chore/<topic>`, or `docs/<topic>`).
3. **Local verification before pushing:**
   - Run `pnpm run build` to compile TypeScript cleanly into `dist/`.
   - Run `pnpm test` to execute the offline smoke, integration, and Homebridge verification suite.
   - Verify `package.json` and `config.schema.json` remain valid JSON, `package.json` has zero runtime `dependencies` and no `peerDependencies`, and `"files"` only ships runtime artifacts.
4. **Pull requests & merging:**
   - Open pull requests against `main` using `gh pr create -R misraaks/homebridge-subarulink`.
   - Squash merging and branch auto-deletion are enabled (`gh pr merge --auto --squash`).
5. **Releases & `package.json` versioning:**
   - **Do not** bump `"version"` in `package.json` for routine bug fixes, refactors, docs, or CI chores unless explicitly cutting an npm release.
   - Merging a new `"version"` in `package.json` (`X.Y.Z` for stable or `X.Y.Z-(alpha|beta|rc).N` for prereleases) into `main` triggers `.github/workflows/publish.yml`: Job 1 (`check`) detects whether the version is unpublished (skipping cleanly on Dependabot/routine PRs), and Job 2 (`publish`) pauses in the `npm-publish` GitHub Environment (`main`-only, required reviewer approval) before publishing with OIDC provenance (`--tag latest` or `--tag <alpha|beta|rc>`) and auto-creating the immutable `v*` tag and GitHub Release (`--prerelease` for prereleases).

## Security & Privacy Guardrails

- **Zero secrets or PII:** Never include real MySubaru usernames, passwords, 4-digit PINs, session cookies (`JSESSIONID`), `deviceId`s, `subarulink.cfg` files, or real vehicle VINs in source code, tests, commit messages, or PR descriptions. Use synthetic test values (e.g. `JF2BTANC0R0000001`).
- **Homebridge storage isolation:** All persistent state (`subarulink.cfg`, `2fa-session.json`) must be written atomically (`0600`) strictly inside `<Homebridge storagePath>/subarulink/`—never write outside Homebridge's storage directory.
- **Log hygiene:** Ensure `formatLogError` in `src/settings.ts` strips multi-line HTML responses (using loop + angle-bracket sanitization) and redacts any headers/cookies; never include raw `Cookie` headers or raw API PII in exceptions or logs.
