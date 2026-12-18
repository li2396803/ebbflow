#!/usr/bin/env python3
"""Build or rehearse restoring an Ebbflow public release using only the standard library."""
import argparse
import datetime as dt
import hashlib
import io
import json
import re
import stat
import tempfile
import zipfile
from pathlib import Path

PROJECT = 'ebbflow'
REPO = 'https://github.com/li2396803/ebbflow'
ZIP, MANIFEST = 'ebbflow-public.zip', 'ebbflow-backup.json'
MAX_ZIP, MAX_TOTAL, MAX_FILES = 4 << 20, 32 << 20, 128
CORE = {'index.html', 'manifest.webmanifest', 'sw.js'}
DATA = {'tables.json', 'subs.json', 'market.json', 'quality.json', 'index.json'}
ASSET = r'assets/[a-zA-Z0-9_-]{1,100}\.(?:js|css|svg|png|jpe?g|webp|woff2?)'
KEY = r'[\w-]{1,60}'
DAY = r'[0-9]{4}-[0-9]{2}-[0-9]{2}'
PUBLIC = re.compile(
    rf'{ASSET}|data/(?:legacy/)?(?:(?:charts-|etf-ranges/){KEY}\.json|'
    rf'(?:meta|signature|market|index|quality|subs|tables)\.json|archive/{DAY}\.json)'
)


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def valid_day(value):
    return re.fullmatch(DAY, value) and dt.date.fromisoformat(value).isoformat() == value


def pairs(items):
    obj = dict(items)
    check(len(obj) == len(items), 'duplicate JSON key')
    return obj


def decoded(raw):
    return json.loads(raw.decode('utf-8'), object_pairs_hook=pairs)


def safe(name):
    # Whitelist complete relative names, never join a raw ZIP entry to an output path.
    return name in CORE | {'shell-release.json', 'data/lastrun.json'} or PUBLIC.fullmatch(name)


def collect(site):
    """Only follow trusted file classes and declared digests. Ignore unrelated build files."""
    check(site.is_dir() and not site.is_symlink(), 'site must be a directory')
    files = {}
    total = 0

    def take(name, expected=None):
        nonlocal total
        check(safe(name) and name not in files and len(files) < MAX_FILES, 'invalid release path')
        path = site
        for piece in name.split('/'):
            path = path / piece
            check(not path.is_symlink(), 'symlink in release')
        info = path.stat()
        total += info.st_size
        check(stat.S_ISREG(info.st_mode) and 0 < info.st_size and total <= MAX_TOTAL, 'invalid release file')
        raw = path.read_bytes()
        check(len(raw) == info.st_size, 'release changed while reading')
        if expected is not None:
            check(sha(raw) == expected, 'digest mismatch for ' + name)
        files[name] = raw
        return raw

    shell = decoded(take('shell-release.json'))
    assets = shell['files']
    check(shell['project'] == PROJECT and type(shell['builtAt']) is int and shell['builtAt'] > 0
          and CORE <= assets.keys() and len(assets) <= 15
          and any(re.fullmatch(r'assets/index-[A-Za-z0-9_-]{8,}\.js', a) for a in assets), 'bad shell')
    for name, digest in assets.items():
        check(name in CORE or re.fullmatch(ASSET, name), 'unexpected shell entry')
        check(isinstance(digest, str), 'missing digest')
        take(name, digest)

    release = None
    for folder, scope in [('data/', 'v2'), ('data/legacy/', 'legacy')]:
        m = decoded(take(folder + 'meta.json'))
        day, updated = m['lastTradeDate'], m['updatedAt']
        check(m['repo'] == REPO and m['initialized'] is True and m['taxonomy'] == scope,
              'unexpected repository or taxonomy')
        check(valid_day(day) and updated.endswith('Z')
              and dt.datetime.fromisoformat(updated[:-1] + '+00:00').tzinfo, 'invalid timestamp')
        cats = {row['key'] for row in m['categories']}
        check(cats and len(cats) == len(m['categories']) and all(re.fullmatch(KEY, k) for k in cats),
              'invalid categories')
        wanted = DATA | {p + k + '.json' for p in ('charts-', 'etf-ranges/') for k in cats}
        check(wanted == m['files'].keys(), 'missing or unexpected data files')
        for name, digest in m['files'].items():
            check(isinstance(digest, str), 'missing digest')
            take(folder + name, digest)

        market = decoded(files[folder + 'market.json'])
        axis = market['dates']
        check(len(axis) >= 1000 and all(valid_day(d) for d in axis)
              and axis == sorted(set(axis)) and axis[-1] == day == market['asOf']
              and m['range'] == {'from': axis[0], 'to': day, 'days': len(axis)}
              and len(market['total']['scale']) == len(axis), 'invalid market axis')
        current = (day, updated, m['files']['market.json'])
        check(release is None or current == release, 'taxonomy versions differ')
        release = current
        check(decoded(files[folder + 'subs.json'])['__dates'] == axis, 'misaligned subcategories')
        for cat in cats:
            chart = decoded(files[folder + 'charts-' + cat + '.json'])
            check(chart['cat'] == cat and chart['dates'] == axis and chart['series']
                  and all(len(s['scale']) == len(axis) for s in chart['series']), 'misaligned chart')
        sig = decoded(take(folder + 'signature.json'))
        check(sig['project'] == PROJECT and sig['repo'] == REPO, 'unexpected signature')
        snap = folder + 'archive/' + day + '.json'
        if (site / snap).exists():
            archive = decoded(take(snap))
            check(archive['date'] == day and archive['taxonomy'] == scope, 'wrong archive day or taxonomy')

    # The public build summary is intentionally tiny. Never accept the private update log.
    summary = decoded(take('data/lastrun.json'))
    check(summary.keys() == {'at', 'lastTradeDate', 'ms'} and summary['lastTradeDate'] == day
          and type(summary['ms']) is int and summary['ms'] >= 0 and summary['at'].endswith('Z')
          and dt.datetime.fromisoformat(summary['at'][:-1] + '+00:00').tzinfo, 'invalid public build summary')
    return files, day, updated


