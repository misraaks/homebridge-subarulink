# AGENTS.md

## Commands

```bash
pnpm run fmt            # Format repository with Oxfmt
pnpm run fmt:check      # Check formatting with Oxfmt
pnpm run typecheck      # tsc --noEmit
pnpm run lint           # Type-aware Oxlint across src/ and scripts/
pnpm run knip           # Check unused exports, files, and dependencies
pnpm run build          # Compile src/ to dist/
pnpm run verify:pack    # Validate manifests and npm tarball contents
pnpm test               # Offline smoke, integration & Homebridge verification suite
pnpm run validate       # Full local verification (fmt:check, typecheck, lint, knip, build, verify:pack, test)
pnpm run test:2fa-live  # Interactive live 2FA test against MySubaru
```

## Rules

- **Git & releases:** Never push to `main`; branch off `main` (`feat/`, `fix/`, `chore/`, `docs/`) and open PRs via `gh pr create -R misraaks/homebridge-subarulink`. Only bump `package.json` `"version"` when explicitly cutting a release—merging an unpublished version to `main` triggers `.github/workflows/publish.yml` (npm publish + GitHub Release from the matching `## [X.Y.Z]` section in `CHANGELOG.md`).
- **Homebridge packaging:** Zero runtime `dependencies`, no `peerDependencies`, no `preinstall`/`install`/`postinstall` scripts; keep published files (`dist/`, `scripts/interactive-auth.mjs`) free of `process.env` and dynamic `require(...)`.
- **Storage:** Write persistent files (`subarulink.cfg`, `2fa-session.json`) atomically with `0600` permissions strictly inside `<storagePath>/subarulink/`.
- **MySubaru wire quirks (`src/subarulink/connection.ts`):** `API_LOGIN` requires `application/x-www-form-urlencoded` with `"None"` for null fields; `API_2FA_SEND_VERIFICATION` and `API_2FA_AUTH_VERIFY` send params in URL query strings on `POST` with an empty body and must call `open()` directly (bypassing the `authenticated` guard).
- **Secrets & logs:** Never commit real credentials, PINs, cookies, `deviceId`s, or VINs (use synthetic VINs like `JF2BTANC0R0000001`). Never leak raw `Cookie` headers or HTML bodies in errors/logs (`formatLogError` in `src/settings.ts` must keep loop + angle-bracket sanitization).
