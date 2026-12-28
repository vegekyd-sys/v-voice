"""Exercise the browser probe on a host with the optional replay dependencies."""

import base64
import importlib.util
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import resample_poly

script = Path(__file__).resolve().parents[1] / "scripts/candidate/ultra-h5-correlate.py"
spec = importlib.util.spec_from_file_location("meter", script)
meter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(meter)


def encode(x):
    return base64.b64encode(np.rint(x).astype("<i2").tobytes()).decode("ascii")


class MeterTest(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(881)
        ref = rng.uniform(-6000, 6000, size=24000)
        self.output = np.r_[np.zeros(3200), resample_poly(ref, 2, 3), np.zeros(12800)]
        self.tap = {"clock": list(range(0, 2000, 20)), "events": [],
                    "refs": [{"pcm": encode(ref), "ms": 100, "doneMs": 500}]}

    def result(self):
        self.tap["audio"] = encode(self.output)
        return meter.verify(dict(tap=self.tap, epoch=0, source=[], received=[], clock=[]))

    def test_actual_render_and_silence(self):
        result = self.result()
        first = result["answers"][0]
        self.assertEqual(first["count"], first["matches"])
        self.assertEqual((first["headMs"], first["tailMs"]), (200, 1200))
        self.assertEqual(result["activity"], [[200, 1200]])
        self.output.fill(0)
        self.assertEqual(self.result()["answers"][0]["matches"], 0)
        self.assertEqual(self.result()["activity"], [])

    def test_cut_and_missing_tail(self):
        self.output[16000:] = 0
        first = self.result()["answers"][0]
        self.assertGreaterEqual(first["missingEndMs"], 150)
        self.tap["events"].append({"type": "audio.clear", "ms": 280})
        self.assertLessEqual(self.result()["answers"][0]["tailMs"], 400)

    def test_one_playback_cannot_be_credited_twice(self):
        self.tap["refs"].append(self.tap["refs"][0].copy())
        self.assertEqual(self.result()["answers"][1]["matches"], 0)

    def test_clock_and_unmatched_speech(self):
        self.tap["refs"] = []
        self.assertEqual(self.result()["activity"], [[200, 1200]])
        self.tap["clock"].pop()
        with self.assertRaises(ValueError):
            self.result()

    def test_microphone_tail_and_gaps(self):
        rng = np.random.default_rng(271)
        x = rng.integers(-64, -8, 1210)
        y = np.r_[np.zeros(100), x - 4, np.zeros(10)]
        rows = meter.align(x, y, [[0, 0], [2000, 2000]], 2000)
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(r[1:] == [2000, 1.] for r in rows))
        y[-140:] = 0
        self.assertLess(meter.align(x, y, [[0, 0]], 0)[-1][2], .85)
        self.assertEqual(meter.align(x, x[:-1], [[0, 0]], 0), [])

    def test_waveform_recovers_fractional_delay_but_never_a_drop(self):
        rng = np.random.default_rng(777)
        x = (rng.normal(size=(180,320)) * np.linspace(.001,.2,180)[:,None]).ravel()
        y = np.r_[np.zeros(6500), .8*x, np.zeros(640)]
        ms, score, raw = meter.sample_offset(x, y, 0, 20, 180)
        self.assertEqual(ms, 6500/16)
        self.assertGreater(score, .98)
        self.assertGreater(raw, .99)
        self.assertIsNone(meter.sample_offset(x, y, 0, 18, 180))
        self.assertIsNone(meter.sample_offset(x, y[:-1200], 0, 20, 180))
        y[30000:] = 0
        self.assertIsNone(meter.sample_offset(x, y, 0, 20, 180))


if __name__ == "__main__":
    unittest.main()
