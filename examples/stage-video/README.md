# The video: an agent that lost ownership wakes up

This folder records the [partner demo](../../docs/partner-demo.md)'s main scene with two real coding agents, and turns the recording into a video. The spoken opening is the one in the presenter script, word for word.

| Command | What it does |
|---|---|
| `npm run take` | Opens the stage in your browser and records one take with two Claude Code sessions, signed in as you |
| `npm run rehearse` | The same with scripted stand-ins. Their panels say "Scripted stand-in" |
| `npm run film -- take.json` | Renders a take as a 1920×1080 video. Needs ffmpeg and Playwright with Chromium |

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

Say these things if anyone asks:

- **The freeze is staged.** The director suspends Agent A's deploy command, because it has to happen on cue. Agent A is not told. Everything after that is what really happens to a command that stops: no heartbeat, an expired lease, a new owner, a refused write.
- **The agents are told which command to run**, and to run it once. How they report the result is up to them.
- **#41 and #42 are real tokens.** ALM grants and releases 40 leases before the take, so the numbers do not start at 1.
- **Agent B has no number while it waits.** ALM issues a token when it grants the lease.
- **The film changes the pace, not the order.** The clock at the top right shows the run's own time and how fast it is shown.
- **"Verified by ALM" is about the token.** ALM did not see the write.

## Shot plan

| Film | Picture | Voice |
|---|---|---|
| 0:00 | A fleet appears, field by field | "AI agents are moving beyond assistants..." |
| 0:08 | Its lines cross on four shared resources | "But there's a problem..." |
| 0:13 | Two agents, one resource, ownership moves | "Two agents can act on the same resource..." |
| 0:23 | One line | "That's not just a coordination problem..." |
| 0:26 | The name, and what it does | "Agent Lock Manager provides..." |
| 0:35 | Both agent sessions, large. Agent A takes #41 | "Let's show you what that looks like..." to "Watch what happens." |
| 0:45 | The terminals shrink to their last lines, staging takes over the screen: Agent A, #41 | "Agent A owns staging. Agent B has to wait." |
| 0:51 | Agent A stalls. The lease bar drains | "Agent A has stopped. Nobody cleans up. Its lease runs out." |
| 1:00 | Agent B's color sweeps across: #42 | "Agent B is the new owner, with a higher token." |
| 1:06 | Agent A wakes up, still with #41 | "Agent A doesn't know any of this. It carries on." |
| 1:09 | **WRITE REFUSED, STALE TOKEN #41** | Say nothing for two seconds. Then: "That was staging, refusing an owner it no longer recognizes." |
| 1:20 | ALM's dashboard, down to the refused write | "And here is the record: who tried, with which token, and why it was refused." |
| 1:31 | The closing line | "An agent that has lost ownership must never be allowed to act as though it still owns the resource." |

The film has no sound. The times of the opening assume that it takes 45 seconds to say (`PITCH` and `LINES` in `stage.js`).

## The files

- `stage.ts` directs and records. `stage-deploy.ts` is the command the agents run. `stand-in.mjs` is the rehearsal's agent.
- `stage.html` and `stage.js` draw the picture, live and for the film. `film.mjs` films it.
- The service, staging and its token check are the partner demo's own (`../partner-demo/`).
