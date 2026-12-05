"""Section boundaries must preserve content, links and annotation associations."""

from pathlib import Path
import base64
import re
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from flow_reader.document.content import normalize_math_html
from flow_reader.document.native_document import import_accepted_document
from flow_reader.document.sections import BodyIndex, assign_block_ids, attach_source_map, separate_assets, split_document


def body(source):
    index = BodyIndex(source)
    index.feed(source)
    return source[index.body_start:index.body_end]


class SectionTests(unittest.TestCase):
    def test_flow_labels_ignore_empty_and_valueless_attributes(self):
        source = ('<html><body><h2 id="title">Topic</h2>'
                  '<p><span id="" data-flow-label="empty-id">Empty ID</span>'
                  '<span id data-flow-label="valueless-id">Valueless ID</span>'
                  '<span id="empty-label" data-flow-label="">Empty label</span>'
                  '<span id="valueless-label" data-flow-label>Valueless label</span></p>'
                  '<p id="valid" data-flow-label="label">Valid</p></body></html>')
        index = BodyIndex(source)
        index.feed(source)
        self.assertEqual(set(index.flow_labels), {'label'})
        bundle = split_document(source, 'flow', max_blocks=1)
        self.assertEqual(bundle.flow_labels, {
            'label': {'target': 'valid', 'section': bundle.manifest['anchors']['valid']}})

    def test_flow_labels_survive_source_map_attachment_without_anchor_aliases(self):
        source = ('<html><head><meta id="head" data-flow-label="head-label"></head><body>'
                  '<h2 id="title" data-flow-label="topic">Topic</h2>'
                  '<p id="first" data-flow-label="label">First</p>'
                  '<p id="duplicate" data-flow-label="label">Second</p>'
                  '<svg><g id="drawing" data-flow-label="svg-label"></g></svg>'
                  '<span data-flow-label="no-id">Unkeyed</span></body></html>')
        bundle = split_document(source, 'flow', max_blocks=1)
        expected = {'topic': {'target': 'title', 'section': bundle.manifest['anchors']['title']},
                    'label': {'target': 'first', 'section': bundle.manifest['anchors']['first']}}
        self.assertEqual(bundle.flow_labels, expected)
        self.assertTrue(set(expected).isdisjoint(bundle.manifest['anchors']))
        anchors = dict(bundle.manifest['anchors'])
        for source_map in (None, {bundle.passages[0]['key']: {
                'text': bundle.passages[0]['text'], 'ranges': [{'start': 0, 'end': 5}]}}):
            attached = attach_source_map(bundle, source_map, [])
            self.assertEqual(attached.flow_labels, expected)
            self.assertIsNot(attached.flow_labels, bundle.flow_labels)
            self.assertEqual(attached.manifest['anchors'], anchors)

    def test_label_wrappers_and_first_anchor(self):
        for wrapper in ('<div data-flow-label="def-convolution"><h2>Convolution</h2></div>',
                        '<div id="def-convolution" data-flow-label="def-convolution"><h2>1. Convolution</h2></div>'):
            normalized = normalize_math_html('<html><body>' + wrapper + '</body></html>')
            self.assertNotIn('<div', normalized)
            self.assertIn('<h2 data-flow-label="def-convolution"', normalized)
            self.assertEqual(normalized.count('id="def-convolution"'), int(' id=' in wrapper))
        self.assertEqual(normalize_math_html('<div id="outer" data-flow-label="a"><div data-flow-label="b"><h2>X</h2></div></div>'),
                         '<h2 data-flow-label="b" id="outer">X</h2>')
        source = normalize_math_html('<html><body><div data-flow-label="first"><h2>First</h2></div>'
                                     '<p id="real" data-flow-label="other">Later</p><h2>Next</h2></body></html>')
        bundle = split_document(source, 'labels', max_blocks=1)
        self.assertNotIn('first', bundle.manifest['anchors'])
        self.assertNotIn('other', bundle.manifest['anchors'])
        for anchor, section in bundle.manifest['anchors'].items():
            self.assertIn(f'id="{anchor}"'.encode(), bundle.documents[section])
        self.assertIn(b'data-flow-label="first"', bundle.documents[bundle.manifest['outline'][0]['section']])
        self.assertIn(b'data-flow-label="other"', bundle.documents[bundle.manifest['anchors']['real']])
        self.assertEqual([h['title'] for h in bundle.manifest['outline']], ['First', 'Next'])
        model = import_accepted_document(bundle, document_id='fixture', service_id='offline', generation=1).document
        self.assertEqual([block['kind'] for block in model['blocks']], ['heading', 'paragraph', 'heading'])
        for source in ('<div class="flow-equation" data-flow-label="x"><p>X</p></div>',
                       '<div data-flow-label="x"><p>X</p><p>Y</p></div>',
                       '<div data-flow-label="x">text<p>X</p></div>'):
            self.assertEqual(normalize_math_html(source), source)
        self.assertEqual(normalize_math_html('<div id="outer" data-flow-label="a"><p id="inner" data-flow-label="b">X</p></div>'),
                         '<p id="inner" data-flow-label="b">X</p>')

    def test_outline_keeps_every_heading_level_and_cross_section_anchor(self):
        headings = ''.join(f'<h{level}>Level <em>{level}</em></h{level}>'
                           for level in range(1, 7))
        headings += ('<div role="heading" aria-level="7">Level <div>7</div></div>'
                     '<div role="heading" aria-level="9">Level 9</div>')
        source = ('<html><body><nav><h2 id="navigation">Navigation only</h2></nav>'
                  + headings + '</body></html>')
        bundle = split_document(source, "heading-depths", max_blocks=1)
        outline = bundle.manifest["outline"]
        levels = [1, 2, 3, 4, 5, 6, 7, 9]
        self.assertEqual([heading["level"] for heading in outline], levels)
        self.assertEqual([heading["title"] for heading in outline],
                         [f"Level {level}" for level in levels])
        self.assertEqual(len({heading["section"] for heading in outline}), len(levels))
        for heading in outline:
            self.assertEqual(bundle.manifest["anchors"][heading["id"]], heading["section"])
            self.assertIn(f'id="{heading["id"]}"'.encode(), bundle.documents[heading["section"]])
        self.assertEqual(len(bundle.manifest["blocks"]), len(levels))

    def test_source_language_survives_section_transport(self):
        for root_language, body_language, expected in (
            (' lang="en"', '', "en"),
            (' lang="en"', ' lang="ko"', "ko"),
            (' lang="en"', ' lang=""', ""),
            ('', '', None),
        ):
            with self.subTest(root=root_language, body=body_language):
                source = (f'<html{root_language}><body{body_language}>'
                          '<h2 id="topic">English heading</h2><p lang="fr">Bonjour</p>'
                          '<p>Another passage.</p></body></html>')
                bundle = split_document(source, "language-test", max_blocks=1)
                self.assertEqual(bundle.manifest["language"], expected)
                self.assertEqual(len(bundle.documents), 3)
                for document in bundle.documents.values():
                    self.assertIn(f'<html{root_language}>'.encode(), document)
                    self.assertIn(f'<body{body_language}>'.encode(), document)
                self.assertTrue(any(b'lang="fr"' in document for document in bundle.documents.values()))

    def test_table_cells_have_stable_leaf_reading_keys(self):
        before = '<html><body><h2>Table topic</h2><table><tr><td>Name</td><td>Meaning</td></tr><tr><td>K</td><td>Keep this table passage.</td></tr></table></body></html>'
        after = before.replace('<tr><td>K</td>', '<tr><td>J</td><td>New row.</td></tr><tr><td>K</td>')
        keys = []
        for source in (before, after):
            indexed = assign_block_ids(source)
            keys.append(re.search(r'<td\b[^>]*data-reader-key="([^"]+)"[^>]*>Keep this table passage\.', indexed)[1])
        self.assertEqual(keys[0], keys[1])
        nested = '<html><body><table><tr><td><p>Only the leaf passage.</p></td></tr></table></body></html>'
        self.assertEqual(assign_block_ids(nested).count('data-reader-key='), 1)

    def test_callouts_have_navigation_anchors_without_duplicate_selection_passages(self):
        source = ('<html><body><h2>Topic</h2><figure>'
                  '<div class="flow-callout flow-note"><div class="flow-callout-title">Note</div>'
                  '<p>Existing keyed passage.</p>Unwrapped continuation.</div>'
                  '</figure></body></html>')
        indexed = assign_block_ids(source)
        target = re.search(r'class="flow-callout flow-note" id="([^"]+)"', indexed)[1]
        bundle = split_document(source, "callout", max_blocks=1)
        self.assertIn(target, bundle.manifest["anchors"])
        self.assertEqual(len(bundle.manifest["blocks"]), 2, "heading and existing paragraph only")
        self.assertEqual([passage["text"] for passage in bundle.passages],
                         ["Topic", "Existing keyed passage."])
        moved = assign_block_ids(source.replace('<figure>', '<p>Inserted elsewhere.</p><figure>'))
        self.assertIn(f'class="flow-callout flow-note" id="{target}"', moved)
        cell = ('<html><body><table><tr><td><div class="flow-callout flow-note">'
                'Unwrapped cell note.</div></td></tr></table></body></html>')
        self.assertEqual([passage["text"] for passage in split_document(cell, "cell").passages],
                         ["Unwrapped cell note."])

    def test_native_label_keys_follow_content_and_nested_labels_have_leaf_keys(self):
        before = '<html><body><h2>Figure topic</h2><div class="flow-canvas-label"><span class="flow-canvas-label-number">1</span><div class="flow-canvas-label-body">Keep this readable label.</div></div></body></html>'
        after = before.replace('>1</span>', '>12</span>').replace('<div class="flow-canvas-label">',
            '<div class="flow-canvas-label-body">Inserted unrelated label.</div><div class="flow-canvas-label">')
        keys = []
        for source in (before, after):
            indexed = assign_block_ids(source)
            keys.append(re.search(r'<div\b[^>]*class="flow-canvas-label-body"[^>]*data-reader-key="([^"]+)"[^>]*>Keep this readable label\.', indexed)[1])
        self.assertEqual(keys[0], keys[1])
        nested = '<html><body><div class="flow-canvas-label-body">outer<div class="flow-canvas-label-body">leaf</div></div></body></html>'
        self.assertEqual(assign_block_ids(nested).count('data-reader-key='), 1)

    def test_embedded_image_bytes_and_dimensions_survive_asset_separation(self):
        content = b"test-image-content"
        source = '<html><body><img width="300" height="200" src="data:image/png;base64,' + base64.b64encode(content).decode() + '"></body></html>'
        bundle = split_document(source, "revision-a")
        self.assertEqual(list(bundle.assets.values()), [content])
        self.assertIn(b'width="300" height="200"', bundle.documents["section-0"])

    def test_annotation_and_mark_stay_together_and_all_text_is_retained(self):
        source = '''<!doctype html><html><head><title>수학</title></head><body>
<h2 id="start">시작</h2><p>첫 문단 <a href="#note">각주</a></p>
<div><math><mrow data-flow-mark="x">𝑥</mrow></math></div>
<p>중간 설명</p><span data-flow-targets='["x"]'>수식 해설</span>
<h3 id="next">다음 절</h3><p>마지막 문단</p><section id="note">각주 내용</section>
</body></html>'''
        bundle = split_document(source, "revision-a", max_chars=100, max_blocks=2)
        parts = [content.decode() for content in bundle.documents.values()]
        self.assertGreater(len(parts), 1)
        self.assertEqual("".join(map(body, parts)), body(assign_block_ids(source)))
        with_mark = next(part for part in parts if 'data-flow-mark="x"' in part)
        self.assertIn("수식 해설", with_mark)
        for anchor in ("start", "next", "note"):
            self.assertIn(f'id="{anchor}"', bundle.documents[bundle.manifest["anchors"][anchor]].decode())
        self.assertEqual([heading["title"] for heading in bundle.manifest["outline"]], ["시작", "다음 절"])
        self.assertEqual(bundle.manifest["revision"], "revision-a")

    def test_reading_key_survives_section_boundary_and_generated_label_changes(self):
        before = '<html><body><h2>Topic</h2><p>Earlier text.</p><p id="loc-2">My reading position.</p></body></html>'
        after = before.replace('<p id="loc-2">', '<p>New paragraph.</p><p>Another new paragraph.</p><p id="loc-3">')
        old = split_document(before, "old", max_blocks=2)
        new = split_document(after, "new", max_blocks=2)
        old_index = BodyIndex(assign_block_ids(before)); old_index.feed(old_index.source)
        new_index = BodyIndex(assign_block_ids(after)); new_index.feed(new_index.source)
        key = next(key for key, block in old_index.blocks.items() if block == old_index.anchors["loc-2"])
        self.assertEqual(new_index.blocks[key], new_index.anchors["loc-3"])
        self.assertNotEqual(old.manifest["blocks"][key], new.manifest["blocks"][key])
        self.assertIn('My reading position.', new.documents[new.manifest["blocks"][key]].decode())

    def test_large_vector_is_an_unchanged_asset_and_document_links_stay_inline(self):
        drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="200">' + '<path d="M0 0L10 20"/>' * 2000 + '</svg>'
        source = '<html><body><figure>' + drawing + '</figure></body></html>'
        bundle = split_document(source, "revision-a")
        self.assertEqual(list(bundle.assets.values()), [drawing.encode()])
        self.assertLess(len(bundle.documents["section-0"]), 500)
        self.assertIn(b'loading="lazy"', bundle.documents["section-0"])
        native = '<div class="flow-canvas-stage">' + drawing + '</div>'
        self.assertEqual(separate_assets(native), (native, {}))
        linked = drawing.replace('</svg>', '<a href="#equation"><path d="M0 0L10 10"/></a></svg>')
        result, assets = separate_assets(linked)
        self.assertEqual(result, linked)
        self.assertEqual(assets, {})
        external = linked.replace('#equation', 'https://example.test/reference')
        self.assertEqual(separate_assets(external), (external, {}))


if __name__ == "__main__":
    unittest.main()
