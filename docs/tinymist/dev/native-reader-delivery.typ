#set page(paper: "a4", margin: 16mm)
#set text(size: 9pt)

= Native reader delivery — NA13 and NA14

Engine reuse and app production have independent lifetimes. Both cache paths
build current Swift, branding, backend, reader-common and computation payloads.
The retained artifact contributes only `flow-engine`, its checksum and engine
provenance. Its old app is discarded. The engine input hash and root locks are
unchanged by this change; the existing hash policy still includes packaging code.
Local cache fixtures model this boundary; they are not remote CI execution.

Labels: `H` is the exact candidate checkout HEAD, `R` is a `flow-engine.yml`
run id, and `E` is retained engine build/version provenance. NA13 and NA14 are
the delivery work-item labels used by
#link("../../../openspec/changes/deliver-native-reader-app/tasks.md")[the delivery tasks]
and #link("native-reader-app-verification.typ")[the verification guide]
(C/NA12 and D/NA13 are defined there).

== Explicit preparation and staging

All paths below are explicit isolated build inputs. Preparation can fetch pinned
official distributions and SRI-authenticated registry archives; verification and
consumption have no acquisition fallback.

```sh
python3 scripts/stage-native-reader-delivery.py acquire \
  --backend . --output <isolated-dependencies>
node scripts/prepare-native-reader-runtime.mjs \
  --runtime-source <complete-packages> --helper <current-helper.mjs> \
  --node <official-node> --output <runtime> --identity -
python3 scripts/package-reader-bundle.py --head-sha <current-commit> \
  --worktree --output <reader-artifact>
python3 scripts/stage-native-reader-delivery.py unpack-reader \
  --bundle <reader-artifact> --output <current-reader>
python3 scripts/stage-native-reader-delivery.py binding \
  --backend . --engine <prebuilt-engine> --runtime-source <runtime> \
  --helper <current-helper.mjs> --reader-bundle <current-reader> \
  --output <input-binding.json>
python3 scripts/stage-native-reader-delivery.py stage \
  --manifest <input-binding.json> --backend . --engine <prebuilt-engine> \
  --runtime-source <runtime> --helper <current-helper.mjs> \
  --reader-bundle <current-reader> --python-archive <official-python.pkg> \
  --compiler <official-typst> --typst-packages <official-package-archives> \
  --certifi-wheel <official-certifi-wheel> --output <delivery> --identity -
python3 scripts/stage-native-reader-delivery.py verify \
  --output <delivery> --manifest <input-binding.json>
python3 scripts/flow-app.py build --engine <prebuilt-engine> \
  --delivery <delivery> --identity - --output <isolated>/Lagrangian.app
python3 scripts/verify-native-reader-app.py <isolated>/Lagrangian.app \
  --require-delivery --binding <input-binding.json> \
  --source-revision <current-commit>
```

`<delivery>` must be outside the backend checkout, `<runtime>`, and `<current-reader>` (stage rejects overlap).

`acquire` reports the inputs it materialized, and the local workflow consumes
them by name: `node` is the executable used for preparation and passed as
`--node`; `runtimeSource` is `--runtime-source` for
#link("../../../scripts/prepare-native-reader-runtime.mjs")[`prepare-native-reader-runtime.mjs`];
the prepared `--output <runtime>` is then both `binding` and `stage`
`--runtime-source`; `pythonArchive` is `stage --python-archive`; `compiler` is
`stage --compiler`; the archives fetched under
`<isolated-dependencies>/compiler/packages` are `stage --typst-packages`; and
`certifiWheel` is `stage --certifi-wheel`. The stager resolves each pinned Typst
archive by filename in that package directory.

Four inputs are not produced by `acquire`: the prebuilt `flow-engine` input
(from the engine build or CI artifact), the current helper source, the packaged
reader artifact and its unpacked tree. `<current-helper.mjs>` is the checkout's
#link("../../../tools/flow-reader/native/math_layout.mjs")[`math_layout.mjs`];
`stage` rejects a different helper digest. `<reader-artifact>` is the output of
#link("../../../scripts/package-reader-bundle.py")[`package-reader-bundle.py`]
(`reader_bundle.py` owns packaging), `<current-reader>` is the verified
`unpack-reader` materialization, and `binding` writes `<input-binding.json>`,
which is `stage --manifest`. The authoritative mapping is the workflow's
#link("../../../.github/workflows/flow-engine.yml")[`flow-engine.yml`] invocation
plus #link("../../../scripts/stage-native-reader-delivery.py")[`stage-native-reader-delivery.py`]
(`acquire`, `binding` and `stage` argument parsers and returned paths);
#link("native-reader-runtime.typ")[the runtime contract] owns the prepared
runtime layout.

Use `--help` and each subcommand's `--help` for the authoritative parser. Runtime
preparation signs its copied Node before computing the runtime inventory. Backend
staging rewrites only copied Python framework load references, signs internal
Mach-O images and nested bundles, then writes the delivery inventory. App
packaging signs its copied engine, binds delivery and post-sign engine hashes in
`release.json`, and seals the outer app last. Ad-hoc identity is not a persistent
certificate. No engine is compiled by these local commands.

The inventory binds file bytes, executable modes and internal symlinks. Input
binding includes current source revision and source hashes, engine input,
reader-bundle checksum, helper and runtime manifest. Stale sources, helper,
release/sidecar pairs, path escapes, missing dependencies and signed-byte drift
fail nonzero. Candidates are verified before atomic publication; a failed
candidate leaves a previously valid stage intact.

== Backend and default composition

The app-relative `Contents/Resources/native-reader` tree supplies the complete
reader and reader-common trees, manager/server entrypoints, console CPython with
its backend standard library, official Typst compiler, portable Node and MathJax. Hash-pinned official tiptoe and oxifmt archives
supply the bundled overlay packages' transitive Typst imports in an immutable
app-relative package cache. Missing delivered packages fail inventory checks.
Optional Tk/IDLE GUI modules and the x86-only Python launcher are explicitly
excluded alongside development headers/object files; they are not backend dependencies. Original Python/Typst licenses and
all delivered third-party notices remain in the payload. The official Python installer's original license/readme and pinned certifi
CA data/license are preserved. The private interpreter uses that verified
process-local CA file; system/user Keychains are not modified. Loading CA data
is tested offline and does not prove a live provider/account exchange.
The original signed
Python installer and acquisition evidence remain isolated build inputs.

At startup, Swift synchronously verifies the outer app seal, release/manifest
digest binding and entrypoint paths before app.run(). Manager operations run
in a detached task. The bundled Python launcher and shared child each verify
the full delivery inventory before constructing trusted executable operations.
The shell entrypoint uses bundled Python, clears development module/dyld
overrides, and the Python launcher checks the full payload inventory. ReaderManager receives the exact bundled interpreter, compiler, Flow manager
and engine through its optional concrete executable operations. Existing
schema-1 config files can retain their external executable paths unchanged. There is
no source checkout, Homebrew, global module, PATH or scratch fallback.

ReaderManager retains profile matching, managed lifecycle, configuration
validation and source/account authority. Staging does not install a service or
rewrite live configuration. The owner still validates config/profile/source/lifecycle policy. Both the
parent launcher and shared backend child authenticate their own outer app seal,
release/manifest pair and file inventory before constructing those operations.
The child reenters the same app-relative composition and the managed server
accepts its explicit manager factory. No remote field or environment value
creates trusted executable bindings. Missing configuration fails explicitly. A loopback fixture and a contract
fake provider can verify delivery without implying a live service or account.

== Integrated owner binding and acceptance

