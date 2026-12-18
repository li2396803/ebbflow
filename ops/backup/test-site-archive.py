"""Run offline with python3 ops/backup/test-site-archive.py."""
import datetime as dt
import json
from pathlib import Path
import runpy
import stat
import tempfile
import unittest
import warnings
import zipfile

archive = runpy.run_path(str(Path(__file__).with_name('site-archive.py')))
build, verify, sha = (archive[k] for k in ('build', 'verify', 'sha'))


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.site = Path(temp.name)
        self.zip = self.site / archive['ZIP']
        self.manifest = self.site / archive['MANIFEST']
        dates = [(dt.date(2020, 1, 1) + dt.timedelta(days=i)).isoformat() for i in range(1000)]
        day, updated = dates[-1], '2023-01-02T10:00:00.000Z'
        shell = {k: self.write(k, {}) for k in [*archive['CORE'], 'assets/index-12345678.js']}
        self.write('shell-release.json', dict(project='ebbflow', builtAt=1, files=shell))
        for folder, scope in [('data/', 'v2'), ('data/legacy/', 'legacy')]:
            data = {k: {} for k in archive['DATA']}
            data['market.json'] = dict(asOf=day, dates=dates, total=dict(scale=[1]*1000))
            data['subs.json'] = {'__dates': dates}
            data['charts-宽基.json'] = dict(cat='宽基', dates=dates, series=[dict(scale=[1]*1000)])
            data['etf-ranges/宽基.json'] = {}
            hashes = {k: self.write(folder + k, v) for k, v in data.items()}
            self.write(folder + 'meta.json', dict(
                taxonomy=scope, initialized=True, updatedAt=updated, lastTradeDate=day,
                repo=archive['REPO'], categories=[dict(key='宽基')], files=hashes,
                range={'from': dates[0], 'to': day, 'days': 1000}))
            self.write(folder + 'signature.json', dict(project='ebbflow', repo=archive['REPO']))
            self.write(folder + 'archive/' + day + '.json', dict(date=day, taxonomy=scope))
        self.write('data/lastrun.json', dict(at=updated, lastTradeDate=day, ms=1))

    def write(self, name, obj):
        p = self.site / name
        p.parent.mkdir(parents=True, exist_ok=True)
        raw = json.dumps(obj).encode()
        p.write_bytes(raw)
        return sha(raw)

    def test_repeat_and_restore(self):
        for extra in ('_worker.js', 'data/etf.db', '.env', 'data/archive/2000-01-01.json', 'update.log'):
            self.write(extra, {})
        first = build(self.site)
        self.assertEqual(build(self.site), first)
        self.assertEqual(verify(self.zip), first)
        with zipfile.ZipFile(self.zip) as z:
            self.assertEqual(len(z.namelist()), 26)

    def test_reject_private_log(self):
        self.write('data/lastrun.json', dict(at='2023-01-01T00:00:00Z', ms=1,
                                             lastTradeDate='2022-09-26', stats={}))
        with self.assertRaisesRegex(ValueError, 'public build summary'):
            build(self.site)

    def test_reject_changed_file_and_link(self):
        self.write('sw.js', 'changed')
        with self.assertRaisesRegex(ValueError, 'digest mismatch'):
            build(self.site)
        script = self.site / 'sw.js'
        script.unlink()
        script.symlink_to('index.html')
        with self.assertRaisesRegex(ValueError, 'symlink'):
            build(self.site)

    def test_reject_wrong_version_and_axis(self):
        path = 'data/legacy/meta.json'
        meta = json.loads((self.site / path).read_bytes())
        old = meta['updatedAt']
        meta['updatedAt'] = '2023-01-02T10:00:01Z'
        self.write(path, meta)
        with self.assertRaisesRegex(ValueError, 'taxonomy versions differ'):
            build(self.site)
        meta['updatedAt'] = old
        meta['files']['subs.json'] = self.write('data/legacy/subs.json', {'__dates': []})
        self.write(path, meta)
        with self.assertRaisesRegex(ValueError, 'misaligned'):
            build(self.site)

    def test_reject_corruption(self):
        build(self.site)
        self.zip.write_bytes(self.zip.read_bytes()[:-1])
        with self.assertRaisesRegex(ValueError, 'backup digest'):
            verify(self.zip)

    def test_reject_malicious_entries_even_with_matching_digest(self):
        for name, mode in [('../escape', stat.S_IFREG), ('_worker.js', stat.S_IFREG),
                           ('index.html', stat.S_IFREG), ('assets/foo.js', stat.S_IFLNK),
                           ('data/archive/2020-02-01.json', stat.S_IFREG)]:
            with self.subTest(name=name):
                info = build(self.site)
                with warnings.catch_warnings(), zipfile.ZipFile(self.zip, 'a') as z:
                    warnings.simplefilter('ignore', UserWarning)
                    entry = zipfile.ZipInfo(name)
                    entry.external_attr = (mode | 0o644) << 16
                    z.writestr(entry, b'payload', compress_type=zipfile.ZIP_DEFLATED)
                self.write(archive['MANIFEST'], dict(info, bytes=self.zip.stat().st_size,
                                                     sha256=sha(self.zip.read_bytes())))
                with self.assertRaises(ValueError):
                    verify(self.zip)


if __name__ == '__main__':
    unittest.main()
