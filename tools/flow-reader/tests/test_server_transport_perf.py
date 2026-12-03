"""Transport contracts over isolated sockets; no compiler, browser or live services."""
from contextlib import contextmanager
import gzip
import hashlib
from http.client import HTTPConnection, HTTPResponse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer as StandardServer
import io
import json
from pathlib import Path
import socket
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from flow_reader.compiler.project import Project
from flow_reader.document.sections import split_document
from flow_reader.server import http
from flow_reader.server.cli import ThreadingHTTPServer
from flow_reader.server.compiler_assets import CompilerAssets
from flow_reader.server.home import handler_for_home, home_assets
from flow_reader.server.preview_proxy import BRIDGE, PreviewProxy
from flow_reader.server.routing import handler_for_legacy, handler_for_reader
from flow_reader.server.state import ReaderState


class TransportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / 'main.typ').write_text('Fixture')
        self.state = ReaderState(Project(self.root, Path('main.typ'), self.root / 'packages'),
                                 self.root / 'output', 'https://paged.example/', False)
        self.addCleanup(self.state.close)
        self.state.document = b'<html><body><h1 id="title">Title</h1><p>Hello</p></body></html>'
        self.state.compressed = gzip.compress(self.state.document)
        self.state.bundle = split_document(self.state.document.decode(), 'revision')
        self.state.revision = 'revision'
        self.state.shared_edit_stamp = self.state.shared_edit.stamp()
        self.state.section_compressed = {key: gzip.compress(data) for key, data in self.state.bundle.documents.items()}
        self.state.manifest_json = json.dumps(self.state.bundle.manifest).encode()
        self.state.manifest_compressed = gzip.compress(self.state.manifest_json)
        svg = b'<svg xmlns="http://www.w3.org/2000/svg"><text>SVG fixture</text></svg>'
        self.svg_id = hashlib.sha256(svg).hexdigest() + '.svg'
        self.state.cache_assets('revision', {self.svg_id: svg})
        self.inventory = SimpleNamespace(snapshot=lambda **kw: {'documents': []})

    def serve(self, handler, server_type=StandardServer):
        server = server_type(('127.0.0.1', 0), handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .01}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), thread.join(2)))
        return server

    def connect(self, server):
        client = HTTPConnection('127.0.0.1', server.server_port, timeout=3)
        self.addCleanup(client.close)
        return client

    def request(self, server, path='/', method='GET', body=None, headers=None, client=None):
        client = client or self.connect(server)
        client.request(method, path, body=body, headers=headers or {})
        response = client.getresponse()
        data = response.read()
        if response.status != 304:
            self.assertEqual(int(response.getheader('Content-Length')), len(data))
        self.assertEqual(response.version, 11)
        self.assertEqual(response.getheader('X-Content-Type-Options'), 'nosniff')
        return response, data

    def mounted(self, **kwargs):
        return handler_for_reader({'doc': self.state}, self.inventory, object(), capability='secret', **kwargs)

    def post(self, server, path, value, headers=None, client=None):
        return self.request(server, path, 'POST', json.dumps(value),
                            {'Content-Type': 'application/json', **(headers or {})}, client)

    def compiler_assets(self):
        directory = self.root / 'compiler'
        directory.mkdir()
        payloads = {'compiler.js': b'export default function() {}' * 100,
                    'compiler_bg.wasm': b'\0asm\1\0\0\0' * 100}
        for name, data in payloads.items():
            (directory / name).write_bytes(data)
        files = {name: hashlib.sha256(data).hexdigest() for name, data in payloads.items()}
        engine = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
        (directory / 'manifest.json').write_text(json.dumps({'schemaVersion': 1, 'files': files, 'engine': engine}))
        return CompilerAssets(directory)

    def test_keepalive_across_document_home_and_routing(self):
        for handler, paths in ((http.handler_for(self.state), ['/api/state', '/', '/api/manifest']),
                               (handler_for_home(self.inventory, object()), ['/', '/api/home/status', '/']),
                               (self.mounted(), ['/d/doc/api/state', '/', '/d/doc/api/manifest'])):
            with self.subTest(handler=handler):
                client = self.connect(self.serve(handler))
                original = None
                for path in paths:
                    response, _ = self.request(None, path, client=client)
                    self.assertEqual(response.status, 200)
                    self.assertFalse(response.will_close)
                    if original is None:
                        original = client.sock
                    self.assertIs(client.sock, original)

    def test_legacy_keepalive_and_unread_post_redirect(self):
        server = self.serve(handler_for_legacy('doc', 'https://reader.example/'))
        client = self.connect(server)
        for path in ('/', '/a?b=c'):
            client.request('GET', path)
            response = client.getresponse()
            self.assertEqual(response.status, 307)
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')
            self.assertEqual(response.read(), b'')
            self.assertFalse(response.will_close)
        self.assert_unread_closed(server, '/', 307)

    def test_home_document_home_keepalive_has_clean_framing_and_bodies(self):
        server = self.serve(self.mounted())
        client = self.connect(server)
        expected_home = home_assets()['/'].read_bytes()
        expected_state = self.state.public()
        original = None
        for path in ('/', '/d/doc/api/state', '/'):
            response, data = self.request(server, path, client=client)
            self.assertEqual(response.status, 200)
            self.assertEqual(len(response.getheaders()), len(dict(response.getheaders())))
            self.assertFalse(response.will_close)
            if original is None:
                original = client.sock
            self.assertIs(client.sock, original)
            if path == '/':
                self.assertEqual(data, expected_home)
            else:
                self.assertEqual(json.loads(data), expected_state)

    def test_unsupported_method_body_closes_every_handler(self):
        for handler in (http.handler_for(self.state), handler_for_home(self.inventory, object()),
                        self.mounted(), handler_for_legacy('doc', 'https://reader.example/')):
            with self.subTest(handler=handler):
                server = self.serve(handler)
                stream = socket.create_connection(('127.0.0.1', server.server_port), timeout=2)
                self.addCleanup(stream.close)
                # Pipeline a valid GET after the unsupported method's body. Neither
                # the unread body nor the next request may become a second response.
                stream.sendall((f'PUT / HTTP/1.1\r\nHost: 127.0.0.1:{server.server_port}\r\n'
                                'Content-Length: 3\r\n\r\nabc'
                                f'GET / HTTP/1.1\r\nHost: 127.0.0.1:{server.server_port}\r\n\r\n').encode())
                reader = stream.makefile('rb')
                self.addCleanup(reader.close)
                self.assertEqual(reader.readline(), b'HTTP/1.1 501 Not Implemented\r\n')
                fields = {}
                while (line := reader.readline()) != b'\r\n':
                    self.assertTrue(line, 'Missing header terminator')
                    key, value = line.decode().split(':', 1)
                    fields[key.lower()] = value.strip()
                self.assertEqual(fields.get('connection'), 'close')
                self.assertEqual(fields.get('cache-control'), 'no-store')
                self.assertIn(b'Unsupported method', reader.read(int(fields['content-length'])))
                self.assertEqual(reader.read(), b'')

    def test_parser_errors_close_every_handler_before_headers_exist(self):
        for handler in (http.handler_for(self.state), handler_for_home(self.inventory, object()),
                        self.mounted(), handler_for_legacy('doc', 'https://reader.example/')):
            with self.subTest(handler=handler):
                server = self.serve(handler)
                stream = socket.create_connection(('127.0.0.1', server.server_port), timeout=2)
                self.addCleanup(stream.close)
                stream.sendall(b'GET / extra HTTP/1.1\r\n\r\n')
                response = HTTPResponse(stream)
                self.addCleanup(response.close)
                response.begin()
                self.assertEqual(response.status, 400)
                self.assertEqual(response.getheader('Connection'), 'close')
                self.assertTrue(response.will_close)
                data = response.read()
                self.assertEqual(len(data), int(response.getheader('Content-Length')))
                self.assertIn(b'Bad request syntax', data)
                self.assertEqual(stream.recv(1), b'')

    def test_get_body_closes_every_handler_before_pipelined_request(self):
        handlers = ((http.handler_for(self.state), '/'),
                    (handler_for_home(self.inventory, object()), '/'),
                    (self.mounted(), '/'),
                    (self.mounted(), '/d/doc/api/state'),
                    (handler_for_legacy('doc', 'https://reader.example/'), '/'))
        for handler, path in handlers:
            server = self.serve(handler)
            for framing, body in (('Content-Length: 3\r\n', b'abc'),
                                  ('Transfer-Encoding: chunked\r\n', b'3\r\nabc\r\n0\r\n\r\n')):
                with self.subTest(handler=handler, path=path, framing=framing):
                    with socket.create_connection(('127.0.0.1', server.server_port), timeout=2) as stream:
                        host = f'Host: 127.0.0.1:{server.server_port}\r\n'
                        stream.sendall((f'GET {path} HTTP/1.1\r\n' + host + framing + '\r\n').encode()
                                       + body + (f'GET {path} HTTP/1.1\r\n' + host + '\r\n').encode())
                        with stream.makefile('rb') as reader:
                            self.assertEqual(reader.readline(), b'HTTP/1.1 400 Bad Request\r\n')
                            fields = {}
                            while (line := reader.readline()) != b'\r\n':
                                self.assertTrue(line, 'Missing header terminator')
                                key, value = line.decode().split(':', 1)
                                fields[key.lower()] = value.strip()
                            self.assertEqual(fields.get('connection'), 'close')
                            self.assertEqual(fields.get('cache-control'), 'no-store')
                            data = reader.read(int(fields['content-length']))
                            self.assertIn(b'GET request body', data)
                            self.assertEqual(len(data), int(fields['content-length']))
                            self.assertEqual(reader.read(), b'')

    def assert_unread_closed(self, server, path, status, headers=None):
        client = self.connect(server)
        client.putrequest('POST', path)
        client.putheader('Content-Length', '100000')
        for key, value in (headers or {}).items():
            client.putheader(key, value)
        client.endheaders()  # Intentionally never send the body.
        response = client.getresponse()
        self.assertEqual(response.status, status)
        self.assertEqual(response.getheader('Connection'), 'close')
        self.assertEqual(response.getheader('Cache-Control'), 'no-store')
        response.read()
        self.assertIsNone(client.sock)

    def test_all_unread_post_rejections_close(self):
        direct = self.serve(http.handler_for(self.state))
        for path, status, fields in (('/unknown', 404, {}), ('/api/source', 415, {}),
                                     ('/api/source', 403, {'Origin': 'https://foreign.example'}),
                                     ('/api/chat/list', 403, {})):
            with self.subTest(path=path, fields=fields):
                self.assert_unread_closed(direct, path, status, fields)
        home = self.serve(handler_for_home(self.inventory, object()))
        self.assert_unread_closed(home, '/unknown', 404)
        self.assert_unread_closed(home, '/api/home/session', 403)
        mounted = self.serve(self.mounted())
        self.assert_unread_closed(mounted, '/d/unknown/api/state', 404)
        self.assert_unread_closed(mounted, '/d/doc/api/source', 415)
        self.assert_unread_closed(mounted, '/d/doc', 404)
        self.assert_unread_closed(mounted, '/d/doc/api/home/session', 404)

    def test_native_binding_and_preview_flags_reset_each_request(self):
        with patch('flow_reader.server.native_reader.NativeReaderService') as native:
            native.return_value.document.return_value = (b'{}', 'binding')
            server = self.serve(http.handler_for(self.state))
        client = self.connect(server)
        origin = f'http://127.0.0.1:{server.server_port}'
        response, _ = self.request(server, '/api/native-document', headers={'Origin': origin}, client=client)
        self.assertEqual(response.getheader('X-Native-Input-ID'), 'binding')
        response, _ = self.request(server, '/api/state', client=client)
        self.assertIsNone(response.getheader('X-Native-Input-ID'))
        self.assertFalse(response.will_close)
        # A proxy failure on the next request must still send its own error.
        proxy = PreviewProxy([{'id': 'alpha', 'port': 32199}])
        self.addCleanup(proxy.close)
        server = self.serve(handler_for_reader({}, self.inventory, object(), capability='', previews=proxy))
        client = self.connect(server)
        self.request(server, '/p/alpha/' + BRIDGE, client=client)
        with patch.object(proxy, 'http', side_effect=OSError):
            response, _ = self.request(server, '/p/alpha/', client=client)
        self.assertEqual(response.status, 503)

    def test_synthetic_states_keep_native_routes_unavailable(self):
        server = self.serve(http.handler_for(SimpleNamespace()))
        for path in ('/api/native-document', '/api/native-pages', '/api/native-pages/a', '/api/native-assets/a'):
            response, _ = self.request(server, path)
            self.assertEqual(response.status, 503)
        self.assert_unread_closed(server, '/api/native-action', 503)

    def test_first_party_and_home_static_gzip_preserves_no_store(self):
        for handler, assets in ((http.handler_for(None), http.reader_assets()),
                               (handler_for_home(self.inventory, object()), home_assets())):
            server = self.serve(handler)
            suffixes = {'.js', '.css', '.html', '.webmanifest'}
            for path, value in assets.items():
                asset = value[0] if isinstance(value, tuple) else value
                if asset.suffix not in suffixes:
                    continue
                with self.subTest(path=path):
                    response, data = self.request(server, path, headers={'Accept-Encoding': 'br, gzip;q=0.8'})
                    self.assertEqual(gzip.decompress(data), asset.read_bytes())
                    self.assertEqual(response.getheader('Content-Encoding'), 'gzip')
                    self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
                    self.assertEqual(response.getheader('Cache-Control'), 'no-store')

    def test_worker_and_vendor_gzip_and_cache(self):
        server = self.serve(http.handler_for(None))
        for path, cache in (('/service-worker.js', 'no-store'),
                            ('/vendor/mathjax-4.1.3/mathjax/mml-chtml.js', http.IMMUTABLE)):
            plain_response, plain = self.request(server, path)
            response, data = self.request(server, path, headers={'Accept-Encoding': 'gzip'})
            self.assertEqual(gzip.decompress(data), plain)
            self.assertEqual(response.getheader('Cache-Control'), cache)
            self.assertEqual(plain_response.getheader('Vary'), 'Accept-Encoding')

    def test_gzip_negotiation_respects_explicit_refusal(self):
        server = self.serve(http.handler_for(self.state))
        for value, enabled in (('gzip;q=0', False), ('gzip;q=0, *;q=1', False),
                               ('gzip;q=0.0', False), ('gzip;q=bogus', False), ('xgzip', False),
                               ('gzip;q=0.4', True), ('*;q=1', True), ('GZip', True)):
            with self.subTest(value=value):
                for path in ('/', '/service-worker.js', '/api/manifest', '/api/sections/section-0',
                             '/document.html', '/api/assets/' + self.svg_id):
                    response, _ = self.request(server, path, headers={'Accept-Encoding': value})
                    self.assertEqual(response.getheader('Content-Encoding') == 'gzip', enabled)

    def test_revision_cache_policy_and_errors(self):
        server = self.serve(http.handler_for(self.state))
        for path in ('/api/manifest', '/api/sections/section-0'):
            for query, status, cache in (('', 200, 'no-store'), ('?revision=revision', 200, http.IMMUTABLE),
                                          ('?revision=wrong', 409, 'no-store'), ('?revision=', 409, 'no-store'),
                                          ('?revision=revision&revision=wrong', 409, 'no-store')):
                with self.subTest(path=path, query=query):
                    response, _ = self.request(server, path + query)
                    self.assertEqual(response.status, status)
                    expected_cache = 'no-cache' if path == '/api/manifest' and query == '?revision=revision' else cache
                    self.assertEqual(response.getheader('Cache-Control'), expected_cache)
        for path in ('/api/state', '/api/offline', '/api/focus', '/health', '/missing',
                     '/assets.json', '/api/sections/missing?revision=revision', '/api/assets/missing.svg'):
            response, _ = self.request(server, path)
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')

    def test_svg_precompression_and_bounded_asset_snapshots(self):
        server = self.serve(http.handler_for(self.state))
        response, data = self.request(server, '/api/assets/' + self.svg_id, headers={'Accept-Encoding': 'gzip'})
        self.assertEqual(response.getheader('Cache-Control'), http.IMMUTABLE)
        self.assertEqual(data, self.state.compressed_asset(self.svg_id))
        self.assertEqual(gzip.decompress(data), self.state.asset_snapshots['revision'][self.svg_id])
        for number in range(4):
            self.state.cache_assets(str(number), {str(number) + '.svg': b'<svg/>'})
        self.assertEqual(list(self.state.asset_snapshots), ['1', '2', '3'])
        self.assertEqual(list(self.state.asset_compressed_snapshots), ['1', '2', '3'])
        response, _ = self.request(server, '/api/assets/' + self.svg_id)
        self.assertEqual(response.status, 404)

    def test_load_result_compresses_svg_without_holding_state_lock(self):
        from flow_reader.compiler.inputs import source_signature

        self.state.output.mkdir(exist_ok=True)
        (self.state.output / 'report.json').write_text(json.dumps({
            'exitCode': 0, 'contentGatePassed': True, 'revision': 'new',
        }))
        (self.state.output / 'document.html').write_bytes(self.state.document)
        stamp = source_signature(self.state.project, self.state.dependencies)
        svg = b'<svg>publication fixture</svg>'
        bundle = split_document(self.state.document.decode(), 'new')
        bundle.assets['fixture.svg'] = svg
        entered = threading.Event()
        release = threading.Event()
        errors = []
        compress = gzip.compress

        def paused_compress(data, *args, **kwargs):
            if data == svg:
                entered.set()
                if not release.wait(5):
                    raise TimeoutError('SVG compression was not released')
            return compress(data, *args, **kwargs)

        def publish():
            try:
                self.state.load_result(stamp)
            except Exception as error:
                errors.append(error)

        with patch('flow_reader.server.state.split_document', return_value=bundle), \
             patch('flow_reader.server.state.gzip.compress', side_effect=paused_compress):
            thread = threading.Thread(target=publish, daemon=True)
            thread.start()
            try:
                self.assertTrue(entered.wait(5), 'SVG compression did not start')
                acquired = self.state.lock.acquire(timeout=2)
                self.assertTrue(acquired, 'SVG compression held the state lock')
                if acquired:
                    self.state.lock.release()
            finally:
                release.set()
                thread.join(5)
            self.assertFalse(thread.is_alive())
            self.assertEqual(errors, [])
        self.assertEqual(gzip.decompress(self.state.compressed_asset('fixture.svg')), svg)

    def test_direct_snapshot_svg_is_compressed_lazily_and_evicted_with_raw(self):
        svg = b'<svg xmlns="http://www.w3.org/2000/svg"><text>Native inline SVG</text></svg>'
        identifier = hashlib.sha256(svg).hexdigest() + '.svg'
        # NativeReaderService.document() writes imported assets directly, including
        # into a revision that already has other precompressed compiler assets.
        with self.state.lock:
            self.state.asset_snapshots['revision'][identifier] = svg
        server = self.serve(http.handler_for(self.state))
        for revision in ('revision', 'native-only'):
            with self.subTest(revision=revision):
                with self.state.lock:
                    self.state.asset_snapshots = type(self.state.asset_snapshots)([(revision, {identifier: svg})])
                response, data = self.request(server, '/api/assets/' + identifier,
                                               headers={'Accept-Encoding': 'gzip'})
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader('Content-Encoding'), 'gzip')
                self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
                self.assertEqual(response.getheader('Cache-Control'), http.IMMUTABLE)
                self.assertEqual(gzip.decompress(data), svg)
                self.assertEqual(data, gzip.compress(svg, compresslevel=6, mtime=0))
                self.assertEqual(self.state.asset_compressed_snapshots[revision][identifier], data)
                self.assertEqual(set(self.state.asset_compressed_snapshots), set(self.state.asset_snapshots))
        for number in range(3):
            self.state.cache_assets(str(number), {})
        self.assertNotIn('native-only', self.state.asset_compressed_snapshots)
        self.assertEqual(set(self.state.asset_compressed_snapshots), set(self.state.asset_snapshots))
        response, _ = self.request(server, '/api/assets/' + identifier, headers={'Accept-Encoding': 'gzip'})
        self.assertEqual(response.status, 404)

    def test_manifest_refresh_revalidates_same_revision_and_change_token(self):
        server = self.serve(http.handler_for(self.state))
        client = self.connect(server)
        path = '/api/manifest?revision=revision'
        response, original = self.request(server, path, client=client)
        original_tag = response.getheader('ETag')
        self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
        self.assertEqual(original_tag, '"' + hashlib.sha256(original).hexdigest() + '"')
        response, data = self.request(server, path, headers={'If-None-Match': original_tag}, client=client)
        self.assertEqual((response.status, data), (304, b''))
        self.assertEqual(response.getheader('ETag'), original_tag)
        self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
        self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
        self.assertIsNone(response.getheader('Content-Length'))
        response, _ = self.request(server, path + '&change=', client=client)
        self.assertEqual(response.getheader('Cache-Control'), 'no-cache')

        snapshot = SimpleNamespace(bundle=self.state.bundle, dependencies=set(), current=lambda state: True)
        self.state.shared_edit = SimpleNamespace(stamp=lambda: 'external-edit')
        change = {'token': 'external', 'section': 'section-0', 'revision': 'revision'}
        with patch('flow_reader.server.state.AcceptedSnapshot.capture', return_value=snapshot), \
                patch.object(self.state, 'shared_change', return_value=change):
            response, updated = self.request(server, path, headers={'If-None-Match': original_tag}, client=client)
        self.assertEqual(response.status, 200)
        self.assertEqual(self.state.revision, 'revision')
        self.assertEqual(json.loads(updated)['lastChange'], change)
        self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
        updated_tag = response.getheader('ETag')
        self.assertNotEqual(updated_tag, original_tag)
        self.assertEqual(updated_tag, '"' + hashlib.sha256(updated).hexdigest() + '"')
        for encoding in ('identity', 'gzip'):
            headers = {'Accept-Encoding': encoding}
            response, data = self.request(server, path, headers=headers, client=client)
            tag = response.getheader('ETag')
            self.assertEqual(tag, '"' + hashlib.sha256(data).hexdigest() + '"')
            response, data = self.request(server, path, headers={**headers, 'If-None-Match': tag}, client=client)
            self.assertEqual((response.status, data), (304, b''))
            self.assertIsNone(response.getheader('Content-Length'))
            self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
            self.assertEqual(response.getheader('ETag'), tag)
            self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
            self.assertEqual(response.getheader('Content-Encoding'), 'gzip' if encoding == 'gzip' else None)
        for query, cache in (('?revision=revision&change=external', 'no-cache'),
                             ('?revision=revision&change=stale', 'no-cache'),
                             ('?revision=revision&change=external&change=stale', 'no-cache'),
                             ('', 'no-store')):
            response, data = self.request(server, '/api/manifest' + query, client=client)
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader('Cache-Control'), cache)
            self.assertEqual(json.loads(data)['lastChange'], change)

    def test_manifest_service_restart_invalidates_etag_with_same_change_token(self):
        states = [self.state, ReaderState(Project(self.root, Path('main.typ'), self.root / 'packages'),
                                         self.root / 'output', 'https://paged.example/', False)]
        self.addCleanup(states[1].close)
        change = {'token': 'same-change', 'revision': 'revision'}
        servers = []
        for index, state in enumerate(states):
            state.bundle = split_document(self.state.document.decode(), 'revision')
            state.revision = 'revision'
            state.shared_edit_stamp = state.shared_edit.stamp()
            state.bundle.manifest['lastChange'] = change
            state.bundle.manifest['service'] = {'pid': 100 + index, 'startedAt': f'start-{index}'}
            state.manifest_json = json.dumps(state.bundle.manifest).encode()
            state.manifest_compressed = gzip.compress(state.manifest_json)
            servers.append(self.serve(http.handler_for(state)))

        path = '/api/manifest?revision=revision&change=same-change'
        for encoding in ('identity', 'gzip'):
            headers = {'Accept-Encoding': encoding}
            response, original = self.request(servers[0], path, headers=headers)
            original_tag = response.getheader('ETag')
            self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
            self.assertEqual(original_tag, '"' + hashlib.sha256(original).hexdigest() + '"')
            response, data = self.request(servers[0], path, headers={**headers, 'If-None-Match': original_tag})
            self.assertEqual((response.status, data), (304, b''))
            self.assertEqual(response.getheader('ETag'), original_tag)
            self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
            self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
            self.assertEqual(response.getheader('Content-Encoding'), 'gzip' if encoding == 'gzip' else None)
            self.assertIsNone(response.getheader('Content-Length'))

            response, fresh = self.request(servers[1], path, headers={**headers, 'If-None-Match': original_tag})
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader('Cache-Control'), 'no-cache')
            self.assertNotEqual(response.getheader('ETag'), original_tag)
            self.assertEqual(response.getheader('ETag'), '"' + hashlib.sha256(fresh).hexdigest() + '"')
            old_manifest = json.loads(gzip.decompress(original) if encoding == 'gzip' else original)
            new_manifest = json.loads(gzip.decompress(fresh) if encoding == 'gzip' else fresh)
            self.assertEqual(old_manifest['revision'], new_manifest['revision'])
            self.assertEqual(old_manifest['lastChange'], new_manifest['lastChange'])
            self.assertEqual(new_manifest['lastChange']['token'], 'same-change')
            self.assertNotEqual(old_manifest['service'], new_manifest['service'])
            self.assertEqual(new_manifest['service'], {'pid': 101, 'startedAt': 'start-1'})

    def test_compiler_assets_pins_gzip_etag_and_revalidation(self):
        assets = self.compiler_assets()
        self.state.compiler_assets = assets
        server = self.serve(http.handler_for(self.state))
        self.assertEqual(assets.config()['moduleURL'], 'compiler-assets/compiler.js')
        self.assertEqual(assets.config()['wasmURL'], 'compiler_bg.wasm')
        for name, data in assets.payloads.items():
            path = '/compiler-assets/' + name
            for query, cache in (('', 'public, max-age=0, must-revalidate'),
                                 ('?engine=' + assets.engine, http.IMMUTABLE),
                                 ('?v=' + assets.digests[name], http.IMMUTABLE),
                                 ('?v=wrong', 'public, max-age=0, must-revalidate')):
                response, compressed = self.request(server, path + query, headers={'Accept-Encoding': 'gzip'})
                self.assertEqual(gzip.decompress(compressed), data)
                self.assertEqual(response.getheader('Cache-Control'), cache)
            response, _ = self.request(server, path)
            tag = response.getheader('ETag')
            client = self.connect(server)
            response, data = self.request(server, path, headers={'If-None-Match': tag}, client=client)
            self.assertEqual((response.status, data), (304, b''))
            self.assertIsNone(response.getheader('Content-Length'))
            self.assertEqual(response.getheader('ETag'), tag)
            self.assertEqual(response.getheader('Cache-Control'), 'public, max-age=0, must-revalidate')
            response, _ = self.request(server, path, headers={'If-None-Match': tag, 'Accept-Encoding': 'gzip'}, client=client)
            self.assertEqual(response.status, 200)
            self.assertNotEqual(response.getheader('ETag'), tag)
            gzip_tag = response.getheader('ETag')
            response, data = self.request(server, path, headers={'If-None-Match': gzip_tag, 'Accept-Encoding': 'gzip'}, client=client)
            self.assertEqual((response.status, data), (304, b''))
            self.assertIsNone(response.getheader('Content-Length'))

    def test_poll_known_digests_forwarding_and_legacy_fallback(self):
        calls = []
        valid_digest = 'a' * 64
        def modern(worker, *, known_digests=None):
            calls.append((worker, known_digests))
            return {'source': 'x' * 1000}
        for poll in (modern, lambda worker: calls.append(worker)):
            self.state.compiler_pool = SimpleNamespace(poll=poll, close=lambda: None)
            server = self.serve(http.handler_for(self.state))
            response, data = self.post(server, '/api/compiler/poll', {'worker': 'w', 'knownDigests': [valid_digest]},
                                       {'Accept-Encoding': 'gzip'})
            self.assertEqual(response.status, 200)
            self.assertIn('task', json.loads(gzip.decompress(data)))
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')
        self.assertEqual(calls, [('w', [valid_digest]), 'w'])

    def test_poll_fallback_for_opaque_and_positional_signatures(self):
        class OpaquePoll:
            __signature__ = 'not an inspectable signature'
            def __call__(self, worker):
                return worker
        def positional(worker, known_digests=None, /):
            return worker
        for poll in (OpaquePoll(), positional):
            self.state.compiler_pool = SimpleNamespace(poll=poll, close=lambda: None)
            server = self.serve(http.handler_for(self.state))
            response, data = self.post(server, '/api/compiler/poll', {'worker': 'w', 'knownDigests': []})
            self.assertEqual(response.status, 200)
            self.assertEqual(json.loads(data), {'task': 'w'})

    def test_poll_known_digests_validation_and_server_errors_are_not_retried(self):
        pool = SimpleNamespace(poll=Mock(return_value=None), close=lambda: None)
        self.state.compiler_pool = pool
        server = self.serve(http.handler_for(self.state))
        valid_digest = 'a' * 64
        for value in (None, {}, 'abc', [1], ['abc'], ['a' * 63], ['a' * 65], ['A' * 64], ['g' * 64], ['a' * 128]):
            response, _ = self.post(server, '/api/compiler/poll', {'worker': 'w', 'knownDigests': value})
            self.assertEqual(response.status, 400)
        oversized = json.dumps({'worker': 'w', 'knownDigests': [valid_digest] * 8193}).encode()
        client = self.connect(server)
        client.putrequest('POST', '/api/compiler/poll')
        client.putheader('Content-Type', 'application/json')
        client.putheader('Content-Length', str(len(oversized)))
        client.endheaders()  # Oversized poll must fail with 413 before reading the body.
        response = client.getresponse()
        self.assertEqual(response.status, 413)
        self.assertEqual(response.getheader('Connection'), 'close')
        response.read()
        pool.poll.assert_not_called()
        for value in ([], [valid_digest], [valid_digest] * 3500):
            response, _ = self.post(server, '/api/compiler/poll', {'worker': 'w', 'knownDigests': value})
            self.assertEqual(response.status, 200)
        with self.assertRaises(ValueError):
            http.checked_known_digests([valid_digest] * 8193)
        def fails(worker, *, known_digests=None):
            raise TypeError('Backend rejected request')
        pool.poll = Mock(side_effect=fails)
        response, _ = self.post(server, '/api/compiler/poll', {'worker': 'w', 'knownDigests': []})
        self.assertEqual(response.status, 400)
        pool.poll.assert_called_once()

    def test_result_gzip_success_corruption_and_encoding_validation(self):
        submit = Mock(return_value={'ok': True})
        self.state.compiler_pool = SimpleNamespace(submit=submit, close=lambda: None)
        server = self.serve(http.handler_for(self.state))
        value = {'worker': 'w', 'job': 'j', 'lease': 'l', 'result': {'html': 'x' * 10000}}
        wire = gzip.compress(json.dumps(value).encode())
        for data, encoding, expected in ((wire, 'gzip', 200), (wire[:-1], 'gzip', 400),
                                          (b'broken', 'gzip', 400), (wire + b'extra', 'gzip', 400),
                                          (wire + wire, 'gzip', 400), (wire, 'br', 415),
                                          (wire, 'gzip, gzip', 415), (wire, 'identity', 415)):
            with self.subTest(encoding=encoding, expected=expected):
                response, _ = self.request(server, '/api/compiler/result', 'POST', data,
                                           {'Content-Type': 'application/json', 'Content-Encoding': encoding})
                self.assertEqual(response.status, expected)
                self.assertEqual(response.getheader('Cache-Control'), 'no-store')
        submit.assert_called_once_with('w', 'j', 'l', value['result'])
        client = self.connect(server)
        client.putrequest('POST', '/api/compiler/result')
        for key, val in [('Content-Type', 'application/json'), ('Content-Length', str(len(wire))),
                         ('Content-Encoding', 'gzip'), ('Content-Encoding', 'gzip')]:
            client.putheader(key, val)
        client.endheaders()
        response = client.getresponse()
        self.assertEqual(response.status, 415)
        self.assertEqual(response.getheader('Connection'), 'close')
        response.read()

    def test_result_exact_wire_limit_rejected_before_body_read(self):
        self.state.compiler_pool = SimpleNamespace(close=lambda: None)
        server = self.serve(http.handler_for(self.state))
        client = self.connect(server)
        client.putrequest('POST', '/api/compiler/result')
        client.putheader('Content-Type', 'application/json')
        client.putheader('Content-Encoding', 'gzip')
        client.putheader('Content-Length', str(http.MAX_COMPILER_RESULT + 1))
        client.endheaders()
        response = client.getresponse()
        self.assertEqual(response.status, 413)
        self.assertEqual(response.getheader('Connection'), 'close')
        response.read()

    def test_disabled_compiler_rejects_before_body_read(self):
        self.state.compiler_pool = None
        server = self.serve(http.handler_for(self.state))
        for path in ('/api/compiler/register', '/api/compiler/poll', '/api/compiler/result'):
            client = self.connect(server)
            client.putrequest('POST', path)
            client.putheader('Content-Type', 'application/json')
            client.putheader('Content-Encoding', 'gzip')
            client.putheader('Content-Length', str(http.MAX_COMPILER_RESULT))
            client.endheaders()  # Intentionally never send the body.
            response = client.getresponse()
            self.assertEqual(response.status, 503)
            self.assertEqual(response.getheader('Connection'), 'close')
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')
            response.read()
            self.assertIsNone(client.sock)

    def test_result_decompression_overflow_closes_without_draining(self):
        # One gzip member expands beyond the limit while the claimed wire body
        # never arrives. The response must precede any attempt to drain it.
        self.state.compiler_pool = SimpleNamespace(close=lambda: None)
        server = self.serve(http.handler_for(self.state))
        with patch.object(http, 'MAX_COMPILER_RESULT', 200000):
            client = self.connect(server)
            client.putrequest('POST', '/api/compiler/result')
            client.putheader('Content-Type', 'application/json')
            client.putheader('Content-Encoding', 'gzip')
            client.putheader('Content-Length', '131072')
            client.endheaders()
            client.send(gzip.compress(b'x' * 200001))
            response = client.getresponse()
            self.assertEqual(response.status, 413)
            self.assertEqual(response.getheader('Connection'), 'close')
            response.read()

    def test_exact_90_mib_uncompressed_limit(self):
        self.assertEqual(http.MAX_COMPILER_RESULT, 90 * 1024 * 1024)
        # JSON whitespace permits exercising the exact boundary without creating
        # an enormous Python string in the parsed object.
        payload = b'{}' + b' ' * (http.MAX_COMPILER_RESULT - 2)
        for extra, expected in ((b'', True), (b' ', False)):
            wire = gzip.compress(payload + extra, mtime=0)
            if expected:
                self.assertEqual(http.read_json_body(io.BytesIO(wire), len(wire), 'gzip', http.MAX_COMPILER_RESULT), {})
            else:
                with self.assertRaises(http.RequestTooLarge):
                    http.read_json_body(io.BytesIO(wire), len(wire), 'gzip', http.MAX_COMPILER_RESULT)

    def test_content_hash_matches_each_delivered_section(self):
        bundle = split_document('<html><body><h1>A</h1><p>one</p><p>two</p></body></html>',
                                'rev', max_blocks=1)
        self.assertGreater(len(bundle.manifest['sections']), 1)
        for section in bundle.manifest['sections']:
            data = bundle.documents[section['id']]
            self.assertEqual(section['contentHash'], hashlib.sha256(data).hexdigest()[:16])
            self.assertRegex(section['contentHash'], r'^[0-9a-f]{16}$')
            self.assertEqual(section['bytes'], len(data))
            self.assertIn('title', section)

    def test_condition_wakes_on_all_publication_fields_and_close(self):
        for field, value in (('revision', 'new'), ('compiling', True), ('report', {'exitCode': 1}),
                             ('bundle', self.state.bundle), ('closed', True)):
            version = self.state.event_version
            ready, done = threading.Event(), threading.Event()
            def wait():
                ready.set()
                self.state.wait_for_event(version, 3)
                done.set()
            thread = threading.Thread(target=wait)
            thread.start()
            ready.wait(1)
            setattr(self.state, field, value)
            self.assertTrue(done.wait(.5), field)
            thread.join(1)
            self.assertGreater(self.state.event_version, version)

    def event_response(self, mounted=False):
        server = self.serve(self.mounted() if mounted else http.handler_for(self.state))
        client = self.connect(server)
        client.request('GET', '/d/doc/api/events' if mounted else '/api/events')
        response = client.getresponse()
        self.assertEqual(response.status, 200)
        for key, value in {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
                           'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
                           'X-Accel-Buffering': 'no', 'Connection': 'close'}.items():
            self.assertEqual(response.getheader(key), value)
        self.assertIsNone(response.getheader('Content-Length'))
        return client, response

    def event_data(self, response):
        line = response.fp.readline()
        self.assertTrue(line.startswith(b'data: '), line)
        self.assertEqual(response.fp.readline(), b'\n')
        return json.loads(line[6:])

    def test_sse_initial_push_and_notify_without_polling_delay(self):
        with patch.object(http, 'EVENT_SHARED_CHECK_SECONDS', 10):
            _, response = self.event_response()
            self.assertEqual(self.event_data(response), self.state.public())
            for field, value in (('compiling', True), ('compiling', False), ('revision', 'new')):
                started = time.monotonic()
                setattr(self.state, field, value)
                self.assertEqual(self.event_data(response)[field], value)
                self.assertLess(time.monotonic() - started, .5)
            self.state.close()
            self.assertEqual(response.read(), b'')

    def test_sse_section_delta_tracks_publication_and_omits_large_changes(self):
        from flow_reader.compiler.inputs import source_signature

        self.state.output.mkdir(exist_ok=True)
        stamp = source_signature(self.state.project, self.state.dependencies)
        _, response = self.event_response()
        self.assertNotIn("changedSections", self.event_data(response))

        def publish(revision, paragraphs):
            document = "<html><body>" + "".join(f"<p>{text}</p>" for text in paragraphs) + "</body></html>"
            bundle = split_document(document, revision, max_blocks=1)
            (self.state.output / "report.json").write_text(json.dumps({
                "exitCode": 0, "contentGatePassed": True, "revision": revision,
            }))
            (self.state.output / "document.html").write_text(document)
            with patch("flow_reader.server.state.split_document", return_value=bundle):
                self.state.load_result(stamp)

        publish("small", ["Changed paragraph"])
        event = self.event_data(response)
        self.assertEqual(event["revision"], self.state.revision)
        self.assertEqual(event["changedSections"], ["section-0"])
        publish("large", [f"Paragraph {i}" for i in range(12)])
        event = self.event_data(response)
        self.assertEqual(event["revision"], self.state.revision)
        self.assertNotIn("changedSections", event)

    def test_sse_heartbeat_lifetime_and_mounted_connection_close(self):
        with patch.object(http, 'EVENT_KEEPALIVE_SECONDS', .05), patch.object(http, 'EVENT_LIFETIME_SECONDS', .18):
            started = time.monotonic()
            _, response = self.event_response(mounted=True)
            initial = self.event_data(response)
            self.assertEqual(initial['revision'], 'revision')
            trailing = response.read()
            self.assertIn(b': keepalive\n\n', trailing)
            self.assertIn(b'event: rotate\ndata: {}\n\n', trailing)
            self.assertLess(time.monotonic() - started, 1)

    def test_sse_close_wakes_immediately_and_does_not_parse_pipelined_request(self):
        with patch.object(http, 'EVENT_SHARED_CHECK_SECONDS', 10):
            server = self.serve(self.mounted())
            stream = socket.create_connection(('127.0.0.1', server.server_port), timeout=2)
            self.addCleanup(stream.close)
            stream.sendall((f'GET /d/doc/api/events HTTP/1.1\r\nHost: 127.0.0.1:{server.server_port}\r\n\r\n'
                            f'GET /d/doc/api/state HTTP/1.1\r\nHost: 127.0.0.1:{server.server_port}\r\n\r\n').encode())
            reader = stream.makefile('rb')
            self.addCleanup(reader.close)
            head = b''
            while not head.endswith(b'\r\n\r\n'):
                head += reader.readline()
            self.assertIn(b'Connection: close', head)
            self.assertTrue(reader.readline().startswith(b'data: '))
            self.assertEqual(reader.readline(), b'\n')
            started = time.monotonic()
            self.state.close()
            self.assertEqual(reader.read(), b'')
            self.assertLess(time.monotonic() - started, .5)

    def test_sse_detects_external_shared_edit_and_notifies_version(self):
        snapshot = SimpleNamespace(bundle=self.state.bundle, dependencies=set(), current=lambda state: True)
        edit = SimpleNamespace(stamp=lambda: self.state.shared_edit_stamp)
        self.state.shared_edit = edit
        with patch('flow_reader.server.state.AcceptedSnapshot.capture', return_value=snapshot), \
                patch.object(self.state, 'shared_change', return_value={'token': 'external'}):
            _, response = self.event_response()
            self.event_data(response)
            version = self.state.event_version
            edit.stamp = lambda: 'external-stamp'
            self.assertEqual(self.event_data(response)['changeToken'], 'external')
            self.assertGreater(self.state.event_version, version)
            self.state.close()
            response.read()

    def test_sse_disconnect_does_not_stop_server(self):
        server = self.serve(http.handler_for(self.state))
        client = self.connect(server)
        client.request('GET', '/api/events')
        response = client.getresponse()
        self.event_data(response)
        response.close()
        client.close()
        self.state.compiling = True
        response, data = self.request(server, '/api/state')
        self.assertTrue(json.loads(data)['compiling'])
        self.state.close()

    def test_native_and_chat_streams_close_connection(self):
        conversation = {'conversations': []}
        with patch('flow_reader.server.native_reader.NativeReaderService') as native:
            native.return_value.chat.return_value = conversation
            self.state._paragraph_chat = SimpleNamespace(list=lambda request: conversation, close=lambda: None)
            server = self.serve(self.mounted())
        origin = f'http://127.0.0.1:{server.server_port}'
        for path in ('/d/doc/api/native-chat', '/d/doc/api/chat/events'):
            client = self.connect(server)
            client.request('POST', path, json.dumps({'operation': 'events'}),
                           {'Origin': origin, 'Content-Type': 'application/json'})
            response = client.getresponse()
            self.assertEqual(response.getheader('Connection'), 'close')
            self.assertIn(b'data: ', response.read())
            self.assertIsNone(client.sock)

    def test_tcp_socket_options_and_patchable_server_symbol(self):
        with patch('flow_reader.server.cli.ThreadingHTTPServer') as patched:
            from flow_reader.server import cli
            self.assertIs(cli.ThreadingHTTPServer, patched)
        received = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                received.append((self.connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY),
                                 self.connection.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE)))
                self.send_response(200)
                self.send_header('Content-Length', '0')
                self.end_headers()
            def log_message(self, *_):
                pass
        server = self.serve(Handler, ThreadingHTTPServer)
        client = self.connect(server)
        client.request('GET', '/')
        client.getresponse().read()
        self.assertEqual(len(received), 1)
        self.assertTrue(all(received[0]))  # Darwin returns option bitmasks, Linux returns 1.
        left, right = socket.socketpair()
        self.addCleanup(left.close)
        self.addCleanup(right.close)
        http.tune_socket(left)  # AF_UNIX must not fail on TCP options.
        http.tune_socket(object())

    @contextmanager
    def preview(self):
        owner = self
        requests = []
        html = b'<html><head><link href="/theme.css"></head><body>Fixture</body></html>'
        class Upstream(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(dict(self.headers))
                mime, data = {'/': ('text/html', html), '/theme.css': ('text/css', b'a{background:url(/a.svg)}'),
                              '/a.js': ('application/javascript', b'let a = 1;' * 100),
                              '/a.json': ('application/json', b'{"ok":true}'),
                              '/a.svg': ('image/svg+xml', b'<svg/>'),
                              '/a.wasm': ('application/wasm', b'\0asm' * 100),
                              '/unbounded.js': ('application/javascript', b'let a = 1;'),
                              '/encoded.js': ('application/javascript', gzip.compress(b'let a=1;')),
                              '/large.js': ('application/javascript', b'x' * 1025),
                              '/range200.js': ('application/javascript', b'x' * 20)}[self.path]
                self.send_response(206 if self.headers.get('Range') and self.path not in ('/', '/theme.css', '/range200.js') else 200)
                self.send_header('Content-Type', mime)
                self.send_header('Set-Cookie', 'credential=secret')
                if self.path != '/unbounded.js':
                    self.send_header('Content-Length', str(len(data)))
                if self.path == '/encoded.js':
                    self.send_header('Content-Encoding', 'gzip')
                self.end_headers()
                self.wfile.write(data)
            def log_message(self, *_):
                pass
        upstream = self.serve(Upstream)
        proxy = PreviewProxy([{'id': 'alpha', 'port': upstream.server_port}])
        self.addCleanup(proxy.close)
        server = self.serve(handler_for_reader({}, owner.inventory, object(), capability='', previews=proxy))
        yield server, requests

    def test_preview_gzip_keepalive_rewriting_security_and_header_filtering(self):
        with self.preview() as (server, requests):
            client = self.connect(server)
            original = None
            for path in ('/', '/theme.css', '/a.js', '/a.json', '/a.svg', '/a.wasm', '/' + BRIDGE):
                response, data = self.request(server, '/p/alpha' + path, headers={
                    'Accept-Encoding': 'gzip', 'Cookie': 'secret=value', 'Authorization': 'Bearer secret',
                    'X-Reader-Host-Capability': 'secret'}, client=client)
                plain = gzip.decompress(data)
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader('Cache-Control'), 'no-store')
                self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
                self.assertIsNone(response.getheader('Set-Cookie'))
                self.assertFalse(response.will_close)
                if original is None:
                    original = client.sock
                self.assertIs(client.sock, original)
                if path == '/':
                    self.assertIn(b'/p/alpha/theme.css', plain)
                    self.assertIn(b'base-uri', response.getheader('Content-Security-Policy').encode())
                if path == '/theme.css':
                    self.assertIn(b'/p/alpha/a.svg', plain)
            for request in requests:
                self.assertEqual(request['Accept-Encoding'], 'identity')
                for secret in ('Cookie', 'Authorization', 'X-Reader-Host-Capability'):
                    self.assertNotIn(secret, request)

    def test_preview_ranges_unbounded_and_encoded_passthrough_close(self):
        with self.preview() as (server, _):
            for path, fields, status in (('/a.js', {'Range': 'bytes=0-4'}, 206),
                                         ('/unbounded.js', {}, 200), ('/encoded.js', {}, 200)):
                client = self.connect(server)
                client.request('GET', '/p/alpha' + path, headers={'Accept-Encoding': 'gzip', **fields})
                response = client.getresponse()
                self.assertEqual(response.status, status)
                self.assertEqual(response.getheader('Connection'), 'close')
                self.assertIsNone(response.getheader('Content-Length'))
                self.assertEqual(response.getheader('Cache-Control'), 'no-store')
                response.read()
                self.assertIsNone(client.sock)

    def test_preview_rewrites_complete_html_and_css_when_upstream_ignores_range(self):
        with self.preview() as (server, requests):
            for path in ('/', '/theme.css'):
                response, data = self.request(server, '/p/alpha' + path, headers={
                    'Range': 'bytes=0-4', 'Accept-Encoding': 'gzip'})
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader('Cache-Control'), 'no-store')
                self.assertEqual(response.getheader('Content-Encoding'), 'gzip')
                plain = gzip.decompress(data)
                if path == '/':
                    self.assertIn(b'/p/alpha/theme.css', plain)
                    self.assertIn(BRIDGE.encode(), plain)
                    self.assertIn("base-uri 'self'", response.getheader('Content-Security-Policy'))
                else:
                    self.assertIn(b'/p/alpha/a.svg', plain)
            self.assertTrue(all(request.get('Range') == 'bytes=0-4' for request in requests))

    def test_preview_refuses_gzip_q_zero_and_preserves_origin_guard(self):
        with self.preview() as (server, _):
            response, data = self.request(server, '/p/alpha/a.js', headers={'Accept-Encoding': 'gzip;q=0'})
            self.assertEqual(data, b'let a = 1;' * 100)
            self.assertIsNone(response.getheader('Content-Encoding'))
            response, _ = self.request(server, '/p/alpha/a.js', headers={'Origin': 'https://foreign.example'})
            self.assertEqual(response.status, 403)
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')

    def test_preview_large_assets_and_range_200_stay_close_delimited(self):
        with self.preview() as (server, _), patch('flow_reader.server.preview_proxy.MAX_TEXT', 1024):
            for path, fields in (('/large.js', {}), ('/range200.js', {'Range': 'bytes=0-4'})):
                client = self.connect(server)
                client.request('GET', '/p/alpha' + path, headers={'Accept-Encoding': 'gzip', **fields})
                response = client.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader('Connection'), 'close')
                self.assertIsNone(response.getheader('Content-Encoding'))
                self.assertIsNone(response.getheader('Content-Length'))
                response.read()

    def test_websocket_tunes_both_sockets_and_preserves_upgrade(self):
        from test_preview_proxy import Backend, exact, client_frame, server_frame
        backend = Backend()
        self.addCleanup(backend.stop)
        proxy = PreviewProxy([{'id': 'alpha', 'port': backend.port}])
        self.addCleanup(proxy.close)
        server = self.serve(handler_for_reader({}, self.inventory, object(), capability='', previews=proxy))
        with patch('flow_reader.server.preview_proxy.tune_socket', wraps=http.tune_socket) as tune:
            stream = socket.create_connection(('127.0.0.1', server.server_port), timeout=3)
            self.addCleanup(stream.close)
            stream.sendall((f'GET /p/alpha/ HTTP/1.1\r\nHost: 127.0.0.1:{server.server_port}\r\n'
                            f'Origin: http://127.0.0.1:{server.server_port}\r\n'
                            'Connection: Upgrade\r\nUpgrade: websocket\r\n'
                            'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n').encode())
            headers = b''
            while not headers.endswith(b'\r\n\r\n'):
                headers += exact(stream, 1)
            self.assertTrue(headers.startswith(b'HTTP/1.1 101'))
            self.assertEqual(server_frame(stream), (2, b'hello'))
            stream.sendall(client_frame(b'bye', opcode=8))
            self.assertEqual(server_frame(stream), (8, b'bye'))
            self.assertEqual(tune.call_count, 4)  # Upgrade and tunnel each tune both peers.

    def test_tunnel_socketpairs_tolerate_tcp_options(self):
        client_proxy, client = socket.socketpair()
        upstream_proxy, upstream = socket.socketpair()
        for stream in (client_proxy, client, upstream_proxy, upstream):
            stream.settimeout(2)
            self.addCleanup(stream.close)
        proxy = PreviewProxy([])
        errors = []
        def tunnel():
            try:
                proxy.tunnel(client_proxy, upstream_proxy, b'hello')
            except OSError as error:
                errors.append(error)
        with patch('flow_reader.server.preview_proxy.tune_socket', wraps=http.tune_socket) as tune:
            thread = threading.Thread(target=tunnel, daemon=True)
            thread.start()
            self.assertEqual(client.recv(5), b'hello')
            client.shutdown(socket.SHUT_WR)
            upstream.shutdown(socket.SHUT_WR)
            self.assertEqual(client.recv(1), b'')
            self.assertEqual(upstream.recv(1), b'')
            thread.join(2)
            self.assertFalse(thread.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(tune.call_count, 2)

    def test_preview_tunes_both_http_sockets(self):
        with self.preview() as (server, _), patch('flow_reader.server.preview_proxy.tune_socket', wraps=http.tune_socket) as tune:
            self.request(server, '/p/alpha/a.js')
            self.assertEqual(tune.call_count, 2)

class InMemoryTransportTests(unittest.TestCase):
    """Exercise transport contracts without opening sockets or writing files."""

    def setUp(self):
        from collections import OrderedDict
        native = patch('flow_reader.server.native_reader.NativeReaderService')
        native.start()
        self.addCleanup(native.stop)
        self.state = ReaderState.__new__(ReaderState)
        s = self.state
        s.lock = threading.RLock()
        s.events = threading.Condition(s.lock)
        s.event_version = 0
        s.closed = False
        s.revision = 'revision'
        s.bundle = split_document('<html><body><h1>Title</h1><p>Hello</p></body></html>', s.revision)
        s.bundle.manifest.update(service='first', lastChange={'token': 'same'})
        s.manifest_json = json.dumps(s.bundle.manifest).encode()
        s.manifest_compressed = gzip.compress(s.manifest_json, mtime=0)
        s.section_compressed = {k: gzip.compress(v) for k, v in s.bundle.documents.items()}
        s.asset_snapshots = OrderedDict()
        s.asset_compressed_snapshots = OrderedDict()
        s.compiler_pool = None
        s.original_url = 'https://paged.example/'
        s.public = lambda: {'revision': s.revision}
        s.refresh_shared_change = lambda: None
        self.inventory = SimpleNamespace(snapshot=lambda **kw: {'documents': []})

    def handler(self, cls, output=None):
        handler = cls.__new__(cls)
        handler.server = SimpleNamespace(server_port=8000)
        handler.client_address = ('127.0.0.1', 1234)
        handler.wfile = output if output is not None else io.BytesIO()
        handler.request_version = 'HTTP/1.1'
        handler.requestline = 'GET / HTTP/1.1'
        handler.close_connection = False
        handler.log_message = lambda *args: None
        return handler

    def request(self, handler, path, method='GET', body=b'', headers=None):
        from email.message import Message
        handler.path, handler.command = path, method
        handler.headers = Message()
        for name, value in {'Host': '127.0.0.1:8000', **(headers or {})}.items():
            handler.headers[name] = str(value)
        if method == 'POST':
            handler.headers['Content-Length'] = str(len(body))
            handler.headers['Content-Type'] = 'application/json'
        handler.rfile = io.BytesIO(body)
        handler.body_consumed = False
        handler.native_input_binding = None
        handler.preview_response_started = False
        start = handler.wfile.tell()
        getattr(handler, 'do_' + method)()
        data = handler.wfile.getvalue()[start:]
        head, payload = data.split(b'\r\n\r\n', 1)
        lines = head.split(b'\r\n')
        fields = {}
        for line in lines[1:]:
            key, value = line.decode().split(':', 1)
            self.assertNotIn(key.lower(), fields)
            fields[key.lower()] = value.strip()
        status = int(lines[0].split()[1])
        if status != 304 and method != 'HEAD':
            self.assertEqual(int(fields['content-length']), len(payload))
        return status, fields, payload

    def test_section_content_hash_stability(self):
        html = '<html><body><h1>A</h1><p>one</p><p>two</p></body></html>'
        first = split_document(html, 'one', max_blocks=1)
        second = split_document(html, 'two', max_blocks=1)
        self.assertGreater(len(first.manifest['sections']), 1)
        for a, b in zip(first.manifest['sections'], second.manifest['sections']):
            self.assertRegex(a['contentHash'], r'^[0-9a-f]{16}$')
            self.assertEqual(a['contentHash'], hashlib.sha256(first.documents[a['id']]).hexdigest()[:16])
            self.assertEqual(a['contentHash'], b['contentHash'])

    def test_manifest_etag_restart_and_immutable_assets(self):
        handler = self.handler(http.handler_for(self.state))
        for query in ('?revision=revision', '?revision=revision&change=same'):
            for encoding in ('identity', 'gzip'):
                headers = {'Accept-Encoding': encoding}
                status, fields, data = self.request(handler, '/api/manifest' + query, headers=headers)
                self.assertEqual(status, 200)
                self.assertEqual(fields['cache-control'], 'no-cache')
                tag = '"' + hashlib.sha256(data).hexdigest() + '"'
                self.assertEqual(fields['etag'], tag)
                status, fields, data = self.request(handler, '/api/manifest' + query, headers={**headers, 'If-None-Match': tag})
                self.assertEqual((status, data), (304, b''))
                self.assertNotIn('content-length', fields)
                self.assertEqual(fields.get('content-encoding'), 'gzip' if encoding == 'gzip' else None)
                self.state.bundle.manifest['service'] = 'second'
                self.state.manifest_json = json.dumps(self.state.bundle.manifest).encode()
                self.state.manifest_compressed = gzip.compress(self.state.manifest_json, mtime=0)
                status, fields, data = self.request(handler, '/api/manifest' + query, headers={**headers, 'If-None-Match': tag})
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(gzip.decompress(data) if encoding == 'gzip' else data)['service'], 'second')
                self.state.bundle.manifest['service'] = 'first'
                self.state.manifest_json = json.dumps(self.state.bundle.manifest).encode()
                self.state.manifest_compressed = gzip.compress(self.state.manifest_json, mtime=0)
        self.assertEqual(self.request(handler, '/api/manifest')[1]['cache-control'], 'no-store')
        section = next(iter(self.state.bundle.documents))
        self.assertEqual(self.request(handler, '/api/sections/' + section + '?revision=revision')[1]['cache-control'], http.IMMUTABLE)
        svg = b'<svg>native</svg>'
        self.state.asset_snapshots['native'] = {'native.svg': svg}
        status, fields, data = self.request(handler, '/api/assets/native.svg', headers={'Accept-Encoding': 'gzip'})
        self.assertEqual((status, fields['cache-control'], gzip.decompress(data)), (200, http.IMMUTABLE, svg))

    def test_routing_stream_isolation_and_error_closure(self):
        mounted = handler_for_reader({'doc': self.state}, self.inventory, object(), capability='')
        handler = self.handler(mounted)
        for path in ('/', '/d/doc/api/state', '/'):
            status, fields, body = self.request(handler, path)
            self.assertEqual(status, 200)
            self.assertNotIn('connection', fields)
            if path.startswith('/d/'):
                self.assertEqual(json.loads(body), {'revision': 'revision'})
        status, fields, _ = self.request(handler, '/d/doc/api/unknown', 'POST', b'{}')
        self.assertEqual(status, 404)
        self.assertEqual(fields['connection'], 'close')
        self.assertTrue(handler.close_connection)
        for cls in (http.handler_for(self.state), handler_for_home(self.inventory, object()), mounted,
                    handler_for_legacy('doc', 'https://reader.example/')):
            h = self.handler(cls)
            h.command = 'GET'
            h.send_error(400)
            self.assertTrue(h.close_connection)
            self.assertIn(b'Connection: close\r\n', h.wfile.getvalue())

    def test_preview_head_rejects_body_framing(self):
        previews = SimpleNamespace(ports={'alpha': 1234})
        mounted = handler_for_reader({}, self.inventory, object(), capability='', previews=previews)
        for headers in ({'Content-Length': '1'}, {'Transfer-Encoding': 'chunked'}):
            handler = self.handler(mounted)
            status, fields, body = self.request(handler, '/p/alpha', 'HEAD', headers=headers)
            self.assertEqual((status, body), (400, b''))
            self.assertEqual(fields['connection'], 'close')
            self.assertTrue(handler.close_connection)
        handler = self.handler(mounted)
        status, fields, _ = self.request(handler, '/p/alpha', 'HEAD', headers={'Content-Length': '0'})
        self.assertEqual(status, 307)
        self.assertEqual(fields['location'], '/p/alpha/')
        self.assertFalse(handler.close_connection)

    def test_compiler_poll_and_gzip_result_limits(self):
        calls = []
        def poll(worker, *, known_digests=None):
            calls.append((worker, known_digests))
        submit = Mock(return_value={'ok': True})
        self.state.compiler_pool = SimpleNamespace(poll=poll, submit=submit)
        handler = self.handler(http.handler_for(self.state))
        def post(path, value, encoding=None):
            body = value if isinstance(value, bytes) else json.dumps(value).encode()
            return self.request(handler, path, 'POST', body, {'Content-Encoding': encoding} if encoding else {})[0]
        valid_digest = 'a' * 64
        self.assertEqual(post('/api/compiler/poll', {'worker': 'w', 'knownDigests': [valid_digest]}), 200)
        self.assertEqual(calls, [('w', [valid_digest])])
        for bad in (None, [1], ['abc'], ['x' * 63], ['g' * 64], ['a' * 128]):
            self.assertEqual(post('/api/compiler/poll', {'worker': 'w', 'knownDigests': bad}), 400)
        self.assertEqual(post('/api/compiler/poll', {'worker': 'w', 'knownDigests': [valid_digest] * 8193}), 413)
        self.assertEqual(len(calls), 1)
        self.assertEqual(http.MAX_COMPILER_RESULT, 90 * 1024 * 1024)
        prefix = b'{"worker":"w","job":"j","lease":"l"}'
        exact = prefix + b' ' * (http.MAX_COMPILER_RESULT - len(prefix))
        self.assertEqual(post('/api/compiler/result', gzip.compress(exact, mtime=0), 'gzip'), 200)
        self.assertEqual(post('/api/compiler/result', gzip.compress(exact + b' ', mtime=0), 'gzip'), 413)
        self.assertEqual(post('/api/compiler/result', b'bad gzip', 'gzip'), 400)
        self.assertEqual(post('/api/compiler/result', b'{}', 'br'), 415)
        submit.assert_called_once()

    def test_compression_outside_lock_and_condition_wakeup(self):
        s = self.state
        s.document_id = 'doc'
        s.focus = SimpleNamespace(service='service')
        s.shared_edit = SimpleNamespace(stamp=lambda: 'stamp')
        s.shared_change = lambda *_: {'token': 'same'}
        s._paragraph_chat = None
        s.compiler_pool = None
        s.source_history = None
        s.source_map_timer = None
        s.source_map_cancellation = None
        s.renderer = SimpleNamespace(close=lambda: None)
        svg = b'<svg>fixture</svg>'
        bundle = split_document('<html><body><p>text</p></body></html>', 'revision')
        bundle.assets['fixture.svg'] = svg
        original = gzip.compress
        def check_lock(data, *args, **kwargs):
            if data == svg:
                acquired = []
                def try_lock():
                    ok = s.lock.acquire(timeout=1)
                    acquired.append(ok)
                    if ok:
                        s.lock.release()
                thread = threading.Thread(target=try_lock)
                thread.start()
                thread.join(2)
                self.assertEqual(acquired, [True])
            return original(data, *args, **kwargs)
        with patch('flow_reader.server.state.split_document', return_value=bundle), patch('flow_reader.server.state.gzip.compress', side_effect=check_lock):
            result = s._build_publication_payload(b'<html/>', 'revision', None, None, set())
            s.cache_assets('revision', bundle.assets)
        self.assertEqual(gzip.decompress(result[4]['fixture.svg']), svg)
        self.assertEqual(gzip.decompress(s.compressed_asset('fixture.svg')), svg)
        for action in (s.notify_event, s.close):
            version = s.event_version
            ready, done = threading.Event(), threading.Event()
            def wait():
                ready.set()
                s.wait_for_event(version, 2)
                done.set()
            thread = threading.Thread(target=wait)
            thread.start()
            self.assertTrue(ready.wait(1))
            action()
            self.assertTrue(done.wait(1))
            thread.join(1)
            self.assertGreater(s.event_version, version)


if __name__ == '__main__':
    unittest.main()
