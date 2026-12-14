import { createHash } from "node:crypto";
import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
const fingerprint = content => createHash("sha256").update(content).digest("hex").slice(0,16);
await mkdir("dist", { recursive:true });
// Keep the stable assets for old tabs, but never mix their cached player
// with a fresh HTML release. A new player also changes the entry module URL.
for (const f of ["styles.css","icon.svg","logo.png","app.js","matrix.js","model.js","player.js","viewers.js"]) {
  await copyFile("src/"+f,"dist/"+f);
}
const player = await readFile("src/player.js","utf8");
const playerName = "player-"+fingerprint(player)+".js";
const app = (await readFile("src/app.js","utf8")).replace('"./player.js"','"./'+playerName+'"');
const appName = "app-"+fingerprint(app)+".js";
const page = (await readFile("src/index.html","utf8")).replace('src="./app.js"','src="./'+appName+'"');
await Promise.all([
  writeFile("dist/"+playerName,player),
  writeFile("dist/"+appName,app),
  writeFile("dist/index.html",page),
  writeFile("dist/.nojekyll",""),
]);
