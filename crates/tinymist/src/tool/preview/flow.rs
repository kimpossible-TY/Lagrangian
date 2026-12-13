//! Accepted authored inputs and exact source carriers for Paged Reader Flow.

use std::collections::{BTreeMap, HashMap};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

use reflexo_typst::debug_loc::DocumentPosition;
use tinymist_preview::{FlowResolution, FlowTarget, PreparedPagedFlow};
use tinymist_project::{EntryReader, LspCompiledArtifact};
use tinymist_std::typst::TypstDocument;
use typst::foundations::Bytes;
use typst::introspection::{Introspector, Tag};
use typst::layout::{Frame, FrameItem, Point, Transform};
use typst::syntax::{Source, Span};

use crate::world::vfs::{ObservedFile, WorkspaceResolution, WorkspaceResolver};

const MAX_INPUTS: usize = 512;
const MAX_BYTES: usize = 8 * 1024 * 1024;

pub(super) fn prepare(artifact: &LspCompiledArtifact) -> Option<PreparedPagedFlow> {
    if !matches!(&artifact.doc, Some(TypstDocument::Paged(_))) {
        return None;
    }
    let world = artifact.world();
    // The configured root is immutable for this world. If it does not contain
    // the observed canonical paths (for example an aliased root), withhold Flow.
    let root = world.entry_state().workspace_root()?;
    let main = world.main_id()?;
    let ids = artifact.depended_files();
    if ids.len() > MAX_INPUTS || !ids.contains(&main) {
        return None;
    }

    let mut files = BTreeMap::new();
    let mut entry = None;
    for &id in ids {
        let observed = world.vfs().observed_file(id)?;
        if WorkspaceResolver::is_workspace_file(id) && !observed.path.starts_with(&root) {
            return None;
        }
        if id == main {
            entry = Some(observed.path.clone());
        }
        if files
            .insert(observed.path.to_str()?.to_owned(), (id, observed))
            .is_some()
        {
            return None;
        }
    }
    let entry = entry?;
    if !entry.starts_with(&root) {
        return None;
    }
    let mut body = b"paged-flow-v1\0".to_vec();
    append(&mut body, root.to_str()?.as_bytes())?;
    append(&mut body, entry.to_str()?.as_bytes())?;
    let mut paths = BTreeMap::new();
    for (
        path_key,
        (
            id,
            ObservedFile {
                path,
                bytes,
                source,
                ..
            },
        ),
    ) in files
    {
        append(&mut body, path_key.as_bytes())?;
        append(&mut body, bytes.as_slice())?;
        if let Some(source) = source {
            if matches!(
                WorkspaceResolver::resolve(id),
                Ok(WorkspaceResolution::Workspace(_))
            ) {
                paths.insert(path.strip_prefix(&root).ok()?.to_owned(), (source, bytes));
            }
        }
    }
    let artifact = artifact.clone();
    Some(PreparedPagedFlow::new(input_proof(&body), move |targets| {
        resolve(&artifact, &paths, targets)
    }))
}

#[cfg(all(test, feature = "system", unix))]
mod tests {
    use super::*;
    use crate::project::{CompileOnceArgs, LspUniverse, WorldProvider};
    use crate::world::base::{CompileSnapshot, ShadowApi, WorldComputeGraph};
    use crate::world::vfs::{system::SystemAccessModel, FileChangeSet, PathAccessModel};
    use clap::Parser;
    use std::{fs, os::unix::fs::symlink};

    fn universe(main: &Path) -> LspUniverse {
        let args = CompileOnceArgs::parse_from([
            "tinymist",
            "--ignore-system-fonts",
            main.to_str().unwrap(),
        ]);
        args.resolve().unwrap()
    }

    fn compile(verse: &LspUniverse) -> LspCompiledArtifact {
        let graph = WorldComputeGraph::new(CompileSnapshot::from_world(verse.snapshot()));
        LspCompiledArtifact::from_graph(graph, false)
    }

