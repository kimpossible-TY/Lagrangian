= Lagrangian development guide

This repository owns the native Lagrangian app, project profiles, preview lifecycle, packaging, and documentation. Compilation and preview rendering are supplied by the maintained tinymist engine or a compatible external executable.

= Layout

- `apps/macos/sources.json`: one source list for native app packaging and tests.
- `apps/macos/`: profile models, settings, project/service control, engine launch, CLI and AppKit composition in separate files.
- `apps/macos/tail-hosting.patch`: optional lifecycle adapter for Tail Hosting.
- `scripts/flow-app.py`: staged app builds, signing, installation, rollback, and migration.
- `tests/flow-app/`: app and packaging tests.
- `assets/branding/`: app branding.
- `docs/tinymist/`: canonical Typst sources.
- `openspec/changes/rename-product-lagrangian/`: current product identity and migration work.
- `crates/`: engine implementations and supporting libraries.
- `tools/reader-common/`: renderer-independent feature policy and state.
- `tools/typst-preview-frontend/` and `tools/typst-dom/`: paged reader adapters and document rendering.
- `tools/flow-reader/flow_reader/`: HTML Reader compiler, document, rendering, services and HTTP packages.
- `tools/flow-reader/web/features/` and `web/rendering/`: HTML Reader feature adapters and semantic rendering.
- `editors/`: editor integrations and tooling.

= Reader architecture

Read #link("reader-architecture.typ")[the reader architecture source map] and scoped `AGENTS.md` files before adding reader features. Shared feature policy depends on explicit renderer operations; DOM positions, page coordinates and transport remain with their concrete adapters. The source map also describes compiler and native app ownership.

= Design principles

This guide is the canonical design policy for contributors and agents. Root
`AGENTS.md` provides the working entrypoint; scoped instructions add local
ownership, contracts and verification. Keep detailed file ownership in the
architecture source map and behavior requirements in OpenSpec.

Apply OOP through encapsulated responsibilities and state, with composition
preferred over inheritance. Rust traits, Swift protocols, injected functions and
classes are all valid tools; choose the simplest idiomatic implementation.

- *Single responsibility:* keep a policy and its invariants with one owner. UI
  handlers gather inputs and delegate service operations; initialization composes
  controllers. Separate responsibilities that change for different reasons.
- *Open/closed:* extend an existing feature through its supported operations when
  a real variation exists. Do not create speculative plugin layers or empty base
  classes; an existing owner can still be corrected or simplified.
- *Substitution:* implementations of the same contract preserve accepted inputs,
  outputs, errors, effects and lifetime. Cancellation, stale results and disposal
  are part of that contract. Test interchangeable adapters against shared behavior.
- *Interface segregation:* expose only the operations each consumer needs. Model
  unsupported capabilities explicitly instead of requiring dummy methods or
  inventing page coordinates for semantic DOM positions.
- *Dependency inversion:* policy accepts explicit operations for platform,
  transport and storage work. Shared reader policy never imports concrete readers;
  concrete composition wires the dependencies.

Centralize identical policy and mutable-state ownership within the appropriate
boundary. Reuse the existing owner before adding another implementation. Similar
syntax alone does not justify merging distinct behavior. Cross-language systems
share protocol contracts and fixtures rather than an unnecessary universal runtime.

Minimal code means fewer unnecessary states, branches and indirect layers while
remaining readable and testable. Extract an abstraction for an actual repeated
policy or current extension need. Avoid catch-all utility modules and global
service objects. File length, class count and interface count are not measures
of SOLID compliance.

= Engine input

Keep engine executables outside the managed source tree. Packaging chooses `--engine` first, then `FLOW_ENGINE_PATH`, then `~/Applications/Lagrangian.app/Contents/MacOS/flow-engine` (falling back to the former `tinymist-flow.app` while migrating). The build copies and signs the supplied executable; use `--build-engine --jobs 2` to build the engine from this workspace before packaging instead. The engine version and input hash identify the dependency independently of the Lagrangian source commit.

