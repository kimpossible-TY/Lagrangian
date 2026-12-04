"""Current-run native artifact transport; archive/inventory/publication owners reused.

GitHub zip permissions apply only to two transport files, never the signed tree.
This is not GitHub authority: callers authenticate R/H with flow_engine_runs.
"""
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import zlib
import tarfile
import tempfile

import flow_engine_runs
import reader_bundle

ARCHIVE = 'native-delivery-artifact.tar'
MANIFEST = 'native-delivery-artifact.json'
CACHE = '.native-transport'
CONTEXT = 'native-delivery-context.json'
INDEX_ARTIFACT = 'flow-native-inventory'
DELTA_ARTIFACT = 'flow-native-delta'
BASE_RUN = 'base-run'
DELTA = 'files.zip'
FORMAT = 'lagrangian-native-delivery-tar-v1'
MAX_ENTRIES = 30000
MAX_ARCHIVE = 2 * 1024**3
MAX_ENTRY = 256 * 1024**2
MAX_TOTAL = 2 * 1024**3
MAX_MANIFEST = 16 * 1024**2
FIELDS = {'schemaVersion', 'format', 'repository', 'runId', 'sourceRevision', 'archive',
          'archiveSHA256', 'inventorySHA256', 'inventory'}



def download_concurrency():
    try:
        value = int(os.environ.get('FLOW_DOWNLOAD_CONCURRENCY', '8'))
    except ValueError:
        value = 8
    return max(1, min(16, value))


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _artifact_url(repo, run_id, artifact_name, capture_gh):
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repo) or not re.fullmatch(r'[1-9][0-9]*', str(run_id)):
        raise ValueError('Invalid artifact identity')
    pages = json.loads(capture_gh(['gh', 'api', '--paginate', '--slurp',
                                   f'repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100']))
    artifacts = [a for page in pages for a in page['artifacts']
                 if a.get('name') == artifact_name and a.get('expired') is False]
    if len(artifacts) != 1 or type(artifacts[0].get('id')) is not int or artifacts[0]['id'] <= 0:
        raise ValueError('Artifact missing or ambiguous')
    token = capture_gh(['gh', 'auth', 'token'])
    if not token or '\n' in token or '\r' in token:
        raise ValueError('Invalid GitHub token')
    url = f"https://api.github.com/repos/{repo}/actions/artifacts/{artifacts[0]['id']}/zip"
    request = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + token,
                                                 'Accept': 'application/vnd.github+json'})
    try:
        with urllib.request.build_opener(_NoRedirect()).open(request, timeout=30):
            raise ValueError('Artifact API did not redirect')
    except urllib.error.HTTPError as error:
        if error.code not in (301, 302, 303, 307, 308):
            raise ValueError('Artifact API redirect failed') from None
        target = error.headers.get('Location', '')
        error.close()
    parsed = urllib.parse.urlsplit(target)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('Invalid artifact redirect')
    return target


def _extract_zip(archive, dest):
    with zipfile.ZipFile(archive) as source:
        entries = source.infolist()
        if len(entries) > 64:
            raise ValueError('ZIP entry budget exceeded')
        total = 0
        names = set()
        for info in entries:
            name = info.filename.rstrip('/')
            if (not name or name.startswith('/') or '\\' in name or
                    any(part in ('', '.', '..') for part in name.split('/')) or
                    re.match(r'^[A-Za-z]:', name)):
                raise ValueError('Unsafe ZIP path')
            mode = info.external_attr >> 16
            kind = stat.S_IFMT(mode)
            if kind not in (0, stat.S_IFREG, stat.S_IFDIR) or (kind == stat.S_IFDIR) != info.is_dir() and kind != 0:
                raise ValueError('Unsafe ZIP entry type')
            if name in names:
                raise ValueError('Duplicate ZIP path')
            names.add(name)
            total += info.file_size
            if info.file_size > MAX_ARCHIVE or total > MAX_ARCHIVE + MAX_MANIFEST:
                raise ValueError('ZIP byte budget exceeded')
        for info in entries:
            target = dest / info.filename.rstrip('/')
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with source.open(info) as src, target.open('xb') as out:
                    shutil.copyfileobj(src, out, length=1024 * 1024)


