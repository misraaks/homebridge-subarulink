# AGENTS.md

## Commands

```bash
pnpm run build          # Clean and compile TypeScript to dist/
pnpm test               # Offline smoke, integration, and real-Homebridge verification suite
pnpm run test:2fa-live  # Manual interactive 2FA test against live MySubaru servers
```

## Git & Release Rules

- Never push directly to `main`. Branch off `main` (`feat/`, `fix/`, `chore/`, `docs/`) and open PRs via `gh pr create -R misraaks/homebridge-subarulink`.
- Do not bump `"version"` in `package.json` unless explicitly cutting a release. Merging an unpublished `"version"` (`X.Y.Z` or `X.Y.Z-(alpha|beta|rc).N`) into `main` triggers `.github/workflows/publish.yml` (pauses for `npm-publish` environment approval, publishes with OIDC provenance to `latest` or the prerelease channel, and creates the immutable `v*` tag + GitHub Release).

## Project Constraints & Gotchas

- **Homebridge verification rules:** Keep zero runtime `dependencies`, never add `homebridge` or `hap-nodejs` to `peerDependencies`, never add `preinstall`/`install`/`postinstall` scripts, and keep published files (`dist/`, `scripts/interactive-auth.mjs`) free of `process.env` and dynamic `require(...)`.
- **Storage isolation:** Write persistent files (`subarulink.cfg`, `2fa-session.json`) atomically with `0600` permissions strictly inside `<storagePath>/subarulink/`.
- **MySubaru wire quirks (`src/subarulink/connection.ts`):** `API_LOGIN` requires `application/x-www-form-urlencoded` with `"None"` for null fields; `API_2FA_SEND_VERIFICATION` and `API_2FA_AUTH_VERIFY` send parameters in URL query strings on `POST` with an empty body and must call `open()` directly (bypassing the `authenticated` guard).
- **Secrets & logs:** Never commit real credentials, PINs, session cookies, `deviceId`s, or VINs (use synthetic VINs like `JF2BTANC0R0000001`). Never include raw `Cookie` headers or HTML bodies in thrown errors or logs (`formatLogError` in `src/settings.ts` must keep loop + angle-bracket sanitization).
