"""Chapter-flow storage, accepted target resolution and HTTP delivery contracts."""

import copy
from contextlib import closing
import gzip
import hashlib
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# Support sibling fixtures in the combined explicit-file unittest invocation.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from flow_reader.compiler.project import Project
from flow_reader.compiler.inputs import input_fingerprint, source_signature
from flow_reader.document.sections import split_document
from flow_reader.errors import RevisionChanged
from flow_reader.server.http import etag_matches, handler_for
from flow_reader.server.offline import snapshot_inventory
from flow_reader.server.routing import handler_for_reader
from flow_reader.server.state import ReaderState
from flow_reader.services.chapter_flow import ChapterFlowStore, resolve_flow_map


def node(identifier='beat', *, lines=None, label=None, kind='beat', children=None):
    return {'id': identifier, 'kind': kind, 'role': 'move', 'title': identifier,
            'lines': lines or [2, 3], 'label': label, 'gist': 'A useful step.',
            'refs': ['lemma'], 'children': children or []}


def flow_map(*nodes, file='main.typ', title='Topic', lines=None):
    return {'schema_version': 1, 'extractor_version': 'fixture-1', 'lang': 'ko',
            'generated_at': '2026-12-03', 'files': [
                {'file': file, 'title': 'Chapter', 'sections': [
                    {'section_id': 'one', 'subsection_id': '', 'title': title,
                     'lines': lines or [1, 6], 'summary': 'Overview.', 'nodes': list(nodes)}]}]}


