# Running from Checkout

## Quick Start

Run the full local stack locally — player app, hub, and blockchain simulator:

```bash
./run-local-demo.sh
```

`run-local-demo.sh` builds everything and starts three services:

| Service    | Default URL             | Override env var |
| ---------- | ----------------------- | ---------------- |
| Player app | `http://localhost:3002` | `GAME_PORT`      |
| Hub    | `http://localhost:3003` | `HUB_PORT`   |
| Simulator  | `http://localhost:5800` | (hardcoded)      |


`run-local-demo.sh` Flags:

- `--skip-build` — skip all build steps, use existing artifacts.
- `--force-build` — `cargo clean` before building.

Press Ctrl-C to stop all services.

You can use either the simulator, or mainnnet with the files hosted locally.

This will run the player app on localhost:3002 and the hub on localhost:3003

There are two game modes: playing on a simulated blockchain, or on Chia's mainnet.
To play on mainnet, you must have the Chia Wallet 2.7.1 or later running and
configured, with at least 1000 mojos in your wallet.

## Try a pull request without building it

CI builds a runnable bundle for every pull request into `main`
(`.github/workflows/try-pr.yml`), from the pull request merged with `main`.
When it is ready, CI posts a comment on the pull request with the command to
run it, and updates that comment on later pushes. Pull requests from forks get
no comment, because their CI token cannot write to the pull request, but the
command works for them too. To download and run a bundle, with no checkout
needed:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/Chia-Network/chia-gaming/main/tools/try-pr.sh) <pr-number>
```

From a checkout, `tools/try-pr.sh <pr-number>` does the same. It accepts a pull request
number or URL.

The script finds the bundle built from the pull request's head commit and shows
the pull request's title, author and commit. It then starts the simulator, the
hub and the development player app, and opens one browser window per player. The
two windows use `localhost` and `127.0.0.1`, so each player gets its own browser
storage. In each one, choose "Continue with Simulator" and connect to the local
hub. Press Ctrl-C to stop.

- It needs Node 24, and the GitHub CLI logged in to github.com, because GitHub
  only lets signed-in users download CI artifacts. If `gh` is missing or logged
  out, the script offers to install it with Homebrew and runs `gh auth login`.
- The simulator is built for Apple Silicon macOS and for x86-64 Linux with
  glibc 2.34 or later (Ubuntu 22.04, Debian 12, RHEL 9 or newer). On Windows,
  run the script in WSL.
- It uses the same ports as `run-local-demo.sh`, so stop that first.
  `GAME_PORT` and `HUB_PORT` move the player app and hub.
- If the build is still running, the script offers to wait for it.
  Bundles expire after 14 days. To rebuild one, re-run the workflow, or push
  a commit once GitHub no longer offers a re-run (after 30 days).
- Each run downloads the bundle (about 15 MB) into a new temporary directory
  and deletes it on exit. The service logs stay in a separate temporary
  directory, which the script names, for reading after a crash.
- The bundle is the pull request's own code, running on your machine with your
  permissions. The script names the author and warns about forks; read the
  changes first when you don't know the author.

`tools/build-try-bundle.sh` builds the same archives locally.

## Prerequisites

- **Rust** via rustup. The repository pins Rust 1.97.1 and the
  `wasm32-unknown-unknown` target in `rust-toolchain.toml`:
  ```bash
  rustc --version
  ```
- **wasm-pack** (0.15.0):
  ```bash
  cargo install wasm-pack --version 0.15.0 --locked
  ```
- **Node 24** and **pnpm 10.33** and [Node Version Manager](https://nvmnode.com/):
  ```bash
  brew install node@24        # or download from https://nodejs.org
  npm install -g pnpm@10.33.0
  ```
- **An LLVM toolchain for WebAssembly.** C dependencies such as `blst` are
  compiled with a `clang` that targets `wasm32` and archived with `llvm-ar`.
  macOS `ar` cannot index WebAssembly objects, so without `llvm-ar` the WASM
  link fails with undefined `blst_*` symbols. On macOS:
  ```bash
  brew install llvm   # or: tools/check-build-deps.sh --install
  ```
  Homebrew's LLVM can stay keg-only: the build scripts source
  `tools/wasm-toolchain.sh`, which finds it and sets
  `AR_wasm32_unknown_unknown` (and `CC_wasm32_unknown_unknown` when the
  ambient `clang` cannot target `wasm32`). Values you set yourself are kept.
  If a build already failed with undefined `blst_*` symbols, clear the
  cached library once:
  ```bash
  (cd wasm && cargo clean --release --target wasm32-unknown-unknown -p blst)
  ```

The workspace uses TypeScript 7 for `tsc` builds through the
`@typescript/native` npm alias. The `typescript` dependency aliases
`@typescript/typescript6` so ESLint and ts-jest can use the compiler API they
support. Keep both entries when updating TypeScript; this follows the
[TypeScript side-by-side setup](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6.0).

## Building & Testing

```bash
# Build test binaries (no test execution)
./cb.sh

