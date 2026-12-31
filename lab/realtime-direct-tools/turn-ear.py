"""Optional, call-local preview of the first second of a spoken interruption.

Fixed-size raw mic windows in, three pairs of probabilities out. No decoder, vocabulary,
transcription or persistent state. A vote cannot author a user turn.
"""
import hashlib
import struct
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort

ENCODER = 'dd784973fc9d2fabb3b800d6dcd20fc3b0ca84f8e2415afe54b032878e447f4d'
CLASSIFIER = '4e098fb5f2ad6055d1114420211e6a8bb7f8c2168d2d54c380a7fc783293d45b'
SAMPLES = 17680  # 109 log-Mel frames, three causal Zipformer chunks


def filters():
    hz = np.arange(257) * 16000 / 512
    mel = 1127 * np.log1p(hz / 700)
    bands = np.linspace(1127*np.log1p(20/700), 1127*np.log1p(7600/700), 82)
    delta = np.abs(mel[:, None] - bands[1:-1]) / (bands[1] - bands[0])
    return np.maximum(1 - delta, 0).astype(np.float32)


MEL = filters()
WINDOW = np.hanning(400).astype(np.float32) ** .85


def features(pcm):
    samples = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768
    y = np.lib.stride_tricks.sliding_window_view(samples, 400)[::160]
    y = y - np.mean(y, axis=-1, keepdims=True)
    y[..., 1:] -= y[..., :-1] * np.float32(.97)
    y[..., 0] *= .03
    spectrum = np.fft.rfft(y * WINDOW, n=512)
    power = (spectrum.real**2 + spectrum.imag**2).astype(np.float32)
    return np.log(np.maximum(power @ MEL, 1.1921e-7))


def session(path, digest):
    graph = path.read_bytes()
    if hashlib.sha256(graph).hexdigest() != digest:
        raise ValueError('Unexpected graph')
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    options.log_severity_level = 3
    return ort.InferenceSession(graph, options, providers=['CPUExecutionProvider'])


class Preview:
    def __init__(self, models):
        self.encoder = session(models / 'encoder.onnx', ENCODER)
        self.classifier = session(models / 'intent.onnx', CLASSIFIER)
        self.names = [v.name for v in self.encoder.get_inputs()]
        self.initial = [
            np.zeros([1 if d == 'N' else d for d in v.shape],
                     dtype=np.int64 if v.type == 'tensor(int64)' else np.float32)
            for v in self.encoder.get_inputs()[1:]
        ]

    def score(self, pcm):
        x = features(pcm)
        state = self.initial
        encoded = []
        for k in (0, 32, 64):
            chunk = x[None, k:k+45]
            y, *state = self.encoder.run(None, dict(zip(self.names, [chunk, *state])))
            encoded.append(y)
        out, = self.classifier.run(None, {'features': np.concatenate(encoded, axis=1)})
        # Two (correction, stop) pairs, then (stop, take the floor)
        # from a model also trained on asides and acknowledgements.
        return out[0]


def main(models):
    model = Preview(models)
    if model.score(bytes(SAMPLES * 2)).shape != (6,):
        raise ValueError('Unexpected classifier output')
    output = sys.stdout.buffer
    output.write(b'OK')
    output.flush()
    while True:
        block = sys.stdin.buffer.read(SAMPLES * 2)
        if len(block) != SAMPLES * 2:
            return
        output.write(struct.pack('<6f', *model.score(block)))
        output.flush()


if __name__ == '__main__':
    main(Path(sys.argv[1]))