def _sanitize_download_error(error, token):
    message = str(error)
    if token:
        message = message.replace(token, '[REDACTED]')
    message = re.sub(r'[A-Za-z][A-Za-z0-9+.-]*://[^\s\'"<>]+',
                     lambda match: re.split(r'[?#]', match.group(), maxsplit=1)[0], message)
    return ' '.join(message.splitlines())


def download_artifact(repo, run_id, artifact_name, dest, *, fallback_run, capture_gh):
    """Download an Actions ZIP in bounded ranges, or use the existing gh fallback."""
    dest = Path(dest)
    if dest.is_symlink() or not dest.is_dir():
        raise ValueError('Download destination must be a directory')

    def clean():
        for entry in dest.iterdir():
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry)
            else:
                entry.unlink()

    def fallback():
        clean()
        return fallback_run(['gh', 'run', 'download', str(run_id), '--repo', repo,
                             '--name', artifact_name, '--dir', dest])

    clean()
    concurrency = download_concurrency()
    if concurrency <= 1:
        return fallback()
    token = None
    def capture(args):
        nonlocal token
        result = capture_gh(args)
        if args == ['gh', 'auth', 'token']:
            token = result
        return result
    try:
        url = _artifact_url(repo, run_id, artifact_name, capture)
        with urllib.request.urlopen(urllib.request.Request(url, method='HEAD'), timeout=30) as response:
            if response.headers.get('Accept-Ranges', '').lower().strip() != 'bytes':
                raise ValueError('Range requests unavailable')
            size = int(response.headers.get('Content-Length', '0'))
            if not 0 < size <= MAX_ARCHIVE:
                raise ValueError('Invalid archive size')
        with tempfile.TemporaryDirectory(prefix='artifact-ranges-') as tmp:
            archive = Path(tmp) / 'artifact.zip'
            count = min(size, concurrency)
            def chunk(index):
                start, end = size * index // count, size * (index + 1) // count - 1
                for attempt in range(3):
                    try:
                        req = urllib.request.Request(url, headers={'Range': f'bytes={start}-{end}'})
                        with urllib.request.urlopen(req, timeout=30) as response:
                            if response.status != 206 or response.headers.get('Content-Range') != f'bytes {start}-{end}/{size}':
                                raise ValueError('Invalid range response')
                            remaining = end - start + 1
                            with (Path(tmp) / str(index)).open('wb') as out:
                                while remaining:
                                    data = response.read(min(1024 * 1024, remaining))
                                    if not data:
                                        raise ValueError('Truncated range')
                                    out.write(data); remaining -= len(data)
                                if response.read(1):
                                    raise ValueError('Oversized range')
                        return
                    except (OSError, ValueError, urllib.error.URLError) as error:
                        if isinstance(error, urllib.error.HTTPError):
                            error.close()
                        if attempt == 2:
                            raise
            with ThreadPoolExecutor(max_workers=count) as executor:
                list(executor.map(chunk, range(count)))
            with archive.open('wb') as out:
                for index in range(count):
                    with (Path(tmp) / str(index)).open('rb') as part:
                        shutil.copyfileobj(part, out, length=1024 * 1024)
            _extract_zip(archive, dest)
    except (OSError, ValueError, urllib.error.URLError, zipfile.BadZipFile,
            subprocess.CalledProcessError, json.JSONDecodeError, KeyError) as error:
        print(f'parallel artifact download unavailable: {type(error).__name__}: '
              f'{_sanitize_download_error(error, token)}; using gh run download', file=sys.stderr)
        return fallback()