# Run full default test flow:
# - rust + puzzle build
# - rust sim tests
# - JS/WASM integration tests
./ct.sh

# Run the same full suite with quiet success output. This is preferred for
# automation and LLM agents; failures are replayed in full on stderr.
./ct-automation.sh

# Run only sim test(s) matching 'accept_finished' (while debugging)
./ct.sh -o accept_finished

# Run JS/WASM integration tests (builds WASM, starts simulator, runs Jest)
./tools/local-wasm-tests.sh
```

The heavyweight load-WASM suites run in parallel simulator shards. Their shared
ten-minute per-test timeout is a hang guard, not an expected runtime or a
performance target; avoid adding smaller test-local budgets that become flaky
under concurrent load.

## Formatting, Linting, and Git Hooks

`pnpm install` installs a husky pre-commit hook that runs lint-staged on staged
files only (see `.lintstagedrc.mjs`): ESLint `--fix` and Prettier for JS/TS,
Prettier for JSON/CSS/HTML/YAML, `rustfmt` for Rust, `rue fmt` for Rue, and
ShellCheck for `*.sh` (skipped with a note if `shellcheck` isn't installed;
CI checks every script either way). A
lint error that can't be auto-fixed blocks the commit. The build compiles Rue
through Cargo, but `rue fmt` uses the `rue` CLI, which must match the version
pinned in `Rue.toml` (`cargo install rue-cli --version '=<version>' --locked`);
the hook checks this. Bypass with
`git commit --no-verify` when you must; CI runs the same checks.

```bash
pnpm run format       # Prettier over the repo (scope: .prettierignore)
pnpm run lint         # ESLint, zero warnings allowed
pnpm run lint:sh      # ShellCheck on every tracked shell script
pnpm run typecheck    # tsc for every TS project (player app needs ./cb.sh first)
pnpm run check        # all of the above, as CI runs them
```

Typechecking isn't in the hook because the player app depends on built game
factories and WASM.


# Running from tarball or zipfile

This guide covers building and running the two production artifacts:

1. **Player app** — fully static HTML/JS/CSS/WASM served from any web server.
2. **Hub** — Express + WebSocket service that provides the hub UI (iframe)
  and relays game messages between peers.

For architecture details, see [FRONTEND_ARCHITECTURE.md](FRONTEND_ARCHITECTURE.md).
For the Rust test suite, see [DEBUGGING_GUIDE.md](DEBUGGING_GUIDE.md).

## Building Tarballs

`tools/build-deploy.sh` runs all build steps below and packages the results:

```bash
./tools/build-deploy.sh
```

This produces four files in subdirectories (tgz and zip of each artifact):

- `deploy_player_app/chia-gaming-YYYYMMDD-HASH.tgz` / `.zip` — player app
- `deploy_hub/chia-gaming-hub-YYYYMMDD-HASH.tgz` / `.zip` — hub frontend + service

Both formats have identical contents, ready to extract onto their respective
servers.

For a release build, pass the semantic version from the GitHub tag:

```bash
./tools/build-deploy.sh --release-version=0.4.0-beta.1
```

This produces `chia-gaming-0.4.0-beta.1.*` and
`chia-gaming-hub-0.4.0-beta.1.*`. The tag is the product release version; the
workspace package versions are not separate player, hub, or desktop releases.

### Verifying archives

After building, run the deploy archive test to confirm both tgz and zip
formats extract correctly, contain a complete staged tree, and serve over HTTP:

```bash
./tools/test-deploy-archives.sh
```

With an ad hoc platform-tagged build:

```bash
./tools/test-deploy-archives.sh --platform=linux
```

For a release-versioned build:

```bash
./tools/test-deploy-archives.sh --release-version=0.4.0-beta.1
```

The test extracts each archive, runs `verify-stage.mjs`, floor-checks required
bundle files (WASM, clsp hex, images, service.js, etc.), compares tgz vs zip
trees for parity, and smoke-tests HTTP serving via `static-server.js` (player)
and `service.js` (hub). CI runs this automatically in the Linux release job,
which publishes the platform-neutral player and hub archives.

## Publishing a release

One GitHub tag owns every product artifact. The release workflow checks out the
commit behind that tag for every build and test, including manual dispatches
from a newer workflow revision. It records both the application commit and the
workflow commit in `RELEASE-SOURCE.txt` and the per-platform source records.

1. Merge the release candidate to `main` and wait for required checks.
2. Create and push an annotated semantic-version tag.
3. Pushing the tag starts the release workflow. Its Linux, frontend, macOS test,
   and desktop jobs run in parallel. The workflow builds and checks:
   - player `.tgz` and `.zip`
   - hub `.tgz` and `.zip`
   - universal macOS `.dmg` and `.zip`
   - Windows x64 NSIS `.exe`
   - Linux x64 `.AppImage` and `.deb`
   - SHA-256 checksum files
4. After every required job succeeds, the workflow verifies the complete asset
   set and source revisions, creates a draft GitHub Release with all assets,
   then publishes it as a regular GitHub release. This includes beta tags
   such as `0.4.0-beta.3`. It will not overwrite assets on an existing release.
5. The release workflow deploys the already prepared player archive to
   https://Chia-Network.github.io/chia-gaming/. Each published release
   becomes the default player. Pages keeps the versioned assets
   from up to three previous published releases with player archives, so
   already-open tabs can keep fetching their original build. No hub or Node
   server is started.
6. Confirm every asset uses the tag version and smoke-test the native packages
   on clean target systems.

Before the first Pages deployment, select **GitHub Actions** in repository
**Settings → Pages → Build and deployment**. The `github-pages` environment
must allow deployments from release tags and `main` for manual rebuilds. Cloud
Wallet OAuth client settings
must allow `https://chia-network.github.io/chia-gaming/player/oauth/callback`.
The player archive can also be served at any directory URL ending in `/`;
its assets and OAuth callback resolve within that installation.

