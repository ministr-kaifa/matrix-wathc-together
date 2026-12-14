import { mkdir, copyFile, writeFile } from "node:fs/promises";
await mkdir("dist", { recursive:true });
for (const f of ["index.html","styles.css","poster.svg","icon.svg","logo.png","app.js","matrix.js","model.js","player.js","viewers.js","youtube.html","youtube.js"]) {
  await copyFile("src/"+f,"dist/"+f);
}
await writeFile("dist/.nojekyll","");
