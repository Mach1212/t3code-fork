// late-compaction.mjs <omo> [arguments]: OmO, but it tells of a compaction only once it has refused a
// message or is done. T3 Code can send a message just before OmO tells, and OmO then refuses it.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const [omo, ...args] = process.argv.slice(2);
const child = spawn(omo, args, { stdio: ["pipe", "pipe", "inherit"] });
process.stdin.pipe(child.stdin);
child.on("exit", (code) => process.exit(code ?? 1));

let rest = "";
let held = "";
child.stdout.setEncoding("utf8").on("data", (chunk) => {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop();
  for (const line of lines) {
    const { type, success } = JSON.parse(line);
    if (type === "compaction_start") {
      held = `${line}\n`;
      continue;
    }
    const isRefusal = type === "response" && success === false;
    if (isRefusal) appendFileSync(`${process.env.OMO_CHECK_DIR}/refused.txt`, `${line}\n`);
    if (type === "compaction_end") process.stdout.write(held);
    process.stdout.write(`${line}\n`);
    if (isRefusal) process.stdout.write(held);
    if (isRefusal || type === "compaction_end") held = "";
  }
});
