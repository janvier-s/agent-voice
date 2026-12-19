"""Kokoro subprocess. Uses the same framed protocol as piper_synth.py.

Usage: kokoro_synth.py <root> <voice> <espeak language> <speed>, a JSON list of lines on stdin.
Writes a JSON header line ({"sample_rate": 24000, "timings": true}), then for each line a 4-byte
big-endian length and 16-bit mono PCM, and a 4-byte length and JSON: the start in seconds of each
`line.split()` word, or null when the model has no duration output (see kokoro_timed.py).
"""
import json
import pathlib
import shutil
import struct
import sys
import tempfile

import espeakng_loader
from kokoro_onnx import EspeakConfig, Kokoro

import timing

MODEL = "kokoro-v1.0.int8.onnx"
TIMED_MODEL = "kokoro-v1.0.int8.timed.onnx"


def _engine_words(model, word, lang):
    """How many words eSpeak speaks for one transcript word ("42" is forty two)."""
    try:
        phonemes = model.tokenizer.phonemize(word, lang)
    except Exception:
        return 1
    return len(timing.phoneme_word_starts([(p, 1) for p in phonemes], 1))


def _word_starts(model, line, lang, spoken):
    """Transcript word starts from Kokoro's phoneme timings (none without a duration output)."""
    engine = timing.timed_word_starts([(t.phoneme, t.start) for t in spoken])
    return timing.spread([_engine_words(model, word, lang) for word in line.split()], engine)


def main():
    root, voice, lang, speed = sys.argv[1:]
    root = pathlib.Path(root).resolve()
    # eSpeak truncates long absolute data paths in deeply nested plugin directories.
    data = espeakng_loader.get_data_path()
    if len(data.encode()) >= 150:
        temporary = tempfile.TemporaryDirectory()
        data = shutil.copytree(data, str(pathlib.Path(temporary.name) / "espeak-ng-data"))
    timed = root / TIMED_MODEL
    model = Kokoro(str(timed if timed.is_file() else root / MODEL), str(root / "voices-v1.0.bin"),
                   espeak_config=EspeakConfig(data_path=data))
    lines = json.load(sys.stdin)
    out = sys.stdout.buffer
    out.write(json.dumps({"sample_rate": 24000, "timings": True}).encode("ascii") + b"\n")
    out.flush()
    for line in lines:
        samples, hz, spoken = model.create_timed(line, voice=voice, speed=float(speed), lang=lang)
        if hz != 24000 or not len(samples):
            raise ValueError("Unexpected Kokoro audio format")
        pcm = (samples.clip(-1, 1) * 32767).astype("<i2").tobytes()
        starts = None
        if model.has_timings:
            try:
                starts = _word_starts(model, line, lang, spoken)
            except Exception:
                starts = None
        words = json.dumps(starts).encode("ascii")
        out.write(struct.pack(">I", len(pcm)) + pcm)
        out.write(struct.pack(">I", len(words)) + words)
        out.flush()


if __name__ == "__main__":
    main()
