// Sandbox entrypoint: copy the bind receipt to /output/PREDICTED.json.
// Runs offline with no secrets; the live bot is node/bot.mjs on the entrant's machine.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";

const candidates = ["/bot/PREDICTED.json", "PREDICTED.json", "./PREDICTED.json"];
const source = candidates.find((path) => existsSync(path));
if (!source) {
  console.error("PREDICTED.json not found next to the entrypoint");
  process.exit(1);
}
// Fail loudly on a malformed bind file instead of copying garbage to the grader.
const parsed = JSON.parse(readFileSync(source, "utf8"));
if (!parsed.handle || !parsed.order || !parsed.receipt?.signature) {
  console.error("PREDICTED.json is missing handle, order, or receipt.signature");
  process.exit(1);
}
mkdirSync("/output", { recursive: true });
copyFileSync(source, "/output/PREDICTED.json");
console.log(`copied ${source} to /output/PREDICTED.json`);
