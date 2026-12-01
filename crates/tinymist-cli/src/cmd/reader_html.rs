//! Bounded CLI transport for the Flow Reader HTML kernel (`reader-html-v1`).

use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::Serialize;
use tinymist_reader_html::{
    AuditReport, PROTOCOL_VERSION, Passage, SUPPORTED_SUBCOMMANDS, SectionManifest,
    SourceCarriersInput, SourceMapAttachment, SourceNavigationEntry, extract_source_map,
    gzip_deterministic, marked_passages_from_html, normalize_and_audit, passage_texts_from_html,
    split_document,
};

/// Flow Reader HTML normalization, auditing, section splitting, and source-map kernel (reader-html-v1).
#[derive(Debug, Clone, clap::Parser)]
#[clap(about = "Flow Reader HTML kernel (reader-html-v1)")]
pub struct ReaderHtmlArgs {
    /// Reader HTML kernel operation to execute.
    #[clap(subcommand)]
    pub cmd: ReaderHtmlCommands,
}

/// Supported `flow-engine reader-html` subcommands.
#[derive(Debug, Clone, clap::Subcommand)]
#[clap(rename_all = "kebab-case")]
pub enum ReaderHtmlCommands {
    /// Print protocol version and supported subcommand inventory.
    Capability,
    /// Normalize compiled HTML and run content acceptance audit.
    NormalizeAudit(NormalizeAuditArgs),
    /// Separate assets, assign block IDs, split reading sections, and optionally gzip payloads.
    SplitDocument(SplitDocumentArgs),
    /// Extract verified source-map and navigation container mappings from carrier-annotated HTML.
    ExtractSourceMap(ExtractSourceMapArgs),
    /// Verify highlight edit markers and intervals on compiled candidate HTML.
    MarkedPassages(MarkedPassagesArgs),
    /// Extract ordered non-empty passage texts from compiled HTML.
    PassageTexts(PassageTextsArgs),
}

/// Arguments for `reader-html normalize-audit`.
#[derive(Debug, Clone, clap::Parser)]
pub struct NormalizeAuditArgs {
    /// Raw compiled HTML input file.
    #[clap(long)]
    pub input: PathBuf,
    /// Destination path for normalized UTF-8 HTML output.
    #[clap(long)]
    pub output: PathBuf,
    /// Optional compiler stderr diagnostic log file.
    #[clap(long)]
    pub diagnostic_file: Option<PathBuf>,
    /// Enforce incremental `validate_content` semantics and exit non-zero on gate failure.
    #[clap(long)]
    pub validate_only: bool,
}

/// Arguments for `reader-html split-document`.
#[derive(Debug, Clone, clap::Parser)]
pub struct SplitDocumentArgs {
    /// Normalized HTML document input file.
    #[clap(long)]
    pub input: PathBuf,
    /// Document revision string recorded in the section manifest.
    #[clap(long)]
    pub revision: String,
    /// Output directory where sections, assets, manifest, and bundle-meta.json are written.
    #[clap(long)]
    pub out_dir: PathBuf,
    /// Maximum Unicode character count per section before cutting.
    #[clap(long, default_value_t = 180_000)]
    pub max_chars: usize,
    /// Maximum top-level body blocks per section before cutting.
    #[clap(long, default_value_t = 140)]
    pub max_blocks: usize,
    /// Also write deterministic `mtime=0` level-6 gzip files for document, sections, SVG assets, and manifest.
    #[clap(long)]
    pub gzip: bool,
    /// Optional JSON file containing `sourceMap` and `sourceNavigationMap` to attach.
    #[clap(long)]
    pub source_map: Option<PathBuf>,
}