For a hub installed under a directory, include that directory in its public
`--self` URL, for example:

```bash
node service.js --self https://example.com/hubs/beta/ --dir .
```

The hub mounts its HTML, favicon, metadata, assets, and both WebSocket endpoints
under `/hubs/beta/`. Enter that full URL in the player's hub picker. A reverse
proxy must forward the prefix unchanged, including WebSocket upgrades. If
`--redirect-html-to` is used, give the full player installation URL, including
its directory. Both archives work at the domain root as well.

There is no separate publish-release script: pushing a version tag triggers the
release workflow. `tools/build-deploy.sh` builds
the archives locally; `tools/stage-production.sh` extracts them for local
testing, and `tools/run-production.sh` starts local player and hub servers.
The Pages root serves the project landing page from `project-page/index.html`; the
production player app is hosted at `player/`. `tools/build-pages.sh <player.tgz>
<empty-output-directory> [release-url]` assembles both. The release workflow passes
the published release URL so the landing page links to the exact build. Local
previews default to the releases list.
Neither local staging nor running servers is required for Pages publication.

To test the production build under directories on another machine:

```bash
./tools/stage-production.sh
HOST=0.0.0.0 PUBLIC_HOST=192.168.1.50 \
  PLAYER_PATH=/gaming/player/ HUB_PATH=/gaming/hub/ \
  ./tools/run-production.sh
```

