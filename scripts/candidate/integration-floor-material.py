#!/usr/bin/env python3
"""Generate invented mono caller and lower-level bystander clips."""
import array
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile

target = Path(sys.argv[1])
target.mkdir(parents=True, exist_ok=True)
phrases = {
    'floor-long': '给我口头聊十几秒。讲讲海水为什么有盐，至少说四个原因，直接说，不用做板书。',
    'floor-stop': '停一下。',
    'floor-quick': '打住。',
    'floor-listen': '听一下。',
    'floor-command1': '打住。',
    'floor-command2': '停一下。',
    'floor-command3': 'Hold on!',
    'floor-command4': 'Stop!',
    'floor-command5': 'Arrête !',
    'floor-stop1': '喂，停一下。',
    'floor-stop2': '微，先停。',
    'floor-stop3': '先停一下。',
    'floor-stop4': '微，别说了。',
    'floor-stop5': '别讲了。',
    'floor-aside1': '阿明，昨天的车票还在书包里。',
    'floor-aside2': '小杨，咱们周六去逛菜市场吧。',
    'floor-aside3': '丽丽，你的包裹放在我家门口了。',
    'floor-aside4': '阿文，我买了两盒草莓，回来分一盒给你。',
    'floor-aside5': '小林，今天这趟地铁比昨天早到了。',
}
def rms(pcm):
    # Drop quiet windows so different phrase lengths and pauses do not set the level.
    powers = sorted(sum(x*x for x in pcm[i:i+480])/480 for i in range(0,len(pcm)-479,480))
    voiced = powers[len(powers)//2:]
    return math.sqrt(sum(voiced)/len(voiced))

metadata = {}
with tempfile.TemporaryDirectory() as temp:
    for name, phrase in phrases.items():
        aside = 'aside' in name
        voice = {'floor-command3':'Samantha','floor-command4':'Samantha','floor-command5':'Thomas'}.get(name,
                 'Meijia' if aside else 'Tingting')
        wave = Path(temp)/'synthetic.aiff'
        subprocess.run(['say','-v',voice,'-r','185','-o',str(wave),phrase],check=True)
        raw = subprocess.check_output(['ffmpeg','-loglevel','error','-i',str(wave),'-af',
            'silenceremove=start_periods=1:start_threshold=-46dB','-ac','1','-ar','24000','-f','s16le','-'])
        pcm = array.array('h',raw)
        db = -28 if aside else -20
        scale = min(32767/max(abs(x) for x in pcm),32768*10**(db/20)/rms(pcm))
        pcm = array.array('h',(round(x*scale) for x in pcm))
        (target/(name+'.pcm')).write_bytes(pcm.tobytes())
        metadata[name] = {'text':phrase,'voice':voice,'speechRmsDbfs':round(20*math.log10(rms(pcm)/32768),2),'ms':round(len(pcm)/24)}
(target/'floor-material.json').write_text(json.dumps(metadata,ensure_ascii=False,indent=2)+'\n')