A compatible engine supports document preview, device theme variants, `TINYMIST_PREVIEW_FOCUS_FILE`, `TINYMIST_PREVIEW_CHANGE_FILE`, and `TINYMIST_ALLOWED_ORIGINS`. The CLI probe requires `--follow-system-theme`; retain the current installed Flow engine when preserving these features. A different engine needs compatibility verification before use.

HTML Reader services also require the engine's `source-history` command for
project-owned saved-edit observation. Select this executable separately from
the HTML compiler with `--engine` or `FLOW_ENGINE_PATH`. The common project store
serializes source and renderer metadata updates across processes; HTML-only
sessions do not depend on a running paged preview.

= Build and validate

macOS, the Swift compiler, and Python 3 are required for the app. AppKit and Foundation provide the runtime.

```sh
python3 scripts/flow-app.py build --engine /absolute/path/to/flow-engine \
  --delivery /absolute/path/to/current-verified-delivery --identity <existing-certificate-sha1>
python3 -m unittest discover -s tests/flow-app -v
python3 scripts/flow-app.py verify dist/Lagrangian.app
```

Tests compile the current Swift sources with warnings treated as errors. Test profiles and update-recovery fixtures use temporary directories. Optional packaging and preview integration tests use `FLOW_TEST_ENGINE` to select an external executable.

Build into `dist`; use the installer for an installed app. Keep installed engines independent of build output. Verify actual document delivery after a release installation, then tag confirmed versions as `flow-vX.Y.Z`.

= Engine and preview development

Use Yarn dependencies for frontend work and the workspace Rust toolchain in the
execution environment described under *Remote Rust builds*. With the formatter
already installed, formatting checks can run locally:

```sh
yarn install --frozen-lockfile
node scripts/build.mjs build:preview
cargo fmt --check --all
yarn workspace typst-preview-frontend test run
```

A standalone engine requires explicit current verified `--delivery`; see
#link("native-reader-delivery.typ")[portable preparation]. The old updater sequence
needs no new flag: fetch writes an engine-local run context, and build reauthenticates
that exact run/artifact and reader before consuming its current payload. Missing
payload, stale source, unavailable signing identity or tamper fails before install.
There is no global last-run state or installed/scratch dependency fallback.
Explicit `--management-only` is a nonshipping fixture and fails require-delivery.
Ad-hoc signing requires an explicit `--identity -` or explicit environment setting.

The native engine build uses the locked `flow-release` profile with ThinLTO.
`python3 scripts/flow-app.py build --build-engine --jobs 2` compiles Rust and
requires a macOS build host. The `flow-engine` GitHub Actions workflow is that
host; see *Remote Rust builds*. Running the command on the local Mac requires
an explicit local-build instruction. The app manifest records its target,
profile, Rust flags and any LTO override in addition to engine version and
hashes. On Apple Silicon, use a native ARM Python environment.

= Remote Rust builds

Agent-run Rust compilation requires a Cloud environment explicitly configured
for the `kimpossible-TY/Lagrangian` repository. The former published
`tinymist-flow` environment targeted a deleted repository and is not a valid
source of truth unless it is reconfigured and its checkout is verified. A request
to build or validate Rust authorizes delegating that work to a verified
environment, inspecting its progress and retrieving its results. This policy includes Cargo build, check, test,
Clippy, bench, doc, run and source-based tool installation, and scripts that
invoke Rust compilation, including native engine and browser compiler builders.
Local Rust compilation requires an explicit instruction to build locally for
that run. If Cloud access is unavailable, report the missing connection and keep
the build pending; do not silently fall back to the local Mac.

Use connected task tools to find a matching Cloud build task for Lagrangian.
Reuse it only when idle and safe to update; otherwise start an isolated task in
the verified environment. Where task tools are unavailable, configure a Cloud
environment for the private repository before dispatch. A local task can continue editing
source and delegate just its Rust validation. These instructions guide agents;
they do not redirect a manually entered terminal `cargo build` command.