/// Arguments for `reader-html extract-source-map`.
#[derive(Debug, Clone, clap::Parser)]
pub struct ExtractSourceMapArgs {
    /// Normalized baseline HTML file.
    #[clap(long)]
    pub baseline: PathBuf,
    /// Raw or pre-normalized carrier-annotated HTML file.
    #[clap(long)]
    pub annotated: PathBuf,
    /// JSON file describing carrier attribute names and source ranges.
    #[clap(long)]
    pub carriers: PathBuf,
    /// Output JSON path for `{sourceMapStatus, complete, verified, sourceMap, sourceNavigationMap}`.
    #[clap(long)]
    pub output: PathBuf,
    /// Skip carrier HTML normalization if `--annotated` is already normalized.
    #[clap(long)]
    pub annotated_normalized: bool,
}

/// Arguments for `reader-html marked-passages`.
#[derive(Debug, Clone, clap::Parser)]
pub struct MarkedPassagesArgs {
    /// Compiled candidate HTML containing highlight start/end markers.
    #[clap(long)]
    pub input: PathBuf,
    /// Unique edit marker token (`data-flow-source-edit`).
    #[clap(long)]
    pub token: String,
}

/// Arguments for `reader-html passage-texts`.
#[derive(Debug, Clone, clap::Parser)]
pub struct PassageTextsArgs {
    /// Compiled HTML input file.
    #[clap(long)]
    pub input: PathBuf,
}

#[derive(Serialize)]
struct CapabilityResponse {
    protocol: &'static str,
    subcommands: &'static [&'static str],
}

#[derive(Serialize)]
struct NormalizeAuditResponse<'a> {
    revision: &'a str,
    report: &'a AuditReport,
}

#[derive(Serialize)]
struct BundleMeta<'a> {
    manifest: &'a SectionManifest,
    passages: &'a [Passage],
    #[serde(rename = "navigationRanges")]
    navigation_ranges: &'a [SourceNavigationEntry],
    #[serde(rename = "sectionIds")]
    section_ids: Vec<&'a str>,
    #[serde(rename = "assetIds")]
    asset_ids: Vec<&'a str>,
}

#[derive(Serialize)]
struct SplitDocumentResponse<'a> {
    ok: bool,
    #[serde(rename = "metaPath")]
    meta_path: &'a Path,
}

#[derive(Serialize)]
struct ExtractSourceMapStdout<'a> {
    ok: bool,
    #[serde(rename = "sourceMapStatus")]
    source_map_status: &'a str,
}

#[derive(Serialize)]
struct PassageTextsResponse {
    texts: Vec<String>,
}

fn write_json_stdout(value: &impl Serialize) -> Result<()> {
    let stdout = std::io::stdout();
    let mut writer = BufWriter::new(stdout.lock());
    serde_json::to_writer(&mut writer, value)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}

fn ensure_parent_dir(path: &Path) -> Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}

/// Execute a synchronous `reader-html` transaction without starting compiler or async runtimes.
pub fn reader_html_main(args: &ReaderHtmlArgs) -> Result<()> {
    match &args.cmd {
        ReaderHtmlCommands::Capability => write_json_stdout(&CapabilityResponse {
            protocol: PROTOCOL_VERSION,
            subcommands: SUPPORTED_SUBCOMMANDS,
        }),
        ReaderHtmlCommands::NormalizeAudit(cmd) => run_normalize_audit(cmd),
        ReaderHtmlCommands::SplitDocument(cmd) => run_split_document(cmd),
        ReaderHtmlCommands::ExtractSourceMap(cmd) => run_extract_source_map(cmd),
        ReaderHtmlCommands::MarkedPassages(cmd) => run_marked_passages(cmd),
        ReaderHtmlCommands::PassageTexts(cmd) => run_passage_texts(cmd),
    }
}

