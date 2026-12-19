#!/usr/bin/env python3
"""Piper helper, run with the Piper virtualenv's Python (onnxruntime lags new Pythons).

Usage: piper_synth.py <model.onnx> <length_scale>, text on stdin.
Writes one JSON header line ({"sample_rate": N}), then each sentence as a 4-byte big-endian
length followed by 16-bit mono PCM.
"""
import json
import struct
import sys
import warnings


def main():
    model, length_scale = sys.argv[1], float(sys.argv[2])
    warnings.filterwarnings("ignore")
    try:
        from piper_tts import PiperVoice, SynthesisConfig
    except ImportError:
        from piper import PiperVoice, SynthesisConfig

    voice = PiperVoice.load(model)
    lines = json.load(sys.stdin)
    out = sys.stdout.buffer
    out.write(json.dumps({"sample_rate": voice.config.sample_rate}).encode("utf-8") + b"\n")
    out.flush()
    config = SynthesisConfig(length_scale=length_scale)
    for line in lines:
        data = b"".join(chunk.audio_int16_bytes for chunk in voice.synthesize(line, syn_config=config))
        if not data:
            data = bytes(voice.config.sample_rate // 10 * 2)
        out.write(struct.pack(">I", len(data)))
        out.write(data)
        out.flush()


if __name__ == "__main__":
    main()