Before dispatch, identify the requested commit and any uncommitted source that
must be included. Transfer that exact source through an authorized path. Do not
commit or push unrelated changes, discard local changes, or claim that an older
GitHub checkout validates newer local source. The Cloud task must verify its
checkout SHA, preserve Rust toolchain and lockfile requirements, prepare assets
with the saved environment setup, and run the smallest affected checks.

In the prepared Cloud checkout, the basic engine verification is:

```sh
. /workspace/.cloud-tools/env.sh
git rev-parse HEAD
RUSTFLAGS=-Dwarnings cargo build --locked --bin tinymist
RUSTFLAGS=-Dwarnings cargo test --locked -p tinymist-preview --lib
RUSTFLAGS=-Dwarnings cargo test --locked -p tinymist-std --no-default-features --lib
target/debug/tinymist --version
```

Retain dependency and build caches in Cloud. Await the actual job result and
report the checked SHA, commands, exit statuses and test results; submission alone
is not a successful build. Local Git operations, source inspection, preinstalled
formatters, JavaScript checks and prebuilt Typst/typlite tools can still run
locally without rebuilding Rust caches.

The configured Cloud environment produces Linux binaries. On this workstation,
the default remote Linux Rust/WASM build host is the Seoul GCP 16-vCPU Spot VM
(`lagrangian-builder-icn`, `asia-northeast3-b`, 30-minute idle auto-shutdown)
operated through `~/.local/bin/lagrangian-builder`:

```sh
lagrangian-builder rust-check /path/to/worktree
lagrangian-builder wasm-build /path/to/worktree
lagrangian-builder cargo /path/to/worktree -- clippy --locked -p tinymist-preview --lib -- -D warnings
lagrangian-builder status   # or start / stop
```

The CLI starts the VM on demand, incrementally syncs the target worktree into a
per-worktree remote directory with shared Cargo/`sccache`/`mold` caches, and
runs under a remote build lock. `omb-runner` gating automatically invokes
`lagrangian-builder rust-check .` whenever `crates/**`, `Cargo.toml`,
`Cargo.lock`, or `rust-toolchain.toml` change. A Linux build does
not validate or supply a macOS executable. Native macOS artifacts are built by
the `flow-engine` GitHub Actions workflow on an Apple Silicon `macos-latest`
runner. Local app packaging reuses that executable with `--engine`.

`.github/workflows/flow-engine.yml` is the macOS release and delivery GitHub
Actions workflow. It runs on every push to `main` and when someone dispatches it
(`workflow_dispatch`). It does not run on pull requests. A push that only
changes `docs/**`, `openspec/**`, or Markdown does not start the job. Dispatch
it on the same ref that `fetch-engine --branch` will search: a run started
with `--ref main` is a successful run for `--branch main`. Push runs are
included because `fetch-engine` does not filter on the event.

`.github/workflows/linux-rust-check.yml` is an optional `workflow_dispatch`-only
Linux verification workflow targeting the isolated self-hosted Seoul runner
(`runs-on: [self-hosted, linux, x64, gcp-seoul-builder]`). Because this
repository is public, it never triggers on `pull_request` or fork events, and
its VM carries no GCP service account scopes. Start the Spot VM first
(`lagrangian-builder start`) before manually dispatching it via
`gh workflow run linux-rust-check.yml --ref <branch>`.

Before building, the job hashes engine inputs: Rust sources, every
`Cargo.toml` and `Cargo.lock`, `rust-toolchain.toml`, the scripts the workflow
uses to stage assets and build, the preview and localization sources those
scripts embed, other crate and vendor inputs, and the runner OS and
architecture. It looks through the newest successful runs on `main`, and on
the current ref when that ref is not `main`, for a retained artifact with that
hash. The hash is a separate artifact named `flow-engine-input-<hash>`. The
artifact `fetch-engine` downloads stays `flow-engine-darwin-arm64`. It transports `native-delivery-artifact.tar` and
`native-delivery-artifact.json`. The checksum/source/run-bound tar contains
`flow-engine`, `flow-engine.sha256`, `release.json` (including retained
`engineBuild`), and `Lagrangian.app` with exact file/directory modes, internal
relative links and hidden signature files. GitHub v4 zip permission loss applies
only to the two envelope files. Fetch verifies raw tar bytes before bounded
extraction and separately records its authenticated external-engine chmod.

