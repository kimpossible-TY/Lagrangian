//! Exhaustive behavioral contract and parity unit tests for `tinymist-reader-html`.

use std::io::Read;

use base64::Engine as _;
use flate2::read::GzDecoder;
use rustc_hash::FxHashMap;

use crate::*;

#[test]
fn svg_ids_are_scoped_and_external_links_stay_untouched() {
    let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><defs><path id="glyph" d="M0 0L1 1"/></defs><use href="#glyph" clip-path="url('#glyph')"/><a href="#equation">Reference</a></svg>"##;
    let source = format!(r#"<p id="equation">Equation</p>{svg}{svg}"#);
    let result = namespace_svg_ids(&source, "flow-svg").unwrap();
    let report = audit_content(&result).unwrap();
    assert!(report.content_gate_passed, "{report:?}");
    assert!(result.contains(r#"viewBox="0 0 20 20""#));
    assert!(result.contains(r##"href="#flow-svg-1-glyph""##));
    assert!(result.contains(r#"clip-path="url(#flow-svg-0-glyph)""#));
    assert_eq!(result.matches(r##"href="#equation""##).count(), 2);

    // Malformed XML must fail closed.
    assert!(namespace_svg_ids("<svg><path></svg>", "flow-svg").is_err());
}

#[test]
fn math_html_embedding_cancel_overline_phrasing_and_svg_case() {
    let footnote = r##"<math><mrow><mi>x</mi><sup><a href="#note">1</a></sup><mfrac><mi>a</mi><mi>b</mi></mfrac></mrow></math>"##;
    let norm = normalize_math_html(footnote).unwrap();
    assert!(norm.contains(r##"<mtext><sup><a href="#note">1</a></sup></mtext>"##));
    assert_eq!(normalize_math_html(&norm).unwrap(), norm);

    // Non-phrasing element inside MathML must fail closed.
    let err = normalize_math_html("<math><mrow><div>note</div></mrow></math>")
        .unwrap_err()
        .to_string();
    assert!(err.contains("Non-phrasing"), "{err}");

    // Cancellation promotion only inside math with matching notation.
    let cancel_row = r#"<mrow data-flow-cancel="updiagonalstrike" notation="updiagonalstrike"><mrow><mfrac><mi>a</mi><mi>b</mi></mfrac></mrow></mrow>"#;
    let cancel_res = normalize_math_html(&format!("<math>{cancel_row}</math>")).unwrap();
    assert!(cancel_res.contains(r#"<menclose data-flow-cancel="updiagonalstrike""#));
    assert!(cancel_res.contains("</mrow></menclose>"));
    assert_eq!(normalize_math_html(&cancel_res).unwrap(), cancel_res);
    assert_eq!(normalize_math_html(cancel_row).unwrap(), cancel_row);
    let mismatch = cancel_row.replace(r#"notation="updiagonalstrike""#, r#"notation="box""#);
    assert_eq!(
        normalize_math_html(&format!("<math>{mismatch}</math>")).unwrap(),
        format!("<math>{mismatch}</math>")
    );

    // Overline promotion (open/close and self-closing).
    let body = "<mi>a</mi><mo>+</mo><mi>b</mi>";
    let overline_row = format!(r#"<mrow accent="true" data-flow-overline="true">{body}</mrow>"#);
    let overline_res = normalize_math_html(&format!("<math>{overline_row}</math>")).unwrap();
    let expected = format!(
        r#"<math><mover accent="true" data-flow-overline="true"><mrow>{body}</mrow><mo stretchy="true">¯</mo></mover></math>"#
    );
    assert_eq!(overline_res, expected);
    assert_eq!(normalize_math_html(&overline_res).unwrap(), overline_res);

    let empty_overline =
        normalize_math_html(r#"<math><mrow accent="true" data-flow-overline="true"/></math>"#)
            .unwrap();
    assert!(empty_overline.contains(r#"<mrow></mrow><mo stretchy="true">¯</mo></mover>"#));
    assert_eq!(
        normalize_math_html(&empty_overline).unwrap(),
        empty_overline
    );

    // Case-preserving SVG closing tags and verbatim entities/comments/decls.
    let svg = r#"<!DOCTYPE html><!--keep--><svg xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="clip"><path d="M0 0L2 2"/></clipPath><linearGradient id="paint"><stop offset="0"/></linearGradient></defs></svg><p>a &amp; &#x27;b&#x27;</p>"#;
    let kept = normalize_math_html(svg).unwrap();
    assert!(kept.contains("</clipPath>"));
    assert!(kept.contains("</linearGradient>"));
    assert!(kept.contains("<!--keep-->"));
    assert!(kept.contains("<!DOCTYPE html>"));
    assert!(kept.contains("a &amp; &#x27;b&#x27;"));
}

#[test]
fn single_pass_label_wrapper_unwrapping_matches_python_precedence() {
    assert_eq!(
        unwrap_label_wrappers(
            r#"<div id="outer" data-flow-label="a"><div data-flow-label="b"><h2>X</h2></div></div>"#
        )
        .unwrap(),
        r#"<h2 data-flow-label="b" id="outer">X</h2>"#
    );
    assert_eq!(
        unwrap_label_wrappers(
            r#"<div id="outer" data-flow-label="a"><p id="inner" data-flow-label="b">X</p></div>"#
        )
        .unwrap(),
        r#"<p id="inner" data-flow-label="b">X</p>"#
    );
    // Apostrophe escaping matches Python html.escape(quote=True): `'` -> `&#x27;`.
    assert_eq!(
        unwrap_label_wrappers(r#"<div data-flow-label="a'b"><hr/></div>"#).unwrap(),
        r#"<hr data-flow-label="a&#x27;b"/>"#
    );
    // Cascading through intermediate pure `<div>` / `<div id="...">` wrappers.
    assert_eq!(
        unwrap_label_wrappers(
            r#"<div data-flow-label="cascade-lbl"><div id="mid-id"><h3>Cascade Heading</h3></div></div>"#
        )
        .unwrap(),
        r#"<h3 data-flow-label="cascade-lbl" id="mid-id">Cascade Heading</h3>"#
    );
    assert_eq!(
        unwrap_label_wrappers(
            r#"<div id="outer-id" data-flow-label="a"><div id="mid-1"><div id="mid-2"><h3>X</h3></div></div></div>"#
        )
        .unwrap(),
        r#"<h3 data-flow-label="a" id="mid-2">X</h3>"#
    );
    assert_eq!(
        unwrap_label_wrappers(
            r#"<div data-flow-label="a"><div id="mid-id"><div data-flow-label="b"><h3>X</h3></div></div></div>"#
        )
        .unwrap(),
        r#"<h3 data-flow-label="b" id="mid-id">X</h3>"#
    );
    assert_eq!(
        unwrap_label_wrappers(r#"<div data-flow-label="a"><div><h3>X</h3></div></div>"#).unwrap(),
        r#"<h3 data-flow-label="a">X</h3>"#
    );
    // Standalone `<div id="...">` with no outer label wrapper stays intact (while inner label still unwraps).
    assert_eq!(
        unwrap_label_wrappers(r#"<div id="solo-id"><h3>X</h3></div>"#).unwrap(),
        r#"<div id="solo-id"><h3>X</h3></div>"#
    );
    assert_eq!(
        unwrap_label_wrappers(
            r#"<div id="solo-id"><div data-flow-label="b"><h3>X</h3></div></div>"#
        )
        .unwrap(),
        r#"<div id="solo-id"><h3 data-flow-label="b">X</h3></div>"#
    );
    // Intermediate `<div id="...">` with >1 children receives outer label and stops cascading.
    assert_eq!(
        unwrap_label_wrappers(
            r#"<div data-flow-label="a"><div id="mid-id"><p>1</p><p>2</p></div></div>"#
        )
        .unwrap(),
        r#"<div id="mid-id" data-flow-label="a"><p>1</p><p>2</p></div>"#
    );
    // Non-eligible wrappers remain untouched.
    for untouched in [
        r#"<div class="flow-equation" data-flow-label="x"><p>X</p></div>"#,
        r#"<div data-flow-label="x"><p>X</p><p>Y</p></div>"#,
        r#"<div data-flow-label="x">text<p>X</p></div>"#,
        r#"<div data-flow-label="x"><!--c--><p>X</p></div>"#,
    ] {
        assert_eq!(unwrap_label_wrappers(untouched).unwrap(), untouched);
    }
}

#[test]
fn canvas_geometry_identity_matches_python_sha256_bit_for_bit() {
    let original = r#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs><clipPath id="clip"><rect width="20" height="20"/></clipPath></defs><path clip-path="url(#clip)" d="M0 0L10 10"/></svg>"#;
    let renamed = original
        .replace(r#"id="clip""#, r#"id="flow-svg-999-clip""#)
        .replace("url(#clip)", "url(#flow-svg-999-clip)")
        .replace(r#"width="100" height="100""#, r#"height="100" width="100""#);

    let expected = "ed59505dd33409d1a7050de8a63d79856bf30e68db8d7017f191262678430c6f";
    assert_eq!(geometry_identity(original).unwrap(), expected);
    assert_eq!(geometry_identity(&renamed).unwrap(), expected);
    assert_ne!(
        geometry_identity(&original.replace("L10 10", "L10 20")).unwrap(),
        expected
    );

    // Nested native figures, idempotence, and fail-closed error conditions.
    let fig = |n: usize, h: usize| {
        format!(
            r#"<div id="flow-canvas-{n}" data-flow-canvas-model="{{}}"><div class="flow-canvas-stage"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M0 0L10 {h}"/></svg></div><div class="flow-canvas-label-body">z₂</div></div>"#
        )
    };
    let nested = format!(
        "<html><body>{}</body></html>",
        fig(1, 10).replace("z₂", &fig(2, 20))
    );
    let stamped = stamp_canvas_identities(&nested).unwrap();
    assert_eq!(stamp_canvas_identities(&stamped).unwrap(), stamped);
    assert_eq!(stamped.matches("data-flow-canvas-identity=").count(), 2);

    assert!(stamp_canvas_identities(r#"<div data-flow-canvas-model="{}"></div>"#).is_err());
    assert!(
        stamp_canvas_identities(
            r#"<div data-flow-canvas-model="{}"><div class="flow-canvas-stage"><svg xmlns="http://www.w3.org/2000/svg"/><svg xmlns="http://www.w3.org/2000/svg"/></div></div>"#
        )
        .is_err()
    );
}

#[test]
fn audit_and_warning_policy_match_python() {
    let ok_html = r##"<p id="eq one">Equation</p><a href="#eq%20one">1</a><mrow data-flow-mark="term">x</mrow><span data-flow-targets='["term"]'>Explanation</span>"##;
    let res = normalize_and_audit(
        ok_html,
        "warning: html export is under active development and incomplete\n",
        false,
    )
    .unwrap();
    assert!(res.report.content_gate_passed);
    assert!(res.report.compiler_loss_warnings.is_empty());

    // Loss warning fails gate in normal mode without returning Err.
    let loss = normalize_and_audit(ok_html, "warning: unknown feature dropped\n", false).unwrap();
    assert!(!loss.report.content_gate_passed);
    assert_eq!(
        loss.report.compiler_loss_warnings,
        vec!["warning: unknown feature dropped"]
    );

    // validate_only fails closed on unhandled watch warnings or errors.
    assert!(normalize_and_audit(ok_html, "main.typ:1:1: warning: custom loss\n", true).is_err());
    assert!(normalize_and_audit(ok_html, "main.typ:1:1: error: syntax\n", true).is_err());
    assert!(normalize_and_audit(r##"<a href="#missing">x</a>"##, "", true).is_err());

    let bad = audit_content(
        r##"<a href="#missing">1</a><p id="dup"></p><p id="dup"></p><span data-flow-targets='["lost"]' data-flow-diagnostic="graphical-annotation"></span>"##,
    )
    .unwrap();
    assert!(!bad.content_gate_passed);
    assert_eq!(bad.missing_link_targets, vec!["missing"]);
    assert_eq!(bad.duplicate_ids, vec!["dup"]);
    assert_eq!(bad.unresolved_annotation_targets, vec!["lost"]);
    assert_eq!(bad.unsupported.get("graphical-annotation"), Some(&1));
}

#[test]
fn block_ids_and_sections_match_python_hashes_and_invariants() {
    let html = "<html><body><h2>Topic</h2><p id=\"loc-2\">My\u{00a0}reading  position.</p><p id=\"named\">Keep.</p></body></html>";
    let keyed = assign_block_ids(html).unwrap();
    assert_eq!(
        keyed,
        "<html><body><h2 data-reader-key=\"reader-85bde701c588919bc4ff-1\" id=\"reader-85bde701c588919bc4ff-1\">Topic</h2><p id=\"loc-2\" data-reader-key=\"reader-f0d6796dd4b193d5dec9-1\">My\u{00a0}reading  position.</p><p id=\"named\" data-reader-key=\"reader-762e335c71e7c5edfa09-1\">Keep.</p></body></html>"
    );

    // Callout inside td does NOT suppress td, whereas p inside td DOES suppress td.
    let cell_with_callout = r#"<html><body><table><tr><td><div class="flow-callout flow-note">Unwrapped cell note.</div></td></tr></table></body></html>"#;
    let bundle = split_document(cell_with_callout, "cell", 180_000, 140, None).unwrap();
    assert_eq!(
        bundle
            .passages
            .iter()
            .map(|p| p.text.as_str())
            .collect::<Vec<_>>(),
        vec!["Unwrapped cell note."]
    );
    let nested_td =
        "<html><body><table><tr><td><p>Only the leaf passage.</p></td></tr></table></body></html>";
    assert_eq!(
        assign_block_ids(nested_td)
            .unwrap()
            .matches("data-reader-key=")
            .count(),
        1
    );

    // Language inheritance, ARIA headings, annotations unsplittable, endnotes title.
    let doc = concat!(
        r#"<!doctype html><html lang="en"><body lang="">"#,
        r##"<h2 id="start">시작</h2><p>첫 문단 <a href="#note">각주</a></p>"##,
        r#"<div><math><mrow data-flow-mark="x">𝑥</mrow></math></div>"#,
        r#"<p>중간 설명</p><span data-flow-targets='["x"]'>수식 해설</span>"#,
        r#"<div role="heading" aria-level="7" id="deep">깊은 <div>절</div></div>"#,
        r#"<section role="doc-endnotes" id="note"><p>각주 내용</p></section>"#,
        "</body></html>"
    );
    let split = split_document(doc, "rev-1", 100, 2, None).unwrap();
    assert_eq!(split.manifest.language.as_deref(), Some(""));
    assert!(split.documents.len() > 1);
    assert_eq!(split.manifest.outline.len(), 2);
    assert_eq!(split.manifest.outline[1].level, 7);
    assert_eq!(split.manifest.outline[1].title, "깊은 절");
    let with_mark = split
        .documents
        .values()
        .find(|bytes| {
            std::str::from_utf8(bytes)
                .unwrap()
                .contains(r#"data-flow-mark="x""#)
        })
        .unwrap();
    assert!(
        std::str::from_utf8(with_mark)
            .unwrap()
            .contains("수식 해설")
    );
    assert!(split.manifest.sections.iter().any(|s| s.title == "각주"));

    // Deterministic mtime=0 gzip header bytes.
    let gz = gzip_deterministic(b"hello flow reader").unwrap();
    assert_eq!(&gz[4..8], &[0, 0, 0, 0]);
    let mut decoder = GzDecoder::new(gz.as_slice());
    let mut decoded = String::new();
    decoder.read_to_string(&mut decoded).unwrap();
    assert_eq!(decoded, "hello flow reader");
}

#[test]
fn separate_assets_handles_large_svgs_canvas_exclusion_links_and_data_images() {
    let drawing = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="500" height="200">{}</svg>"#,
        r#"<path d="M0 0L10 20"/>"#.repeat(2000)
    );
    let source = format!("<html><body><figure>{drawing}</figure></body></html>");
    let (sep, assets) = separate_assets(&source).unwrap();
    assert_eq!(assets.len(), 1);
    assert_eq!(
        assets.values().next().unwrap().as_slice(),
        drawing.as_bytes()
    );
    assert!(sep.contains(r#"loading="lazy""#));
    assert!(sep.contains(r#"alt="벡터 그림""#));

    // Inline flow-canvas-stage stays inline.
    let native = format!(r#"<div class="flow-canvas-stage">{drawing}</div>"#);
    let (native_sep, native_assets) = separate_assets(&native).unwrap();
    assert_eq!(native_sep, native);
    assert!(native_assets.is_empty());

    // SVG with <a> link stays inline.
    let linked = drawing.replace(
        "</svg>",
        r##"<a href="#equation"><path d="M0 0L10 10"/></a></svg>"##,
    );
    let (linked_sep, linked_assets) = separate_assets(&linked).unwrap();
    assert_eq!(linked_sep, linked);
    assert!(linked_assets.is_empty());

    // HTML data-URI img is separated while SVG <image href="data:..."> is NOT touched.
    let payload = b"test-image-content";
    let b64 = base64::engine::general_purpose::STANDARD.encode(payload);
    let img_html = format!(
        r#"<html><body><img width="300" data-flag src="data:image/png;base64,{b64}" height="200"><svg><image href="data:image/png;base64,{b64}"/></svg></body></html>"#
    );
    let (img_sep, img_assets) = separate_assets(&img_html).unwrap();
    assert_eq!(img_assets.len(), 1);
    assert_eq!(img_assets.values().next().unwrap().as_slice(), payload);
    assert!(img_sep.contains(r#"width="300" data-flag src="api/assets/"#));
    assert!(img_sep.contains(r#"<image href="data:image/png;base64,"#));
}

#[test]
fn equation_number_guards_source_map_and_marked_passages_match_python() {
    let attr = "data-flow-source-test";
    let nav_attr = "data-flow-navigation-test";
    let mut ranges = FxHashMap::default();
    ranges.insert(
        "0".to_owned(),
        CarrierSourceRange {
            path: "/doc/main.typ".to_owned(),
            source_hash: "0".repeat(64),
            start: 0,
            end: 5,
            kind: "math".to_owned(),
        },
    );
    let mut nav_sources = FxHashMap::default();
    nav_sources.insert(
        "0".to_owned(),
        CarrierSourceRange {
            path: "/doc/main.typ".to_owned(),
            source_hash: "0".repeat(64),
            start: 10,
            end: 40,
            kind: "invocation".to_owned(),
        },
    );

    let baseline = concat!(
        "<html><body>",
        r#"<div class="flow-equation"><math><mi>u</mi><mo>=</mo><mn>0</mn></math><div class="flow-equation-number">(1)</div></div>"#,
        r#"<figure><div class="flow-callout flow-note"><p>Hello world</p></div></figure>"#,
        "</body></html>"
    );
    let annotated = format!(
        concat!(
            "<html><body>",
            r#"<div class="flow-equation"><math><span {attr}="0" data-flow-source-edge="start"></span><mi>u</mi><mo>=</mo><mn>0</mn><span {attr}="0" data-flow-source-edge="end"></span></math><div class="flow-equation-number">(1)</div></div>"#,
            r#"<span {nav_attr}="0" data-flow-source-edge="start"></span><figure><div class="flow-callout flow-note"><p>Hello <span {attr}="0" data-flow-source-edge="start"></span><span {attr}="0" data-flow-source-edge="end"></span>world</p></div></figure><span {nav_attr}="0" data-flow-source-edge="end"></span>"#,
            "</body></html>"
        ),
        attr = attr,
        nav_attr = nav_attr
    );

    let carriers = SourceCarriersInput {
        attribute: attr.to_owned(),
        navigation_attribute: nav_attr.to_owned(),
        ranges,
        navigation_sources: nav_sources,
        annotated_normalized: false,
    };

    let extracted = extract_source_map(baseline, &annotated, &carriers, false).unwrap();
    assert_eq!(extracted.source_map_status, "verified");
    assert!(extracted.complete);
    assert!(extracted.verified);
    assert_eq!(extracted.source_map.len(), 1);
    let entry = extracted.source_map.values().next().unwrap();
    assert_eq!(entry.text, "u=0(1)");
    assert_eq!(entry.ranges.len(), 1);
    assert_eq!(
        (entry.ranges[0].text_start, entry.ranges[0].text_end),
        (0, 3)
    );
    // Nested callout inside figure: innermost callout wins as navigation target!
    assert_eq!(extracted.source_navigation_map.len(), 1);
    assert!(
        extracted.source_navigation_map[0]
            .target
            .starts_with("reader-callout-")
    );

    // MarkedPassages with equation number exclusion and Unicode NBSP.
    let tok = "edit-tok";
    let marked_html = format!(
        concat!(
            "<html><body>",
            r#"<div class="flow-equation"><span data-flow-source-edit="{tok}" data-flow-source-edit-edge="start"></span><math>u=0</math><div class="flow-equation-number">(1)</div><span data-flow-source-edit="{tok}" data-flow-source-edit-edge="end"></span></div>"#,
            "<p>A\u{00a0} B</p>",
            "</body></html>"
        ),
        tok = tok
    );
    let marked = marked_passages_from_html(&marked_html, tok).unwrap();
    assert!(marked.valid);
    assert_eq!(marked.start_markers, 1);
    assert_eq!(marked.end_markers, 1);
    assert!(!marked.marking);
    assert_eq!(marked.texts, vec!["u=0(1)", "A B"]);
    assert_eq!(marked.intervals, vec![[0, 0, 3]]);

    assert_eq!(
        passage_texts_from_html(&marked_html).unwrap(),
        vec!["u=0(1)", "A B"]
    );
}

#[test]
fn carrier_whitespace_vs_marked_whitespace_and_equation_number_edge_cases() {
    // 1. CarrierPassages preserves whitespace at range boundaries, whereas
    //    MarkedPassages.intervals() and equation_number_ranges strip whitespace.
    let attr = "data-flow-source-ws";
    let mut ranges = FxHashMap::default();
    ranges.insert(
        "0".to_owned(),
        CarrierSourceRange {
            path: "/doc/main.typ".to_owned(),
            source_hash: "a".repeat(64),
            start: 0,
            end: 6,
            kind: "text".to_owned(),
        },
    );
    let baseline = "<html><body><p>alpha beta gamma</p></body></html>";
    let annotated = format!(
        r#"<html><body><p>alpha<span {attr}="0" data-flow-source-edge="start"></span> beta <span {attr}="0" data-flow-source-edge="end"></span>gamma</p></body></html>"#
    );
    let carriers = SourceCarriersInput {
        attribute: attr.to_owned(),
        navigation_attribute: "data-flow-nav-ws".to_owned(),
        ranges,
        navigation_sources: FxHashMap::default(),
        annotated_normalized: false,
    };
    let res = extract_source_map(baseline, &annotated, &carriers, false).unwrap();
    let entry = res.source_map.values().next().unwrap();
    // "alpha beta gamma": space before "beta" is at index 5, space after "beta" is at index 10.
    // CarrierPassages keeps both spaces -> [5, 11).
    assert_eq!(
        (entry.ranges[0].text_start, entry.ranges[0].text_end),
        (5, 11)
    );

    // MarkedPassages on the same spaces strips boundary whitespace -> [6, 10).
    let tok = "tok-ws";
    let marked_html = format!(
        r#"<html><body><p>alpha<span data-flow-source-edit="{tok}" data-flow-source-edit-edge="start"></span> beta <span data-flow-source-edit="{tok}" data-flow-source-edit-edge="end"></span>gamma</p></body></html>"#
    );
    let marked = marked_passages_from_html(&marked_html, tok).unwrap();
    assert_eq!(marked.intervals, vec![[0, 6, 10]]);

    // 2. Nested, excluded (<nav>/<svg>), and void (.flow-equation-number on <br>) guards.
    let eq_doc = concat!(
        "<html><body>",
        r#"<div class="flow-equation"><math>v=1</math><div class="flow-equation-number">(<span class="flow-equation-number">2</span>.3)</div></div>"#,
        r#"<div class="flow-equation"><nav><span class="flow-equation-number">nav</span></nav><svg><span class="flow-equation-number">svg</span></svg><br class="flow-equation-number"><math>w=2</math><div class="flow-equation-number">(4)</div></div>"#,
        "</body></html>"
    );
    let bundle = split_document(eq_doc, "eq-guards", 180_000, 140, None).unwrap();
    assert_eq!(bundle.passages.len(), 2);
    assert_eq!(bundle.passages[0].text, "v=1(2.3)");
    assert_eq!(bundle.passages[0].equation_number_ranges, vec![[3, 8]]);
    assert_eq!(bundle.passages[1].text, "w=2(4)");
    assert_eq!(bundle.passages[1].equation_number_ranges, vec![[3, 6]]);
}

#[test]
fn navigation_containers_reject_competing_siblings_and_handle_empty_and_partial_maps() {
    let nav_attr = "data-flow-nav-edge";
    let attr = "data-flow-src-edge";
    let mut nav_sources = FxHashMap::default();
    for id in ["0", "1"] {
        nav_sources.insert(
            id.to_owned(),
            CarrierSourceRange {
                path: "/doc/main.typ".to_owned(),
                source_hash: "b".repeat(64),
                start: 0,
                end: 10,
                kind: "invocation".to_owned(),
            },
        );
    }
    let carriers = SourceCarriersInput {
        attribute: attr.to_owned(),
        navigation_attribute: nav_attr.to_owned(),
        ranges: FxHashMap::default(),
        navigation_sources: nav_sources,
        annotated_normalized: false,
    };

    // Carrier 0 wraps TWO competing sibling figures -> rejected.
    // Carrier 1 wraps one empty callout -> still mapped (empty containers paint borders).
    let baseline = concat!(
        "<html><body>",
        r#"<figure id="fig-a"><p>A</p></figure><figure id="fig-b"><p>B</p></figure>"#,
        r#"<div id="empty-callout" class="flow-callout"></div>"#,
        "</body></html>"
    );
    let annotated = format!(
        concat!(
            "<html><body>",
            r#"<span {nav_attr}="0" data-flow-source-edge="start"></span>"#,
            r#"<figure id="fig-a"><p>A</p></figure><figure id="fig-b"><p>B</p></figure>"#,
            r#"<span {nav_attr}="0" data-flow-source-edge="end"></span>"#,
            r#"<span {nav_attr}="1" data-flow-source-edge="start"></span>"#,
            r#"<div id="empty-callout" class="flow-callout"></div>"#,
            r#"<span {nav_attr}="1" data-flow-source-edge="end"></span>"#,
            "</body></html>"
        ),
        nav_attr = nav_attr
    );

    let res = extract_source_map(baseline, &annotated, &carriers, false).unwrap();
    assert_eq!(res.source_navigation_map.len(), 1);
    assert_eq!(res.source_navigation_map[0].target, "empty-callout");

    // Unbalanced carrier in CarrierPassages rejects sourceMap but retains navigation map.
    let mut bad_ranges = FxHashMap::default();
    bad_ranges.insert(
        "0".to_owned(),
        CarrierSourceRange {
            path: "/doc/main.typ".to_owned(),
            source_hash: "b".repeat(64),
            start: 0,
            end: 1,
            kind: "text".to_owned(),
        },
    );
    let bad_carriers = SourceCarriersInput {
        ranges: bad_ranges,
        ..carriers
    };
    let unclosed_annotated = annotated.replace(
        "<p>A</p>",
        &format!(r#"<p><span {attr}="0" data-flow-source-edge="start"></span>A</p>"#),
    );
    let unclosed = extract_source_map(baseline, &unclosed_annotated, &bad_carriers, false).unwrap();
    assert_eq!(unclosed.source_map_status, "unmapped");
    assert!(unclosed.source_map.is_empty());
    assert_eq!(unclosed.source_navigation_map.len(), 1);
}

#[test]
fn script_style_cdata_and_split_attachment_invariants() {
    // Tags inside <script> and <style> must never be parsed as DOM elements.
    let doc = concat!(
        "<html><head><style>/* <div id=\"fake\"> */</style>",
        r#"<script>const s = '<p id="fake2">hello</p>';</script></head>"#,
        r#"<body><p id="real">Visible</p></body></html>"#
    );
    let audit = audit_content(doc).unwrap();
    assert!(!audit.elements.contains_key("div"));
    assert_eq!(audit.elements.get("p"), Some(&1));

    // Annotation preceding its marked term fails closed; empty body fails closed.
    assert!(
        split_document(
            r#"<html><body><span data-flow-targets='["later"]'>Note</span><span data-flow-mark="later">x</span></body></html>"#,
            "r1",
            180_000,
            140,
            None
        )
        .is_err()
    );
    assert!(split_document("<html><body></body></html>", "r1", 180_000, 140, None).is_err());

    // Source map attachment matches text and drops mismatched entries / unknown anchors.
    let base = split_document(doc, "r1", 180_000, 140, None).unwrap();
    let key = base.passages[0].key.clone();
    let mut sm = FxHashMap::default();
    sm.insert(
        key.clone(),
        SourceMapBlockEntry {
            text: "Visible".to_owned(),
            ranges: vec![MappedSourceRange {
                path: "/main.typ".to_owned(),
                source_hash: "c".repeat(64),
                start: 0,
                end: 7,
                kind: "text".to_owned(),
                text_start: 0,
                text_end: 7,
            }],
        },
    );
    let attachment = SourceMapAttachment {
        source_map: Some(sm),
        source_navigation_map: Some(vec![
            SourceNavigationEntry {
                path: "/main.typ".to_owned(),
                source_hash: "c".repeat(64),
                start: 0,
                end: 7,
                kind: "invocation".to_owned(),
                target: "real".to_owned(),
                section: None,
            },
            SourceNavigationEntry {
                path: "/main.typ".to_owned(),
                source_hash: "c".repeat(64),
                start: 0,
                end: 7,
                kind: "invocation".to_owned(),
                target: "missing-anchor".to_owned(),
                section: None,
            },
        ]),
    };
    let attached = split_document(doc, "r1", 180_000, 140, Some(&attachment)).unwrap();
    assert_eq!(
        attached.passages[0].source_ranges.as_ref().unwrap().len(),
        1
    );
    assert_eq!(attached.navigation_ranges.len(), 1);
    assert_eq!(
        attached.navigation_ranges[0].section.as_deref(),
        Some("section-0")
    );
}

#[test]
fn protocol_json_inputs_reject_unknown_fields() {
    // Valid payloads deserialize cleanly.
    assert!(
        serde_json::from_str::<SourceMapAttachment>(
            r#"{"sourceMap":{"k":{"text":"a","ranges":[{"path":"/p","source_hash":"h","start":0,"end":1,"kind":"text","text_start":0,"text_end":1}]}},"sourceNavigationMap":[{"path":"/p","source_hash":"h","start":0,"end":1,"kind":"invocation","target":"t"}]}"#
        )
        .is_ok()
    );
    assert!(
        serde_json::from_str::<SourceCarriersInput>(
            r#"{"attribute":"a","navigationAttribute":"n","ranges":{"0":{"path":"/p","source_hash":"h","start":0,"end":1,"kind":"text"}},"navigationSources":{},"annotatedNormalized":false}"#
        )
        .is_ok()
    );

    // Unknown top-level and nested fields must be rejected (fail closed).
    for bad_attachment in [
        r#"{"sourceMap":null,"sourceNavigationMap":null,"unexpected":1}"#,
        r#"{"sourceMap":{"k":{"text":"a","ranges":[],"extra":true}},"sourceNavigationMap":null}"#,
        r#"{"sourceMap":{"k":{"text":"a","ranges":[{"path":"/p","source_hash":"h","start":0,"end":1,"kind":"text","text_start":0,"text_end":1,"extra":1}]}},"sourceNavigationMap":null}"#,
        r#"{"sourceMap":null,"sourceNavigationMap":[{"path":"/p","source_hash":"h","start":0,"end":1,"kind":"invocation","target":"t","extra":1}]}"#,
    ] {
        assert!(
            serde_json::from_str::<SourceMapAttachment>(bad_attachment).is_err(),
            "expected unknown field rejection for {bad_attachment}"
        );
    }

    for bad_carriers in [
        r#"{"attribute":"a","navigationAttribute":"n","ranges":{},"navigationSources":{},"extra":true}"#,
        r#"{"attribute":"a","navigationAttribute":"n","ranges":{"0":{"path":"/p","source_hash":"h","start":0,"end":1,"kind":"text","extra":1}},"navigationSources":{}}"#,
    ] {
        assert!(
            serde_json::from_str::<SourceCarriersInput>(bad_carriers).is_err(),
            "expected unknown field rejection for {bad_carriers}"
        );
    }
}
