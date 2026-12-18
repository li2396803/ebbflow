import {createHash} from "node:crypto";
import {readFileSync,writeFileSync,readdirSync,lstatSync} from "node:fs";
import {join} from "node:path";
const dir=process.argv[2]||"site",files={};
const assets=readdirSync(join(dir,"assets")).sort().filter(k=>/^[A-Za-z0-9_-]{1,100}\.(?:js|css|png|svg|jpe?g|webp|woff2?)$/.test(k));
for(const k of ["index.html","sw.js","manifest.webmanifest",...assets.map(a=>"assets/"+a)]){
  const f=join(dir,k);
  if(!lstatSync(f).isFile())throw Error("Expected a regular file: "+k);
  const bytes=readFileSync(f);
  if(!bytes.length||bytes.length>2097152)throw Error("Unexpected size: "+k);
  files[k]=createHash("sha256").update(bytes).digest("hex");
}
if(Object.keys(files).length>15||!assets.some(k=>/^index-[\w-]{8,}\.js$/.test(k)))throw Error("Check Ebbflow's shell asset budget");
writeFileSync(join(dir,"shell-release.json"),JSON.stringify({project:"ebbflow",builtAt:Date.now(),files})+"\n");