    #[test]
    fn frame_keeps_compile_time_path_after_same_byte_alias_retarget() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let main = root.join("main.typ");
        let link = root.join("chapter.typ");
        fs::write(&main, "#include \"chapter.typ\"").unwrap();
        for filename in ["first.typ", "second.typ"] {
            fs::write(root.join(filename), "= Chapter <chapter>").unwrap();
        }
        symlink("first.typ", &link).unwrap();
        let artifact = compile(&universe(&main));
        fs::remove_file(&link).unwrap();
        symlink("second.typ", &link).unwrap();
        let prepared = prepare(&artifact).expect("prepared Flow");
        let target = |file: &str| FlowTarget {
            file: file.into(),
            lines: [1, 1],
            label: Some("chapter".into()),
            source_proof: None,
        };
        assert!(matches!(
            prepared
                .resolve(&[target("first.typ"), target("second.typ")])
                .as_slice(),
            [FlowResolution::Mapped(_), FlowResolution::Unmapped]
        ));
        fs::remove_file(&link).unwrap();
        fs::remove_file(root.join("first.typ")).unwrap();
        assert!(matches!(
            prepared.resolve(&[target("first.typ")]).as_slice(),
            [FlowResolution::Mapped(_)]
        ));
    }

    #[test]
    fn synthetic_path_bytes_compile_without_enabling_flow() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let main = root.join("main.typ");
        let original = "= Chapter <chapter>";
        fs::write(&main, original).unwrap();
        let mut verse = universe(&main);
        verse
            .map_shadow(&main, Bytes::from_string(original))
            .unwrap();
        let artifact = compile(&verse);
        assert!(matches!(&artifact.doc, Some(TypstDocument::Paged(_))));
        assert!(prepare(&artifact).is_none());
    }

    #[test]
    fn watched_bytes_keep_their_original_file_identity() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let main = root.join("main.typ");
        let chapter = root.join("chapter.typ");
        fs::write(&main, "#include \"chapter.typ\"").unwrap();
        for name in ["first.typ", "second.typ"] {
            fs::write(root.join(name), "= Same chapter <chapter>").unwrap();
        }
        symlink("first.typ", &chapter).unwrap();
        let update = FileChangeSet::new_inserts(vec![(
            chapter.as_path().into(),
            SystemAccessModel.content(&chapter).into(),
        )]);
        fs::remove_file(&chapter).unwrap();
        symlink("second.typ", &chapter).unwrap();

        let mut verse = universe(&main);
        verse.increment_revision(|world| world.vfs().notify_fs_changes(update));
        let prepared = prepare(&compile(&verse)).expect("prepared Flow");
        let target = |file: &str| FlowTarget {
            file: file.into(),
            lines: [1, 1],
            label: Some("chapter".into()),
            source_proof: None,
        };
        assert!(matches!(
            prepared
                .resolve(&[target("first.typ"), target("second.typ")])
                .as_slice(),
            [FlowResolution::Mapped(_), FlowResolution::Unmapped]
        ));
    }

    #[test]
    fn proof_uses_exact_bytes_for_parsed_and_binary_typ_inputs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let main = root.join("main.typ");
        let binary = root.join("binary.typ");
        let source = b"\xef\xbb\xbf#let bytes = read(\"binary.typ\", encoding: none)\n#bytes.len()";
        let data = b"\xff\x00\xef\xbb\xbf";
        fs::write(&main, source).unwrap();
        fs::write(&binary, data).unwrap();
        let prepared = prepare(&compile(&universe(&main))).expect("prepared Flow");

        let mut proof = b"paged-flow-v1\0".to_vec();
        for bytes in [
            root.to_str().unwrap().as_bytes(),
            main.to_str().unwrap().as_bytes(),
            binary.to_str().unwrap().as_bytes(),
            data,
            main.to_str().unwrap().as_bytes(),
            source,
        ] {
            append(&mut proof, bytes).unwrap();
        }
        assert_eq!(prepared.proof(), input_proof(&proof));
        fs::write(&main, &source[3..]).unwrap();
        assert_ne!(
            prepared.proof(),
            prepare(&compile(&universe(&main))).unwrap().proof()
        );
    }

    #[test]
    fn proof_orders_sibling_prefix_paths_in_ascending_utf8_order() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let main = root.join("main.typ");
        let ch1 = root.join("ch1.typ");
        let ch1_dir = root.join("ch1");
        let ch1_fig = ch1_dir.join("fig.typ");
        fs::create_dir(&ch1_dir).unwrap();
        let main_bytes = b"#include \"ch1/fig.typ\"\n#include \"ch1.typ\"\n";
        let ch1_bytes = b"= Chapter 1 <ch1>\n";
        let fig_bytes = b"= Figure <fig>\n";
        fs::write(&main, main_bytes).unwrap();
        fs::write(&ch1, ch1_bytes).unwrap();
        fs::write(&ch1_fig, fig_bytes).unwrap();
        assert!(ch1_fig.as_path() < ch1.as_path());
        assert!(ch1.to_str().unwrap() < ch1_fig.to_str().unwrap());

        let prepared = prepare(&compile(&universe(&main))).expect("prepared Flow");
        let mut utf8_order = b"paged-flow-v1\0".to_vec();
        for bytes in [
            root.to_str().unwrap().as_bytes(),
            main.to_str().unwrap().as_bytes(),
            ch1.to_str().unwrap().as_bytes(),
            ch1_bytes.as_slice(),
            ch1_fig.to_str().unwrap().as_bytes(),
            fig_bytes.as_slice(),
            main.to_str().unwrap().as_bytes(),
            main_bytes.as_slice(),
        ] {
            append(&mut utf8_order, bytes).unwrap();
        }
        assert_eq!(prepared.proof(), input_proof(&utf8_order));

        let mut path_cmp_order = b"paged-flow-v1\0".to_vec();
        for bytes in [
            root.to_str().unwrap().as_bytes(),
            main.to_str().unwrap().as_bytes(),
            ch1_fig.to_str().unwrap().as_bytes(),
            fig_bytes.as_slice(),
            ch1.to_str().unwrap().as_bytes(),
            ch1_bytes.as_slice(),
            main.to_str().unwrap().as_bytes(),
            main_bytes.as_slice(),
        ] {
            append(&mut path_cmp_order, bytes).unwrap();
        }
        assert_ne!(prepared.proof(), input_proof(&path_cmp_order));

        let target = |file: &str, label: &str| FlowTarget {
            file: file.into(),
            lines: [1, 1],
            label: Some(label.into()),
            source_proof: None,
        };
        assert!(matches!(
            prepared
                .resolve(&[target("ch1.typ", "ch1"), target("ch1/fig.typ", "fig")])
                .as_slice(),
            [FlowResolution::Mapped(_), FlowResolution::Mapped(_)]
        ));

        // Shared golden vector matching tools/flow-reader/tests/test_paged_flow.py.
        let golden_files = [
            (
                "/workspace/main.typ",
                b"#include \"ch1/fig.typ\"\n#include \"ch1.typ\"\n".as_slice(),
            ),
            ("/workspace/ch1/fig.typ", b"= Figure\n".as_slice()),
            ("/workspace/ch1.typ", b"= Chapter 1\n".as_slice()),
        ];
        let by_utf8: BTreeMap<String, &[u8]> = golden_files
            .iter()
            .map(|(path, bytes)| ((*path).to_owned(), *bytes))
            .collect();
        let mut golden_body = b"paged-flow-v1\0".to_vec();
        append(&mut golden_body, b"/workspace").unwrap();
        append(&mut golden_body, b"/workspace/main.typ").unwrap();
        for (path, bytes) in by_utf8 {
            append(&mut golden_body, path.as_bytes()).unwrap();
            append(&mut golden_body, bytes).unwrap();
        }
        assert_eq!(
            input_proof(&golden_body),
            "v1:bcb3f253c93cfb84b1560d58fd56a6f9"
        );

        let by_path: BTreeMap<&Path, &[u8]> = golden_files
            .iter()
            .map(|(path, bytes)| (Path::new(path), *bytes))
            .collect();
        let mut path_golden_body = b"paged-flow-v1\0".to_vec();
        append(&mut path_golden_body, b"/workspace").unwrap();
        append(&mut path_golden_body, b"/workspace/main.typ").unwrap();
        for (path, bytes) in by_path {
            append(&mut path_golden_body, path.to_str().unwrap().as_bytes()).unwrap();
            append(&mut path_golden_body, bytes).unwrap();
        }
        assert_eq!(
            input_proof(&path_golden_body),
            "v1:67dcc35f454b5da4c7a73aad90fae8a7"
        );
    }
}

