// Prepares the Docker version once: asks for the database address and saves it in a volume that only the tracker can
// read. It never enters an image, the folder on the computer, or the price reader. See docker/compose.yaml.
import { randomBytes } from "node:crypto";
import { chownSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { databaseUrl, running, SITE } from "./connect";

const DATABASE = "/database/url", TOKEN = "/token/value", TASK = "/token/task", saved = existsSync(DATABASE) ? readFileSync(DATABASE, "utf8") : null;
if (process.argv.includes("--status")) {
  // A tracker that waits has no row, so finding "docker" means that this one is working.
  const names = await running(saved!), other = names.includes("docker") ? undefined : names[0];
  console.log(other ? `Waiting. Another price checker is already running (${other === "own-computer" ? "the one from the other zip file" : other}).\nThis one takes over by itself within a minute after that one stops.` : `Running. Paste a product link at ${SITE}`);
} else {
  if (!existsSync(TOKEN)) writeFileSync(TOKEN, randomBytes(24).toString("hex"), { mode: 0o444 });
  // The secret that signs the analyst's tasks to the reader. Only the tracker and the reader share the volume that holds it.
  if (!existsSync(TASK)) writeFileSync(TASK, randomBytes(32).toString("hex"), { mode: 0o444 });
  // The tracker runs as the user "node", number 1000. Nobody else in the container can read the file.
  const url = await databaseUrl(saved, (u) => { writeFileSync(DATABASE, u, { mode: 0o400 }); chownSync(DATABASE, 1000, 1000); console.log("Connected, and saved inside Docker on this computer."); });
  if (!url) process.exitCode = 1;
}
