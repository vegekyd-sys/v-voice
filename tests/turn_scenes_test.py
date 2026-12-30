import importlib.util
from pathlib import Path
import unittest


def load():
    file = Path(__file__).resolve().parents[1] / "scripts/candidate/turn-scenes.py"
    spec = importlib.util.spec_from_file_location("scenes", file)
    scenes = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(scenes)
    return scenes


class TestScenes(unittest.TestCase):
    def test_prefixes_rates_and_turn_expectations(self):
        module = load()
        samples = {k: bytes([n, n]) * 16000 for n, k in enumerate(module.LINES, 1)}
        cases = module.cases(samples)
        self.assertEqual(len(cases), 16)
        start = samples["pause"] + bytes(32 * 210)
        self.assertEqual(samples["aside"], start + samples["child"])
        self.assertEqual(samples["change"], start + samples["sum"])
        for tag in ("stop", "aside", "change", "opinion", "agree", "quote", "public", "soft"):
            left, right = cases["wk16" + tag], cases["wk48" + tag]
            self.assertEqual(left["deviceHz"], 16000)
            self.assertEqual(right["deviceHz"], 48000)
            self.assertEqual(left["steps"], right["steps"])
            self.assertEqual(left["steps"][1]["voicedMs"], 1400)
        self.assertEqual([step["expected"] for step in cases["wk16opinion"]["steps"][1:]],
                         ["listen", "wait", "follow"])
        self.assertEqual(cases["wk16change"]["steps"][-1]["after"], 7710)
        self.assertEqual(cases["wk48soft"]["steps"][1]["gainDb"], -15)

    def test_intervene_twice_without_restart(self):
        module = load()
        samples = {k: bytes([n, n]) * 16000 for n, k in enumerate(module.LINES, 1)}
        cases = module.cases(samples, True)
        self.assertEqual(len(cases), 8)
        for kind in ("twice", "switch", "noise", "return"):
            steps = cases["multi16" + kind]["steps"]
            self.assertEqual(steps, cases["multi48" + kind]["steps"])
            answer, = [i for i, x in enumerate(steps) if x["when"] == "answer"]
            self.assertIn(steps[answer - 1]["expected"], ("reply", "follow"))
            self.assertEqual(steps[answer]["voicedMs"], 1100)
        self.assertEqual([x.get("expected") for x in cases["multi16switch"]["steps"][1:]],
                         ["listen", "wait", "follow", "reply", "follow"])


    def test_same_request_in_the_first_and_last_chapter(self):
        module = load()
        samples = {k: bytes([n, n]) * 16000 for n, k in enumerate({**module.LINES, **module.CHAPTERS}, 1)}
        plans = module.conversations(samples)
        self.assertEqual(len(plans), 6)
        for name in ("ask", "think"):
            steps = plans["chap16" + name]["steps"]
            self.assertEqual(steps, plans["chap44" + name]["steps"])
            self.assertEqual(steps, plans["chap48" + name]["steps"])
            self.assertEqual(sum(c["when"] == "drained" for c in steps), 1)
            cues = [c for c in steps if c["when"] in ("speaking", "answer")]
            self.assertEqual(len(cues), 4)
            self.assertEqual({**cues[0], "when": "answer"}, cues[-1])
            self.assertEqual(cues[2]["expected"], "keep")
            for i, c in enumerate(steps):
                if c["when"] == "answer":
                    self.assertEqual(steps[i-1]["expected"], "follow")
                    self.assertTrue(c["mark"])


if __name__ == "__main__":
    unittest.main()