def owner():
    path = Path(__file__).with_name('stage-native-reader-delivery.py')
    spec = importlib.util.spec_from_file_location('artifact_inventory_owner', path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module


def checksum(records):
    return hashlib.sha256(owner().encoded(records)).hexdigest()


def inventory(root, *, cached=False):
    """Retain the delivery inventory's exact file/link policy, plus directories."""
    root = Path(root).absolute()
    if root.resolve() != root or root.is_symlink():
        raise ValueError('Artifact root must be canonical')
    excluded = (CACHE, CONTEXT) if cached else ()
    paths = []
    for p in root.rglob('*'):
        if p.relative_to(root).parts[0] in excluded: continue
        if len(paths) >= MAX_ENTRIES: raise ValueError('Artifact inventory entry budget')
        if p.lstat().st_mode & 0o7000: raise ValueError('Special artifact input mode')
        paths.append(p)
    total = 0
    for p in paths:
        if p.is_file() and not p.is_symlink():
            size = p.stat().st_size; total += size
            if size > MAX_ENTRY or total > MAX_TOTAL: raise ValueError('Artifact inventory byte budget')
    records = []
    for item in owner().inventory(root, excluded=excluded):
        if cached and (item['path'] == CONTEXT or item['path'].split('/')[0] == CACHE):
            continue
        item = dict(item)
        item['kind'] = 'symlink' if 'link' in item else 'file'
        if item['kind'] == 'symlink': item['mode'] = 0o777
        records.append(item)
    for path in root.rglob('*'):
        if cached and path.relative_to(root).parts[0] == CACHE:
            continue
        if path.is_dir() and not path.is_symlink():
            records.append(dict(path=path.relative_to(root).as_posix(), kind='directory', mode=path.stat().st_mode & 0o7777))
    return sorted(records, key=lambda r:r['path'])


def checked_manifest(path, *, repository=None, run_id=None, head=None):
    path = Path(path)
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_MANIFEST:
        raise ValueError('Invalid native transport manifest path/size')
    raw = path.read_bytes(); m = json.loads(raw)
    if (not isinstance(m, dict) or set(m) != FIELDS or type(m['schemaVersion']) is not int
            or m['schemaVersion'] != 1 or m['format'] != FORMAT or m['archive'] != ARCHIVE
            or any(not isinstance(m[k], str) for k in ['sourceRevision', 'runId', 'repository'])
            or not re.fullmatch(r'[0-9a-f]{40}', m['sourceRevision'])
            or not re.fullmatch(r'[1-9][0-9]*', m['runId'])
            or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', m['repository'])):
        raise ValueError('Unknown native transport schema/identity')
    for key in ['archiveSHA256', 'inventorySHA256']:
        reader_bundle.parse_digest(m[key], key)
    for actual, expected in [(m['repository'], repository), (m['runId'], str(run_id) if run_id is not None else None), (m['sourceRevision'], head)]:
        if expected is not None and actual != expected:
            raise ValueError('Native transport R/H/repository mismatch')
    records = m['inventory']
    if not isinstance(records, list) or not records or len(records) > MAX_ENTRIES or checksum(records) != m['inventorySHA256']:
        raise ValueError('Native transport inventory digest/count mismatch')
    names, total = set(), 0
    for r in records:
        if not isinstance(r, dict): raise ValueError('Invalid artifact inventory record')
        name = reader_bundle.archive_path(r.get('path')); mode = r.get('mode'); kind = r.get('kind')
        if name in names or name.split('/')[0] not in {'flow-engine', 'flow-engine.sha256', 'release.json', 'Lagrangian.app'}:
            raise ValueError('Duplicate or unknown artifact root path')
        names.add(name)
        if type(mode) is not int or not 0 <= mode <= 0o777:
            raise ValueError('Special artifact mode')
        keys = {'path', 'kind', 'mode'}
        if kind == 'file':
            keys |= {'sha256', 'bytes'}
            if type(r.get('bytes')) is not int or not 0 <= r['bytes'] <= MAX_ENTRY:
                raise ValueError('Artifact entry byte budget')
            total += r['bytes']; reader_bundle.parse_digest(r.get('sha256'), name)
        elif kind == 'symlink':
            keys |= {'sha256', 'link'}
            reader_bundle.link_stays_inside(name, r.get('link'))
            if hashlib.sha256(os.fsencode(r['link'])).hexdigest() != r.get('sha256'):
                raise ValueError('Artifact link digest mismatch')
        elif kind != 'directory': raise ValueError('Unknown artifact inventory type')
        if set(r) != keys or total > MAX_TOTAL: raise ValueError('Artifact record fields/total budget')
    roots = {r['path']:r for r in records}
    if any(roots.get(p, {}).get('kind') != 'file' for p in ['flow-engine', 'flow-engine.sha256', 'release.json']):
        raise ValueError('Artifact missing engine contract files')
    if roots.get('Lagrangian.app', {}).get('kind') != 'directory':
        raise ValueError('Artifact missing application directory')
    return m, hashlib.sha256(raw).hexdigest()


def normalized(records):
    # The old fetch contract normalizes only the authenticated external engine.
    return [{**r, 'mode':0o755} if r['path'] == 'flow-engine' else r for r in records]


def binding(root, *, repository=None, run_id=None, head=None, engine_normalized=True):
    root = Path(root)
    stored = root / CACHE
    if stored.is_symlink() or not stored.is_dir() or {p.name for p in stored.iterdir()} != {ARCHIVE, MANIFEST}:
        raise ValueError('Native transport cache missing/ambiguous')
    m, manifest_sha = checked_manifest(stored / MANIFEST, repository=repository, run_id=run_id, head=head)
    archive = stored / ARCHIVE
    if archive.is_symlink() or not archive.is_file() or archive.stat().st_size > MAX_ARCHIVE:
        raise ValueError('Invalid raw native archive')
    if reader_bundle.file_digest(archive) != m['archiveSHA256']:
        raise ValueError('Raw native archive digest drift')
    expected = normalized(m['inventory']) if engine_normalized else m['inventory']
    if inventory(root, cached=True) != expected:
        raise ValueError('Native transport payload inventory drift')
    engine_record = next(r for r in m['inventory'] if r['path'] == 'flow-engine')
    return dict(format=FORMAT, manifestSHA256=manifest_sha, archiveSHA256=m['archiveSHA256'],
                rawInventorySHA256=m['inventorySHA256'], normalizedInventorySHA256=checksum(normalized(m['inventory'])),
                engineBeforeNormalization=engine_record,
                engineAfterNormalization={**engine_record, 'mode':0o755},
                repository=m['repository'], runId=m['runId'], sourceRevision=m['sourceRevision'])


def unpack(download, dest, *, repository=None, run_id=None, head=None):
    """Never fall back to a flat payload when archive input is absent or invalid."""
    # Ancestor symlinks of the download (macOS /var -> /private/var, and /tmp)
    # are canonicalized. The final component stays unresolved, so a symlink
    # wrapper still fails wrapper.resolve() != wrapper. Dest parent
    # canonicalization belongs to extract_verified_tar; resolving all of dest
    # would follow a final-component symlink.
    download = Path(download).absolute()
    download = download.parent.resolve() / download.name
    dest = Path(dest).absolute()
    entries = []
    for p in download.rglob('*'):
        if len(entries) >= 64: raise ValueError('Transport wrapper entry budget')
        entries.append(p)
    manifests = [p for p in entries if p.name == MANIFEST]; archives = [p for p in entries if p.name == ARCHIVE]
    if len(manifests) != 1 or len(archives) != 1 or manifests[0].parent != archives[0].parent:
        raise ValueError('Native transport archive missing/ambiguous (legacy flat format rejected)')
    wrapper = manifests[0].parent
    if {p for p in entries if not (p.is_dir() and not p.is_symlink())} != {manifests[0], archives[0]}:
        raise ValueError('Native transport has unexpected flat/mixed files')
    if wrapper.resolve() != wrapper:
        raise ValueError('Native transport wrapper path escapes')
    m, _ = checked_manifest(manifests[0], repository=repository, run_id=run_id, head=head)
    dest = reader_bundle.extract_verified_tar(archives[0], dest, m['inventory'], m['archiveSHA256'],
        max_archive_bytes=MAX_ARCHIVE, max_entry_bytes=MAX_ENTRY, max_total_bytes=MAX_TOTAL, max_entries=MAX_ENTRIES)
    stored = dest / CACHE; stored.mkdir()
    shutil.copy2(manifests[0], stored / MANIFEST); shutil.copy2(archives[0], stored / ARCHIVE)
    binding(dest, repository=repository, run_id=run_id, head=head, engine_normalized=False)
    return dest


def verify_transport(root):
    """Validate a published wrapper through the same bounded extraction owner."""
    with tempfile.TemporaryDirectory(prefix='.transport-check-', dir=Path(root).parent) as tmp:
        unpack(root, Path(tmp) / 'payload')


def write_native_tar(archive, records, open_body):
    with tarfile.open(archive, 'w', format=tarfile.PAX_FORMAT) as tar:
        for record in records:
            info = tarfile.TarInfo(record['path'])
            info.uid = info.gid = info.mtime = 0
            info.mode = record['mode']
            if record['kind'] == 'directory':
                info.type = tarfile.DIRTYPE
                tar.addfile(info)
            elif record['kind'] == 'symlink':
                info.type = tarfile.SYMTYPE
                info.linkname = record['link']
                tar.addfile(info)
            else:
                info.size = record['bytes']
                with open_body(record) as stream:
                    tar.addfile(info, stream)


def files_by_hash(records):
    return {entry['sha256']: entry for entry in records if entry['kind'] == 'file'}


def download_index(repo, record, dest, gh):
    """Get the optional run inventory through the authenticated Actions client."""
    try:
        gh(['run', 'download', str(record['databaseId']), '--repo', repo,
            '--name', INDEX_ARTIFACT, '--dir', str(dest)])
    except (OSError, RuntimeError, subprocess.CalledProcessError):
        return None
    if not dest.exists():
        return None
    entries = {path.name for path in dest.iterdir()}
    if entries - {MANIFEST, BASE_RUN}:
        raise ValueError('Unexpected native inventory files')
    checked_manifest(dest / MANIFEST, repository=repo, run_id=record['databaseId'],
                     head=record['headSha'])
    return dest / MANIFEST


def write_delta(full, target, base, output):
    missing = files_by_hash(target['inventory'])
    for digest in files_by_hash(base['inventory']):
        missing.pop(digest, None)
    with tarfile.open(full / ARCHIVE, 'r:') as tar, zipfile.ZipFile(
            output, 'x', zipfile.ZIP_DEFLATED, compresslevel=6) as delta:
        for digest, entry in missing.items():
            member = tar.getmember(entry['path'])
            if not member.isfile() or member.size != entry['bytes']:
                raise ValueError('Native delta input differs from inventory')
            with tar.extractfile(member) as source, delta.open(digest, 'w') as out:
                shutil.copyfileobj(source, out)


def prepare_incremental_publication(full, index, delta, repo, branch, gh=None):
    target, _ = checked_manifest(full / MANIFEST, repository=repo)
    index.mkdir()
    shutil.copyfile(full / MANIFEST, index / MANIFEST)
    try:
        runs = flow_engine_runs.list_successful_runs(repo, branch=branch, limit=1, runner=gh)
        if not runs:
            return
        base = runs[0]
        if int(base['databaseId']) >= int(target['runId']):
            return
        with tempfile.TemporaryDirectory(prefix='native-base-index-') as tmp:
            manifest = download_index(repo, base, Path(tmp),
                                      lambda args: flow_engine_runs.invoke_gh(args, gh))
            if manifest is None:
                return
            prior, _ = checked_manifest(manifest)
            write_delta(full, target, prior, delta)
            (index / BASE_RUN).write_text(prior['runId'] + '\n')
    except (OSError, RuntimeError, ValueError, tarfile.TarError, subprocess.CalledProcessError) as error:
        delta.unlink(missing_ok=True)
        print(f'Optional native delta unavailable: {type(error).__name__}', file=sys.stderr)


def reconstruct_delta(base, source, wrapper, manifest, repo, base_run):
    prior, _ = checked_manifest(base / CACHE / MANIFEST, repository=repo, run_id=base_run)
    available = files_by_hash(prior['inventory'])
    target, _ = checked_manifest(manifest, repository=repo)
    missing = files_by_hash(target['inventory']).keys() - available.keys()
    if source.is_symlink() or not source.is_file() or source.stat().st_size > MAX_ARCHIVE:
        raise ValueError('Invalid native delta archive')
    with zipfile.ZipFile(source) as delta:
        members = delta.infolist()
        if len(members) != len(missing) or {member.filename for member in members} != missing:
            raise ValueError('Native delta file set differs from target')

        def open_body(record):
            digest = record['sha256']
            cached = available.get(digest)
            if cached is None:
                if delta.getinfo(digest).file_size != record['bytes']:
                    raise ValueError('Native delta object size mismatch')
                return delta.open(digest)
            path = base / cached['path']
            if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_size != record['bytes']:
                raise ValueError('Native delta cache entry unavailable')
            return path.open('rb')

        try:
            write_native_tar(wrapper / ARCHIVE, target['inventory'], open_body)
        except zlib.error as error:
            raise ValueError('Invalid native delta compression') from error
    shutil.copyfile(manifest, wrapper / MANIFEST)


def fetch_incremental(repo, record, dest, incoming, scratch, gh):
    index = scratch / 'index'
    manifest = download_index(repo, record, index, gh)
    marker = index / BASE_RUN
    if manifest is None or not marker.exists():
        return False
    if marker.is_symlink() or not marker.is_file() or marker.stat().st_size > 32:
        raise ValueError('Invalid native delta base run')
    base_run = marker.read_text().strip()
    if not re.fullmatch(r'[1-9][0-9]*', base_run) or int(base_run) >= int(record['databaseId']):
        raise ValueError('Invalid native delta base run')
    base = dest.parent / base_run
    if base.resolve(strict=True) != base or not (base / CACHE / MANIFEST).is_file():
        return False
    material = scratch / 'delta'
    gh(['run', 'download', str(record['databaseId']), '--repo', repo,
        '--name', DELTA_ARTIFACT, '--dir', str(material)])
    wrapper = scratch / 'reconstructed'
    wrapper.mkdir()
    reconstruct_delta(base, material / DELTA, wrapper, manifest, repo, base_run)
    unpack(wrapper, incoming, repository=repo, run_id=record['databaseId'], head=record['headSha'])
    return True



def pack(payload, output, *, repository, run_id, head):
    """Publish a verified transport wrapper atomically; preserve prior valid output."""
    payload, output = Path(payload).absolute(), Path(output).absolute()
    o = owner(); records = inventory(payload)
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.is_symlink() or output.parent.resolve() != output.parent:
        raise ValueError('Invalid transport publication path')
    if output == payload or output.is_relative_to(payload) or payload.is_relative_to(output):
        raise ValueError('Overlapping transport input/output')
    with tempfile.TemporaryDirectory(prefix='.transport-pack-', dir=output.parent) as tmp:
        candidate = Path(tmp) / 'candidate'; candidate.mkdir(); archive = candidate / ARCHIVE
        write_native_tar(archive, records, lambda r: (payload / r['path']).open('rb'))
        m = dict(schemaVersion=1, format=FORMAT, repository=repository, runId=str(run_id), sourceRevision=head,
                 archive=ARCHIVE, archiveSHA256=reader_bundle.file_digest(archive), inventorySHA256=checksum(records), inventory=records)
        o.write(candidate / MANIFEST, m)
        verify_transport(candidate)
        if inventory(payload) != records: raise ValueError('Producer input changed during archive creation')
        o.publish_verified(candidate, output, verify_transport)
    return output


@contextmanager
def reuse_payload(download, *, repository, run_id, head=None):
    """Old flat artifacts may contribute engine-only bytes, never an application."""
    download = Path(download)
    if list(download.rglob(MANIFEST)) or list(download.rglob(ARCHIVE)):
        with tempfile.TemporaryDirectory(prefix='.reuse-archive-', dir=download.parent) as tmp:
            yield unpack(download, Path(tmp) / 'payload', repository=repository, run_id=run_id, head=head)
        return
    candidates = [p.parent for p in download.rglob('flow-engine.sha256') if (p.parent/'flow-engine').is_file() and (p.parent/'release.json').is_file()]
    if len(candidates) != 1: raise ValueError('Legacy engine payload ambiguous')
    payload = candidates[0]
    if payload.resolve() != payload or any((payload/p).is_symlink() for p in ['flow-engine','flow-engine.sha256','release.json']):
        raise ValueError('Legacy engine path/symlink escape')
    if head is not None and json.loads((payload/'release.json').read_text()).get('sourceRevision') != head:
        raise ValueError('Legacy engine run head mismatch')
    yield payload


if __name__ == '__main__':
    import argparse

    parser = argparse.ArgumentParser(description='Publish the optional native delivery inventory and delta')
    parser.add_argument('full', type=Path)
    parser.add_argument('index', type=Path)
    parser.add_argument('delta', type=Path)
    parser.add_argument('--repository', required=True)
    parser.add_argument('--branch', required=True)
    args = parser.parse_args()
    prepare_incremental_publication(args.full, args.index, args.delta, args.repository, args.branch)
