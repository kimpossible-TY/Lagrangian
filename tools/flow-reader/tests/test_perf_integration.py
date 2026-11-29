"""Cross-layer reader transport contracts, over TCP and in memory."""
import base64
import builtins
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import gzip
import hashlib
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from flow_reader.compiler.pool import BrowserCompilePool
from flow_reader.compiler.project import Project
from flow_reader.compiler.snapshot import CompileSnapshot, SnapshotFile
from flow_reader.server import http
from flow_reader.server.routing import handler_for_reader
from flow_reader.server.state import ReaderState
import test_server_transport_perf as transport_tests


def snapshot_file(path, content):
    return SnapshotFile(path, hashlib.sha256(content).hexdigest(), content)


def publish(state, revision, text='one'):
    # Exercise the real acceptance path while substituting compiler output and
    # stable source signatures; this also works without writing fixture files.
    report = {'exitCode': 0, 'contentGatePassed': True, 'revision': revision}
    document = ('<html><body><h1>A</h1><p>' + text + '</p>' +
                ''.join('<p>stable %d</p>' % i for i in range(145)) +
                '</body></html>').encode()
    with patch('pathlib.Path.read_text', return_value=json.dumps(report)), \
         patch('pathlib.Path.read_bytes', return_value=document):
        state.load_result(('source',))
    return state.revision


def configure_state(test, state):
    # Model an external edit provider; publication and refresh remain real.
    test.change = None
    test.stamp = 0
    state.shared_edit = SimpleNamespace(stamp=lambda: test.stamp)
    state.shared_change = lambda bundle, dependencies: test.change
    for module in ('flow_reader.server.state', 'flow_reader.services.accepted_snapshot'):
        for name, value in (('source_signature', ('source',)), ('input_fingerprint', 'inputs')):
            mocked = patch(module + '.' + name, return_value=value)
            mocked.start()
            test.addCleanup(mocked.stop)
    test.revision = publish(state, 'one')


def update_change(test, value):
    test.change = value
    test.stamp += 1
    test.state.refresh_shared_change()


