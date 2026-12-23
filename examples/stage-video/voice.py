"""Makes the draft narration: a synthetic voice, one file per line of narration.json.

    pip install kokoro-onnx soundfile
    python voice.py <model folder> <output folder> [voice] [speed]

The default is a female voice with a standard British accent. The model folder holds kokoro-v1.0.onnx and voices-v1.0.bin (Apache-2.0), from the releases of
github.com/thewh1teagle/kokoro-onnx. A person's recording replaces any of the files: README.md.
"""
import json, sys
from pathlib import Path

import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro

models, out = Path(sys.argv[1]), Path(sys.argv[2])
voice = sys.argv[3] if len(sys.argv) > 3 else "bf_emma"
speed = float(sys.argv[4]) if len(sys.argv) > 4 else 1.0
kokoro = Kokoro(str(models / "kokoro-v1.0.onnx"), str(models / "voices-v1.0.bin"))
out.mkdir(parents=True, exist_ok=True)
for line in json.loads(Path(__file__).with_name("narration.json").read_text(encoding="utf8")):
    audio, rate = kokoro.create(line.get("say", line["text"]), voice=voice, speed=speed, lang="en-gb")
    loud = np.flatnonzero(np.abs(audio) > 0.01)  # the model pads both ends with silence
    audio = audio[max(0, loud[0] - rate // 50) : loud[-1] + rate // 12]
    sf.write(out / f"{line['id']}.wav", audio, rate)
    print(f"{line['id']}  {len(audio) / rate:.2f} s")
