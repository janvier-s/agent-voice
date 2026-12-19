#!/usr/bin/env python3
"""Piper helper, run with the Piper virtualenv's Python (onnxruntime lags new Pythons).

Usage: piper_synth.py <model.onnx> <length_scale>, a JSON list of lines on stdin.
Writes one JSON header line ({"sample_rate": N, "timings": true}), then for each line a 4-byte
big-endian length followed by 16-bit mono PCM, and a 4-byte length followed by JSON: the start
in seconds of each `line.split()` word, from Piper's phoneme alignments, or null when the voice
gives no alignments (the `onnx` package is missing, or the model cannot be patched).
"""
import json
import struct
import sys
import warnings

import timing


def _engine_words(voice, word):
    """How many words Piper speaks for one transcript word ("42" is forty two)."""
    try:
        sentences = voice.phonemize(word)
    except Exception:
        return 1
    count = 0
    for phonemes in sentences:
        count += len(timing.phoneme_word_starts([(p, 1) for p in phonemes], 1))
    return count


def _word_starts(voice, line, chunks, audio_samples):
    alignments = []
    aligned = 0
    for chunk in chunks:
        found = getattr(chunk, "phoneme_alignments", None)
        if not found:
            return None
        alignments.append((None, 0))
        for item in found:
            alignments.append((item.phoneme, int(item.num_samples)))
            aligned += int(item.num_samples)
    if not aligned:
        return None
    # Alignments count model frames; stretch them onto the audio actually produced.
    rate = voice.config.sample_rate * aligned / max(1, audio_samples)
    engine = timing.phoneme_word_starts(alignments, rate)
    return timing.spread([_engine_words(voice, word) for word in line.split()], engine)


def main():
    model, length_scale = sys.argv[1], float(sys.argv[2])
    warnings.filterwarnings("ignore")
    try:
        from piper_tts import PiperVoice, SynthesisConfig
    except ImportError:
        from piper import PiperVoice, SynthesisConfig

    try:
        voice = PiperVoice.load(model, include_alignments=True)
        alignments = True
    except TypeError:  # an older piper-tts without alignments
        voice = PiperVoice.load(model)
        alignments = False
    lines = json.load(sys.stdin)
    out = sys.stdout.buffer
    out.write(json.dumps({"sample_rate": voice.config.sample_rate, "timings": True}).encode("utf-8") + b"\n")
    out.flush()
    config = SynthesisConfig(length_scale=length_scale)
    for line in lines:
        if alignments:
            chunks = list(voice.synthesize(line, syn_config=config, include_alignments=True))
        else:
            chunks = list(voice.synthesize(line, syn_config=config))
        data = b"".join(chunk.audio_int16_bytes for chunk in chunks)
        starts = None
        if not data:
            data = bytes(voice.config.sample_rate // 10 * 2)
        elif alignments:
            try:
                starts = _word_starts(voice, line, chunks, len(data) // 2)
            except Exception:
                starts = None
        words = json.dumps(starts).encode("ascii")
        out.write(struct.pack(">I", len(data)))
        out.write(data)
        out.write(struct.pack(">I", len(words)))
        out.write(words)
        out.flush()


if __name__ == "__main__":
    main()
