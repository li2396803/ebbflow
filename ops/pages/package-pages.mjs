// Run on a complete built site in a separate directory, never on the source tree.
import { readFileSync,writeFileSync,existsSync } from 'node:fs';
import { join } from 'node:path';
const dir=process.argv[2];
if(!dir||!['index.html','sw.js','data/meta.json','data/legacy/meta.json'].every(k=>existsSync(join(dir,k))))throw Error('Missing release');
const read=f=>readFileSync(new URL(f,import.meta.url),'utf8');
const data=read('data.mjs').replace("if (!['GET','HEAD'].includes(req.method) || !url.pathname.startsWith('/data/')) return env.ASSETS.fetch(req);", "if(!url.pathname.startsWith('/data/'))return serveShell(req,env,ctx);\n    if(!['GET','HEAD'].includes(req.method))return new Response(null,{status:405});");
if(!data.includes('return serveShell('))throw Error('Unknown routing contract');
writeFileSync(join(dir,'_worker.js'),read('shell.mjs').replace('export async function serveShell','async function serveShell')+'\n'+data);
writeFileSync(join(dir,'_routes.json'),JSON.stringify({version:1,include:['/','/index.html','/sw.js','/manifest.webmanifest','/assets/*','/data/*'],exclude:[]})+'\n');
