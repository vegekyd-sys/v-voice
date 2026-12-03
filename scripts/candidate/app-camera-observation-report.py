#!/usr/bin/env python3
"""Score synthetic candidate camera calls and save model usage receipts with source locations."""
import json
from pathlib import Path
import re
import statistics
import sys

root = Path(sys.argv[1])
out = root / 'eval/camera-p1p3'
readings = {c: v for v, c in enumerate('零一二三四五六七八九')}
readings.update({str(v): v for v in range(10)})
readings['两'] = 2

def numeral(text):
    text = text.strip(' \t\n。，！!；;,.？?')
    if text in readings:
        return readings[text]
    counts = re.findall(r'([0-9零一二三四五六七八九两])\s*根', text)
    return readings[counts[0]] if len(counts) == 1 else None

runs = {}
for path in sorted(out.glob('*.json')):
    data = json.loads(path.read_text())
    if not isinstance(data,dict) or not (data.get('camera') and any(e['type']=='gesture' for e in data['log'])):
        continue
    runs[data['camera']['reservation']] = (path,data)

events = {key:[] for key in runs}
for path in sorted((root/'transcripts').glob('*.jsonl'))[-3:]:
    for n, line in enumerate(path.open(), 1):
        event = json.loads(line)
        identifier=event.get('voiceSessionId')
        if identifier not in events:
            continue
        typ=event['type']
        final_caption=typ=='transcript' and event.get('role')=='assistant' and event.get('final')
        caption_fallback=typ=='call.provider-status' and event.get('stage')=='visual-caption-only'
        if typ in ('call.camera-observation','call.camera-frame','call.closed') or final_caption or caption_fallback:
            events[identifier].append({**event, 'file':str(path),'line':n,'relativeMs':event['at']-runs[identifier][1]['startedWall']})

report={}
for identifier,(path,run) in runs.items():
    log=run['log']
    gestures={e['hand']:e['at'] for e in log if e['type']=='gesture'}
    first=min(gestures.values())
    cleared=next((e['at'] for e in log if e['type']=='proactive.off' and e['disabled']),None)
    audio={e['id']:e['playAt'] for e in log if e['type']=='audio.first' and e['at']>=first}
    used=set()
    direct_ids={e.get('responseId') for e in events[identifier] if e['type']=='transcript'}
    fallback_markers=[e['relativeMs'] for e in events[identifier] if e.get('stage')=='visual-caption-only']
    answers=[]
    receipts=[]
    for event in events[identifier]:
        if event['type']=='call.camera-observation':
            receipts.append({k:event[k] for k in ('phase','action','grounded','elapsedMs','inputTokens','outputTokens','costNanoUsd','frameAgeMs','sequence','spoken','reason','file','line','relativeMs') if k in event})
        if event['type']!='transcript' or event['relativeMs']<first:
            continue
        response=event.get('responseId')
        played=audio.get(response)
        fallback=played is None and any(0<=at-event['relativeMs']<=25 for at in fallback_markers)
        if fallback:
            # The audible readback has a fresh response ID and suppresses its duplicate caption.
            response=min((key for key,at in audio.items() if key not in direct_ids and key not in used and 0<=at-event['relativeMs']<=3000),
                key=audio.get,default=None)
            played=audio.get(response)
        elif played is None and run['model']=='seedrealtime' and event.get('source')=='camera-observation':
            match=min((e for e in log if e['type']=='audio.first' and e['id'] not in used and e['at']>=first and -250<=e['at']-event['relativeMs']<=50),
                key=lambda e:abs(e['at']-event['relativeMs']),default=None)
            response=match and match['id']
            played=match and match['playAt']
        if response is not None:
            used.add(response)
        answers.append({'text':event['text'],'number':numeral(event['text']),'audioMs':played,'captionMs':event['relativeMs'],'source':event.get('source'),
                        'file':event['file'],'line':event['line'],'voiceFallback':fallback})
    poses={}
    duplicates=0
    wrong=0
    for reply in sorted([a for a in answers if a['audioMs'] is not None],key=lambda a:a['audioMs']):
        number=reply['number']
        if cleared is not None and reply['audioMs']>=cleared:
            reply['result']='off'
        elif number in poses:
            duplicates+=1
            reply['result']='duplicate'
        elif number not in gestures or not(0<=reply['audioMs']-gestures[number]<=3800):
            wrong+=1
            reply['result']='different'
        else:
            reply['result']='correct'
            poses[number]=reply['audioMs']-gestures[number]
    look=[r for r in receipts if r['phase']=='look']
    spend=[r['costNanoUsd'] for r in look if 'costNanoUsd' in r]
    elapsed=[r['elapsedMs'] for r in look if 'elapsedMs' in r]
    max_queue=run['camera']['stressWire']['maxRelayQueueMs']
    report[path.stem]={'path':str(path),'build':run['buildCommit'],'armed':any(e['phase']=='armed' for e in receipts),
        'correct':len(poses),'total':len(gestures),'latenciesMs':[poses.get(pose) for pose in gestures],
        'medianMs':statistics.median(poses.values()) if poses else None,'duplicates':duplicates,'otherSpoken':wrong,
        'switchOff':cleared is not None,'offChanges':sum(e['type']=='gesture.off' for e in log),
        'offAudioStarts':sum(cleared is not None and at>=cleared for at in audio.values()),
        'lookCalls':len(look),'inferenceMs':elapsed,'inferenceNanoUsd':spend,
        'maxPerMinuteUsd':sum(spend)/len(spend)*40/1e9 if spend else None,
        'uplinkMaxMs':max_queue,'receipts':receipts,'answers':answers}
file=out/'observation-metrics.json'
file.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
file.chmod(0o600)
for name,result in report.items():
    print(name, {k:v for k,v in result.items() if k not in ('path','receipts','answers')})