fn input_proof(bytes: &[u8]) -> String {
    struct ProofBytes<'a>(&'a [u8]);
    impl Hash for ProofBytes<'_> {
        fn hash<H: Hasher>(&self, state: &mut H) {
            state.write(self.0);
        }
    }
    format!(
        "v1:{:032x}",
        tinymist_std::hash::hash128(&ProofBytes(bytes))
    )
}

fn append(body: &mut Vec<u8>, value: &[u8]) -> Option<()> {
    if value.len() > MAX_BYTES.checked_sub(body.len() + 8)? {
        return None;
    }
    body.extend((value.len() as u64).to_le_bytes());
    body.extend(value);
    Some(())
}

fn resolve(
    artifact: &LspCompiledArtifact,
    paths: &BTreeMap<PathBuf, (Source, Bytes)>,
    targets: &[FlowTarget],
) -> Vec<FlowResolution> {
    let Some(TypstDocument::Paged(doc)) = &artifact.doc else {
        return vec![];
    };
    let mut budget = 2_000_000usize;
    let mut source_proofs = HashMap::new();
    let introspector = doc.introspector();
    let labelled = introspector.query_labelled();
    let labels: BTreeMap<_, _> = labelled
        .iter()
        .filter_map(|element| Some((element.label()?.resolve().as_str().to_owned(), element)))
        .collect();
    targets
        .iter()
        .map(|target| {
            let result = (|| {
                let (source, raw) = paths.get(Path::new(&target.file))?;
                let [first, last] = target.lines;
                let start = source.lines().line_to_byte(first.checked_sub(1)?)?;
                source.lines().line_to_byte(last.checked_sub(1)?)?;
                let end = source
                    .lines()
                    .line_to_byte(last)
                    .unwrap_or(source.text().len());
                if let Some(name) = &target.label {
                    let element = labels.get(name)?;
                    if introspector.label_count(element.label()?) > 1 {
                        return Some(FlowResolution::Ambiguous);
                    }
                    if element.span().id() != Some(source.id()) {
                        return None;
                    }
                    let range = source.find(element.span())?.range();
                    if range.start < start || range.start >= end {
                        return None;
                    }
                    let point = introspector.position(element.location()?)?;
                    return Some(FlowResolution::Mapped(DocumentPosition {
                        page_no: point.page.into(),
                        x: point.point.x.to_pt() as f32,
                        y: point.point.y.to_pt() as f32,
                    }));
                }
                let expected = target.source_proof.as_deref()?;
                let raw_proof = source_proofs
                    .entry(source.id())
                    .or_insert_with(|| input_proof(raw.as_slice()));
                if raw_proof.as_str() != expected {
                    return None;
                }
                // A proven unlabeled location must hit the exact first authored byte.
                // Do not search neighboring tokens or reuse a parent/heading.
                let text = source.text().get(start..end)?;
                let offset = end - text.trim_start().len();
                if offset == end {
                    return None;
                }
                let mut hit = FlowResolution::Unmapped;
                for (index, page) in doc.pages().iter().enumerate() {
                    let mut scan = Scan {
                        source,
                        offset,
                        budget: &mut budget,
                        hit: &mut hit,
                        page: index + 1,
                    };
                    scan.visit(&page.frame, Transform::identity(), 0)?;
                    if matches!(hit, FlowResolution::Ambiguous) {
                        break;
                    }
                }
                Some(hit)
            })();
            result.unwrap_or(FlowResolution::Unmapped)
        })
        .collect()
}

