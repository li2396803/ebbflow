// Run on a complete built site in a separate directory, never on the source tree.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { securityHeaders } from './guard.mjs';

const dir = process.argv[2];
if (!dir || !['index.html','sw.js','data/meta.json','data/legacy/meta.json'].every(k=>existsSync(join(dir,k))))
  throw Error('Missing release');

const read = f => readFileSync(new URL(f,import.meta.url),'utf8');
const files = {};
const assets = readdirSync(join(dir,'assets')).sort().filter(k=>/^[A-Za-z0-9_-]{1,100}\.(?:js|css|png|svg|jpe?g|webp|woff2?)$/.test(k));
for (const k of ['index.html','sw.js','manifest.webmanifest',...assets.map(a=>'assets/'+a)]) {
  const file = join(dir,k);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size === 0 || stat.size > (k === 'index.html' ? 262144 : 2097152)) throw Error('Invalid asset: '+k);
  files[k] = createHash('sha256').update(readFileSync(file)).digest('hex');
}
if (Object.keys(files).length > 15 || !assets.some(k=>/^index-[\w-]{8,}\.js$/.test(k))) throw Error('Invalid shell');
const manifest = {project:'ebbflow',builtAt:0,checked:0,files};
const baseline = await securityHeaders(readFileSync(join(dir,'index.html'),'utf8'));
const guard = read('guard.mjs').replace(/^export /gm,'');
const shell = read('shell.mjs')
  .replace('export async function serveShell','async function serveShell')
  .replace('const bakedShell = null;', 'const bakedShell = '+JSON.stringify(manifest)+';');
const bakedData = Object.fromEntries(['/data/','/data/legacy/'].map(root=>[root,
  JSON.parse(readFileSync(join(dir,root,'meta.json'),'utf8')).files]));
const data = read('data.mjs')
  .replace('const bakedData = null;', ()=>'const bakedData = '+JSON.stringify(bakedData)+';')
  .replace('export default {','const mirror = {')
  .replace("if (!['GET','HEAD'].includes(req.method) || !url.pathname.startsWith('/data/')) return env.ASSETS.fetch(req);",
    "if (!url.pathname.startsWith('/data/')) return serveShell(req,env,ctx);");
if (!data.includes('return serveShell(') || !data.includes('const mirror = {')) throw Error('Unknown routing contract');
const entry = 'export default protectPages(mirror,'+JSON.stringify(baseline)+','+JSON.stringify(files['index.html'].slice(0,12))+');';
writeFileSync(join(dir,'_worker.js'), [shell,data,guard,entry,''].join('\n'));
writeFileSync(join(dir,'_routes.json'),JSON.stringify({version:1,include:['/','/index.html','/sw.js','/manifest.webmanifest','/assets/*','/data/*'],exclude:[]})+'\n');
// Cloudflare does not apply _headers to Function responses. Both paths need a policy.
writeFileSync(join(dir,'_headers'),'/*\n'+Object.entries(baseline).map(([k,v])=>'  '+k+': '+v+'\n').join(''));
