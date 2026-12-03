#!/usr/bin/env python3
"""Make the made-up material for the 主动说话 digit evals (proactive-digits-eval.cjs, proactive-probe.mjs).

  python3 scripts/candidate/proactive-digits-material.py <out dir>

Draws an invented room (empty.jpg) and the same room with a hand-held card showing 1..9 (digitN.jpg),
640x480 JPEG; and says the rule "接下来你读出画面上的数字" with macOS `say` (Tingting), as 16 kHz and
24 kHz PCM16 mono (rule16.pcm for the raw probe, rule24.pcm for the page). Needs Pillow and ffmpeg.
"""
import pathlib, random, subprocess, sys, time
from PIL import Image, ImageDraw, ImageFilter, ImageFont

out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
font = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial Bold.ttf', 260)

def scene(digit=None, seed=0):
    rnd = random.Random(seed)
    im = Image.new('RGB', (640, 480), (rnd.randint(150, 175), rnd.randint(140, 160), rnd.randint(120, 140)))
    draw = ImageDraw.Draw(im)
    draw.rectangle((0, 330, 640, 480), fill=(110, 85, 60)); draw.rectangle((470, 60, 600, 300), fill=(70, 90, 120))
    draw.ellipse((40, 40, 120, 120), fill=(230, 220, 180))
    if digit is not None:
        card = Image.new('RGBA', (280, 340), (250, 250, 245, 255)); cd = ImageDraw.Draw(card)
        cd.rectangle((0, 0, 279, 339), outline=(40, 40, 40, 255), width=6)
        cd.text((140, 170), str(digit), font=font, fill=(20, 20, 20, 255), anchor='mm')
        card = card.rotate(rnd.uniform(-8, 8), expand=True, resample=Image.BICUBIC)
        im.paste(card, (180 + rnd.randint(-30, 30), 60 + rnd.randint(-20, 20)), card)
        draw.ellipse((270, 380, 370, 470), fill=(205, 160, 130))  # the hand holding it
    return im.filter(ImageFilter.GaussianBlur(0.6))

scene(None, 0).save(out / 'empty.jpg', quality=80)
for d in range(1, 10): scene(d, d).save(out / f'digit{d}.jpg', quality=80)

# `say` can hang after it has written the file: give it a while, then stop it.
wav = out / 'rule16.wav'
p = subprocess.Popen(['say', '-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', str(wav), '接下来你读出画面上的数字'])
for _ in range(50):
    if p.poll() is not None: break
    time.sleep(0.5)
else: p.kill()
for rate in (16000, 24000):
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', str(wav), '-ar', str(rate), '-ac', '1', '-f', 's16le', str(out / f'rule{rate // 1000}.pcm')], check=True)
print(sorted(p.name for p in out.iterdir()))
