// The film's sound: the narration, a quiet bed, a soft sound when ownership changes and a short
// impact when staging refuses the write. All of it is made here, so there is nothing to license.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RATE = 48_000;
const decode = (file) => {
  const b = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-ac", "1", "-ar", String(RATE), "-f", "f32le", "-"], { maxBuffer: 1 << 28 });
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};

/** narration.json with each line's sound and length. Any format ffmpeg reads: 01-fleets.wav, .m4a, .mp3 ... */
export function readNarration(json, dir) {
  const lines = JSON.parse(readFileSync(json, "utf8"));
  return lines.map((l) => {
    if (!dir) return { ...l, seconds: l.text.length / 16.5 }; // about how long it takes to say
    const file = ["wav", "m4a", "mp3", "ogg", "webm"].map((e) => join(dir, `${l.id}.${e}`)).find(existsSync);
    if (!file) throw new Error(`No recording of ${l.id} in ${dir}`);
    const samples = decode(file);
    return { ...l, samples, seconds: samples.length / RATE };
  });
}

const smooth = (x) => ((x = Math.max(0, Math.min(1, x))), x * x * (3 - 2 * x));
const TAU = Math.PI * 2;

export function mix({ seconds, marks, lines }, recordings, out) {
  const n = Math.ceil(seconds * RATE);
  const left = new Float32Array(n), right = new Float32Array(n);
  const speech = new Float32Array(n);
  for (const line of lines) {
    const s = recordings.find((r) => r.id === line.id).samples;
    if (!s) continue;
    // Every line equally loud, whatever it was recorded with.
    const gain = 0.1 / Math.sqrt(s.reduce((a, x) => a + x * x, 0) / s.length || 1);
    const at = Math.round(line.at * RATE);
    for (let i = 0; i < s.length && at + i < n; i++) speech[at + i] += s[i] * gain;
  }

  // The bed: three slow chords, low and soft. It stops before the refusal, so the refusal is heard in silence.
  const chords = [[55, 110, 164.81, 220, 246.94], [43.65, 87.31, 164.81, 220, 261.63], [49, 98, 146.83, 220, 246.94]];
  const LONG = 12;
  let duck = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    duck += ((Math.abs(speech[i]) > 0.01 ? 1 : 0) - duck) / (RATE * 0.25);
    const stop = 1 - smooth((t - marks.refused + 0.9) / 0.7), back = smooth((t - marks.evidence) / 2.5);
    const level = 0.03 * smooth(t / 3) * Math.max(stop, back) * smooth((seconds - t) / 2.5) * (1 - 0.35 * Math.min(1, duck * 2));
    let l = 0, r = 0;
    for (const which of [0, 1]) {
      const c = Math.floor(t / LONG) - which;
      if (c < 0) continue;
      const into = t - c * LONG;
      const env = smooth(into / 4) * smooth((LONG + 4 - into) / 4);
      if (env <= 0) continue;
      chords[c % 3].forEach((f, j) => {
        const a = (env * [0.9, 0.7, 0.32, 0.22, 0.14][j]) * (1 + 0.25 * Math.sin(TAU * (0.07 + j * 0.013) * t + j));
        l += a * Math.sin(TAU * f * 0.9985 * t + j);
        r += a * Math.sin(TAU * f * 1.0015 * t + j * 1.7);
      });
    }
    left[i] = speech[i] + l * level;
    right[i] = speech[i] + r * level;
  }
  const add = (at, length, f) => {
    const from = Math.round(at * RATE);
    for (let i = 0; i < length * RATE && from + i < n; i++) if (from + i >= 0) {
      const x = f(i / RATE);
      left[from + i] += x;
      right[from + i] += x;
    }
  };
  // Ownership changes: two soft notes, a fifth apart, the second one higher, like the token.
  for (const [delay, f] of [[0, 293.66], [0.16, 440]]) add(marks.expiry + delay, 1.4, (t) => 0.05 * smooth(t / 0.012) * Math.exp(-t * 4.2) * (Math.sin(TAU * f * t) + 0.25 * Math.sin(TAU * 2 * f * t) * Math.exp(-t * 6)));
  // The refusal: one low, dry impact as the red band lands.
  let noise = 0, seed = 1;
  add(marks.refused + 0.12, 0.9, (t) => {
    seed = (seed * 16807) % 2147483647;
    noise += (seed / 1073741823.5 - 1 - noise) * 0.06;
    return smooth(t / 0.003) * (0.42 * Math.exp(-t * 7) * Math.sin(TAU * (46 * t + 5 * (1 - Math.exp(-t * 22)))) + 0.5 * noise * Math.exp(-t * 34));
  });

  const pcm = Buffer.alloc(44 + n * 8);
  pcm.write("RIFF", 0); pcm.writeUInt32LE(36 + n * 8, 4); pcm.write("WAVEfmt ", 8); pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(3, 20); pcm.writeUInt16LE(2, 22); pcm.writeUInt32LE(RATE, 24); pcm.writeUInt32LE(RATE * 8, 28); pcm.writeUInt16LE(8, 32); pcm.writeUInt16LE(32, 34);
  pcm.write("data", 36); pcm.writeUInt32LE(n * 8, 40);
  for (let i = 0; i < n; i++) { pcm.writeFloatLE(left[i], 44 + i * 8); pcm.writeFloatLE(right[i], 48 + i * 8); }
  writeFileSync(out, pcm);
}

const CUE = 56; // characters: one line of large type
/** Splits a sentence into lines of similar length, at punctuation if it can and never inside "token 41". */
function lay(sentence) {
  const words = sentence.match(/\S+\s*/g);
  const aim = sentence.length / Math.ceil(sentence.length / CUE);
  const best = [{ cost: 0, rows: [] }];
  for (let end = 1; end <= words.length; end++) {
    for (let from = end - 1; from >= 0; from--) {
      const row = words.slice(from, end).join("");
      if (row.trim().length > CUE) break;
      if (!best[from]) continue;
      let cost = best[from].cost + (row.length - aim) ** 2;
      if (end < words.length) {
        if (/[,:]\s*$/.test(row)) cost -= 250;
        if (/\b(of|to|the|with|and|a|in|it|using|token|own|tries)\s*$/i.test(row) || /^\d/.test(words[end])) cost += 400;
      }
      if (!best[end] || cost < best[end].cost) best[end] = { cost, rows: [...best[from].rows, row] };
    }
  }
  return best[words.length].rows;
}
/** The narration as captions, one line each. */
export function captions(lines) {
  return lines.flatMap((l) => {
    let i = 0;
    return l.text.match(/[^.?!]+[.?!]+\s*/g).flatMap(lay).map((p) => {
      const from = l.at + (l.seconds * i) / l.text.length;
      i += p.length;
      return { from, to: l.at + (l.seconds * i) / l.text.length, text: p.trim() };
    });
  });
}
export function srt(cues) {
  const stamp = (t) => new Date(Math.round(t * 1000)).toISOString().slice(11, 23).replace(".", ",");
  return cues.map((c, i) => `${i + 1}\n${stamp(c.from)} --> ${stamp(c.to)}\n${c.text}\n`).join("\n");
}
