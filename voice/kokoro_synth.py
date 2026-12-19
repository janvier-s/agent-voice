"""Kokoro subprocess. Uses the same framed PCM protocol as Piper."""
import json
import tempfile
import shutil
import pathlib
import struct
import sys

import espeakng_loader
from kokoro_onnx import Kokoro, EspeakConfig

root, voice, speed = sys.argv[1:]
root = pathlib.Path(root).resolve()
# eSpeak truncates long absolute data paths in deeply nested plugin directories.
data = espeakng_loader.get_data_path()
if len(data.encode()) >= 150:
    temporary = tempfile.TemporaryDirectory()
    data = shutil.copytree(data, str(pathlib.Path(temporary.name) / "espeak-ng-data"))
model = Kokoro(str(root / "kokoro-v1.0.int8.onnx"), str(root / "voices-v1.0.bin"),
               espeak_config=EspeakConfig(data_path=data))
lines = json.load(sys.stdin)
out = sys.stdout.buffer
out.write(b'{"sample_rate":24000}\n')
for line in lines:
    samples, hz = model.create(line, voice=voice, speed=float(speed), lang="en-us" if voice[0] == "a" else "en-gb")
    if hz != 24000 or not len(samples):
        raise ValueError("Unexpected Kokoro audio format")
    pcm = (samples.clip(-1, 1) * 32767).astype("<i2").tobytes()
    out.write(struct.pack(">I", len(pcm)) + pcm)
    out.flush()
