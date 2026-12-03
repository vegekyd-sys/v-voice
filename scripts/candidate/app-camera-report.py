#!/usr/bin/env python3
"""Aggregate synthetic App camera receipts without exporting unrelated call events."""
import json
from pathlib import Path
import statistics
import sys

root = Path(sys.argv[1])
evaluation = root/"eval/camera-p0p1"
runs = []
for file in sorted(evaluation.glob("*/*.json")):
    data = json.loads(file.read_text())
    if "camera" in data:
        runs.append((file, data))

folders = {
    "main": root.parent/"app-web-parity-20261203"/"transcripts",
    "previous": root/"transcripts",
    "paced": root/"transcripts",
}
index = {d["camera"]["reservation"]: (file, d) for file, d in runs if d["camera"]}
events = {ident: [] for ident in index}
for folder in set(folders.values()):
    for path in sorted(folder.glob("*.jsonl"))[-3:]:
        for line, raw in enumerate(path.open(), 1):
            event = json.loads(raw)
            ident = event.get("voiceSessionId")
            if ident not in index:
                continue
            file, run = index[ident]
            if event["type"] in ("call.camera-frame", "call.uplink-lag", "call.proactive", "transcript", "call.closed"):
                if event["type"] == "transcript" and (event.get("role") != "assistant" or not event.get("final")):
                    continue
                events[ident].append({**event, "line": line, "file": str(path), "caseAtMs": event["at"]-run["startedWall"]})
            elif event.get("stage")=="visual-caption-only":
                events[ident].append({"type":"visual-caption-only","caseAtMs":event["at"]-run["startedWall"]})

def med(values):
    return round(statistics.median(values), 1) if values else None

report = {}
for file, run in runs:
    base = {"model": run["model"], "kbps": run["kbps"], "source": str(file), "build": run.get("buildCommit")}
    cam = run["camera"]
    if not cam:
        report[file.stem] = {**base, "admitted": False, "failures": [e for e in run["log"] if e["type"] in ("dial.error", "error")]}
        continue
    log = run["log"]
    start = next(e["at"] for e in log if e["type"]=="stress.start")
    stop = next(e["at"] for e in log if e["type"]=="stress.end")
    seconds = (stop-start)/1000
    shaped = cam["stressWire"]["perSecond"][:int(seconds)]
    http = [row["http"] if row else 0 for row in shaped]
    relay = [row["relay"] if row else 0 for row in shaped]
    wire = [a+b for a,b in zip(relay,http)]
    requests = [x for x in cam["uploads"] if x["phase"]=="P0" and x["at"] < stop]
    rows = events[cam["reservation"]]
    sent = [e for e in rows if e["type"]=="call.camera-frame" and e["phase"]=="sent" and start<=e["caseAtMs"]<stop]
    ages = [e["ageMs"] for e in sent if "ageMs" in e]
    first_audio = {e["id"]:e["playAt"] for e in log if e["type"]=="audio.first"}
    native_audio = {row.get("responseId") for row in rows if row["type"]=="transcript"}
    unpaired_audio = sorted(at for ident,at in first_audio.items() if ident not in native_audio)
    gestures = [e for e in log if e["type"] in ("gesture","gesture.hold")]
    spoken = []
    if gestures:
        for row in rows:
            if row["type"] != "transcript" or row["caseAtMs"] < gestures[0]["at"]:
                continue
            audio_at=first_audio.get(row.get("responseId"))
            fallback=audio_at is None and any(e["type"]=="visual-caption-only" and 0<=e["caseAtMs"]-row["caseAtMs"]<=25 for e in rows)
            if fallback:
                audio_at=next((at for at in unpaired_audio if 0<=at-row["caseAtMs"]<=3000),None)
                if audio_at is not None:
                    unpaired_audio.remove(audio_at)
            spoken.append({"text": row.get("text"), "firstAudioMs": audio_at, "finalMs": row["caseAtMs"],"voiceFallback":fallback,
                           "source": row.get("source"), "line": row["line"], "file": row["file"]})
    report[file.stem] = {
        **base, "admitted": True, "seconds": seconds, "proactive": cam["proactive"],
        "mic": {**cam["stressMic"], "maxRelayQueueMs": cam["stressWire"]["maxRelayQueueMs"], "wireBps": round(sum(relay)/max(1,len(relay)))},
        "wire": {"httpBps": round(sum(http)/max(1,len(http))), "meanBps": round(sum(wire)/max(1,len(wire))), "maxBps": max(wire, default=0)},
        "camera": {
            "framesPerSecond": round(len(requests)/max(1,seconds), 3), "attempts": len(requests), "accepted": sum(x["result"]==200 for x in requests),
            "medianJpegBytes": med([x["bytes"] for x in requests]), "maximumJpegBytes": max((x["bytes"] for x in requests),default=0),
            "medianUploadMs": med([x["tookMs"] for x in requests]),
            "maxUploadMs": max((x["tookMs"] for x in requests), default=0), "upstreamFrames": len(sent),
            "ageMedianMs": med(ages), "ageMaxMs": max(ages) if ages else None,
            "ageReceipts": [{"ageMs":e["ageMs"],"file":e["file"],"line":e["line"]} for e in sent if "ageMs" in e],
        },
        "gestures": gestures, "answers": spoken, "clip": cam.get("gestureClip"),
        "lagReceipts": [e for e in rows if e["type"]=="call.uplink-lag"],
    }

output=evaluation/"metrics.json"
output.write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n")
output.chmod(0o600)
for name, row in report.items():
    if not row["admitted"]:
        print(name, "admission failed")
        continue
    print(name, json.dumps({"seconds":row["seconds"],"proactive":row["proactive"],"mic":row["mic"],"wire":row["wire"],
        "camera":{k:v for k,v in row["camera"].items() if k!="ageReceipts"},"gestureReplies":len(row["answers"])},ensure_ascii=False))