def description(blob, files, day, updated):
    return dict(project=PROJECT, format=1, day=day, updatedAt=updated,
                sha256=sha(blob), bytes=len(blob), files=len(files))


def build(site):
    files, day, updated = collect(site)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for name in sorted(files):
            member = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            member.create_system = 3
            member.external_attr = (stat.S_IFREG | 0o644) << 16
            z.writestr(member, files[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
    blob = buf.getvalue()
    check(len(blob) <= MAX_ZIP, 'compressed site exceeds 4 MiB')
    manifest = description(blob, files, day, updated)
    with tempfile.TemporaryDirectory(dir=site) as tmp:
        for path, data in [(ZIP, blob), (MANIFEST, (json.dumps(manifest) + '\n').encode())]:
            output = Path(tmp) / path
            output.write_bytes(data)
            output.replace(site / path)
    return manifest


def verify(archive):
    sidecar = archive.with_name(MANIFEST)
    check(archive.is_file() and 0 < archive.stat().st_size <= MAX_ZIP and
          sidecar.is_file() and sidecar.stat().st_size <= 1024, 'invalid backup size')
    blob, manifest = archive.read_bytes(), decoded(sidecar.read_bytes())
    check(sha(blob) == manifest['sha256'] and len(blob) == manifest['bytes'], 'backup digest mismatch')
    with zipfile.ZipFile(io.BytesIO(blob)) as z, tempfile.TemporaryDirectory() as tmp:
        items = z.infolist()
        check(0 < len(items) <= MAX_FILES and sum(i.file_size for i in items) <= MAX_TOTAL, 'bad ZIP limits')
        names = set()
        for i in items:
            check(i.filename == i.orig_filename and safe(i.filename) and i.filename not in names
                  and stat.S_ISREG(i.external_attr >> 16) and i.file_size > 0
                  and not i.flag_bits & 1 and i.compress_type == zipfile.ZIP_DEFLATED, 'unsafe ZIP entry')
            names.add(i.filename)
        for i in items:
            target = Path(tmp) / i.filename
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as stream:
                check(stream.write(z.read(i)) == i.file_size, 'truncated ZIP entry')
        files, day, updated = collect(Path(tmp))
        check(names == files.keys() and description(blob, files, day, updated) == manifest,
              'restored files differ from backup manifest')
    return manifest


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('build', 'verify'))
    parser.add_argument('path', type=Path)
    args = parser.parse_args()
    print(json.dumps((build if args.action == 'build' else verify)(args.path)))