Replace `192.168.1.50` with the server's reachable hostname or IP. This serves
the player at `http://192.168.1.50:3002/gaming/player/` and the hub at
`http://192.168.1.50:3003/gaming/hub/`. The separate ports preserve separate
origins. Enter the printed hub URL in the player. `GAME_PORT` and `HUB_PORT`
remain configurable. Both paths default to `/`; `PUBLIC_HOST` defaults to
`HOST`. Mounts are chosen when starting the servers and require no rebuild.


Apple and Windows signing are automatic when their complete credential sets are
available. Complete Apple credentials produce Developer ID signed, notarized,
and stapled macOS installers. Complete Azure credentials in the
`windows-code-signing` environment sign and verify Windows executables. No
credentials deliberately produces unsigned installers, while a partial
credential set fails the workflow. When unsigned installers are published,
state that prominently in the release notes: macOS Gatekeeper and Windows
SmartScreen will warn users.

For example:

```bash
git tag -a 0.4.0-beta.1 -m "Beta 0.4.0-beta.1"
git push origin 0.4.0-beta.1
```

To rebuild a historical tag with a corrected workflow on `main`, use a tag that
does not already have a GitHub Release:

```bash
gh workflow run release.yml \
  --ref main \
  -f release_tag=0.4.0-beta.1
```

The application still comes from the tag; the workflow comes from `main`, and
both commits are recorded. If a draft remains after a failed publish, inspect
and delete that draft before rerunning. Once a release is public, publish a new
version for changed installers instead of replacing its assets. If Pages
deployment fails after release publication, rerun the failed deployment job;
the verified release assets remain public.

# Build Details

## Building in CI

The CI workflow [.github/workflows/frontend.yml](.github/workflows/frontend.yml) is the
canonical reference for the full build sequence.

CI installs wasm-pack and grcov as pinned prebuilt binaries with
`tools/install-ci-tool.sh` (checksums live there; bump them with the version),
and the GitHub-hosted Rust jobs cache cargo's registry and target directories
with `.github/actions/rust-cache-restore`, a small wrapper around GitHub's
first-party `actions/cache` (no third-party caching action). Caches are saved
from `main` pushes, which pull requests restore from, so a PR's Rust builds
start warm. `chia_gaming` and the `wasm` crate always rebuild. Compiled Rue
outputs are cached by `.github/actions/rue-outputs-restore`, keyed on every
`build.rs` input; tracked files in those directories always come from the
checkout.

Release rebuilds (`release.yml`, which may build an older tag) skip both caches
and build from scratch. They run `install-ci-tool.sh` and
`ci-load-wasm-tests.sh` from the workflow's own commit (checked out to
`.ci-helpers/`), since an older tag may predate them.


## Building Locally

Run commands from the repo root unless noted.

### 1. Puzzles

```bash
./tools/build-rue.sh
```

This is the sole entry point for compiling the puzzles, which are a Rue
project (`Rue.toml`, with its sources in `puzzles/`). Each program is listed
in `RUE_PROGRAMS` in `build.rs`, or is a game package's factory, factory
probe, or validator, and is written as `.clvm.bin`, `.hex`, and
`.debug.clvm.bin` outputs. Those paths are under `clsp/` and `games/`, where
the Chialisp programs they replaced were written, so the runtime and
deployment scripts load them unchanged. Any Rue error or warning fails the
build. For each game it also curries any factory arguments,
runs the build-only probe, records the protocol ID, and emits one prepared
runtime factory. It content-hashes the sources, compiler inputs, and generated
outputs, rebuilding only when an input changes or an output is missing or
modified. The script sets `RUE_COMPILE` to trigger puzzle compilation in Cargo.
Ordinary Cargo commands do not compile the puzzles. The WASM module loads
prepared factories and core runtime programs over HTTP.
The gitignored `games/package_manifest.json` caches the generated protocol IDs
for subsequent Rust builds; it is build output, not a hand-edited catalog.

