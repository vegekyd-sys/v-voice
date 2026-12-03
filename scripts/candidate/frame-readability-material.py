#!/usr/bin/env python3
"""Made-up material for the camera-frame readability eval (frame-readability-probe.mjs, frame-readability-agent.mjs).

  python3 scripts/candidate/frame-readability-material.py <out dir>
  Env (optional): FR_BLUR=2.0 (lens blur at 1440 px)  FR_SIZES=0.006,0.008  FR_VARIANTS=web-live-640,960-q70
                  FR_MASTER=1: also the whole 1440x1920 scenes (master-*.jpg) and the room without a card (room.jpg),
                  for a camera on a page (frame-detail-eval.cjs), and the question at 24 kHz (ask24.pcm)

Draws an invented camera scene (3:4, 1440x1920, blur and sensor noise): a hand-held paper card with a
random eight-digit code and a made-up Chinese phrase, its text a given share of the frame height. Then
saves each scene the way each path in a call would deliver it (resolution and JPEG quality), with a
manifest of the truth and the bytes. Asks the question with macOS `say` (Tingting) as 16 kHz PCM16.
Needs Pillow and ffmpeg. Everything here is invented: no photo, no person, no real card.
"""
import io, json, os, pathlib, random, subprocess, sys, time
from PIL import Image, ImageDraw, ImageFilter, ImageFont

out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
W, H = 1440, 1920
LATIN = '/System/Library/Fonts/Supplemental/Arial.ttf'  # regular weight, as small print is
HAN_REGULAR = '/System/Library/Fonts/STHeiti Light.ttc'
HAN = '/System/Library/Fonts/STHeiti Medium.ttc'
PHRASES = ['蓝杯子在三层', '周四换灯泡', '左边第二把钥匙', '绿色盒子别打开', '先浇南边的花', '晚上八点开会',
           '红笔放抽屉里', '风扇调到二档', '书架最下一格', '门口那双雨鞋']
# Text height as a share of the frame height. A card held at arm's length puts small print near 1.5–2.5 %.
SIZES = [float(x) for x in os.environ.get('FR_SIZES', '0.006,0.008,0.011,0.015,0.020,0.028').split(',')]
SAMPLES = 3
# How each path delivers a frame: (name, long edge, JPEG steps). Each step is one encode at that quality.
VARIANTS = [
    ('app-live-640', 640, [80, 55]),   # App: VGA capture encoded at 0.8 on the phone, page re-encodes 640 @ 0.55
    ('web-live-640', 640, [55]),       # web page: liveFrameJpeg 640 @ 0.55 (also what tools get today)
    ('960-q70', 960, [70]),
    ('1280-q75', 1280, [75]),
    ('1600-q85', 1600, [85]),          # the shutter photo (frameJpeg) on the web
    ('app-vga-q80', 640, [80]),        # the App's own VGA frame, sent as encoded on the phone (no second encode)
    ('960-q80', 960, [80]),
]
if os.environ.get('FR_VARIANTS'): VARIANTS = [v for v in VARIANTS if v[0] in os.environ['FR_VARIANTS'].split(',')]

