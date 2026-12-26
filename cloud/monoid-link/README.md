# monoid.link Worker Deployment

Standalone manual deployment kit for the `monoid-link-server` Cloudflare Worker on `link.monoid.build`, isolated from the Monoid Cloud templates in `cloud/wrangler*.jsonc`.

## Security Model

1. **Two-job isolation (`.github/workflows/deploy-link.yml`)**:
   - `build` runs outside `environment: production` (no access to `MONOID_CLOUDFLARE_API_TOKEN`), checks out `AFK-surf/monoid-link` with a read-only deploy key (`MONOID_LINK_DEPLOY_KEY`), enforces that `commit_sha` is already an ancestor of `origin/main`, runs `pnpm install --frozen-lockfile && pnpm run check && pnpm run build:bundle` in `workers/server/`, verifies the bundle allowlist, encrypts the tarred bundle with `MONOID_LINK_BUNDLE_KEY` (`bundle_crypto.py`), and uploads only the ciphertext file.
   - `deploy` runs inside `environment: production` with `concurrency: monoid-link-production`, installs the pinned `wrangler` from `cloud/`, downloads and decrypts the ciphertext into a fresh `$RUNNER_TEMP` directory, re-verifies the allowlist, and runs `cloud/monoid-link/deploy.py` (including for `dry_run`). It never executes any script from `monoid-link`.
2. **Repository-owned config + strict allowlist (`deploy.py`)**:
   - Validates `manifest.json`, rejects symlinks/path traversal/extra files (including `wrangler.*` and `package.json`), verifies SHA-256 and byte counts, and stages verified files into a fresh temporary directory.
   - Asserts exact equality (keys, values, and JSON types) for the Worker name, route (`link.monoid.build`, `custom_domain: true`), 5 DO bindings, `monoid-link-v1` SQLite migration, `CLI_ASSETS` binding, 3 `ratelimits` bindings, the `version_metadata` binding, and 8 `vars` (no `build` key).
   - The `build` job stops when the Wrangler config of the source has a binding that this template does not have (`--check-source-bindings`). A binding that only the template has does not stop it, so that a rollback to an older source goes through. The log has only names.
3. **Dynamic collision scan**:
   - Scans `cloud/wrangler*.jsonc` and `cloud/deploy.py` (plus a static floor) and rejects any overlap with existing Monoid Cloud Worker names or hostnames.
4. **Pre/post checks**:
   - Confirms `https://app.monoid.build/healthz` (200) and `https://app.monoid.build/.well-known/stillfail-grant-keys` (200, identical SHA-256 before and after deploy).
   - Confirms `https://link.monoid.build/healthz` (200 `{"ok":true}`), `POST https://link.monoid.build/api/v1/auth/register` (403 `password_auth_disabled`), `GET https://link.monoid.build/` (404 JSON), and `POST https://link.monoid.build/api/v1/auth/monoid` with an invalid token (401). A 503 there means that the Worker cannot read the sign-in keys of `app.monoid.build`, so nobody can sign in.

## Required GitHub Secrets

- **`MONOID_LINK_DEPLOY_KEY`** (repository-level secret on `AFK-surf/monoid`, **not** inside `environment: production`): read-only SSH deploy key for `AFK-surf/monoid-link`.
- **`MONOID_LINK_BUNDLE_KEY`** (repository-level secret on `AFK-surf/monoid`, **not** inside `environment: production`): symmetric passphrase used by `cloud/monoid-link/bundle_crypto.py` only in the encrypt and decrypt steps so Actions artifacts never carry plaintext code.
- **`MONOID_CLOUDFLARE_API_TOKEN`** (existing `production` environment secret on `AFK-surf/monoid`): kept in place, never copied elsewhere.
- **`MONOID_LINK_WEB_CLOUDFLARE_API_TOKEN`** (`production` environment secret on `AFK-surf/monoid`): a Cloudflare token of its own for the page at `https://monoid.link` (Workers Scripts and Routes, DNS of that zone). Only `deploy-link-web.yml` reads it.

## Bundle Contract (`workers/server/dist-bundle/`)

Allowed files only:
- `manifest.json` (JSON object with `files`: either an array of `{"path", "sha256", "bytes"|"size"}` or a map of `path -> {"sha256", "bytes"|"size"}`)
- `dist/index.js` (pre-bundled ESM Worker exporting `UserDO`, `ChannelDO`, `DirectoryDO`, `WsConnDO`, `RelayRoomDO`, and default fetch handler)
- Optional `cli-assets/cli/<64-char-lowercase-hex>/<safe-filename>`

## Deploy

Dry run (no Cloudflare credentials used):

```bash
gh workflow run deploy-link.yml --ref main -f commit_sha=<40-char-sha> -f dry_run=true
```

Production deploy:

```bash
gh workflow run deploy-link.yml --ref main -f commit_sha=<40-char-sha>
```

Local dry-run verification:

