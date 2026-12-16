import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const app = readFileSync(new URL('../public/xiaoxu-app.js', import.meta.url), 'utf8');
const source = html + '\n' + app;
const hasScript = path => html.includes('src="' + path + '"');
if (/<script>([\s\S]*?)<\/script>/i.test(html)) throw new Error('Large inline application script must remain external');
if (!hasScript('/xiaoxu-app.js') || !html.includes('<script src="/xiaoxu-app.js" defer></script>')) {
  throw new Error('Missing deferred application script');
}
new Script(app, { filename: 'xiaoxu-app.js' });
const deferredScripts = [
  '/xiaoxu-task-import.js','/xiaoxu-chaoxing-cli.js','/xiaoxu-notices.js',
  '/xiaoxu-academic-client.js','/xiaoxu-cloud-tasks.js','/xiaoxu-workspace.js',
  '/xiaoxu-ticktick-board.js','/xiaoxu-chaoxing-inbox.js','/xiaoxu-chaoxing-homework.js',
  '/xiaoxu-deadline-reminders.js','/xiaoxu-reminders.js','/xiaoxu-web-router.js',
  '/xiaoxu-app.js','/xiaoxu-owner-auth-ui.js','/xiaoxu-ui-motion.js'
];
for (const path of deferredScripts) {
  const tag = [...html.matchAll(/<script\\b[^>]*>/g)].map(match => match[0]).find(value => value.includes('src="' + path + '"'));
  if (!tag || !/\\bdefer\\b/.test(tag)) throw new Error('Runtime script must be deferred: ' + path);
}
if (html.indexOf('src="/xiaoxu-web-router.js"') > html.indexOf('src="/xiaoxu-app.js"') ||
    html.indexOf('src="/xiaoxu-app.js"') > html.indexOf('src="/xiaoxu-owner-auth-ui.js"')) {
  throw new Error('Application bootstrap must run after router and before auth event publisher');
}
new Script(readFileSync(new URL('../public/xiaoxu-task-import.js', import.meta.url), 'utf8'), {filename:'xiaoxu-task-import.js'});
new Script(readFileSync(new URL('../public/xiaoxu-chaoxing-cli.js', import.meta.url), 'utf8'), {filename:'xiaoxu-chaoxing-cli.js'});
new Script(readFileSync(new URL('../public/xiaoxu-chaoxing-inbox.js', import.meta.url), 'utf8'), {filename:'xiaoxu-chaoxing-inbox.js'});
new Script(readFileSync(new URL('../public/xiaoxu-chaoxing-homework.js', import.meta.url), 'utf8'), {filename:'xiaoxu-chaoxing-homework.js'});
if(!hasScript('/xiaoxu-chaoxing-homework.js')||
   !source.includes('XiaoxuChaoxingHomework.panel()'))throw Error('Missing real homework browser');
if(!hasScript('/xiaoxu-chaoxing-inbox.js')||!source.includes('XiaoxuChaoxingInbox.panel()')||!html.includes('/xiaoxu-liquid-glass.css'))throw Error('Missing integrated Chaoxing inbox panel');
if(!hasScript('/xiaoxu-chaoxing-cli.js'))throw Error('Missing Chaoxing CLI source');
if(!hasScript('/xiaoxu-task-import.js'))throw Error('Missing task import source');

new Script(readFileSync(new URL('../public/xiaoxu-deadline-reminders.js', import.meta.url), 'utf8'), {filename:'xiaoxu-deadline-reminders.js'});
if(!hasScript('/xiaoxu-deadline-reminders.js'))throw Error('Missing foreground deadline reminders module');
const requiredElements = ['shell', 'app', 'editor', 'toast', 'icsInput', 'importInput', 'taskImportInput'];
for (const id of requiredElements) {
  if (!new RegExp('id=["\x27]'+id+'["\x27]').test(html)) throw new Error('Missing element: '+id);
}
for (const feature of ['function dashboard()', 'function lifePage()', 'function nfcPage()', 'function tagDialog(', 'function tagLink(', 'function activateScene(', 'function reminderDialog(', 'function itemDialog(', 'data-page="nfc"', 'class="main-nav x-v7-primary-nav"']) {
  if (!source.includes(feature)) throw new Error('Missing V3.3 feature: '+feature);
}
for (const old of ['REDMI Book 14 2025', 'XIAOMI_CONNECT_TYPE', '小米互联 externaltype']) {
  if (source.includes(old)) throw new Error('Deprecated laptop-only NFC behavior: '+old);
}
if (!html.includes('<link rel="stylesheet" href="/xiaoxu-tokens.css">') || !html.includes('<link rel="stylesheet" href="/xiaoxu-liquid-glass.css')) throw Error('Unified Liquid Glass CSS must remain loaded after tokens');
if (html.includes('<style>')) throw Error('Legacy inline CSS must not return');
for (const stale of ['function devicesPage()', 'function academicSourceHealth()', 'function checkAcademicSources(', 'function taskSummary(', 'const pad =']) if (source.includes(stale)) throw Error('Retired unused or placeholder logic: '+stale);
if (!source.includes("theme: 'light'")) throw new Error('V3.3 default light theme missing');
if (!source.includes('noopener noreferrer')) throw new Error('Safe external links missing');
for (const feature of ["function homeWidgetContent(","function homeLayoutDialog()","homeLayout: defaultHomeLayout()","data-home-widget-up","class=\"home-widget-grid v4-main-widgets x-v7-home-grid\""]) if (!source.includes(feature)) throw new Error('Missing V3.6 dashboard feature: '+feature);
for(const feature of ['function profilePage()', 'class="v4-hero x-v7-home-intro"', 'data-page="profile"', 'v4-scene-grid'])if(!html.includes(feature))throw new Error('Missing V4 UX: '+feature);
for(const feature of ['function academicPage()', 'data-academic-tab', 'aria-label="主导航"']) if(!source.includes(feature)) throw Error('Missing V7 academic top-navigation feature: '+feature);
console.log('校序 V7 syntax, academic top-navigation and legacy compatibility checks passed');

import {statSync} from 'node:fs';
for(const size of [192,512]){
 const p = new URL('../public/icons/icon-'+size+'.png',import.meta.url);
 const binary=readFileSync(p);
 if(binary.length<300||binary.toString('hex',0,8)!=='89504e470d0a1a0a'||binary.readUInt32BE(16)!==size||binary.readUInt32BE(20)!==size)throw Error('Invalid PNG icon '+size);
}
const manifest=JSON.parse(readFileSync(new URL('../public/manifest.webmanifest',import.meta.url),'utf8'));
for(const size of [192,512])if(!manifest.icons.some(x=>x.sizes===size+'x'+size))throw Error('Manifest icon missing '+size);
console.log('PWA PNG installability assets checked');