fn run_normalize_audit(args: &NormalizeAuditArgs) -> Result<()> {
    let raw_html = fs::read_to_string(&args.input)
        .with_context(|| format!("failed to read input HTML {}", args.input.display()))?;
    let diagnostic = match &args.diagnostic_file {
        Some(path) => fs::read_to_string(path)
            .with_context(|| format!("failed to read diagnostic log {}", path.display()))?,
        None => String::new(),
    };
    let result = normalize_and_audit(&raw_html, &diagnostic, args.validate_only)?;
    ensure_parent_dir(&args.output)?;
    fs::write(&args.output, result.html.as_bytes())
        .with_context(|| format!("failed to write normalized HTML {}", args.output.display()))?;
    write_json_stdout(&NormalizeAuditResponse {
        revision: &result.revision,
        report: &result.report,
    })
}

fn run_split_document(args: &SplitDocumentArgs) -> Result<()> {
    let raw_bytes = fs::read(&args.input)
        .with_context(|| format!("failed to read input HTML {}", args.input.display()))?;
    let html = std::str::from_utf8(&raw_bytes)
        .with_context(|| format!("input HTML is not valid UTF-8 {}", args.input.display()))?;

    let attachment: Option<SourceMapAttachment> = match &args.source_map {
        Some(path) => {
            let text = fs::read_to_string(path)
                .with_context(|| format!("failed to read source-map JSON {}", path.display()))?;
            Some(
                serde_json::from_str(&text)
                    .with_context(|| format!("invalid source-map JSON {}", path.display()))?,
            )
        }
        None => None,
    };

    let bundle = split_document(
        html,
        &args.revision,
        args.max_chars,
        args.max_blocks,
        attachment.as_ref(),
    )?;

    let sections_dir = args.out_dir.join("sections");
    let assets_dir = args.out_dir.join("assets");
    fs::create_dir_all(&sections_dir)?;
    fs::create_dir_all(&assets_dir)?;

    let section_ids: Vec<&str> = bundle
        .manifest
        .sections
        .iter()
        .map(|s| s.id.as_str())
        .collect();
    let asset_ids: Vec<&str> = bundle.assets.keys().map(String::as_str).collect();

    for &sec_id in &section_ids {
        let doc_bytes = &bundle.documents[sec_id];
        fs::write(sections_dir.join(format!("{sec_id}.html")), doc_bytes)?;
        if args.gzip {
            let gz = gzip_deterministic(doc_bytes)?;
            fs::write(sections_dir.join(format!("{sec_id}.html.gz")), gz)?;
        }
    }

    for (asset_id, data) in &bundle.assets {
        fs::write(assets_dir.join(asset_id), data)?;
        if args.gzip && asset_id.ends_with(".svg") {
            let gz = gzip_deterministic(data)?;
            fs::write(assets_dir.join(format!("{asset_id}.gz")), gz)?;
        }
    }

    let manifest_bytes = serde_json::to_vec(&bundle.manifest)?;
    fs::write(args.out_dir.join("manifest.json"), &manifest_bytes)?;

    if args.gzip {
        let doc_gz = gzip_deterministic(&raw_bytes)?;
        fs::write(args.out_dir.join("document.html.gz"), doc_gz)?;
        let manifest_gz = gzip_deterministic(&manifest_bytes)?;
        fs::write(args.out_dir.join("manifest.json.gz"), manifest_gz)?;
    }

    let meta_path = args.out_dir.join("bundle-meta.json");
    let meta = BundleMeta {
        manifest: &bundle.manifest,
        passages: &bundle.passages,
        navigation_ranges: &bundle.navigation_ranges,
        section_ids,
        asset_ids,
    };
    let meta_file = fs::File::create(&meta_path)?;
    let mut meta_writer = BufWriter::new(meta_file);
    serde_json::to_writer(&mut meta_writer, &meta)?;
    meta_writer.flush()?;

    write_json_stdout(&SplitDocumentResponse {
        ok: true,
        meta_path: &meta_path,
    })
}

