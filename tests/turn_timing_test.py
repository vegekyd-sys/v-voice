from pathlib import Path
import runpy
import unittest


summarize = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/candidate/turn-timing.py'))['summarize']


class TurnTimingTest(unittest.TestCase):
    def test_counts_only_fresh_responses_on_closed_calls_without_returning_words_or_ids(self):
        def event(at, kind, **fields):
            return dict(voiceSessionId='SECRET', at=at, type=kind, **fields)
        def final(at, **flags):
            return event(at, 'transcript', role='user', final=True, text='SECRET', **flags)
        def packet(at, rid):
            return event(at, 'audio.delivery', phase='first', responseId=rid)
        records = [
            event(0, 'call.created', provider='ultra'),
            packet(50, 'a'), final(100), packet(130, 'a'), final(180), packet(900, 'b'),
            final(960, playbackEcho=True), packet(990, 'c'), final(1100, wordless=True),
            event(1150, 'client.playback-state', speaking=True), final(1200), packet(1960, 'd'),
            event(2000, 'floor.judged', outcome='cut', ms=105, heard='SECRET'),
            event(3000, 'client.playback-stats', stats={'burstStarts': 2, 'burstUnderflows': 1, 'underflows': 1}),
            event(5000, 'client.playback-stats', stats={'burstStarts': 2, 'burstUnderflows': 1, 'underflows': 0}),
            event(5200, 'call.provider-status', stage='ultra-held-withdrawn', tailOverlap=True, piecesPrepared=2),
            event(5250, 'call.provider-status', stage='ultra-turn', finalToFirstPcmMs=800),
            event(5300, 'call.provider-status', stage='ultra-input', asrTailMs=900),
            event(5320, 'call.provider-status', stage='ultra-turn', finalToFirstPcmMs=700,
                  inputEndToFirstAudioMs=1000, tailOverlap=True),
            event(5400, 'call.closed'),
        ]
        self.assertEqual(dict(summarize(records[:-1]))['ultra']['closed'], 0)
        result = dict(summarize(records))['ultra']
        self.assertNotIn('SECRET', str(result))
        self.assertEqual(result['finals'], 3)
        self.assertEqual(result['finalToNextFirst'], {'n': 1, 'p50Ms': 720, 'p90Ms': 720})
        self.assertEqual(result['whilePlaying']['p50Ms'], 760)
        self.assertEqual(result['outcomes'], {'cut': 1})
        self.assertEqual(result['burstStarts'], 2)
        self.assertEqual(result['observedDry'], 1)
        self.assertEqual(result['finalToFirstPcm'], {'n': 2, 'p50Ms': 700, 'p90Ms': 800})
        self.assertEqual(result['inputEndToFirstAudioEstimate'], {'n': 1, 'p50Ms': 1000, 'p90Ms': 1000})
        self.assertEqual(result['tailPcm']['n'], 1)
        self.assertEqual(result['tailWithdrawals'], 1)
        self.assertEqual(result['heldPieces'], 2)
