# Lagrangian contributor entrypoint

This repository maintains the native Flow app, tinymist engine, Typst readers and editor integrations. Preserve upstream crate/protocol identifiers and license notices.

## Before editing

1. Read [the development guide](docs/dev-guide.md), then the nearest scoped `AGENTS.md` and affected implementation/tests.
2. Identify the existing feature owner. For reader, compiler or app ownership, consult [the architecture source map](docs/tinymist/dev/reader-architecture.typ).
3. Check `openspec/config.yaml`, relevant accepted specs in `openspec/specs/` and matching active changes in `openspec/changes/` before changing behavior or responsibility boundaries.

## Design essentials

Follow the development guide's design principles: encapsulate responsibility and state, prefer composition, preserve substitutable contracts, keep interfaces focused, and inject concrete operations into policy. Use idiomatic traits, protocols, functions or classes for the language.

Keep identical policy and invariants with one owner. Reuse existing implementations; introduce abstractions for actual shared behavior or current extension needs. Minimize unnecessary state, branches and indirection while retaining clarity and testability.

## Working rules

- Branching: use a branch + PR + review for Rust/engine code, changes to the Mac's live state (launchd, app, data migrations) and hard-to-revert work; small reversible changes (docs, config, tests, small scripts/workflows) may go directly to `main`. Otherwise continue on the current branch.
- Follow [remote Rust builds](docs/dev-guide.md#remote-rust-builds) for Rust compilation, checks, tests and Clippy. Use the configured Seoul GCP remote builder (`lagrangian-builder rust-check <worktree>` / `wasm-build <worktree>` / `cargo <worktree> -- ...`, automatically enforced by `omb-runner` gating for Rust paths) or a Cloud environment verified against the `kimpossible-TY/Lagrangian` checkout; local Rust compilation requires an explicit instruction to build locally for that run.
- Preserve unrelated user changes. Keep edits scoped and avoid dependency pins, version metadata and release files unless required.
- Edit canonical sources. Regenerate files marked as generated, including Markdown via `node scripts/link-docs.mjs` and `tinymist.lock` artifacts via their owning generator.
- Use OpenSpec for new features, observable behavior/contract changes and refactors that move responsibility across boundaries. Small local fixes and documentation-only edits may skip a new change when existing contracts suffice. Continue a matching active change and keep its proposal, design, tasks and deltas aligned; archives are prior art.
- When moving files, update consumers, build inputs, static allow-lists and packaging inputs; regenerate new release artifacts and verify installed-layout delivery. Existing immutable releases remain immutable.
- Run the smallest meaningful checks listed by the development guide and scoped instructions; widen for affected consumers. Keep changed code warning-free and review snapshot diffs before accepting them.
- Summarize behavior, verification and any unverified coverage. Development tests/builds use isolated data and must not install or restart the user's services.
- Use Conventional Commits per work item. PR content lists modified features and issue operations; omit execution logs. Record intentionally imported upstream commits.

## CI/CD (how changes reach the Mac)

Never compile the engine locally to "check" or "deploy" a change; the pipeline builds it.

1. A push or merge to `main` triggers `.github/workflows/flow-engine.yml` on a macOS runner (`docs/**`, `openspec/**` and `*.md` are ignored). Newer pushes cancel older in-progress runs.
2. The workflow hashes the engine inputs via `scripts/engine-input-hash.py`. That script excludes the `tools/flow-reader` subtree; embedded reader-common, paged frontend, DOM production sources and specified build scripts remain engine-hash inputs. On a hit it reuses only `flow-engine`, `flow-engine.sha256`, and `release.json` containing retained engine build provenance, without running Cargo; on a miss it builds the engine. Both paths stage the current reader, backend and portable runtime, compile current Swift/resources, and produce a new current-source app and permission-preserving tar under the stable `flow-engine-darwin-arm64` artifact name. Both paths also upload `reader-bundle-<headSha>` and the stable name `flow-reader-bundle`: the tracked `tools/flow-reader` tree (`web/`, `install.py`, `manage.py`), `tools/reader-common`, the verifier, and `reader-bundle.json` (`headSha`, per-file SHA-256, `bundleChecksum`). A web-only reader change stays an engine cache hit and still publishes a new reader bundle.
3. On the MacBook, launchd job `dev.lagrangian.engine-autoupdate` watches in-progress CI runs on `main` and installs the newest successful run on completion, then fetches, packages and installs `Lagrangian.app`, restarts the background app and refreshes the reader engine. It writes per-stage status to `~/Library/Application Support/Lagrangian/pipeline-status.json` (shown in Tail_dashboard) and logs to `~/Library/Logs/lagrangian-engine-autoupdate.log`. `python3 scripts/fetch-reader-bundle.py --run-id <id>` (the same id passed to `fetch-engine`) verifies `headSha` and every checksum, unpacks a staging directory, and prints that path. It exits non-zero on mismatch and does not modify the installed reader. The updater in `scripts/mac/` passes the same run id to both, then runs the reader refresh with `READER_SRC` set to that staging directory, so the installed reader comes from the verified bundle of the same run as the engine, not from a local checkout. It installs only successful runs on `main`; branch runs are never installed.
4. Agents must not install, restart or replace the user's app, reader or launchd jobs by hand; to verify a change, push it to `main` and watch the run. Pull requests and branch pushes do not start `flow-engine.yml`; for a branch build run `gh workflow run flow-engine.yml --ref <branch>` and watch that run (branch runs are never installed). Engine/Rust verification before merge follows [remote Rust builds](docs/dev-guide.md#remote-rust-builds).

## Maintaining instructions

The development guide's Typst source owns shared design and validation policy. Scoped `AGENTS.md` files contain local reading links, ownership, contracts and verification only. Add a scoped file when a real responsibility boundary needs distinct guidance; keep general rules in one place.