The same run publishes `flow-native-inventory` and, when a prior successful
same-branch inventory is available, `flow-native-delta`. With the matching
prior package cached, the Mac reconstructs and verifies the same raw tar
locally. A cold cache or failed reconstruction selects the full artifact.
Packaging checks the independently published inventory from the same run,
so it can reuse the verified payload and staged Reader.

On a hit, the job reuses only the engine executable, checksum and build
provenance; it does not run Cargo. Both cache paths prepare and verify the
current portable runtime, backend and reader, then build current Swift,
branding and the user-guide PDF. The artifact name and extracted engine/app layout stay stable;
its app and application release binding name the current source HEAD.
Engine build provenance may name an older source E independently of current
application/run head H. The old cached app is discarded.

On a miss, the job checks out full history, installs the locked toolchain and
caches Cargo under `flow-release-aarch64-apple-darwin`. After frontend asset
preparation it runs `python3 scripts/flow-app.py build-engine-input --jobs 2`.
That is the Rust build; the common portable-delivery and fresh-app steps follow
on both hit and miss. The runner is arm64, the profile is locked `flow-release`
with ThinLTO, and warnings are errors. The dispatch jobs default is 2.
Artifacts are retained for 30 days; reuse searches the newest 30 successful
runs on main and the current ref. A later run on that ref cancels an older
in-progress run. The actions:read permission covers retained artifact lookup;
Actions runtime tokens upload artifacts and manage caches. These are workflow
contracts, not evidence that a remote run was executed for this change.

Every successful run also publishes the HTML Reader for that commit. This
happens on an engine cache hit and on a miss. The HTML Reader tree
`tools/flow-reader` is outside the engine hash; this exclusion does not cover
`tools/reader-common`, the paged frontend or embedded `typst-dom` production
sources. Those embedded inputs and specified build scripts, including
`scripts/flow-app.py`, remain engine-hash inputs. The hash owner is unchanged;
an edit limited to `tools/flow-reader/web` still reuses previous engine bytes while rebuilding the current app
inside `flow-engine-darwin-arm64`. The job runs
`python3 scripts/package-reader-bundle.py` before the Cargo steps and, after
the engine artifact is ready, uploads that directory twice:
`reader-bundle-<headSha>` and `flow-reader-bundle`. The directory contains
`reader-bundle.json` and `reader-bundle.tar`. The tar holds the tracked
`tools/flow-reader` and `tools/reader-common` trees, including `web/`,
`install.py`, `manage.py`, and the `web/reader-common` symlink, plus
`scripts/reader_bundle.py`. The manifest records `headSha`, the git mode and
SHA-256 of each file, `archiveSHA256` (the tar bytes), and `bundleChecksum`
(SHA-256 over `headSha` and those file records). Symlinks stay symlinks. The
engine artifact does not gain files.

The minimum supported Rust is `rust-version` in `Cargo.toml`. The workflow
installs `channel` from `rust-toolchain.toml`. Keep them on the same release:
channel `1.92` matches `rust-version = "1.92"`. `yarn check-msrv` used to
compare `rust-version` with the `# check-min-version` toolchain pin in
`ci.yml`. That workflow and script are gone, so compare the two files
directly. This check does not compile Rust.