fn run_extract_source_map(args: &ExtractSourceMapArgs) -> Result<()> {
    let baseline = fs::read_to_string(&args.baseline)
        .with_context(|| format!("failed to read baseline HTML {}", args.baseline.display()))?;
    let annotated = fs::read_to_string(&args.annotated)
        .with_context(|| format!("failed to read annotated HTML {}", args.annotated.display()))?;
    let carriers_raw = fs::read_to_string(&args.carriers)
        .with_context(|| format!("failed to read carriers JSON {}", args.carriers.display()))?;
    let carriers: SourceCarriersInput = serde_json::from_str(&carriers_raw)
        .with_context(|| format!("invalid carriers JSON {}", args.carriers.display()))?;

    let result = extract_source_map(&baseline, &annotated, &carriers, args.annotated_normalized)?;
    ensure_parent_dir(&args.output)?;
    let out_file = fs::File::create(&args.output)?;
    let mut writer = BufWriter::new(out_file);
    serde_json::to_writer(&mut writer, &result)?;
    writer.flush()?;

    write_json_stdout(&ExtractSourceMapStdout {
        ok: true,
        source_map_status: &result.source_map_status,
    })
}

fn run_marked_passages(args: &MarkedPassagesArgs) -> Result<()> {
    let html = fs::read_to_string(&args.input)
        .with_context(|| format!("failed to read marked HTML {}", args.input.display()))?;
    let result = marked_passages_from_html(&html, &args.token)?;
    write_json_stdout(&result)
}

fn run_passage_texts(args: &PassageTextsArgs) -> Result<()> {
    let html = fs::read_to_string(&args.input)
        .with_context(|| format!("failed to read HTML {}", args.input.display()))?;
    let texts = passage_texts_from_html(&html)?;
    write_json_stdout(&PassageTextsResponse { texts })
}

#[cfg(test)]
mod tests {
    use clap::{CommandFactory, Parser};

    use super::*;

    #[test]
    fn help_advertises_protocol_version_and_all_subcommands_parse() {
        let help = ReaderHtmlArgs::command().render_help().to_string();
        assert!(help.contains(PROTOCOL_VERSION), "{help}");

        assert!(matches!(
            ReaderHtmlArgs::try_parse_from(["reader-html", "capability"])
                .unwrap()
                .cmd,
            ReaderHtmlCommands::Capability
        ));
        assert!(matches!(
            ReaderHtmlArgs::try_parse_from([
                "reader-html",
                "normalize-audit",
                "--input",
                "in.html",
                "--output",
                "out.html",
                "--validate-only",
            ])
            .unwrap()
            .cmd,
            ReaderHtmlCommands::NormalizeAudit(_)
        ));
        assert!(matches!(
            ReaderHtmlArgs::try_parse_from([
                "reader-html",
                "split-document",
                "--input",
                "in.html",
                "--revision",
                "rev-1",
                "--out-dir",
                "out",
                "--gzip",
            ])
            .unwrap()
            .cmd,
            ReaderHtmlCommands::SplitDocument(_)
        ));
        assert!(matches!(
            ReaderHtmlArgs::try_parse_from([
                "reader-html",
                "extract-source-map",
                "--baseline",
                "base.html",
                "--annotated",
                "ann.html",
                "--carriers",
                "carriers.json",
                "--output",
                "out.json",
                "--annotated-normalized",
            ])
            .unwrap()
            .cmd,
            ReaderHtmlCommands::ExtractSourceMap(_)
        ));
        assert!(matches!(
            ReaderHtmlArgs::try_parse_from([
                "reader-html",
                "marked-passages",
                "--input",
                "marked.html",
                "--token",
                "tok",
            ])
            .unwrap()
            .cmd,
            ReaderHtmlCommands::MarkedPassages(_)
        ));
        assert!(matches!(
            ReaderHtmlArgs::try_parse_from([
                "reader-html",
                "passage-texts",
                "--input",
                "final.html",
            ])
            .unwrap()
            .cmd,
            ReaderHtmlCommands::PassageTexts(_)
        ));
    }
}