class ContractChecks:
    def check_manifest(self):
        headers = {'Accept-Encoding': 'gzip'}
        revision = self.revision
        manifest_path = '/api/manifest?revision=' + revision
        status, fields, body = self.request(manifest_path, headers=headers)
        self.assertEqual(status, 200)
        self.assertEqual(fields['cache-control'], 'no-cache')
        self.assertEqual(fields['content-encoding'], 'gzip')
        self.assertIn('Accept-Encoding', fields['vary'])
        tag = fields['etag']
        self.assertEqual(tag, '"' + hashlib.sha256(body).hexdigest() + '"')
        manifest = json.loads(gzip.decompress(body))
        hashes = []
        for section in manifest['sections']:
            status, fields, body = self.request('/api/sections/' + section['id'] + '?revision=' + revision, headers=headers)
            self.assertEqual(status, 200)
            self.assertEqual(fields['cache-control'], 'public, max-age=31536000, immutable')
            self.assertEqual(fields['content-encoding'], 'gzip')
            content = gzip.decompress(body)
            self.assertRegex(section['contentHash'], r'^[0-9a-f]{16}$')
            self.assertEqual(section['contentHash'], hashlib.sha256(content).hexdigest()[:16])
            hashes.append(section['contentHash'])
        status, fields, body = self.request(manifest_path, headers={**headers, 'If-None-Match': tag})
        self.assertEqual((status, body), (304, b''))
        self.assertNotIn('content-length', fields)
        self.state.focus.service = {'pid': 42, 'startedAt': 43}
        self.assertEqual(publish(self.state, 'one'), revision)
        status, fields, body = self.request(manifest_path, headers={**headers, 'If-None-Match': tag, 'X-Flow-Cache': 'bypass'})
        self.assertEqual(status, 200)
        self.assertNotEqual(fields['etag'], tag)
        self.assertEqual(json.loads(gzip.decompress(body))['service'], self.state.focus.service)
        tag = fields['etag']
        update_change(self, {'token': 'second'})
        status, fields, body = self.request(manifest_path, headers={**headers, 'If-None-Match': tag, 'X-Flow-Cache': 'bypass'})
        self.assertEqual(status, 200)
        self.assertNotEqual(fields['etag'], tag)
        self.assertEqual(json.loads(gzip.decompress(body))['lastChange'], {'token': 'second'})
        revision_two = publish(self.state, 'two', 'changed')
        status, _, body = self.request('/api/manifest?revision=' + revision_two)
        self.assertEqual(status, 200)
        new = [section['contentHash'] for section in json.loads(body)['sections']]
        self.assertEqual(len(hashes), len(new))
        self.assertTrue(any(a == b for a, b in zip(hashes, new)))
        self.assertTrue(any(a != b for a, b in zip(hashes, new)))

    def post(self, path, value, compressed=False, accept=False):
        body = json.dumps(value).encode()
        headers = {'Content-Type': 'application/json'}
        if compressed:
            body = gzip.compress(body, mtime=0)
            headers['Content-Encoding'] = 'gzip'
        if accept:
            headers['Accept-Encoding'] = 'gzip'
        status, fields, body = self.request(path, 'POST', body, headers)
        if fields.get('content-encoding') == 'gzip':
            body = gzip.decompress(body)
        return status, fields, json.loads(body) if status == 200 else body

    def check_compiler(self):
        source = snapshot_file('/workspace/main.typ', b'original')
        font = snapshot_file('font-0', b'font')
        snap = CompileSnapshot('identity', 'engine', 'html', source.path, (), 123,
                               (source,), (font,), ((source.path, '/project/main.typ'),))
        status, _, result = self.post('/api/compiler/register', {'engine': 'engine'})
        self.assertEqual(status, 200)
        worker = result['worker']
        self.assertEqual(self.post('/api/compiler/poll', {'worker': worker, 'knownDigests': ['not-hex']})[0], 400)
        with ThreadPoolExecutor(max_workers=1) as executor:
            def run(snapshot, known, failure=False):
                future = executor.submit(self.pool.execute, snapshot, 5)
                with self.pool.condition:
                    self.assertTrue(self.pool.condition.wait_for(lambda: bool(self.pool.jobs), 2))
                status, fields, result = self.post('/api/compiler/poll', {'worker': worker, 'knownDigests': known}, accept=True)
                self.assertEqual(status, 200)
                self.assertEqual(fields['content-encoding'], 'gzip')
                task = result['task']
                for name, files in (('files', snapshot.files), ('fonts', snapshot.fonts)):
                    self.assertEqual(len(task['snapshot'][name]), len(files))
                for entry, file in zip(task['snapshot']['files'] + task['snapshot']['fonts'], snapshot.files + snapshot.fonts):
                    expected = {'path': file.path, 'sha256': file.digest}
                    if file.digest in known:
                        self.assertEqual(entry, {**expected, 'cached': True})
                    else:
                        self.assertEqual(entry, {**expected, 'data': base64.b64encode(file.content).decode()})
                payload = {'identity': snapshot.identity, 'returncode': 1 if failure else 0,
                           'stderr': 'cache miss' if failure else '',
                           'artifact': '' if failure else base64.b64encode(b'exact artifact').decode(),
                           'dependencies': [] if failure else [snapshot.entry]}
                status, _, result = self.post('/api/compiler/result', {'worker': worker, 'job': task['job'], 'lease': task['lease'], 'result': payload}, compressed=True)
                self.assertEqual((status, result), (200, {'accepted': not failure}))
                compiled = future.result(2)
                if failure:
                    self.assertIsNone(compiled)
                else:
                    self.assertEqual(compiled.artifact, b'exact artifact')
            run(snap, [])
            changed = snapshot_file('/workspace/other.typ', b'changed')
            second = replace(snap, files=(source, changed))
            known = [source.digest, font.digest]
            run(second, known)
            run(second, known, failure=True)
            run(second, [])