On the Mac, download one successful run and use that engine with that run's
reader. Pass the same `--run-id` to `fetch-engine` and
`scripts/fetch-reader-bundle.py`. Calling `--branch` on each command separately
can observe two different runs if another success lands between them. A cache
hit can retain older engine-build provenance E; the artifact application
release and reader headSha still name the selected run head H.
`fetch-engine` only downloads, verifies, and prints the engine path. The reader
helper only verifies and prints a staging path. The Mac launchd updater
(outside this repository) does this: it fetches the engine and reader bundle
from the same successful `main` run and installs the reader from that verified
bundle, not from a local checkout.

```sh
gh auth status
run=123456789
engine=$(python3 scripts/flow-app.py fetch-engine --run-id "$run")
reader=$(python3 scripts/fetch-reader-bundle.py --run-id "$run")
python3 "$reader/tools/flow-reader/install.py" \
  --profile <parent-profile> --port <port> --engine "$engine"
```

`fetch-engine` uses `gh run list` for the latest successful `flow-engine.yml`
run on a branch when `--run-id` is omitted. Manual runs are included because
`workflow_dispatch` is recorded on the ref given to `--ref`. The download is
stored in `~/Library/Caches/Lagrangian/engines/<run-id>/`, outside the
repository `target/` directory. By default Python finds the artifact id with
`gh api --paginate --slurp`, obtains a token with `gh auth token`, and requests
the GitHub REST artifact ZIP endpoint with Bearer authorization without
following its redirect. The redirect target must be HTTPS but is not restricted
to a host allowlist. Python uses its default opener for HEAD and bounded Range
GETs to that target without the Authorization header. `FLOW_DOWNLOAD_CONCURRENCY`
defaults to 8, is clamped to 1–16, and invalid values use 8; 1 selects
`gh run download` directly. On OSError, ValueError, URLError, BadZipFile,
CalledProcessError, JSONDecodeError or KeyError, including unsupported range
requests, invalid size or range responses, unsafe ZIPs, and a `gh` too old for
`--slurp`, the downloader cleans the destination, prints one sanitized stderr
diagnostic, and falls back to `gh run download`. The diagnostic redacts the
token and URL queries and fragments. Other exceptions propagate. The destination
is also cleaned before the initial attempt. After either download, `unpack`
still verifies the tar and envelope against repository, run R, head H and SHA
digests. CI uploads the artifact at compression level 6. The command checks
the SHA-256 against `flow-engine.sha256` and `release.json`, clears the macOS quarantine attribute,
probes `--version` and `--follow-system-theme`, and prints the absolute engine
path. Pass that path to `--engine`. The same directory also contains
`release.json` and the ad-hoc signed `Lagrangian.app` from the runner; local
packaging uses the printed `flow-engine` so the installed app keeps the Mac
signing identity.

```sh
run=123456789
engine=$(python3 scripts/flow-app.py fetch-engine --run-id "$run")
reader=$(python3 scripts/fetch-reader-bundle.py --run-id "$run")
# Checkout HEAD must equal this run head; select an existing signing identity.
FLOW_SIGN_IDENTITY=<existing-certificate-sha1> python3 scripts/flow-app.py build --engine "$engine"
python3 scripts/verify-native-reader-app.py dist/Lagrangian.app --require-delivery
```

The reader helper shells out to `gh`, checks that run's head SHA against the
manifest, checks `bundleChecksum`, `archiveSHA256`, and every file, then
unpacks to a staging directory and prints that absolute path. Stdout is only
the path. A mismatch, a missing artifact, or a failed `gh` call exits non-zero,
leaves any previous staging directory in place, and does not modify the
installed reader. The helper does not run `install.py`.

`--head-sha <40-hex-sha>` selects the newest successful `flow-engine.yml` run
for that commit. Passing `--branch` and `--head-sha` together requires that
commit to be one of the newest successful runs on the branch. The default
staging directory on macOS is
`~/Library/Caches/Lagrangian/reader-bundles/<headSha>/`. `--dest` chooses
another directory outside installed application data. An existing `--dest` is
replaced when it is empty or already contains `reader-bundle.json`; any other
non-empty directory is left unchanged and the command exits non-zero.
`install.py` in the staged directory sets `sys.dont_write_bytecode` before it
imports the reader package, reads `reader-bundle.json`, checks the same
checksums, copies the reader trees, checks that copy against the manifest, and
installs release `<headSha>` without a git checkout.

