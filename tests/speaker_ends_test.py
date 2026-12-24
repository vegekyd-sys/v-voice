"""Synthetic acoustic invariants. No model, recordings or network required."""
import importlib.util
import io
import json
from pathlib import Path
import unittest

import numpy as np

here = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "ends", here / "lab" / "realtime-direct-tools" / "speaker-ends.py")
ends = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ends)


def scene():
    p = np.zeros((353, 3))
    p[:120, 1] = 1
    p[120:-39, 0] = 1
    p[-30:, 1] = .95
    x = np.full(ends.WINDOW, .04)
    x[-11000:-7000] = 0
    return p, x


class SpeakerEnds(unittest.TestCase):
    def test_simultaneous_requires_joint_not_alternating_speech(self):
        probs = np.zeros((353, 7))
        probs[::2, 1] = probs[1::2, 2] = 1
        self.assertFalse(ends.simultaneous(probs))
        probs[-11:] = [0, 0, 0, 0, .4, .3, .3]
        self.assertFalse(ends.simultaneous(probs))
        probs[-12] = [0, 0, 0, 0, 0, 1, 0]
        self.assertTrue(ends.simultaneous(probs))
        self.assertTrue(ends.simultaneous(probs[:, [0, 2, 3, 1, 6, 4, 5]]))
        probs[-18:] = [.6, 0, 0, 0, .4, 0, 0]
        self.assertFalse(ends.simultaneous(probs))

    def test_overlap_marks_only_a_repeat_at_the_live_edge(self):
        class MockNet:
            tick = 0

            def run(self, *_):
                self.tick += 1
                scores = np.full((1, 353, 7), -100.)
                scores[:, :, 4 if self.tick == 1 else 5 if self.tick == 2 else 2] = 0
                return [scores]

        data = io.BytesIO(np.full(17 * ends.STEP, 4500, dtype='<i2').tobytes())
        result = io.StringIO()
        ends.stream(MockNet(), data, result)
        rows = [json.loads(s) for s in result.getvalue().splitlines()]
        self.assertEqual([row[0] for row in rows if len(row) == 4], [1280])
        self.assertEqual(rows[-2][2:], [0, True])

    def test_recent_exchange_is_confirmed_on_the_same_physical_clock(self):
        previous = {}
        for n, frames in enumerate([30, 35, 40, 44]):
            p = np.zeros((353, 3))
            p[-frames-128:-frames-66, 1] = .83
            p[-frames-66:-frames, 0] = .95
            p[-frames:, 1] = .38
            lag = round(frames * ends.FRAME_MS + 28)
            x = np.full(ends.WINDOW, .025)
            x[-lag*16-12800:-lag*16] = .057
            obs = np.roll(p, n, axis=1)
            self.assertEqual(list(ends.endings(obs, x)), [lag])
            self.assertEqual(list(ends.shared_ending(obs, x)), [])
            previous, ready = ends.confirmed_endings(previous, 6000+80*n, obs, x)
            self.assertEqual(ready, [lag] if n == 3 else [])
        # A lone speaker getting quieter, several voices that never
        # separate, or speech continuing at normal level are not enough.
        for region, value in [(slice(None, -frames), 0), (slice(-frames, None), .85),
                              (slice(-frames-48, -frames), .45)]:
            changed = p.copy()
            changed[region, 1] = value
            self.assertEqual(list(ends.endings(changed, x)), [])
        self.assertEqual(list(ends.endings(p, np.full_like(x, .025))), [])
        p[-frames:, 0] = .42
        self.assertEqual(list(ends.endings(p, x)), [])

    def test_a_short_measured_gap_does_not_claim_overlapping_speech(self):
        p = np.zeros((353, 3))
        p[-88:-15, 0] = .94
        x = np.full(ends.WINDOW, .04)
        x[-12*320:] = .001
        self.assertTrue(ends.at_floor(p, x, brief=True))
        self.assertFalse(ends.at_floor(p, x))
        self.assertFalse(ends.at_floor(p*0, x, brief=True))
        x[-320:] = .035
        self.assertFalse(ends.at_floor(p, x, brief=True))
        x[-320:] = .001
        p[-15:, 1] = .9
        self.assertFalse(ends.at_floor(p, x, brief=True))

    def test_overlapping_voice_survives_without_a_silent_frame(self):
        p = np.zeros((353, 3))
        p[:, 0] = .94
        p[-140:-53, 1] = .82
        lag = round(53 * ends.FRAME_MS + 28)
        signal = np.full(ends.WINDOW, .024)
        signal[-lag*16-12800:-lag*16] = .065
        for obs in (p, p[:, [1, 0, 2]], p[:, [2, 1, 0]]):
            self.assertEqual(list(ends.shared_ending(obs, signal)), [lag])
        # A simultaneous but much weaker speaker falling silent should
        # not produce an endpoint in the caller's ongoing speech.
        self.assertEqual(list(ends.shared_ending(p, np.full_like(signal, .03))), [])
        signal[-lag*16:] = 0
        self.assertEqual(list(ends.shared_ending(p, signal)), [])

    def test_joint_speech_and_continuation_must_be_the_same_other_voice(self):
        p = np.zeros((353, 3))
        p[:, 0] = .94
        p[-140:-53, 1] = .82
        lag = round(53 * ends.FRAME_MS + 28)
        signal = np.full(ends.WINDOW, .024)
        signal[-lag*16-12800:-lag*16] = .08
        for region in (slice(-101, -53), slice(-53, -24), slice(-24, None)):
            switched = p.copy()
            switched[region, 0] = 0
            switched[region, 2] = .91
            self.assertEqual(list(ends.shared_ending(switched, signal)), [])
        p[-140:-53, 1] = 0
        for lag_frames, overlap in [(30, 65), (62, 65), (53, 15)]:
            x = p.copy()
            x[-lag_frames-overlap:-lag_frames, 1] = .90
            self.assertEqual(list(ends.shared_ending(x, signal)), [])

    def test_overlap_needs_consecutive_observations_of_the_same_stop(self):
        def window(frames):
            p = np.zeros((353, 3))
            p[:, 0] = .94
            p[-frames-75:-frames, 1] = .90
            lag = round(frames * ends.FRAME_MS + 28)
            signal = np.full(ends.WINDOW, .024)
            signal[-lag*16-12800:-lag*16] = .052
            self.assertEqual(list(ends.endings(p, signal)), [])
            self.assertEqual(list(ends.shared_ending(p, signal)), [lag])
            return p, signal, lag

        previous = {}
        for n, frames in enumerate([34, 39, 44, 49]):
            p, signal, lag = window(frames)
            now = 6000 + n * ends.STEP_MS
            previous, ready = ends.confirmed_endings(previous, now, np.roll(p, n, axis=1), signal)
            self.assertEqual(ready, [lag] if n == 3 else [])
        self.assertEqual(ends.confirmed_endings({}, now, p, signal)[1], [])
        self.assertEqual(ends.confirmed_endings(previous, now+80, p*0, signal), ({}, []))
        # A drifting estimate can still be younger than 800 ms on the
        # fourth observation. Require the original age as well as votes.
        p, signal, lag = window(42)
        self.assertEqual(ends.confirmed_endings({now-lag: now-240}, now, p, signal)[1], [])

    def test_only_the_ending_voice_matters(self):
        p, x = scene()
        [lag] = ends.endings(p, x)
        self.assertTrue(640 <= lag < 740)
        self.assertEqual(list(ends.endings(p[:, [1, 2, 0]], x)), [lag])
        p[-40:, 0] = .98
        self.assertEqual(list(ends.endings(p, x)), [])

    def test_no_hints_in_quiet_or_for_a_brief_dip(self):
        p, x = scene()
        p[:, 1:] = 0
        x[-11000:] = .0005
        self.assertEqual(list(ends.endings(p, x)), [])
        p[-39:, 0] = .95
        p[-15:, 0] = 0
        x[-3000:] = .06
        self.assertEqual(list(ends.endings(p, x)), [])

    def test_short_voice_inside_a_continuing_second_voice(self):
        p = np.zeros((353, 3))
        p[:, 0] = .92
        # About half a second. It cannot dominate a whole 1.2 s window.
        p[-68:-38, 1] = .81
        x = np.full(ends.WINDOW, .012)
        x[-19600:-10000] = .13
        self.assertLess(p[-105:-36, 1].mean(), .6)
        [lag] = ends.endings(p, x)
        self.assertTrue(620 <= lag <= 700)
        self.assertEqual(list(ends.endings(p[:, [2, 0, 1]], x)), [lag])
        p[-68:-38, 1] = 0
        self.assertEqual(list(ends.endings(p, x)), [])

    def test_short_question_remains_the_same_size_during_confirmation(self):
        # The voice ends at the same physical instant. The shorter fixed
        # window would lose it by the time the fourth observation arrived.
        previous = {}
        for phase, offset in enumerate((0, 5, 9, 14)):
            p = np.zeros((353, 3))
            p[:, 0] = .98
            p[-68-offset:-38-offset, 1] = .86
            x = np.full(ends.WINDOW, .012)
            shift = offset * 270
            x[-19600-shift:-10000-shift] = .13
            if phase == 3:
                self.assertLess(p[-72:-37, 1].mean(), .60)
            lags = list(ends.endings(np.roll(p, phase, axis=1), x))
            self.assertEqual(len(lags), 1)
            previous, ready = ends.confirm(previous, 6000 + 80 * phase, lags)
            self.assertEqual(len(ready), int(phase == 3))

    def test_music_can_outlast_speech_without_another_named_channel(self):
        p, x = scene()
        p[:, 1:] = 0
        x[:] = .02
        self.assertEqual(len(list(ends.endings(p, x))), 1)

    def test_a_quiet_posterior_tail_cannot_extend_a_loud_voice_indefinitely(self):
        p = np.zeros((353, 3))
        p[-120:-38, 0] = .9
        p[-38:, 0] = .51
        x = np.full(ends.WINDOW, .025)
        x[-11000:] = .006
        [lag] = ends.endings(p, x)
        self.assertTrue(620 <= lag <= 700)
        for residual, confidence in ((0, .51), (.025, .51), (.006, .70)):
            x[-11000:] = residual
            p[-38:, 0] = confidence
            self.assertEqual(list(ends.endings(p, x)), [])

    def test_a_confident_other_voice_does_not_enable_the_weak_tail_path(self):
        p = np.zeros((353, 3))
        p[-120:-38, 0] = .92
        p[-38:, 0] = .51
        p[-20:, 1] = .91
        x = np.full(ends.WINDOW, .025)
        x[-11000:] = .006
        self.assertEqual(list(ends.endings(p, x)), [])

    def test_overlap_requires_a_sustained_drop_not_an_emphasis(self):
        p, x = scene()
        p[80:, 1] = .98
        p[-39:, 0] = .98
        x[-9600:] = .009
        self.assertEqual(list(ends.endings(p, x)), [480])
        x[-1000:] = .04
        self.assertEqual(list(ends.endings(p, x)), [])
        x[-9600:] = .009
        p[:, 1:] = 0
        self.assertEqual(list(ends.endings(p, x)), [])

    def test_transient_or_discontinuous_ends_are_not_enough(self):
        prior = {}
        for at, lag in [(2000, 650), (2080, 760), (2160, 800)]:
            prior, out = ends.confirm(prior, at, [lag])
            self.assertEqual(out, [])
        self.assertEqual(ends.confirm(prior, 2240, [900])[1], [900])
        self.assertEqual(ends.confirm(prior, 2240, [400])[1], [])
        self.assertEqual(ends.confirm(prior, 2240, []), ({}, []))

    def test_single_voice_span_cannot_cross_a_switch_or_an_overlap(self):
        p = np.zeros((353, 3))
        p[:, 1] = .94
        # Brief loss of confidence, with no competing voice.
        p[-120:-96, 1] = .5
        self.assertGreaterEqual(ends.single_voice_ms(p), 4000)
        self.assertEqual(ends.single_voice_ms(p), ends.single_voice_ms(p[:, [2, 0, 1]]))
        p[-84:-60, 2] = .84
        self.assertEqual(ends.single_voice_ms(p), round(60 * ends.FRAME_MS))
        p[-84:-60, 1] = 0
        self.assertEqual(ends.single_voice_ms(p), round(60 * ends.FRAME_MS))
        p[-84:-60, 2] = 0
        self.assertEqual(ends.single_voice_ms(p), round(60 * ends.FRAME_MS))
        p[-36:] = 0
        self.assertEqual(ends.single_voice_ms(p), 0)

    def test_worker_reports_only_time_on_silence_without_inference(self):
        source = io.BytesIO(bytes(ends.STEP * 2 * 30 + 15))
        result = io.StringIO()
        ends.stream(None, source, result)
        self.assertEqual([json.loads(row) for row in result.getvalue().splitlines()],
                         [[80 * i, []] for i in range(1, 31)])

    def test_worker_projects_the_joint_class_without_leaking_a_channel(self):
        class Net:
            def run(self, _, feed):
                # A joint class for 87 frames, then the first speaker alone.
                c = np.ones(353, dtype=int)
                if feed['x'][0, 0, 3 * ends.STEP] > 0:
                    # Four observations of the very same overlap as it
                    # moves back 80 ms in the analysis window each time.
                    shift = round(np.argmax(feed['x'][0, 0] > 0) / 270)
                    c[-140+shift:-53+shift] = 4
                values = np.full((1, 353, 7), -100.)
                values[0, np.arange(353), c] = 0
                return [values]

        lag = round(53 * ends.FRAME_MS + 28)
        source = np.full(ends.WINDOW, 650, dtype='<i2')
        source[-lag*16-12800:-lag*16] = 2800
        result = io.StringIO()
        ends.stream(Net(), io.BytesIO(source.tobytes()), result)
        rows = [json.loads(row) for row in result.getvalue().splitlines()]
        self.assertEqual(len(rows), 75)
        self.assertFalse(any(row[1] for row in rows[:-1]))
        self.assertTrue(any(len(r) == 3 and 0 < r[2] <= r[0] for r in rows[:-1]))
        self.assertEqual(rows[-1][:2], [6000, [[lag, round(139 * ends.FRAME_MS + 28)]]])
        self.assertLess(rows[-1][2], 1000)

    def test_anonymous_interval_needs_one_continuous_neighbour(self):
        p = np.zeros((353, 3))
        p[:, 0] = .98
        p[-118:-37, 1] = .92
        lag = round(37 * ends.FRAME_MS + 28)
        start = round(117 * ends.FRAME_MS + 28)
        self.assertEqual(ends.overlapping_start(p, lag), start)
        self.assertEqual(ends.overlapping_start(p[:, [2, 0, 1]], lag), start)
        self.assertIsNone(ends.overlapping_start(p, lag + 220))
        p[:, 2] = .92
        self.assertIsNone(ends.overlapping_start(p, lag))
        p[:, 2] = 0
        p[-20:, 0] = 0
        self.assertIsNone(ends.overlapping_start(p, lag))
        p[:, 0] = 0
        self.assertIsNone(ends.overlapping_start(p, lag))

    def test_floor_requires_recent_speech_and_a_sustained_fade(self):
        p = np.zeros((353, 3))
        p[-85:-16, 0] = 1
        x = np.full(ends.WINDOW, .05)
        self.assertFalse(ends.at_floor(p, x))
        p[-80:-45, 1] = .9
        x[-12*320:] = .001
        self.assertFalse(ends.at_floor(p, x))
        x[-16*320:] = .001
        self.assertTrue(ends.at_floor(p, x))
        self.assertTrue(ends.at_floor(p[:, [1, 2, 0]], x))
        lone = p.copy()
        lone[:, 1:] = 0
        self.assertFalse(ends.at_floor(lone, x))
        self.assertFalse(ends.at_floor(p * 0, x))
        p[-20:, 1] = .85
        self.assertFalse(ends.at_floor(p, x))
        p[-20:, 1] = 0
        x[-320:] = .06
        self.assertFalse(ends.at_floor(p, x))

    def test_unknown_weights_never_run(self):
        with self.assertRaises(ValueError):
            ends.load(__file__)


if __name__ == "__main__":
    unittest.main()
