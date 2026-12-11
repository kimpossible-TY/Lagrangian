//! Resident incremental native compiler worker for Flow Reader (`reader-compile-v1`).
//!
//! Keeps bounded warm [`TypstSystemUniverse`] instances and cached font resolvers in
//! memory across NDJSON compilation requests while guaranteeing per-request shadow
//! cleanup, `comemo` generation eviction, and optional fused in-memory HTML
//! normalization and content auditing via `tinymist-reader-html`.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, SystemTime};

use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use tinymist::world::base::args::{CompileFontArgs, CompilePackageArgs};
use tinymist::world::base::debug_loc::DataSource;
use tinymist::world::base::{CompilationTask, EntryState, ShadowApi};
use tinymist::world::font::FontResolverImpl;
use tinymist::world::package::RegistryPathMapper;
use tinymist::world::system::{SystemUniverseBuilder, TypstSystemUniverse, TypstSystemWorld};
use tinymist::world::vfs::{FileChangeSet, Vfs, system::SystemAccessModel};
use tinymist_reader_html::{
    AuditReport, CarrierSourceRange, SourceCarriersInput, extract_source_map, normalize_and_audit,
    sha256_hex,
};
use tinymist_std::ImmutPath;
use tinymist_std::typst::{TypstHtmlDocument, TypstPagedDocument};
use tinymist_task::compute::pdf_options;
use typst::diag::SourceDiagnostic;
use typst::foundations::{Bytes, Dict, IntoValue};
use typst::syntax::{FileId, Source, Span, SyntaxKind};
use typst::utils::LazyHash;
use typst::{Features, World};
use typst_html::{HtmlAttr, HtmlElement, HtmlNode, tag};

/// Protocol identifier advertised by `flow-engine reader-compile --help` and `capability`.
pub const PROTOCOL_VERSION: &str = "reader-compile-v1";

/// Supported NDJSON operations in `flow-engine reader-compile serve`.
pub const SUPPORTED_OPERATIONS: &[&str] = &[
    "compile",
    "compile-and-audit",
    "compile-source-map",
    "compile-and-audit-input-evidence",
    "ping",
    "evict",
];

/// Reserved synthetic wrapper filename inside the canonical workspace root.
const RESIDENT_WRAPPER_NAME: &str = ".flow-reader-resident-entry.typ";

/// Maximum NDJSON request line size (16 MiB).
const MAX_REQUEST_LINE_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum workspace file size hashed inline when checking disk edits (4 MiB).
const MAX_HASHED_WORKSPACE_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// Maximum `comemo` age retained across sequential requests.
const COMEMO_EVICT_MAX_AGE: usize = 2;

const MAX_EVIDENCE_FILES: usize = 1024;
const MAX_EVIDENCE_BYTES: usize = 32 * 1024 * 1024;
const MAX_EVIDENCE_PATH: usize = 4096;
const MAX_EVIDENCE_PATH_BYTES: usize = 1024 * 1024;

/// Flow Reader resident incremental compiler (`reader-compile-v1`).
#[derive(Debug, Clone, clap::Parser)]
#[clap(about = "Flow Reader resident incremental compiler (reader-compile-v1)")]
pub struct ReaderCompileArgs {
    /// Subcommand to execute.
    #[clap(subcommand)]
    pub cmd: ReaderCompileCommands,
}

impl ReaderCompileArgs {
    /// Returns true when the invocation only queries capability metadata.
    pub fn is_capability_only(&self) -> bool {
        matches!(self.cmd, ReaderCompileCommands::Capability)
    }
}

/// Supported `flow-engine reader-compile` subcommands.
#[derive(Debug, Clone, clap::Subcommand)]
#[clap(rename_all = "kebab-case")]
pub enum ReaderCompileCommands {
    /// Print protocol version and supported NDJSON operations.
    Capability,
    /// Run a resident NDJSON compilation loop over stdin/stdout.
    Serve(ServeArgs),
}

/// Arguments for `reader-compile serve`.
#[derive(Debug, Clone, clap::Parser)]
pub struct ServeArgs {
    /// Number of Rayon worker threads (defaults to `clamp(available_parallelism, 1..=4)`).
    #[clap(long)]
    pub jobs: Option<usize>,
    /// Maximum warm `TypstSystemUniverse` instances retained in LRU order.
    #[clap(long, default_value_t = 4)]
    pub max_universes: usize,
    /// Soft resident-memory ceiling in MiB that triggers `restartRecommended: true`.
    #[clap(long, default_value_t = 2560)]
    pub max_rss_mb: u64,
}

