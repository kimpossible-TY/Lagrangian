//! Accepted authored inputs and exact source carriers for Paged Reader Flow.

use std::collections::{BTreeMap, HashMap};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

use reflexo_typst::debug_loc::DocumentPosition;
use tinymist_preview::{FlowResolution, FlowTarget};
use tinymist_project::{EntryReader, LspCompiledArtifact};
use tinymist_std::typst::TypstDocument;
use typst::introspection::{Introspector, Tag};
use typst::layout::{Frame, FrameItem, Point, Transform};
use typst::syntax::{FileId, Source, Span};
use typst::World;

use crate::world::vfs::{WorkspaceResolution, WorkspaceResolver};

const MAX_INPUTS: usize = 512;
const MAX_BYTES: usize = 8 * 1024 * 1024;

struct AcceptedInputs {
    root: PathBuf,
    entry: PathBuf,
    files: BTreeMap<PathBuf, FileId>,
}

fn accepted_inputs(artifact: &LspCompiledArtifact) -> Option<AcceptedInputs> {
    let world = artifact.world();
    let root = world.entry_state().workspace_root()?.canonicalize().ok()?;
    let main = world.main_id()?;
    let entry = world
        .path_for_id(main)
        .ok()?
        .to_err()
        .ok()?
        .canonicalize()
        .ok()?;
    if !entry.starts_with(&root) || artifact.depended_files().len() > MAX_INPUTS {
        return None;
    }

    let mut files = BTreeMap::new();
    for id in artifact.depended_files().iter().copied().chain([main]) {
        let path = world
            .path_for_id(id)
            .ok()?
            .to_err()
            .ok()?
            .canonicalize()
            .ok()?;
        if WorkspaceResolver::is_workspace_file(id) && !path.starts_with(&root) {
            return None;
        }
        if files.insert(path, id).is_some_and(|prior| prior != id) {
            return None;
        }
    }
    Some(AcceptedInputs { root, entry, files })
}

pub(super) fn accepted_input_proof(artifact: &LspCompiledArtifact) -> Option<String> {
    let AcceptedInputs { root, entry, files } = accepted_inputs(artifact)?;
    let world = artifact.world();
    let mut body = b"paged-flow-v1\0".to_vec();
    append(&mut body, root.to_str()?.as_bytes())?;
    append(&mut body, entry.to_str()?.as_bytes())?;
    for (path, id) in files {
        append(&mut body, path.to_str()?.as_bytes())?;
        if path.extension().is_some_and(|ext| ext == "typ") {
            // The compile world owns authored bytes, including editor overlays.
            // A BOM or other source normalization will fail the common proof.
            append(&mut body, world.source(id).ok()?.text().as_bytes())?;
        } else {
            append(&mut body, world.file(id).ok()?.as_slice())?;
        }
    }
    Some(input_proof(&body))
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
    if value.len() > MAX_BYTES.saturating_sub(body.len() + 8) {
        return None;
    }
    body.extend((value.len() as u64).to_le_bytes());
    body.extend(value);
    Some(())
}

pub(super) fn resolve(
    artifact: &LspCompiledArtifact,
    targets: &[FlowTarget],
) -> Vec<FlowResolution> {
    let Some(TypstDocument::Paged(doc)) = &artifact.doc else {
        return vec![];
    };
    let Some(inputs) = accepted_inputs(artifact) else {
        return vec![];
    };
    let world = artifact.world();
    // Tinymist represents rooted workspace files as internal package IDs.
    // Use the same canonical paths as the proof and the Reader target payload.
    let paths: BTreeMap<_, _> = inputs
        .files
        .iter()
        .filter_map(|(path, &id)| {
            if !matches!(
                WorkspaceResolver::resolve(id),
                Ok(WorkspaceResolution::Workspace(_))
            ) {
                return None;
            }
            Some((path.strip_prefix(&inputs.root).ok()?, id))
        })
        .collect();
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
                let id = paths.get(Path::new(&target.file))?;
                let source = world.source(*id).ok()?;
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
                if source.text().len() > MAX_BYTES
                    || source_proofs
                        .entry(*id)
                        .or_insert_with(|| input_proof(source.text().as_bytes()))
                        .as_str()
                        != expected
                {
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
                        source: &source,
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
