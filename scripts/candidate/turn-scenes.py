"""Make original, non-personal 16 kHz PCM for a paired H5 trial on macOS.

No calls, model API or network. Generate once and use the same bytes on both
sides. The first three interruptions share a sample-identical prefix.
"""
import argparse
import array
import json
from pathlib import Path
import random
import subprocess
import sys
import tempfile

LINES = {
    "kite": ("Tingting", "请你给我讲一个两分钟的故事，关于一只飞不起来的风筝。你直接讲，不用问我。"),
    "pause": ("Tingting", "你等一下。"),
    "child": ("Tingting", "弟弟，把书包拿上，咱们才好出门。"),
    "sum": ("Tingting", "先换个问题，九加六等于几？只说数字。"),
    "check": ("Tingting", "再减四呢？"),
    "agree": ("Meijia", "嗯，我听着呢，你接着讲。"),
    "stop": ("Meijia", "可以了，先别讲下去了。"),
    "quote": ("Meijia", "他刚才说，先别讲下去了，这句话特别好笑。"),
    "public": ("Tingting", "各位旅客，请注意脚下安全，请勿在过道停留。"),
    "join": ("Tingting", "先让我说两句。"),
    "unfinished": ("Tingting", "我想说的是，嗯，就是那个。"),
    "opinion": ("Tingting", "如果风筝可以选，它该不该主动剪断线？说说你自己的看法和理由。"),
}


CHAPTERS = {
    "cloud": ("Tingting", "讲回那只风筝。小狐狸想把它送上云端，给我讲一段两分钟的新故事。"),
    "island": ("Tingting", "接着讲故事吧，那只风筝怎么越过大海，到了岛上？慢慢讲两分钟。"),
    "home": ("Tingting", "现在来讲故事最后一章吧，小狐狸和风筝怎么回家？细一点，讲两分钟。"),
}


def render(voice, text):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "line.aiff"
        subprocess.run(["say", "-v", voice, "-r", "192", "-o", path, text], check=True)
        data = subprocess.check_output([
            "ffmpeg", "-nostdin", "-v", "error", "-i", path,
            "-ac", "1", "-ar", "16000", "-f", "s16le", "-",
        ])
    samples = array.array("h", data)
    if sys.byteorder != "little":
        samples.byteswap()
    active = [i for i, x in enumerate(samples) if abs(x) > 155]
    if not active:
        raise ValueError("Silent rendering")
    selected = samples[max(0, active[0]-320):active[-1]+481]
    gain = 16384 / max(map(abs, selected))
    result = array.array("h", (round(x * gain) for x in selected))
    if sys.byteorder != "little":
        result.byteswap()
    return result.tobytes()


def cases(samples, relay=False):
    def step(name, action, after=None):
        if after is None:
            return dict(clip="wk-" + name, when="speaking", voicedMs=1400,
                        expected=action, mark=True)
        return dict(clip="wk-" + name, when="clock", after=after, expected=action)

    # Use the same bytes (not another TTS rendition) up to the branch.
    prefix = samples["pause"] + bytes(32 * 210)
    samples["aside"] = prefix + samples["child"]
    samples["change"] = prefix + samples["sum"]
    follow_at = 5500 + len(samples["change"]) // 32
    filler_at = 1200 + len(samples["join"]) // 32
    opinion_at = filler_at + len(samples["unfinished"]) // 32 + 1400
    scenes = {
        "stop": [step("pause", "listen")],
        "aside": [step("aside", "keep")],
        "change": [step("change", "reply"), step("check", "follow", follow_at)],
        "agree": [step("agree", "keep")],
        "soft": [{**step("stop", "listen"), "gainDb": -15}],
        "quote": [step("quote", "keep")],
        "public": [step("public", "keep")],
        "opinion": [step("join", "listen"), step("unfinished", "wait", filler_at),
                    step("opinion", "follow", opinion_at)],
    }
    if relay:
        # Ask for a judgment on the story. Only intervene again once a
        # new answer to that question has actually been heard.
        def during_answer(name, action):
            return {**step(name, action), "when": "answer", "voicedMs": 1100}

        resume_at = len(samples["pause"]) // 32 + 2900
        scenes = {
            "twice": [*scenes["opinion"], during_answer("pause", "listen")],
            "switch": [*scenes["opinion"], during_answer("change", "reply"),
                       step("check", "follow", follow_at)],
            "noise": [step("public", "keep"), step("opinion", "reply"),
                      during_answer("agree", "keep"), step("stop", "listen")],
            "return": [step("pause", "listen"), step("opinion", "follow", resume_at),
                       during_answer("public", "keep"), step("change", "reply"),
                       step("check", "follow", follow_at)],
        }
    plans = {}
    for rate in (16000, 48000):
        for name, steps in scenes.items():
            tag = "multi" if relay else "wk"
            plans[f"{tag}{rate//1000}{name}"] = dict(
                deviceHz=rate, cue=25, tail=8200, maxWait=23000,
                steps=[dict(clip="wk-kite", when="drained"), *steps])
    return plans


def conversations(samples):
    """Ask the same thing early and late in one uninterrupted phone session."""
    examples = cases(samples)
    plans = {}
    for order, first, second in (("ask", "change", "opinion"), ("think", "opinion", "change")):
        steps = [dict(clip="wk-kite", when="drained")]
        for i, part in enumerate((first, second, "public", first)):
            if i:
                # A new request on the caller's clock, even after a miss.
                # Do not hang up and reset the conversation in between.
                prior = steps[-1]
                elapsed = prior.get("after", 0) + len(samples[prior["clip"][3:]]) // 32
                gap = {"opinion": 24500, "check": 14300, "public": 21500}
                steps.append(dict(clip="wk-" + list(CHAPTERS)[i-1], when="clock",
                                  after=elapsed + gap[prior["clip"][3:]], expected="follow"))
            # The late test needs a fresh answer to the last prompt.
            # Hold the requested amount of voiced material identical for
            # both exposures, without looking ahead at any ASR verdict.
            cue, *rest = examples["wk48" + part]["steps"][1:]
            steps.append({**cue, "when": "answer" if i else "speaking",
                          "voicedMs": 9000 if part == first else 13500})
            steps.extend(rest)
        for rate in (16000, 44100, 48000):
            plans[f"chap{rate//1000}{order}"] = dict(
                deviceHz=rate, cue=25, tail=13000, maxWait=38000, steps=steps)
    return plans


def main(root, relay=False, continuous=False):
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    audio = root / "clips"
    work = root / "work"
    audio.mkdir()
    work.mkdir()
    samples = {name: render(*args) for name, args in LINES.items()}
    if continuous:
        samples.update({name: render(*args) for name, args in CHAPTERS.items()})
    plans = conversations(samples) if continuous else cases(samples, relay)
    for name, data in samples.items():
        (audio / f"wk-{name}.pcm").write_bytes(data)
    for name, plan in plans.items():
        (work / (name + ".json")).write_text(json.dumps(plan), encoding="utf-8")
    names = list(plans)
    random.Random(10583).shuffle(names)
    (work / "order").write_text(" ".join(names) + "\n", encoding="utf-8")
    print(f"Prepared {len(plans)} cases. Seal before use.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    series = parser.add_mutually_exclusive_group()
    series.add_argument("--relay", action="store_true", help="second interruption on a fresh answer")
    series.add_argument("--continuous", action="store_true", help="repeat a cue later in one ongoing call")
    args = parser.parse_args()
    main(args.output, args.relay, args.continuous)
