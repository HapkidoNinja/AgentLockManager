# The video: an agent that lost ownership wakes up

This folder records the [partner demo](../../docs/partner-demo.md)'s main scene with two real coding agents, and turns the recording into a video with narration. The narration is the video's own (`narration.json`). The live demo keeps the pitch in its presenter script.

| Command | What it does |
|---|---|
| `npm run take` | Opens the stage in your browser and records one take with two Claude Code sessions, signed in as you |
| `npm run rehearse` | The same with scripted stand-ins. Their panels say "Scripted stand-in" |
| `npm run film -- take.json --voice folder` | Renders a take as a 1920×1080 video with sound, captions in the picture, and the same captions as an `.srt` file. Needs ffmpeg and Playwright with Chromium |

Run `npm ci` in the repository and in this folder first. Its two dependencies stay out of the product's own `package.json`.

`--model` and `--effort` choose what the agents run with. `--out` chooses the file.

## A take

1. Run `npm run take`. The stage opens in your browser with both agents.
2. The first time, each agent asks whether you trust its folder, which is `alm-stage` beside this repository. Click its terminal, press the down arrow, then Enter.
3. Press **Start the take** and watch. It directs itself and takes one to two minutes.
4. It then checks what happened and saves the take. If a check says `FAIL`, record another one.

## What is real

| On screen | What it is |
|---|---|
| Agent A and Agent B | Real terminals, every byte as the agent wrote it. The picture crops them and never shrinks them |
| The staging display | A visualization. Owner, token and remaining time come from ALM's lease records, a few times a second |
| The red band | Staging's own refusal of Agent A's write, checked in the same transaction as the write |
| The dashboard | ALM's own page with the data its live stream sent during the take. Its clock stands still at that moment |
| Everything before the terminals, and the closing line | Illustration |
| The voice | Synthetic, unless a person's recording replaced it |

Say these things if anyone asks:

- **The freeze is staged.** The director suspends Agent A's deploy command, because it has to happen on cue: after it gets the lease, and before its first write. Agent A is not told. Everything after that is what really happens to a command that stops: no heartbeat, an expired lease, a new owner, a refused write.
- **The agents are told which command to run**, and to run it once. How they report the result is up to them.
- **#41 and #42 are real tokens.** ALM grants and releases 40 leases before the take, so the numbers do not start at 1.
- **Agent B has no number while it waits.** ALM issues a token when it grants the lease.
- **The film changes the pace, not the order.** The clock at the top right shows the run's own time and how fast it is shown.
- **"Verified by ALM" is about the token.** ALM did not see the write.
- **Claude Code's banner, input box and status line are cropped away.** They are not part of what the agent does, and the banner names the account's plan. In the small panels the task is cropped too, and at the end the agent's own report is shown from its first line.
- **The film claims what the demo proves:** a protected resource that checks the token can refuse a write with a stale one. A resource that does not check it is not protected.

## Shot plan

The narration sets the pace: every scene starts and ends with its lines, so the times below shift a little with another voice.

| Film | Picture | Lines |
|---|---|---|
| 0:00 | A fleet appears, then its lines cross on four shared resources | 01, 02 |
| 0:18 | Two agents, one resource. Ownership moves, and the first agent carries on | 03, 04 |
| 0:32 | The name, and one resource whose owner and number change | 05 |
| 0:42 | Both agent sessions. Agent A takes #41 | 06 |
| 0:45 | Staging takes over the screen. Agent A stalls and its lease drains | 07, 08 |
| 0:54 | Agent B's color sweeps across: #42. A soft sound | 09 |
| 1:00 | Agent A wakes up, still with #41 | 10 |
| 1:07 | **WRITE REFUSED, STALE TOKEN #41.** One impact, then more than two seconds of silence | 11 comes after it |
| 1:13 | ALM's dashboard. The picture zooms into its refused-write row, the rest goes dark, and a pill follows the voice | 12, 13 |
| 1:28 | The closing line | 14 |
| 1:34 | The invitation to design partners, for eight seconds (`#invite` in `stage.html`) | none |

## The voice and the sound

`voice.py` makes the narration with a synthetic British voice. Its head says what it needs. To use a person's recording, put one file per line in a folder, named after the line (`01-fleets.wav` to `14-close.wav`; `.m4a` and `.mp3` work too), and pass it as `--voice`. The picture follows the recording.

`sound.mjs` makes the bed, the handover sound and the impact, so there is nothing to license. The bed stops before the refusal.

## The files

- `stage.ts` directs and records. `stage-deploy.ts` is the command the agents run. `stand-in.mjs` is the rehearsal's agent.
- `stage.html` and `stage.js` draw the picture, live and for the film. `film.mjs` films it, and `sound.mjs` mixes the sound.
- `narration.json` is the script. Where a voice would misread a line, `say` spells it out.
- The service, staging and its token check are the partner demo's own (`../partner-demo/`).
