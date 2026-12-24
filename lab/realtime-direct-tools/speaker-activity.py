"""Call-local mono speech separation for a 16 kHz Voice microphone.

Inference adapter for the Scicom-intl/voice-isolator-cpu agent graphs.
Only the parent process supplies samples. No files are written. Nothing
survives the call. The model has no access to the transcript or tools.
"""
import hashlib
import json
import struct
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort

# Pin the complete bundle. Do not install packages, load Python from the
# model repository or contact a model service while someone is calling.
FILES = {
    'config.json': 'f96cb89f4a5cc6fae71086774de9bcf9181d1aa60fa8decb2f14dd835cf0a64b',
    'enroll.onnx': '221dfa6d435d7ec996013a5f3110c6c8e9f59e02bbb7d6831331b36c4ded6029',
    'step.onnx': '1ab285412b797a2420f2cc9214682f2f12100eb4d272eb6c10dd6640f573f38c',
}
HOP = 160  # 10 ms, 50% overlap
TAPER = np.sin(np.arange(320) * np.pi / 320).astype('f')
STEP = 6 * HOP


def verified(root, name):
    with (root / name).open('rb') as stream:
        data = stream.read(90_000_000)
    if hashlib.sha256(data).hexdigest() != FILES[name]:
        raise ValueError('Unexpected separation model')
    return data


def session(root, name):
    opt = ort.SessionOptions()
    opt.intra_op_num_threads = opt.inter_op_num_threads = 1
    opt.add_session_config_entry('session.intra_op.allow_spinning', '0')
    return ort.InferenceSession(verified(root, name), opt, providers=['CPUExecutionProvider'])


def spectrum(pcm):
    frames = np.lib.stride_tricks.sliding_window_view(pcm, 320)[::HOP]
    return np.fft.rfft(frames * TAPER).astype('complex64')


def enrollment(root, reference):
    padded = np.pad(reference, (HOP, HOP + (-len(reference) % HOP)))
    energy = np.log(np.abs(spectrum(padded))**2 + 1e-8).astype('f')
    mask = np.zeros((1, len(energy)), 'f')
    mask[0, :len(reference) // HOP] = 1
    voice = session(root, 'enroll.onnx').run(None, {'logpow': energy[None], 'mask': mask})[0]
    if not np.isfinite(voice).all() or not np.any(voice):
        raise ValueError('Invalid reference')
    return voice


class Isolate:
    def __init__(self, root, reference):
        cfg = json.loads(verified(root, 'config.json'))
        self.voice = enrollment(root, reference)
        self.step = session(root, 'step.onnx')
        self.delay = np.zeros(HOP, 'f')
        self.tail = np.zeros(HOP, 'f')
        self.pos = 0
        self.memory = cfg['window'] - 1
        self.phase = np.power(float(cfg['rope_base']), -np.arange(0, cfg['head_dim'], 2) / cfg['head_dim'])
        self.slot = np.full(self.memory, -1, dtype=np.int64)
        self.keys = [s['name'] for s in cfg['states']]
        self.cache = {s['name']: np.zeros(s['shape'], 'f') for s in cfg['states']}
        self.layers = cfg['layers']
        for i in range(self.layers):
            for prefix in 'kv':
                self.cache[prefix + str(i)] = np.zeros((1, cfg['heads'], self.memory, cfg['head_dim']), 'f')

    def push(self, frame):
        # The attention cache wraps in place. Keep positions absolute
        # so a long call never presents an old slot as a future frame.
        ticks = np.arange(self.pos, self.pos + len(frame) // HOP)
        phases = (ticks[:, None] * self.phase) % (2 * np.pi)
        ages = ticks[:, None] - self.slot[None]
        allowed = np.column_stack(((self.slot >= 0) & (ages <= self.memory), ticks[:, None] >= ticks))
        x = spectrum(np.concatenate([self.delay, frame]))
        self.delay = frame[-HOP:].copy()
        controls = dict(re=x.real[None], im=x.imag[None], emb=self.voice,
                        cos=np.cos(phases).astype('f'), sin=np.sin(phases).astype('f'),
                        bias=np.where(allowed, 0, -1e9).astype('f')[None, None])
        re, im, k, v, *rest = self.step.run(None, {**controls, **self.cache})
        self.pos += len(ticks)
        index = ticks % self.memory
        self.slot[index] = ticks
        for prefix, tensor in [('k', k), ('v', v)]:
            for i in range(self.layers):
                self.cache[prefix + str(i)][:, :, index] = tensor[i]
        for key, value in zip(self.keys, rest):
            self.cache[key] = value

        # Overlap-add. The first hop precedes this block by 10 ms.
        frames = np.fft.irfft(re[0] + 1j * im[0]).astype('f') * TAPER
        first, second = np.split(frames, 2, axis=1)
        first[0] += self.tail
        first[1:] += second[:-1]
        self.tail = second[-1].copy()
        probability = 1 / (1 + np.exp(-np.clip(rest[-1][0], -40, 40)))
        if not np.isfinite(first).all() or not np.isfinite(probability).all():
            raise ValueError('Invalid output')
        # No additional gate. Keep even quiet words in the extracted voice.
        return first.reshape(-1), float(probability.mean())


def samples(data):
    return np.frombuffer(data, dtype='<i2').astype('f') / 32768


def serve(root, source, sink):
    size, = struct.unpack('<I', source.read(4))
    if size % 2 or not 64000 <= size <= 384000:
        raise ValueError('Invalid reference size')
    data = source.read(size)
    if len(data) != size:
        return
    stream = Isolate(root, samples(data))
    del data
    sink.write(b'OK')
    while (data := source.read(STEP * 2)):
        if len(data) != STEP * 2:
            break
        out, probability = stream.push(samples(data))
        pcm = np.clip(np.rint(out * 32768), -32768, 32767).astype('<i2')
        sink.write(struct.pack('<f', probability) + pcm.tobytes())


if __name__ == '__main__':
    serve(Path(sys.argv[1]), sys.stdin.buffer, sys.stdout.buffer)