#[derive(Serialize)]
struct CapabilityResponse {
    protocol: &'static str,
    operations: &'static [&'static str],
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", deny_unknown_fields)]
enum DaemonRequest {
    Ping {
        #[serde(default)]
        id: Option<String>,
    },
    Evict {
        #[serde(default)]
        id: Option<String>,
    },
    Compile(Box<CompileJobRequest>),
    CompileAndAudit(Box<CompileJobRequest>),
    CompileAndAuditInputEvidence(Box<CompileJobRequest>),
    CompileSourceMap(Box<CompileJobRequest>),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompileJobRequest {
    #[serde(default)]
    id: Option<String>,
    root: PathBuf,
    package_path: PathBuf,
    #[serde(default)]
    package_cache_path: Option<PathBuf>,
    target: String,
    #[serde(default)]
    entry: Option<PathBuf>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    fonts: Vec<PathBuf>,
    #[serde(default)]
    ignore_system_fonts: bool,
    #[serde(default)]
    inputs: Vec<(String, String)>,
    #[serde(default)]
    creation_timestamp: Option<i64>,
    #[serde(default)]
    overlays: Vec<OverlaySpec>,
    #[serde(default)]
    output_path: Option<PathBuf>,
    #[serde(default)]
    normalized_output_path: Option<PathBuf>,
    #[serde(default)]
    validate_only: bool,
    #[serde(default)]
    source_map: Option<SourceMapRequest>,
    #[serde(default)]
    preliminary_map_path: Option<PathBuf>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SourceMapRequest {
    baseline_path: PathBuf,
    carriers_path: PathBuf,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CompileMode {
    Plain,
    Audit,
    AuditWithEvidence,
    SourceMap,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OverlaySpec {
    path: PathBuf,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    content_base64: Option<String>,
    #[serde(default)]
    content_path: Option<PathBuf>,
}

type InputDigests = BTreeMap<String, (usize, String)>;

#[derive(Debug, Default, Serialize)]
struct InputEvidence {
    files: InputDigests,
    fonts: InputDigests,
    #[serde(rename = "observedPaths")]
    observed_paths: BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DaemonResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    protocol: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    returncode: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stderr: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dependencies: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_evidence: Option<InputEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    compile_millis: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audit_millis: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audit_report: Option<AuditReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    universes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rss_bytes: Option<u64>,
    #[serde(default)]
    restart_recommended: bool,
}

impl DaemonResponse {
    fn error(id: Option<String>, message: impl Into<String>, rss_bytes: Option<u64>) -> Self {
        Self {
            ok: false,
            id,
            protocol: None,
            error: Some(message.into()),
            returncode: None,
            stderr: None,
            dependencies: None,
            input_evidence: None,
            compile_millis: None,
            audit_millis: None,
            revision: None,
            audit_report: None,
            universes: None,
            rss_bytes,
            restart_recommended: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct FontKey {
    font_paths: Vec<PathBuf>,
    ignore_system_fonts: bool,
    generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct UniverseKey {
    root: PathBuf,
    package_path: PathBuf,
    package_cache_path: Option<PathBuf>,
    font_key: FontKey,
    html_target: bool,
    source_map: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ObservedFileState {
    Unobserved,
    Missing,
    Present {
        modified: Option<SystemTime>,
        len: u64,
        content_hash: Option<u64>,
    },
}

struct UniverseSlot {
    key: UniverseKey,
    universe: TypstSystemUniverse,
    observed: HashMap<PathBuf, ObservedFileState>,
    carrier_overlays: HashMap<PathBuf, Bytes>,
    had_error: bool,
    last_used: u64,
}

impl UniverseSlot {
    fn update_carrier_overlays(&mut self, next: HashMap<PathBuf, Bytes>) -> Result<()> {
        let result = self.universe.increment_revision(|world| {
            for path in self
                .carrier_overlays
                .keys()
                .filter(|path| !next.contains_key(*path))
            {
                world.unmap_shadow(path)?;
            }
            for (path, bytes) in &next {
                if self.carrier_overlays.get(path) != Some(bytes) {
                    world.map_shadow(path, bytes.clone())?;
                }
            }
            Ok::<(), typst::diag::FileError>(())
        });
        if let Err(error) = result {
            self.had_error = true;
            return Err(anyhow!(
                "failed to synchronize source-map overlays: {error}"
            ));
        }
        self.carrier_overlays = next;
        Ok(())
    }
}

struct ShadowCleanupGuard<'a> {
    universe: &'a mut TypstSystemUniverse,
    mapped_paths: Vec<PathBuf>,
}

impl<'a> ShadowCleanupGuard<'a> {
    fn new(universe: &'a mut TypstSystemUniverse) -> Self {
        Self {
            universe,
            mapped_paths: Vec::new(),
        }
    }

    fn map(&mut self, path: PathBuf, bytes: Bytes) -> Result<()> {
        self.universe
            .map_shadow(&path, bytes)
            .map_err(|err| anyhow!("failed to map shadow {}: {err}", path.display()))?;
        if !self.mapped_paths.contains(&path) {
            self.mapped_paths.push(path);
        }
        Ok(())
    }
}

impl Drop for ShadowCleanupGuard<'_> {
    fn drop(&mut self) {
        if self.mapped_paths.is_empty() {
            return;
        }
        let paths = std::mem::take(&mut self.mapped_paths);
        self.universe.increment_revision(|w| {
            let mut vfs = w.vfs();
            for path in &paths {
                let _ = vfs.unmap_shadow(path);
            }
        });
    }
}

struct ResidentCompilerServer {
    fonts: HashMap<FontKey, Arc<FontResolverImpl>>,
    slots: Vec<UniverseSlot>,
    max_universes: usize,
    max_rss_bytes: u64,
    clock: u64,
}

impl ResidentCompilerServer {
    fn new(max_universes: usize, max_rss_mb: u64) -> Self {
        Self {
            fonts: HashMap::new(),
            slots: Vec::new(),
            max_universes: max_universes.max(1),
            max_rss_bytes: max_rss_mb.saturating_mul(1024 * 1024),
            clock: 0,
        }
    }

    fn current_rss_bytes() -> Option<u64> {
        let snap = tinymist_std::performance::MemorySnapshot::capture();
        snap.physical_footprint_bytes.or(snap.resident_bytes)
    }

    fn restart_recommended(&self, rss_bytes: Option<u64>) -> bool {
        self.max_rss_bytes > 0 && rss_bytes.is_some_and(|rss| rss >= self.max_rss_bytes)
    }

    fn resolve_fonts(&mut self, key: &FontKey) -> Result<Arc<FontResolverImpl>> {
        if let Some(existing) = self.fonts.get(key) {
            return Ok(existing.clone());
        }
        let resolver = Arc::new(SystemUniverseBuilder::resolve_fonts(CompileFontArgs {
            font_paths: key.font_paths.clone(),
            ignore_system_fonts: key.ignore_system_fonts,
        })?);
        self.fonts.retain(|existing, _| {
            existing.font_paths != key.font_paths
                || existing.ignore_system_fonts != key.ignore_system_fonts
        });
        self.fonts.insert(key.clone(), resolver.clone());
        Ok(resolver)
    }

    fn acquire_slot(&mut self, key: UniverseKey) -> Result<usize> {
        self.clock = self.clock.wrapping_add(1);
        if let Some(idx) = self.slots.iter().position(|slot| slot.key == key) {
            // Failed evaluations can cache missing files that never reached the
            // dependency graph. Start the next request with a fresh filesystem view.
            if self.slots[idx].had_error {
                self.slots.swap_remove(idx);
            } else {
                self.slots[idx].last_used = self.clock;
                return Ok(idx);
            }
        }

        let font_resolver = self.resolve_fonts(&key.font_key)?;
        if self.slots.len() >= self.max_universes
            && let Some((evict_idx, _)) = self
                .slots
                .iter()
                .enumerate()
                .min_by_key(|(_, slot)| slot.last_used)
        {
            self.slots.swap_remove(evict_idx);
        }

        let pkg_args = CompilePackageArgs {
            package_path: Some(key.package_path.clone()),
            package_cache_path: key.package_cache_path.clone(),
        };
        let registry = Arc::new(SystemUniverseBuilder::resolve_package(
            None,
            Some(&pkg_args),
        ));
        let resolver = Arc::new(RegistryPathMapper::new(registry.clone()));
        let features = if key.html_target {
            Features::from_iter([typst::Feature::Html])
        } else {
            Features::default()
        };
        let universe = TypstSystemUniverse::new_raw(
            EntryState::new_workspace(key.root.as_path().into()),
            features,
            Some(Arc::new(LazyHash::new(Dict::new()))),
            Vfs::new(resolver, SystemAccessModel {}),
            registry,
            font_resolver,
            None,
        );
        self.slots.push(UniverseSlot {
            key,
            universe,
            observed: HashMap::new(),
            carrier_overlays: HashMap::new(),
            had_error: false,
            last_used: self.clock,
        });
        Ok(self.slots.len() - 1)
    }

    fn evict_all(&mut self) {
        self.slots.clear();
        self.fonts.clear();
        comemo::evict(0);
    }

    fn handle_line(&mut self, line: &str) -> DaemonResponse {
        let rss_before = Self::current_rss_bytes();
        let parsed: DaemonRequest = match serde_json::from_str(line) {
            Ok(req) => req,
            Err(err) => {
                return DaemonResponse::error(
                    None,
                    format!("invalid request JSON: {err}"),
                    rss_before,
                );
            }
        };

        match parsed {
            DaemonRequest::Ping { id } => {
                let rss = Self::current_rss_bytes();
                DaemonResponse {
                    ok: true,
                    id,
                    protocol: Some(PROTOCOL_VERSION),
                    error: None,
                    returncode: None,
                    stderr: None,
                    dependencies: None,
                    input_evidence: None,
                    compile_millis: None,
                    audit_millis: None,
                    revision: None,
                    audit_report: None,
                    universes: Some(self.slots.len()),
                    rss_bytes: rss,
                    restart_recommended: self.restart_recommended(rss),
                }
            }
            DaemonRequest::Evict { id } => {
                self.evict_all();
                let rss = Self::current_rss_bytes();
                DaemonResponse {
                    ok: true,
                    id,
                    protocol: Some(PROTOCOL_VERSION),
                    error: None,
                    returncode: None,
                    stderr: None,
                    dependencies: None,
                    input_evidence: None,
                    compile_millis: None,
                    audit_millis: None,
                    revision: None,
                    audit_report: None,
                    universes: Some(0),
                    rss_bytes: rss,
                    restart_recommended: self.restart_recommended(rss),
                }
            }
            DaemonRequest::Compile(req) => self.execute_job(*req, CompileMode::Plain),
            DaemonRequest::CompileAndAudit(req) => self.execute_job(*req, CompileMode::Audit),
            DaemonRequest::CompileAndAuditInputEvidence(req) => {
                self.execute_job(*req, CompileMode::AuditWithEvidence)
            }
            DaemonRequest::CompileSourceMap(req) => self.execute_job(*req, CompileMode::SourceMap),
        }
    }

    fn execute_job(&mut self, req: CompileJobRequest, mode: CompileMode) -> DaemonResponse {
        let request_id = req.id.clone();
        match self.execute_job_inner(req, mode) {
            Ok(mut response) => {
                comemo::evict(COMEMO_EVICT_MAX_AGE);
                let rss = Self::current_rss_bytes();
                response.rss_bytes = rss;
                response.restart_recommended = self.restart_recommended(rss);
                response
            }
            Err(err) => {
                comemo::evict(COMEMO_EVICT_MAX_AGE);
                let rss = Self::current_rss_bytes();
                let mut resp = DaemonResponse::error(request_id, format!("{err:#}"), rss);
                resp.restart_recommended = self.restart_recommended(rss);
                resp
            }
        }
    }

    fn execute_job_inner(
        &mut self,
        req: CompileJobRequest,
        mode: CompileMode,
    ) -> Result<DaemonResponse> {
        let html_target = match req.target.as_str() {
            "html" => true,
            "pdf" => false,
            other => bail!("unsupported compiler target: {other}"),
        };
        let fuse_audit = matches!(mode, CompileMode::Audit | CompileMode::AuditWithEvidence);
        let source_map = mode == CompileMode::SourceMap;
        ensure!(
            mode == CompileMode::Plain || html_target,
            "this operation requires target='html'"
        );
        ensure!(
            source_map == req.source_map.is_some(),
            "compile-source-map requires sourceMap metadata"
        );
        if req.entry.is_some() == req.source.is_some() {
            bail!("specify exactly one of entry or source");
        }
        if !fuse_audit && req.output_path.is_none() {
            bail!("compile requires outputPath");
        }
        if fuse_audit && req.normalized_output_path.is_none() {
            bail!("compile-and-audit requires normalizedOutputPath");
        }

        let root = req
            .root
            .canonicalize()
            .with_context(|| format!("failed to canonicalize root {}", req.root.display()))?;
        ensure!(root.is_dir(), "root {} is not a directory", root.display());

        let package_path = req.package_path.canonicalize().with_context(|| {
            format!(
                "failed to canonicalize packagePath {}",
                req.package_path.display()
            )
        })?;
        ensure!(
            package_path.is_dir(),
            "packagePath {} is not a directory",
            package_path.display()
        );

        let package_cache_path = match &req.package_cache_path {
            Some(path) if path.exists() => Some(path.canonicalize()?),
            Some(path) => Some(path.clone()),
            None => None,
        };

        let mut canonical_fonts = Vec::with_capacity(req.fonts.len());
        for font in &req.fonts {
            let resolved = font
                .canonicalize()
                .with_context(|| format!("configured font path unavailable: {}", font.display()))?;
            canonical_fonts.push(resolved);
        }

        let wrapper_path = root.join(RESIDENT_WRAPPER_NAME);
        let entry_path = if let Some(entry) = &req.entry {
            resolve_workspace_member(&root, entry)?
        } else {
            ensure!(
                !wrapper_path.exists(),
                "reserved wrapper path already exists: {}",
                wrapper_path.display()
            );
            wrapper_path.clone()
        };

        let mut prepared_overlays = Vec::with_capacity(req.overlays.len());
        for item in &req.overlays {
            let overlay_target = resolve_workspace_member(&root, &item.path)?;
            ensure!(
                overlay_target != wrapper_path,
                "overlay cannot target reserved wrapper path"
            );
            let bytes = decode_overlay_bytes(item)?;
            prepared_overlays.push((overlay_target, bytes));
        }

        let key = UniverseKey {
            root: root.clone(),
            package_path,
            package_cache_path,
            font_key: FontKey {
                generation: font_generation(&canonical_fonts),
                font_paths: canonical_fonts,
                ignore_system_fonts: req.ignore_system_fonts,
            },
            html_target,
            source_map,
        };
        let slot_idx = self.acquire_slot(key)?;
        let slot = &mut self.slots[slot_idx];

        refresh_disk_changes(slot);
        if source_map {
            slot.update_carrier_overlays(prepared_overlays.drain(..).collect())?;
        }

        let mut dict = Dict::new();
        for (k, v) in &req.inputs {
            dict.insert(k.as_str().into(), v.as_str().into_value());
        }
        let inputs = Arc::new(LazyHash::new(dict));

        slot.universe
            .increment_revision(|w| {
                w.set_inputs(inputs);
                w.set_creation_timestamp(req.creation_timestamp);
                w.set_entry_file(entry_path.clone().into())
            })
            .map_err(|err| anyhow!("failed to configure universe entry: {err:?}"))?;

        let compile_started = Instant::now();
        let preliminary_path = req
            .preliminary_map_path
            .as_ref()
            .filter(|_| fuse_audit && prepared_overlays.is_empty() && !req.validate_only);
        let mut preliminary = None;
        let (ok, diagnostics, raw_html_or_pdf, depended_paths, input_evidence) = {
            let mut guard = ShadowCleanupGuard::new(&mut slot.universe);
            if let Some(source_text) = &req.source {
                guard.map(
                    wrapper_path.clone(),
                    Bytes::from_string(source_text.clone()),
                )?;
            }
            for (target_path, bytes) in prepared_overlays {
                guard.map(target_path, bytes)?;
            }

            let world = guard.universe.snapshot();
            let mut diagnostics = String::new();
            let output: Result<EitherArtifact, typst::ecow::EcoVec<SourceDiagnostic>> =
                if html_target {
                    let compiled = CompilationTask::<TypstHtmlDocument>::execute(&world);
                    append_diagnostics(&mut diagnostics, "warning", &compiled.warnings);
                    compiled.output.and_then(|mut doc| {
                        let options = typst_html::HtmlOptions::default();
                        let html = typst_html::html(&doc, &options)?;
                        if preliminary_path.is_some() && !html.contains(PRELIMINARY_ATTRIBUTE) {
                            let carriers = preliminary_spans(
                                Arc::make_mut(&mut doc).root_mut(),
                                &world,
                                &root,
                            );
                            if !carriers.ranges.is_empty()
                                && let Ok(annotated) = typst_html::html(&doc, &options)
                            {
                                preliminary = Some((annotated, carriers));
                            }
                        }
                        Ok(EitherArtifact::Html(html))
                    })
                } else {
                    let options = pdf_options(None, &[], false, req.creation_timestamp)
                        .map_err(|err| anyhow!("invalid PDF export options: {err}"))?;
                    let compiled = CompilationTask::<TypstPagedDocument>::execute(&world);
                    append_diagnostics(&mut diagnostics, "warning", &compiled.warnings);
                    compiled
                        .output
                        .and_then(|doc| typst_pdf::pdf(&doc, &options).map(EitherArtifact::Pdf))
                };

            let input_evidence = if mode == CompileMode::AuditWithEvidence && output.is_ok() {
                collect_input_evidence(&world, &wrapper_path, &slot.key.font_key.font_paths)
            } else {
                None
            };
            let depended = world
                .depended_fs_paths()
                .into_iter()
                .map(|p| PathBuf::from(p.as_ref()))
                .filter(|p| p != &wrapper_path)
                .collect::<Vec<_>>();

            match output {
                Ok(artifact) => (true, diagnostics, Some(artifact), depended, input_evidence),
                Err(errors) => {
                    append_diagnostics(&mut diagnostics, "error", &errors);
                    (false, diagnostics, None, depended, None)
                }
            }
        };
        let compile_millis = compile_started.elapsed().as_millis() as u64;

        slot.had_error = !ok;
        for path in &depended_paths {
            // The file could have changed after Typst read it. A dependency
            // first seen in this run needs an unconditional refresh next time.
            slot.observed
                .entry(path.clone())
                .or_insert(ObservedFileState::Unobserved);
        }

        let mut dep_strings = Vec::with_capacity(depended_paths.len());
        for path in depended_paths {
            let text = path.to_string_lossy().into_owned();
            if !dep_strings.contains(&text) {
                dep_strings.push(text);
            }
        }

        if !ok {
            return Ok(DaemonResponse {
                ok: true,
                id: req.id,
                protocol: None,
                error: None,
                returncode: Some(1),
                stderr: Some(diagnostics),
                dependencies: Some(dep_strings),
                input_evidence: None,
                compile_millis: Some(compile_millis),
                audit_millis: None,
                revision: None,
                audit_report: None,
                universes: None,
                rss_bytes: None,
                restart_recommended: false,
            });
        }

        let artifact = raw_html_or_pdf.expect("artifact present when ok is true");
        if fuse_audit {
            let EitherArtifact::Html(raw_html) = artifact else {
                unreachable!("fuse_audit implies html_target");
            };
            if let Some(raw_out) = &req.output_path {
                write_atomic_or_direct(raw_out, raw_html.as_bytes())?;
            }
            let audit_started = Instant::now();
            let audited = normalize_and_audit(&raw_html, &diagnostics, req.validate_only)
                .context("HTML normalization/audit failed")?;
            let audit_millis = audit_started.elapsed().as_millis() as u64;
            let norm_out = req
                .normalized_output_path
                .as_ref()
                .expect("checked normalizedOutputPath");
            write_atomic_or_direct(norm_out, audited.html.as_bytes())?;
            if let Some(path) = preliminary_path {
                let mapping = preliminary
                    .filter(|_| audited.report.content_gate_passed)
                    .and_then(|(annotated, carriers)| {
                        extract_source_map(&audited.html, &annotated, &carriers, false).ok()
                    })
                    .map(|result| result.source_map)
                    .unwrap_or_default();
                write_atomic_or_direct(path, &serde_json::to_vec(&mapping)?)?;
            }
            Ok(DaemonResponse {
                ok: true,
                id: req.id,
                protocol: None,
                error: None,
                returncode: Some(0),
                stderr: Some(diagnostics),
                dependencies: Some(dep_strings),
                input_evidence,
                compile_millis: Some(compile_millis),
                audit_millis: Some(audit_millis),
                revision: Some(audited.revision),
                audit_report: Some(audited.report),
                universes: None,
                rss_bytes: None,
                restart_recommended: false,
            })
        } else {
            let out = req.output_path.as_ref().expect("checked outputPath");
            let mut extract_millis = None;
            match &artifact {
                EitherArtifact::Html(html) => {
                    if let Some(source_map) = req.source_map {
                        let baseline = fs::read_to_string(source_map.baseline_path)?;
                        let carriers: SourceCarriersInput =
                            serde_json::from_slice(&fs::read(source_map.carriers_path)?)?;
                        let extract_started = Instant::now();
                        let mapping = extract_source_map(&baseline, html, &carriers, false)?;
                        extract_millis = Some(extract_started.elapsed().as_millis() as u64);
                        write_atomic_or_direct(out, &serde_json::to_vec(&mapping)?)?;
                    } else {
                        write_atomic_or_direct(out, html.as_bytes())?;
                    }
                }
                EitherArtifact::Pdf(pdf) => write_atomic_or_direct(out, pdf)?,
            }
            Ok(DaemonResponse {
                ok: true,
                id: req.id,
                protocol: None,
                error: None,
                returncode: Some(0),
                stderr: Some(diagnostics),
                dependencies: Some(dep_strings),
                input_evidence: None,
                compile_millis: Some(compile_millis),
                audit_millis: extract_millis,
                revision: None,
                audit_report: None,
                universes: None,
                rss_bytes: None,
                restart_recommended: false,
            })
        }
    }
}

/// Collect from the compiled world's resident caches while its shadows are mapped.
fn collect_input_evidence(
    world: &TypstSystemWorld,
    wrapper: &Path,
    font_roots: &[PathBuf],
) -> Option<InputEvidence> {
    let mut evidence = InputEvidence::default();
    let mut remaining = MAX_EVIDENCE_BYTES;
    let mut remaining_paths = MAX_EVIDENCE_PATH_BYTES;
    let ids = world.depended_files();
    if ids.len() > MAX_EVIDENCE_FILES + 1 || font_roots.len() > MAX_EVIDENCE_FILES {
        return None;
    }

    let mut record = |digests: &mut InputDigests,
                      path: &Path,
                      bytes: &[u8],
                      observed: Option<&Path>|
     -> Option<()> {
        let name = path
            .to_str()
            .filter(|name| name.len() <= MAX_EVIDENCE_PATH)?;
        remaining = remaining.checked_sub(bytes.len())?;
        remaining_paths = remaining_paths.checked_sub(name.len())?;
        if let Some(observed) = observed {
            remaining_paths = remaining_paths.checked_sub(observed.to_str()?.len())?;
        }
        let digest = (bytes.len(), sha256_hex(bytes));
        if let Some(previous) = digests.insert(name.to_owned(), digest.clone())
            && previous != digest
        {
            return None;
        }
        Some(())
    };

    for id in ids {
        let observed = world.vfs().observed_file(id);
        let path = match &observed {
            Some(file) => file.requested.clone(),
            // Unproven inputs may retain byte diagnostics without authorizing Flow.
            None => world.path_for_id(id).ok()?.to_err().ok()?.into(),
        };
        if id == world.main() && path.as_ref() == wrapper {
            continue;
        }
        let bytes = match &observed {
            Some(file) => file.bytes.clone(),
            None => world.vfs().read(id).ok()?,
        };
        let canonical = observed.as_ref().map(|file| file.path.as_ref());
        record(&mut evidence.files, &path, bytes.as_slice(), canonical)?;
        if let Some(canonical) = canonical {
            let canonical = canonical
                .to_str()
                .filter(|name| name.len() <= MAX_EVIDENCE_PATH)?;
            if let Some(prior) = evidence
                .observed_paths
                .insert(path.to_str()?.to_owned(), canonical.to_owned())
                && prior != canonical
            {
                return None;
            }
        }
    }
    if evidence.files.len() > MAX_EVIDENCE_FILES {
        return None;
    }
    if !font_roots.is_empty() {
        let resolver = &world.font_resolver;
        if resolver.len() > MAX_EVIDENCE_FILES {
            return None;
        }
        for (info, slot) in resolver.fonts() {
            let Some(DataSource::Fs(source)) = slot.description.as_deref() else {
                continue;
            };
            let path = Path::new(&source.path);
            if !font_roots.iter().any(|root| path.starts_with(root)) {
                continue;
            }
            // Loading another face now would only attest to a post-compile
            // read. Require the indexed face and loaded bytes to agree.
            let font = slot.get_uninitialized().flatten()?;
            if font.info() != info {
                return None;
            }
            record(&mut evidence.fonts, path, font.data().as_slice(), None)?;
            if evidence.files.len() + evidence.fonts.len() > MAX_EVIDENCE_FILES {
                return None;
            }
        }
    }
    Some(evidence)
}

const PRELIMINARY_ATTRIBUTE: &str = "data-flow-preliminary-source";
const MAX_PRELIMINARY_RANGES: usize = 256;

fn preliminary_spans(
    element: &mut HtmlElement,
    world: &TypstSystemWorld,
    root: &Path,
) -> SourceCarriersInput {
    let mut files = HashMap::new();
    let mut carriers = SourceCarriersInput {
        attribute: PRELIMINARY_ATTRIBUTE.to_owned(),
        navigation_attribute: "data-flow-unused-preliminary-navigation".to_owned(),
        ranges: Default::default(),
        navigation_sources: Default::default(),
        annotated_normalized: false,
    };
    collect_plain_spans(element, world, root, &mut files, &mut carriers);
    carriers
}

struct SavedSource {
    path: PathBuf,
    source: Source,
    digest: String,
    line_offsets: Vec<usize>,
}

impl SavedSource {
    fn open(world: &TypstSystemWorld, root: &Path, id: FileId) -> Option<Self> {
        let path = world
            .path_for_id(id)
            .ok()?
            .to_err()
            .ok()?
            .canonicalize()
            .ok()?;
        if !path.starts_with(root)
            || path == root.join(RESIDENT_WRAPPER_NAME)
            || path.extension()?.to_str()? != "typ"
            || world.id_for_path(&path) != Some(id)
        {
            return None;
        }
        let source = world.source(id).ok()?;
        let raw = world.file(id).ok()?;
        if raw.as_slice() != source.text().as_bytes()
            || raw.len() as u64 > MAX_HASHED_WORKSPACE_FILE_BYTES
        {
            return None;
        }

        let lines = source.lines();
        let mut line_offsets = Vec::with_capacity(lines.len_lines());
        let mut offset = 0;
        for index in 0..lines.len_lines() {
            line_offsets.push(offset);
            offset += source
                .text()
                .get(lines.line_to_range(index)?)?
                .chars()
                .count();
        }
        Some(Self {
            path,
            source,
            digest: sha256_hex(raw.as_slice()),
            line_offsets,
        })
    }

    fn char_offset(&self, byte: usize) -> Option<usize> {
        let (line, column) = self.source.lines().byte_to_line_column(byte)?;
        Some(self.line_offsets.get(line)? + column)
    }
}

fn collect_plain_spans(
    element: &mut HtmlElement,
    world: &TypstSystemWorld,
    root: &Path,
    files: &mut HashMap<FileId, Option<SavedSource>>,
    carriers: &mut SourceCarriersInput,
) {
    if carriers.ranges.len() >= MAX_PRELIMINARY_RANGES {
        return;
    }
    let name = element.tag.resolve();
    let note_targets = HtmlAttr::intern("data-flow-targets").expect("valid attribute");
    if matches!(
        name.as_ref(),
        "nav" | "math" | "svg" | "head" | "script" | "style"
    ) || element.attrs.get(note_targets).is_some()
    {
        return;
    }
    if matches!(name.as_ref(), "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
        let mut children = element
            .children
            .iter()
            .filter(|node| !matches!(node, HtmlNode::Tag(_)));
        if let Some(HtmlNode::Text(text, span)) = children.next()
            && children.next().is_none()
            && !text.is_empty()
            && let Some(range) = saved_text_range(text, *span, world, root, files)
        {
            let id = carriers.ranges.len().to_string();
            let marker_attr = HtmlAttr::intern(PRELIMINARY_ATTRIBUTE).expect("valid marker");
            let edge_attr = HtmlAttr::intern("data-flow-source-edge").expect("valid marker edge");
            let marker = |edge| {
                let mut span = HtmlElement::new(tag::span);
                span.attrs.push(marker_attr, id.as_str());
                span.attrs.push(edge_attr, edge);
                HtmlNode::Element(span)
            };
            element.children.insert(0, marker("start"));
            element.children.push(marker("end"));
            carriers.ranges.insert(id, range);
        }
        return;
    }
    for child in element.children.make_mut() {
        if let HtmlNode::Element(child) = child {
            collect_plain_spans(child, world, root, files, carriers);
        }
    }
}

fn saved_text_range(
    text: &str,
    span: Span,
    world: &TypstSystemWorld,
    root: &Path,
    files: &mut HashMap<FileId, Option<SavedSource>>,
) -> Option<CarrierSourceRange> {
    let id = span.id()?;
    let file = files
        .entry(id)
        .or_insert_with(|| SavedSource::open(world, root, id))
        .as_ref()?;
    let node = file.source.find(span)?;
    let bytes = node.range();
    if node.kind() != SyntaxKind::Text || file.source.text().get(bytes.clone())? != text {
        return None;
    }
    let start = file.char_offset(bytes.start)?;
    let length = text.chars().count();
    Some(CarrierSourceRange {
        path: file.path.to_str()?.to_owned(),
        source_hash: file.digest.clone(),
        start,
        end: start + length,
        kind: "text".to_owned(),
    })
}

enum EitherArtifact {
    Html(String),
    Pdf(Vec<u8>),
}

fn resolve_workspace_member(canonical_root: &Path, candidate: &Path) -> Result<PathBuf> {
    if candidate
        .components()
        .any(|comp| matches!(comp, Component::ParentDir))
    {
        bail!(
            "workspace path cannot traverse parent directories: {}",
            candidate.display()
        );
    }
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_root.join(candidate)
    };
    // Canonicalize the deepest existing ancestor so non-existent overlay files inside
    // existing subdirectories still verify symlink containment within `canonical_root`.
    let mut probe = joined.as_path();
    let mut tail = Vec::new();
    while !probe.exists() {
        let name = probe
            .file_name()
            .ok_or_else(|| anyhow!("cannot resolve workspace path {}", candidate.display()))?;
        tail.push(name.to_os_string());
        probe = probe
            .parent()
            .ok_or_else(|| anyhow!("cannot resolve workspace path {}", candidate.display()))?;
    }
    let mut resolved = probe.canonicalize()?;
    for part in tail.into_iter().rev() {
        resolved.push(part);
    }
    ensure!(
        resolved.starts_with(canonical_root) && resolved != canonical_root,
        "path {} resolves outside workspace root {}",
        candidate.display(),
        canonical_root.display()
    );
    // VFS paths identify the names Typst reads, including an in-root alias.
    // The resolved path above is used for containment.
    if joined.starts_with(canonical_root) {
        Ok(joined.components().collect())
    } else {
        Ok(resolved)
    }
}

fn decode_overlay_bytes(item: &OverlaySpec) -> Result<Bytes> {
    let sources = usize::from(item.content.is_some())
        + usize::from(item.content_base64.is_some())
        + usize::from(item.content_path.is_some());
    ensure!(
        sources == 1,
        "overlay for {} must provide exactly one of content, contentBase64, or contentPath",
        item.path.display()
    );
    if let Some(text) = &item.content {
        return Ok(Bytes::from_string(text.clone()));
    }
    if let Some(b64) = &item.content_base64 {
        let decoded = BASE64
            .decode(b64)
            .with_context(|| format!("invalid base64 overlay for {}", item.path.display()))?;
        return Ok(Bytes::new(decoded));
    }
    let path = item.content_path.as_ref().expect("checked content_path");
    let data = fs::read(path)
        .with_context(|| format!("failed to read overlay contentPath {}", path.display()))?;
    Ok(Bytes::new(data))
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn font_generation(paths: &[PathBuf]) -> u64 {
    let mut hash = DefaultHasher::new();
    for path in paths {
        for entry in walkdir::WalkDir::new(path)
            .follow_links(true)
            .sort_by_file_name()
        {
            match entry {
                Ok(entry) => {
                    entry.path().hash(&mut hash);
                    if let Ok(metadata) = entry.metadata() {
                        metadata.len().hash(&mut hash);
                        metadata.modified().ok().hash(&mut hash);
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::MetadataExt;
                            (metadata.ino(), metadata.ctime(), metadata.ctime_nsec())
                                .hash(&mut hash);
                        }
                    }
                }
                Err(_) => 0u8.hash(&mut hash),
            }
        }
    }
    hash.finish()
}

fn inspect_disk_file(root: &Path, path: &Path) -> ObservedFileState {
    let Ok(meta) = fs::metadata(path) else {
        return ObservedFileState::Missing;
    };
    if !meta.is_file() {
        return ObservedFileState::Missing;
    }
    let len = meta.len();
    let content_hash = if path.starts_with(root) && len <= MAX_HASHED_WORKSPACE_FILE_BYTES {
        match fs::read(path) {
            Ok(bytes) => Some(hash_bytes(&bytes)),
            Err(_) => return ObservedFileState::Missing,
        }
    } else {
        None
    };
    ObservedFileState::Present {
        modified: meta.modified().ok(),
        len,
        content_hash,
    }
}

fn refresh_disk_changes(slot: &mut UniverseSlot) {
    let mut removes: Vec<ImmutPath> = Vec::new();
    for (path, previous) in &mut slot.observed {
        let current = inspect_disk_file(&slot.key.root, path);
        if current != *previous {
            removes.push(path.as_path().into());
            *previous = current;
        }
    }
    if !removes.is_empty() {
        // Invalidate cached disk data and let the next read go to the filesystem.
        // Notification inserts pin bytes until explicitly removed.
        slot.universe.increment_revision(|world| {
            world.vfs().notify_fs_changes(FileChangeSet {
                removes,
                inserts: Vec::new(),
            });
        });
    }
}

fn append_diagnostics(output: &mut String, severity: &str, diagnostics: &[SourceDiagnostic]) {
    for diagnostic in diagnostics {
        let message = &diagnostic.message;
        output.push_str(&format!("{severity}: {message}\n"));
        for hint in &diagnostic.hints {
            let hint_msg = &hint.v;
            output.push_str(&format!("  hint: {hint_msg}\n"));
        }
    }
}

fn write_atomic_or_direct(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, bytes).with_context(|| format!("failed to write {}", path.display()))
}

fn configure_rayon_pool(jobs: Option<usize>) {
    let default_jobs = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .clamp(1, 4);
    let threads = jobs.unwrap_or(default_jobs).clamp(1, 8);
    let builder = rayon::ThreadPoolBuilder::new().num_threads(threads);
    #[cfg(target_os = "macos")]
    let builder = builder.start_handler(|_| {
        tinymist_std::performance::initialize_worker(
            tinymist_std::performance::WorkClass::Interactive,
        );
    });
    let _ = builder.build_global();
}

fn read_bounded_line<R: BufRead>(reader: &mut R, buffer: &mut String) -> Result<bool> {
    buffer.clear();
    let mut limited = reader.take(MAX_REQUEST_LINE_BYTES + 1);
    let count = limited.read_line(buffer)?;
    if count == 0 {
        return Ok(false);
    }
    if count as u64 > MAX_REQUEST_LINE_BYTES && !buffer.ends_with('\n') {
        bail!("NDJSON request line exceeds {MAX_REQUEST_LINE_BYTES} bytes");
    }
    Ok(true)
}

/// Execute `flow-engine reader-compile` (`capability` or `serve`).
pub fn reader_compile_main(args: &ReaderCompileArgs) -> Result<()> {
    match &args.cmd {
        ReaderCompileCommands::Capability => {
            let stdout = std::io::stdout();
            let mut writer = BufWriter::new(stdout.lock());
            serde_json::to_writer(
                &mut writer,
                &CapabilityResponse {
                    protocol: PROTOCOL_VERSION,
                    operations: SUPPORTED_OPERATIONS,
                },
            )?;
            writer.write_all(b"\n")?;
            writer.flush()?;
            Ok(())
        }
        ReaderCompileCommands::Serve(serve) => {
            configure_rayon_pool(serve.jobs);
            let stdin = std::io::stdin();
            let stdout = std::io::stdout();
            let mut reader = BufReader::new(stdin.lock());
            let mut writer = BufWriter::new(stdout.lock());
            let mut server = ResidentCompilerServer::new(serve.max_universes, serve.max_rss_mb);
            let mut line = String::new();
            while read_bounded_line(&mut reader, &mut line)? {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let response = server.handle_line(trimmed);
                serde_json::to_writer(&mut writer, &response)?;
                writer.write_all(b"\n")?;
                writer.flush()?;
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    fn temp_workspace(name: &str) -> PathBuf {
        let unique = format!(
            "flow-reader-compile-{name}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(dir.join("root")).unwrap();
        fs::create_dir_all(dir.join("packages")).unwrap();
        fs::create_dir_all(dir.join("out")).unwrap();
        dir
    }

    #[test]
    fn clap_parses_capability_and_serve_subcommands() {
        let cap = ReaderCompileArgs::try_parse_from(["reader-compile", "capability"]).unwrap();
        assert!(cap.is_capability_only());

        let serve = ReaderCompileArgs::try_parse_from([
            "reader-compile",
            "serve",
            "--jobs",
            "2",
            "--max-universes",
            "3",
            "--max-rss-mb",
            "2048",
        ])
        .unwrap();
        assert!(!serve.is_capability_only());
    }

    #[test]
    fn audited_input_evidence_uses_shadow_and_resident_package_bytes() {
        let base = temp_workspace("input-evidence");
        let root = base.join("root");
        let packages = base.join("packages");
        let main = root.join("main.typ");
        let package = packages.join("local/fixture/0.1.0");
        fs::create_dir_all(&package).unwrap();
        fs::write(
            package.join("typst.toml"),
            "[package]\nname = \"fixture\"\nversion = \"0.1.0\"\nentrypoint = \"lib.typ\"\n",
        )
        .unwrap();
        let lib = package.join("lib.typ");
        let old = b"Cached package.";
        let new = b"Edited package.";
        fs::write(&lib, old).unwrap();
        fs::write(&main, "#include \"@local/fixture:0.1.0\"").unwrap();

        let output = base.join("out/doc.html");
        let mut request = serde_json::json!({
            "op": "compile-and-audit-input-evidence",
            "root": root,
            "packagePath": packages,
            "target": "html",
            "source": "#include \"/main.typ\"",
            "normalizedOutputPath": output,
        });
        let mut server = ResidentCompilerServer::new(2, 4096);
        let evidence = |response: DaemonResponse| {
            assert_eq!(response.returncode, Some(0), "{response:?}");
            assert!(response.audit_report.unwrap().content_gate_passed);
            response.input_evidence.expect("compiled input evidence")
        };
        // The second job establishes the normal resident metadata baseline.
        evidence(server.handle_line(&request.to_string()));
        let before = evidence(server.handle_line(&request.to_string()));
        let lib_key = lib.to_str().unwrap();
        #[cfg(unix)]
        assert_eq!(before.observed_paths[lib_key], lib_key);
        assert_eq!(before.files[lib_key], (old.len(), sha256_hex(old)));
        assert!(
            before
                .files
                .keys()
                .all(|path| !path.ends_with(RESIDENT_WRAPPER_NAME))
        );

        let mut file = fs::File::options().write(true).open(&lib).unwrap();
        let modified = file.metadata().unwrap().modified().unwrap();
        file.write_all(new).unwrap();
        file.set_times(fs::FileTimes::new().set_modified(modified))
            .unwrap();
        drop(file);
        let warm = evidence(server.handle_line(&request.to_string()));
        assert_eq!(warm.files[lib_key], before.files[lib_key]);
        assert!(
            fs::read_to_string(&output)
                .unwrap()
                .contains("Cached package.")
        );

        let shadow = "Shadow source.";
        request["overlays"] = serde_json::json!([{"path": "main.typ", "content": shadow}]);
        let overlay = evidence(server.handle_line(&request.to_string()));
        assert!(!overlay.observed_paths.contains_key(main.to_str().unwrap()));
        assert_eq!(
            overlay.files[main.to_str().unwrap()],
            (shadow.len(), sha256_hex(shadow.as_bytes()))
        );
        assert!(!overlay.files.contains_key(lib_key));
        assert!(fs::read_to_string(&output).unwrap().contains(shadow));

        server.evict_all();
        request.as_object_mut().unwrap().remove("overlays");
        let fresh = evidence(server.handle_line(&request.to_string()));
        assert_eq!(fresh.files[lib_key], (new.len(), sha256_hex(new)));
        assert!(
            fs::read_to_string(&output)
                .unwrap()
                .contains("Edited package.")
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn audited_input_evidence_retains_bom_and_binary_typ_reads() {
        let base = temp_workspace("raw-input-evidence");
        let root = base.join("root");
        fs::create_dir_all(&root).unwrap();
        let packages = base.join("packages");
        fs::create_dir_all(&packages).unwrap();
        let main = root.join("main.typ");
        let binary = root.join("binary.typ");
        let source = b"\xef\xbb\xbf#let data = read(\"binary.typ\", encoding: none)\n#data.len()";
        let data = b"\xff\x00\xef\xbb\xbf";
        fs::write(&main, source).unwrap();
        fs::write(&binary, data).unwrap();
        let request = serde_json::json!({
            "op": "compile-and-audit-input-evidence",
            "root": root,
            "packagePath": packages,
            "target": "html",
            "source": "#include \"/main.typ\"",
            "normalizedOutputPath": base.join("out/doc.html"),
        });
        let response = ResidentCompilerServer::new(2, 4096).handle_line(&request.to_string());
        assert_eq!(response.returncode, Some(0), "{response:?}");
        let files = response.input_evidence.unwrap().files;
        assert_eq!(
            files[main.to_str().unwrap()],
            (source.len(), sha256_hex(source))
        );
        assert_eq!(
            files[binary.to_str().unwrap()],
            (data.len(), sha256_hex(data))
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn incremental_disk_edits_and_overlays_never_leak_shadow_state() {
        let base = temp_workspace("incremental");
        let root = base.join("root");
        let packages = base.join("packages");
        let out = base.join("out");

        fs::write(root.join("main.typ"), "#include \"part.typ\"\n").unwrap();
        fs::write(root.join("part.typ"), "Initial alpha.").unwrap();

        let mut server = ResidentCompilerServer::new(2, 4096);

        // 1. Base HTML compile-and-audit via wrapper source.
        let norm1 = out.join("doc1.html");
        let req1 = serde_json::json!({
            "op": "compile-and-audit",
            "id": "r1",
            "root": root,
            "packagePath": packages,
            "target": "html",
            "source": "#include \"/main.typ\"\n",
            "normalizedOutputPath": norm1,
        });
        let resp1 = server.handle_line(&req1.to_string());
        assert!(resp1.ok, "{resp1:?}");
        assert_eq!(resp1.returncode, Some(0));
        assert!(resp1.audit_report.as_ref().unwrap().content_gate_passed);
        let html1 = fs::read_to_string(&norm1).unwrap();
        assert!(html1.contains("Initial alpha."));
        assert_eq!(
            server.slots[0].observed.get(&root.join("part.typ")),
            Some(&ObservedFileState::Unobserved),
            "a newly encountered file has no pre-compile observation"
        );
        assert!(
            !resp1
                .dependencies
                .as_ref()
                .unwrap()
                .iter()
                .any(|d| d.contains(RESIDENT_WRAPPER_NAME)),
            "wrapper must not appear in dependencies"
        );

        // 2. Temporary shadow overlay (simulating highlight candidate) must not contaminate disk state.
        let norm_overlay = out.join("overlay.html");
        let req_overlay = serde_json::json!({
            "op": "compile-and-audit",
            "id": "r2",
            "root": root,
            "packagePath": packages,
            "target": "html",
            "source": "#include \"/main.typ\"\n",
            "overlays": [
                {
                    "path": "part.typ",
                    "content": "Temporary candidate overlay."
                }
            ],
            "normalizedOutputPath": norm_overlay,
        });
        let resp_overlay = server.handle_line(&req_overlay.to_string());
        assert_eq!(resp_overlay.returncode, Some(0));
        assert!(
            fs::read_to_string(&norm_overlay)
                .unwrap()
                .contains("Temporary candidate overlay.")
        );

        // 3. Re-running without overlay immediately sees original disk content.
        let norm2 = out.join("doc2.html");
        let req2 = serde_json::json!({
            "op": "compile-and-audit",
            "id": "r3",
            "root": root,
            "packagePath": packages,
            "target": "html",
            "source": "#include \"/main.typ\"\n",
            "normalizedOutputPath": norm2,
        });
        let resp2 = server.handle_line(&req2.to_string());
        assert_eq!(resp2.returncode, Some(0));
        assert_eq!(resp2.revision, resp1.revision);
        assert!(
            fs::read_to_string(&norm2)
                .unwrap()
                .contains("Initial alpha.")
        );

        // 4. Same-length rapid on-disk edit ("Initial alpha." -> "Updated omega.") is detected.
        fs::write(root.join("part.typ"), "Updated omega.").unwrap();
        let norm3 = out.join("doc3.html");
        let req3 = serde_json::json!({
            "op": "compile-and-audit",
            "id": "r4",
            "root": root,
            "packagePath": packages,
            "target": "html",
            "source": "#include \"/main.typ\"\n",
            "normalizedOutputPath": norm3,
        });
        let resp3 = server.handle_line(&req3.to_string());
        assert_eq!(resp3.returncode, Some(0));
        assert_ne!(resp3.revision, resp1.revision);
        assert!(
            fs::read_to_string(&norm3)
                .unwrap()
                .contains("Updated omega.")
        );

        // The failing generation must not pin syntax errors or missing inputs.
        fs::write(root.join("part.typ"), "#let broken = (").unwrap();
        assert_eq!(server.handle_line(&req3.to_string()).returncode, Some(1));
        fs::write(root.join("part.typ"), "Recovered after saving.").unwrap();
        let recovered = server.handle_line(&req3.to_string());
        assert_eq!(recovered.returncode, Some(0), "{recovered:?}");
        assert!(
            fs::read_to_string(&norm3)
                .unwrap()
                .contains("Recovered after saving.")
        );

        // 5. PDF target compiles cleanly via entry path.
        let pdf_out = out.join("doc.pdf");
        let req_pdf = serde_json::json!({
            "op": "compile",
            "id": "r5",
            "root": root,
            "packagePath": packages,
            "target": "pdf",
            "entry": "main.typ",
            "creationTimestamp": 0,
            "outputPath": pdf_out,
        });
        let resp_pdf = server.handle_line(&req_pdf.to_string());
        assert_eq!(resp_pdf.returncode, Some(0), "{resp_pdf:?}");
        let pdf = fs::read(&pdf_out).unwrap();
        let date = b"/CreationDate(D:19700101000000Z)";
        assert!(pdf.starts_with(b"%PDF"));
        assert!(pdf.windows(date.len()).any(|window| window == date));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("part.typ", root.join("alias.typ")).unwrap();
            let raw = out.join("alias.html");
            let alias = serde_json::json!({
                "op": "compile",
                "id": "alias",
                "root": root,
                "packagePath": packages,
                "target": "html",
                "source": "#include \"/alias.typ\"",
                "outputPath": raw,
                "overlays": [{"path": "alias.typ", "content": "Read through the alias."}],
            });
            let response = server.handle_line(&alias.to_string());
            assert_eq!(response.returncode, Some(0), "{response:?}");
            assert!(
                fs::read_to_string(&raw)
                    .unwrap()
                    .contains("Read through the alias.")
            );
            assert_eq!(
                fs::read_to_string(root.join("alias.typ")).unwrap(),
                "Recovered after saving."
            );
        }

        // 6. Traversal outside workspace root is rejected.
        let bad_overlay = serde_json::json!({
            "op": "compile",
            "root": root,
            "packagePath": packages,
            "target": "html",
            "entry": "main.typ",
            "overlays": [{"path": "../outside.typ", "content": "bad"}],
            "outputPath": out.join("bad.html"),
        });
        let resp_bad = server.handle_line(&bad_overlay.to_string());
        assert!(!resp_bad.ok);

        let _ = fs::remove_dir_all(&base);
    }
}