*Historical provenance, locally recorded.* The 882 NA11 component merge (see
#link("../../../openspec/changes/deliver-native-reader-app/design.md")[the delivery design])
and `9b2dc87651eb16a809bb48dbe4539614cfe30d6a` remain ancestors. The
capabilities in
#link("../../../tools/flow-reader/native/runtime/backend-delivery.json")[`backend-delivery.json`]
name core correction `ec2c4af91988f0db66d494cea97a551ffd7cf180` and
original-page owner `76f5ac13df10c2c16824323ab65fbf397ce4de7c`; those integration
inputs are named historical records, not a current candidate result. The
historical `82f5d948ce927f47d9ab04380f2e895ffed98c06b418565f6ff5338174a813c0`
math-layout bytes are the `baseSHA256` of a later registered correction, not the
current helper.

*Current policy.* Staging verifies that ancestry, the fixed application snapshot
and the exact owner-file bytes; app and delivery identity come from the current
clean `H`. Current Swift membership is
#link("../../../apps/macos/sources.json")[`sources.json`], and the verified reader
tree includes `flow_reader/server/http.py` and `native_pages.py`. Core
integration does not imply final review.

Original mode uses `original-pdf-full-v1`, an immutable full-PDF/reset publication
with accepted HTML/PDF input fingerprints, publication identity, sequence and
PDF digest. It supplies page-local display selection. Original source anchors
and source jumps remain unsupported; raw engine diff-v1 native consumption is
unverified. Verified semantic reflow source actions retain their existing owner.
Existing runtime component source provenance and its immutable dependency bytes
remain distinct from the new app source revision. Input engine hash, engine
build/version provenance, signed engine hash, signed runtime inventory and outer
app checksum are separate identities. Prior stages are preserved.

*Current policy.* `--acceptance` requires an explicitly supplied external PM
receipt; absence or rejection returns exit 2 while valid delivery integrity
remains independently reportable. Normal app launch has no receipt dependency.
Receipt validation records a PM decision, and cannot authenticate review quality,
PM authority or user permission.

```sh
python3 scripts/verify-native-reader-app.py <app> --require-delivery   --source-revision <exact-app-commit> --acceptance   --pm-acceptance-receipt <external-evidence>/acceptance.json
```

The JSON receipt has `schemaVersion: 1`, `kind: external-pm-acceptance`,
`decision: accepted`, a nonempty `recordedBy`, exact `sourceRevision` and signed
`bundleChecksum`. Its `gates` object has exactly `source`, `runtime`,
`requiredtests`, `code-review`, `docs`, `nativeGUI`, `AX`. Each gate carries
`status: passed`, an artifact path relative to the receipt directory and the
artifact's `sha256`. Absolute paths, parent traversal and escaping symlinks fail.
Each bounded JSON artifact repeats its `gate`, `status: passed`, exact app/source
binding and integer `requiredSkips: 0`; requiredtests also records positive integer
`tests`. Missing, tampered, failed, stale or required-skipped evidence is rejected.
Synthetic passing receipts in tests verify only this mechanism and are never
published as actual PM acceptance.

*Historical note, no bound current result.* The historical pre-GUI candidate
acceptance record notes that no Formal Review/Docs/Tester/native GUI/AX artifacts
were supplied and reports exit 2; that outcome belongs to that named candidate,
not to `H`. Current-host app integrity, headless PDF/math paint,
source-denied execution and local cache fixtures are separate evidence
categories, not a substitute for PM acceptance. A macOS 13 deployment target and
inspected closure do not certify macOS 13 execution. Live provider/account and
VoiceOver speech are not covered by the recorded gates. Required suite
prerequisites/skips fail; the optional certificate check is separate historical
coverage.

*Current policy.* No command here authorizes live installation, launchd changes,
activation, push, manual CI, Cloud or Rust compilation. The published unlimited
tool-round/document-read policy is preserved with existing per-request and
freshness/cancellation guards.

*Historical note, no bound current result.* Fixed GUI preparation
`1e32419dd2cb448fb183ce563e39736cf64a1fca` and published reader/homepage
`4871104deef949d437deccef8b39ddd48ed07bef` are historical integration inputs
named by the capability records. The handoff records their original bytes and C
source proof separately from the registered owner corrections below, including
that the transferred C test collects each actual Swift file once while retaining
the standalone pre-registry path.

The final source is frozen before runtime preparation, reader packaging, staging
and app build. For production, runtime sourceSHA, reader headSha, delivery
sourceRevision and app release.sourceRevision must all equal that final HEAD.
The existing delivery owner permits byte-preserving ad-hoc staging of one
registered retained runtime: manifest SHA-256
`aa824a56c4d310a9977cdcc1f7a65dd718b92fcba46605347cad20dd431623fc`
and the exact clean producer record at
`d7cd069f2249a405061bf220cfd7e0184f75c7fe` must match its fixed registration.
Staging still checks producer ancestry and inputs, Node distribution, helper,
manifest and payload hashes. An app may consume this retained runtime only with
an explicitly validated development bundle namespace and ad-hoc identity; generic
staging does not make it production-eligible. Production apps still require a
current-H runtime, and retained certificate combinations are refused. The app,
reader and delivery always bind the final HEAD independently of the retained
runtime producer. Test/doc changes after a
build require a fresh build from the new HEAD. Previous app/stage/evidence are
immutable. Dependency/package/license/notice bytes stay unchanged.

The canonical D `test_page_delivery_bundle.py gui-fixture` entry composes only the
new inspection storage base and reentry script with G1
`test_app_integration.py` owner functions. It does not replace test collection,
classes, source/security validation, sandbox or lifecycle policy. Setup creates a
new root; serve is explicit foreground with a bounded lifetime; stop cleans only
that owned fixture. Inspection remains running=false. A separate smoke root
checks real HTTP/fake provider/private board and is stopped and reaped. G1
smoke1/2 may have discovered live profiles; their contents were not logged and
no mutation was recorded. Those historical failures are not successes and are
not relabeled as zero user-data access. Final serving uses an owned change_file
and OS denial of the real user home. Body/verified Source copy uses the named
private board. Composer/answer Cut/Copy/Paste and external links/editor actions
are excluded from inspection; no user clipboard is inspected or changed.

== Fixed source owner corrections

The common integrated_sources owner reads tracked sourceProvenance in
backend-delivery.json, already included in sourceFiles and the delivery
distribution manifest. The first registered production correction is full revision
`338304a374bdd75ba76151a34bc8c284510ce725`, relative to
`09c5186bff1850b17f6e85fe2f3115153520bc94`. Its exact 30 source/test/document
paths bind both original and corrected SHA-256 values. Historical core ec2,
pages76, G1, published reader and baseline9b revisions/digests remain historical
proof; effective corrected files are not claimed to retain their old bytes.

Binding requires a clean checkout, full ancestor commits, exact changed path
sets and regular-file bytes matching the immutable correction. Missing files,
dirty or later committed drift, mixed original/corrected digests, extra paths
and nonancestor corrections fail closed. Only a finite exact list of existing
delivery-owned files uses current HEAD; no native directory prefix or whole HEAD
is exempt. A future added file must explicitly bind verified original absence
and its actual corrected digest. Rehashing changed current bytes cannot repair a
fixed correction mismatch.

The second registered production correction is `8744c1b3db0b494f2e36529df281be993ccf11b4`,
relative to `09e78630a6afb51436e45da140c3588c82c295f5`, with exactly15 paths and
Git-object original/corrected SHA-256 values. It is applied after338; the old
338 inventory and historical C/G1/P0/published records are not rewritten using
current bytes. It contains the completed C1–C3/F15/F16 source changes only,
not a new app/runtime/reader artifact or actual engine provenance proof. Later corrections and new
API owners must first supply PM-transferred exact fixed commits and inventories.
Their registration must include actual Swift source-list or backend packaging
changes where needed; nonexistent files and pending owner SHAs are not registered.
This binding preparation is not app/runtime/reader production, GUI, remote CI or
PM acceptance. A later integrated app still needs fresh final-source assembly and
verification; old app/evidence remain immutable.

== Current source-binding contract and Settings ancestry

This section is current policy. The v4 and post-review paragraphs are
historical evidence for their named revisions; their prose is not the current
inventory. The binder and the machine-readable records below decide an exact Git
candidate.

=== Binding order

#link("../../../scripts/stage-native-reader-delivery.py")[`integrated_sources`]
binds a clean checkout in this implementation order:

+ *Historical ancestors and fixed historical prefix.* It verifies the historical
  owner revisions from correction baseline
  `09c5186bff1850b17f6e85fe2f3115153520bc94`, then applies `ownerCorrections`
  one record at a time through the snapshot recorded at fixed application
  revision `4bd6e0da0d529dafa9993ff8467cac4652bfa2ac`. For each record,
  `apply_correction` validates the full revision/base ancestry, the Git-object
  original/corrected digests and the exact changed-path inventory before the
  record is accepted. Only after every prefix record applies successfully does
  the binder require the applied list to equal that snapshot's
  `sourceProvenance.ownerCorrections`. A record that fails ancestry, digest or
  inventory validation fails at that `apply_correction` check; the
  historical-chain equality diagnostic `unregistered source changes / owner
  source drift in historical correction chain` is reserved for a successfully
  applied list that differs from the snapshot (for example, a truncated prefix
  whose retained records still validate). These rejections precede Settings
  ancestry validation (*prefix rejection precedence*).
+ *Fixed application snapshot.* `FIXED_APPLICATION_SOURCES` binds base
  `72bd0b385d8d71ef4ad7f30d5067e9171493bc05` to revision `4bd6e0da` above,
  requires the exact non-delivery changed path set, and checks every file's
  original and corrected Git-object SHA-256.
+ *Ancestry-scoped Settings records.* For each registration snapshot that is an
  ancestor of the candidate, the binder loads the record registered at that
  snapshot and requires it in the current correction list. The next subsection
  defines the sibling chains and main precedence.
+ *Post-fixed corrections.* It applies correction records after that snapshot
  length from the fixed application revision. Their exact changed path sets
  exclude current delivery-owned paths, which are bound separately at HEAD.
+ *Exact current delivery paths.* `DELIVERY_SOURCE_PATHS` is a finite exact tuple,
  not a prefix. At `a74d49a20316dfac8786198049c66735296d7465` it contains 27
  unique paths; the 25-path count in the v4 paragraph is historical. Each path
  must be a regular current file whose bytes equal its HEAD blob.

A bad input fails at the stage that owns it; a later stage cannot repair an
earlier historical, fixed-application or ancestry mismatch. The historical-prefix
checks, their equality check and the fixed-application snapshot all run before
any Settings ancestry registration is consulted.

=== Settings registration chains (CMT82)

CMT82 labels the Settings merge provenance work; the exact registrations,
merges and records below are authoritative, not the label.

The Settings merge correction has two sibling registrations, not one linear
required record:

- Feature registration `2740c0bf13f7fd97acafbd01b296ee09ff6d0cce` records merge
  `3904c7c53a2fda85cc283eb0e312a94fe28cc032` in its `backend-delivery.json`. A
  feature-only head such as `f30fb198fcd1888b5d6dfd74e035d3077d7f63ac` has the
  feature registration as an ancestor but not the main registration, so it must
  retain the `3904c7c5` record and must not require `50309f1e`.
- Main registration `0f39146dfa9378bf6ba64e19ab01fd65820027bb` records merge
  `50309f1eea5f177717b7dba3f2625aeeae2727f3`. A main descendant such as
  `1d776ea38aa1a372e26f7344fe4f434deba250fb` has both registrations as
  ancestors; *main precedence* skips the feature check, so it must retain the
  single `50309f1e` record and must not require `3904c7c5`.
- A candidate with neither registration as an ancestor skips both checks. The
  current `a74d49a` history is such a candidate. Applicability is per candidate,
  not a global requirement.

For an applicable post-fixed Settings registration, the check requires *full
record equality*, not revision presence alone. It loads the record from the
registration snapshot, selects it by exact `revision`, and requires the complete
object (including `baseRevision` and every file's original and corrected digest)
to occur in the candidate's current `ownerCorrections`. The same revision with an
altered file digest or a missing record fails with `ancestry-scoped owner
correction missing: <merge>`; an absent merge commit fails revision validation
first, and an absent registration snapshot is exempt. A historical-prefix record
that fails its own `apply_correction` check is reported there, before this
comparison.

The focused regressions in
#link("../../../tests/flow-app/test_native_source_binding.py")[`test_native_source_binding.py`]
are:

- `test_cmt82_settings_registration_scope_selects_exact_chain` checks the main
  registration, the main descendant, and the feature-only tip above, including
  which sibling record is present and absent.
- `test_cmt82_settings_registration_rejects_missing_and_altered_records` removes
  the record or alters its first corrected digest on each applicable tip and
  expects the ancestry diagnostic.
- `test_cmt82_settings_registration_preserves_historical_prefix_precedence`
  truncates the validated historical prefix to its first record on the main and
  feature tips and expects the historical `unregistered source changes` failure
  first.
- `test_cmt82_unrelated_current_main_needs_neither_legacy_record` verifies the
  current-main case requires neither sibling record.

=== Current versus historical source of truth

For an exact candidate HEAD H:

- Current Swift source membership is
  #link("../../../apps/macos/sources.json")[`apps/macos/sources.json`]. The exact
  delivery-owned file list and binding order are
  #link("../../../scripts/stage-native-reader-delivery.py")[`stage-native-reader-delivery.py`]
  (`DELIVERY_SOURCE_PATHS`, `FIXED_APPLICATION_SOURCES` and the Settings
  constants).
- Historical and post-fixed corrections are the machine-readable
  `sourceProvenance.ownerCorrections` array in
  #link("../../../tools/flow-reader/native/runtime/backend-delivery.json")[`backend-delivery.json`].
  Delivery records are `delivery-manifest.json` and `reader-bundle.json`; the app
  records them through `release.json`.
- Binding and delivery validation are
  #link("../../../scripts/verify-native-reader-app.py")[`verify-native-reader-app.py`]
  with `--require-delivery` and
  #link("native-reader-app-verification.typ")[the current inspection entrypoint].
  #link("development.typ")[The development guide] owns remote-build and CI policy.
- Ownership and operator references remain
  #link("reader-architecture.typ")[the reader architecture source map],
  #link("native-reader-runtime.typ")[the runtime contract],
  #link("native-reader-app-contract.typ")[the native app contract],
  #link("../../../scripts/mac/README.md")[the Mac updater guide], and
  #link("../../../openspec/changes/deliver-native-reader-app/specs/native-reader-delivery/spec.md")[the native-reader-delivery specification].

The prose ledger in this document preserves evidence for named revisions. Do not
derive the current allowlist, applicable record set or current source identity
from that prose; read the machine-readable inventories and run the binder and
verifier for H.

== Existing updater consumer — NA14

Current policy here is enforced by
#link("../../../scripts/native_delivery_consumer.py")[`native_delivery_consumer.py`]
and #link("../../../scripts/native_delivery_artifact.py")[`native_delivery_artifact.py`]
through the existing run, reader and signing owners. The NA14 handoff result at
the end of this section is a historical note, not a current candidate outcome.

The golden old CLI remains fetch-engine --run-id R, fetch-reader-bundle --run-id R,
then build --engine with the printed engine path. Checkout HEAD must be run head H.
Fetch writes schema-2 native-delivery-context.json beside the engine; the current
consumer accepts only context schema 2. It binds the
repository, validated run record/ID/head, canonical engine path/hash and artifact
inventory digest. The transport binding separately records raw archive,
manifest and raw-inventory digests, plus the normalized inventory digest after
authenticated external-engine mode normalization. The top-level
artifactInventorySHA256 is that normalized inventory digest; it does not replace
the raw archive SHA-256. The producer's schema-1 JSON transport envelope is a
different format from this schema-2 context. The context's delivery binding
explicitly records sourceFiles, manifest,
payload, helper, runtime and reader digests, signing and the fixed relative root. Fixed artifact-relative paths and the existing inventory owner reject
escaping symlinks. The context is a locator, not server authority: build re-views
exact R and authenticates its inventory before using the verified local payload.
Runs without a published inventory use the original full download for reauthentication. It verifies the artifact app seal, application release/sidecar,
current sourceFiles (including the new consumer), helper, runtime and reader.
The staged Reader is checked against the manifest and bytes of the Reader
embedded in the authenticated app. No latest lookup, mtime, global last-run database or installed-app inference
is used. Download success alone does not mean app production success.

The current payload must exist in the artifact app. Old engine build provenance
`E` is permitted, while app, delivery, reader and checkout agree with `H`; the
runtime follows the retained-runtime policy above (current `H` for production,
explicitly development-scoped retained bytes otherwise). Build compiles current
Swift/resources, never copies an old signed app as its final result.
Explicit --delivery follows the same source/engine checks and cannot override a
run-bound payload. A standalone engine needs explicit delivery; --management-only
is a labelled nonshipping fixture that fails require-delivery. Missing identity
cannot silently select ad-hoc signing. An explicit identity or saved certificate
is required; explicit '-' is isolated ad-hoc evidence only.

A different local certificate signs only a copied temporary candidate. The existing
runtime inventory/verifier rebinds post-sign Node bytes, the stager signs internal
images/nested bundles, and delivery/runtime hashes are updated before the outer
app seal. Original artifact digests, runtime hash, signing identity and run/source
context are preserved in nativeDeliveryInput; output hashes remain separate.
Failure, interruption or input drift leaves a valid previous app/cache stage
unchanged. There is no local dependency acquisition fallback. A run lacking the
current portable payload fails before install and requires a producer repair.

*Current policy.* Offline transport and service spies are simulations. No live
updater file, installer, restart, launchctl, remote CI or push is part of this
validation. The installed old updater is not assumed updated by a repo script
edit.

*Historical note, no bound current result.* The NA14 handoff separately recorded
a current Swift build, codesign and require-delivery pass, staged integration,
partial GUI inspection, pending official review fixes and incomplete PM
acceptance, with no final PM receipt and an observed acceptance exit 2. Those
outcomes belong to the candidate that handoff names; they are not a result for
the current tree. Exact new source/executable GUI/AX, delta review and final
integration remain separate PM gates, and a gate is recorded only against the
candidate bytes it names.

== Permission-preserving producer/consumer transport

`upload-artifact@v4` documents directory mode 755 and regular-file mode 644.
Uploading the signed app directory directly loses required executable/resource
modes and may omit hidden payload. The producer now uploads only
`native-delivery-artifact.tar` and `native-delivery-artifact.json` under the stable
artifact name. The tar preserves the extracted legacy engine/app layout,
normal directory/file modes, internal relative links and hidden files. Cache hits
reuse only engine bytes/checksum/provenance E; both paths build the current H app
and produce a new R/H-bound transport. Current GitHub run/repository environment
or explicit stage arguments supply R/repository; source H comes from the verified
clean application and checkout. Genuine engineBuild provenance remains required.
The retained 09c app lacks that field and still fails official artifact staging.
Synthetic offline profile/R/H metadata is a test input, never actual CI evidence.

The JSON schema binds repository, numeric R, exact H, raw tar SHA-256 and the
complete inventory (kind, ordinary permission mode, byte count/hash or link).
Consumer run selection still belongs to flow_engine_runs. Before any extraction,
the shared reader archive owner hashes the raw tar and bounds raw/PAX headers.
Limits: 2 GiB archive/total bytes, 256 MiB per entry, 30000 logical entries,
64 KiB PAX metadata per header and 16 MiB transport manifest. It rejects absolute,
root/traversal/duplicate paths, hardlinks/devices/FIFOs, sparse/special modes,
escaping/missing/cyclic links and links used as parents. It verifies exact modes,
member sizes/hashes and creates files/directories before symlinks. Parent tar
structure and trailing bytes are checked, and archive bytes are hashed again
following extraction. All work is in an owned temporary candidate. Existing
atomic publication exchanges only verified stages; failure or interruption keeps
the prior valid output.

Fetch rejects legacy flat portable artifacts. There is no fallback when either
transport file is missing or invalid. The engine cache-reuse owner alone can read
older flat artifacts for their three authenticated engine files; it discards the
old app. A fetched cache stores the raw envelope separately from extracted files.
Only the external `flow-engine` gets the historical 755 normalization, after hash
authentication; its before/after mode and unchanged binary digest are bound apart
from raw archive/manifest/inventory digests. Signed payload modes are never
repaired from a corrupted flat tree or rehashed as if valid.
CI publishes a small run inventory independently of the full transport.
If the previous same-branch run has an inventory, CI also publishes the changed
file bodies. Fetch reconstructs the raw tar from a matching CI cache and those
bodies, then checks the raw tar and extracted inventory. An unavailable or
invalid delta falls back to the current run's full transport. Build rechecks
local bytes against the run inventory and uses the existing signing and source
owners. Current Swift
and resources are rebuilt, internal images are re-signed only in the owned
candidate if required, manifests bind post-sign bytes, and the outer seal is last.
New transport/helper and shared archive-owner source hashes are part of delivery
sourceBinding. The old CLI stdout/process sequence remains unchanged.

Local tests use explicit offline GHA/gh/run/ZIP fixtures and genuine prebuilt
engine/Swift/codesign/runtime verification. The positive fixture does not confer
GitHub authority on its synthetic engineBuild metadata. Archive tamper, budgets,
links, mixed R/H/reader, raw digest replay, signed modes, stale sources, identity
failure and after-hash/interrupt preservation remain separate negatives. No actual
CI, Rust build, install, service restart, GUI or live account/provider is implied.
This transport component remains separate from the concurrent UI correction and
formal final integration/review/GUI/Docs acceptance.


= v4 current native correction binding

The immutable338/8744 correction records remain unchanged. Source provenance
appends the exact cc557788→f510fe32 component (19paths) and f510fe32→
`d98f6e98cd282450a47cf8ceea9d8fea59145cda` correction (28paths), with Git-derived
before/after hashes, ancestry and exact path sets. The current delivery-owned
allowlist remains25 exact paths; no native prefix/blanket HEAD exemption is added.
Current source/app identity comes from the external v4 build handoff, independently
of retained raw387 engine E/build provenance. This is an intermediate diagnostic
app, with GUI/startup cause, F13/NA16 and full125-case acceptance still incomplete.


The subsequent current F10 explanation is pinned separately: exact one-path
`7c98e620ea1480764ac536c578894bf2d12e6cd6` →
`72bd0b385d8d71ef4ad7f30d5067e9171493bc05` changes only
`docs/tinymist/dev/native-reader-app-contract.typ`. It distinguishes the delivered
consented editor operation from mapping-only locate, without claiming GUI or
Unicode manager matching acceptance. Native code correction remains d98f6e98;
this docs record adds no native path or delivery allowlist exception.

The footnote-merge owner correction registers the four main paths from
`fdd6f613f5451ecb2ac38660001c16833ee0c5ad` →
`316417a79562efb6b6162a5802606b98ed4a35da`:
`tools/flow-reader/web/rendering/annotations.js`,
`tools/flow-reader/tests/footnotes-browser.mjs`,
`tools/flow-reader/tests/test_annotations.mjs`, and
`tools/flow-reader/tests/fixtures/side-footnotes.typ`.
Hashes are Git-derived. That inventory contains no delivery-owned paths.
The current delivery-owned allowlist is 27 exact paths.

The release-retention owner correction registers the six gated paths from
`87ebbae84e676233acbacedf6402e5f046222773` →
`36b05a6a8d6f0febba038e204eabad601a229ca4`:
`scripts/mac/README.md`,
`scripts/mac/refresh-reader-engine.sh`,
`scripts/mac/test-reader-refresh.py`,
`tests/flow-app/test_app.py`,
`tools/flow-reader/install.py`, and
`tools/flow-reader/tests/test_install.py`.
Hashes are Git-derived. That inventory contains no delivery-owned paths.

The flow-reader selection owner correction registers the sixteen gated paths from
`36b05a6a8d6f0febba038e204eabad601a229ca4` →
`86c8d12de6076dd1989d7981fad1b28a0870caf6`:
`tools/flow-reader/flow_reader/compiler/source_map.py`,
`tools/flow-reader/flow_reader/document/passages.py`,
`tools/flow-reader/flow_reader/services/paragraph_chat.py`,
`tools/flow-reader/flow_reader/services/selection.py`,
`tools/flow-reader/flow_reader/services/source_highlight.py`,
`tools/flow-reader/flow_reader/services/source_mapping.py`,
`tools/flow-reader/tests/selection-browser.mjs`,
`tools/flow-reader/tests/selection_fixture.py`,
`tools/flow-reader/tests/test_focus.py`,
`tools/flow-reader/tests/test_paragraph_chat.py`,
`tools/flow-reader/tests/test_selection_actions.mjs`,
`tools/flow-reader/tests/test_selection_copy.mjs`,
`tools/flow-reader/tests/test_source_edits.py`,
`tools/flow-reader/tests/test_source_mapping.py`,
`tools/flow-reader/web/features/selection/controller.js`, and
`tools/flow-reader/web/features/selection/source-segments.js`.
Hashes are Git-derived. That inventory contains no delivery-owned paths.

The scripts/mac owner correction registers the four scripts/mac paths from
`99583ad8d4576a513b6cd8b6d676700773ffde54` →
`edee107b243630d920d7efa8653bd22b7f6d10ea`:
`scripts/mac/README.md`,
`scripts/mac/auto-update-engine.sh`,
`scripts/mac/test-auto-update-engine.sh`, and
`scripts/mac/test-reader-refresh.py`.
Hashes are Git-derived. That inventory contains no delivery-owned paths.

The flow-reader follow-up owner correction registers the eight paths from
`7b089be34903e6712b26550b99eba5175e404042` →
`ccb31c9b63741409d078ef0963ede12347dc63b2`:
`docs/tinymist/dev/reader-architecture.typ`,
`tools/flow-reader/AGENTS.md`,
`tools/flow-reader/flow_reader/compiler/source_map.py`,
`tools/flow-reader/flow_reader/document/passages.py`,
`tools/flow-reader/flow_reader/server/native_reader.py`,
`tools/flow-reader/flow_reader/services/source_highlight.py`,
`tools/flow-reader/tests/test_native_editor_dispatch.py`, and
`tools/flow-reader/tests/test_passages.py`.
Hashes are Git-derived. That inventory contains no delivery-owned paths.

The Home/PDE integration owner correction registers the twenty-six paths from
`ff66cdb89c9e68b17196a99c76e26d352b399e78` →
`40df486581d1b3d71cb7b421e2b85284e3cf9bf1`:
`apps/macos/FlowApp.swift`,
`apps/macos/NativeAppDesign.swift`,
`apps/macos/NativeBrandMark.swift`,
`apps/macos/NativeReaderDocument.swift`,
`apps/macos/NativeReaderObjectRenderer.swift`,
`apps/macos/NativeReaderPagedLayout.swift`,
`apps/macos/NativeReaderRecoveryStore.swift`,
`apps/macos/NativeReaderSession.swift`,
`apps/macos/NativeReaderTextView.swift`,
`apps/macos/NativeReaderTransport.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`tests/flow-app/FlowAppTests.swift`,
`tests/flow-app/ReadingSessionTests.swift`,
`tests/flow-app/native-reader-app/ContractTests.swift`,
`tests/flow-app/native-reader-app/DeliveryRuntimeTests.mjs`,
`tests/flow-app/native-reader-app/ObjectsTests.swift`,
`tests/flow-app/native-reader-app/ServiceTests.swift`,
`tests/flow-app/native-reader-app/TextInteractionTests.swift`,
`tests/flow-app/native-reader-app/test_app_integration.py`,
`tests/flow-app/native-reader-app/test_contract.py`,
`tests/flow-app/native-reader-app/test_objects.py`,
`tests/flow-app/native-reader-app/test_services.py`,
`tests/flow-app/native-reader-app/test_text_interaction.py`,
`tools/flow-reader/flow_reader/document/native_document.py`,
`tools/flow-reader/flow_reader/server/native_reader.py`, and
`tools/flow-reader/native/math_layout.mjs`.
Hashes are Git-derived. That inventory contains no delivery-owned paths.

The cross-project integration owner correction registers the twenty-eight paths from
`d7c9d93366257f7130692a97c66aac105c9ed0d1` →
`c033eac8fcbf349cd7c711647e154c52c5bbbdad`:
`apps/macos/CrossProjectReference.swift`,
`apps/macos/FlowApp.swift`,
`apps/macos/NativeCrossProjectPreviewPopover.swift`,
`apps/macos/NativeReaderDocument.swift`,
`apps/macos/NativeReaderTextView.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`apps/macos/Profiles.swift`,
`apps/macos/ProjectService.swift`,
`openspec/changes/add-cross-project-references/.openspec.yaml`,
`openspec/changes/add-cross-project-references/design.md`,
`openspec/changes/add-cross-project-references/proposal.md`,
`openspec/changes/add-cross-project-references/specs/flow-macos-app/spec.md`,
`openspec/changes/add-cross-project-references/specs/native-reader/spec.md`,
`openspec/changes/add-cross-project-references/tasks.md`,
`tests/flow-app/FlowAppTests.swift`,
`tests/flow-app/ProjectServiceTests.swift`,
`tests/flow-app/native-reader-app/CrossProjectPreviewTests.swift`,
`tests/flow-app/native-reader-app/test_contract.py`,
`tests/flow-app/native-reader-app/test_cross_project_preview.py`,
`tests/flow-app/test_flow_ui.py`,
`tests/flow-app/test_project_service.py`,
`tools/flow-reader/flow_reader/document/content.py`,
`tools/flow-reader/flow_reader/document/native_document.py`,
`tools/flow-reader/flow_reader/document/sections.py`,
`tools/flow-reader/flow_reader/services/cross_project_refs.py`,
`tools/flow-reader/packages/local/flow-reader/0.1.0/lib.typ`,
`tools/flow-reader/tests/test_cross_project_refs.py`, and
`tools/flow-reader/tests/test_sections.py`.
Hashes are Git-derived. That inventory contains no delivery-owned paths.


= Post-review source registration

Registered owner corrections may retire a regular source with a null `sha256`
and its exact prior `baseSHA256`. The binder validates absence at the correction
revision and current HEAD, and rejects a reappearing file unless a later owner
correction registers it with a null `baseSHA256`. Delivery-owned paths can never
be deleted through a correction. Historical correction records remain immutable.
Missing files without an explicit deletion correction still fail source binding.

The post-review owner correction registers the following paths from
`705f48b30e74887d00acb871806fd9f62ef9aa7e` → `44e0aa6f7efd3d08e4390bdc63924b5d60b268c3`:
`apps/macos/CrossProjectReference.swift`,
`apps/macos/FlowApp.swift`,
`apps/macos/NativeReaderObjectRenderer.swift`,
`apps/macos/NativeReaderRecoveryStore.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`docs/tinymist/dev/reader-architecture.typ`,
`openspec/changes/add-cross-project-references/design.md`,
`openspec/changes/add-cross-project-references/proposal.md`,
`openspec/changes/add-cross-project-references/specs/native-reader/spec.md`,
`openspec/changes/add-cross-project-references/tasks.md`,
`openspec/changes/implement-native-reader-app/design.md`,
`openspec/changes/implement-native-reader-app/proposal.md`,
`openspec/changes/implement-native-reader-app/specs/flow-macos-app/spec.md`,
`openspec/changes/implement-native-reader-app/specs/native-original-pages/spec.md`,
`openspec/changes/implement-native-reader-app/specs/native-reader/spec.md`,
`openspec/changes/implement-native-reader-app/tasks.md`,
`tests/flow-app/FlowAppTests.swift`,
`tests/flow-app/native-reader-app/LayoutCacheTests.swift`,
`tests/flow-app/native-reader-app/MathBatchTests.swift`,
`tests/flow-app/native-reader-app/ServiceTests.swift`,
`tests/flow-app/native-reader-app/test_cross_project_preview.py`,
`tests/flow-app/native-reader-app/test_layout_cache.py`,
`tests/flow-app/native-reader-app/test_math_batch.py`,
`tests/flow-app/test_flow_ui.py`,
`tools/flow-reader/flow_reader/services/cross_project_refs.py`,
`tools/flow-reader/tests/test_cross_project_refs.py`,
`tools/flow-reader/tests/test_passages.py`.
Hashes are Git-derived; deleted sources bind null sha256.

The post-review math chunk follow-up registers the following paths from
`78f89ae202b1d87081e0fac6f705dbd8ae64d12d` → `9942afbcf8d3860a3bb1ac5f5cffe4924fb78f88`:
`apps/macos/NativeReaderObjectRenderer.swift`,
`tests/flow-app/native-reader-app/MathBatchTests.swift`.
Hashes are Git-derived.

The PR #33 re-review owner correction registers the following 17 paths from
`ed8ad5175d143910df1dfe120e29d5b9ddf83d8c` → `d86c625fcb3a9554188309ca08351e8531f61c31`:
`apps/macos/FlowApp.swift`,
`apps/macos/NativeReaderObjectRenderer.swift`,
`apps/macos/NativeReaderTransport.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`docs/tinymist/dev/reader-architecture.typ`,
`openspec/changes/add-cross-project-references/design.md`,
`openspec/changes/add-cross-project-references/specs/native-reader/spec.md`,
`openspec/changes/add-cross-project-references/tasks.md`,
`openspec/changes/implement-native-reader-app/design.md`,
`openspec/changes/implement-native-reader-app/specs/native-original-pages/spec.md`,
`openspec/changes/implement-native-reader-app/specs/native-reader/spec.md`,
`openspec/changes/implement-native-reader-app/tasks.md`,
`tests/flow-app/FlowAppTests.swift`,
`tests/flow-app/native-reader-app/MathBatchTests.swift`,
`tests/flow-app/native-reader-app/test_math_batch.py`,
`tests/flow-app/test_flow_ui.py`,
`tools/flow-reader/tests/test_passages.py`.
Hashes are Git-derived.

The native math rendering fix owner correction registers the following 7 paths from
`4b5652b22ab16c7250fb558dd109212b982c4e30` → `767256c571085e7960b1de3e1c650820f27362af`:
`apps/macos/NativeReaderTextView.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`tests/flow-app/native-reader-app/TextInteractionTests.swift`,
`tests/flow-app/native-reader-app/test_contract.py`,
`tests/flow-app/native-reader-app/test_native_math_rendering.py`,
`tools/flow-reader/flow_reader/document/native_document.py`,
`tools/flow-reader/native/math_layout.mjs`.
Hashes are Git-derived.

The web viewer unification owner correction registers the following 27 paths from
`7ccb6a61e7e3645a0b6e2a9740b22fd53cba8932` → `c45a45864e28c432021f094c47b581402a791903`:
`docs/tinymist/dev/reader-architecture.typ`,
`openspec/changes/unify-lagrangian-web-viewer/.openspec.yaml`,
`openspec/changes/unify-lagrangian-web-viewer/design.md`,
`openspec/changes/unify-lagrangian-web-viewer/proposal.md`,
`openspec/changes/unify-lagrangian-web-viewer/specs/reader-architecture/spec.md`,
`openspec/changes/unify-lagrangian-web-viewer/specs/web-viewer/spec.md`,
`openspec/changes/unify-lagrangian-web-viewer/tasks.md`,
`tools/flow-reader/AGENTS.md`,
`tools/flow-reader/flow_reader/server/cli.py`,
`tools/flow-reader/flow_reader/server/http.py`,
`tools/flow-reader/flow_reader/server/routing.py`,
`tools/flow-reader/flow_reader/server/state.py`,
`tools/flow-reader/flow_reader/services/cross_project_refs.py`,
`tools/flow-reader/tests/test_cross_project_preview.mjs`,
`tools/flow-reader/tests/test_cross_project_refs.py`,
`tools/flow-reader/tests/test_home_account.mjs`,
`tools/flow-reader/tests/test_web_viewer_branding.mjs`,
`tools/flow-reader/web/assets.json`,
`tools/flow-reader/web/features/navigation/cross-project-preview.js`,
`tools/flow-reader/web/home/home.js`,
`tools/flow-reader/web/index.html`,
`tools/flow-reader/web/manifest.webmanifest`,
`tools/flow-reader/web/reader.css`,
`tools/flow-reader/web/reader.js`,
`tools/reader-common/navigation/cross-project-return.d.ts`,
`tools/reader-common/navigation/cross-project-return.js`,
`tools/reader-common/tests/cross-project-return.mjs`.
Hashes are Git-derived.

The native reader design parity owner correction registers the following 21 paths from `3206b3104581503a8556a0b4010d382f321d5f75` → `67c56a1b8c25cb1054f4d29ab7331427263d5da0`:
`apps/macos/FlowApp.swift`,
`apps/macos/NativeAppDesign.swift`,
`apps/macos/NativeBrandMark.swift`,
`apps/macos/NativeFloatingCapsule.swift`,
`apps/macos/NativeModeMorphSwitch.swift`,
`apps/macos/NativeOutlineDrawerView.swift`,
`apps/macos/NativeReaderOriginalPageView.swift`,
`apps/macos/NativeReaderTextView.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`docs/tinymist/dev/native-cream-design.typ`,
`docs/tinymist/dev/reader-architecture.typ`,
`openspec/changes/implement-native-reader-app/design.md`,
`openspec/changes/implement-native-reader-app/specs/native-original-pages/spec.md`,
`openspec/changes/implement-native-reader-app/specs/native-reader/spec.md`,
`openspec/changes/implement-native-reader-app/tasks.md`,
`tests/flow-app/native-reader-app/NativeCreamDesignTests.swift`,
`tests/flow-app/native-reader-app/NativeDesignParityTests.swift`,
`tests/flow-app/native-reader-app/NativeFloatingCapsuleTests.swift`,
`tests/flow-app/native-reader-app/NativeReaderUIRefinementTests.swift`,
`tests/flow-app/native-reader-app/test_native_design_parity.py`,
`tests/flow-app/native-reader-app/test_native_floating_capsule.py`.
Hashes are Git-derived.

The transient object classification owner correction registers the following 7 paths from
`7aa07ba43765417b2909a9f5d8dbf59665a0262d` →
`e655167872306fb69d52c5371f09ab613e3a55ec`:
`apps/macos/NativeReaderObjectRenderer.swift`,
`apps/macos/NativeReaderTextView.swift`,
`openspec/changes/implement-native-reader-app/design.md`,
`openspec/changes/implement-native-reader-app/specs/native-reader/spec.md`,
`openspec/changes/implement-native-reader-app/tasks.md`,
`tests/flow-app/native-reader-app/ObjectTransientTests.swift`,
`tests/flow-app/native-reader-app/test_object_transient.py`.
Hashes are Git-derived.

The PR #34 review follow-up owner correction registers the following 8 paths from
`c68ad44d5291bb4ff0ca004907f3dff69bd1435d` →
`cb326c673abc33fe7e82161b2cfac9e9a8987567`:
`apps/macos/NativeReaderTextView.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`openspec/changes/implement-native-reader-app/design.md`,
`openspec/changes/implement-native-reader-app/specs/native-reader/spec.md`,
`openspec/changes/implement-native-reader-app/tasks.md`,
`tests/flow-app/native-reader-app/ObjectTransientTests.swift`,
`tests/flow-app/native-reader-app/TextInteractionTests.swift`,
`tests/flow-app/native-reader-app/test_object_transient.py`.
Hashes are Git-derived.

The PR #34 timeout budget owner correction registers the following 5 paths from
`013d98d8e0203c7743178c5d3de4398d45898531` →
`ec9b27ab6164771022cda7eeb700f9a2c3fb8f16`:
`apps/macos/NativeReaderTextView.swift`,
`openspec/changes/implement-native-reader-app/design.md`,
`tests/flow-app/native-reader-app/ObjectTransientTests.swift`,
`tests/flow-app/native-reader-app/TextInteractionTests.swift`,
`tests/flow-app/native-reader-app/test_object_transient.py`.
Hashes are Git-derived.

The PR #34 third review owner correction registers the following 5 paths from
`3cf765897bf11f1ea8090eb6cdf337f3fa95d42c` →
`085e209f13fb6d294b5588f3592566415a5a6271`:
`apps/macos/NativeReaderTextView.swift`,
`openspec/changes/implement-native-reader-app/specs/native-reader/spec.md`,
`tests/flow-app/native-reader-app/ObjectTransientTests.swift`,
`tests/flow-app/native-reader-app/TextInteractionTests.swift`,
`tests/flow-app/native-reader-app/test_object_transient.py`.
Hashes are Git-derived.

The PR #34 disk window resize owner correction registers the following 1 path from
`3e5dc2616acb05f643d6c5cbb7b63e2705164ffa` →
`2feb566d6124214c8c40136ac351b13acf98fea9`:
`tests/flow-app/native-reader-app/TextInteractionTests.swift`.
Hashes are Git-derived.

The source map timeout recovery owner correction registers the following 9 paths from
`0ae3e681fe2ad42b512dc10c983293e33957656d` →
`4ec2e9b854bb2bd387b75ce0b7f7accb8774fb84`:
`openspec/changes/add-responsive-reader/specs/responsive-reader/spec.md`,
`tools/flow-reader/flow_reader/compiler/build.py`,
`tools/flow-reader/flow_reader/compiler/source_map.py`,
`tools/flow-reader/flow_reader/server/state.py`,
`tools/flow-reader/tests/test_execution.py`,
`tools/flow-reader/tests/test_selection_actions.mjs`,
`tools/flow-reader/tests/test_source_mapping.py`,
`tools/flow-reader/web/features/selection/controller.js`,
`tools/flow-reader/web/reader.js`.
Hashes are Git-derived.

The cross-project unification owner correction registers the following 17 paths from
`0ae3e681fe2ad42b512dc10c983293e33957656d` →
`876f7d5dd3c6e16479095fd945b84c06df7ba33b`:
`docs/tinymist/dev/reader-architecture.typ`,
`openspec/changes/add-cross-project-references/design.md`,
`openspec/changes/add-cross-project-references/proposal.md`,
`openspec/changes/add-cross-project-references/tasks.md`,
`openspec/changes/unify-lagrangian-web-viewer/design.md`,
`openspec/changes/unify-lagrangian-web-viewer/proposal.md`,
`openspec/changes/unify-lagrangian-web-viewer/specs/reader-architecture/spec.md`,
`openspec/changes/unify-lagrangian-web-viewer/specs/web-viewer/spec.md`,
`openspec/changes/unify-lagrangian-web-viewer/tasks.md`,
`tests/fixtures/cross-project-resolution.json`,
`tests/flow-app/ProjectServiceTests.swift`,
`tests/flow-app/test_project_service.py`,
`tools/flow-reader/flow_reader/server/native_reader.py`,
`tools/flow-reader/flow_reader/server/routing.py`,
`tools/flow-reader/flow_reader/server/state.py`,
`tools/flow-reader/flow_reader/services/cross_project_refs.py`,
`tools/flow-reader/tests/test_cross_project_refs.py`.
Hashes are Git-derived; the new shared fixture has a null base digest.

The PR #35 canonical equivalence owner correction registers the following 6 paths from
`b3f5ecba8a539a0b542498ed24912a6376563461` →
`cb09ce681730421862a45e4ad842cd33418aec02`:
`docs/tinymist/dev/reader-architecture.typ`,
`openspec/changes/unify-lagrangian-web-viewer/design.md`,
`tests/fixtures/cross-project-resolution.json`,
`tools/flow-reader/flow_reader/server/routing.py`,
`tools/flow-reader/flow_reader/services/cross_project_refs.py`,
`tools/flow-reader/tests/test_cross_project_refs.py`.
Hashes are Git-derived.

Because 4ec2e9b8 and 876f7d5d both use base 0ae3e681, they cannot follow
each other in the ownerCorrections chain (each baseRevision must be a
descendant of the previous correction revision). After merging main, the
paths first registered at 876f7d5d and cb09ce68 are re-registered from
main's delivery tip as follows.

The PR #35 merge-with-main owner correction registers the following 17 paths from
`808ee7b00361c333de63799a2a12b9d6b9a9203d` →
`fe335749e8185fc9c936a33b8871b5ca61cf0744`:
`docs/tinymist/dev/reader-architecture.typ`,
`openspec/changes/add-cross-project-references/design.md`,
`openspec/changes/add-cross-project-references/proposal.md`,
`openspec/changes/add-cross-project-references/tasks.md`,
`openspec/changes/unify-lagrangian-web-viewer/design.md`,
`openspec/changes/unify-lagrangian-web-viewer/proposal.md`,
`openspec/changes/unify-lagrangian-web-viewer/specs/reader-architecture/spec.md`,
`openspec/changes/unify-lagrangian-web-viewer/specs/web-viewer/spec.md`,
`openspec/changes/unify-lagrangian-web-viewer/tasks.md`,
`tests/fixtures/cross-project-resolution.json`,
`tests/flow-app/ProjectServiceTests.swift`,
`tests/flow-app/test_project_service.py`,
`tools/flow-reader/flow_reader/server/native_reader.py`,
`tools/flow-reader/flow_reader/server/routing.py`,
`tools/flow-reader/flow_reader/server/state.py`,
`tools/flow-reader/flow_reader/services/cross_project_refs.py`,
`tools/flow-reader/tests/test_cross_project_refs.py`.
Hashes are Git-derived. state.py is the merge of PreviewImportCache with the
source-map recovery changes; the shared fixture has a null base digest.

The native design parity owner correction registers the following 13 paths from
`0a07c3b938e9455b27d9de48146ada93db14c12d` →
`9d38df676e731eb0c5a7f6e1188ee8c22f64a6e8`:
`apps/macos/NativeFloatingCapsule.swift`,
`apps/macos/NativeModeMorphSwitch.swift`,
`apps/macos/NativeReaderTextView.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`docs/tinymist/dev/native-cream-design.typ`,
`openspec/changes/implement-native-reader-app/design.md`,
`openspec/changes/implement-native-reader-app/specs/native-reader/spec.md`,
`openspec/changes/implement-native-reader-app/tasks.md`,
`tests/flow-app/native-reader-app/NativeCreamDesignTests.swift`,
`tests/flow-app/native-reader-app/NativeDesignParityTests.swift`,
`tests/flow-app/native-reader-app/ParityPerfBench.swift`,
`tests/flow-app/native-reader-app/parity_perf_bench.py`,
`tests/flow-app/native-reader-app/test_native_design_parity.py`.
Hashes are Git-derived. The two parity benchmark files are new and have null base digests.

The mixed-style link hover owner correction registers the following 3 paths from
`9d38df676e731eb0c5a7f6e1188ee8c22f64a6e8` →
`118a4bb1a295477bcaf9c12980cd7811d4bb7a07`:
`apps/macos/NativeReaderTextView.swift`,
`tests/flow-app/native-reader-app/NativeDesignParityTests.swift`,
`tests/flow-app/native-reader-app/test_native_design_parity.py`.
Hashes are Git-derived.

The parallel artifact download review owner correction registers the following 1 path from
`6a4a5f69e7badb9e435613f3bcad5ec31d80dc5d` →
`6931d71723f6775e9a6a0aa5f288a57a4a1283d4`:
`tests/flow-app/test_app.py`.
The other 9 changed paths are delivery-owned and are checked against exact HEAD blobs.
Hashes are Git-derived.

The updater signal cleanup review owner correction registers the following 3 paths from
`868b3ac0a3a0b0a93c7e5eef7a9da726056064d9` →
`737702dea0ff3c52a453c398f6cf1df3e810e250`:
`scripts/mac/README.md`,
`scripts/mac/auto-update-engine.sh`,
`scripts/mac/test-auto-update-engine.sh`.
Hashes are Git-derived.

The updater signal forwarding owner correction registers the following 3 paths from
`2a2d80575b9f41f2acdbadd7144ef903b399de0f` →
`4b961c55223703ca576fe687dd596520c4c7f056`:
`scripts/mac/README.md`,
`scripts/mac/auto-update-engine.sh`,
`scripts/mac/test-auto-update-engine.sh`.
Hashes are Git-derived.

The updater launch-window signal owner correction registers the following 3 paths from
`80612458469417d8ad0519170cf188dd497d8709` →
`55b5852aa9faf353adbe2f569fed33e8ed234c77`:
`scripts/mac/README.md`,
`scripts/mac/auto-update-engine.sh`,
`scripts/mac/test-auto-update-engine.sh`.
Hashes are Git-derived.

The unified native and web home owner correction registers the following 21 non-delivery paths from
`160eae957fa1413124e1668e9d73719e17092816` →
`f67c32185009c70e3f9e36e264672fdd269f066d`:
`apps/macos/FlowApp.swift`,
`apps/macos/NativeAppDesign.swift`,
`apps/macos/NativeBrandMark.swift`,
`apps/macos/NativeHomeView.swift`,
`apps/macos/NativeReaderWindowController.swift`,
`apps/macos/ReadingSessionController.swift`,
`openspec/changes/unify-native-web-home/design.md`,
`openspec/changes/unify-native-web-home/proposal.md`,
`openspec/changes/unify-native-web-home/specs/flow-macos-app/spec.md`,
`openspec/changes/unify-native-web-home/specs/reader-architecture/spec.md`,
`openspec/changes/unify-native-web-home/tasks.md`,
`tests/flow-app/FlowAppTests.swift`,
`tests/flow-app/ReadingSessionTests.swift`,
`tests/flow-app/native-reader-app/test_app_integration.py`,
`tests/flow-app/test_flow_ui.py`,
`tools/flow-reader/tests/test_home_account.mjs`,
`tools/flow-reader/tests/test_home_hover_contrast.mjs`,
`tools/flow-reader/tests/test_homepage.py`,
`tools/flow-reader/web/home/home.css`,
`tools/flow-reader/web/home/home.js`,
`tools/flow-reader/web/home/index.html`.
Hashes are Git-derived. The 6 new files have null base digests.

The GCP Linux Rust check workflow owner correction registers the following 1 non-delivery path from
`5b5f55a8e61a558e519cbe39550b50763c362f3e` →
`a045fda3d4b1526f4d1d3f1b7af97855773e6370`:
`.github/workflows/linux-rust-check.yml`.
Hashes are Git-derived. The 1 new file has a null base digest.

The PR #40 merge-with-main owner correction registers the following 33 non-delivery paths from
`d37c294df54416a6f988bf2fca326abad7b2c3e5` →
`a82961c448b1ff77b795679bf101cc7b7fd2ed80`. The commits `a045fda3` (PR #42) and `5c5e9d3d` shared base `5b5f55a8`:
`crates/tinymist/src/tool/preview/http.rs`,
`tools/flow-reader/flow_reader/compiler/pool.py`,
`tools/flow-reader/flow_reader/compiler/snapshot.py`,
`tools/flow-reader/flow_reader/document/sections.py`,
`tools/flow-reader/flow_reader/server/cli.py`,
`tools/flow-reader/flow_reader/server/compiler_assets.py`,
`tools/flow-reader/flow_reader/server/home.py`,
`tools/flow-reader/flow_reader/server/http.py`,
`tools/flow-reader/flow_reader/server/preview_proxy.py`,
`tools/flow-reader/flow_reader/server/routing.py`,
`tools/flow-reader/flow_reader/server/state.py`,
`tools/flow-reader/terminal/host.mjs`,
`tools/flow-reader/terminal/sixel.mjs`,
`tools/flow-reader/tests/test_perf_integration.py`,
`tools/flow-reader/tests/test_server_transport_perf.py`,
`tools/flow-reader/tests/test_terminal_perf.mjs`,
`tools/flow-reader/tests/test_wasm_delta_client.mjs`,
`tools/flow-reader/tests/test_wasm_delta_sync.py`,
`tools/flow-reader/tests/test_web_reader_perf.mjs`,
`tools/flow-reader/web/compiler/client.js`,
`tools/flow-reader/web/compiler/runtime.js`,
`tools/flow-reader/web/compiler/worker.js`,
`tools/flow-reader/web/features/session/continuous-sections.js`,
`tools/flow-reader/web/features/session/offline-worker.js`,
`tools/flow-reader/web/features/session/recovery.js`,
`tools/flow-reader/web/features/session/transport.js`,
`tools/flow-reader/web/reader.js`,
`tools/flow-reader/web/rendering/graphics/annotations.js`,
`tools/flow-reader/web/rendering/graphics/canvases.js`,
`tools/flow-reader/web/rendering/math/decorations.js`,
`tools/typst-preview-frontend/src/features/session/preview-connection.test.ts`,
`tools/typst-preview-frontend/src/features/session/preview-connection.ts`,
`tools/typst-preview-frontend/src/ws.ts`.
Hashes are Git-derived. The 6 new test files have null base digests.

The source-map recovery cancellation owner correction registers the following 8 paths from
`3bfd4aa35b6f934b7be93ffd84a4b195a5fc129f` →
`0c333269922638d897b932ba2e5f125b8925a5ab`:
`openspec/changes/add-responsive-reader/specs/responsive-reader/spec.md`,
`tools/flow-reader/flow_reader/compiler/build.py`,
`tools/flow-reader/flow_reader/compiler/execution.py`,
`tools/flow-reader/flow_reader/compiler/pool.py`,
`tools/flow-reader/flow_reader/server/state.py`,
`tools/flow-reader/tests/test_compiler_pool.py`,
`tools/flow-reader/tests/test_server_transport_perf.py`,
`tools/flow-reader/tests/test_source_mapping.py`.
Hashes are Git-derived.

The PR #40 review remediation (S1--S5) owner correction registers the following 12 paths from
`cecf8ea30f1c4b44bb65a82ad182358c902300b5` →
`2b38c69dd9ca9626db45c9d0d356494bb0b229aa`:
`openspec/changes/optimize-tailnet-viewer-transport/.openspec.yaml`,
`openspec/changes/optimize-tailnet-viewer-transport/design.md`,
`openspec/changes/optimize-tailnet-viewer-transport/proposal.md`,
`openspec/changes/optimize-tailnet-viewer-transport/specs/responsive-reader/spec.md`,
`openspec/changes/optimize-tailnet-viewer-transport/specs/shared-flow-preview/spec.md`,
`openspec/changes/optimize-tailnet-viewer-transport/specs/terminal-reader/spec.md`,
`openspec/changes/optimize-tailnet-viewer-transport/tasks.md`,
`tools/flow-reader/flow_reader/server/home.py`,
`tools/flow-reader/flow_reader/server/http.py`,
`tools/flow-reader/tests/test_server_transport_perf.py`,
`tools/flow-reader/tests/test_web_reader_perf.mjs`,
`tools/flow-reader/web/features/session/recovery.js`.
Hashes are Git-derived. The 7 new OpenSpec files have null base digests.

The `e20d008c` post-merge audit remediation (side-note parking, connector routing, wheel commit guard, OpenSpec) owner correction registers the following 10 paths from
`9c57fb6902a850c1cc42f01db6ddd9acbaee7055` →
`78893f283425af8495e761c3c08cfec3a7d07919`:
`openspec/changes/add-responsive-reader/design.md`,
`openspec/changes/add-responsive-reader/proposal.md`,
`openspec/changes/add-responsive-reader/specs/responsive-reader/spec.md`,
`openspec/changes/add-responsive-reader/tasks.md`,
`tools/flow-reader/tests/test_annotations.mjs`,
`tools/flow-reader/tests/test_reading_navigation.mjs`,
`tools/flow-reader/tests/test_web_reader_perf.mjs`,
`tools/flow-reader/web/features/navigation/reading-navigation.js`,
`tools/flow-reader/web/features/session/continuous-sections.js`,
`tools/flow-reader/web/rendering/annotations.js`.
Hashes are Git-derived.

The inline Ask floating capsule owner correction registers the following 14 paths from
`4c29d632a5eede8d37361ba31144bbb4ce4ee608` →
`9ec1d7101a4db17b3a4f8b2cc621b938f3d65845`:
`openspec/changes/redesign-inline-ask-floating-capsule/.openspec.yaml`,
`openspec/changes/redesign-inline-ask-floating-capsule/design.md`,
`openspec/changes/redesign-inline-ask-floating-capsule/proposal.md`,
`openspec/changes/redesign-inline-ask-floating-capsule/specs/reader-paragraph-chat/spec.md`,
`openspec/changes/redesign-inline-ask-floating-capsule/tasks.md`,
`tools/flow-reader/tests/paragraph-chat-browser.mjs`,
`tools/flow-reader/tests/test_chat_panel_contrast.mjs`,
`tools/flow-reader/tests/test_paragraph_chat.mjs`,
`tools/flow-reader/tests/ui-baseline.mjs`,
`tools/flow-reader/web/assets.json`,
`tools/flow-reader/web/features/paragraph-chat/controller.js`,
`tools/flow-reader/web/features/paragraph-chat/geometry.js`,
`tools/flow-reader/web/features/paragraph-chat/icons.js`,
`tools/flow-reader/web/reader.css`.
Hashes are Git-derived. The 6 new files have null base digests.

The web reader endnotes hiding and update-resilient outline navigation fix owner correction registers the following 9 paths from
`7091c19b0f970b9ffda510aef1021f5ce8658270` →
`b5df1094d9cb0a47d4796c55a54b265d0c76533b`:
`tools/flow-reader/tests/test_annotations.mjs`,
`tools/flow-reader/tests/test_reading_position.mjs`,
`tools/flow-reader/tests/test_web_reader_perf.mjs`,
`tools/flow-reader/web/features/navigation/outline.js`,
`tools/flow-reader/web/features/navigation/reading-position.js`,
`tools/flow-reader/web/reader.css`,
`tools/flow-reader/web/reader.js`,
`tools/flow-reader/web/rendering/annotations.js`,
`tools/flow-reader/web/rendering/math/renderer.js`.
Hashes are Git-derived.

The footnote margin-only layout owner correction registers the following 9 paths from
`f09ca1ad7da813b595623de949349c73da22c3f9` →
`a6c0d2d68036c5642dc03cebcc8cadda25a72778`:
`openspec/changes/add-responsive-reader/design.md`,
`openspec/changes/add-responsive-reader/proposal.md`,
`openspec/changes/add-responsive-reader/specs/responsive-reader/spec.md`,
`openspec/changes/add-responsive-reader/tasks.md`,
`tools/flow-reader/tests/annotations-browser.mjs`,
`tools/flow-reader/tests/footnotes-browser.mjs`,
`tools/flow-reader/tests/test_annotations.mjs`,
`tools/flow-reader/web/reader.css`,
`tools/flow-reader/web/rendering/annotations.js`.
Hashes are Git-derived.

The inline Ask streaming UX polish owner correction registers the following 13 paths from
`5b00400080bfccb5edbc12d9ed45426f2bb89484` →
`ff5719c4d6571aeb1fdba0f6ca0d7cbbfb6457eb`:
`openspec/changes/polish-inline-ask-streaming-ux/.openspec.yaml`,
`openspec/changes/polish-inline-ask-streaming-ux/design.md`,
`openspec/changes/polish-inline-ask-streaming-ux/proposal.md`,
`openspec/changes/polish-inline-ask-streaming-ux/specs/reader-paragraph-chat/spec.md`,
`openspec/changes/polish-inline-ask-streaming-ux/tasks.md`,
`tools/flow-reader/tests/chat_fixture.py`,
`tools/flow-reader/tests/paragraph-chat-browser.mjs`,
`tools/flow-reader/tests/test_chat_panel_contrast.mjs`,
`tools/flow-reader/tests/test_paragraph_chat.mjs`,
`tools/flow-reader/web/features/paragraph-chat/content.js`,
`tools/flow-reader/web/features/paragraph-chat/controller.js`,
`tools/flow-reader/web/features/paragraph-chat/icons.js`,
`tools/flow-reader/web/reader.css`.
Hashes are Git-derived. The 5 new OpenSpec files have null base digests.

The async source-map publication and source-highlight verification owner correction registers the following 23 paths from
`c20e8008623ccae50898abe8ec3e071c4fd75631` →
`aa723d34a4bcee200535dadf1ebc3d964474bd47`:
`openspec/changes/add-responsive-reader/specs/responsive-reader/spec.md`,
`tools/flow-reader/flow_reader/compiler/build.py`,
`tools/flow-reader/flow_reader/compiler/inputs.py`,
`tools/flow-reader/flow_reader/compiler/source_map.py`,
`tools/flow-reader/flow_reader/document/sections.py`,
`tools/flow-reader/flow_reader/server/state.py`,
`tools/flow-reader/flow_reader/server/watch.py`,
`tools/flow-reader/flow_reader/services/selection.py`,
`tools/flow-reader/flow_reader/services/source_highlight.py`,
`tools/flow-reader/tests/change_fixture.py`,
`tools/flow-reader/tests/dots-space-browser.mjs`,
`tools/flow-reader/tests/selection_fixture.py`,
`tools/flow-reader/tests/test_accepted_snapshot.py`,
`tools/flow-reader/tests/test_changes.py`,
`tools/flow-reader/tests/test_editor.py`,
`tools/flow-reader/tests/test_native_editor_dispatch.py`,
`tools/flow-reader/tests/test_selection_actions.mjs`,
`tools/flow-reader/tests/test_source_edits.py`,
`tools/flow-reader/tests/test_source_history.py`,
`tools/flow-reader/tests/test_source_mapping.py`,
`tools/flow-reader/web/features/selection/controller.js`,
`tools/flow-reader/web/features/source-highlight/controller.js`,
`tools/flow-reader/web/reader.js`.
Hashes are Git-derived.

The Rust HTML kernel and reader pipeline optimization owner correction registers the following 36 paths from
`b2dd9ddd1715615e176a810afad32effa563bbab` →
`52b3dec37ba6cf60f0ed655de872a7fead415568`:
`Cargo.lock`,
`Cargo.toml`,
`crates/tinymist-cli/Cargo.toml`,
`crates/tinymist-cli/src/cmd/reader_html.rs`,
`crates/tinymist-cli/src/main.rs`,
`crates/tinymist-reader-html/Cargo.toml`,
`crates/tinymist-reader-html/src/audit.rs`,
`crates/tinymist-reader-html/src/lexer.rs`,
`crates/tinymist-reader-html/src/lib.rs`,
`crates/tinymist-reader-html/src/normalize.rs`,
`crates/tinymist-reader-html/src/passages.rs`,
`crates/tinymist-reader-html/src/sections.rs`,
`crates/tinymist-reader-html/src/source_map.rs`,
`crates/tinymist-reader-html/src/svg.rs`,
`crates/tinymist-reader-html/src/tests.rs`,
`crates/tinymist-reader-html/src/text.rs`,
`docs/tinymist/dev/reader-architecture.typ`,
`openspec/changes/accelerate-reader-html-kernel/.openspec.yaml`,
`openspec/changes/accelerate-reader-html-kernel/design.md`,
`openspec/changes/accelerate-reader-html-kernel/proposal.md`,
`openspec/changes/accelerate-reader-html-kernel/specs/reader-html-kernel/spec.md`,
`openspec/changes/accelerate-reader-html-kernel/tasks.md`,
`tools/flow-reader/AGENTS.md`,
`tools/flow-reader/flow_reader/compiler/build.py`,
`tools/flow-reader/flow_reader/compiler/dynamic.py`,
`tools/flow-reader/flow_reader/compiler/project.py`,
`tools/flow-reader/flow_reader/compiler/source_map.py`,
`tools/flow-reader/flow_reader/document/content.py`,
`tools/flow-reader/flow_reader/document/passages.py`,
`tools/flow-reader/flow_reader/document/sections.py`,
`tools/flow-reader/flow_reader/server/cli.py`,
`tools/flow-reader/flow_reader/server/state.py`,
`tools/flow-reader/flow_reader/services/html_kernel.py`,
`tools/flow-reader/flow_reader/services/source_highlight.py`,
`tools/flow-reader/tests/test_html_kernel_parity.py`,
`tools/flow-reader/tests/test_server_transport_perf.py`.
Hashes are Git-derived.

The Homepage redesign registers 60 paths from
`18d1e98d9f2324f7e5e078bfc3a43c7dfcc2ecbd` →
`3611e9f1c372e99f7bd9e5ab74c5e325d57439f6`.
The Git-derived inventory in `backend-delivery.json` covers Homepage search,
graph, project settings, Web and PDF provisioning, snapshot restoration, and
the matching native app, web frontend, specifications, and tests.

The Homepage follow-up registers 17 paths from
`cdd0141d8d6674646a94c76b31e6079e4460d326` →
`73c64b5f879a41e83a46a9ab32df0a814d8f2b04`.
It preserves read-only proxy access, binds the configured pull distance to
the refresh gesture, and bounds Typst source reads in native search and graph.

The Homepage gesture and source discovery correction registers 12 paths from
`393665d68925d478b7722ddd5775a7fff1e4ae20` →
`e1ab55264aadc43cb9ed1df2cd54ea49017c93b7`.
The web and native gestures share the threshold and cancellation behavior.
Fallback discovery limits directory entries and individual Typst source reads.

The Homepage warmup correction registers 5 paths from
`c28cf60875fecb1ee0ebf9ecd599380a848312fc` →
`22f67f238bd7779d83ced871682647b7f2bcd377`.
It bounds directory discovery in native search and graph. Web searches use
in-memory results while the background job indexes the fallback sources.

The Homepage native and web parity correction registers 6 paths from
`43da80ad1feb9f136b94c7cc3ac719ee66706a9e` →
`c20497219493a9468314fd4cf3d1a5a21be541c1`.
Mounted projects observe current native display names and viewer preferences.
The shared search fixture covers the Typst loop and conditional code exclusions.

The Homepage synchronization and navigation correction registers 17 paths from
`99b2029e53d93c3d2ce21e312952eeeee7b54b1e` →
`2063669474fe42a1bb27ef2e0e0ccc742359d390`.
The app and Reader serialize profile updates, both reader formats remain
reachable, and the graph follows the published revision.

The Homepage graph correction registers 8 paths from
`1b4555c12b32f6422e1c25bbd416c65852c6f973` →
`0d47532781c2e08d9de8dddc83eb3e1550ad42e4`.
The macOS graph uses the shared published index and the Web graph
clears cancelled pointer gestures without changing selection.

The Homepage navigation correction registers 4 paths from
`b7a3d2cc9e966ea3f3f2439166bcd93841a59a5b` →
`30a733992dbbfe13ee0085f364af0da10768fc7c`.
The native graph opens the published target and the native reader
resolves document passage keys as well as explicit anchors.

The Homepage PDF navigation and worker correction registers 13 paths from
`59cea1805141e28a1932463185950c8c1772b0fb` →
`24332ccfd33bcfbd600eb7a028530dc11166a114`.
The native PDF reader adopts published graph destinations. The Reader
refreshes fallback searches in the background and drains workers before
disposing their resources.

The Homepage raw-span correction registers 5 paths from
`970398b9560a16f700bf95b414078c74d064e19a` →
`eddba3bde41c67659c60915cfdca71c5d83c24b9`.
The shared search fixture confirms that both implementations exclude code and raw blocks.

The Homepage graph entry correction registers 5 paths from
`db955f24e9139155990caeb928d933bcc2fe9b49` →
`a97a9e1a03d4b213031572ec4af5a6edb9afd7d5`.
Graph links keep navigation queries and both implementations cap labels at 200 Unicode scalars.

The Homepage search highlight correction registers 4 paths from
`689a6b55ff4b603f057bdf190e8cc0ccbdab717f` →
`7a8f8c15c9d27f44d02552d2e0739f72f15e1a96`.
Web uses the accepted UTF-16 span for casefolded matches, including multi-character expansions.

The Homepage prewarm cancellation correction registers 6 paths from
`f59a55f61986a01379f0f06ad40b839880643697` →
`fd070877be29a13ef8facf67ad95aeb8494c7738`.
Managed Reader workers cancel their compiler processes before shutdown disposes the associated state.

The Homepage updater inventory correction registers 3 paths from
`d14ad3b9659534317be01dee7310e0d2d839b057` →
`abafefb06254f95876f8bac2b8ef1e193d0e1654`.
The updater preserves existing Reader bindings and verifies newly auto-provisioned shared Readers before recording a successful install.

The Homepage pref correction registers 11 paths from
`6c84e04d4ce44bb909548d27dd148ce408e6f389` →
`df04218f5601dbb557ab5d9904da0d2924f9bf0c`.
The graph connects project areas when a Typst citation lacks a visible
math endpoint. Both clients use the published citation metadata.

The Homepage prose citation correction registers 12 paths from
`b5c8f84df7d616100e261a4d157e9364d74fee9a` →
`2337928375e93bfb76496f1f426e238667915736`.
Project bridges retain any visible block endpoint. Prose citations fade in
at the source project boundary and point to the cited math block.

The Homepage prose citation spec registers one path from
`738c8a14960be7040751222b65d389d7e8924981` →
`c60afcfa7179036d6ecdf3d0ccdf99c623966e44`.
The graph specification records the rendering and indexing behavior for prose citations.

The Homepage prose canvas correction registers 2 paths from
`2fa70afd83345518276965450b0ef07a8da37a05` →
`7c9cf5a13614b97d7788521a5b005af3aef8111d`.
The canvas computes boundary positions in graph coordinates before applying the camera transform.

The HTML Reader warning correction registers 2 paths from
`d67945eeeed0361a3b3a6ce0799a46a8e29e5203` →
`cc10b6f74aa8bc540dfeb50cf36235beae318245`.
Both HTML audits accept font fallback and layout-only export warnings.

The graph focus layout registers 9 paths from
`6e959722dfb3b17af21f9a938aed53f4c0600187` →
`2129a820d86b94fa91e171e0f1582a39d1eb570a`.

The graph focus layout registers 2 paths from
`2285daf7dd2d543bbf94c826c6b7a51ca72e8400` →
`a66619445becb3344f53284ad31e7a4f10c9335f`.

The graph focus layout registers 1 paths from
`b1028211a94091fed8e1c5c091f2e75c2bf7b767` →
`1ed4af4106e0f40ade0bede4ad05c7f3f1394797`.

The resident Reader compiler correction registers 24 paths from
`aa163606e0c05b8ee3fa60cb11431ebef11ce09d` →
`ef2a72806ef2f1ea0732ec86422c9d75412e9a87`.
The resident worker reuses native compiler state, and managed services require explicit opt-in for browser WASM workers.

The resident Reader compiler recovery correction registers 7 paths from
`f8bc3cec4b19dde1265ed3145a60d5305af4c8fa` →
`0f9dd1f9125c872d94cd7ffc00923466ed8dea9d`.
Disk observations are refreshed before compilation, failed universes are replaced, and pipe writes honor the request deadline.

The resident Reader compiler validation correction registers 11 paths from
`8d999c42b04ea49f91f07523193aaebe7ac6113e` →
`0199ae550a136e67a873cde9813270956269b234`.
Managed services resolve the installed engine before assigning a worker, and fused audits verify the report and normalized bytes before publishing.

The resident Reader response validation correction registers 4 paths from
`4f15e4e137a94208884da7865d027c7897031b61` →
`85082eacccc36f113650ad33acd5405cfe7f531d`.
Resident operations share a checked response schema, and CLI compilation reuses the existing shadow workspace builder.

The resident Reader input compatibility correction registers 4 paths from
`7d51a1004f57e01dff7661a1b263cb41da49ac37` →
`a241747753e6fa34510094bd47612d879ed67c4b`.
Compiler freshness tracks the engine and effective font paths, relative inputs are normalized once, and worker reaping shares the compile cancellation policy.

The compiler process exit on macOS correction registers 1 paths from
`7202ac274facba25279c2f4b83bad7009051df39` →
`a316d5153fa05fc1c487b563c724b6a0b3d7be7d`.
reap a macOS worker that exits before it can be signalled

The resident worker identity across engine replacement correction registers 4 paths from
`a045fb4ca46c4cf336385310111c3a322111946f` →
`4f4dfbb1bf2fbcbe6e77225079703f6624836dff`.
check executable identity for worker ownership and capability caching

The source-map recovery teardown fixtures correction registers 1 paths from
`b78c2fd354839076c99ba119dcfc19f662e56205` →
`5c1513e205415c2c02ea6f225fd62e3a87a64603`.
observe cancellation through the shared process group teardown

The resident PDF timestamps, package cache freshness, and renderer shutdown correction registers 6 paths from
`ca33079a2d9fc38ba2716526eb262796e27b4dba` →
`4b0bbf62799738ec50d7e6ac6cc42c2f3de510e2`.
preserve PDF export options and invalidate changed managed inputs

The CLI shadow root entry containment correction registers 1 paths from
`5cef48d3af50af704df5ad90de2259e8efa18fae` →
`c41a134180c4653f49dcefcaefd2d0c72d7538a9`.
materialize the original entry when an overlay changes a different source file

The reader compiler alias and response framing checks correction registers 4 paths from
`a5685c177784a9b628ce17ef9132a869ed785b32` →
`d05edb44bbe4aa86ce093644d86e5b7fcac5a21e`.
use the requested in-root alias and require a single complete response frame

The browser compiler asset loading under concurrent requests correction registers 2 paths from
`08994de949fb60f754611fcbb6a4e8ea91a22401` →
`994bca67373326494bb7690093341aa3622fab0c`.
share the first verified raw and gzip buffers across all Reader states

The incremental Reader source maps and exact preliminary source spans correction registers 17 paths from
`98570d8664fc5c795f99c88e8b7af4429c57256c` →
`bd91069ca8313d10e3df2173f83decbb82170f4b`.
cache warm source maps and verify preliminary source identities

The incremental Reader live revisions and offline snapshots correction registers 15 paths from
`7824754fb3f33069a894c109cb7e1445e59652d4` →
`a461699cc97da2d219c010fce728a993e12927b6`.
apply stable live blocks and cache only changed immutable sections

The extracted SVG layout correction registers two paths from
`cc86d2ca37fb0bf053be28275923587a8b60a8f3` →
`502c9375a97ee1e7e9e8085e370a3ec7bebe1512`.
The native importer preserves compiler dimensions and placement for SVG images delivered through a section asset or a data URI.

The compiler exit correction registers two paths from
`a892222960fff06bd77a01b72b6e881ceb378a06` →
`269f0cf63fa76994589f0b8e7714b686132f929b`.
After a denied group signal the Reader waits briefly for an exiting compiler before reporting cleanup failure.

The Reader device compiler retirement after the macOS compiler exit correction correction registers 55 paths from
`d3b0999e05ee414c434e8a9064bd13def8b3c603` →
`0152ab9adfe4bca6da8b6133e4029edf93db807f`.
The HTML Reader delegates Typst document compilation to the host. Delivery preserves the extracted SVG layout and compiler exit corrections.

The Reader Flow drawer and accepted chapter flow targets correction registers 26 paths from
`b2fd33e54b687de22cd72c769c9a7e843a18bc5d` →
`7682c681f2bc9bccb49c573aa243d5c67abf7b74`.
serve revision-bound chapter flow and synchronize the responsive drawer with accepted reading targets