### 2. WASM (browser target)

```bash
(cd wasm && wasm-pack build --out-dir=../front-end/dist --release --target=web)
```

For development, substitute `--dev` for `--release` (faster builds, larger
output). The `rebuild-wasm.sh` script does this with the macOS workaround
applied.

### 3. Player app (frontend JS/CSS)

```bash
pnpm install --frozen-lockfile
pnpm --filter chia-gaming-fe run build
```

Outputs `dist/js/index-rollup.js` and `dist/css/index.css` for production.
Pass `--dev` to include the local hub shortcut and simulator wallet. That
build writes to `dist/demo/`, which is what `run-local-demo.sh` serves.
`tools/stage-production.sh` and the release workflows use the production
bundle.

### 4. Hub frontend

```bash
pnpm --filter chia-gaming-hub-frontend run build
```

Outputs `hub/hub-frontend/public/index.js` and
`hub/hub-frontend/dist/css/index.css`.

### 5. Hub service

```bash
pnpm --filter chia-gaming-hub-service run build
```

Outputs `hub/hub-service/dist/index-rollup.cjs`.

### 6. Simulator (development only)

```bash
cargo build --features sim-server --bin chia-gaming-sim
```

Binary at `target/debug/chia-gaming-sim`. Listens on port 5800, serving
`/health` over HTTP and the simulator API over WebSocket at `/ws`.

## Staging (Asset Layout)

Both apps use a nonce-based directory layout for cache-busting. The nonce is
a millisecond timestamp. `run-local-demo.sh` assembles these by copying
built assets into `app/NONCE/` (same layout production tarballs use).

### Player app

```
index.html              ← front-end/public/index.html
static-server.js        ← static-server.js
build-meta.json         ← {"basePath":"/app/NONCE/"}
app/
  NONCE/
    favicon.svg         ← front-end/public/favicon.svg
    index.js            ← front-end/dist/demo/index.js
    index.css           ← front-end/dist/demo/index.css
    chia_gaming_wasm.js ← front-end/dist/chia_gaming_wasm.js
    chia_gaming_wasm_bg.wasm ← front-end/dist/chia_gaming_wasm_bg.wasm
    clsp/               ← clsp/ directory (compiled .hex files)
    images/             ← front-end/public/images/ (if present)
```

### Hub

```
index.html              ← hub/hub-frontend/public/index.html
build-meta.json         ← {"basePath":"/app/NONCE/"}
service.js              ← hub/hub-service/dist/index-rollup.cjs
app/
  NONCE/
    favicon.svg         ← front-end/public/favicon.svg
    index.js            ← hub/hub-frontend/public/index.js
    index.css           ← hub/hub-frontend/dist/css/index.css
```

## Running the Services

### Running from Checkout

