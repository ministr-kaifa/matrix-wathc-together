import { build } from "esbuild";
import { mkdir, copyFile, writeFile, readFile } from "node:fs/promises";
await mkdir("dist", { recursive:true });
await build({
  entryPoints:["src/app.js"], bundle:true, outfile:"dist/app.js",
  minify:true, legalComments:"inline", target:["es2022"], charset:"utf8",
  // The Widget SDK's verbose wire logging would otherwise expose room data in the console.
  pure:["console.log","console.debug"],
});
for (const f of ["index.html","styles.css","poster.svg","icon.svg","logo.png"]) await copyFile("src/"+f,"dist/"+f);
const licenses = await Promise.all(["matrix-widget-api","events"].map(async pkg=>{
  const {version} = JSON.parse(await readFile("node_modules/"+pkg+"/package.json","utf8"));
  return pkg+" "+version+"\n\n"+await readFile("node_modules/"+pkg+"/LICENSE","utf8");
}));
await writeFile("dist/NOTICE.txt",licenses.join("\n\n"));
await writeFile("dist/.nojekyll","");
