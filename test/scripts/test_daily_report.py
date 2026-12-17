import json
from pathlib import Path
import tempfile
import unittest

from scripts.test_daily import verify


class DailyTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.report = Path(directory.name)
        for name in ('observe.png', 'comparison.png'):
            (self.report / name).write_bytes(b'fixture')
        results = {k: dict(p95=1, max=2, limit=5) for k in
                   ('coldStatusMs', 'warmHealthMs', 'reconnectMs', 'captureMs', 'peakRssGrowthMiB')}
        (self.report / 'performance.json').write_text(json.dumps(dict(exceeded=[], results=results)))
        self.soak = dict(exceeded=[], results=results, elapsedMs=5000, rounds=25, bytes=25600, reconnects=1)
        (self.report / 'soak-progress.json').write_text(json.dumps(self.soak))
        (self.report / 'soak.json').write_text(json.dumps(self.soak))

    def test_requires_current_artifacts(self):
        verify(self.report, 5)
        (self.report / 'observe.png').unlink()
        with self.assertRaisesRegex(ValueError, 'observe.png'):
            verify(self.report, 5)

    def test_rejects_exceeded_budget(self):
        (self.report / 'performance.json').write_text('{"exceeded":["captureMs"]}')
        with self.assertRaisesRegex(ValueError, 'captureMs'):
            verify(self.report, 5)

    def test_rejects_partial_soak(self):
        for key in ('elapsedMs', 'rounds', 'bytes', 'reconnects'):
            with self.subTest(key=key):
                (self.report / 'soak.json').write_text(json.dumps({**self.soak, key: 0}))
                with self.assertRaisesRegex(ValueError, '持续测试'):
                    verify(self.report, 5)

    def test_checks_rss_peak_even_if_exceeded_is_empty(self):
        self.soak['results']['peakRssGrowthMiB']['max'] = 6
        (self.report / 'soak.json').write_text(json.dumps(self.soak))
        with self.assertRaisesRegex(ValueError, 'peakRssGrowthMiB'):
            verify(self.report, 5)
