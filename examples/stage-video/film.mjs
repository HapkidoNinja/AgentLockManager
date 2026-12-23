// Turns a take into the video: node film.mjs <take.json> [--voice folder] [--out film.mp4] [--fps 30] [--stills 10,40,72]
// `--voice` holds one recording per line of narration.json. The picture follows their lengths.
// Needs ffmpeg and Playwright with Chromium. `--stills` saves single frames instead, for a quick look.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { captions, mix, readNarration, srt } from "./sound.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const [input, ...rest] = process.argv.slice(2);
const option = (n, d) => (rest.includes(n) ? rest[rest.indexOf(n) + 1] : d);
if (!input) {
  console.error("Usage: node film.mjs <take.json> [--voice folder] [--out film.mp4] [--fps 30] [--stills 10,40,72]");
  process.exit(2);
}
const load = createRequire(process.env.PLAYWRIGHT_FROM ?? import.meta.url);
const { chromium } = load("playwright");
const take = JSON.parse(readFileSync(input, "utf8"));
const output = option("--out", input.replace(/\.json$/, ".mp4"));
const fps = Number(option("--fps", 30));
const recordings = readNarration(join(HERE, "narration.json"), option("--voice", ""));
const script = recordings.map(({ samples, ...l }) => l);
const xterm = join(HERE, "node_modules/@xterm/xterm");
const files = { "/": [join(HERE, "stage.html"), "text/html"], "/stage.js": [join(HERE, "stage.js"), "text/javascript"], "/xterm.js": [join(xterm, "lib/xterm.js"), "text/javascript"], "/xterm.css": [join(xterm, "css/xterm.css"), "text/css"] };
const server = createServer((q, s) => (files[q.url] ? s.writeHead(200, { "content-type": files[q.url][1] }).end(readFileSync(files[q.url][0])) : s.writeHead(404).end()));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const open = async () => {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, colorScheme: "dark" });
  page.on("pageerror", (e) => console.error("page:", e.message));
  await page.goto(url);
  const timing = await page.evaluate(([t, l]) => film.load(t, l), [take, script]);
  const cues = captions(timing.lines);
  await page.evaluate((c) => (film.captions = c), cues);
  return { page, cues, ...timing };
};
const shot = async (page, v) => {
  await page.evaluate((x) => film.frame(x), v);
  return page.screenshot({ type: "jpeg", quality: 93 });
};
const dir = mkdtempSync(join(tmpdir(), "alm-film-"));
try {
  const stills = option("--stills", "");
  if (stills) {
    const { page, marks } = await open();
    if (rest.includes("--marks")) console.log(marks);
    for (const s of stills.split(",").map(Number)) writeFileSync(`${output.replace(/\.mp4$/, "")}-${String(s).padStart(5, "0")}.jpg`, await shot(page, s));
  } else {
    // Several pages, each filming its own stretch, joined without re-encoding.
    const jobs = Number(option("--jobs", 4));
    let film;
    const parts = await Promise.all(
      Array.from({ length: jobs }, async (_, j) => {
        const { page, ...timing } = await open();
        film = timing;
        const { seconds } = timing;
        const total = Math.round(seconds * fps);
        const [a, b] = [Math.floor((total * j) / jobs), Math.floor((total * (j + 1)) / jobs)];
        const part = join(dir, `${j}.mp4`);
        const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-", "-vf", "scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-threads", "1", part], { stdio: ["pipe", "inherit", "inherit"] });
        const done = new Promise((ok, no) => ff.on("close", (c) => (c ? no(new Error(`ffmpeg ${c}`)) : ok())));
        for (let i = a; i < b; i++) if (!ff.stdin.write(await shot(page, i / fps))) await new Promise((r) => ff.stdin.once("drain", r));
        ff.stdin.end();
        await done;
        return part;
      }),
    );
    writeFileSync(join(dir, "list.txt"), parts.map((p) => `file '${p}'`).join("\n"));
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(dir, "list.txt"), "-c", "copy", join(dir, "picture.mp4")], { stdio: "inherit" });
    const sound = join(dir, "sound.wav");
    mix(film, recordings, sound);
    // One gain for the whole film, to the usual loudness for the web, so the quiet parts stay quiet.
    const measured = spawnSync("ffmpeg", ["-hide_banner", "-i", sound, "-af", "ebur128", "-f", "null", "-"], { encoding: "utf8" }).stderr;
    const loudness = Number(measured.slice(measured.lastIndexOf("Integrated loudness")).match(/I:\s*(-?[\d.]+)/)?.[1]);
    const gain = Number.isFinite(loudness) ? -16 - loudness : 0;
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", join(dir, "picture.mp4"), "-i", sound, "-c:v", "copy", "-af", `volume=${gain}dB,alimiter=limit=0.84:level=false`, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", output], { stdio: "inherit" });
    writeFileSync(output.replace(/\.mp4$/, ".srt"), srt(film.cues));
    console.log(output);
  }
} finally {
  await browser.close();
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