class LivePerfIntegrationTests(ContractChecks, unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root / 'main.typ').write_text('fixture')
        project = Project(root, Path('main.typ'), root / 'packages')
        self.state = ReaderState(project, root / 'output', 'https://paged.example/', False)
        self.addCleanup(self.state.close)
        self.pool = BrowserCompilePool(project, lambda: [], 'engine')
        self.state.compiler_pool = self.pool
        configure_state(self, self.state)
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), http.handler_for(self.state))
        thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': .01}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (self.server.shutdown(), self.server.server_close(), thread.join(2)))
        self.client = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        self.addCleanup(self.client.close)
        self.sock = None

    def request(self, path, method='GET', body=None, headers=None):
        self.client.request(method, path, body, headers or {})
        response = self.client.getresponse()
        data = response.read()
        self.assertEqual(response.version, 11)
        self.assertFalse(response.will_close)
        if self.sock is None:
            self.sock = self.client.sock
        self.assertIs(self.client.sock, self.sock)
        return response.status, {k.lower(): v for k, v in response.getheaders()}, data

    def test_manifest_transport(self):
        self.check_manifest()

    def test_compiler_transport(self):
        self.check_compiler()

    def test_events_direct_and_mounted(self):
        inventory = SimpleNamespace(snapshot=lambda **kwargs: {'documents': []})
        mounted = ThreadingHTTPServer(('127.0.0.1', 0), handler_for_reader({'doc': self.state}, inventory, object(), capability='secret'))
        thread = threading.Thread(target=mounted.serve_forever, kwargs={'poll_interval': .01}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (mounted.shutdown(), mounted.server_close(), thread.join(2)))
        responses = []
        with patch.object(http, 'EVENT_SHARED_CHECK_SECONDS', 10):
            for server, path in ((self.server, '/api/events'), (mounted, '/d/doc/api/events')):
                client = HTTPConnection('127.0.0.1', server.server_port, timeout=2)
                self.addCleanup(client.close)
                client.request('GET', path)
                response = client.getresponse()
                self.assertEqual(response.status, 200)
                for key, value in {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'Connection': 'close'}.items():
                    self.assertEqual(response.getheader(key), value)
                self.assertIsNone(response.getheader('Content-Length'))
                responses.append(response)
            def read_event(response):
                line = response.fp.readline()
                self.assertTrue(line.startswith(b'data: '), line)
                self.assertEqual(response.fp.readline(), b'\n')
                return json.loads(line[6:])
            for response in responses:
                self.assertEqual(read_event(response), self.state.public())
            for field, value in (('compiling', True), ('revision', 'new')):
                start = time.monotonic()
                setattr(self.state, field, value)
                for response in responses:
                    self.assertEqual(read_event(response)[field], value)
                self.assertLess(time.monotonic() - start, 2)
            self.state.compiling = False
            for response in responses:
                self.assertFalse(read_event(response)['compiling'])
            start = time.monotonic()
            update_change(self, {'token': 'updated'})
            for response in responses:
                self.assertEqual(read_event(response)['changeToken'], 'updated')
            self.assertLess(time.monotonic() - start, 2)
            start = time.monotonic()
            self.state.close()
            for response in responses:
                self.assertEqual(response.read(), b'')
            self.assertLess(time.monotonic() - start, 2)


class InMemoryPerfIntegrationTests(ContractChecks, unittest.TestCase):
    def setUp(self):
        # Fail immediately if a future change gives this read-only fixture an
        # implicit filesystem or network dependency, including during cleanup.
        def guard_open(original):
            def guarded(file, mode='r', *args, **kwargs):
                if any(flag in mode for flag in 'wax+'):
                    raise AssertionError('in-memory test attempted a file write')
                return original(file, mode, *args, **kwargs)
            return guarded

        original_os_open = os.open
        def guarded_os_open(path, flags, *args, **kwargs):
            if flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND):
                raise AssertionError('in-memory test attempted a file write')
            return original_os_open(path, flags, *args, **kwargs)

        for target, value in (
            ('builtins.open', guard_open(builtins.open)),
            ('io.open', guard_open(io.open)),
            ('os.open', guarded_os_open),
            ('socket.socket', None),
            ('tempfile.TemporaryDirectory', None),
        ):
            guard = patch(target, value) if value is not None else patch(
                target, side_effect=AssertionError('in-memory test attempted network or temporary directory'))
            guard.start()
            self.addCleanup(guard.stop)
        project = Project(Path('/project'), Path('main.typ'), Path('/project/packages'))
        with patch('pathlib.Path.read_text', side_effect=OSError), \
             patch('flow_reader.server.state.document_identity', return_value='fixture'), \
             patch('flow_reader.services.codex_context.FocusStore.record'):
            self.state = ReaderState(project, Path('/output'), 'https://paged.example/', False)
        self.addCleanup(self.state.close)
        self.pool = BrowserCompilePool(project, lambda: [], 'engine')
        self.state.compiler_pool = self.pool
        configure_state(self, self.state)
        s = self.state
        # Asset discovery belongs to startup, not the contracts exercised here.
        with patch('flow_reader.server.http.reader_assets', return_value={}), \
             patch('pathlib.Path.read_text', return_value='{"files": []}'), \
             patch('flow_reader.server.http.worker_script', return_value=b''), \
             patch('flow_reader.server.native_reader.NativeReaderService'):
            cls = http.handler_for(s)
        self.handler = transport_tests.InMemoryTransportTests.handler(self, cls)

    def request(self, path, method='GET', body=b'', headers=None):
        return transport_tests.InMemoryTransportTests.request(self, self.handler, path, method, body, headers)

    def test_manifest_transport(self):
        self.check_manifest()

    def test_compiler_transport(self):
        self.check_compiler()


if __name__ == '__main__':
    unittest.main()