def scene(code, phrase, share, seed, card=True):
    rnd = random.Random(seed)
    im = Image.new('RGB', (W, H))
    base = [rnd.randint(140, 180), rnd.randint(130, 160), rnd.randint(110, 140)]
    draw = ImageDraw.Draw(im)
    for y in range(H):  # a wall going darker toward the floor
        k = 1 - 0.25 * y / H
        draw.line([(0, y), (W, y)], fill=tuple(int(c * k) for c in base))
    draw.rectangle((0, int(H * 0.72), W, H), fill=(105, 82, 60))
    # A shelf of book spines and a patterned floor: real rooms have detail, and detail is what JPEG pays for.
    x = 0
    while x < W:
        w = rnd.randint(30, 90)
        draw.rectangle((x, int(H * 0.04), x + w, int(H * 0.20)), fill=tuple(rnd.randint(40, 200) for _ in range(3)))
        for _ in range(3):
            y = rnd.randint(int(H * 0.06), int(H * 0.18)); draw.line((x + 6, y, x + w - 6, y), fill=(230, 220, 190), width=3)
        x += w + 2
    for _ in range(900):
        fx, fy = rnd.randint(0, W), rnd.randint(int(H * 0.72), H)
        draw.line((fx, fy, fx + rnd.randint(20, 160), fy + rnd.randint(-4, 4)), fill=tuple(rnd.randint(70, 140) for _ in range(3)), width=2)
    draw.rectangle((int(W * 0.80), int(H * 0.24), int(W * 0.97), int(H * 0.62)), fill=(70, 90, 120))
    # The card: paper, 62 % of the frame width.
    if not card: return finish(im)
    cw, ch = int(W * 0.62), int(H * 0.36)
    card = Image.new('RGBA', (cw, ch), (214, 210, 198, 255)); cd = ImageDraw.Draw(card)
    cd.rectangle((0, 0, cw - 1, ch - 1), outline=(60, 60, 60, 255), width=4)
    size = max(8, round(share * H / 0.72))  # Arial cap height is about 0.72 of the font size
    latin = ImageFont.truetype(LATIN, size); han = ImageFont.truetype(HAN_REGULAR, max(8, round(share * H / 0.88)))
    cd.text((cw * 0.08, ch * 0.10), '编号', font=ImageFont.truetype(HAN, round(H * 0.022)), fill=(90, 90, 90, 255))
    cd.text((cw * 0.08, ch * 0.30), ' '.join([code[:4], code[4:]]), font=latin, fill=(62, 60, 64, 255))
    cd.text((cw * 0.08, ch * 0.62), phrase, font=han, fill=(62, 60, 64, 255))
    card = card.rotate(rnd.uniform(-4, 4), expand=True, resample=Image.BICUBIC)
    im.paste(card, (int(W * 0.12) + rnd.randint(-40, 40), int(H * 0.25) + rnd.randint(-60, 60)), card)
    draw.ellipse((int(W * 0.40), int(H * 0.62), int(W * 0.58), int(H * 0.74)), fill=(205, 160, 130))  # a thumb
    return finish(im)

def finish(im):
    # The lens and the sensor: a little blur, then grain.
    im = im.filter(ImageFilter.GaussianBlur(float(os.environ.get('FR_BLUR', '2.0'))))  # focus and a little hand shake, at 1440 px
    grain = Image.merge('RGB', [Image.effect_noise((W, H), 60) for _ in range(3)])
    return Image.blend(im, grain, 0.14)

def deliver(im, edge, steps):
    scale = min(1, edge / max(im.size))
    frame = im.resize((round(im.width * scale), round(im.height * scale)), Image.BICUBIC)
    data = b''
    for q in steps:
        buf = io.BytesIO(); frame.save(buf, 'JPEG', quality=q); data = buf.getvalue()
        frame = Image.open(io.BytesIO(data)).convert('RGB')
    return data, frame.size

rnd = random.Random(20261203)
cases = []
for i, share in enumerate(SIZES):
    for sample in range(SAMPLES):
        code = ''.join(rnd.choice('0123456789') for _ in range(8))
        phrase = rnd.choice(PHRASES)
        im = scene(code, phrase, share, i * 10 + sample)
        if os.environ.get('FR_MASTER'): im.save(out / f'master-s{round(share * 1000):02d}-{sample}.jpg', quality=92)
        for name, edge, steps in VARIANTS:
            data, size = deliver(im, edge, steps)
            file = f'{name}-s{round(share * 1000):02d}-{sample}.jpg'
            (out / file).write_bytes(data)
            cases.append({'file': file, 'variant': name, 'share': share, 'textPx': round(share * size[1], 1),
                          'size': size, 'bytes': len(data), 'code': code, 'phrase': phrase})
if os.environ.get('FR_MASTER'): scene('', '', 0.01, 99, card=False).save(out / 'room.jpg', quality=92)
(out / 'manifest.json').write_text(json.dumps(cases, ensure_ascii=False, indent=1))

wav = out / 'ask16.wav'
p = subprocess.Popen(['say', '-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', str(wav),
                      '你看一下我手里卡片上的编号和下面那句话，原样读给我。看不清就直接说看不清。'])
for _ in range(50):
    if p.poll() is not None: break
    time.sleep(0.5)
else: p.kill()
for rate in (16000, 24000):
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', str(wav), '-ar', str(rate), '-ac', '1', '-f', 's16le', str(out / f'ask{rate // 1000}.pcm')], check=True)
by = {}
for c in cases: by.setdefault(c['variant'], []).append(c['bytes'])
for k, v in by.items(): print(k, 'mean KB', round(sum(v) / len(v) / 1024, 1))
