// A scripted stand-in for a coding agent, for rehearsals (stage.ts --stand-ins). It waits for a
// task, runs the deploy command in it and repeats the last line. It never pretends to be a real
// agent: it says what it is, and the stage and the film label its panel "SCRIPTED STAND-IN".
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const dim = (t) => `\x1b[2m${t}\x1b[0m`;
console.log(`${process.env.STAGE_AGENT}: scripted stand-in, not an AI agent`);
console.log(dim("waiting for a task"));
const rl = createInterface({ input: process.stdin });
rl.once("line", (task) => {
  const command = task.match(/node deploy\.mjs [\w.-]+(?: --wait \d+)?/)?.[0];
  if (!command) return void console.log("no deploy command in the task");
  console.log(`\n$ ${command}`);
  const child = spawn(process.execPath, command.split(" ").slice(1), { stdio: ["ignore", "pipe", "inherit"] });
  child.stdout.on("data", (d) => process.stdout.write(String(d).replace(/^(?=.)/gm, "  ").replace(/^.*(REFUSED|stale).*$/gm, "\x1b[1;31m$&\x1b[0m")));
  child.on("close", (code) => console.log(`\n${dim(`exit code ${code}`)}`));
});