```bash
python3 cloud/monoid-link/deploy.py --bundle-dir <path-to-dist-bundle> --dry-run
```

## The Page at `https://monoid.link` (`.github/workflows/deploy-link-web.yml`)

The Worker `monoid-link-web`: the page people chat on without an account. It holds their keys, so what is served has to be what was built from the public source, and nothing else. Started by hand on `main`, in three steps:

1. A dry run (the default). It builds a commit that is on `origin/main` of `AFK-surf/monoid-link-client`, and uploads the bundle.
   ```bash
   gh workflow run deploy-link-web.yml --ref main -f commit_sha=<40-char-sha>
   ```
2. Try the bundle of that run, and take the SHA-256 of its manifest. What you tried is what goes out.
   ```bash
   gh run download <run> -n monoid-link-web -D tried && sha256sum tried/manifest.json
   ```
3. Deploy it. The page is built once more, and a build that differs from the one that was tried stops there.
   ```bash
   gh workflow run deploy-link-web.yml --ref main -f commit_sha=<the-same-sha> -f dry_run=false -f manifest_sha256=<64-hex>
   ```

- **The source chooses no Worker, host, binding or log.** `web_deploy.py` writes the Wrangler config, and the build stops when the source's own config (which its tests run with) says something else. The same goes for the headers that keep other code out of the page. A change there is a change here first.
- **`deploy`** has the token and runs nothing of the source. It takes only the files that the manifest names, and nothing from the Actions cache, which `build` could write to. In a dry run it does the same without the token, and deploys nothing.
- **After a deployment** every file is read back and compared byte for byte, with those headers. Cloudflare can rewrite a page of a zone (analytics, email protection, minifying): the run fails if it does, and the new version is online all the same. Turn that off for the zone, never loosen the check.
- **To go back**, do step 3 for the commit from before. Its SHA-256 is in the summary of the run that deployed it. No data is lost by that: chats are in the visitors' browsers and on `monoid-link-server`.

## Command Line Release (`.github/workflows/release-link-cli.yml`)

Builds, signs and notarizes the four `monoid-link` programs (macOS 14 or later and Linux with glibc 2.28 or later, x64 and arm64). Started by hand on `main`. `cli_release.py` holds every step.

- **Private source, public logs**: what the compiler, git and the scan say goes to a report that leaves the runner only encrypted. The log names the step, the file and whether it passed. To read a compile error, build the same commit elsewhere.
- **`build`** holds the read-only source key and no signing key. **`sign`** (`environment: production`) holds AFK's Developer ID, never sees the source and runs none of it.
- **The scan stops the build** at a local path, a private repository, a path or function name of the source, an author, an unknown host, an email address or a key, and at symbols left in. It runs after the build, before the signature, and on the four files as they go out. A new package in `cli/pion.lock` stops it too, until its licence is in `cli_notices.txt` and its name in `REVIEWED_PACKAGES`.
- **The GitHub release** is a prerelease named `monoid-link-cli-v<version>` and never the latest one, which is Monoid's. People download from the monoid.link Worker.

Trial, which releases and deploys nothing. Its result is encrypted to a key made for it, in a directory of its own, and deleted with it afterwards:

```bash
gpg --homedir "$TRIAL_HOME" --batch --passphrase '' --quick-gen-key trial default default 1d
gh workflow run release-link-cli.yml --ref main -f commit_sha=<40-char-sha> -f version=<x.y.z> \
  -f trial_key="$(gpg --homedir "$TRIAL_HOME" --export trial | base64 -w0)"
```

Release:

```bash
gh workflow run release-link-cli.yml --ref main -f commit_sha=<40-char-sha> -f version=<x.y.z> -f trial=false
```

## Rollback & Durable Object Migration Rules

1. **Standard code rollback (no new DO migration tag or incompatible schema change)**:
   - Re-dispatch `deploy-link.yml` on `main` with the previous verified `main` `commit_sha`:
     ```bash
     gh workflow run deploy-link.yml --ref main -f commit_sha=<previous-40-char-sha>
     ```
   - Never export or copy `MONOID_CLOUDFLARE_API_TOKEN` out of GitHub Actions for local CLI commands.
2. **Incompatible SQLite schema change or new DO `migrations` tag**:
   - **Do NOT roll back to older code.** Older code does not know the new migration tag or schema columns; Wrangler will refuse deployment or risk corrupting state.
   - Roll forward with a forward-compatible fix commit on `main`.
   - If data corruption occurred, follow the Durable Objects Point-in-Time Recovery (PITR) bookmark restore procedure with lock/audit review before reopening traffic.
3. **Migration immutability**:
   - All 5 DO classes (`UserDO`, `ChannelDO`, `DirectoryDO`, `WsConnDO`, `RelayRoomDO`) are created with `new_sqlite_classes` in `monoid-link-v1` because Cloudflare does not allow changing storage backends after creation.
   - **Never modify an existing migration tag.** Only append new migration tags.