Run from a repo checkout. See [Quick Start](#quick-start) for the full local
stack (`./run-local-demo.sh` starts the player app, hub, and simulator).

#### Player app

```bash
node static-server.js front-end/serve 3002
```

Open `http://localhost:3002`. `static-server.js` is a
zero-dependency Node server that sets correct MIME types (including `.wasm`)
and cache headers. Do not use `python3 -m http.server` — it does not
reliably serve `.wasm` with the correct MIME type.

To smoke-test a production tarball locally (after `./tools/build-deploy.sh`):

```bash
mkdir chia-gaming-player
tar -xzf deploy_player_app/chia-gaming-YYYYMMDD-HASH.tgz -C chia-gaming-player
# unzip deploy_player_app/chia-gaming-YYYYMMDD-HASH.zip -d chia-gaming-player

cd chia-gaming-player
node static-server.js . 3002
```

The `.` argument is the extracted root (the directory that contains
`index.html`, `build-meta.json`, and `app/`). Production tarballs include
`static-server.js` for this purpose.

#### Hub

```bash
PORT=3003 node hub/hub-service/dist/index-rollup.cjs \
  --self 'http://localhost:3003' \
  --dir hub/hub-frontend/serve
```

| Flag / env                   | Required | Purpose                                                                                                |
| ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `--self`                     | yes      | Public HTTP URL of this hub, including its directory mount                                     |
| `--dir`                      | yes      | Root directory to serve static hub files from                                                          |
| `--verbose`                  | no       | Verbose logging                                                                                        |
| `PORT`                       | no       | Listen port (default `5801`; the local demo overrides it with `HUB_PORT`)                              |
| `HUB_MAX_TOTAL_CONNECTIONS`  | no       | Maximum combined hub and game WebSocket connections (default `2000`)                                   |
| `HUB_MAX_CONNECTIONS_PER_IP` | no       | Maximum combined WebSocket connections per client IP (default `8`)                                     |
| `HUB_MAX_PLAYERS`            | no       | Maximum players concurrently present in the hub roster (default `1000`)                                |
| `HUB_MAX_RETAINED_SESSIONS`  | no       | Maximum active and reconnectable session identities retained in memory (default `10000`)                |
| `HUB_RETAINED_SESSION_TTL_MS` | no      | Lifetime after the identity loses its final lobby/game presence (default `86400000`)                     |
| `HUB_RATE_WINDOW_MS`         | no       | Window used by both per-connection message and byte budgets (default `10000`)                           |
| `HUB_MAX_CONNECTION_ATTEMPTS_PER_WINDOW` | no | Maximum WebSocket upgrade attempts per client IP per rate window (default `100`)                 |
| `HUB_MAX_MESSAGES_PER_WINDOW` | no      | Maximum control-channel messages per connection per window (default `100`)                              |
| `HUB_MAX_BYTES_PER_WINDOW`   | no       | Maximum control-channel bytes per connection per window (default `1000000`)                             |
| `HUB_CONTROL_MAX_WS_PAYLOAD_BYTES` | no | Hub-control JSON transport ceiling enforced during WebSocket reassembly (default `65536`)               |
| `GAME_MAX_WS_PAYLOAD_BYTES`  | no       | Game-relay transport ceiling enforced during WebSocket reassembly (default `11534336`)                   |
| `GAME_MAX_MESSAGES_PER_WINDOW` | no     | Maximum game-relay messages per connection per window (default `1000`)                                  |
| `GAME_MAX_BYTES_PER_WINDOW`  | no       | Maximum game-relay bytes per connection per window (default `11534336`)                                 |
| `GAME_MAX_OUTBOUND_BYTES_PER_CONNECTION` | no | Maximum encoded game bytes queued to one WebSocket (default `23068672`)                         |
| `GAME_MAX_TOTAL_OUTBOUND_BYTES` | no    | Maximum encoded game bytes queued across all WebSockets (default `268435456`)                            |
| `GAME_MAX_RECENT_CORRESPONDENTS` | no  | Maximum recent relay correspondents retained per hub session (default `16`)                              |
| `GAME_RECENT_CORRESPONDENT_TTL_MS` | no | Sliding lifetime for recent-correspondent reconnect hints (default `1800000`)                            |
| `HUB_TRUST_PROXY`            | no       | Set to `1` only when direct access is blocked and a trusted proxy sets `X-Forwarded-For` (default `0`) |

#### Simulator

```bash
./target/debug/chia-gaming-sim
```

Port 5800 serves both `GET|POST /health` and `GET /ws`. Built by
`cargo build --features sim-server --bin chia-gaming-sim`. The simulator is
not included in production tarballs.

### Running from tarball or zipfile

#### Player app

No server-side logic required. Extract the player app tarball/zip onto your
static host and serve the staging directory with nginx, Caddy, S3 +
CloudFront, or any static file server:

```bash
mkdir -p /var/www/chia-gaming-player
tar -xzf chia-gaming-YYYYMMDD-HASH.tgz -C /var/www/chia-gaming-player
# or, unzip chia-gaming-YYYYMMDD-HASH.zip -d /var/www/chia-gaming-player
cd /var/www/chia-gaming-player
caddy file-server --listen :3002
```

See [Staging (Asset Layout)](#staging-asset-layout) for the directory
structure. Apply the caching and origin rules below.

#### Hub

Extract the hub tarball, then run the bundled service:

```bash
PORT=443 node service.js \
  --self 'https://hub.example.com' \
  --dir .
```

Set `--self` to the hub's public URL. The same `--dir`, `--self`,
`--verbose`, and `PORT` flags apply as when running from checkout (see table above).

#### Production notes

- **Separate origins.** The player app and hub must be served from
different origins. The hub loads inside an iframe from the hub's
origin; same-origin would break the security boundary.
- **Asset co-location.** WASM files and `.clvm.bin` puzzle artifacts must be
under the same `basePath` as `index.js`. The player app prefetches the
WASM module and binary game/factory presets at page
load — not when a session is accepted — via relative paths under
`basePath`.
- **`--self` must match the public URL.** Its path mounts the hub HTTP and
WebSocket endpoints. Proxies must preserve that path when forwarding requests.
- **Connection limits.** Tune `HUB_MAX_TOTAL_CONNECTIONS` and
`HUB_MAX_CONNECTIONS_PER_IP` for the deployment. When the hub is reachable only
through a trusted reverse proxy, set `HUB_TRUST_PROXY=1` and configure the proxy
to replace `X-Forwarded-For` with the connecting client's address. Never enable
this setting while clients can connect directly, because they could spoof the
header and bypass the per-IP limit.
- **WebSocket rate limits.** Each connection has message and cumulative byte
budgets over `HUB_RATE_WINDOW_MS`. The `HUB_MAX_*_PER_WINDOW` variables apply to
the control channel, while `GAME_MAX_*_PER_WINDOW` apply to the game relay.
Exceeding either budget closes the connection with WebSocket code `4008` and
reason `rate_limited`. Tune these limits together so the byte budget permits the
largest valid frame expected by the deployment.
- **Outbound relay backpressure.** The hub rejects a relay with
  `delivery_failure` before either its destination queue exceeds
  `GAME_MAX_OUTBOUND_BYTES_PER_CONNECTION` or aggregate outstanding sends
  exceed `GAME_MAX_TOTAL_OUTBOUND_BYTES`. Keep the per-connection limit above
  the largest encoded relay frame.
- **Caching rules.** The root URLs `index.html` and `build-meta.json`
stay stable across rebuilds; each deploy mints a new
`/app/<nonce>/` tree. Configure your production web server (nginx,
Caddy, CloudFront, etc.) with these headers. The dev servers
(`static-server.js` and the hub service) already apply them
automatically.
  - `build-meta.json`: `**Cache-Control: no-store**` (must always be
  fresh so the app picks up new nonces).
  - `index.html`: `**Cache-Control: no-cache**` (revalidate; entry shell
  must pick up the new `basePath`).
  - Everything under `/app/`: `**Cache-Control: public, max-age=31536000, immutable**`
  (content-addressed by nonce within a deploy; repeat visits hit cache).
- **No simulator.** In production there is no simulator. Players connect
their Chia wallet via WalletConnect and play against real XCH.
- **CI artifacts.** The
[frontend workflow](.github/workflows/frontend.yml) produces two
downloadable artifacts on each build:
  - `chia-gaming-frontend` — player app files (`dist/`, `public/`, `clsp/`)
  - `chia-gaming-hub` — hub frontend files (`public/`, `dist/css/`) and
  the hub service (`service.js`, a copy of `index-rollup.cjs`)

## Troubleshooting

### `ERR_PNPM_IGNORED_BUILDS`

During `pnpm install` you may see:

```
[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @parcel/watcher@2.5.6, esbuild@0.25.11

Run "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.
```

This is harmless. pnpm 10+ requires explicit approval for dependency
install scripts. The affected packages (`@parcel/watcher`, `esbuild`) ship
pre-built native binaries as fallbacks, so the builds complete and the
tarballs are correct without running those scripts. You can silence the
warning by running `pnpm approve-builds` once in the relevant directory
(`front-end/` or `hub/`) and committing the updated
`.pnpm-approve-builds` file.