class ProjectFixture(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.source = '= Topic\nα first\nsecond\nthird\nfourth\nlast\n'
        self.path = self.root / 'main.typ'
        self.path.write_text(self.source, encoding='utf-8')
        self.project = Project(self.root, Path('main.typ'), self.root / 'packages')
        self.flow_path = self.root / '.lagrangian' / 'chapter-flow.json'

    def write_flow(self, data=None):
        self.flow_path.parent.mkdir(exist_ok=True)
        raw = json.dumps(flow_map(node()) if data is None else data, ensure_ascii=False).encode()
        self.flow_path.write_bytes(raw)
        return raw


class ChapterFlowStoreTests(ProjectFixture):
    def test_missing_valid_cached_edit_and_delete(self):
        store = ChapterFlowStore(self.root)
        self.assertIsNone(store.stamp())
        store.refresh()
        self.assertIsNone(store.data)
        raw = self.write_flow()
        info = self.flow_path.stat()
        self.assertEqual(store.stamp(), (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size))
        store.refresh()
        self.assertEqual(store.data, json.loads(raw))
        self.assertEqual(store.token, hashlib.sha256(raw).hexdigest()[:16])
        with patch('flow_reader.services.chapter_flow.json.loads', side_effect=AssertionError('reread')):
            store.refresh()
        old_token = store.token
        updated = flow_map(node('updated-longer-id'))
        self.write_flow(updated)
        store.refresh()
        self.assertNotEqual(store.token, old_token)
        self.assertEqual(store.data, updated)
        self.flow_path.unlink()
        store.refresh()
        self.assertIsNone(store.token)
        self.assertIsNone(store.data)
        self.write_flow()
        store.refresh()
        self.assertIsNotNone(store.token)

    def test_invalid_json_schema_and_empty_sections_clear_previous_data(self):
        variants = [b'{', b'\xff', b'[]', b'{"schema_version": 2, "files": []}',
                    b'{"schema_version": true, "files": []}',
                    b'{"schema_version": 1, "files": []}']
        empty = flow_map()
        empty['files'][0]['sections'] = []
        variants.append(json.dumps(empty).encode())
        for object_path, value in [
            (('files',), {}), (('files', 0), 'bad'), (('files', 0, 'file'), None),
            (('files', 0, 'title'), 1), (('files', 0, 'sections'), {}),
            (('files', 0, 'sections', 0), None),
            (('files', 0, 'sections', 0, 'section_id'), 1),
            (('files', 0, 'sections', 0, 'subsection_id'), None),
            (('files', 0, 'sections', 0, 'summary'), []),
            (('files', 0, 'sections', 0, 'lines'), [True, 2]),
            (('files', 0, 'sections', 0, 'nodes'), {}),
        ]:
            data = flow_map(node())
            target = data
            for part in object_path[:-1]:
                target = target[part]
            target[object_path[-1]] = value
            variants.append(json.dumps(data).encode())
        for field, value in [('id', 1), ('kind', 'unknown'), ('role', 'other'), ('title', None),
                             ('lines', [3, 2]), ('lines', [0, 1]), ('lines', [1]),
                             ('label', []), ('gist', None), ('refs', [1]), ('children', [None])]:
            broken = node()
            broken[field] = value
            variants.append(json.dumps(flow_map(broken)).encode())
        missing_label = node()
        del missing_label['label']
        variants.append(json.dumps(flow_map(missing_label)).encode())
        for raw in variants:
            with self.subTest(raw=raw):
                store = ChapterFlowStore(self.root)
                self.write_flow()
                store.refresh()
                self.assertIsNotNone(store.token)
                self.flow_path.write_bytes(raw)
                store.refresh()
                self.assertIsNone(store.data)
                self.assertIsNone(store.token)

    def test_size_limit_and_atomic_replacement(self):
        raw = self.write_flow()
        exact = ChapterFlowStore(self.root, max_bytes=len(raw))
        exact.refresh()
        self.assertIsNotNone(exact.data)
        small = ChapterFlowStore(self.root, max_bytes=len(raw) - 1)
        small.refresh()
        self.assertIsNone(small.token)
        old_stamp = exact.stamp()
        temporary = self.flow_path.with_suffix('.tmp')
        temporary.write_bytes(raw)
        temporary.replace(self.flow_path)
        self.assertNotEqual(exact.stamp(), old_stamp)
        exact.refresh()
        self.assertEqual(exact.token, hashlib.sha256(raw).hexdigest()[:16])
        self.assertEqual(ChapterFlowStore(self.root).max_bytes, 16 * 1024 * 1024)

    def test_symlink_directory_and_file_cannot_escape(self):
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        external = Path(outside.name)
        (external / 'chapter-flow.json').write_text(json.dumps(flow_map(node())))
        self.flow_path.parent.symlink_to(external, target_is_directory=True)
        store = ChapterFlowStore(self.root)
        self.assertIsNone(store.stamp())
        store.refresh()
        self.assertIsNone(store.token)
        self.flow_path.parent.unlink()
        self.flow_path.parent.mkdir()
        self.flow_path.symlink_to(external / 'chapter-flow.json')
        self.assertIsNone(store.stamp())
        store.refresh()
        self.assertIsNone(store.data)
        self.flow_path.unlink()
        # Nonregular inputs must not block a request thread.
        os.mkfifo(self.flow_path)
        store.refresh()
        self.assertIsNone(store.stamp())


class FlowResolutionTests(ProjectFixture):
    def setUp(self):
        super().setUp()
        self.bundle = split_document(
            '<html><body><h2 id="topic">Topic</h2>'
            '<div class="flow-callout" id="container"><p id="first">First</p></div>'
            '<p id="second" data-flow-label="lemma">Second</p></body></html>',
            'revision', max_blocks=1)
        self.start = [0]
        self.start.extend(index + 1 for index, char in enumerate(self.source) if char == '\n')

    def span(self, first, last, **extra):
        return {'path': str(self.path), 'start': self.start[first - 1],
                'end': self.start[last],
                'source_hash': hashlib.sha256(self.source.encode('utf-8')).hexdigest(), **extra}

    def mapping(self, identifier, first, last):
        passage = next(part for part in self.bundle.passages if part['id'] == identifier)
        passage['source_ranges'] = [self.span(first, last)]
        return passage['key']

    def resolve(self, data, *, status='ready', dependencies=()):
        before = copy.deepcopy(data)
        result, cacheable = resolve_flow_map(self.project, dependencies, self.bundle, data,
                                            flow_token='flow-token', source_map_status=status)
        self.resolution_cacheable = cacheable
        self.assertEqual(data, before, 'resolution cannot mutate cached extractor data')
        self.assertNotIn(str(self.root), json.dumps(result))
        return result

    def test_source_ranges_use_unicode_char_offsets_and_exclusive_end(self):
        heading = self.mapping('topic', 1, 1)
        first = self.mapping('first', 2, 2)
        second = self.mapping('second', 3, 3)
        # Repeated source spans still produce only one key per passage.
        self.bundle.passages[1]['source_ranges'].append(self.span(2, 2))
        data = self.resolve(flow_map(node(lines=[2, 2]), node('other', lines=[3, 3]),
                                     node('both', lines=[2, 3])))
        self.assertEqual({key: data[key] for key in (
            'available', 'flowToken', 'revision', 'sourceMapStatus', 'schemaVersion',
            'extractorVersion', 'lang', 'generatedAt')}, {
                'available': True, 'flowToken': 'flow-token', 'revision': 'revision',
                'sourceMapStatus': 'ready', 'schemaVersion': 1, 'extractorVersion': 'fixture-1',
                'lang': 'ko', 'generatedAt': '2026-12-03'})
        section = data['files'][0]['sections'][0]
        self.assertEqual(section['target'], 'topic')
        self.assertEqual([part['keys'] for part in section['nodes']], [[first], [second], [first, second]])
        self.assertEqual([part['target'] for part in section['nodes']], ['first', 'second', 'first'])
        self.assertNotIn(heading, section['nodes'][0]['keys'])
        self.assertEqual(section['nodes'][1]['section'], self.bundle.manifest['anchors']['second'])

    def test_navigation_container_wins_and_nested_proof_steps_resolve_or_inherit(self):
        first = self.mapping('first', 2, 2)
        second = self.mapping('second', 3, 3)
        self.bundle.navigation_ranges = [self.span(2, 3, target='container'),
                                         self.span(1, 6, target='not-an-anchor')]
        proof = node('proof', kind='proof_step', lines=[3, 3], children=[
            node('nested', kind='proof_step', lines=[6, 6])])
        data = self.resolve(flow_map(node(lines=[2, 3], label='second', children=[
            proof, node('unmapped', kind='proof_step', lines=[5, 5])])))
        beat = data['files'][0]['sections'][0]['nodes'][0]
        self.assertEqual(beat['target'], 'container')
        self.assertEqual(beat['keys'], [first, second])
        step = beat['children'][0]
        self.assertEqual(step['target'], 'container')
        self.assertEqual(step['keys'], [second])
        self.assertEqual(step['children'][0]['target'], 'container')
        self.assertEqual(step['children'][0]['keys'], [])
        self.assertEqual(beat['children'][1]['target'], 'container')
        self.assertEqual(beat['children'][1]['keys'], [])

    def test_crlf_preserves_original_offsets_for_passages_and_navigation(self):
        self.source = self.source.replace('\n', '\r\n')
        self.path.write_bytes(self.source.encode('utf-8'))
        self.start = [0, *(index + 1 for index, char in enumerate(self.source) if char == '\n')]
        for navigation in (False, True):
            with self.subTest(navigation=navigation):
                self.bundle.navigation_ranges = []
                for passage in self.bundle.passages:
                    passage.pop('source_ranges', None)
                if navigation:
                    self.bundle.navigation_ranges = [self.span(6, 6, target='second')]
                    keys = []
                else:
                    keys = [self.mapping('second', 6, 6)]
                # The exclusive end is len(raw.decode()), beyond the length
                # of newline-normalized text. Both carrier kinds must work.
                data = self.resolve(flow_map(node(lines=[6, 6]), lines=[6, 6]))
                section = data['files'][0]['sections'][0]
                self.assertEqual(section['nodes'][0]['target'], 'second')
                self.assertEqual(section['nodes'][0]['keys'], keys)
                self.assertEqual(section['target'], 'topic' if navigation else 'second')
                self.assertTrue(self.resolution_cacheable)

    def test_stale_or_unverified_ranges_use_accepted_labels_and_outline(self):
        self.mapping('first', 1, 1)
        self.mapping('second', 2, 2)
        self.bundle.navigation_ranges = [self.span(2, 2, target='container')]
        data = flow_map(node(lines=[2, 2]), node('label', lines=[2, 2], label='lemma'),
                        lines=[2, 2])
        initial = self.resolve(data)['files'][0]['sections'][0]
        self.assertEqual(initial['target'], 'second')
        self.assertEqual(initial['nodes'][0]['target'], 'container')
        self.assertTrue(self.resolution_cacheable)
        # Moving a newline would otherwise reinterpret an old span as line 2.
        self.path.write_text('\n' + self.source, encoding='utf-8')
        stale = self.resolve(data)['files'][0]['sections'][0]
        self.assertEqual(stale['target'], 'topic')
        self.assertEqual([item['target'] for item in stale['nodes']], ['topic', 'second'])
        self.assertEqual([item['keys'] for item in stale['nodes']], [[], []])
        self.assertFalse(self.resolution_cacheable)
        self.path.write_bytes(self.source.encode('utf-8'))
        for passage in self.bundle.passages:
            for span in passage.get('source_ranges', []):
                span.pop('source_hash')
        self.bundle.navigation_ranges[0].pop('source_hash')
        self.assertEqual(self.resolve(data)['files'][0]['sections'][0], stale)
        self.assertFalse(self.resolution_cacheable)

    def test_pending_labels_anchor_priority_outline_and_enclosing_section_fallback(self):
        # An anchor named lemma takes priority over its flow-label alias.
        self.bundle.flow_labels['topic'] = self.bundle.flow_labels['lemma']
        data = self.resolve(flow_map(node('label', label='lemma', children=[
            node('inherit', kind='proof_step', lines=[6, 6])]),
            node('anchor', label='topic'), node('outline', label='missing'),
            title='  tOpIc  '), status='pending')
        section = data['files'][0]['sections'][0]
        self.assertEqual(section['target'], 'topic')
        self.assertEqual(section['nodes'][0]['target'], 'second')
        self.assertEqual(section['nodes'][0]['children'][0]['target'], 'second')
        self.assertEqual(section['nodes'][1]['target'], 'topic')
        self.assertEqual(section['nodes'][2]['target'], 'topic')
        self.assertTrue(all(part['keys'] == [] for part in section['nodes']))
        self.assertEqual(data['sourceMapStatus'], 'pending')

    def test_file_matching_exact_then_unique_basename_and_ambiguous_rejection(self):
        self.mapping('first', 2, 2)
        for file in ('main.typ', 'old/location/main.typ', str(self.path)):
            with self.subTest(file=file):
                data = self.resolve(flow_map(node(), file=file))
                self.assertEqual(data['files'][0]['file'], 'main.typ')
                self.assertEqual(data['files'][0]['sections'][0]['nodes'][0]['target'], 'first')
        other = self.root / 'other' / 'main.typ'
        other.parent.mkdir()
        other.write_text(self.source)
        data = self.resolve(flow_map(node(), file='old/main.typ'), dependencies={str(other)})
        self.assertEqual(data['files'][0]['sections'][0]['nodes'][0]['target'], 'topic')
        # Exact accepted paths still win even when the basename is ambiguous.
        data = self.resolve(flow_map(node()), dependencies={str(other)})
        self.assertEqual(data['files'][0]['sections'][0]['nodes'][0]['target'], 'first')
        data = self.resolve(flow_map(node(), file='/private/outside/missing.typ', title='No heading'))
        self.assertEqual(data['files'][0]['file'], 'missing.typ')
        self.assertEqual(data['files'][0]['sections'][0]['nodes'][0]['target'], None)
        self.assertNotIn('/private/outside', json.dumps(data))
        self.path.write_bytes(b'\xff')
        self.assertEqual(self.resolve(flow_map(node()))['files'][0]['sections'][0]['target'], 'topic')

    def test_unique_basename_ignores_package_and_external_dependencies(self):
        chapter = self.root / 'chapter 3' / '3.3.typ'
        chapter.parent.mkdir()
        chapter.write_text(self.source, encoding='utf-8')
        key = self.mapping('first', 2, 2)
        passage = next(part for part in self.bundle.passages if part['id'] == 'first')
        passage['source_ranges'][0]['path'] = str(chapter)
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        package = self.project.packages / 'example' / chapter.name
        external = Path(outside.name).resolve() / chapter.name
        package.parent.mkdir(parents=True)
        for path in (package, external):
            path.write_text(self.source, encoding='utf-8')
        for excluded in ((), (package,), (external,), (package, external)):
            with self.subTest(excluded=excluded):
                data = self.resolve(flow_map(node(lines=[2, 2]), file='3.3.typ', lines=[2, 2]),
                                    dependencies={str(path) for path in (chapter, *excluded)})
                file = data['files'][0]
                self.assertEqual(file['file'], 'chapter 3/3.3.typ')
                self.assertEqual(file['sections'][0]['target'], 'first')
                self.assertEqual(file['sections'][0]['nodes'][0]['target'], 'first')
                self.assertEqual(file['sections'][0]['nodes'][0]['keys'], [key])
                self.assertTrue(self.resolution_cacheable)

    def test_deleted_dependency_cannot_match_sibling_basename(self):
        paths = [self.root / name / 'chapter.typ' for name in ('a', 'b')]
        keys = {}
        for path, target in zip(paths, ('first', 'second')):
            path.parent.mkdir()
            path.write_text(self.source, encoding='utf-8')
            passage = next(part for part in self.bundle.passages if part['id'] == target)
            passage['source_ranges'] = [self.span(2, 2, path=str(path))]
            keys[target] = passage['key']
        data = flow_map(node(lines=[2, 2]), node('label', lines=[2, 2], label='first'),
                        file='a/chapter.typ', lines=[2, 2])
        for file in ('b/chapter.typ', 'old/chapter.typ'):
            data['files'].extend(flow_map(node(lines=[2, 2]), file=file, lines=[2, 2])['files'])
        dependencies = {str(path) for path in paths}
        for navigation in (False, True):
            with self.subTest(navigation=navigation):
                self.bundle.navigation_ranges = (
                    [self.span(2, 2, path=str(path), target=target)
                     for path, target in zip(paths, ('first', 'container'))]
                    if navigation else [])
                paths[0].write_text(self.source, encoding='utf-8')
                initial = self.resolve(data, dependencies=dependencies)['files']
                self.assertEqual(initial[0]['sections'][0]['nodes'][0]['target'], 'first')
                self.assertEqual(initial[0]['sections'][0]['nodes'][0]['keys'], [keys['first']])
                self.assertTrue(self.resolution_cacheable)
                paths[0].unlink()
                resolved = self.resolve(data, dependencies=dependencies)['files']
                missing, existing, ambiguous = [file['sections'][0] for file in resolved]
                self.assertEqual([file['file'] for file in resolved],
                                 ['a/chapter.typ', 'b/chapter.typ', 'old/chapter.typ'])
                self.assertEqual(missing['target'], 'topic')
                self.assertEqual([item['target'] for item in missing['nodes']], ['topic', 'first'])
                self.assertEqual([item['keys'] for item in missing['nodes']], [[], []])
                self.assertEqual(existing['target'], 'second')
                self.assertEqual(existing['nodes'][0]['target'], 'container' if navigation else 'second')
                self.assertEqual(existing['nodes'][0]['keys'], [keys['second']])
                self.assertEqual(ambiguous['nodes'][0]['target'], 'topic')
                self.assertEqual(ambiguous['nodes'][0]['keys'], [])
                self.assertFalse(self.resolution_cacheable)


class FlowHTTPTests(ProjectFixture):
    def setUp(self):
        super().setUp()
        self.state = ReaderState(self.project, self.root / 'output', 'https://paged.example/', False)
        self.addCleanup(self.state.close)
        self.state.bundle = split_document('<html><body><h2 id="topic">Topic</h2>'
                                           '<p id="body" data-flow-label="lemma">Body</p></body></html>',
                                           'revision')
        self.state.revision = 'revision'
        self.state.report = {'sourceMapStatus': 'pending'}
        self.state.manifest_json = json.dumps(self.state.bundle.manifest).encode()
        self.state.shared_edit_stamp = self.state.shared_edit.stamp()
        self.flow_path.parent.mkdir(exist_ok=True)
        self.accept_sources()

    def accept_sources(self):
        self.state.source_stamp = source_signature(self.project, self.state.accepted_dependencies)
        self.state.accepted_inputs = input_fingerprint(self.project, self.state.accepted_dependencies)

    def serve(self, handler):
        server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .01}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), thread.join(2)))
        return server

    def request(self, server, path='/api/flow', headers=None):
        with closing(HTTPConnection('127.0.0.1', server.server_port, timeout=3)) as client:
            client.request('GET', path, headers=headers or {})
            response = client.getresponse()
            data = response.read()
            return response, data

    def test_http_delivery_compression_caching_and_revision_errors(self):
        self.write_flow(flow_map(node(label='lemma')))
        server = self.serve(handler_for(self.state))
        response, data = self.request(server, '/api/flow?revision=revision')
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader('Content-Type'), 'application/json')
        self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
        self.assertTrue(json.loads(data)['available'])
        self.assertEqual(json.loads(data)['files'][0]['sections'][0]['nodes'][0]['target'], 'body')
        etag = response.getheader('ETag')
        self.assertEqual(etag, 'W/"' + hashlib.sha256(data).hexdigest() + '"')
        response, compressed = self.request(server, '/api/flow?revision=revision', {'Accept-Encoding': 'gzip'})
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader('Content-Encoding'), 'gzip')
        self.assertNotEqual(compressed, data)
        self.assertEqual(gzip.decompress(compressed), data)
        self.assertEqual(response.getheader('ETag'), etag)
        response, empty = self.request(server, '/api/flow?revision=revision', {'If-None-Match': etag})
        self.assertEqual(response.status, 304)
        self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
        self.assertEqual(empty, b'')
        for encoding in ('identity', 'gzip'):
            for validator in (etag.removeprefix('W/'), etag, '"unrelated", ' + etag, '*'):
                with self.subTest(encoding=encoding, validator=validator):
                    response, empty = self.request(server, '/api/flow?revision=revision',
                                                   {'If-None-Match': validator,
                                                    'Accept-Encoding': encoding})
                    self.assertEqual(response.status, 304)
                    self.assertEqual(response.getheader('ETag'), etag)
                    self.assertEqual(empty, b'')
        response, _ = self.request(server, headers={'If-None-Match': etag})
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader('Cache-Control'), 'no-store')
        for query, expected in [('revision=old', 409), ('revision=', 409),
                                ('revision=revision&revision=revision', 400),
                                ('revision=&revision=revision', 400)]:
            self.assertEqual(self.request(server, '/api/flow?' + query)[0].status, expected)
        self.flow_path.unlink()
        response, data = self.request(server)
        self.assertEqual(response.status, 404)
        self.assertEqual(json.loads(data), {'available': False})
        self.state.bundle = None
        self.assertEqual(self.request(server)[0].status, 503)
        self.assertIsNone(self.state.flow_payload())

    def test_shared_document_mount(self):
        self.write_flow()
        inventory = SimpleNamespace(snapshot=lambda **kwargs: {'documents': []})
        server = self.serve(handler_for_reader({'doc': self.state}, inventory, object(), capability='fixture'))
        for path in ('/d/doc/api/flow', '/d/doc/api/flow?revision=revision'):
            response, data = self.request(server, path, {'Accept-Encoding': 'gzip'})
            self.assertEqual(response.status, 200)
            self.assertTrue(json.loads(gzip.decompress(data))['available'])
        self.assertEqual(self.request(server, '/d/doc/api/flow?revision=old')[0].status, 409)

    def test_escaped_surrogates_remain_readable_in_http_payload(self):
        data = flow_map(node(label='lemma'))
        section = data['files'][0]['sections'][0]
        section['summary'] = 'Overview \ud800'
        section['nodes'][0]['gist'] = '설명 \udfff'
        data['extractor_version'] = 'fixture-\ud800'
        raw = json.dumps(data, ensure_ascii=True).encode('utf-8')
        self.flow_path.write_bytes(raw)
        self.assertEqual(self.state.public()['flowToken'], hashlib.sha256(raw).hexdigest()[:16])
        server = self.serve(handler_for(self.state))
        response, payload = self.request(server, '/api/flow?revision=revision')
        self.assertEqual(response.status, 200)
        resolved = json.loads(payload.decode('utf-8'))
        resolved_section = resolved['files'][0]['sections'][0]
        self.assertEqual(resolved_section['summary'], section['summary'])
        self.assertEqual(resolved_section['nodes'][0]['gist'], section['nodes'][0]['gist'])
        self.assertEqual(resolved['extractorVersion'], data['extractor_version'])
        self.assertIsNotNone(self.state._flow_cache)
        response, compressed = self.request(server, '/api/flow?revision=revision',
                                            {'Accept-Encoding': 'gzip'})
        self.assertEqual(response.status, 200)
        self.assertEqual(gzip.decompress(compressed), payload)
        response, empty = self.request(server, '/api/flow?revision=revision',
                                      {'If-None-Match': response.getheader('ETag')})
        self.assertEqual(response.status, 304)
        self.assertEqual(empty, b'')

    def test_conditional_get_uses_weak_comparison_for_both_validator_forms(self):
        for current in ('"abc"', 'W/"abc"'):
            for supplied in ('"abc"', 'W/"abc"', '"other", W/"abc"', '*'):
                with self.subTest(current=current, supplied=supplied):
                    self.assertTrue(etag_matches({'If-None-Match': supplied}, current))
            self.assertFalse(etag_matches({'If-None-Match': '"different"'}, current))

    def test_populated_cache_after_source_edit_uses_uncached_fallback_and_recovers(self):
        raw = self.path.read_bytes()
        source_range = {'path': str(self.path), 'source_hash': hashlib.sha256(raw).hexdigest(),
                        'start': len('= Topic\n'), 'end': len('= Topic\nα first')}
        passage = next(part for part in self.state.bundle.passages if part['id'] == 'body')
        passage['source_ranges'] = [source_range]
        self.state.bundle.navigation_ranges = [dict(source_range, target='body')]
        self.write_flow(flow_map(node(lines=[2, 2]), node('label', lines=[2, 2], label='lemma')))
        self.state.report['sourceMapStatus'] = 'ready'
        first = self.state.flow_payload('revision')
        initial = json.loads(first[0])['files'][0]['sections'][0]['nodes']
        self.assertEqual([item['target'] for item in initial], ['body', 'body'])
        self.assertEqual(initial[0]['keys'], [passage['key']])
        self.assertIsNotNone(self.state._flow_cache)
        self.path.write_bytes(b'\n' + raw)
        stale = self.state.flow_payload('revision')
        resolved = json.loads(stale[0])['files'][0]['sections'][0]['nodes']
        self.assertEqual([item['target'] for item in resolved], ['topic', 'body'])
        self.assertEqual([item['keys'] for item in resolved], [[], []])
        self.assertIsNone(self.state._flow_cache)
        with patch('flow_reader.server.state.resolve_flow_map', wraps=resolve_flow_map) as resolve:
            self.assertEqual(self.state.flow_payload('revision'), stale)
            resolve.assert_called_once()
        self.assertEqual(json.loads(first[0])['flowToken'], json.loads(stale[0])['flowToken'])
        # Restoration keeps the same cache key and must recover source mapping.
        self.path.write_bytes(raw)
        self.accept_sources()
        self.assertEqual(self.state.flow_payload('revision'), first)
        self.assertIsNotNone(self.state._flow_cache)

    def test_stale_spans_cannot_map_b_to_a_or_poison_current_input_cache(self):
        raw = b'= Topic\nA\nB\n'
        self.path.write_bytes(raw)
        self.state.bundle = split_document(
            '<html><body><h2 id="topic">Topic</h2><p id="a">A</p>'
            '<p id="b">B</p></body></html>', 'revision')
        passages = {part['id']: part for part in self.state.bundle.passages}
        for target, start, end in [('a', 8, 10), ('b', 10, 12)]:
            passages[target]['source_ranges'] = [{
                'path': str(self.path), 'source_hash': hashlib.sha256(raw).hexdigest(),
                'start': start, 'end': end}]
        self.write_flow(flow_map(node(lines=[3, 3]), node('label', lines=[3, 3], label='b')))
        self.state.report['sourceMapStatus'] = 'ready'
        self.accept_sources()
        for navigation in (False, True):
            with self.subTest(navigation=navigation):
                self.state._flow_cache = None
                self.state.bundle.navigation_ranges = (
                    [dict(passages['a']['source_ranges'][0], target='a')] if navigation else [])
                # Original offsets resolve line 3 to b. With two heading
                # characters replaced by newlines, old a offsets span line 3.
                first = self.state.flow_payload('revision')
                nodes = json.loads(first[0])['files'][0]['sections'][0]['nodes']
                self.assertEqual([item['target'] for item in nodes], ['b', 'b'])
                self.path.write_bytes(b'= Top\n\n\nA\nB\n')
                stale = self.state.flow_payload('revision')
                nodes = json.loads(stale[0])['files'][0]['sections'][0]['nodes']
                self.assertEqual([item['target'] for item in nodes], ['topic', 'b'])
                self.assertEqual([item['keys'] for item in nodes], [[], []])
                self.assertIsNone(self.state._flow_cache)
                # Even current accepted-input metadata cannot authorize old
                # carrier hashes, e.g. during a late source-map publication.
                self.accept_sources()
                self.assertEqual(self.state.flow_payload('revision'), stale)
                self.assertIsNone(self.state._flow_cache)
                self.path.write_bytes(raw)
                self.accept_sources()
                self.assertEqual(self.state.flow_payload('revision'), first)
                self.assertIsNotNone(self.state._flow_cache)

    def test_source_edit_during_resolution_prevents_cache_admission(self):
        self.write_flow()

        def resolve_then_edit(*args, **kwargs):
            result = resolve_flow_map(*args, **kwargs)
            self.path.write_bytes(b'\n' + self.path.read_bytes())
            return result

        with patch('flow_reader.server.state.resolve_flow_map', side_effect=resolve_then_edit):
            self.assertIsNotNone(self.state.flow_payload('revision'))
        self.assertIsNone(self.state._flow_cache)

    def test_freshness_read_errors_before_reuse_and_admission_return_uncached_fallback(self):
        raw = self.path.read_bytes()
        source_range = {'path': str(self.path), 'source_hash': hashlib.sha256(raw).hexdigest(),
                        'start': len('= Topic\n'), 'end': len('= Topic\nα first')}
        passage = next(part for part in self.state.bundle.passages if part['id'] == 'body')
        passage['source_ranges'] = [source_range]
        self.state.bundle.navigation_ranges = [dict(source_range, target='body')]
        self.write_flow(flow_map(node(lines=[2, 2]), node('label', lines=[2, 2], label='lemma')))
        self.state.report['sourceMapStatus'] = 'ready'
        server = self.serve(handler_for(self.state))
        original = self.state.flow_payload('revision')
        mapped = json.loads(original[0])['files'][0]['sections'][0]['nodes']
        self.assertEqual([item['target'] for item in mapped], ['body', 'body'])
        self.assertEqual(mapped[0]['keys'], [passage['key']])
        for check, value in (('source_signature', self.state.source_stamp),
                             ('input_fingerprint', self.state.accepted_inputs)):
            for failure_at in (1, 2):
                with self.subTest(check=check, failure_at=failure_at):
                    # The first check must bypass a populated cache; the second
                    # fails after source ranges have already been projected.
                    if failure_at == 2:
                        self.state._flow_cache = None
                    effects = [value] * (failure_at - 1) + [PermissionError('source unreadable')]
                    with patch('flow_reader.services.accepted_snapshot.' + check,
                               side_effect=effects) as freshness:
                        response, data = self.request(server, '/api/flow?revision=revision')
                        self.assertEqual(response.status, 200)
                        self.assertEqual(freshness.call_count, failure_at)
                    nodes = json.loads(data)['files'][0]['sections'][0]['nodes']
                    self.assertEqual([item['target'] for item in nodes], ['topic', 'body'])
                    self.assertEqual([item['keys'] for item in nodes], [[], []])
                    self.assertIsNone(self.state._flow_cache)
                    self.assertEqual(self.state.flow_payload('revision'), original)
                    self.assertIsNotNone(self.state._flow_cache)

    def test_source_discovery_errors_return_uncached_fallback_and_recover(self):
        raw = self.path.read_bytes()
        span = {'path': str(self.path), 'source_hash': hashlib.sha256(raw).hexdigest(),
                'start': len('= Topic\n'), 'end': len('= Topic\nα first')}
        passage = next(part for part in self.state.bundle.passages if part['id'] == 'body')
        passage['source_ranges'] = [span]
        self.state.bundle.navigation_ranges = [dict(span, target='body')]
        self.write_flow(flow_map(node(lines=[2, 2]), node('label', lines=[2, 2], label='lemma')))
        self.state.report['sourceMapStatus'] = 'ready'
        server = self.serve(handler_for(self.state))
        original = self.state.flow_payload('revision')
        mapped = json.loads(original[0])['files'][0]['sections'][0]['nodes']
        self.assertEqual([item['target'] for item in mapped], ['body', 'body'])
        self.assertEqual(mapped[0]['keys'], [passage['key']])

        def unreadable_dependencies():
            yield self.path
            raise PermissionError('dependency stat/resolve denied')

        for compiling in (True, False):
            with self.subTest(compiling=compiling):
                self.state.compiling = compiling
                if not compiling:
                    # Exercise discovery after a successful freshness check.
                    self.state._flow_cache = None
                with patch('flow_reader.services.chapter_flow.source_paths',
                           side_effect=lambda *args: unreadable_dependencies()) as discovery:
                    response, payload = self.request(server, '/api/flow?revision=revision')
                    self.assertEqual(response.status, 200)
                    discovery.assert_called_once()
                nodes = json.loads(payload)['files'][0]['sections'][0]['nodes']
                self.assertEqual([item['target'] for item in nodes], ['topic', 'body'])
                self.assertEqual([item['keys'] for item in nodes], [[], []])
                self.assertIsNone(self.state._flow_cache)
                self.state.compiling = False
                self.assertEqual(self.state.flow_payload('revision'), original)
                self.assertIsNotNone(self.state._flow_cache)

    def test_state_token_reload_payload_cache_and_offline_inventory(self):
        self.assertIsNone(self.state.public()['flowToken'])
        self.write_flow()
        token = self.state.public()['flowToken']
        self.assertIsNotNone(token)
        first = self.state.flow_payload('revision')
        with patch('flow_reader.server.state.resolve_flow_map', side_effect=AssertionError('cache miss')):
            self.assertEqual(self.state.flow_payload(), first)
        self.state.compiling = True
        self.assertEqual(self.state.flow_payload(), first)
        self.state.compiling = False
        self.state.report = {'sourceMapStatus': 'ready'}
        mapped = self.state.flow_payload()
        self.assertNotEqual(first[2], mapped[2])
        self.assertEqual(json.loads(mapped[0])['sourceMapStatus'], 'ready')
        with self.assertRaises(RevisionChanged):
            self.state.flow_payload('old')
        inventory = snapshot_inventory(self.state)
        self.assertIsNone(inventory['state']['flowToken'])
        self.assertEqual(inventory['resources'], ['api/sections/section-0?revision=revision'])
        self.assertEqual(self.state.public()['flowToken'], token)
        self.write_flow(flow_map(node('new-node')))
        self.assertNotEqual(self.state.public()['flowToken'], token)
        self.assertNotEqual(self.state.flow_payload()[2], mapped[2])
        self.flow_path.unlink()
        self.assertIsNone(self.state.public()['flowToken'])
        self.assertIsNone(self.state.flow_payload())
        self.assertIsNone(self.state._flow_cache)

    def test_kernel_publication_collects_labels_from_served_sections(self):
        kernel_bundle = self.state.bundle
        kernel_bundle.flow_labels.clear()
        original_anchors = dict(kernel_bundle.manifest['anchors'])
        kernel = SimpleNamespace(split_document_kernel=Mock(return_value=(kernel_bundle, {
            'document': b'gzip', 'sections': {}, 'assets': {}})))
        with patch('flow_reader.server.state.resolve_kernel', return_value=kernel):
            published, *_ = self.state._build_publication_payload(
                kernel_bundle.documents['section-0'], 'revision', None, [], ())
        self.assertEqual(published.flow_labels, {'lemma': {'target': 'body', 'section': 'section-0'}})
        self.assertEqual(published.manifest['anchors'], original_anchors)


if __name__ == '__main__':
    unittest.main()