struct Scan<'a> {
    source: &'a Source,
    offset: usize,
    budget: &'a mut usize,
    hit: &'a mut FlowResolution,
    page: usize,
}

impl Scan<'_> {
    fn record(&mut self, span: Span, offset: usize, point: Point) {
        if span.id() != Some(self.source.id())
            || self
                .source
                .find(span)
                .is_none_or(|node| node.offset() + offset != self.offset)
        {
            return;
        }
        let next = DocumentPosition {
            page_no: self.page,
            x: point.x.to_pt() as f32,
            y: point.y.to_pt() as f32,
        };
        match self.hit {
            FlowResolution::Unmapped => *self.hit = FlowResolution::Mapped(next),
            FlowResolution::Mapped(previous)
                if (previous.page_no, previous.x, previous.y) != (next.page_no, next.x, next.y) =>
            {
                *self.hit = FlowResolution::Ambiguous;
            }
            _ => {}
        }
    }

    fn visit(&mut self, frame: &Frame, transform: Transform, depth: usize) -> Option<()> {
        if depth > 64 {
            return None;
        }
        for (point, item) in frame.items() {
            *self.budget = self.budget.checked_sub(1)?;
            match item {
                FrameItem::Group(group) => {
                    let offset = Transform::translate(point.x, point.y);
                    self.visit(
                        &group.frame,
                        transform.pre_concat(offset).pre_concat(group.transform),
                        depth + 1,
                    )?;
                }
                FrameItem::Tag(Tag::Start(elem, _)) => {
                    self.record(elem.span(), 0, point.transform(transform));
                }
                FrameItem::Text(text) => {
                    let mut at = *point;
                    for glyph in &text.glyphs {
                        *self.budget = self.budget.checked_sub(1)?;
                        self.record(glyph.span.0, glyph.span.1.into(), at.transform(transform));
                        at.x += glyph.x_advance.at(text.size);
                    }
                }
                FrameItem::Shape(_, span) | FrameItem::Image(_, _, span) => {
                    self.record(*span, 0, point.transform(transform));
                }
                _ => {}
            }
            if matches!(self.hit, FlowResolution::Ambiguous) {
                break;
            }
        }
        Some(())
    }
}