```sh
reader=$(python3 scripts/fetch-reader-bundle.py --branch main)
reader=$(python3 scripts/fetch-reader-bundle.py --head-sha <40-hex-sha>)
```

`gh workflow run` requires this file on the default branch. The `--ref` argument
is the branch `fetch-engine --branch` searches:

```sh
gh workflow run flow-engine.yml --ref main
```

= Documentation

Edit Typst sources, then regenerate the Markdown outputs. The generator uses an external `typlite` executable from PATH or `TYPLITE_BIN`. Prebuilt typlite executables are available from the #link("https://github.com/Myriad-Dreamin/tinymist/releases")[Tinymist releases]. Node.js supports this generator, and Node.js with Yarn is required for preview frontend and editor work.

```sh
node scripts/link-docs.mjs
node scripts/link-docs.mjs --check
typst compile --root . docs/tinymist/flow-app.typ dist/UserGuide.pdf
```

`README.md`, `docs/dev-guide.md`, and `docs/tinymist/flow-app.md` are generated. The web user guide and bundled PDF share `docs/tinymist/flow-app.typ`; edit that source once, then regenerate Markdown and rebuild the app to update its PDF. Images and local links in the Typst sources use source-relative paths; the generator rebases them for each Markdown output. `--readme-only` limits generation or checking to the README.

The #link("../flow-app.md")[web user guide] describes the first preview and reading actions. The #link("../examples/reading-demo.typ")[reading demo] supplies a small, theme-aware document for trying those actions. `docs/tinymist/images/mobile-selection.png` is a screenshot of that demo in the actual preview frontend at a phone-sized touch viewport. Capture it with an isolated preview and focus record when the demo or selection UI changes. App sources compile independently of documentation conversion tools.

= Workflow

Use a branch, pull request and review for Rust/engine code, changes to the Mac's
live state (launchd, app, data migrations) and hard-to-revert work. Small
reversible changes (docs, config, tests, small scripts/workflows) may go directly
to `main`. Otherwise continue on the current branch unless the user requests
another. Only successful `main` runs of `flow-engine.yml` reach the Mac; a branch
build needs `gh workflow run flow-engine.yml --ref <branch>` and is never
installed. Use Conventional
Commits per work item. Read `openspec/config.yaml`, accepted specs and matching
active changes for new features, observable behavior/contract changes and
refactors across responsibility boundaries. Continue matching active work and keep
proposal, design, tasks and spec deltas aligned. Small local fixes and
documentation-only edits can proceed under existing contracts without a new change.

Preserve unrelated changes and upstream notices; record intentionally imported
upstream commits. Keep version/dependency/release edits scoped to actual needs.
PR descriptions list modified features and issue operations without execution logs.
Development tests/builds use isolated profiles and must not install or restart
the user's services. Releases use a clean commit, bundled installation and
verified document delivery before a `flow-vX.Y.Z` tag.

= Validation policy

Keep behavior tests beside their feature owner. Policy tests cover state
transitions and failure recovery; contract tests cover supported inputs, errors,
cancellation, stale responses and disposal; integration tests cover real
compiler/browser/service and installed-layout delivery. Share contract fixtures
only for implementations with the same semantics.

Use code review for responsibility, reuse and abstraction decisions. Automate
objective boundaries with lint, type checks and dependency tests. The existing
`tools/reader-common/tests/architecture.mjs` checks cross-reader imports and runtime
cycles. Do not replace behavioral assertions with source-text or line-count tests.

Commands below run from the repository root. Start with the affected scope and
widen for consumers when shared contracts change:

- Rust: `RUSTFLAGS=-Dwarnings cargo test -p <crate> --locked`,
  crate Clippy and `cargo fmt --check --all`. Public facade changes also compile
  consumers. Broad changes use workspace tests/Clippy; feature combinations use
  `scripts/feature-testing.sh`. Preserve workspace documentation and safety lints.
  Inspect analyzer snapshot diffs before explicitly accepting expected changes.
- JavaScript/TypeScript: `yarn lint` aggregates `lint:vscode` and `lint:readers`.
  Reader lint rejects warnings and separates browser globals from Node globals;
  vendor/generated files are excluded. Existing VS Code rules retain their
  baseline until warnings are separately assessed. Use affected project type checks
  and formatting checks as well.
- Reader boundaries: `yarn test:architecture`. Shared policy changes:
  `yarn test:readers` includes shared/HTML Node tests, Python services, paged
  frontend, DOM tests, and installed-layout tests. Build changes also require
  `yarn build:preview`.
- Python: `yarn test:reader-services` runs the existing service/install suite.
  Reader bundle packaging and fetch verification is
  `python3 -m unittest discover -s tests/flow-app -p test_reader_bundle.py -v`.
  Compiler fixtures need `FLOW_READER_PACKAGES` and optionally `FLOW_READER_TYPST`.
  `yarn test:reader-integration` requires the package directory and rejects all
  skipped tests; use macOS with Neovim and set `TAIL_HOSTING_SOURCE` to the companion
  source checkout for the complete suite. Python lint adoption requires a separate
  baseline assessment.
- Native app: `yarn flow:test` compiles Swift with warnings as errors and exercises
  service recovery, packaging, and isolated `migrate-tail-hosting` / `restore-tail-hosting`
  round-trips for `typst-always-preview`, `typst-reader`, and background-manager
  LaunchAgents (including `--dry-run`, SHA-256 verification, and port-conflict checks).
  Set `FLOW_TEST_ENGINE` for external-engine coverage.
- VS Code: use the scoped instructions for unit, LSP integration and system/web
  bundle checks. Grammar changes use `yarn test:grammar`.
- Documentation: regenerate with `node scripts/link-docs.mjs`, then run
  `yarn docs:check` and compile the changed Typst source.

Local checks use these package scripts. The base reader suite can
report skipped optional compiler/editor fixtures; it does not prove browser or
physical-device coverage. Required integration runs must provision prerequisites
and fail rather than silently skip. Browser fixtures assert their own compiler and
Playwright prerequisites; native terminal and physical-device checks remain
separate. When moving assets, verify imports, build inputs, static routes and the
installed layout, then generate new release artifacts without rewriting immutable
releases.

== Local Reader review checks and duplication pilot

Run the existing lint and dependency-boundary checks from the repository root.
With frontend dependencies already installed, npm can run these package scripts
without a global Yarn executable:

```sh
npm run lint:readers
npm run test:architecture
```

For an advisory duplication report, use the installed jscpd 5.4.3 binary (for
example from Homebrew). This command does not install packages or modify source:

```sh
jscpd --version
npm run report:duplicates
```

`.jscpd.json` limits the pilot to Reader JavaScript, TypeScript and Python.
It compares JS and TS together, ignores whitespace and comments, and reports
matches of at least 10 lines and 80 tokens. Tests, fixtures, declarations,
vendor and generated output are excluded. Swift and Rust are not covered.
Only token matching runs: no semantic model download, remote embeddings or
source transmission to a jscpd service.

JSON, HTML and Markdown reports are written to `dist/reports/jscpd`. Duplicate
matches do not fail the command: no percentage or new-clone threshold is
enforced. Tool errors and an empty scan still return a failure so they cannot
be mistaken for a clean baseline. Run the report separately from required
checks; this pilot adds no CI workflow, hook or merge gate.

Review the reports for shared policy or invariants before extracting code.
Similar syntax alone is not a reason to merge distinct behavior. The report
is a review aid, not proof of sound architecture or a request to refactor.

Report checks actually run and skipped coverage. Do not broaden testing after
relevant checks pass unless the change or new evidence warrants it.
