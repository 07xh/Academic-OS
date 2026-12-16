
// This is an opt-in preference, NEVER a session, credential or authorization.
const CLOUD_RESUME_PREF='xiaoxu-cloud-opted-in-v1';
let cloudResumeGeneration=0,cloudResumeInFlight=false;
function cloudWasOptedIn(){
 try{return localStorage.getItem(CLOUD_RESUME_PREF)==='1';}catch{return false;}
}
function rememberCloudOptIn(enabled){
 try{
  if(enabled)localStorage.setItem(CLOUD_RESUME_PREF,'1');
  else localStorage.removeItem(CLOUD_RESUME_PREF);
 }catch{}
}
function clearPrivateCloudWorkspace(){
 cloudResumeGeneration++;rememberCloudOptIn(false);
 XiaoxuAcademic.disconnect();XiaoxuCloudTasks.disconnect();XiaoxuChaoxingInbox.disconnect();XiaoxuReminders.disconnect();
}
// Only a previously opted-in device with a VERIFIED existing owner session
// resumes the same cloud workspace. No new school login or credential storage.
async function resumeOptedCloudWorkspace(){
 if(!cloudWasOptedIn()||cloudResumeInFlight||XiaoxuCloudTasks.isReady())return false;
 const generation=cloudResumeGeneration;
 cloudResumeInFlight=true;
 try{
  await XiaoxuAcademic.connect();
  if(generation!==cloudResumeGeneration)return false;
  await Promise.allSettled([XiaoxuCloudTasks.connect(),XiaoxuReminders.connect(),XiaoxuChaoxingInbox.refresh()]);
  if(generation!==cloudResumeGeneration)return false;
  if(['settings','tasks','academic','dashboard','profile','reconcile'].includes(page))render();
  return true;
 }catch{
  // Keep the opt-in preference on transient network failures; server auth
  // failures are handled by the verified owner-session controller.
  if(generation===cloudResumeGeneration&&page==='settings')render();
  return false;
 }finally{cloudResumeInFlight=false;}
}
const TZ = 'Asia/Shanghai';
const CAMPUSES = Object.freeze({
  jianghuai: { name: '江淮校区', city: '罗山', lat: 32.20, lon: 114.53 },
  huayuan: { name: '花园校区', city: '郑州', lat: 34.78, lon: 113.65 }
});
const HOME_WIDGETS=Object.freeze([{"id":"timetable","label":"今日课表","description":"今天的课程、教室和下一节安排"},{"id":"tasks","label":"我的待办","description":"待完成任务、截止日期和逾期数量"},{"id":"focus","label":"专注计时","description":"15、25、45 分钟专注计时"},{"id":"life","label":"个人生活","description":"生活提醒、个人物品和 NFC 标签数量"},{"id":"weather","label":"天气","description":"校区实时天气与出门提示"}]);
function defaultHomeLayout(){return {order:HOME_WIDGETS.map(x=>x.id),hidden:[]};}
function normalizeHomeLayout(value){const ids=HOME_WIDGETS.map(x=>x.id);const order=[...new Set((Array.isArray(value?.order)?value.order:[]).filter(x=>ids.includes(x)))];for(const id of ids)if(!order.includes(id))order.push(id);let hidden=[...new Set((Array.isArray(value?.hidden)?value.hidden:[]).filter(x=>ids.includes(x)))];if(hidden.length>=ids.length)hidden=[];return {order,hidden};}
const DEFAULT_STATE = Object.freeze({
  version: 1,
  settings: { campus: 'jianghuai', theme: 'light', homeLayout: defaultHomeLayout() },
  tasks: [], classes: [], calendarEvents: [], campusLinks: [], events: [], nfcTags: [], reminders: [], items: [], sceneLinks: [],
  scene: 'none',
  focusTimer: {duration:25,remaining:1500,running:false,deadline:0},
  awayChecklist: {date:'',checked:[]},
  electricity: { balance: null, updatedAt: null }
});
const WEEKDAYS = ['周日','周一','周二','周三','周四','周五','周六'];
const CATEGORIES = ['课程','高数','工程制图','Python','英语','生活','其他'];
function chinaParts(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',weekday:'short'}).formatToParts(date).map(p=>[p.type,p.value]));
  const map = {Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6};
  return {date:`${parts.year}-${parts.month}-${parts.day}`,time:`${parts.hour}:${parts.minute}`,hour:Number(parts.hour),minute:Number(parts.minute),day:map[parts.weekday],year:Number(parts.year),month:Number(parts.month),dateNumber:Number(parts.day)};
}
function validSceneLinkUrl(raw) {
  try {
    const u=new URL(String(raw??'').trim());
    if(u.protocol!=='https:'||u.username||u.password||!u.hostname.includes('.')||u.href.length>400)return '';
    const blocked=['token','access_token','api_key','password','passwd','secret','session','auth'];
    if([...u.searchParams.keys()].some(x=>blocked.includes(x.toLowerCase())))return '';
    return u.href;
  }catch{return '';}
}
function normalizeFocusTimer(source,time=Date.now()){
 const duration=[15,25,45].includes(source?.duration)?source.duration:25;
 const max=duration*60;
 const remaining=Number.isInteger(source?.remaining)&&source.remaining>=0&&source.remaining<=max?source.remaining:max;
 const deadline=source?.deadline;
 if(source?.running===true&&Number.isFinite(deadline)&&deadline>0&&deadline<=time)return {duration,remaining:0,running:false,deadline:0};
 if(source?.running===true&&Number.isFinite(deadline)&&deadline>time&&deadline<=time+max*1000+2000){
   return {duration,remaining:Math.max(0,Math.min(max,Math.ceil((deadline-time)/1000))),running:true,deadline};
 }
 return {duration,remaining,running:false,deadline:0};
}
function safeState(value){
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) throw new Error('不是受支持的 DORM OS V1 备份');
  const campus = CAMPUSES[value.settings?.campus] ? value.settings.campus : 'jianghuai';
  const homeLayout = normalizeHomeLayout(value.settings?.homeLayout);
  const cleanText = (x,max=100) => String(x??'').trim().slice(0,max);
  const dateRE = /^\d{4}-\d{2}-\d{2}$/;
  const timeRE = /^([01]\d|2[0-3]):[0-5]\d$/;
  const tasks = (Array.isArray(value.tasks)?value.tasks:[]).slice(0,300).filter(x=>x && typeof x==='object').map((x,i)=>({
    id:cleanText(x.id,60)||`task-${i}`,title:cleanText(x.title,100),category:CATEGORIES.includes(x.category)?x.category:'其他',due:dateRE.test(x.due)?x.due:'',dueAt:typeof x.dueAt==='string'&&/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00\+08:00$/.test(x.dueAt)&&x.dueAt.slice(0,10)===x.due?x.dueAt:'',done:x.done===true,createdAt:cleanText(x.createdAt,40),source:['chaoxing','ncwu','second_class'].includes(x.source)&&cleanText(x.sourceId,80)?x.source:'manual',sourceId:cleanText(x.sourceId,80),sourceStatus:['todo','submitted','graded','returned','unknown'].includes(x.sourceStatus)?x.sourceStatus:'unknown',course:cleanText(x.course,80),importedAt:cleanText(x.importedAt,40)
  })).filter(x=>x.title);
  const classes = (Array.isArray(value.classes)?value.classes:[]).slice(0,150).filter(x=>x && typeof x==='object' && Number.isInteger(x.day) && x.day>=0 && x.day<=6 && timeRE.test(x.start) && timeRE.test(x.end) && x.start<x.end).map((x,i)=>({
    id:cleanText(x.id,60)||`class-${i}`,day:x.day,start:x.start,end:x.end,subject:cleanText(x.subject,80),location:cleanText(x.location,60)
  })).filter(x=>x.subject);
  const calendarEvents = (Array.isArray(value.calendarEvents)?value.calendarEvents:[]).slice(0,1200).filter(x=>x&&typeof x==='object'&&dateRE.test(x.date)&&timeRE.test(x.start)&&timeRE.test(x.end)&&x.start<x.end).map((x,i)=>({id:cleanText(x.id,180)||`event-${i}`,uid:cleanText(x.uid,120),date:x.date,start:x.start,end:x.end,subject:cleanText(x.subject,80),location:cleanText(x.location,60),source:'iCalendar'})).filter(x=>x.subject);
  const campusLinks=(Array.isArray(value.campusLinks)?value.campusLinks:[]).slice(0,30).filter(x=>x&&typeof x==='object').map((x,i)=>({id:cleanText(x.id,60)||`link-${i}`,name:cleanText(x.name,40),url:cleanText(x.url,300)})).filter(x=>x.name&&/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(x.url));
  const nfcTags = (Array.isArray(value.nfcTags)?value.nfcTags:[]).slice(0,60).filter(x=>x&&typeof x==='object').map((x,i)=>({id:cleanText(x.id,80)||`tag-${i}`,name:cleanText(x.name,40),scene:['study','rest','dev','away'].includes(x.scene)?x.scene:'study',createdAt:cleanText(x.createdAt,40),writtenScene:['study','rest','dev','away'].includes(x.writtenScene)?x.writtenScene:'',writtenAt:cleanText(x.writtenAt,40),readAt:cleanText(x.readAt,40),readScene:['study','rest','dev','away'].includes(x.readScene)?x.readScene:''})).filter(x=>x.name);
  const sceneLinks=(Array.isArray(value.sceneLinks)?value.sceneLinks:[]).slice(0,40).filter(x=>x&&typeof x==='object').map((x,i)=>({id:cleanText(x.id,60)||`scene-link-${i}`,scene:['study','rest','dev','away'].includes(x.scene)?x.scene:'study',name:cleanText(x.name,50),url:validSceneLinkUrl(x.url)})).filter(x=>x.name&&x.url);
  const reminders = (Array.isArray(value.reminders)?value.reminders:[]).slice(0,120).filter(x=>x&&typeof x==='object').map((x,i)=>({id:cleanText(x.id,60)||`reminder-${i}`,text:cleanText(x.text,100),due:dateRE.test(x.due)?x.due:'',done:x.done===true})).filter(x=>x.text);
  const items = (Array.isArray(value.items)?value.items:[]).slice(0,120).filter(x=>x&&typeof x==='object').map((x,i)=>({id:cleanText(x.id,60)||`item-${i}`,name:cleanText(x.name,80),place:cleanText(x.place,80)})).filter(x=>x.name);
  const awayChecklist={date:dateRE.test(value.awayChecklist?.date)?value.awayChecklist.date:'',checked:Array.isArray(value.awayChecklist?.checked)?[...new Set(value.awayChecklist.checked.filter(x=>['keys','campusCard','phone','water','studyMaterials','earphones'].includes(x)))]:[]};
  const events = (Array.isArray(value.events)?value.events:[]).slice(-80).filter(x=>x&&typeof x==='object').map(x=>({at:cleanText(x.at,40),text:cleanText(x.text,120)}));
  const amount = value.electricity?.balance;
  return {version:1,settings:{campus,theme:value.settings?.theme==='dark'?'dark':'light',homeLayout},tasks,classes,calendarEvents,campusLinks,events,nfcTags,reminders,items,sceneLinks,scene:['none','study','rest','dev','away'].includes(value.scene)?value.scene:'none',awayChecklist,focusTimer:normalizeFocusTimer(value.focusTimer),electricity:{balance:typeof amount==='number' && Number.isFinite(amount) && amount>=0 && amount<100000?amount:null,updatedAt:cleanText(value.electricity?.updatedAt,40)||null}};
}
function classForDay(classes, day) {return classes.filter(x=>x.day===day).sort((a,b)=>a.start.localeCompare(b.start));}
function upcomingClass(classes, day, time) {
  for(let offset=0;offset<=7;offset++) {
    const target=(day+offset)%7;
    const eligible=classForDay(classes,target).filter(c=>offset>0||c.end>time);
    if(eligible.length) return {...eligible[0],daysAway:offset};
  }
  return null;
}
function weatherInfo(code) {
  if(code===0) return {name:'晴',icon:'☀️'};
  if([1,2,3].includes(code)) return {name:'多云',icon:'⛅'};
  if([45,48].includes(code)) return {name:'有雾',icon:'🌫️'};
  if([51,53,55,56,57,61,63,65,66,67,80,81,82].includes(code)) return {name:'有雨',icon:'🌧️'};
  if([71,73,75,77,85,86].includes(code)) return {name:'有雪',icon:'🌨️'};
  if([95,96,99].includes(code)) return {name:'雷雨',icon:'⛈️'};
  return {name:'天气未知',icon:'🌤️'};
}
function weatherAdvice(weather) {
  if(!weather) return '联网后显示出门建议';
  if(weather.rainChance>=55 || weather.rain>0) return '有降水可能，出门带伞';
  if(weather.feels<10) return '体感较冷，注意保暖';
  if(weather.feels>=30) return '体感炎热，注意补水';
  return '出门前查看课程与随身物品';
}
function eInkPayload(state,weather, now=new Date()) {
  const p=chinaParts(now), cls=upcomingClass(state.classes,p.day,p.time);
  return {schema:'dorm-os/eink-v1',generated_at:now.toISOString(),timezone:TZ,campus:state.settings.campus,location:CAMPUSES[state.settings.campus].city,clock:p.time,date:p.date,weather:weather?{temp:weather.temp,feels:weather.feels,description:weatherInfo(weather.code).name,last_updated:weather.fetchedAt}:null,next_class:cls?{subject:cls.subject,location:cls.location,start:cls.start,day:cls.day}:null,tasks:state.tasks.filter(t=>!t.done).sort((a,b)=>(a.due||'9999').localeCompare(b.due||'9999')).slice(0,3).map(t=>({title:t.title,due:t.due})),electricity_balance:state.electricity.balance};
}

/** DORM OS: local-only campus calendar bridge, no account scraping or upstream app code. */
const days = {SU:0,MO:1,TU:2,WE:3,TH:4,FR:5,SA:6};
const calPad=x=>String(x).padStart(2,'0');
function addDays(s,n){const d=new Date(`${s}T00:00:00Z`);d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);}
function weekday(s){return new Date(`${s}T00:00:00Z`).getUTCDay();}
function formatDate(raw){if(!/^\d{8}$/.test(raw))throw new Error('无效日历日期');const d=`${raw.slice(0,4)}-${raw.slice(4,6)}-${raw.slice(6,8)}`;if(new Date(`${d}T00:00:00Z`).toISOString().slice(0,10)!==d)throw new Error('无效日期');return d;}
function unescapeIcal(x){return String(x||'').replace(/\\[nN]/g,'\n').replace(/\\([,;\\])/g,'$1').trim().slice(0,120);}
function dateTime(raw,key){
  const parts=key.split(';').slice(1);
  const zone=parts.find(x=>x.startsWith('TZID='))?.slice(5);
  if(zone && !['ASIA/SHANGHAI','ASIA/CHONGQING','ASIA/HARBIN','PRC'].includes(zone.toUpperCase()))throw new Error(`尚不支持 ${zone} 时区的课表，请导出北京时间日历`);
  const m=String(raw).match(/^(\d{8})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if(!m)throw new Error('仅支持含具体开始和结束时间的日历课程');
  const day=formatDate(m[1]),h=Number(m[2]),min=Number(m[3]);
  if(h>23||min>59||Number(m[4]||0)>59)throw new Error('课程时间不合法');
  if(m[5]){
    const utc=new Date(`${day}T${calPad(h)}:${calPad(min)}:${m[4]||'00'}Z`);
    const local=new Date(utc.getTime()+8*3600000);
    return {date:local.toISOString().slice(0,10),time:`${calPad(local.getUTCHours())}:${calPad(local.getUTCMinutes())}`};
  }
  return {date:day,time:`${calPad(h)}:${calPad(min)}`};
}
function parseFields(lines){const o={};for(const line of lines){const ix=line.indexOf(':');if(ix<0)continue;const key=line.slice(0,ix).toUpperCase();const name=key.split(';')[0];if(!o[name])o[name]=[];o[name].push({key,value:line.slice(ix+1)});}return o;}
function field(o,k){return o[k]?.[0];}
function untilDate(x){if(!x)return null;const v=x.slice(0,8);return formatDate(v);}
function recurrence(spec){const out={};for(const p of spec.split(';')){const [k,v]=p.split('=');if(k&&v)out[k.toUpperCase()]=v;}return out;}
function parseICalendar(input){
  if(typeof input!=='string'||input.length>1024*1024)throw new Error('日历文件需小于 1MB');
  if(!input.includes('BEGIN:VCALENDAR'))throw new Error('不是有效的 iCalendar (.ics) 文件');
  const lines=input.replace(/\r\n?/g,'\n').split('\n').reduce((a,line)=>{
    if(/^[ \t]/.test(line)&&a.length)a[a.length-1]+=line.slice(1);else a.push(line);return a;
  },[]);
  const blocks=[];let block=null;
  for(const l of lines){if(l==='BEGIN:VEVENT'){block=[];}else if(l==='END:VEVENT'){if(block){blocks.push(block);block=null;}}else if(block)block.push(l);}
  if(blocks.length>400)throw new Error('日历包含过多事件，最多处理 400 条');
  const result=[],errors=[];
  for(const [index,lines] of blocks.entries()){
    try {
      const f=parseFields(lines),start=field(f,'DTSTART'),end=field(f,'DTEND');
      if(!start||!end)throw new Error('缺少开始或结束时间');
      const a=dateTime(start.value,start.key),b=dateTime(end.value,end.key);
      if(a.date!==b.date||a.time>=b.time)throw new Error('跨日期或无效的课程时间暂不支持');
      const subject=unescapeIcal(field(f,'SUMMARY')?.value);
      if(!subject)throw new Error('课程名称为空');
      const uid=String(field(f,'UID')?.value||`row-${index}`).trim().slice(0,120);
      const location=unescapeIcal(field(f,'LOCATION')?.value).slice(0,60);
      const excluded=new Set((f.EXDATE||[]).flatMap(x=>x.value.split(',').map(v=>{try{return dateTime(v,x.key).date;}catch{return '';}})));
      let occurrences=[a.date];
      if(field(f,'RRULE')){
        const rule=recurrence(field(f,'RRULE').value);
        if(rule.FREQ!=='WEEKLY')throw new Error('仅支持每周重复的课程规则');
        const interval=Number(rule.INTERVAL||1),count=rule.COUNT?Number(rule.COUNT):null,until=untilDate(rule.UNTIL);
        if(!Number.isInteger(interval)||interval<1||interval>52||count!==null&&(!Number.isInteger(count)||count<1))throw new Error('重复规则无效');
        const byDays=rule.BYDAY?rule.BYDAY.split(',').map(x=>days[x]).filter(x=>x!==undefined):[weekday(a.date)];
        if(!byDays.length)throw new Error('无法识别重复星期');
        const maxDay=until&&until<addDays(a.date,364)?until:addDays(a.date,364);
        occurrences=[];
        for(let d=a.date;d<=maxDay;d=addDays(d,1)){
          const w=Math.floor((Date.parse(`${d}T00:00:00Z`)-Date.parse(`${a.date}T00:00:00Z`))/(7*86400000));
          if(w%interval===0&&byDays.includes(weekday(d))){occurrences.push(d);if(count!==null&&occurrences.length>=count)break;}
          if(occurrences.length>=180)break;
        }
      }
      for(const day of occurrences){if(excluded.has(day))continue;result.push({id:`${uid}|${day}|${a.time}`,uid,date:day,start:a.time,end:b.time,subject:subject.slice(0,80),location,source:'iCalendar'});}
    }catch(e){errors.push(`事件 ${index+1}：${e.message}`);}
  }
  if(result.length>1200)throw new Error('日历课程展开超过 1200 条，请使用单学期导出');
  return {events:result.sort((a,b)=>(a.date+a.start).localeCompare(b.date+b.start)),skipped:errors.length,warnings:errors.slice(0,8)};
}
function mergeCalendar(existing,incoming){const keys=new Set(existing.map(e=>e.id));const added=[];for(const ev of incoming){if(!keys.has(ev.id)){added.push(ev);keys.add(ev.id);}}return {items:[...existing,...added].sort((a,b)=>(a.date+a.start).localeCompare(b.date+b.start)),added:added.length,duplicates:incoming.length-added.length};}
function upcomingCalendar(events,date,time,limit=8){return events.filter(e=>e.date>date||e.date===date&&e.end>time).sort((a,b)=>(a.date+a.start).localeCompare(b.date+b.start)).slice(0,limit);}

// Web NFC only handles NDEF records on compatible Android browsers.
function readerSupport({NDEFReader, isSecureContext, protocol} = {}) {
  if (!isSecureContext || protocol === 'file:') return {ok:false,reason:'Web NFC 需要在手机 Chrome 的 HTTPS 页面打开；本地 HTML 文件不支持。'};
  if (typeof NDEFReader !== 'function') return {ok:false,reason:'当前浏览器不支持 Web NFC。请用 Android 上的 Chrome 正常标签页打开。'};
  return {ok:true,reason:'浏览器支持 Web NFC 接口（实际权限还需现场验证）。'};
}
function nfcErrorMessage(error) {
  switch (error?.name) {
    case 'NotAllowedError': return 'NFC 授权被拒绝。保持 Chrome 在前台，检查 Chrome → 网站设置中的 NFC 权限、系统 NFC 开关，再从网页按钮重新发起扫描。';
    case 'NotSupportedError': return '设备或浏览器未提供兼容的 Web NFC 读取能力。系统 Tags 可以读取，也不代表 Chrome 一定可以读取。';
    case 'InvalidStateError': return '已有 NFC 扫描在运行，请先停止后重试。';
    case 'AbortError': return '已停止扫描。';
    case 'SecurityError': return '浏览器安全限制阻止了 NFC，请使用 HTTPS 页面并保持网页前台。';
    default: return '扫描启动失败，请确认已开启 NFC、网页处于前台，并检查浏览器权限。';
  }
}

const STORAGE='dorm-os-state-v1';
const $=id=>document.getElementById(id);
const newId=()=>globalThis.crypto?.randomUUID?.()||`local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,12)}`;
const esc=x=>String(x??'').replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
const fmtDate=date=>date?date.replace(/^(\d{4})-(\d{2})-(\d{2})$/,'$1/$2/$3'):'未设置日期';
let state;
try {const raw=localStorage.getItem(STORAGE);state=raw?safeState(JSON.parse(raw)):structuredClone(DEFAULT_STATE);} catch {state=structuredClone(DEFAULT_STATE);}
let taskSource='all',taskQuery='';
const auditFilter={source:'all',result:'all',from:'',through:''};
let page='ticktick',academicTab='notices',homeDayOffset=0,taskFilter='all',weather=null,weatherLoading=false,weatherError='',toastTimer=null;
let noticeFeed=null,noticeStatus='idle',noticeUpdatedAt='',noticeFilter='all',noticeQuery='',noticePartial=false,noticeFailure='';
let noticeReading=XiaoxuNotices.normalizeReading(null),noticeArchiveTime='',noticeApiTime='',noticeArchiveUsed=false,noticeApiUsed=false;
const NOTICE_ALERT_PREF='xiaoxu-notice-browser-alert-v1';
let noticeAlertsEnabled=false;
try{noticeAlertsEnabled=localStorage.getItem(NOTICE_ALERT_PREF)==='1';}catch{}
let deferredInstallPrompt=null;
let homeLayoutDraft=null;
let expandedNfcTagMenu='';
let timetableMode=matchMedia('(max-width:790px)').matches?'day':'week';
let timetableDay=null;
let timetableWeekOffset=0;
let lifeTab='reminders';
let expandedLifeMenu='';
let pendingEncryptedBackup=null;
let pendingPlainBackup=null;
const timer={...normalizeFocusTimer(state.focusTimer),interval:null};
const nfc={phase:'idle',message:'尚未开始扫描',controller:null,reader:null,scanAttempt:0,lastRead:'',scene:'study',writeController:null,writeAttempt:0};
function persist(){try{localStorage.setItem(STORAGE,JSON.stringify(state));return true;}catch(err){console.error('保存 DORM OS 数据失败',err);toast('本地保存失败，请立即导出备份并检查浏览器存储空间');return false;}}
function log(text){state.events.push({at:new Date().toISOString(),text});state.events=state.events.slice(-80);}
function toast(message){const node=$('toast');node.textContent=message;node.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>node.classList.remove('show'),3400);}
/* Prototype undo interaction: only local personal completion state, never TickTick
 * or official submission status. Commit immediately; undo is an independent,
 * short-lived compensating local update, not a second persisted task store. */
const xuLocalUndo=new Map();
function removeLocalUndo(id){
 const entry=xuLocalUndo.get(id);
 if(!entry)return;
 clearTimeout(entry.timer);
 entry.node.remove();
 xuLocalUndo.delete(id);
 $('xuUndoStack').hidden=xuLocalUndo.size===0;
}
function showLocalUndo(task,previous,applied){
 removeLocalUndo(task.id);
 const stack=$('xuUndoStack'),row=document.createElement('div');
 row.className='xu-undo-toast';
 const message=document.createElement('span');
 message.setAttribute('role','status');
 message.textContent=(applied?'已完成：':'已恢复：')+task.title;
 const button=document.createElement('button');
 button.type='button';button.className='xu-toast-undo';button.textContent='撤销';
 button.setAttribute('aria-label','撤销任务操作：'+task.title);
 const entry={task,previous,applied,node:row,deadline:performance.now()+5000,timer:null};
 button.addEventListener('click',()=>{
  if(xuLocalUndo.get(task.id)!==entry)return;
  const current=state.tasks.find(item=>item.id===task.id);
  if(performance.now()>entry.deadline||current!==task||current.done!==applied){removeLocalUndo(task.id);return;}
  const events=state.events.slice();
  current.done=previous;
  log('撤销个人任务状态：'+current.title);
  if(!persist()){current.done=applied;state.events=events;return;}
  removeLocalUndo(task.id);
  render();toast('已撤销个人任务操作');
 });
 row.append(message,button);stack.append(row);stack.hidden=false;
 xuLocalUndo.set(task.id,entry);
 entry.timer=setTimeout(()=>{if(xuLocalUndo.get(task.id)===entry)removeLocalUndo(task.id);},5000);
}
function pruneLocalUndo(){
 for(const [id,entry] of xuLocalUndo){
  const current=state.tasks.find(item=>item.id===id);
  if(current!==entry.task||Boolean(current.done)!==entry.applied)removeLocalUndo(id);
 }
}
function setLocalTaskDone(control){
 const task=state.tasks.find(item=>item.id===control.dataset.taskToggle);
 if(!task)return;
 const previous=Boolean(task.done),applied=Boolean(control.checked);
 if(previous===applied)return;
 const events=state.events.slice();
 task.done=applied;
 log((applied?'完成':'恢复')+'任务：'+task.title);
 if(!persist()){task.done=previous;state.events=events;control.checked=previous;return;}
 showLocalUndo(task,previous,applied);
 if(page==='dashboard'){
  control.closest('.x-v7-task-preview')?.classList.add('is-completing');
  setTimeout(()=>{if(page==='dashboard')render();},200);
 }else render();
}

function download(name,content,type='application/json'){const blob=new Blob([content],{type:`${type};charset=utf-8`});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
const now=()=>chinaParts();
const nameMap=XiaoxuWebRouter.names;
function globalSearchIndex(){
 const rows=[];
 const add=(type,id,title,detail,pageName,extra='',editable=false)=>{const searchable=[title,detail,extra].join(' ').normalize('NFKC').toLocaleLowerCase('zh-CN');rows.push({type,id:String(id),title,detail,pageName,searchable,editable});};
 for(const t of state.tasks)add('task',t.id,t.title,`${t.category} · ${t.due||'无截止日期'} · ${t.done?'已完成':'待完成'}`,'tasks',`${t.category} ${t.due}`,true);
 for(const c of state.classes)add('class',c.id,c.subject,`${WEEKDAYS[c.day]} · ${c.start}–${c.end} · ${c.location||'未填教室'}`,'timetable',`${c.location} ${c.start} ${c.end}`,true);
 for(const c of state.calendarEvents)add('calendar',c.id,c.subject,`${c.date} · ${c.start}–${c.end} · ${c.location||'未填地点'}`,'timetable',`${c.location} ${c.date} ${c.start}`,false);
 for(const c of state.campusLinks){let host='';try{host=new URL(c.url).hostname;}catch{}add('campus',c.id,c.name,`校园服务 · ${host}`,'campus',c.url,false);}
 for(const t of state.nfcTags){const health=nfcTagHealth(t);add('nfc',t.id,t.name,`${sceneLabel(t.scene)} · ${health.label}`,'nfc',`${health.detail} ${t.scene}`,true);}
 for(const r of state.reminders)add('reminder',r.id,r.text,`${r.due||'未设日期'} · ${r.done?'已完成':'待处理'}`,'life',r.due,true);
 for(const item of state.items)add('item',item.id,item.name,`存放位置：${item.place||'未设置'}`,'life',item.place,true);
 for(const link of state.sceneLinks){let host='';try{host=new URL(link.url).hostname;}catch{}add('sceneLink',link.id,link.name,`${sceneLabel(link.scene)} · ${host}`,'scenes',`${link.url} ${link.scene}`,true);}
 // The official notice feed is validated on ingestion; search only already loaded records.
 for(const n of noticeFeed||[])add('notice',n.url,n.title,`${n.group||'华水公开通知'} · ${n.sourceName||'华水官网'} · ${n.dateLabel||''}`,'academic',n.category,false);
 for(const kind of XiaoxuAcademic.TYPES)for(const r of XiaoxuAcademic.records(kind)){
  const key=kind+'|'+r.externalId;
  const route=kind==='schedule'?'timetable':kind==='assignments'?'tasks':'academic';
  add('academicRecord',key,r.title,'授权的'+kind+' · '+(r.course||r.term||''),route,r.location||'',false);
 }
 return rows;
}
// Real command routes projected from the supplied UI prototype, not sample data.
const XU_PALETTE_COMMANDS=Object.freeze([
 ['ticktick','打开滴答清单只读看板','任务 滴答 ticktick'],
 ['timetable','打开本周课表','课表 课程'],
 ['academic/notices','查看校内官方公告','学业 通知 公告'],
 ['academic/grades','查看成绩','学业 教务 成绩'],
 ['academic/exams','查看考试安排','学业 教务 考试'],
 ['reconcile','打开任务对账','任务 对账'],
 ['settings','打开数据连接','连接 设置'],
 ['theme','切换深浅色主题','主题 外观 深色 浅色']
]);
function paletteCommands(query){
 const terms=query.split(/\s+/).filter(Boolean);
 const matches=XU_PALETTE_COMMANDS.filter(([,label,keywords])=>terms.every(term=>(label+' '+keywords).toLocaleLowerCase('zh-CN').includes(term)));
 return matches.length?'<div class="xu-command-list" aria-label="快捷命令">'+matches.map(([id,label])=>'<button type="button" class="xu-palette-item" data-search-open="command" data-search-id="'+esc(id)+'"><span>'+esc(label)+'</span><span aria-hidden="true">→</span></button>').join('')+'</div>':'';
}
function renderGlobalSearchResults(raw){
 const host=$('globalSearchResults');if(!host)return;
 const query=String(raw||'').trim().normalize('NFKC').toLocaleLowerCase('zh-CN');
 const commandMarkup=paletteCommands(query);
 if(!query){host.innerHTML=commandMarkup+`<div class='search-empty'><strong>搜索你的个人资料</strong><span>支持任务、课程、生活资料、NFC 标签、场景入口与已加载的华水公开通知。</span><small>搜索在本地处理已加载内容，不上传关键词；官方通知仍通过现有可信来源获取。</small></div>`;return;}
 const terms=query.split(/\s+/).filter(Boolean);
 const matches=globalSearchIndex().filter(row=>terms.every(term=>row.searchable.includes(term))).sort((a,b)=>Number(b.title.normalize('NFKC').toLocaleLowerCase('zh-CN').startsWith(query))-Number(a.title.normalize('NFKC').toLocaleLowerCase('zh-CN').startsWith(query))||a.title.localeCompare(b.title,'zh-CN'));
 if(!matches.length&&commandMarkup){host.innerHTML=commandMarkup;return;}
 if(!matches.length){host.innerHTML=`<div class='search-empty'><strong>没有找到匹配内容</strong><span>试试更短的关键词，或检查是否已在对应页面登记。</span></div>`;return;}
 const labels={task:'任务',class:'每周课程',calendar:'日期课程',campus:'校园服务',nfc:'NFC 标签',reminder:'生活提醒',item:'个人物品',sceneLink:'场景入口',notice:'公开通知',academicRecord:'已授权学业'};
 host.innerHTML=commandMarkup+matches.slice(0,40).map(row=>`<article class='search-result'><div class='search-result-main'><div class='search-result-title'>${badge(labels[row.type])}<strong>${esc(row.title)}</strong></div><small>${esc(row.detail)}</small></div><div class='search-result-actions'><button type='button' class='secondary' data-search-open='${row.type}' data-search-id='${esc(row.id)}'>打开</button>${row.editable?`<button type='button' class='action-link' data-search-edit='${row.type}' data-search-id='${esc(row.id)}'>编辑</button>`:''}</div></article>`).join('')+(matches.length>40?`<p class='tiny muted search-limit'>共找到 ${matches.length} 条，当前显示前 40 条。请继续输入缩小范围。</p>`:'');
}
function openGlobalSearch(){
 const dialog=$('editor');
 if(dialog.open){if(dialog.classList.contains('search-editor'))$('globalSearchInput')?.focus();else toast('请先保存或关闭当前编辑窗口');return;}
 $('editorContent').innerHTML=`<section class='search-panel' aria-label='全站搜索'><div class='search-heading'><div><span class='eyebrow'>校序 · COMMAND PALETTE</span><h2>全站搜索</h2><p class='small muted'>搜索个人资料，或直接跳转页面与切换主题</p></div><button type='button' class='secondary' data-action='close-modal'>关闭</button></div><label class='search-label' for='globalSearchInput'>搜索关键词</label><input id='globalSearchInput' type='search' maxlength='80' autocomplete='off' placeholder='输入命令、课程、任务或公告关键词'><div class='search-hint'><span>输入关键词即时筛选</span><span class='xu-cmd-keys search-dialog-kbd'><kbd>↑↓</kbd> 选择 · <kbd>↵</kbd> 执行 · <kbd>Esc</kbd> 关闭</span></div><div id='globalSearchResults' class='search-results' aria-live='polite'></div></section>`;
 dialog.classList.remove('form-editor','home-layout-dialog');dialog.classList.add('search-editor');dialog.setAttribute('aria-label','全站搜索');dialog.showModal();
 const input=$('globalSearchInput');let gsComp=false;input.addEventListener('compositionstart',()=>{gsComp=true;});input.addEventListener('compositionend',()=>{gsComp=false;renderGlobalSearchResults(input.value);});input.addEventListener('input',()=>{if(!gsComp)renderGlobalSearchResults(input.value);});
 renderGlobalSearchResults('');input.focus();
}
function navigateSearchResult(type,id,edit=false){
 if(type==='command'){
  if(!XU_PALETTE_COMMANDS.some(command=>command[0]===id))return;
  $('editor').close();$('editor').classList.remove('search-editor');
  if(id==='theme'){state.settings.theme=state.settings.theme==='light'?'dark':'light';persist();applyTheme();return;}
  setPage(id);return;
 }
 const pages={task:'tasks',class:'timetable',calendar:'timetable',campus:'campus',nfc:'nfc',reminder:'life',item:'life',sceneLink:'scenes',notice:'academic',academicRecord:'academic'};
 const targetPage=pages[type];if(!targetPage)return;
 if(type==='academicRecord'){
   const kind=id.split('|')[0];
   if(kind==='schedule'){ $('editor').close();$('editor').classList.remove('search-editor');setPage('timetable');return; }
   if(kind==='assignments'){ $('editor').close();$('editor').classList.remove('search-editor');setPage('tasks');return; }
   academicTab=kind==='second-class'?'second':kind==='grades'?'grades':'exams';
 }
 if(type==='notice'){
   const found=(noticeFeed||[]).find(n=>n.url===id);
   if(!found)return;
   academicTab='notices';noticeFilter='all';noticeQuery=found.title;
 }
 $('editor').close();$('editor').classList.remove('search-editor');setPage(targetPage==='academic'?'academic/'+academicTab:targetPage);
 if(!edit)return;
 if(type==='task')taskDialog(id);else if(type==='class')classDialog(id);else if(type==='reminder')reminderDialog(id);else if(type==='item')itemDialog(id);else if(type==='nfc')tagDialog(id);else if(type==='sceneLink')sceneLinkDialog(id);
}
function badge(text,tone=''){return `<span class="pill ${tone}">${esc(text)}</span>`;}
function titleBlock(over,title,sub,more=''){return `<div class="heading"><div><h1>${esc(title)}</h1>${sub?`<p class="small muted">${esc(sub)}</p>`:''}</div><div class="heading-side">${more}</div></div>`;}
function classRow(c){return `<div class="entry"><div class="entry-info"><div class="entry-title">${esc(c.subject)}</div><div class="entry-sub">${esc(c.start)}–${esc(c.end)}　${esc(c.location||'未填教室')}</div></div>${badge(WEEKDAYS[c.day])}</div>`;}
function taskRow(t,actions=true){
 const p=now(),overdue=!t.done&&t.due&&t.due<p.date;
 const platformNames={chaoxing:'学习通',ncwu:'教务',second_class:'第二课堂'};
 const platformStates={todo:'待提交',submitted:'已提交',graded:'已批阅',returned:'已退回',unknown:'状态未确认'};
 const origin=platformNames[t.source]||'个人';
 const detail=[origin,t.course||'',t.due?fmtDate(t.due)+(t.dueAt?' '+t.dueAt.slice(11,16):''):''].filter(Boolean).join(' · ');
 const status=t.source&&t.source!=='manual'?(platformStates[t.sourceStatus]||platformStates.unknown):'';
 return `<div class="task-item"><label class="x-v92-task-toggle"><input type="checkbox" data-task-toggle="${esc(t.id)}" ${t.done?'checked':''} aria-label="${t.done?'恢复待完成：':'标记本地完成：'}${esc(t.title)}"></label><div class="task-main ${t.done?'done':''}"><div class="entry-title">${esc(t.title)}</div><div class="entry-sub">${esc(detail)}${status?`<span class="task-platform-status"> · ${esc(status)}</span>`:''}</div></div>${t.done?badge('本地完成','green'):status==='已退回'?badge('需处理','orange'):overdue?badge('已逾期','orange'):t.due===p.date?badge('今天截止'):''}${actions?`<div class="task-actions"><button type="button" data-task-edit="${esc(t.id)}" class="icon-btn" aria-label="编辑任务">✎</button><button type="button" data-task-delete="${esc(t.id)}" class="icon-btn" aria-label="删除任务">×</button></div>`:''}</div>`;
}
function weatherCard(){const loc=CAMPUSES[state.settings.campus];let body;
if(weather){const info=weatherInfo(weather.code),stale=Date.now()-new Date(weather.fetchedAt).getTime()>60*60*1000;
  body=`<div class="weather-top"><div><div class="weather-temp">${Math.round(weather.temp)}°</div><div class="small muted">${esc(info.name)} · 体感 ${Math.round(weather.feels)}°</div></div><div class="weather-emoji" aria-hidden="true">${info.icon}</div></div><div class="weather-sub"><span>💧 降雨概率 ${Math.round(weather.rainChance)}%</span><span>🌡️ 最高 ${Math.round(weather.max)}° / 最低 ${Math.round(weather.min)}°</span></div><div class="notice ${stale?'warn':''}">${esc(weatherAdvice(weather))}</div><p class="tiny muted">${stale?'缓存数据 · ':''}最后同步：${new Date(weather.fetchedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}（北京时间）</p>`;
}else body=`<div class="empty">${weatherLoading?'正在获取实时天气…':'尚无天气数据。可点击刷新尝试联网获取。'}</div>${weatherError?`<p class="small muted">${esc(weatherError)}</p>`:''}`;
return `<section class="card home-panel home-widget" data-home-widget="weather"><div class="card-header"><span class="card-title">☁ 天气 · ${esc(loc.city)}</span><button class="action-link" data-action="refresh-weather" type="button">${weatherLoading?'获取中…':'↻ 刷新'}</button></div>${body}</section>`;}

function workspaceTasks(filter='all',source=page==='tasks'?taskSource:'all'){
 return XiaoxuWorkspace.tasks({local:state.tasks,cloud:XiaoxuCloudTasks.displayRecords(),remote:XiaoxuAcademic.records('assignments')},{filter,source});
}
function workspaceTaskRow(row,actions=true){
 if(row.origin==='local'){const markup=taskRow(row.raw,actions);return actions?markup:markup.replace('class="task-item"','class="task-item x-v7-task-preview"').replace('<div class="entry-title">'+esc(row.title)+'</div>','<button type="button" class="entry-title xu-task-title" data-task-edit="'+esc(row.id)+'">'+esc(row.title)+'</button>');}
 const platform=({todo:'平台待交',submitted:'平台已提交',graded:'平台已批阅',returned:'平台已退回',unknown:'平台状态未核实'})[row.platformStatus]||'平台状态未核实';
 const due=row.dueAt?new Date(row.dueAt).toLocaleString('zh-CN',{timeZone:TZ}):row.due?fmtDate(row.due)+'（时间未知）':'截止时间未核实';
 const isRemote=row.origin==='remote',manual=row.raw.kind==='manual';
 return '<div class="task-item '+(isRemote?'xu-private-task':'xu-cloud-task')+'" data-origin="'+(isRemote?'remote-readonly':'cloud-workspace')+'">'
  +'<div class="task-main '+(row.done?'done':'')+'"><div class="entry-title">'+esc(row.title)+'</div><div class="entry-sub">'
  +esc([XiaoxuWorkspace.names[row.source]||row.source,row.course,due].filter(Boolean).join(' · '))
  +(!manual?' · '+esc(platform):'')+'</div></div>'
  +(isRemote?'<span class="pill">只读记录</span>':
   (manual&&actions?'<button type="button" class="secondary" data-action="cloud-edit:'+esc(row.id)+'">编辑</button>':'')
   +'<button type="button" class="secondary" data-action="cloud-toggle:'+esc(row.id)+':'+(row.done?'todo':'done')+'">'+(row.done?'恢复待办':'标记完成')+'</button>')+'</div>';
}
function homeWidgetContent(id,courseView){
 if(id==='timetable'){
  const {courses,date,next,tabs}=courseView;
  const others=courses.filter(course=>course!==next);
  const hasSchoolSchedule=XiaoxuAcademic.hasData('schedule');
  return `<section class="card home-panel home-widget xu-course-brief" data-home-widget="timetable">
   <div class="card-header"><div class="xu-card-head-left"><h2 class="card-title">${['今日课程','明日课程','后天课程'][homeDayOffset]} <small>${courses.length} 节 · ${esc(fmtDate(date))}</small></h2></div><div class="xu-card-head-right"><div class="x-v7-day-selector" role="group" aria-label="选择日程日期">${tabs}</div><button type="button" class="action-link" data-page="timetable">完整课表 →</button></div></div>
   ${next?`<div class="x-v91-next-area"><button type="button" class="x-v91-next-summary" data-page="timetable"><span><small>${['当前 / 下一节','明日首节','后天首节'][homeDayOffset]}</small><strong>${esc(next.subject)}</strong><span>${esc(next.start)}–${esc(next.end)} · ${esc(next.location||'教室未填写')}</span></span><span aria-hidden="true">→</span></button></div>`:''}
   ${courses.length?others.slice(0,next?3:4).map(classRow).join(''):`<div class="friendly-empty x-v91-course-empty"><strong>暂无已登记课程</strong><span>${hasSchoolSchedule?'学校课表已保存，可在完整课表查看原始节次。':'可在课表页导入，或手动添加课程。'}</span><button type="button" class="secondary" data-action="add-class">添加课程</button></div>`}
  </section>`;
 }
 if(id==='tasks'){
  const rows=workspaceTasks('open');
  return `<section class="card home-panel home-widget" data-home-widget="tasks"><div class="card-header"><span class="card-title">近期待办 <small>${rows.length} 项</small></span><button type="button" class="action-link" data-page="review">审核消息 →</button><button class="action-link" data-page="tasks">全部任务 →</button></div>${rows.length?rows.slice(0,4).map(r=>workspaceTaskRow(r,false)).join(''):'<div class="friendly-empty xu-task-empty"><span>暂无待办</span><button type="button" class="secondary" data-action="add-task">添加任务</button></div>'}</section>`;
 }
 if(id==='focus')return `<section class="card home-panel home-widget focus-widget ${timer.running?'is-running':''}" data-home-widget="focus"><div class="card-header"><span class="card-title"><span class="xu-focus-dot" aria-hidden="true"></span>专注计时</span><div class="focus-widget-durations" role="group" aria-label="专注时长">${[15,25,45].map(n=>`<button type="button" class="focus-dur-chip" data-timer-duration="${n}" aria-pressed="${timer.duration===n}">${n}分钟</button>`).join('')}</div></div><div class="xu-focus-ring-wrap"><svg class="xu-focus-ring" viewBox="0 0 120 120" aria-hidden="true"><circle class="xu-focus-ring-bg" cx="60" cy="60" r="54"></circle><circle class="xu-focus-ring-fg" cx="60" cy="60" r="54"></circle></svg><div class="focus-widget-time" id="timerDisplay" role="timer" aria-live="off">${timerText()}</div></div><div class="focus-widget-actions"><button type="button" class="primary" data-action="timer-toggle">${timer.running?'暂停专注':'开始专注'}</button><button type="button" class="secondary" data-action="timer-reset">重置</button></div></section>`;
 if(id==='life'){
  const rem=state.reminders.filter(x=>!x.done).length;
  return `<section class="card home-panel home-widget" data-home-widget="life"><div class="card-header"><span class="card-title">个人生活</span><button class="action-link" data-page="life">管理生活 →</button></div><div class="life-preview"><div><b>${rem}</b><span>待办提醒</span></div><div><b>${state.items.length}</b><span>我的物品</span></div><div><b>${state.nfcTags.length}</b><span>NFC 标签</span></div></div></section>`;
 }
 if(id==='weather')return weatherCard();
 return '';
}
function homeLayoutDialog(){
 homeLayoutDraft=normalizeHomeLayout(state.settings.homeLayout);
 openDialog('<div></div>');
 $('editor').classList.add('home-layout-dialog');
 renderHomeLayoutDialog();
}
function renderHomeLayoutDialog(){
 if(!homeLayoutDraft)return;
 const hidden=new Set(homeLayoutDraft.hidden);
 $('editorContent').innerHTML=`<section class="home-layout-editor"><div><span class="kicker">PERSONAL WORKSPACE</span><h2>自定义首页布局</h2><p class="small muted">调整首页模块的显示状态和排列顺序。设置只保存在当前浏览器。</p></div><div class="home-layout-list">${homeLayoutDraft.order.map((id,index)=>{const item=HOME_WIDGETS.find(x=>x.id===id),isHidden=hidden.has(id);return `<div class="home-layout-row ${isHidden?'is-hidden':''}"><div class="home-layout-copy"><strong>${esc(item.label)}${isHidden?' · 已隐藏':''}</strong><small>${esc(item.description)}</small></div><div class="home-layout-actions"><button type="button" class="secondary" data-home-widget-toggle="${id}" aria-pressed="${!isHidden}">${isHidden?'显示':'隐藏'}</button><button type="button" class="icon-btn" data-home-widget-up="${id}" aria-label="将${esc(item.label)}上移" ${index===0?'disabled':''}>↑</button><button type="button" class="icon-btn" data-home-widget-down="${id}" aria-label="将${esc(item.label)}下移" ${index===homeLayoutDraft.order.length-1?'disabled':''}>↓</button></div></div>`;}).join('')}</div><p class="tiny muted">至少保留一个首页模块。上下移动会改变桌面端和手机端的显示顺序。</p><div class="modal-actions"><button type="button" class="secondary" data-action="close-modal">取消</button><button type="button" class="secondary" data-action="home-layout-reset">恢复默认</button><button type="button" class="primary" data-action="home-layout-save">保存布局</button></div></section>`;
}
function saveHomeLayout(){
 if(!homeLayoutDraft)return;
 const next=normalizeHomeLayout(homeLayoutDraft);
 if(HOME_WIDGETS.every(x=>next.hidden.includes(x.id))){toast('至少保留一个首页模块');return;}
 const previous=state.settings.homeLayout;
 state.settings.homeLayout=next;
 if(!persist()){state.settings.homeLayout=previous;return;}
 homeLayoutDraft=null;$('editor').classList.remove('home-layout-dialog');$('editor').close();render();toast('首页布局已保存到当前浏览器');
}
function dashboard(){
 const today=now(),layout=normalizeHomeLayout(state.settings.homeLayout);
 const visible=layout.order.filter(id=>!layout.hidden.includes(id));
 const showCourses=visible.includes('timetable');
 const showTasks=visible.includes('tasks');
 const showFocus=visible.includes('focus');
 const showWeather=visible.includes('weather');
 const extras=visible.filter(id=>!['timetable','tasks','focus','weather'].includes(id));
 const date=addDays(today.date,homeDayOffset);
 const courses=XiaoxuWorkspace.courses(state,date,weekday(date));
 const next=courses.find(c=>homeDayOffset!==0||c.end>today.time);
 const tabs=['今天','明天','后天'].map((label,n)=>
  '<button type="button" class="x-v7-day-chip '+(homeDayOffset===n?'selected':'')+'" data-home-day="'+n+'" aria-pressed="'+(homeDayOffset===n)+'">'+label+'</button>'
 ).join('');
 const openTasks=workspaceTasks('open');
 const datedOpenCount=openTasks.filter(t=>t.due).length;
 const unreadNotices=publicUnread();
 const totalNotices=Array.isArray(noticeFeed)?noticeFeed.length:0;
 const campusMeta=CAMPUSES[state.settings.campus];
 const hour=Number(today.time.slice(0,2));
 const greeting=hour<6?'夜深了':hour<11?'上午好':hour<14?'中午好':hour<18?'下午好':'晚上好';
 const wInfo=weather?weatherInfo(weather.code):null;
 const weatherLine=weather?`${Math.round(weather.temp)}° ${wInfo.name}（体感 ${Math.round(weather.feels)}°）· ${weatherAdvice(weather)}`:(weatherLoading?'正在获取实时天气…':'点击刷新实时天气');
 const courseOthers=courses.filter(c=>c!==next);
 const showNoticeStatus=!noticeFeed?.length||noticeStatus==='error';
 const noticeStatusLine=showNoticeStatus?'<p class="small muted" role="status">'+esc(publicNoticeState())+'</p>':'';
 const timetableBlock=showCourses?`<section class="xu-sec" data-home-widget="timetable"><div class="xu-grid">
   <div class="xu-col-left">
    <h2 class="card-title">${['今日课程安排','明日课程安排','后天课程安排'][homeDayOffset]}</h2>
    <p class="small muted">${esc(fmtDate(date))} · 共 ${courses.length} 节</p>
    <div style="margin:14px 0"><div class="x-v7-day-selector" role="group" aria-label="选择日程日期">${tabs}</div></div>
    <div class="button-row"><button type="button" class="secondary" data-action="add-class">＋ 添加课程</button><button type="button" class="action-link" data-page="timetable">完整课表 →</button></div>
   </div>
   <div class="xu-col-right">
    ${next?`<button type="button" class="x-v91-next-summary" data-page="timetable"><span><small>${['NEXT / 当前或下一节','NEXT / 明日首节','NEXT / 后天首节'][homeDayOffset]}</small><strong>${esc(next.subject)}</strong><span>${esc(next.start)}–${esc(next.end)} · ${esc(next.location||'教室未填写')}</span></span><span aria-hidden="true">→</span></button>`:''}
    ${courses.length?(courseOthers.length?courseOthers.slice(0,4).map(classRow).join(''):''):`<div class="friendly-empty x-v91-course-empty"><strong>暂无已登记课程</strong><span>可在课表页导入 .ics / CSV，或手动添加。</span><button type="button" class="secondary" data-action="add-class" style="margin-top:8px">＋ 添加课程</button></div>`}
   </div></div>
  </section>`:'';
 const tasksBand=(showFocus||showTasks)?`<section class="xu-band-bleed">
   <div class="xu-grid">
    ${showTasks?`<div class="${showFocus?'xu-col-right xu-col-divider':'xu-col-full'}" data-home-widget="tasks">
     <div class="card-header"><h2>近期重点待办 <small class="xu-mono muted" style="font-size:13px;font-weight:500">${openTasks.length} 项</small></h2><div class="button-row"><button type="button" class="action-link" data-page="review">审核消息</button><button type="button" class="action-link" data-page="tasks">全部任务 →</button></div></div>
     ${openTasks.length?openTasks.slice(0,4).map(r=>workspaceTaskRow(r,false)).join(''):'<div class="friendly-empty">暂无待办任务。<button type="button" class="action-link" data-action="add-task" style="margin-left:8px">＋ 立即添加</button></div>'}
    </div>`:''}
    ${showFocus?`<div class="${showTasks?'xu-col-left':'xu-col-full'}">${homeWidgetContent('focus')}</div>`:''}
   </div>
  </section>`:'';
 const tasksFirst=showTasks&&(!showCourses||visible.indexOf('tasks')<visible.indexOf('timetable'));
 const mainWidgetsHtml=tasksFirst?(tasksBand+timetableBlock):(timetableBlock+tasksBand);
 return `<header class="v4-hero x-v7-home-intro">
   <div class="xu-grid"><div class="xu-col-hero-text">
    <h1>${greeting}，欢迎回到校序</h1>
    <p class="xu-deck">${esc(campusMeta.city)} · ${esc(campusMeta.name)} · ${esc(fmtDate(today.date))} ${WEEKDAYS[today.day]} · ${esc(weatherLine)}</p>
    <div class="xu-hero-actions"><a class="primary" href="#ticktick">进入滴答看板 →</a><button type="button" class="secondary" data-action="toggle-campus">切换校区</button><button type="button" class="secondary" data-action="home-layout">调整布局</button></div>
   </div>
   <div class="xu-col-hero-num">
    <div class="xu-hero-num">${openTasks.length}<small>项待办</small></div>
    <p class="xu-hero-num-cap">${datedOpenCount?datedOpenCount+' 项含明确截止时间 · ':''}今日 ${courses.length} 节课程 · 公开通知 ${totalNotices} 条。</p>
   </div></div>
  </header>
  <section class="xu-verdict-strip" aria-label="今日关键概览">
   <div class="xu-verdict-item">
    <span class="xu-verdict-kicker">01 / ${['今日课程','明日课程','后天课程'][homeDayOffset]}</span>
    <h3><b>${courses.length}</b> 节排课</h3>
    <p>${next?'下一节：'+esc(next.start+'–'+next.end+' '+next.subject)+'（'+esc(next.location||'教室未填')+'）':'当前时段暂无待上课程，可前往课表导入或新增。'}</p>
    <div class="xu-verdict-foot"><button type="button" class="action-link" data-page="timetable">完整课表 →</button></div>
   </div>
   <div class="xu-verdict-item">
    <span class="xu-verdict-kicker">02 / 待办任务</span>
    <h3><b>${openTasks.length}</b> 项待处理</h3>
    <p>${datedOpenCount?datedOpenCount+' 项已标记明确截止时间，建议优先处理或对照滴答看板核验。':'个人待办、学习通作业与滴答清单统一在此汇总。'}</p>
    <div class="xu-verdict-foot"><button type="button" class="action-link" data-page="tasks">任务中心 →</button><a class="action-link" href="#reconcile">任务对账</a></div>
   </div>
   <div class="xu-verdict-item" ${showWeather?'data-home-widget="weather"':''}>
    <span class="xu-verdict-kicker">03 / 天气与教务通知</span>
    <h3><b>${weather?Math.round(weather.temp)+'°':(unreadNotices||totalNotices)}</b> ${weather?esc(wInfo.name):'条公开通知'}</h3>
    <p>${esc(campusMeta.name)} · 已同步 ${totalNotices} 条教务公开通知${unreadNotices?'，其中 '+unreadNotices+' 条未读':''}。</p>
    <div class="xu-verdict-foot"><button type="button" class="action-link" data-page="academic">教务中心 →</button><button type="button" class="action-link" data-action="refresh-weather">刷新天气</button></div>
   </div>
  </section>
  <div class="home-widget-grid v4-main-widgets x-v7-home-grid">${mainWidgetsHtml}</div>
  <section class="xu-sec xu-grid">
   <aside class="xu-col-left" aria-label="校园信息">
    <h2>校园通知与服务入口</h2>
    <p class="small muted">官方直达链接与常用工作流，全部只读核验、不留存学校密码。</p>
    <div style="margin-top:14px">${campusOfficialLinks()}</div>
    <div class="xu-quick-pills"><a href="#academic/exams">考试安排</a><a href="#academic/grades">成绩查询</a><a href="#reconcile">任务对账</a><a href="#settings">数据连接</a></div>
   </aside>
   <div class="xu-col-right x-v7-home-notices">
    <div class="card-header"><span class="card-title">最新公开通知</span><a class="action-link" href="#academic/notices">全部通知 →</a></div>
    ${noticeStatusLine}${noticeFeed?.length?publicNoticeList(4,{filter:'all',query:''}):''}
   </div>
  </section>
  ${extras.length?`<section class="xu-sec">${extras.map(id=>homeWidgetContent(id)).join('')}</section>`:''}`;
}

const sceneDefs=[{id:'study',icon:'📘',label:'学习模式',desc:'任务看板 + 专注计时器'},{id:'rest',icon:'🌙',label:'休息模式',desc:'休息提示 + 低干扰'},{id:'dev',icon:'💻',label:'开发模式',desc:'开发项目快捷入口'},{id:'away',icon:'🎒',label:'出门模式',desc:'天气 + 上课物品清单'}];
const AWAY_ITEMS=[{"id":"keys","name":"钥匙"},{"id":"campusCard","name":"校园卡"},{"id":"phone","name":"手机"},{"id":"water","name":"水杯"},{"id":"studyMaterials","name":"今日学习用品"},{"id":"earphones","name":"耳机"}];
function awayChecksForDate(data,date){
  return data?.date===date&&Array.isArray(data.checked)?data.checked:[];
}
function awayChecklistPanel(){
  const today=now().date, checked=awayChecksForDate(state.awayChecklist,today);
  return `<div class="small muted" style="margin:12px 0">今日出门清单 · 已确认 ${checked.length}/${AWAY_ITEMS.length}</div><div class="away-checklist">${AWAY_ITEMS.map(item=>`<label class="away-check"><input type="checkbox" data-away-check="${item.id}" ${checked.includes(item.id)?'checked':''}><span>${esc(item.name)}</span></label>`).join('')}</div><p class="tiny muted">仅在本浏览器保存；按北京时间自然日重置，不会自动控制其他设备。</p>`;
}
function personalSceneUrl(scene){
  if(!sceneDefs.some(x=>x.id===scene))return '';
  const url=new URL(location.pathname,location.origin);
  url.searchParams.set('dormScene',scene);
  url.hash='scenes';
  return url.href;
}
async function copyPersonalSceneLink(){
  const url=personalSceneUrl(state.scene);
  if(!url){toast('请先选择一个场景');return;}
  try{
    await navigator.clipboard.writeText(url);
    toast('已复制场景链接，可用于手机快捷方式或 NFC 标签');
  }catch{window.prompt('复制以下场景链接：',url);}
}
const sceneLabel=id=>({'none':'未选择','study':'学习模式','rest':'休息模式','dev':'开发模式','away':'出门模式'})[id]||'未选择';
function sceneQuickLinks(scene) {
  const entries=state.sceneLinks.filter(x=>x.scene===scene);
  return `<section class="card wide"><div class="card-header"><span class="card-title">场景快捷入口</span><button class="secondary" type="button" data-action="scene-link-add">＋ 添加入口</button></div>
  ${entries.length?entries.map(x=>`<div class="entry"><div class="entry-info"><div class="entry-title">${esc(x.name)}</div><div class="entry-sub">${esc(new URL(x.url).hostname)}</div></div><div class="tag-operations"><a class="secondary" href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">打开 ↗</a><button type="button" class="secondary" data-scene-link-edit="${esc(x.id)}">编辑</button><button type="button" class="action-link danger-btn" data-scene-link-delete="${esc(x.id)}">删除</button></div></div>`).join(''):'<div class="friendly-empty">当前场景暂无自定义入口。可以添加课程资料、个人工具或项目页面。</div>'}
  <p class="tiny muted">外部链接仅在你点击「打开」后访问；NFC 切换场景不会自动打开其他网站。不要添加包含私人凭据的网址。</p></section>`;
}
function sceneLinkDialog(id) {
  const entry=state.sceneLinks.find(x=>x.id===id);
  const active=sceneDefs.some(x=>x.id===state.scene)?state.scene:'study';
  const options=sceneDefs.map(x=>`<option value="${x.id}" ${(entry?.scene||active)===x.id?'selected':''}>${esc(x.label)}</option>`).join('');
  openDialog(formFrame(entry?'编辑快捷入口':'添加快捷入口',`<input type="hidden" name="id" value="${esc(entry?.id||'')}"><div class="form-field"><label for="sceneLinkScene">所属场景</label><select id="sceneLinkScene" name="scene">${options}</select></div><div class="form-field"><label for="sceneLinkName">名称</label><input id="sceneLinkName" name="name" maxlength="50" required placeholder="例如：高数课程资料" value="${esc(entry?.name||'')}"></div><div class="form-field"><label for="sceneLinkUrl">HTTPS 地址</label><input id="sceneLinkUrl" name="url" type="url" maxlength="400" required placeholder="https://example.com" value="${esc(entry?.url||'')}"></div><p class="small muted">地址不能包含密码和常见密钥参数。仅主动点击后打开外部网页。</p>`,'scene-link'));
}
function saveSceneLinkForm(d) {
  const id=String(d.get('id')||'');
  const name=String(d.get('name')||'').trim().slice(0,50);
  const url=validSceneLinkUrl(d.get('url')),scene=String(d.get('scene')||'');
  if(!name||!url||!sceneDefs.some(x=>x.id===scene)){toast('请填写场景、名称和有效 HTTPS 地址');return;}
  const item=state.sceneLinks.find(x=>x.id===id);
  if(!item&&state.sceneLinks.length>=40){toast('快捷入口最多 40 个');return;}
  if(!item&&state.sceneLinks.filter(x=>x.scene===scene).length>=10){toast('每个场景最多 10 个入口');return;}
  if(item){item.scene=scene;item.name=name;item.url=url;}else state.sceneLinks.push({id:newId(),scene,name,url});
  log(`${item?'修改':'新增'}场景入口：${name}`);
  if(!persist())return;
  $('editor').close();render();toast('快捷入口已保存');
}
function sceneButtons(){return `<div class="scene-row v4-scene-grid">${sceneDefs.map(x=>`<button type="button" class="scene-btn ${state.scene===x.id?'selected':''}" data-scene="${x.id}" aria-pressed="${state.scene===x.id}"><b aria-hidden="true">${x.icon}</b><span>${esc(x.label.replace('模式',''))}</span></button>`).join('')}</div>`;}
function studyPage(){
 const p=now(),today=classForDay(state.classes,p.day),next=upcomingClass(state.classes,p.day,p.time);
 const pending=state.tasks.filter(item=>!item.done).sort((a,b)=>(a.due||'9999').localeCompare(b.due||'9999'));
 return `<div class="v41-study-head"><div><h1>学习中心</h1><p>今天的课程与任务</p></div><button type="button" class="primary" data-action="add-task">＋ 新增任务</button></div>
 <div class="v41-study-grid">
  <section class="card v41-study-panel"><div class="card-header"><span class="card-title">今日课程</span><button type="button" class="action-link" data-page="timetable">完整课表 ›</button></div>
   ${today.length?today.slice(0,4).map(classRow).join(''):'<div class="friendly-empty">今天还没有登记课程。</div>'}
   ${next?`<p class="v41-study-foot">下一节：${esc(next.subject)} · ${esc(next.start)}</p>`:''}
  </section>
  <section class="card v41-study-panel"><div class="card-header"><span class="card-title">待完成任务 <small>${pending.length} 项</small></span><button type="button" class="action-link" data-page="tasks">全部任务 ›</button></div>
   ${pending.length?pending.slice(0,4).map(t=>taskRow(t,false)).join(''):'<div class="friendly-empty">待办已清空，可添加新的学习任务。</div>'}
  </section>
 </div>
 <section class="v41-study-more"><button type="button" class="v41-more-link" data-page="timetable"><span aria-hidden="true">▦</span><span><strong>课表管理</strong><small>课程编辑、CSV / ICS 导入</small></span><b aria-hidden="true">›</b></button>
 <button type="button" class="v41-more-link" data-page="tasks"><span aria-hidden="true">☑</span><span><strong>任务中心</strong><small>截止日、完成状态和日历导出</small></span><b aria-hidden="true">›</b></button>
 <button type="button" class="v41-more-link" data-page="campus"><span aria-hidden="true">🎓</span><span><strong>校园服务</strong><small>学校官方入口与常用链接</small></span><b aria-hidden="true">›</b></button></section>`;
}
function timetableCourseCard(c){
 return `<div class="class-card v42-class-card"><div class="xu-tt-timebox" aria-hidden="true"><b>${esc(c.start)}</b><span>${esc(c.end)}</span></div><div class="v42-class-description"><strong>${esc(c.subject)}</strong><span class="class-time">${esc(c.start)}–${esc(c.end)}</span><span class="v42-class-location">${esc(c.location||'未填写教室')}</span></div><div class="v42-class-actions"><button type="button" class="secondary" data-class-edit="${esc(c.id)}">编辑</button><details class="v42-row-more"><summary aria-label="更多 ${esc(c.subject)} 操作">更多</summary><div class="v42-row-menu"><button type="button" class="secondary danger-btn" data-class-delete="${esc(c.id)}">删除课程</button></div></details></div></div>`;
}
function calendarCourseCard(c){return `<div class="class-card v42-class-card" aria-label="按日期导入的课程"><div class="xu-tt-timebox" aria-hidden="true"><b>${esc(c.start)}</b><span>${esc(c.end)}</span></div><div class="v42-class-description"><strong>${esc(c.subject)}</strong><span class="class-time">${esc(c.start)}–${esc(c.end)}</span><span class="v42-class-location">${esc(c.location||"未填写教室")}</span><small>${esc(c.date)} · 日期导入</small></div></div>`;}
function timetableDayPanel(day,weekStart){
 const p=now(),date=addDays(weekStart,(day+6)%7),arr=XiaoxuWorkspace.courses(state,date,day);
 return `<section class="weekday v42-day-card ${p.date===date?'today':''}" aria-label="${WEEKDAYS[day]}课程"><div class="weekday-title"><strong>${WEEKDAYS[day]}</strong>${p.date===date?badge('今天','green'):badge(arr.length+' 节')}</div>${arr.length?arr.map(c=>c.origin==='calendar'?calendarCourseCard(c):timetableCourseCard(c)).join(''):'<div class="v42-week-empty">暂无课程</div>'}</section>`;
}
function timetableViewMarkup(p,weekStart){
 const day=timetableDay===null?p.day:timetableDay,days=[1,2,3,4,5,6,0];
 return `${timetableMode==='day'?`<div class="v42-day-picker" role="group" aria-label="选择星期">${days.map(d=>`<button type="button" data-timetable-day="${d}" class="${day===d?'selected':''}" aria-pressed="${day===d}">${WEEKDAYS[d].slice(1)}${d===p.day?'<span>·</span>':''}</button>`).join('')}</div><div class="v42-day-content">${timetableDayPanel(day,weekStart)}</div>`:`<div class="weekday-grid v42-week-grid">${days.map(d=>timetableDayPanel(d,weekStart)).join('')}</div>`}`;
}
/* Keep official academic schedule, imports and panels mounted when only the
 * local day/week window changes. Change just the calendar view and controls. */
function patchTimetableView(dayOnly=false){
 if(page!=='timetable')return false;
 const app=$('app'),active=app?.querySelector('[data-timetable-view]');
 const modes=app?.querySelectorAll('.v42-segments [data-timetable-mode]');
 const week=app?.querySelector('[aria-label="课表周次"]');
 const range=week?.querySelector('[data-timetable-range]');
 const reset=week?.querySelector('[data-timetable-week="0"]');
 if(!active||modes?.length!==2||!range||!reset)return false;
 const p=now(),weekStart=addDays(p.date,-((p.day+6)%7)+timetableWeekOffset*7);
 range.textContent=fmtDate(weekStart)+' – '+fmtDate(addDays(weekStart,6))+(timetableWeekOffset===0?' · 本周':'');
 reset.hidden=timetableWeekOffset===0;
 modes.forEach(button=>{
  const selected=button.dataset.timetableMode===timetableMode;
  button.classList.toggle('active',selected);
  button.setAttribute('aria-pressed',String(selected));
 });
 const dayContent=dayOnly&&timetableMode==='day'?active.querySelector('.v42-day-content'):null;
 const dayButtons=dayContent?active.querySelectorAll('[data-timetable-day]'):null;
 if(dayContent&&dayButtons?.length===7){
  const day=timetableDay===null?p.day:timetableDay;
  dayContent.innerHTML=timetableDayPanel(day,weekStart);
  dayButtons.forEach(button=>{
   const selected=Number(button.dataset.timetableDay)===day;
   button.classList.toggle('selected',selected);
   button.setAttribute('aria-pressed',String(selected));
  });
  return true;
 }
 active.innerHTML=timetableViewMarkup(p,weekStart);
 return true;
}
function setTimetableMode(next){
 if(!['day','week'].includes(next)||timetableMode===next)return;
 timetableMode=next;
 if(!patchTimetableView())render();
}
function shiftTimetableWeek(move){
 if(!Number.isInteger(move)||![-1,0,1].includes(move))return;
 const next=move===0?0:Math.max(-52,Math.min(52,timetableWeekOffset+move));
 if(next===timetableWeekOffset)return;
 const wasReset=move===0&&document.activeElement?.matches?.('[data-timetable-week="0"]');
 timetableWeekOffset=next;
 if(!patchTimetableView())render();
 if(wasReset)$('app')?.querySelector('[data-timetable-week="1"]')?.focus({preventScroll:true});
}
function selectTimetableDay(chosen){
 if(!Number.isInteger(chosen)||chosen<0||chosen>6)return;
 if(timetableDay===chosen&&timetableMode==='day')return;
 timetableDay=chosen;
 const dayOnly=timetableMode==='day';
 timetableMode='day';
 if(!patchTimetableView(dayOnly))render();
}
function timetable(){
 const p=now(),weekStart=addDays(p.date,-((p.day+6)%7)+timetableWeekOffset*7);
 const weekTotal=[1,2,3,4,5,6,0].reduce((sum,d)=>sum+XiaoxuWorkspace.courses(state,addDays(weekStart,(d+6)%7),d).length,0);
 const sideCol=`<aside class="xu-split-side">
  <div><h2>本周排课概览</h2><p class="small muted">本地固定课程与导入的教务日历会按周合并显示，但分别存储、互不覆盖。</p>
  <div class="xu-stat-pair" style="margin-top:14px"><div><b>${state.classes.length}</b><span>每周固定</span></div><div><b>${state.calendarEvents.length}</b><span>日历导入</span></div></div></div>
  ${XiaoxuAcademic.panel('schedule')}
  ${state.calendarEvents.length?`<details class="v42-imported"><summary>按日期导入的课程 (${state.calendarEvents.length})</summary><section class="card">${calendarPreview(10)}</section></details>`:''}
 </aside>`;
 return `<header class="xu-grid">
  <div class="xu-col-hero-text">
   <h1>我的课表</h1>
   <p class="xu-deck">单日与整周排课视图，支持本地每周排课、CSV / iCalendar (.ics) 导入以及授权教务课表原始节次对照。</p>
   <div class="xu-hero-actions v42-schedule-toolbar">
    <div class="v42-segments" role="group" aria-label="课表视图"><button type="button" data-timetable-mode="day" aria-pressed="${timetableMode==='day'}" class="${timetableMode==='day'?'active':''}">日视图</button><button type="button" data-timetable-mode="week" aria-pressed="${timetableMode==='week'}" class="${timetableMode==='week'?'active':''}">周视图</button></div>
    <details class="v4-import-tools"><summary>导入课表 ›</summary><div class="v4-import-panel"><button type="button" data-action="csv-template" class="secondary">CSV 模板</button><button type="button" data-action="csv-import" class="secondary">导入 CSV</button><button type="button" data-action="ics-import" class="secondary">导入 .ics</button></div></details>
   </div>
  </div>
  <div class="xu-col-hero-num">
   <div class="xu-hero-num">${weekTotal}<small>节 / 周</small></div>
   <p class="xu-hero-num-cap">本地 ${state.classes.length} 节固定排课 · ${state.calendarEvents.length} 条日历课程。</p>
  </div>
 </header>
 <section class="xu-sec">
  <div class="xu-week-nav-bar" role="group" aria-label="课表周次"><button type="button" class="secondary" data-timetable-week="-1">‹ 上一周</button><span data-timetable-range aria-live="polite">${esc(fmtDate(weekStart))} – ${esc(fmtDate(addDays(weekStart,6)))}${timetableWeekOffset===0?" · 本周":""}</span><button type="button" class="secondary" data-timetable-week="1">下一周 ›</button><button type="button" class="secondary" data-timetable-week="0" ${timetableWeekOffset===0?'hidden':''}>回本周</button></div>
  <div class="xu-tt-layout">
   <div class="xu-split-main" data-timetable-view>${timetableViewMarkup(p,weekStart)}</div>
   ${sideCol}
  </div>
 </section>`;
}
function calendarPreview(limit=8){
  const t=now();const entries=upcomingCalendar(state.calendarEvents,t.date,t.time,limit);
  if(!entries.length)return `<div class="empty">${state.calendarEvents.length?'已导入日历，但当前没有后续课程。':'还没有导入教务日历。可从教务助手导出 .ics 文件后导入。'}</div>`;
  return entries.map(c=>`<div class="entry"><div class="entry-info"><div class="entry-title">${esc(c.subject)}</div><div class="entry-sub">${esc(c.date)} · ${esc(c.start)}–${esc(c.end)} · ${esc(c.location||'未填写教室')}</div></div>${badge('日历')}</div>`).join('');
}
function safeLink(name,url,hint=''){
  return `<a class="campus-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer"><div><strong>${esc(name)}</strong>${hint?`<span>${esc(hint)}</span>`:''}</div><span aria-hidden="true">↗</span></a>`;
}


// 校序官方公开公告：只读取固定 allowlist API，不读取学校登录会话。
const NOTICE_CACHE_KEY='xiaoxu-official-notice-cache-v3-verified-only';
const NOTICE_ARCHIVE_URL='/data/notices.json';
function restorePublicNotices(){
 if(noticeFeed)return;
 try{noticeReading=XiaoxuNotices.normalizeReading(JSON.parse(localStorage.getItem(XiaoxuNotices.READ_STORAGE)||'null'));}catch{}
 try{
  const cache=JSON.parse(localStorage.getItem(NOTICE_CACHE_KEY)||'null');
  if(cache&&Array.isArray(cache.items)&&cache.items.length<=240&&cache.items.every(x=>x.url===XiaoxuNotices.officialUrl(x.url))){
   noticeFeed=cache.items;noticeUpdatedAt=cache.fetchedAt||'';
   noticeArchiveTime=cache.archiveTime||'';noticeApiTime=cache.apiTime||'';
   noticeArchiveUsed=!!cache.archiveUsed;noticeApiUsed=!!cache.apiUsed;
   noticeStatus='stale';
  }
 }catch{}
}
function persistNoticeReading(){
 try{localStorage.setItem(XiaoxuNotices.READ_STORAGE,JSON.stringify(noticeReading));}catch{toast('通知状态未保存，浏览器存储空间可能已满');}
}
function publicUnread(){return noticeReading.unread.filter(url=>noticeFeed?.some(i=>i.url===url)).length;}
function publicNoticeItems(limit=18,{filter=noticeFilter,query:search=noticeQuery}={}){
 const query=search.trim().normalize('NFKC').toLocaleLowerCase('zh-CN');
 return (noticeFeed||[]).filter(item=>{
  const category=filter==='all'||(filter==='unread'?noticeReading.unread.includes(item.url):item.category===filter);
  const haystack=[item.title,item.sourceName,item.group,item.dateLabel].join(' ').normalize('NFKC').toLocaleLowerCase('zh-CN');
  return category&&(!query||haystack.includes(query));
 }).slice(0,limit);
}
function publicNoticeList(limit=18,options={}){
 const {query=noticeQuery,filter=noticeFilter}=options;
 const rows=publicNoticeItems(query?80:limit,{query,filter});
 return rows.length?'<div class="x-v7-notice-feed">'+rows.map(item=>{
  const unread=noticeReading.unread.includes(item.url);
  return '<div class="x-v7-notice-row'+(unread?' is-new':'')+'">'
  +'<a data-notice-open="'+esc(item.url)+'" class="x-v7-notice-item" href="'+esc(item.url)+'" target="_blank" rel="noopener noreferrer">'
  +'<span class="x-v7-notice-topic">'+(item.category==='exam'?'考试安排':esc(item.group||'教务通知'))+'</span>'
  +'<span class="x-v7-notice-title">'+esc(item.title)+(unread?' <em class="x-v7-unread-label">新</em>':'')+'</span>'
  +'<span class="x-v7-notice-date">'+esc(item.dateLabel||'日期以原文为准')+' <span aria-hidden="true">›</span></span></a>'
  +(unread&&limit>3?'<button type="button" class="x-v7-mark-read" data-notice-read="'+esc(item.url)+'">标记已读</button>':'')
  +'</div>';
 }).join('')+'</div>':
 '<p class="small muted">'+(query?'没有匹配的已核验通知，请调整关键词。':filter==='unread'?'没有未读新通知。':'没有该分类的已验证公告，请以学校官网为准。')+'</p>';
}
/* A notice category change only affects the controls and the results list.
 * Preserve the search input, active tab, and surrounding connection widgets. */
function selectNoticeFilter(next){
 if(!['all','unread','notice','exam'].includes(next)||noticeFilter===next)return;
 noticeFilter=next;
 const host=$('publicNoticeList');
 const buttons=$('app')?.querySelectorAll('[data-notice-filter]');
 if(page==='academic'&&academicTab==='notices'&&host&&buttons?.length===4){
  host.innerHTML=publicNoticeList();
  buttons.forEach(button=>{
   const selected=button.dataset.noticeFilter===next;
   button.classList.toggle('selected',selected);
   button.setAttribute('aria-pressed',String(selected));
  });
  return;
 }
 // Fall back to the existing full render if an old/incomplete DOM is present.
 render();
}
// An explicit user gesture is required to request Notification permission.
// This is a foreground page-check alert, NOT a server push subscription.
function canShowSchoolAlerts(){
 return isSecureContext&&'Notification' in window&&'serviceWorker' in navigator;
}
async function toggleNoticeBrowserAlerts(){
 if(noticeAlertsEnabled){
  noticeAlertsEnabled=false;
  try{localStorage.removeItem(NOTICE_ALERT_PREF);}catch{}
  render();toast('已关闭浏览器通知提醒');return;
 }
 if(!canShowSchoolAlerts()){toast('当前浏览器不支持安全的系统通知，请继续使用站内提醒');return;}
 let permission=Notification.permission;
 if(permission==='default')permission=await Notification.requestPermission();
 if(permission!=='granted'){toast('浏览器未授权通知，请在浏览器设置中开启权限');return;}
 noticeAlertsEnabled=true;
 try{localStorage.setItem(NOTICE_ALERT_PREF,'1');}catch{}
 render();toast('已开启：仅在校序页面检查到新公告时提醒');
}
async function showNewSchoolAlert(count){
 if(!noticeAlertsEnabled||!canShowSchoolAlerts()||Notification.permission!=='granted'||count<1)return;
 try{
  const worker=await navigator.serviceWorker.ready;
  await worker.showNotification('校序 · 教务有新通知',{
   body:'新发现 '+count+' 条学校公开通知，点击前往校序查看',
   tag:'xiaoxu-ncwu-new-notices',renotify:false,
   icon:'/icons/icon-192.png',
   data:{url:location.origin+'/#academic'}
  });
 }catch(error){console.warn('系统通知暂不可用，站内提醒仍有效',error);}
}

function publicNoticeState(){
 if(noticeStatus==='loading'&&!noticeFeed)return '正在核验官网实时公告和定时归档…';
 if(noticeStatus==='error')return noticeFeed?
  '刷新失败，以下为上次成功取得的缓存通知。':'当前无法读取学校官网，也没有有效的自动归档。';
 if(noticeStatus==='stale')return '上次成功获取的公开通知缓存；正在核验更新。';
 if(!noticeFeed)return '尚未获取到官方通知；也可以直接查看学校官网。';
 const origin=noticeApiUsed&&noticeArchiveUsed?'官网动态公告 + 定时归档':noticeArchiveUsed?'定时归档（非即时）':'官网动态公告';
 const dt=noticeUpdatedAt?new Date(noticeUpdatedAt).toLocaleString('zh-CN'):'未知';
 return (XiaoxuNotices.isStaleFeed(noticeUpdatedAt)?'历史公告，超过12小时未核验新内容 · ':'')+
  (noticePartial?'部分通知源不可用 · ':'')+origin+' · 上次取得于 '+dt+' · 已标记的新通知 '+publicUnread()+' 条';
}
async function loadPublicNotices(force=false){
 if(noticeStatus==='loading'||(!force&&noticeStatus==='ready'))return;
 restorePublicNotices();
 noticeStatus='loading';
 if(page==='academic'&&academicTab==='notices')render();
 async function getJson(url){
  const res=await fetch(url,{cache:'no-store',headers:{accept:'application/json'},signal:AbortSignal.timeout(18000)});
  if(!res.ok)throw Error(url+' HTTP '+res.status);
  return res.json();
 }
 const [api,archive]=await Promise.allSettled([
  getJson('/api/notices').then(XiaoxuNotices.fromApi),
  getJson(NOTICE_ARCHIVE_URL).then(XiaoxuNotices.fromArchive)
 ]);
 try {
  const apiVal=api.status==='fulfilled'?api.value:null;
  const archiveVal=archive.status==='fulfilled'?archive.value:null;
  if(!apiVal&&!archiveVal)throw Error('公告官网和定时归档都不可用');
  const next=XiaoxuNotices.merge(apiVal,archiveVal);
  if(next.length<2)throw Error('有效公告不足');
  const update=XiaoxuNotices.reconcileReading(noticeReading,next);
  noticeReading=update.next;persistNoticeReading();
  noticeFeed=next;noticeApiUsed=!!apiVal;noticeArchiveUsed=!!archiveVal;
  noticeApiTime=apiVal?.fetchedAt||'';noticeArchiveTime=archiveVal?.fetchedAt||'';
  noticeUpdatedAt=noticeApiTime||noticeArchiveTime||'';
  noticePartial=api.status==='rejected'||archive.status==='rejected'||apiVal?.partial===true;
  noticeFailure=noticePartial?'部分通知来源暂不可达':'';
  noticeStatus='ready';
  try{localStorage.setItem(NOTICE_CACHE_KEY,JSON.stringify({items:noticeFeed,fetchedAt:noticeUpdatedAt,
    apiTime:noticeApiTime,archiveTime:noticeArchiveTime,apiUsed:noticeApiUsed,archiveUsed:noticeArchiveUsed}));}catch{}
  if(update.added>0){toast('发现 '+update.added+' 条新的华水公开通知');void showNewSchoolAlert(update.added);}
 }catch(err) {
  noticeStatus='error';noticeFailure=String(err?.message||'不可用');
  // Only trusted previously cached data survives a network outage.
 }finally{
  if(page==='dashboard'||page==='academic'&&academicTab==='notices')render();
 }
}
function markNoticeRead(url,deferRender=false){
 noticeReading=XiaoxuNotices.markRead(noticeReading,url);persistNoticeReading();
 // Clicking an external official article must open the real link before the
 // current DOM anchor is replaced; otherwise the browser may cancel navigation.
 if(deferRender)setTimeout(()=>{if(page==='academic'||page==='dashboard')render();},0);
 else render();
}
function markAllNoticesRead(){
 noticeReading=XiaoxuNotices.markAllRead(noticeReading);persistNoticeReading();render();
}

const ACADEMIC_TABS=Object.freeze([
 {id:'notices',label:'通知'},{id:'grades',label:'成绩'},
 {id:'exams',label:'考试'},{id:'second',label:'第二课堂'},
 {id:'services',label:'校园服务'},{id:'campus',label:'服务目录'}
]);
function academicPage(){
 let content='';
 if(academicTab==='notices'){
  const buttons=['all','unread','notice','exam'].map((k,i)=>
   '<button type="button" data-notice-filter="'+k+'" aria-pressed="'+(noticeFilter===k)+'" class="'+(noticeFilter===k?'selected':'')+'">'+['全部','未读','教务通知','考试公告'][i]+'</button>').join('');
  content='<div class="xu-notice-workspace x-v7-academic-card">'
   +(noticeFeed?'<div class="card xu-toolbar-card"><label class="x-v83-notice-search" for="noticeSearch"><svg class="dorm-ui-icon" aria-hidden="true"><use href="#dicon-search"></use></svg><input id="noticeSearch" type="search" maxlength="80" autocomplete="off" aria-label="搜索公开通知标题、来源、日期" placeholder="搜索教务通知标题、来源或日期…" value="'+esc(noticeQuery)+'"></label><nav class="x-v7-notice-filters" aria-label="公告类型筛选">'+buttons+'</nav></div><div id="publicNoticeList" aria-live="polite">'+publicNoticeList()+'</div>':
    '<section class="card"><div class="x-v7-notice-empty">'+esc(publicNoticeState())+'</div></section>')
   +'<div class="xu-notice-status-bar"><span class="small muted x-v7-notice-meta" role="status">'+esc(publicNoticeState())+'</span><div class="xu-notice-bar-links"><button type="button" class="action-link" data-action="notice-alert-toggle">'+(noticeAlertsEnabled&&canShowSchoolAlerts()&&Notification.permission==='granted'?'关闭浏览器提醒':'开启浏览器提醒')+'</button><a class="action-link" href="https://www2.ncwu.edu.cn/jiaowu/jwdt/tzgg.htm" target="_blank" rel="noopener noreferrer">教务处原文 ↗</a><a class="action-link" href="https://www2.ncwu.edu.cn/jiaowu/ksap.htm" target="_blank" rel="noopener noreferrer">考试公告 ↗</a></div></div></div>';
 }else if(['grades','exams','second'].includes(academicTab)){
  const kind=({grades:'grades',exams:'exams',second:'second-class'})[academicTab];
  const label=({grades:'我的成绩',exams:'考试安排',second:'第二课堂'})[academicTab];
  const status=XiaoxuAcademic.state(kind).status;
  const message=status==='loading'?'正在读取数据…':status==='error'?'本次读取失败，请重试。':XiaoxuAcademic.isReady()?'暂无已同步记录。':academicTab==='grades'?'未连接青果成绩查询 · 尚未连接本人账号':academicTab==='second'?'第二课堂数据未连接 · 尚未连接本人账号':'暂无可验证的个人考试安排 · 尚未连接本人账号';
  content='<section class="card x-v7-academic-card xu-empty-panel"><h2>'+label+'</h2><div class="friendly-empty" role="status">'+message+'</div><div class="button-row"><button type="button" class="primary" data-page="settings">前往数据连接</button></div></section>';
 }else{
  const links=state.campusLinks.map(l=>'<div class="campus-custom-link">'+safeLink(l.name,l.url)
    +'<button type="button" class="icon-btn" data-campus-link-delete="'+esc(l.id)+'" aria-label="删除 '+esc(l.name)+'">×</button></div>').join('');
  content='<div class="page-grid"><section class="card x-v7-academic-card"><div class="card-header"><span class="card-title">华水官方服务</span><a class="action-link" href="#campus">完整目录 →</a></div><div class="xu-campus-bento">'+campusOfficialLinks()+'</div></section>'
  +'<section class="card x-v7-academic-card"><div class="card-header"><span class="card-title">我的常用入口</span><button type="button" class="action-link" data-action="add-campus-link">＋ 添加</button></div>'
  +(links||'<div class="friendly-empty">暂未添加自定义入口。</div>')+'</section></div>';
 }
 if(academicTab==='grades'&&XiaoxuAcademic.hasData('grades'))content=XiaoxuAcademic.panel('grades');
 if(academicTab==='exams'&&XiaoxuAcademic.hasData('exams'))content=XiaoxuAcademic.panel('exams');
 if(academicTab==='second'&&XiaoxuAcademic.hasData('second-class'))content=XiaoxuAcademic.panel('second-class');
 const totalN=Array.isArray(noticeFeed)?noticeFeed.length:0;
 const unreadN=publicUnread();
 const acadActions=academicTab==='notices'?(unreadN?'<button type="button" class="primary x-v7-mark-all" data-action="notice-mark-all">全部标记已读（'+unreadN+'）</button>':'')+'<button type="button" class="secondary" data-action="refresh-notices">刷新通知</button>':'';
 return '<header class="xu-grid"><div class="xu-col-hero-text"><h1>教务中心</h1><p class="xu-deck">华水教务公开通知、考试安排、成绩查询、第二课堂与官方校园服务统一索引。</p>'+(acadActions?'<div class="xu-hero-actions">'+acadActions+'</div>':'')+'</div><div class="xu-col-hero-num"><div class="xu-hero-num">'+(unreadN||totalN)+'<small>'+(unreadN?'条未读':'条已载')+'</small></div><p class="xu-hero-num-cap">所有公开公告均来自学校固定白名单来源。</p></div></header><section class="xu-sec x-v7-academic-content" role="tabpanel" id="xu-academic-panel" aria-labelledby="xu-tab-'+academicTab+'">'+content+'</section>';
}

function campusOfficialLinks(){
 return [
  safeLink('青果教务','https://jwmis.ncwu.edu.cn/jwglxt/'),
  safeLink('华水学堂','https://ncwu.fanya.chaoxing.com/portal'),
  safeLink('第二课堂','https://dekt.ncwu.edu.cn/')
 ].join('');
}
function campusPage(){
 const found=state.campusLinks.length;
 return `${titleBlock('','校园服务')}
 <div class="page-grid" role="tabpanel" id="xu-academic-panel" aria-labelledby="xu-tab-campus">
 <section class="card"><div class="card-header"><span class="card-title">华水校园服务</span></div>
 <div class="xu-campus-bento">${campusOfficialLinks()}</div></section>
 <section class="card"><div class="card-header"><span class="card-title">我的快捷入口</span><button type="button" data-action="add-campus-link" class="action-link">＋ 添加</button></div>
 ${found?state.campusLinks.map(l=>`<div class="campus-custom-link">${safeLink(l.name,l.url)}<button type="button" class="icon-btn" data-campus-link-delete="${esc(l.id)}" aria-label="删除 ${esc(l.name)}">×</button></div>`).join(''):'<div class="friendly-empty">没有添加额外的校园服务。</div>'}</section>
 </div>`;
}
function campusLinkDialog(){openDialog(formFrame('添加校园服务入口',`<div class="form-field"><label for="campusLinkName">服务名称</label><input id="campusLinkName" name="name" maxlength="40" required placeholder="例如：学校官方教务平台"></div><div class="form-field"><label for="campusLinkUrl">官方网址（HTTPS）</label><input id="campusLinkUrl" name="url" type="url" maxlength="300" required placeholder="https://..."></div><p class="small muted">只保存链接，不保存账号或密码。</p>`));$('modalForm').dataset.form='campus-link';}
async function icsImport(){const f=$('icsInput');f.value='';f.click();}
function taskListRows(){
 const query=taskQuery.trim().normalize('NFKC').toLocaleLowerCase('zh-CN');
 const rows=workspaceTasks(taskFilter);
 return query?rows.filter(row=>[row.title,row.course,XiaoxuWorkspace.names[row.source]||row.source]
  .join(' ').normalize('NFKC').toLocaleLowerCase('zh-CN').includes(query)):rows;
}
function taskListMarkup(rows){
 if(rows.length)return rows.map(row=>workspaceTaskRow(row)).join('');
 return '<div class="empty">'+(taskQuery.trim()?'没有匹配的任务。':'当前筛选下暂无任务。')+'</div>';
}
/* Only the visible task rows and filter controls depend on ordinary filter/source choices.
 * Keep reminders, study-platform panels, tools and the live select node intact. */
function patchTaskList(){
 if(page!=='tasks'||taskFilter==='review')return false;
 const app=$('app'), view=app?.querySelector('[data-task-list-view]');
 const list=view?.querySelector('.v4-task-list'), count=view?.querySelector('[data-workspace-count]');
 const filters=app?.querySelectorAll('.v4-task-toolbar [data-filter]');
 if(!view||view.hidden||!list||!count||filters?.length!==4)return false;
 const rows=taskListRows();
 list.innerHTML=taskListMarkup(rows);
 count.textContent=rows.length+' 项任务';
 filters.forEach(button=>{
  const selected=button.dataset.filter===taskFilter;
  button.classList.toggle('active',selected);
  button.setAttribute('aria-pressed',String(selected));
 });
 return true;
}
function selectTaskFilter(next){
 if(!['all','open','done','review'].includes(next))return;
 const prior=taskFilter;
 taskFilter=next;
 history.replaceState(null,'',XiaoxuWebRouter.taskFilterHash(taskFilter));
 // Review uses separate live panels; preserve its original full-render lifecycle.
 if(prior==='review'||next==='review'||!patchTaskList())render();
}
function selectTaskSource(next){
 taskSource=next;
 if(!patchTaskList()){
  render();
  $('app').querySelector('[data-task-source]')?.focus({preventScroll:true});
 }
}
function ticktickPage(){
 return `<div id="xuTickTickBoardHost">${XiaoxuTickTickBoard.panel()}</div>`;
}
function tasksPage(){
 const rows=taskListRows(),review=taskFilter==='review';
 const allOpen=workspaceTasks('open');
 const allDone=workspaceTasks('done');
 const todayStr=now().date;
 const dueToday=allOpen.filter(r=>r.due===todayStr).length;
 return `<header class="xu-grid">
  <div class="xu-col-hero-text">
   <h1>任务中心</h1>
   <p class="xu-deck">统一管理个人待办、滴答只读看板、学习通作业与审核线索；个人完成状态与平台提交记录严格隔离。</p>
   <div class="xu-hero-actions"><a class="primary" href="#ticktick">滴答只读看板 →</a>${review?'':'<button type="button" class="secondary v4-export" data-action="export-deadlines">导出日历 .ics</button>'}<details class="xu-task-tools"><summary>任务工具</summary><div class="xu-task-menu"><button type="button" class="action-link" data-page="settings">管理数据连接</button></div></details></div>
  </div>
  <div class="xu-col-hero-num">
   <div class="xu-hero-num">${allOpen.length}<small>项待办</small></div>
   <p class="xu-hero-num-cap">今日截止 ${dueToday} 项 · 已完成 ${allDone.length} 项。</p>
  </div>
 </header>
 <section class="xu-sec">
  <div class="v4-task-toolbar" aria-label="任务视图"><div class="list-controls v4-filters">${[['all','全部'],['open','待完成'],['done','已完成'],['review','待确认']].map(([k,l])=>`<button type="button" class="filter-btn ${taskFilter===k?'active':''}" data-filter="${k}" aria-pressed="${taskFilter===k}">${l}</button>`).join('')}</div>
  <div class="button-row"><select data-task-source aria-label="任务来源" ${review?'hidden':''}>${[['all','全部来源'],['chaoxing','学习通'],['ncwu','青果教务'],['second_class','第二课堂'],['wechat','微信'],['manual','个人']].map(([id,label])=>`<option value="${id}" ${taskSource===id?'selected':''}>${label}</option>`).join('')}</select><div class="xu-task-find" ${review?'hidden':''}><label for="taskSearch">搜索任务</label><input id="taskSearch" type="search" maxlength="80" autocomplete="off" placeholder="搜索任务、课程或来源…" value="${esc(taskQuery)}"></div></div></div>
  <div ${review?'hidden':''} data-task-list-view class="xu-grid" style="margin-top:20px">
   <div class="xu-col-7">
    <form class="xu-quick-add-bar" data-quick-task-form><span class="xu-quick-add-icon" aria-hidden="true">＋</span><input id="xuQuickTaskInput" name="title" type="text" maxlength="100" autocomplete="off" placeholder="快速记一条个人待办，回车立即添加…" aria-label="快速添加个人待办"><button type="submit" class="primary xu-quick-add-btn">添加</button></form>
    <div class="task-context"><span data-workspace-count aria-live="polite">${rows.length} 项任务</span><span>个人完成与平台提交分开记录 · 学习通未连接自动同步时仅展示已有数据</span></div>
    <section class="v4-task-list">${taskListMarkup(rows)}</section>
   </div>
   <aside class="xu-col-5 xu-col-divider">
    <div class="card-header"><span class="card-title">统计概览</span><a class="action-link" href="#reconcile">任务对账 →</a></div>
    <div class="xu-stat-trio" style="margin-bottom:18px"><div><b>${allOpen.length}</b><span>待完成</span></div><div><b>${dueToday}</b><span>今日截止</span></div><div><b>${allDone.length}</b><span>已完成</span></div></div>
    ${XiaoxuDeadlineReminders.panel([...state.tasks,...XiaoxuCloudTasks.reminderCandidates(state.tasks)])}
    <div id="xuChaoxingWorkHost" style="margin-top:16px">${XiaoxuChaoxingHomework.panel()}</div>
   </aside>
  </div>
  <div ${review?'':'hidden'} data-task-review-view style="margin-top:18px"><p class="small muted xu-review-hint">学习通消息线索待核实，确认后再加入任务。</p><div id="xuChaoxingInboxHost">${XiaoxuChaoxingInbox.panel()}</div></div>
 </section>`;
}
function auditRows(){
 const feed=XiaoxuAcademic.state('assignments');
 return XiaoxuWorkspace.taskAudit({
  local:state.tasks,cloud:XiaoxuCloudTasks.displayRecords(),remote:XiaoxuAcademic.records('assignments')
 },{...auditFilter,trustedRemote:feed.status==='ready'&&feed.provenance==='trusted_readonly'});
}
function auditInvalidRange(){
 return Boolean(auditFilter.from&&auditFilter.through&&auditFilter.from>auditFilter.through);
}
function auditTable(rows){
 if(auditInvalidRange())return '<p class="notice warn" role="status">起始日期应早于或等于结束日期。</p>';
 if(!rows.length)return '<p class="empty">当前范围没有可显示的任务。可调整筛选，或在数据连接中检查来源。</p>';
 return `<div class="xu-audit-table" tabindex="0" role="region" aria-label="任务对账明细">
  <table><thead><tr>${['任务 / 课程','来源','截止（北京时间）','个人标记','平台记录','核对结果']
   .map(title=>'<th scope="col">'+title+'</th>').join('')}</tr></thead>
  <tbody>${rows.map(row=>`<tr><th scope="row">${esc(row.title)}${row.course?'<small>'+esc(row.course)+'</small>':''}</th>
   <td>${esc(row.sourceLabel)}</td><td>${esc(row.deadline)}</td><td>${esc(row.personal)}</td><td>${esc(row.platform)}</td>
   <td>${badge(row.label,['review','conflict'].includes(row.difference)?'orange':'')}</td></tr>`).join('')}</tbody></table>
 </div>`;
}
function auditPage(){
 const rows=auditRows();
 const options=(key,values)=>Object.entries(values).map(([id,label])=>
  '<option value="'+esc(id)+'" '+(auditFilter[key]===id?'selected':'')+'>'+esc(label)+'</option>').join('');
 return `${titleBlock('','任务对账')}
  <section class="card xu-audit-panel">
   <p class="small muted">核对当前载入的任务。平台记录取自学习通已有快照，提交情况以学习通为准。</p>
   <div class="xu-audit-toolbar">
    <label>任务来源<select data-audit-filter="source">${options('source',{all:'全部来源',...XiaoxuWorkspace.names})}</select></label>
    <label>核对结果<select data-audit-filter="result">${options('result',{all:'全部结果',...XiaoxuWorkspace.auditLabels})}</select></label>
    <label>截止起始日<input type="date" data-audit-filter="from" value="${esc(auditFilter.from)}"></label>
    <label>截止结束日<input type="date" data-audit-filter="through" value="${esc(auditFilter.through)}"></label>
   </div>
   <div class="xu-audit-actions"><span role="status" id="xuAuditCount">${rows.length} 项</span>
    <a class="action-link" href="#settings">检查数据连接</a><button type="button" class="secondary" data-action="export-task-audit" ${rows.length?'':'disabled'}>导出筛选结果 CSV</button></div>
   <div id="xuAuditResults">${auditTable(rows)}</div>
  </section>`;
}
function updateAuditFilter(control){
 const filter=control.dataset.auditFilter;
 if(page!=='reconcile'||!Object.hasOwn(auditFilter,filter))return;
 auditFilter[filter]=control.value;
 const rows=auditRows();
 $('xuAuditCount').textContent=rows.length+' 项';
 $('xuAuditResults').innerHTML=auditTable(rows);
 $('app').querySelector('[data-action="export-task-audit"]').disabled=!rows.length;
}
function exportTaskAudit(){
 if(page!=='reconcile'||auditInvalidRange())return;
 const rows=auditRows();
 if(rows.length)download('xiaoxu-task-audit-'+now().date+'.csv',XiaoxuWorkspace.taskAuditCsv(rows),'text/csv');
}
function scenesPage(){
 const p=now();
 const study=`<div class="v4-focus-controls"><div class="v4-duration-choices" role="group" aria-label="专注时长">${[15,25,45].map(n=>`<button type="button" class="secondary" data-timer-duration="${n}" aria-pressed="${timer.duration===n}">${n} 分钟</button>`).join('')}</div><div class="v4-focus-time" id="timerDisplay" role="timer" aria-live="off">${timerText()}</div><div class="button-row"><button type="button" class="primary" data-action="timer-toggle">${timer.running?'暂停专注':'开始专注'}</button><button type="button" class="secondary" data-action="timer-reset">重置</button></div></div>`;
 const rest='<div class="v4-scene-hint">享受安静时间。系统勿扰需在手机设置中开启。</div>';
 const dev=`<div class="button-row v4-link-buttons"><a class="secondary" href="https://github.com/07xh/dorm-os" target="_blank" rel="noopener noreferrer">校序 ↗</a><a class="secondary" href="https://drawing.0701000.xyz" target="_blank" rel="noopener noreferrer">绘序 · DraftFlow ↗</a><a class="secondary" href="https://0701000.xyz" target="_blank" rel="noopener noreferrer">博客 ↗</a></div>`;
 const away=`${awayChecklistPanel()}<p class="small muted">${esc(weatherAdvice(weather))} · 今日已登记 ${classForDay(state.classes,p.day).length} 节课程</p>`;
 return `${titleBlock('','个人快捷场景','专注计时 · 出门清单 · 自定义快捷入口',badge(sceneLabel(state.scene)))}
 <div class="v4-section">${sceneButtons()}</div>
 <div class="xu-split-75" style="margin-top:16px">
  <div class="xu-split-main">
   <section class="card v4-active-scene" style="margin-top:0"><div class="card-header"><span class="card-title">${esc(sceneLabel(state.scene))}</span><button type="button" class="action-link" data-action="scene-copy" ${state.scene==='none'?'disabled':''}>复制场景链接</button></div>
   ${state.scene==='study'?study:state.scene==='rest'?rest:state.scene==='dev'?dev:state.scene==='away'?away:'<div class="friendly-empty">选择一个场景，开始使用。</div>'}</section>
   ${sceneQuickLinks(state.scene)}
  </div>
  <aside class="xu-split-side">
   <section class="v4-nfc-shortcut" style="margin-top:0"><span aria-hidden="true">◉</span><div><strong>NFC 标签联动</strong><small>绑定、写入和扫描验证</small></div><button type="button" class="secondary" data-page="nfc">管理 ›</button></section>
   <section class="card"><div class="card-header"><span class="card-title">最近操作记录</span><span class="small muted">${state.events.length} 条</span></div>${state.events.length?state.events.slice(-6).reverse().map(e=>`<div class="log-line">${esc(e.text)}</div>`).join(''):'<p class="small muted">暂无操作记录</p>'}</section>
  </aside>
 </div>`;
}
function profilePage(){
 const ownerConnected=window.XiaoxuOwnerAuth?.connected?.()===true;
 const ownerDays=window.XiaoxuOwnerAuth?.durationDays?.()??7;
 const ownerCustom=window.XiaoxuOwnerAuth?.isCustomDuration?.()??![1,7,30].includes(ownerDays);
 const curTheme=state.settings.theme==='dark'?'dark':'light';
 const curAccent=['emerald','blue','violet','amber','graphite'].includes(state.settings.accent)?state.settings.accent:'emerald';
 const curMaterial=state.settings.material==='glass'?'glass':'clean';
 const curDensity=state.settings.density==='compact'?'compact':'comfortable';
 const curCampus=state.settings.campus==='huayuan'?'huayuan':'jianghuai';
 const accents=[['emerald','翡翠绿','#059669'],['blue','苹果蓝','#007AFF'],['violet','极光紫','#7C3AED'],['amber','落日橙','#D97706'],['graphite','石墨灰','#334155']];
 return '<header class="xu-grid"><div class="xu-col-hero-text"><h1>我的与设置</h1><p class="xu-deck">管理个人云端账户、默认校区、全局外观与显示规范，以及本地加密数据备份。</p><div class="xu-hero-actions"><a class="primary" href="#settings">数据连接中心 →</a><button type="button" class="secondary" data-action="home-layout">自定义首页布局</button></div></div><div class="xu-col-hero-num"><div class="xu-hero-num">'+(ownerConnected?'ONLINE':'LOCAL')+'</div><p class="xu-hero-num-cap">'+(ownerConnected?'当前设备已连接校序个人云端':'当前仅使用本机浏览器本地存储')+' · 保持登录 '+ownerDays+' 天。</p></div></header>'
 +'<section class="xu-sec xu-grid"><div class="xu-col-left"><h2>账户与设备</h2><p class="small muted">切换校区仅影响天气与提示，不会改动已录入的本地课表与任务。</p></div>'
 +'<div class="xu-col-right"><div class="v4-profile-links"><a href="/login/" class="v4-profile-link" data-owner-auth-open>'
 +'<span class="v4-profile-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/></svg></span><span><strong data-owner-auth-entry-title>'+(ownerConnected?'云端已连接':'登录校序')+'</strong><small data-owner-auth-entry-subtitle>'+(ownerConnected?'查看或退出当前设备':'管理个人云端登录')+'</small></span><b>→</b></a>'
 +'<button type="button" class="v4-profile-link" data-page="settings">'
 +'<span class="v4-profile-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="1"/><path d="M8 10h8m-8 4h8M10 8v4m4 0v4"/></svg></span><span><strong>数据连接</strong><small>青果教务、学习通、第二课堂、微信</small></span><b>→</b></button></div>'
 +'<div class="xu-owner-duration-pref">'
 +'<button type="button" class="xu-owner-duration-trigger" data-owner-duration-toggle aria-expanded="false" aria-controls="xuOwnerDurationChoices">'
 +'<span class="xu-owner-duration-copy"><strong>保持登录时间</strong><small>更改将在下次登录时生效</small></span>'
 +'<span class="xu-owner-duration-value" data-owner-duration-value>'+ownerDays+' 天</span>'
 +'<svg class="xu-owner-duration-chevron" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>'
 +'<div class="xu-owner-duration-panel" id="xuOwnerDurationChoices" data-owner-duration-panel hidden>'
 +'<div class="xu-owner-duration-options" role="group" aria-label="保持登录时间">'
 +'<button type="button" class="xu-owner-duration-choice" data-owner-duration-choice="1" aria-pressed="'+(ownerDays===1&&!ownerCustom)+'">1 天</button>'
 +'<button type="button" class="xu-owner-duration-choice" data-owner-duration-choice="7" aria-pressed="'+(ownerDays===7&&!ownerCustom)+'">7 天</button>'
 +'<button type="button" class="xu-owner-duration-choice" data-owner-duration-choice="30" aria-pressed="'+(ownerDays===30&&!ownerCustom)+'">30 天</button>'
 +'<button type="button" class="xu-owner-duration-choice" data-owner-duration-choice="custom" aria-pressed="'+ownerCustom+'">自定义</button></div>'
 +'<div class="xu-owner-duration-custom-wrap" data-owner-duration-custom-wrap '+(ownerCustom?'':'hidden')+'>'
 +'<label for="xuOwnerDurationCustom">天数</label>'
 +'<input id="xuOwnerDurationCustom" type="number" data-owner-duration-custom aria-label="自定义保持登录天数" min="1" max="30" step="1" inputmode="numeric" value="'+ownerDays+'">'
 +'<span>1–30 天</span></div>'
 +'<p class="xu-owner-duration-feedback" data-owner-duration-feedback role="status" aria-live="polite"></p>'
 +'</div></div>'
 +'<div style="margin-top:20px"><span class="xu-app-label" style="display:block;margin-bottom:8px">默认校区</span><div class="xu-campus-seg" role="group" aria-label="默认校区">'
 +'<button type="button" data-set-campus="jianghuai" aria-pressed="'+(curCampus==='jianghuai')+'">江淮校区（罗山）</button>'
 +'<button type="button" data-set-campus="huayuan" aria-pressed="'+(curCampus==='huayuan')+'">花园校区（郑州）</button></div></div>'
 +'<div class="xu-tool-tiles"><button type="button" data-page="scenes"><b>01</b><span>个人场景</span></button><button type="button" data-page="nfc"><b>02</b><span>NFC 标签</span></button><button type="button" data-page="life"><b>03</b><span>生活管理</span></button></div></div></section>'
 +'<section class="xu-band-bleed" aria-label="外观与显示"><div class="xu-grid"><div class="xu-col-left"><h2>外观与显示</h2><p class="small muted">所有配色、几何形态与排版密度零刷新实时生效，并同步应用至登录页与全站。</p><span class="xu-pill xu-pill-brand" style="margin-top:8px">LIVE / 实时生效</span></div>'
 +'<div class="xu-col-right"><div class="xu-appearance-card">'
 +'<div class="xu-app-group"><span class="xu-app-label">主题模式</span><div class="xu-theme-cards" role="group" aria-label="主题模式">'
 +'<button type="button" class="xu-theme-preview is-light" data-appearance-theme="light" aria-pressed="'+(curTheme==='light')+'"><span class="xu-mini-win" aria-hidden="true"><i></i><b></b></span><span>浅色 · 霜白</span></button>'
 +'<button type="button" class="xu-theme-preview is-dark" data-appearance-theme="dark" aria-pressed="'+(curTheme==='dark')+'"><span class="xu-mini-win" aria-hidden="true"><i></i><b></b></span><span>深色 · 深空</span></button>'
 +'</div></div>'
 +'<div class="xu-app-group"><span class="xu-app-label">主题强调色</span><div class="xu-accent-row" role="group" aria-label="主题强调色">'
 +accents.map(([id,name,hex])=>'<button type="button" class="xu-accent-btn" data-appearance-accent="'+id+'" aria-pressed="'+(curAccent===id)+'" title="'+name+'"><span class="xu-accent-dot" style="background:'+hex+'"></span><span>'+name+'</span></button>').join('')
 +'</div></div>'
 +'<div class="xu-app-split">'
 +'<div class="xu-app-group"><span class="xu-app-label">表面材质</span><div class="xu-app-seg" role="group" aria-label="表面材质">'
 +'<button type="button" data-appearance-material="glass" aria-pressed="'+(curMaterial==='glass')+'">液态玻璃</button>'
 +'<button type="button" data-appearance-material="clean" aria-pressed="'+(curMaterial==='clean')+'">纯净现代</button>'
 +'</div></div>'
 +'<div class="xu-app-group"><span class="xu-app-label">信息密度</span><div class="xu-app-seg" role="group" aria-label="界面密度">'
 +'<button type="button" data-appearance-density="comfortable" aria-pressed="'+(curDensity==='comfortable')+'">舒适</button>'
 +'<button type="button" data-appearance-density="compact" aria-pressed="'+(curDensity==='compact')+'">紧凑</button>'
 +'</div></div></div></div></div></div></section>'
 +'<section class="xu-sec xu-grid"><div class="xu-col-left"><h2>数据源与本地备份</h2><p class="small muted">本地课程、待办与 NFC 仅存于当前浏览器，支持 AES-256-GCM 加密导出迁移。</p></div>'
 +'<div class="xu-col-right"><div class="xu-status-rows">'
 +'<div class="xu-status-row"><span>校序个人云端</span><strong class="'+(ownerConnected?'is-ok':'')+'">'+(ownerConnected?'已连接':'未登录')+'</strong></div>'
 +'<div class="xu-status-row"><span>学校教务数据</span><strong class="'+(XiaoxuAcademic.isReady()?'is-ok':'')+'">'+(XiaoxuAcademic.isReady()?'已载入':'待读取')+'</strong></div>'
 +'<div class="xu-status-row"><span>本地课程 / 待办</span><strong>'+state.classes.length+' 课 · '+state.tasks.length+' 任务</strong></div>'
 +'</div><div class="button-row" style="margin-top:16px"><button type="button" class="primary" data-action="export-encrypted">导出加密备份</button><button type="button" class="secondary" data-action="import">恢复备份</button><a class="action-link" href="#settings">管理全部连接 →</a></div></div></section>';
}

function settingsPage(){const c=state.settings.campus;return `<header class="xu-grid"><div class="xu-col-hero-text"><h1>数据连接与系统设置</h1><p class="xu-deck">青果教务、学习通、第二课堂连接管理，以及基础偏好、宿舍电费记录与加密数据备份。</p><div class="xu-hero-actions"><button type="button" class="secondary" data-page="profile">← 返回我的</button></div></div><div class="xu-col-hero-num"><div class="xu-hero-num">${XiaoxuAcademic.isReady()?'READY':'IDLE'}</div><p class="xu-hero-num-cap">仅按需读取本人已授权的只读学业快照。</p></div></header><section class="xu-sec xu-grid xu-connections-page"><div class="xu-col-7">${XiaoxuAcademic.connectionPanel()}<details class="xu-advanced-tools" style="margin-top:18px"><summary>云端任务与提醒</summary>${XiaoxuCloudTasks.panel(state.tasks)}${XiaoxuCloudTasks.deadlineSummary(state.tasks)}${XiaoxuReminders.panel()}</details></div><aside class="xu-col-5 xu-col-divider"><h2>基本设置</h2><div class="config-row"><div><strong>使用校区</strong><div class="detail">切换天气地点，不影响课程</div></div><select id="campusSelect" aria-label="使用校区"><option value="jianghuai" ${c==='jianghuai'?'selected':''}>江淮校区</option><option value="huayuan" ${c==='huayuan'?'selected':''}>花园校区</option></select></div><div class="config-row"><div><strong>界面主题</strong></div><select id="themeSelect" aria-label="界面主题"><option value="dark" ${state.settings.theme==='dark'?'selected':''}>深色</option><option value="light" ${state.settings.theme==='light'?'selected':''}>浅色</option></select></div><div class="config-row"><div><strong>首页布局</strong></div><button type="button" class="secondary" data-action="home-layout">自定义布局</button></div><div class="config-row"><div><strong>宿舍电费余额</strong><div class="detail">手动填写 · ${state.electricity.updatedAt?`更新于 ${esc(new Date(state.electricity.updatedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}))}`:'尚未录入'}</div></div><div style="text-align:right"><strong>${state.electricity.balance===null?'未录入':`¥${state.electricity.balance.toFixed(2)}`}</strong><br><button data-action="balance" class="action-link">更新余额</button></div></div><h2 style="margin-top:28px">数据备份与安装</h2><div class="notice">本地课程、任务和 NFC 仅保存在当前浏览器，建议定期导出 AES-256-GCM 加密备份。</div><div class="button-row" style="margin-top:14px"><button type="button" class="primary" data-action="export-encrypted">导出加密备份</button><button type="button" class="secondary" data-action="export">普通 JSON</button><button type="button" class="secondary" data-action="import">恢复备份</button><button type="button" class="secondary" data-action="eink-export">墨水屏 JSON</button><button type="button" class="secondary" data-action="import-task-batch">导入任务文件</button><button type="button" class="secondary" data-action="pwa-install">安装到桌面</button></div><div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--xu-hair)"><button type="button" class="danger-btn" data-action="reset">清空本地数据</button></div></aside></section>`;}
function nfcSceneOptions(value='study') {return sceneDefs.map(x=>`<option value="${x.id}" ${x.id===value?'selected':''}>${esc(x.label)}</option>`).join('');}
function tagLink(tag){const url=new URL(location.pathname,location.origin);url.searchParams.set('dormTag',tag.id);url.searchParams.set('dormScene',tag.scene);return url.href;}
async function copyTagLink(id){const t=state.nfcTags.find(x=>x.id===id);if(!t)return;const url=tagLink(t);try{await navigator.clipboard.writeText(url);toast('NFC 场景链接已复制，可使用受信任的 NDEF 写入工具');}catch{window.prompt('复制这个 NFC 场景链接：',url);}}
function testTagLink(id){const tag=state.nfcTags.find(x=>x.id===id);if(!tag)return;location.assign(tagLink(tag));}
function activateScene(scene,source){if(!sceneDefs.some(x=>x.id===scene))return false;if(scene!=='study')timerStop();state.scene=scene;log(`${source}：切换网站场景为「${sceneLabel(scene)}」（未控制外部设备）`);persist();render();return true;}
function nfcDiagnostics(){
 const web=readerSupport({NDEFReader:globalThis.NDEFReader,isSecureContext:globalThis.isSecureContext,protocol:location.protocol});
 let storageOk=false;try{const k='dorm-os-storage-check';localStorage.setItem(k,'ok');storageOk=localStorage.getItem(k)==='ok';localStorage.removeItem(k);}catch{}
 return [{title:'页面安全连接',value:isSecureContext?'已满足':'不满足',ok:isSecureContext,detail:'Web NFC 需要 HTTPS 安全上下文'},
 {title:'浏览器 NFC API',value:web.ok?'接口存在':'不支持',ok:web.ok,detail:web.ok?'仍需前台权限授权和实体标签测试':web.reason},
 {title:'浏览器本地存储',value:storageOk?'可用':'受限',ok:storageOk,detail:'课表、任务及标签绑定使用此设备本地存储'},
 {title:'当前网络',value:navigator.onLine?'在线':'离线',ok:navigator.onLine,detail:'天气和未缓存页面需要网络'}];
}
// V3.4 website-only NFC progress, no system side effects.
let nfcTagFilter='all';
function nfcTagHealth(t){
 if(t.writtenScene&&t.writtenScene!==t.scene)return {key:'rewrite',label:'需重新写入',detail:'改绑后实体标签仍是旧场景；请重新写入并扫描验证。',tone:'orange'};
 if(t.readAt&&t.readScene===t.scene)return {key:'verified',label:'已读卡验证',detail:'当前浏览器曾在前台读取匹配的 NDEF；并非系统动作执行证明。',tone:'green'};
 if(t.writtenScene===t.scene)return {key:'pending',label:'等待读卡验证',detail:'浏览器确认写入，仍需重新扫描实体标签。',tone:''};
 return {key:'new',label:'未验证实体标签',detail:'已在网站登记，尚无可验证的 NFC 读写记录。',tone:''};
}
function nfcRegistryCounts(){const c={all:state.nfcTags.length,rewrite:0,pending:0,verified:0,new:0};for(const t of state.nfcTags)c[nfcTagHealth(t).key]++;return c;}
function nfcOverview(){const c=nfcRegistryCounts();return `<section class='card nfc-overview' aria-label='NFC 标签进度概览'><div class='nfc-overview-title'><strong>标签状态总览</strong><span class='small muted'>只根据登记、写入与真实读取记录统计</span></div><div class='nfc-stats'>
 <div class='nfc-stat'><b>${c.all}</b><span>已登记</span></div><div class='nfc-stat'><b>${c.verified}</b><span>已读卡验证</span></div>
 <div class='nfc-stat ${c.rewrite?'attention':''}'><b>${c.rewrite}</b><span>需要重写</span></div><div class='nfc-stat'><b>${c.new+c.pending}</b><span>等待验证</span></div></div>
 <p class='tiny muted nfc-overview-foot'>「测试网页链接」不算 NFC 实体读卡。更换浏览器或设备后，本地记录不会自动同步。</p></section>`;}
function nfcFilterBar(){const c=nfcRegistryCounts(),opts=[['all','全部'],['rewrite','需重写'],['pending','待读卡'],['verified','已验证'],['new','未写入']];
 return `<div class='nfc-filter-bar' role='group' aria-label='按标签状态筛选'>${opts.map(([k,name])=>`<button type='button' class='nfc-filter ${nfcTagFilter===k?'active':''}' data-nfc-filter='${k}' aria-pressed='${nfcTagFilter===k}'>${name} <span>${c[k]}</span></button>`).join('')}</div>`;}
function renderNfcTagList(){
 if(!state.nfcTags.length)return `<div class='friendly-empty'>还没有注册标签。<span>点击「添加标签」，为自己的 NFC 贴纸起个名字。</span></div>`;
 const tags=state.nfcTags.filter(t=>nfcTagFilter==='all'||nfcTagHealth(t).key===nfcTagFilter);
 if(!tags.length)return `<div class='friendly-empty'>这个状态下暂无标签。<span>选择「全部」查看其他已登记标签。</span></div>`;
 return tags.map(t=>{const s=nfcTagHealth(t);return `<div class='tag-entry' data-tag-status='${s.key}'><div class='tag-icon v44-tag-icon' aria-hidden='true'><svg class='dorm-ui-icon' viewBox='0 0 24 24'><use href='#dicon-nfc'></use></svg></div><div class='tag-info'><strong>${esc(t.name)}</strong><span class='tag-scene'>${esc(sceneLabel(t.scene))} · ${badge(s.label,s.tone)}</span><small>${esc(s.detail)}</small></div><div class='tag-operations v41-tag-actions'><button class='primary' type='button' data-tag-write='${esc(t.id)}' ${nfc.writeController||nfc.controller?'disabled':''}>${s.key==='rewrite'?'重新写入':'写入标签'}</button><button class='secondary' type='button' data-tag-edit='${esc(t.id)}'>编辑</button><details class='v41-tag-more' data-tag-menu='${esc(t.id)}' ${expandedNfcTagMenu===t.id?'open':''}><summary aria-label='更多 ${esc(t.name)} 操作'>更多 ›</summary><div class='v41-tag-menu'><button class='secondary' type='button' data-tag-copy='${esc(t.id)}'>复制链接</button><button class='secondary' type='button' data-tag-test='${esc(t.id)}'>测试网页链接</button><button class='secondary danger-btn' type='button' data-tag-delete='${esc(t.id)}' aria-label='删除 ${esc(t.name)}'>删除标签</button></div></details></div></div>`;}).join('');}
function nfcRecentActivity(){const entries=state.events.filter(e=>/NFC|标签/.test(e.text)).slice(-6).reverse();
 return `<section class='card nfc-guide' aria-label='NFC 本地操作记录'><div class='card-header'><span class='card-title'>最近操作记录</span>${badge('当前浏览器')}</div>${entries.length?`<ol class='nfc-activity'>${entries.map(e=>`<li><time>${esc(e.at.slice(0,16).replace('T',' '))}</time><span>${esc(e.text)}</span></li>`).join('')}</ol>`:`<p class='small muted'>暂无 NFC 操作记录。登记、改绑、写入和读取后会显示相应记录。</p>`}<p class='tiny muted'>这些是网站记录，不代表 Android 系统或第三方应用已执行动作。可在设置中导出备份。</p></section>`;}
function nfcPage(){
 const supported=readerSupport({NDEFReader:globalThis.NDEFReader,isSecureContext:globalThis.isSecureContext,protocol:location.protocol});
 const status={idle:'尚未扫描',starting:'正在申请权限',scanning:'等待标签',matched:'真实读取成功',stale:'旧绑定需重写',other:'非校序标签',error:'扫描失败',stopped:'已停止',writing:'正在写入',written:'写入成功'}[nfc.phase]||'未连接';
 return `${titleBlock('','NFC 标签','绑定、写入与实体标签读取验证',badge(state.nfcTags.length+' 枚'))}
 <div class="xu-split-75">
  <div class="xu-split-main">
   <section class="card v41-nfc-scan"><div class="v41-nfc-scan-head"><div><h2>读取 NFC 标签</h2><p class="small muted">手机浏览器前台授权后，将标签靠近手机背面。</p></div><span class="v44-nfc-live" data-scan-phase="${esc(nfc.phase)}">${badge(status,nfc.phase==='matched'||nfc.phase==='written'?'green':nfc.phase==='error'||nfc.phase==='stale'?'orange':'')}</span></div>
    <div class="v41-nfc-scan-actions"><button type="button" class="primary v41-scan-button" data-action="nfc-start" ${supported.ok&&!nfc.controller&&!nfc.writeController?'':'disabled'}><svg class="dorm-ui-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#dicon-scan"></use></svg> 开始扫描</button><button class="secondary" type="button" data-action="nfc-stop" ${nfc.controller?'':'hidden'}>停止</button><button class="secondary" type="button" data-action="nfc-cancel-write" ${nfc.writeController?'':'hidden'}>取消写入</button></div>
    <div class="v41-scan-feedback" role="status" aria-live="polite">${esc(nfc.message)}</div>
    ${supported.ok?'':`<p class="small muted" style="margin-top:8px">当前环境：${esc(supported.reason)}</p>`}
   </section>
   <section class="card v41-nfc-list"><div class="card-header"><span class="card-title">我的标签</span><button class="primary" type="button" data-action="tag-add">＋ 新增标签</button></div>
   ${nfcFilterBar()}
   ${renderNfcTagList()}</section>
  </div>
  <aside class="xu-split-side">
   ${nfcOverview()}
   <div class="v41-nfc-link" style="margin:0"><span>场景设置和 NFC 标签分开管理</span><button type="button" class="action-link" data-page="scenes">查看场景 ›</button></div>
   <details class="v4-nfc-details" style="margin-top:0"><summary>如何使用 NFC</summary><div class="v4-nfc-details-content"><div class="guide-steps"><div><b>01</b><strong>注册标签</strong><small>名称和位置只保存在本地</small></div><div><b>02</b><strong>选择场景并写入</strong><small>把校序链接写入 NDEF 标签</small></div><div><b>03</b><strong>手机触碰标签</strong><small>打开网页后切换网站场景</small></div></div><div class="notice neutral">当前仅触发网站内部场景，请勿写入账号或密码。</div></div></details>
   <details class="v4-nfc-details" style="margin-top:0"><summary>浏览器兼容性与权限</summary><div class="v4-nfc-details-content"><div class="nfc-checks">${nfcDiagnostics().map(check=>`<div class="config-row"><div><strong>${esc(check.title)}</strong><div class="detail">${esc(check.detail)}</div></div>${badge(check.value,check.ok?"green":"orange")}</div>`).join("")}</div></div></details>
   <details class="v4-nfc-details" style="margin-top:0"><summary>最近操作记录</summary><div class="v4-nfc-details-content">${nfcRecentActivity()}</div></details>
  </aside>
 </div>`;
}
function tagDialog(id){const t=state.nfcTags.find(x=>x.id===id);openDialog(formFrame(t?'编辑标签':'添加 NFC 标签',`<input name="id" type="hidden" value="${esc(t?.id||'')}"><div class="form-field"><label for="tagName">标签名称</label><input id="tagName" name="name" maxlength="40" required placeholder="例如：书桌学习标签" value="${esc(t?.name||'')}"></div><div class="form-field"><label for="tagScene">绑定的网站场景</label><select id="tagScene" name="scene">${nfcSceneOptions(t?.scene)}</select></div><p class="small muted">注册只保存在当前浏览器。保存后先用「测试网页链接」检查跳转；这并不测试 NFC 硬件。修改绑定后需重新写入实体 NFC 标签。</p>`,'tag'));}
function stopNfcScan({silent=false}={}){nfc.scanAttempt++;nfc.controller?.abort();nfc.controller=null;nfc.reader=null;nfc.phase='stopped';nfc.message='扫描已停止。';if(!silent&&page==='nfc')render();}
function getSceneFromNdef(message){
 for(const rec of message?.records||[]){
   if(!['url','text','absolute-url'].includes(rec.recordType))continue;
   let raw='';try{raw=new TextDecoder().decode(rec.data);}catch{continue;}
   try{
     const u=new URL(raw);
     if(!trustedDormSceneUrl(u))continue;
     const tagId=u.searchParams.get('dormTag');
     const encodedScene=u.searchParams.get('dormScene');
     const own=state.nfcTags.find(x=>x.id===tagId);
     if(own)return {scene:own.scene,label:own.name,tagId:own.id,encodedScene,stale:!!encodedScene&&encodedScene!==own.scene};
     if(sceneDefs.some(x=>x.id===encodedScene))return {scene:encodedScene,label:'未注册的场景链接',tagId:null,encodedScene,stale:false};
   }catch{continue;}
 }
 return null;
}
function trustedDormSceneUrl(u){
 const allowed=new Set([location.origin,'https://dorm-os-dk9.pages.dev','https://dorm.0701000.xyz']);
 return u.protocol==='https:'&&allowed.has(u.origin)&&(u.pathname===location.pathname||u.pathname==='/'||u.pathname==='/index.html');
}
async function startNfcScan(){const support=readerSupport({NDEFReader:globalThis.NDEFReader,isSecureContext:globalThis.isSecureContext,protocol:location.protocol});if(!support.ok){nfc.phase='error';nfc.message=support.reason;render();return;}if(nfc.controller)return;
 const id=++nfc.scanAttempt;const controller=new AbortController();nfc.controller=controller;nfc.phase='starting';nfc.message='正在请求 NFC 权限……';
 try{const reader=new NDEFReader();nfc.reader=reader;
 reader.addEventListener('readingerror',()=>{if(id!==nfc.scanAttempt)return;nfc.phase='scanning';nfc.message='检测到了标签，但浏览器无法读取 NDEF 内容。';if(page==='nfc')render();});
 reader.addEventListener('reading',ev=>{
   if(id!==nfc.scanAttempt)return;
   const value=getSceneFromNdef(ev.message);
   if(!value){nfc.phase='other';nfc.message='读取到 NFC 标签，但不是本站场景链接。';if(page==='nfc')render();return;}
   if(value.tagId){
     const tag=state.nfcTags.find(x=>x.id===value.tagId);
     if(tag){tag.readAt=new Date().toISOString();tag.readScene=value.encodedScene||'';persist();}
   }
   if(value.stale){
     stopNfcScan({silent:true});
     nfc.phase='stale';
     nfc.message=`实体标签「${value.label}」仍保存旧场景，请重写后再试；网页改绑并没有自动改写 NFC 标签。`;
     log(`手机前台读取发现旧 NFC 场景：${value.label}`);
     persist();render();toast('发现旧 NFC 内容，请重写实体标签');return;
   }
   stopNfcScan({silent:true});
   nfc.phase='matched';
   nfc.message=`手机真实读取：${value.label}。网站场景已切换，未控制系统设置。`;
   activateScene(value.scene,'NFC 前台真实读取');setPage('scenes');toast('NFC 读取成功，网站场景已切换');
 });
 const pending=reader.scan({signal:controller.signal});render();await pending;if(id!==nfc.scanAttempt)return;nfc.phase='scanning';nfc.message='正在扫描，请将 NFC 标签靠近手机。';if(page==='nfc')render();}
 catch(err){if(id!==nfc.scanAttempt)return;nfc.controller=null;nfc.reader=null;nfc.phase='error';nfc.message=nfcErrorMessage(err);if(page==='nfc')render();}}
function stopNfcWrite({silent=false}={}){
 if(!nfc.writeController)return;
 nfc.writeAttempt++;
 const controller=nfc.writeController;nfc.writeController=null;controller.abort();
 nfc.phase='stopped';nfc.message='本次 NFC 写入已取消，尚未确认写入成功。';
 if(!silent&&page==='nfc')render();
}
async function writeNfcTag(id){
 const tag=state.nfcTags.find(x=>x.id===id);if(!tag)return;
 if(nfc.writeController){toast('已有标签正在等待写入，可先取消');return;}
 const support=readerSupport({NDEFReader:globalThis.NDEFReader,isSecureContext:globalThis.isSecureContext,protocol:location.protocol});
 if(!support.ok){toast(support.reason);return;}
 if(!confirm(`即将把「${tag.name}」的网站链接写入 NFC 标签，可能覆盖旧的 NDEF 数据。确定继续？`))return;
 if(nfc.controller)stopNfcScan({silent:true});
 const idNow=++nfc.writeAttempt;
 const controller=new AbortController();nfc.writeController=controller;
 const expectedScene=tag.scene,expectedLink=tagLink(tag);
 nfc.phase='writing';nfc.message='等待可写标签靠近手机。可以点击「取消写入」停止等待。';if(page==='nfc')render();
 try{
   const reader=new NDEFReader();
   await reader.write({records:[{recordType:'url',data:expectedLink}]},{signal:controller.signal});
   if(idNow!==nfc.writeAttempt)return;
   // If binding changed in another tab during a pending write, do not claim a verified current binding.
   if(tag.scene!==expectedScene){nfc.phase='stale';nfc.message='标签可能写入了旧场景：绑定已经变更，请重新写入并读取验证。';return;}
   tag.writtenScene=expectedScene;tag.writtenAt=new Date().toISOString();tag.readAt='';tag.readScene='';
   nfc.phase='written';nfc.message=`「${tag.name}」NDEF 写入已确认，仍需重新扫描验证；未执行 Android 系统动作。`;
   log(`写入 NFC 链接：${tag.name}`);persist();toast('NDEF 写入完成，可重新扫描验证');
 }catch(err){
   if(idNow!==nfc.writeAttempt)return;
   nfc.phase=err?.name==='AbortError'?'stopped':'error';
   nfc.message=err?.name==='AbortError'?'本次写入已取消':nfcErrorMessage(err);
   if(err?.name!=='AbortError')toast(nfc.message);
 }finally{
   if(idNow===nfc.writeAttempt){nfc.writeController=null;if(page==='nfc')render();}
 }
}

function lifePage(){
 const pending=state.reminders.filter(x=>!x.done).length;
 const reminders=[...state.reminders].sort((a,b)=>Number(a.done)-Number(b.done)||(a.due||'9999').localeCompare(b.due||'9999'));
 const items=[...state.items].sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));
 return `${titleBlock('','个人生活')}
 <div class="v42-life-toolbar"><div class="v42-segments" role="tablist" aria-label="生活管理分类">
 <button type="button" role="tab" id="life-tab-reminders" aria-controls="life-panel" aria-selected="${lifeTab==='reminders'}" class="${lifeTab==='reminders'?'active':''}" data-life-tab="reminders">提醒 <span>${pending}</span></button>
 <button type="button" role="tab" id="life-tab-items" aria-controls="life-panel" aria-selected="${lifeTab==='items'}" class="${lifeTab==='items'?'active':''}" data-life-tab="items">物品 <span>${items.length}</span></button></div>
 <button type="button" class="primary" data-action="${lifeTab==='reminders'?'reminder-add':'item-add'}">＋ ${lifeTab==='reminders'?'新增提醒':'添加物品'}</button></div>
 <section class="card v42-life-panel" id="life-panel" role="tabpanel" aria-labelledby="life-tab-${lifeTab}">
 ${lifeTab==='reminders'?
 (reminders.length?reminders.map(r=>`<div class="v42-life-row" data-life-reminder="${esc(r.id)}">
 <input type="checkbox" aria-label="完成 ${esc(r.text)}" data-reminder-toggle="${esc(r.id)}" ${r.done?'checked':''}>
 <div class="v42-life-copy"><strong class="${r.done?'done':''}">${esc(r.text)}</strong><small>${r.due?esc(r.due):'未设置日期'}${r.done?' · 已完成':''}</small></div>
 <button type="button" class="v42-life-edit" data-reminder-edit="${esc(r.id)}">编辑</button>
 <div class="v42-life-more ${expandedLifeMenu===r.id?'is-open':''}"><button type="button" class="v42-more-toggle" data-life-more="${esc(r.id)}" aria-expanded="${expandedLifeMenu===r.id}" aria-label="更多 ${esc(r.text)} 操作">⋯</button>${expandedLifeMenu===r.id?`<div class="v42-menu"><button type="button" class="danger-btn" data-reminder-delete="${esc(r.id)}">删除提醒</button></div>`:''}</div>
 </div>`).join(''):'<div class="friendly-empty">目前没有个人提醒。点击“新增提醒”记录一件待办。</div>'):
 (items.length?items.map(r=>`<div class="v42-life-row" data-life-item="${esc(r.id)}">
 <span class="v42-item-symbol" aria-hidden="true">□</span>
 <div class="v42-life-copy"><strong>${esc(r.name)}</strong><small>${esc(r.place||'未设置位置')}</small></div>
 <button type="button" class="v42-life-edit" data-item-edit="${esc(r.id)}">编辑</button>
 <div class="v42-life-more ${expandedLifeMenu===r.id?'is-open':''}"><button type="button" class="v42-more-toggle" data-life-more="${esc(r.id)}" aria-expanded="${expandedLifeMenu===r.id}" aria-label="更多 ${esc(r.name)} 操作">⋯</button>${expandedLifeMenu===r.id?`<div class="v42-menu"><button type="button" class="danger-btn" data-item-delete="${esc(r.id)}">删除物品</button></div>`:''}</div>
 </div>`).join(''):'<div class="friendly-empty">尚未记录物品。点击“添加物品”填写存放位置。</div>')}
 </section><p class="v42-life-note">仅保存在当前浏览器。提醒不会在网页关闭后发送系统通知。</p>`;
}
function reminderDialog(id){const r=state.reminders.find(x=>x.id===id);openDialog(formFrame(r?'编辑个人提醒':'添加个人提醒',`<input type="hidden" name="id" value="${esc(r?.id||'')}"><div class="form-field"><label for="reminderText">提醒内容</label><input id="reminderText" name="text" maxlength="100" required placeholder="例如：周末洗衣服" value="${esc(r?.text||'')}"></div><div class="form-field"><label for="reminderDue">日期（可选）</label><input id="reminderDue" type="date" name="due" value="${esc(r?.due||'')}"></div><p class="small muted">这是站内清单，不会在浏览器关闭后自动弹出通知。</p>`,'reminder'));}
function itemDialog(id){const r=state.items.find(x=>x.id===id);openDialog(formFrame(r?'编辑个人物品':'添加个人物品',`<input type="hidden" name="id" value="${esc(r?.id||'')}"><div class="form-field"><label for="itemName">物品名称</label><input id="itemName" name="name" maxlength="80" required placeholder="例如：蓝牙耳机" value="${esc(r?.name||'')}"></div><div class="form-field"><label for="itemPlace">存放位置（可选）</label><input id="itemPlace" name="place" maxlength="80" placeholder="例如：书桌抽屉" value="${esc(r?.place||'')}"></div>`,'item'));}
/* UI-only preference changes should not discard the current page DOM or focus. */
function applyTheme(){
 const theme=state.settings.theme==='dark'?'dark':'light';
 const root=document.documentElement;
 root.dataset.theme=theme;
 root.classList.toggle('theme-light',theme==='light');
 const accent=['emerald','blue','violet','amber','graphite'].includes(state.settings.accent)?state.settings.accent:'emerald';
 const material=state.settings.material==='glass'?'glass':'clean';
 const density=state.settings.density==='compact'?'compact':'comfortable';
 root.dataset.accent=accent;
 root.dataset.material=material;
 root.dataset.density=density;
 const meta=document.querySelector('meta[name="theme-color"]');
 if(meta)meta.setAttribute('content',theme==='dark'?'#0B1220':'#F5F7FA');
 const themeSel=$('themeSelect');
 if(themeSel&&themeSel.value!==theme)themeSel.value=theme;
 for(const b of document.querySelectorAll('[data-appearance-theme]'))b.setAttribute('aria-pressed',String(b.dataset.appearanceTheme===theme));
 for(const b of document.querySelectorAll('[data-appearance-accent]'))b.setAttribute('aria-pressed',String(b.dataset.appearanceAccent===accent));
 for(const b of document.querySelectorAll('[data-appearance-material]'))b.setAttribute('aria-pressed',String(b.dataset.appearanceMaterial===material));
 for(const b of document.querySelectorAll('[data-appearance-density]'))b.setAttribute('aria-pressed',String(b.dataset.appearanceDensity===density));
}
function render(){pruneLocalUndo();const previousApp=$('app');const focusedEl=document.activeElement;const focusAttrs=['data-task-source','data-audit-filter','data-action','data-home-day','data-timetable-mode','data-timetable-day','data-filter','data-academic-tab','data-notice-filter','data-life-tab','data-task-toggle','data-owner-duration-toggle','data-owner-duration-choice'];const renderFocus=previousApp.contains(focusedEl)?focusAttrs.map(attr=>[attr,focusedEl?.getAttribute(attr)]).find(([,value])=>value!==null):null;const searchId=focusedEl?.id;const restoreSearch=previousApp.contains(focusedEl)&&((page==='academic'&&searchId==='noticeSearch')||(page==='tasks'&&searchId==='taskSearch'));const taskFocusIndex=page==='tasks'&&focusedEl?.matches?.('.v4-task-list [data-task-toggle]')?Array.from(previousApp.querySelectorAll('.v4-task-list [data-task-toggle]')).indexOf(focusedEl):-1;const taskScroll=window.scrollY;const preserveTaskTools=previousApp.querySelector('.xu-task-tools')?.open===true;const preserveInboxOpen=previousApp.querySelector('.xu-inbox-details')?.open===true;const preserveHomeworkOpen=page==='tasks'&&previousApp.querySelector('.xu-work-details')?.open===true;const preserveLegacyOpen=page==='profile'&&Boolean(previousApp.querySelector('.x-v7-legacy-links')?.open);const preserveCourseId=page==='timetable'?previousApp.querySelector('.v42-row-more[open] [data-class-delete]')?.dataset.classDelete:null;const preserveAdvanced=page==='settings'?[...previousApp.querySelectorAll('.xu-advanced-tools')].map((el,i)=>el.open?i:-1).filter(i=>i>=0):[];const preserveSchoolManage=page==='settings'?[...previousApp.querySelectorAll('.xu-school-manage[open]')].map(el=>el.dataset.xuSchoolProvider).filter(Boolean):[];const preserveConnectionMore=page==='settings'&&previousApp.querySelector('.xu-connection-more')?.open===true;const preserveConnectionDiagnostic=page==='settings'&&previousApp.querySelector('.xu-connection-diagnostics')?.open===true;const preserveSchoolAuthOpen=page==='settings'?
 [...previousApp.querySelectorAll('.xu-school-manage')].flatMap(group=>{
  const details=[...group.querySelectorAll('details')],provider=group.dataset.xuSchoolProvider;
  return details.flatMap((el,i)=>el.open&&provider?[{provider,index:i}]:[]);
 }):[];const durationOpenIndexes=['profile','settings'].includes(page)?[...previousApp.querySelectorAll('.xu-owner-duration-pref')].map((el,i)=>{const panel=el.querySelector('[data-owner-duration-panel]');return panel&&!panel.hidden?i:-1;}).filter(i=>i>=0):[];const pages={dashboard,study:studyPage,timetable,academic:academicPage,campus:campusPage,tasks:tasksPage,reconcile:auditPage,ticktick:ticktickPage,scenes:scenesPage,profile:profilePage,settings:settingsPage,nfc:nfcPage,life:lifePage};$('app').innerHTML=pages[page]();for(const [selector,open] of [['.xu-task-tools',preserveTaskTools],['.xu-inbox-details',preserveInboxOpen]]){const el=$('app').querySelector(selector);if(open&&el)el.open=true;}window.scrollTo({top:taskScroll,behavior:'instant'});if(preserveHomeworkOpen){const details=$('app').querySelector('.xu-work-details');if(details)details.open=true;}if(preserveConnectionMore){const section=$('app').querySelector('.xu-connection-more');if(section)section.open=true;}if(preserveConnectionDiagnostic){const panel=$('app').querySelector('.xu-connection-diagnostics');if(panel)panel.open=true;}if(preserveSchoolManage.length){for(const name of preserveSchoolManage){const row=[...$('app').querySelectorAll('.xu-school-manage')].find(el=>el.dataset.xuSchoolProvider===name);if(row)row.open=true;}}if(durationOpenIndexes.length){const prefs=$('app').querySelectorAll('.xu-owner-duration-pref');for(const i of durationOpenIndexes){const panel=prefs[i]?.querySelector('[data-owner-duration-panel]'),toggle=prefs[i]?.querySelector('[data-owner-duration-toggle]');if(panel&&toggle){panel.hidden=false;toggle.setAttribute('aria-expanded','true');}}}if(renderFocus){const [attr,value]=renderFocus;const same=Array.from(previousApp.querySelectorAll('['+attr+']')).find(el=>el.getAttribute(attr)===value);if(same)same.focus({preventScroll:true});else if(attr==='data-task-toggle'&&taskFocusIndex>=0){const next=previousApp.querySelectorAll('.v4-task-list [data-task-toggle]');(next[Math.min(taskFocusIndex,next.length-1)]||previousApp.querySelector('[data-filter="'+taskFilter+'"]'))?.focus({preventScroll:true});}}if(restoreSearch)$(searchId)?.focus({preventScroll:true});if(preserveLegacyOpen){const details=$('app').querySelector('.x-v7-legacy-links');if(details)details.open=true;}if(preserveCourseId){const button=Array.from($('app').querySelectorAll('[data-class-delete]')).find(el=>el.dataset.classDelete===preserveCourseId);const details=button?.closest('.v42-row-more');if(details)details.open=true;}if(preserveAdvanced.length){const panels=$('app').querySelectorAll('.xu-advanced-tools');for(const i of preserveAdvanced)if(panels[i])panels[i].open=true;}for(const item of preserveSchoolAuthOpen){
 const group=[...$('app').querySelectorAll('.xu-school-manage')]
  .find(el=>el.dataset.xuSchoolProvider===item.provider);
 const panel=group?.querySelectorAll('details')[item.index];
 if(panel)panel.open=true;
}updateWebNav();$('breadcrumb').textContent=nameMap[page];const hSub=$('headerSub');if(hSub){const pNow=now(),subMap={dashboard:`${pNow.month}月${pNow.dateNumber}日 · ${WEEKDAYS[pNow.day]}`,timetable:'单日与整周课表',academic:'公开通知、考试与学业概览',campus:'华水官方服务目录',tasks:`待办 ${workspaceTasks('open').length} 项`,ticktick:'滴答只读镜像看板',reconcile:'多源任务状态核对',profile:'账户、外观与显示',settings:'校序云端与教务连接',scenes:'专注与快捷场景',nfc:'NFC 标签绑定与验证',life:'个人提醒与物品'};hSub.textContent=subMap[page]||'华水校园工作台';}$('campusChip').textContent=CAMPUSES[state.settings.campus].name;const quick=$('quickAdd'),action=({dashboard:'add-task',tasks:'add-task',timetable:'add-class'})[page]||'quick-add';quick.dataset.action=action;quick.hidden=!['dashboard','tasks','timetable'].includes(page);quick.setAttribute('aria-label',({dashboard:'新增任务',tasks:'新增任务',timetable:'新增课程'})[page]||'新增项目');applyTheme();tick();if(page==='ticktick')queueMicrotask(()=>void XiaoxuTickTickBoard.refreshIfStale(0));if(noticeStatus==='idle'&&(page==='dashboard'||page==='academic'&&academicTab==='notices')){restorePublicNotices();queueMicrotask(()=>loadPublicNotices());}}


 // After owner authentication, the connection-center page may read its status.
 // This does not opt into cloud workspace sync or sign in to school websites.
 let myConnectionStatusRequested=false;
 function maybeReadMyConnections(){
  if(page!=='settings'||cloudWasOptedIn()||myConnectionStatusRequested||
     !window.XiaoxuOwnerAuth?.connected?.())return;
  myConnectionStatusRequested=true;
  void XiaoxuAcademic.readConnectionStatus().then(ok=>{
   if(ok&&page==='settings')render();
  }).catch(()=>{if(page==='settings')render();});
 }
// Source prototype: five domains; existing route/data handlers remain authoritative.
const XU_DOMAIN_TABS=Object.freeze({
 tasks:[['tasks','待办清单'],['ticktick','滴答清单'],['review','学习通审核'],['reconcile','任务对账']],
 profile:[['profile','账户与偏好'],['settings','数据连接'],['nfc','NFC'],['scenes','场景'],['life','生活']],
 academic:ACADEMIC_TABS.map(({id,label})=>[id==='campus'?'campus':'academic/'+id,label])
});
function updateWebNav(){
 const nav=$('sidebarNav'),owner=XiaoxuWebRouter.selected(page);
 const direct=page==='tasks'&&taskFilter==='review'?'review':page==='academic'?'academic/'+academicTab:page;
 for(const link of nav.querySelectorAll('.nav-link')){
  const current=link.dataset.page===owner;
  link.classList.toggle('active',current);
  link.setAttribute('aria-current',current?'page':'false');
 }
 const tabs=$('xuDomainTabs');
 const academic=owner==='academic',choices=XU_DOMAIN_TABS[owner]||[];
 const focused=tabs.contains(document.activeElement);
 tabs.classList.toggle('x-v7-secondary',academic);
 if(academic)tabs.setAttribute('role','tablist');else tabs.removeAttribute('role');
 const markup=choices.map(([route,label])=>{
  const selected=route===direct;
  if(academic){
   const id=route==='campus'?'campus':route.slice(9);
   return '<button type="button" role="tab" class="xu-tab'+(selected?' selected':'')+'" id="xu-tab-'+id+'" data-academic-tab="'+id+'" data-domain-route="'+route+'" aria-controls="xu-academic-panel" aria-selected="'+selected+'" aria-current="'+(selected?'page':'false')+'" tabindex="'+(selected?'0':'-1')+'">'+label+'</button>';
  }
  return '<a class="xu-tab" href="#'+route+'" data-domain-route="'+route+'" aria-current="'+(selected?'page':'false')+'">'+label+'</a>';
 }).join('');
 const changed=tabs.innerHTML!==markup;
 if(changed)tabs.innerHTML=markup;
 tabs.hidden=!choices.length;
 if(changed){
  const active=tabs.querySelector('[aria-current="page"]');
  if(focused)active?.focus({preventScroll:true});
  if(active){
   const box=active.getBoundingClientRect(),rail=tabs.getBoundingClientRect();
   if(box.left<rail.left)tabs.scrollLeft+=box.left-rail.left;
   else if(box.right>rail.right)tabs.scrollLeft+=box.right-rail.right;
  }
 }
}
function applyWebRoute(route){
 if(location.hash==='#wechat-admin')history.replaceState(null,'',route.hash);
 const changed=page!==route.page||route.academicTab!==undefined&&academicTab!==route.academicTab;
 if(route.taskFilter!==null)taskFilter=route.taskFilter;
 if(route.academicTab)academicTab=route.academicTab;
 if(page==='nfc'&&route.page!=='nfc'){
  if(nfc.controller)stopNfcScan({silent:true});
  if(nfc.writeController)stopNfcWrite({silent:true});
 }
 page=route.page;
 if(changed){
  const host=$('app');
  if(host){host.classList.remove('xu-route-enter');void host.offsetWidth;host.classList.add('xu-route-enter');}
 }
}
function navigateWebRoute(route){
 applyWebRoute(route);
 render();
 maybeReadMyConnections();
 window.scrollTo({top:0,behavior:'instant'});
}
function setPage(next){
 const route=XiaoxuWebRouter.resolve(next);
 if(!route)return;
 if(location.hash!==route.hash)history.pushState(null,'',route.hash);
 navigateWebRoute(route);
}
function selectAcademicTab(tab){
 const route=XiaoxuWebRouter.resolve(tab==='campus'?'campus':'academic/'+tab);
 if(!route)return;
 if(location.hash!==route.hash)history.pushState(null,'',route.hash);
 applyWebRoute(route);
 render();
}
function tick(){const p=now();$('dateChip').textContent=`${p.month}月${p.dateNumber}日 · ${WEEKDAYS[p.day]}`;document.querySelectorAll('[data-clock]').forEach(x=>x.textContent=p.time);if($('timerDisplay'))$('timerDisplay').textContent=timerText();}
function timerText(){return `${String(Math.floor(timer.remaining/60)).padStart(2,'0')}:${String(timer.remaining%60).padStart(2,'0')}`;}
function saveTimerState(){state.focusTimer={duration:timer.duration,remaining:timer.remaining,running:timer.running,deadline:timer.deadline};persist();}
function restoreTimerState(){
 if(timer.interval)clearInterval(timer.interval);
 const restored=normalizeFocusTimer(state.focusTimer);
 Object.assign(timer,restored,{interval:null});
 if(timer.running)timer.interval=setInterval(timerSync,1000);
}
function timerSync(){
 if(!timer.running)return;
 timer.remaining=Math.max(0,Math.ceil((timer.deadline-Date.now())/1000));
 if(timer.remaining===0){
  timerStop();toast('本页专注计时结束（页面关闭期间不会发送系统通知）');return;
 }
 tick();
}
function timerStart(){
 if(timer.running)return;
 if(timer.remaining<=0)timer.remaining=timer.duration*60;
 timer.running=true;timer.deadline=Date.now()+timer.remaining*1000;
 timer.interval=setInterval(timerSync,1000);saveTimerState();render();
}
function timerStop(){
 if(timer.running)timer.remaining=Math.max(0,Math.ceil((timer.deadline-Date.now())/1000));
 timer.running=false;if(timer.interval)clearInterval(timer.interval);timer.interval=null;timer.deadline=0;
 saveTimerState();
}
function timerReset(){timerStop();timer.remaining=timer.duration*60;saveTimerState();render();}
function timerSetDuration(minutes){
 if(![15,25,45].includes(minutes))return;
 timerStop();timer.duration=minutes;timer.remaining=minutes*60;saveTimerState();render();
}

function openDialog(html){const dialog=$('editor');dialog.classList.remove('search-editor','home-layout-dialog','form-editor');$('editorContent').innerHTML=html;const form=$('modalForm');dialog.classList.toggle('form-editor',!!form);dialog.setAttribute('aria-label',dialog.querySelector('h2')?.textContent||'DORM OS 操作窗口');if(form)form.addEventListener('submit',event=>{event.preventDefault();event.stopPropagation();processForm(form);});dialog.showModal();}
function formFrame(title,body,kind=""){return `<form id="modalForm" class="dorm-form" ${kind?`data-form="${esc(kind)}"`:""}><header class="dorm-form-header"><h2>${esc(title)}</h2></header><div class="dorm-form-body">${body}</div><div class="modal-actions dorm-form-actions"><button type="button" class="secondary" data-action="close-modal">取消</button><button type="submit" class="primary">保存</button></div></form>`;}
function taskDialog(id,cloudId=''){
 const cloud=cloudId?XiaoxuCloudTasks.editable(cloudId):null;
 if(cloudId&&!cloud){toast('云端任务已经变化，请重新读取');return;}
 const local=cloud?null:state.tasks.find(x=>x.id===id);
 const item=cloud?{title:cloud.title,due:cloud.dueDate}:local;
 const newTask=!id&&!cloudId;
 const scope=newTask&&XiaoxuCloudTasks.isReady()?
  '<div class="form-field"><label for="taskSaveScope">保存位置</label><select id="taskSaveScope" name="saveScope">'+
  '<option value="cloud" selected>私人云端 · 可在手机和平板同步</option>'+
  '<option value="local">仅当前浏览器 · 离线保存</option></select>'+
  '<p class="small muted">云端任务目前保存名称和截止日期；类别只用于本机任务，旧任务不会自动上传。</p></div>':'';
 const category=cloud?'':'<div class="form-field"><label for="taskCategory">本机类别</label><select name="category" id="taskCategory">'+
  CATEGORIES.map(c=>'<option '+(local?.category===c?'selected':'')+'>'+esc(c)+'</option>').join('')+
  '</select></div>';
 openDialog(formFrame(cloud?'编辑云端任务':local?'编辑任务':'新增任务',
  '<input name="id" type="hidden" value="'+esc(local?.id||'')+'">'+
  '<input name="cloudId" type="hidden" value="'+esc(cloudId)+'">'+
  '<div class="form-field"><label for="taskTitle">任务名称 *</label>'+
  '<input id="taskTitle" name="title" maxlength="100" required placeholder="例如：完成高数作业" value="'+esc(item?.title||'')+'"></div>'+
  scope+'<div class="grid-fields">'+category+
  '<div class="form-field"><label for="taskDue">截止日期（可选）</label>'+
  '<input id="taskDue" type="date" name="due" value="'+esc(item?.due||'')+'"></div></div>'));
 $('modalForm').dataset.form='task';$('taskTitle').focus();
}
function classDialog(id){const c=state.classes.find(x=>x.id===id);openDialog(formFrame(c?'编辑课程':'添加课程',`<input name="id" type="hidden" value="${esc(c?.id||'')}"><div class="form-field"><label for="classSubject">课程名称 *</label><input id="classSubject" name="subject" maxlength="80" placeholder="例如：高等数学" required value="${esc(c?.subject||'')}"></div><div class="grid-fields"><div class="form-field"><label for="classDay">星期</label><select id="classDay" name="day">${[1,2,3,4,5,6,0].map(d=>`<option value="${d}" ${c?.day===d?'selected':''}>${WEEKDAYS[d]}</option>`).join('')}</select></div><div class="form-field"><label for="classLocation">教室</label><input id="classLocation" name="location" maxlength="60" placeholder="如教学楼 A201" value="${esc(c?.location||'')}"></div></div><div class="grid-fields"><div class="form-field"><label for="classStart">开始时间</label><input id="classStart" name="start" type="time" required value="${esc(c?.start||'08:00')}"></div><div class="form-field"><label for="classEnd">结束时间</label><input id="classEnd" name="end" type="time" required value="${esc(c?.end||'09:40')}"></div></div>`));$('modalForm').dataset.form='class';$('classSubject').focus();}
function balanceDialog(){openDialog(formFrame('手动记录宿舍电费',`<p class="small muted">这里只保存你主动输入的数值，不连接学校收费系统。</p><div class="form-field"><label for="balanceInput">电费余额（人民币）</label><input id="balanceInput" name="balance" type="number" min="0" max="99999" step="0.01" required value="${state.electricity.balance??''}" placeholder="例如 35.50"></div>`));$('modalForm').dataset.form='balance';}
async function processForm(form){const d=new FormData(form);
 if(form.dataset.form==='encrypt-backup'){
   const password=String(d.get('password')||''),repeat=String(d.get('repeat')||'');
   if(password.length<10||password!==repeat){toast('密码至少 10 位，且两次输入必须一致');return;}
   try{const encrypted=await encryptBackup(state,password);download('dorm-os-encrypted-'+now().date+'.json',JSON.stringify(encrypted,null,2));$('editor').close();toast('加密备份已下载，请妥善保管密码');}catch(err){console.error('备份加密失败',err);toast('加密失败，请使用支持 Web Crypto 的 HTTPS 浏览器');}return;
 }
 if(form.dataset.form==='decrypt-backup'){
   if(!pendingEncryptedBackup){toast('请重新选择备份文件');return;}
   let restored;try{restored=await decryptBackup(pendingEncryptedBackup,String(d.get('password')||''));}
   catch(err){toast('解密失败：密码错误、文件损坏或格式不兼容');return;}
   if(applyImportedBackup(restored,String(d.get('mode')||'merge'))){pendingEncryptedBackup=null;$('editor').close();}
   return;
 }
 if(form.dataset.form==='import-plain'){
   if(!pendingPlainBackup){toast('请重新选择普通备份文件');return;}
   if(applyImportedBackup(pendingPlainBackup,String(d.get('mode')||'merge'))){pendingPlainBackup=null;$('editor').close();}
   return;
 }

 if(form.dataset.form==='scene-link'){saveSceneLinkForm(d);return;}
 if(form.dataset.form==='tag'){const id=String(d.get('id')||'').trim();const name=String(d.get('name')||'').trim().slice(0,40);const scene=String(d.get('scene')||'');if(!name||!sceneDefs.some(x=>x.id===scene)){toast('请输入有效标签名称与场景');return;}const old=state.nfcTags.find(x=>x.id===id);if(old){if(old.scene!==scene){old.readAt='';old.readScene='';}old.name=name;old.scene=scene;}else{if(state.nfcTags.length>=60){toast('标签数量达到上限');return;}state.nfcTags.push({id:newId(),name,scene,createdAt:new Date().toISOString()});}log(`保存 NFC 标签：${name}`);persist();$('editor').close();render();toast(old&&old.writtenScene&&old.writtenScene!==old.scene?'场景已改绑，请重新写入实体 NFC 标签':'标签配置已保存');return;}
 if(form.dataset.form==='reminder'){const text=String(d.get('text')||'').trim().slice(0,100),due=String(d.get('due')||''),id=String(d.get('id')||'');if(!text){toast('请输入提醒内容');return;}const record=state.reminders.find(x=>x.id===id);if(record){record.text=text;record.due=/^\d{4}-\d{2}-\d{2}$/.test(due)?due:'';}else{if(state.reminders.length>=120){toast('提醒最多保存 120 项');return;}state.reminders.push({id:newId(),text,due:/^\d{4}-\d{2}-\d{2}$/.test(due)?due:'',done:false});}persist();$('editor').close();render();toast('提醒已保存');return;}
 if(form.dataset.form==='item'){const name=String(d.get('name')||'').trim().slice(0,80),place=String(d.get('place')||'').trim().slice(0,80),id=String(d.get('id')||'');if(!name){toast('请输入物品名称');return;}const record=state.items.find(x=>x.id===id);if(record){record.name=name;record.place=place;}else{if(state.items.length>=120){toast('物品最多保存 120 项');return;}state.items.push({id:newId(),name,place});}persist();$('editor').close();render();toast('物品已保存');return;}
if(form.dataset.form==='task'&&(d.get('cloudId')||(!d.get('id')&&d.get('saveScope')==='cloud'))){
  const title=String(d.get('title')||'').trim().slice(0,100);
  const dueDate=String(d.get('due')||''),cloudId=String(d.get('cloudId')||'');
  if(!title){toast('请输入任务名称');return;}
  const saveButton=form.querySelector('[type="submit"]');
  if(saveButton?.disabled)return;
  if(saveButton)saveButton.disabled=true;
  try{
   const result=cloudId?await XiaoxuCloudTasks.updatePersonal(cloudId,{title,dueDate}):
    await XiaoxuCloudTasks.createPersonal({title,dueDate});
   $('editor').close();render();
   toast(result.cloudListRefreshed===false?'已保存到云端，但列表刷新失败；请稍后手动刷新':
    cloudId?'云端任务已更新':'任务已保存到私人云端，其他设备可刷新查看');
  }catch(err){toast('云端保存失败：'+String(err.message||'请重试'));}
  finally{if(saveButton)saveButton.disabled=false;}
  return;
 }
 if(form.dataset.form==='task'){const title=String(d.get('title')||'').trim().slice(0,100);if(!title){toast('请输入任务名称');return;}const id=String(d.get('id')||'');const current=state.tasks.find(x=>x.id===id);const record={...current,id:current?.id||newId(),title,category:CATEGORIES.includes(d.get('category'))?d.get('category'):'其他',due:String(d.get('due')||''),dueAt:current?.due===String(d.get('due')||'')?current?.dueAt||'':'',done:current?.done||false,createdAt:current?.createdAt||new Date().toISOString()};if(current)Object.assign(current,record);else state.tasks.push(record);log(`${current?'修改':'新增'}任务：${title}`);}else if(form.dataset.form==='class'){const subject=String(d.get('subject')||'').trim().slice(0,80),start=d.get('start'),end=d.get('end');if(!subject||!start||!end||start>=end){toast('请检查课程名称及时间顺序');return;}const id=String(d.get('id')||'');const current=state.classes.find(x=>x.id===id);const record={id:current?.id||newId(),subject,day:Number(d.get('day')),start,end,location:String(d.get('location')||'').trim().slice(0,60)};if(current)Object.assign(current,record);else state.classes.push(record);log(`${current?'修改':'新增'}课程：${subject}`);}else if(form.dataset.form==='campus-link'){const name=String(d.get('name')||'').trim().slice(0,40),url=String(d.get('url')||'').trim();if(!name||!/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(url)||url.length>300){toast('请输入有效 HTTPS 地址和服务名称');return;}if(state.campusLinks.length>=30){toast('自定义入口最多 30 个');return;}state.campusLinks.push({id:newId(),name,url});log(`添加校园服务：${name}`);} else if(form.dataset.form==='balance'){const raw=String(d.get('balance')||'');const n=Number(raw);if(raw===''||!Number.isFinite(n)||n<0||n>99999){toast('请输入有效的非负余额');return;}state.electricity={balance:Math.round(n*100)/100,updatedAt:new Date().toISOString()};log('手动更新电费余额');}
  persist();$('editor').close();render();toast('已保存到当前浏览器');}
function weatherCacheKey(){return `dorm-os-weather-${state.settings.campus}`;}
function loadWeather(){try{const raw=localStorage.getItem(weatherCacheKey());weather=raw?JSON.parse(raw):null;}catch{weather=null;}}
async function fetchWeather(force=false){if(weatherLoading)return;const key=weatherCacheKey();loadWeather();if(!force && weather && Date.now()-new Date(weather.fetchedAt).getTime()<30*60*1000){if(page==='dashboard')render();return;}
  weatherLoading=true;weatherError='';if(page==='dashboard')render();const campus=CAMPUSES[state.settings.campus],currentKey=state.settings.campus;
  const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),10000);
  try{const url=new URL('https://api.open-meteo.com/v1/forecast');url.search=new URLSearchParams({latitude:String(campus.lat),longitude:String(campus.lon),current:'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code',daily:'temperature_2m_max,temperature_2m_min,precipitation_probability_max',forecast_days:'1',timezone:'Asia/Shanghai'}).toString();const resp=await fetch(url,{signal:controller.signal,cache:'no-store'});if(!resp.ok)throw new Error(`HTTP ${resp.status}`);const data=await resp.json();if(!Number.isFinite(data.current?.temperature_2m)||!Number.isFinite(data.current?.apparent_temperature))throw new Error('天气数据无效');const item={temp:data.current.temperature_2m,feels:data.current.apparent_temperature,code:data.current.weather_code,rain:data.current.precipitation??0,humidity:data.current.relative_humidity_2m??null,rainChance:data.daily?.precipitation_probability_max?.[0]??0,max:data.daily?.temperature_2m_max?.[0]??data.current.temperature_2m,min:data.daily?.temperature_2m_min?.[0]??data.current.temperature_2m,fetchedAt:new Date().toISOString()};localStorage.setItem(key,JSON.stringify(item));if(state.settings.campus===currentKey){weather=item;weatherError='';}}
  catch(e){if(state.settings.campus===currentKey){weatherError=weather?'联网失败，仍显示上次缓存。':`获取失败（${e.name==='AbortError'?'请求超时':'检查网络连接'}），稍后可重试。`;}}
  finally{clearTimeout(timeout);weatherLoading=false;if(page==='dashboard')render();}}
function escapeIcsText(value){return String(value??'').replace(/\\/g,'\\\\').replace(/\r\n|\r|\n/g,'\\n').replace(/;/g,'\\;').replace(/,/g,'\\,');}
function validIcsDate(raw){
 if(typeof raw!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(raw))return null;
 const date=new Date(raw+'T00:00:00.000Z');
 return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===raw?date:null;
}
function icsDate(date){return date.toISOString().slice(0,10).replace(/-/g,'');}
function foldIcsLine(line){
 const encoder=new TextEncoder();let out='',bytes=0;
 for(const char of String(line)){
  const length=encoder.encode(char).length;
  if(bytes+length>75){out+='\r\n ';bytes=1;}
  out+=char;bytes+=length;
 }
 return out;
}
function exportPersonalCalendar(data,at=new Date()){
 const stamp=at.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
 const events=[];
 function add(kind,id,title,due){
  const date=validIcsDate(due);
  if(!date)return;
  const next=new Date(date.getTime()+86400000);
  events.push({due,title,lines:[
   'BEGIN:VEVENT',
   'UID:'+kind+'-'+encodeURIComponent(id)+'@dorm-os.local',
   'DTSTAMP:'+stamp,
   'DTSTART;VALUE=DATE:'+icsDate(date),
   'DTEND;VALUE=DATE:'+icsDate(next),
   'SUMMARY:'+escapeIcsText(title),
   'DESCRIPTION:'+escapeIcsText('DORM OS 导出；全天日期仅标记截止日，不包含具体提醒时间'),
   'END:VEVENT'
  ]});
 }
 for(const task of data.tasks||[])if(!task.done)add('task',task.id,'学习任务：'+task.title,task.due);
 for(const reminder of data.reminders||[])if(!reminder.done)add('reminder',reminder.id,'生活提醒：'+reminder.text,reminder.due);
 events.sort((a,b)=>a.due.localeCompare(b.due)||a.title.localeCompare(b.title));
 const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//DORM OS//Personal Deadlines//ZH','CALSCALE:GREGORIAN','X-WR-CALNAME:'+escapeIcsText('校序待办与截止日期'),...events.flatMap(e=>e.lines),'END:VCALENDAR'];
 return {count:events.length,content:lines.map(foldIcsLine).join('\r\n')+'\r\n'};
}
function exportPersonalCalendarFile(){
 const result=exportPersonalCalendar(state);
 if(!result.count){toast('没有带有效截止日期且未完成的任务或提醒');return;}
 download('dorm-os-deadlines-'+now().date+'.ics',result.content,'text/calendar');
 toast('已导出 '+result.count+' 个全天日历事件，可导入个人日历');
}
function parseCSV(text){const rows=[];let row=[],s='',q=false;for(let i=0;i<text.length;i++){const ch=text[i];if(q){if(ch==='"'&&text[i+1]==='"'){s+='"';i++;}else if(ch==='"')q=false;else s+=ch;}else{if(ch==='"')q=true;else if(ch===','){row.push(s);s='';}else if(ch==='\n'){row.push(s.replace(/\r$/,''));rows.push(row);row=[];s='';}else s+=ch;}}if(q)throw new Error('CSV 引号没有闭合');if(s!==''||row.length){row.push(s);rows.push(row);}const heading=rows.shift()?.map(x=>x.replace(/^\uFEFF/,'').trim())||[];const expected=['day','subject','start','end','location'];if(expected.some((x,i)=>heading[i]!==x))throw new Error('表头必须为 day,subject,start,end,location');const classes=[];for(const r of rows){if(r.every(x=>!x.trim()))continue;const days={'周日':0,'周一':1,'周二':2,'周三':3,'周四':4,'周五':5,'周六':6};const day=r[0] in days?days[r[0]]:Number(r[0]);const record={id:newId(),day,start:r[2]?.trim(),end:r[3]?.trim(),subject:r[1]?.trim(),location:r[4]?.trim()||''};if(!Number.isInteger(day)||day<0||day>6||!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(record.start)||!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(record.end)||record.start>=record.end||!record.subject)throw new Error(`第 ${rows.indexOf(r)+2} 行数据不符合课程格式`);classes.push(record);}if(classes.length>150)throw new Error('单次导入课程不能超过 150 条');return classes;}
async function csvImport(){const f=document.createElement('input');f.type='file';f.accept='.csv,text/csv';f.onchange=async()=>{if(!f.files?.length)return;try{const text=await f.files[0].text();const rows=parseCSV(text);if(!rows.length){toast('文件中没有有效课程');return;}if(state.classes.length+rows.length>150)throw new Error('总课程数超过 150');if(!confirm(`即将追加 ${rows.length} 门周课表课程，确定吗？`))return;state.classes.push(...rows);log(`导入 ${rows.length} 条 CSV 课程`);persist();render();toast(`成功导入 ${rows.length} 条课程`);}catch(e){toast(`导入失败：${e.message}`);}};f.click();}
function mergePersonalBackup(current,incoming){
 const local=safeState(current),remote=safeState(incoming),data=structuredClone(local);
 const caps={tasks:300,classes:150,calendarEvents:1200,campusLinks:30,nfcTags:60,reminders:120,items:120,sceneLinks:40};
 let added=0,conflicts=0,capacitySkipped=0;
 for(const [field,limit] of Object.entries(caps)){
   const found=new Map(data[field].map(item=>[item.id,item]));
   for(const entry of remote[field]){
     if(found.has(entry.id)){
       if(JSON.stringify(found.get(entry.id))!==JSON.stringify(entry))conflicts++;
       continue;
     }
     if(data[field].length>=limit){capacitySkipped++;continue;}
     data[field].push(entry);found.set(entry.id,entry);added++;
   }
 }
 const eventKeys=new Set(data.events.map(e=>e.at+'\n'+e.text));
 for(const e of remote.events){const k=e.at+'\n'+e.text;if(!eventKeys.has(k)){data.events.push(e);eventKeys.add(k);}}
 data.events=data.events.slice(-80);
 return {data:safeState(data),added,conflicts,capacitySkipped};
}
function applyImportedBackup(imported,mode){
 const isReplace=mode==='replace';
 const result=isReplace?{data:safeState(imported),added:0,conflicts:0,capacitySkipped:0}:mergePersonalBackup(state,imported);
 const message=isReplace?'将覆盖本浏览器全部个人数据，此操作无法自动撤销。确定？':'合并将新增 '+result.added+' 条记录；'+result.conflicts+' 条同 ID 冲突优先保留本机；'+result.capacitySkipped+' 条容量已满未导入。确定？';
 if(!confirm(message))return false;
 const original=state;state=result.data;if(!persist()){state=original;return false;}
 restoreTimerState();weather=null;loadWeather();setPage('dashboard');toast(isReplace?'完整恢复成功':'合并成功，新增 '+result.added+' 条');
 return true;
}
const ENCRYPTED_BACKUP_MARKER='dorm-os-encrypted-v1';
const BACKUP_KDF_ITERATIONS=250000;
function bytesToBase64(bytes){let str='';for(let i=0;i<bytes.length;i+=16384)str+=String.fromCharCode(...bytes.subarray(i,i+16384));return btoa(str);}
function base64ToBytes(value){if(typeof value!=='string'||value.length>3000000||!/^[A-Za-z0-9+/=]+$/.test(value))throw Error('无效加密内容');return Uint8Array.from(atob(value),c=>c.charCodeAt(0));}
async function deriveBackupKey(password,salt,iterations){const material=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveKey']);return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations,hash:'SHA-256'},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);}
async function encryptBackup(data,password){
 if(!globalThis.crypto?.subtle||typeof password!=='string'||password.length<10)throw Error('加密不可用或密码过短');
 const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
 const key=await deriveBackupKey(password,salt,BACKUP_KDF_ITERATIONS);
 const ciphertext=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(JSON.stringify(data))));
 return {format:ENCRYPTED_BACKUP_MARKER,kdf:'PBKDF2-SHA256',iterations:BACKUP_KDF_ITERATIONS,cipher:'AES-256-GCM',salt:bytesToBase64(salt),iv:bytesToBase64(iv),data:bytesToBase64(ciphertext)};
}
async function decryptBackup(backup,password){
 if(!backup||backup.format!==ENCRYPTED_BACKUP_MARKER||backup.kdf!=='PBKDF2-SHA256'||backup.cipher!=='AES-256-GCM'||backup.iterations!==BACKUP_KDF_ITERATIONS)throw Error('加密格式不支持');
 const salt=base64ToBytes(backup.salt),iv=base64ToBytes(backup.iv),ciphertext=base64ToBytes(backup.data);
 if(salt.length!==16||iv.length!==12||ciphertext.length<17||ciphertext.length>2000000)throw Error('加密数据无效');
 const key=await deriveBackupKey(password,salt,backup.iterations);
 const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv},key,ciphertext);
 return safeState(JSON.parse(new TextDecoder().decode(plain)));
}
function encryptedExportDialog(){
 if(!globalThis.crypto?.subtle){toast('加密导出需要 HTTPS 和 Web Crypto');return;}
 openDialog(formFrame('加密导出个人数据',`<div class="form-field"><label for="backupPassword">加密密码（至少 10 位）</label><input type="password" id="backupPassword" name="password" minlength="10" maxlength="200" autocomplete="new-password" required></div><div class="form-field"><label for="backupRepeat">确认密码</label><input type="password" id="backupRepeat" name="repeat" minlength="10" maxlength="200" autocomplete="new-password" required></div><p class="small muted">采用 AES-256-GCM 与 PBKDF2-SHA256。密码仅用于本机加密，不会被上传或写入备份；遗忘后无法恢复。</p>`,'encrypt-backup'));
}
function backupImportChoices(){
 return '<fieldset style="border:1px solid var(--border);padding:13px;border-radius:12px;margin:14px 0"><legend>导入方式</legend><label style="display:block;padding:8px 0"><input type="radio" name="mode" value="merge" checked> 合并（推荐）：本机已有数据优先</label><label style="display:block;padding:8px 0"><input type="radio" name="mode" value="replace"> 覆盖：完全替换本机数据</label></fieldset><p class="small muted">合并按记录 ID 去重；相同 ID 内容不同保留本机。建议先导出本机备份。</p>';
}
function encryptedImportDialog(){openDialog(formFrame('恢复加密备份','<div class="form-field"><label for="restorePassword">备份密码</label><input type="password" id="restorePassword" name="password" autocomplete="off" required></div>'+backupImportChoices(),'decrypt-backup'));}
function plainImportDialog(){openDialog(formFrame('导入普通备份',backupImportChoices(),'import-plain'));}
function exportedBackup(){return JSON.stringify(state,null,2);}
function quickAddDialog(){
 openDialog(`<section class="v4-quick-dialog"><h2>新增</h2><p class="small muted">选择要添加的内容</p><div class="v4-quick-grid">
 <button type="button" data-action="quick-task"><span>☑</span>任务</button>
 <button type="button" data-action="quick-class"><span>▦</span>课程</button>
 <button type="button" data-action="quick-reminder"><span>✦</span>提醒</button>
 <button type="button" data-action="quick-nfc"><span>◉</span>NFC 标签</button>
 </div><button type="button" class="secondary" data-action="close-modal">关闭</button></section>`);
}
function chooseQuickAdd(kind){
 if($('editor').open)$('editor').close();
 if(kind==='task')taskDialog();
 else if(kind==='class')classDialog();
 else if(kind==='reminder')reminderDialog();
 else if(kind==='nfc')tagDialog();
}
function clickAction(action){
 if(action.startsWith('deadline-ack:')){if(XiaoxuDeadlineReminders.ack(action.slice(13))){render();toast('已知道：不会改变任务完成状态');}return;}
 if(action==='academic-connect'){
  // A deliberate first connection opts this device into restoring the same
  // authorized owner workspace when the page is opened again.
  XiaoxuAcademic.connect().then(async()=>{
   rememberCloudOptIn(true);
   await XiaoxuCloudTasks.connect().catch(()=>null);
   await XiaoxuReminders.connect().catch(()=>null);
   render();toast('已读取可用的个人学业数据');
  }).catch(err=>{render();toast(String(err.message||'请先登录校序，再读取云端数据'));});
  return;
 }
 if(action==='academic-refresh'){XiaoxuAcademic.refresh().then(async()=>{if(XiaoxuCloudTasks.isReady())await XiaoxuCloudTasks.refresh().catch(()=>null);if(XiaoxuReminders.isConnected())await XiaoxuReminders.refresh().catch(()=>null);render();toast('已重新读取可用的服务端数据');}).catch(err=>toast(String(err.message||'读取失败')));return;}
 if(action==='academic-health'){XiaoxuAcademic.diagnose().then(status=>{render();toast(status.databaseReady?'校序数据服务自检通过':status.status==='database_schema_incomplete'?'数据库存在缺失迁移':'校序数据服务暂不可用');}).catch(err=>{render();toast(String(err.message||'自检失败'));});return;}
 if(action==='academic-disconnect'){clearPrivateCloudWorkspace();render();toast('已清除此页学业数据；未退出校序或解除学校授权');return;}

 if(action==='cloud-refresh'){XiaoxuCloudTasks.refresh().then(()=>{render();toast('云端任务已刷新');}).catch(err=>{render();toast(String(err.message));});return;}
 if(action==='cloud-preview'){XiaoxuCloudTasks.previewLegacy(state.tasks).then(r=>{render();toast('预览：可新增 '+r.toCreate+' 项，冲突 '+r.conflicts.length+' 项');}).catch(err=>{render();toast(String(err.message));});return;}
 if(action==='cloud-commit'){
  if(!confirm('确认将预览中的本机任务复制到本人云端？原本地任务与备份不会删除。'))return;
  XiaoxuCloudTasks.commitLegacy(state.tasks).then(r=>{render();toast('云端迁移成功：新增 '+r.created+' 项');}).catch(err=>{render();toast(String(err.message));});return;
 }
 if(action.startsWith('cloud-edit:')){taskDialog('',action.slice('cloud-edit:'.length));return;}
 if(action.startsWith('cloud-toggle:')){
  const segments=action.split(':');if(segments.length!==3)return;
  XiaoxuCloudTasks.toggle(segments[1],segments[2]).then(()=>{render();toast('云端个人完成状态已更新');}).catch(err=>{render();toast(String(err.message));});return;
 }
 if(action==='reminder-refresh'){
  XiaoxuReminders.refresh().then(()=>{render();toast('个人提醒已从云端刷新');}).catch(e=>{render();toast(String(e.message));});return;
 }
 if(action==='reminder-enable'||action==='reminder-disable'){
  XiaoxuReminders.settings(action==='reminder-enable').then(()=>{render();toast('站内提醒订阅已保存到私人云端');}).catch(e=>toast(String(e.message)));return;
 }
 if(action.startsWith('reminder-read:')){
  const suffix=action.slice('reminder-read:'.length),point=suffix.lastIndexOf(':');
  if(point<0)return;
  const key=suffix.slice(0,point),value=suffix.slice(point+1);
  if(!['true','false'].includes(value))return;
  XiaoxuReminders.mark(key,value==='true').then(()=>{render();toast('云端已读状态已更新');}).catch(e=>toast(String(e.message)));return;
 }
 
 if(action==='theme-v8'){state.settings.theme=state.settings.theme==='light'?'dark':'light';persist();applyTheme();return;}if(action==='quick-add')quickAddDialog();else if(action.startsWith('quick-'))chooseQuickAdd(action.slice(6));else if(action==='global-search')openGlobalSearch();else if(action==='home-layout')homeLayoutDialog();else if(action==='home-layout-save')saveHomeLayout();else if(action==='home-layout-reset'){homeLayoutDraft=defaultHomeLayout();renderHomeLayoutDialog();}else if(action==='add-task')taskDialog();else if(action==='add-class')classDialog();else if(action==='balance')balanceDialog();else if(action==='close-modal'){homeLayoutDraft=null;$('editor').classList.remove('home-layout-dialog');$('editor').close();}else if(action==='refresh-notices')loadPublicNotices(true);else if(action==='notice-alert-toggle')toggleNoticeBrowserAlerts();else if(action==='notice-mark-all')markAllNoticesRead();else if(action==='refresh-weather')fetchWeather(true);else if(action==='export-encrypted')encryptedExportDialog();else if(action==='export'){download(`dorm-os-backup-${now().date}.json`,exportedBackup());toast('已下载备份文件');}else if(action==='import')$('importInput').click();else if(action==='eink-export'){download(`dorm-os-eink-${now().date}.json`,JSON.stringify(eInkPayload(state,weather),null,2));toast('已导出墨水屏数据快照（非实时接口）');}else if(action==='csv-template'){download('dorm-os-course-template.csv','day,subject,start,end,location\n1,示例课程,08:00,09:40,示例教室\n','text/csv');toast('已下载 CSV 模板，请替换示例内容');}else if(action==='csv-import')csvImport();else if(action==='import-task-batch'){$('taskImportInput').value='';$('taskImportInput').click();}else if(action==='export-deadlines')exportPersonalCalendarFile();else if(action==='export-task-audit')exportTaskAudit();else if(action==='ics-import')icsImport();else if(action==='add-campus-link')campusLinkDialog();else if(action==='clear-calendar'){if(state.calendarEvents.length&&confirm('确定删除当前浏览器中全部导入的日历课程？')){state.calendarEvents=[];log('清空导入的日历课程');persist();render();toast('已清空导入课程');}}else if(action==='reset'){if(confirm('确定删除本浏览器所有 DORM OS 课程、任务和设置吗？此操作不能撤销。')){state=structuredClone(DEFAULT_STATE);restoreTimerState();persist();weather=null;loadWeather();setPage('dashboard');toast('已清空本地数据');}}else if(action==='tag-add')tagDialog();else if(action==='scene-link-add')sceneLinkDialog();else if(action==='scene-copy')copyPersonalSceneLink();else if(action==='reminder-add')reminderDialog();else if(action==='item-add')itemDialog();else if(action==='pwa-install')installPwa();else if(action==='nfc-start')startNfcScan();else if(action==='nfc-stop')stopNfcScan();else if(action==='nfc-cancel-write')stopNfcWrite();else if(action==='timer-toggle'){timer.running?timerStop():timerStart();render();}else if(action==='timer-reset')timerReset();else if(action==='toggle-campus'){const keys=Object.keys(CAMPUSES);const nextKey=keys[(keys.indexOf(state.settings.campus)+1)%keys.length]||'jianghuai';state.settings.campus=nextKey;persist();weather=null;loadWeather();render();fetchWeather();toast('已切换至 '+CAMPUSES[nextKey].name);}}
document.addEventListener('click',e=>{const camp=e.target.closest('[data-set-campus]');if(camp&&camp.dataset.setCampus in CAMPUSES){if(state.settings.campus!==camp.dataset.setCampus){state.settings.campus=camp.dataset.setCampus;persist();weather=null;loadWeather();render();fetchWeather();toast('已切换至 '+CAMPUSES[state.settings.campus].name);}return;}const ap=e.target.closest('[data-appearance-theme],[data-appearance-accent],[data-appearance-material],[data-appearance-density]');if(ap){if(ap.dataset.appearanceTheme)state.settings.theme=ap.dataset.appearanceTheme==='dark'?'dark':'light';else if(ap.dataset.appearanceAccent)state.settings.accent=ap.dataset.appearanceAccent;else if(ap.dataset.appearanceMaterial)state.settings.material=ap.dataset.appearanceMaterial;else if(ap.dataset.appearanceDensity)state.settings.density=ap.dataset.appearanceDensity;persist();applyTheme();return;}const summary=e.target.closest('.v41-tag-more summary');if(summary){const details=summary.parentElement;expandedNfcTagMenu=details.open?'':details.dataset.tagMenu;}});
document.addEventListener('click',e=>{const target=e.target.closest('[data-action], [data-search-open], [data-search-edit], [data-home-widget-toggle], [data-home-widget-up], [data-home-widget-down], [data-nfc-filter], [data-timetable-mode], [data-timetable-week], [data-timetable-day], [data-home-day], [data-academic-tab], [data-notice-filter], [data-notice-read], [data-notice-open], [data-life-tab], [data-life-more], [data-page], [data-scene], [data-task-edit], [data-task-delete], [data-class-edit], [data-class-delete], [data-campus-link-delete], [data-filter], [data-tag-edit], [data-tag-delete], [data-tag-write], [data-tag-copy], [data-tag-test], [data-reminder-edit], [data-reminder-delete], [data-item-edit], [data-item-delete], [data-timer-duration], [data-scene-link-edit], [data-scene-link-delete]');if(!target)return;
  if(target.dataset.homeWidgetToggle){if(!homeLayoutDraft)return;const id=target.dataset.homeWidgetToggle,hidden=new Set(homeLayoutDraft.hidden);if(hidden.has(id))hidden.delete(id);else if(HOME_WIDGETS.filter(x=>!hidden.has(x.id)).length<=1){toast('至少保留一个首页模块');return;}else hidden.add(id);homeLayoutDraft.hidden=[...hidden];renderHomeLayoutDialog();}else if(target.dataset.homeWidgetUp||target.dataset.homeWidgetDown){if(!homeLayoutDraft)return;const id=target.dataset.homeWidgetUp||target.dataset.homeWidgetDown,index=homeLayoutDraft.order.indexOf(id),next=index+(target.dataset.homeWidgetUp?-1:1);if(index>=0&&next>=0&&next<homeLayoutDraft.order.length){[homeLayoutDraft.order[index],homeLayoutDraft.order[next]]=[homeLayoutDraft.order[next],homeLayoutDraft.order[index]];renderHomeLayoutDialog();}}else if(target.dataset.searchOpen){navigateSearchResult(target.dataset.searchOpen,target.dataset.searchId,false);}else if(target.dataset.searchEdit){navigateSearchResult(target.dataset.searchEdit,target.dataset.searchId,true);}else if(target.dataset.page){e.preventDefault();setPage(target.dataset.page);}else if(target.dataset.homeDay!==undefined){const offset=Number(target.dataset.homeDay);if(Number.isInteger(offset)&&offset>=0&&offset<=2){homeDayOffset=offset;render();}}else if(target.dataset.academicTab){selectAcademicTab(target.dataset.academicTab);}else if(target.dataset.noticeRead){markNoticeRead(target.dataset.noticeRead);}else if(target.dataset.noticeOpen){markNoticeRead(target.dataset.noticeOpen,true);}else if(target.dataset.noticeFilter){selectNoticeFilter(target.dataset.noticeFilter);}else if(target.dataset.nfcFilter){nfcTagFilter=target.dataset.nfcFilter;render();}else if(target.dataset.timetableMode){setTimetableMode(target.dataset.timetableMode);}else if(target.dataset.timetableWeek!==undefined){shiftTimetableWeek(Number(target.dataset.timetableWeek));}else if(target.dataset.timetableDay!==undefined){selectTimetableDay(Number(target.dataset.timetableDay));}else if(target.dataset.lifeTab){lifeTab=target.dataset.lifeTab==='items'?'items':'reminders';expandedLifeMenu='';render();}else if(target.dataset.lifeMore){expandedLifeMenu=expandedLifeMenu===target.dataset.lifeMore?'':target.dataset.lifeMore;render();}else if(target.dataset.action)clickAction(target.dataset.action);else if(target.dataset.filter){selectTaskFilter(target.dataset.filter);}else if(target.dataset.timerDuration){timerSetDuration(Number(target.dataset.timerDuration));}else if(target.dataset.scene){const onHome=page==='dashboard';activateScene(target.dataset.scene,'网页按钮');if(onHome)setPage('scenes');toast('网站场景已切换');}else if(target.dataset.sceneLinkEdit)sceneLinkDialog(target.dataset.sceneLinkEdit);else if(target.dataset.sceneLinkDelete){const item=state.sceneLinks.find(x=>x.id===target.dataset.sceneLinkDelete);if(item&&confirm('删除场景入口「'+item.name+'」？')){state.sceneLinks=state.sceneLinks.filter(x=>x.id!==item.id);log('删除场景入口：'+item.name);persist();render();}}else if(target.dataset.tagEdit)tagDialog(target.dataset.tagEdit);else if(target.dataset.tagWrite)writeNfcTag(target.dataset.tagWrite);else if(target.dataset.tagCopy)copyTagLink(target.dataset.tagCopy);else if(target.dataset.tagTest)testTagLink(target.dataset.tagTest);else if(target.dataset.tagDelete){const t=state.nfcTags.find(x=>x.id===target.dataset.tagDelete);if(t&&confirm(`删除标签配置「${t.name}」？此操作不会擦除实体标签。`)){state.nfcTags=state.nfcTags.filter(x=>x.id!==t.id);persist();render();}}else if(target.dataset.reminderEdit)reminderDialog(target.dataset.reminderEdit);else if(target.dataset.itemEdit)itemDialog(target.dataset.itemEdit);else if(target.dataset.reminderDelete){const r=state.reminders.find(x=>x.id===target.dataset.reminderDelete);if(r&&confirm(`删除提醒「${r.text}」？`)){state.reminders=state.reminders.filter(x=>x.id!==r.id);expandedLifeMenu='';log(`删除提醒：${r.text}`);persist();render();}}else if(target.dataset.itemDelete){const item=state.items.find(x=>x.id===target.dataset.itemDelete);if(item&&confirm(`删除物品「${item.name}」？`)){state.items=state.items.filter(x=>x.id!==item.id);expandedLifeMenu='';log(`删除物品：${item.name}`);persist();render();}}else if(target.dataset.taskEdit)taskDialog(target.dataset.taskEdit);else if(target.dataset.classEdit)classDialog(target.dataset.classEdit);else if(target.dataset.taskDelete){const t=state.tasks.find(x=>x.id===target.dataset.taskDelete);if(t&&confirm(`删除任务「${t.title}」？`)){state.tasks=state.tasks.filter(x=>x.id!==t.id);log(`删除任务：${t.title}`);persist();render();}}else if(target.dataset.campusLinkDelete){const link=state.campusLinks.find(x=>x.id===target.dataset.campusLinkDelete);if(link&&confirm(`删除校园服务「${link.name}」？`)){state.campusLinks=state.campusLinks.filter(x=>x.id!==link.id);persist();render();toast('服务入口已删除');}}else if(target.dataset.classDelete){const c=state.classes.find(x=>x.id===target.dataset.classDelete);if(c&&confirm(`删除课程「${c.subject}」？`)){state.classes=state.classes.filter(x=>x.id!==c.id);log(`删除课程：${c.subject}`);persist();render();}}});
document.addEventListener('change',e=>{const el=e.target;if(el.matches('[data-task-source]')){selectTaskSource(el.value);}else if(el.matches('[data-audit-filter]')){updateAuditFilter(el);}else if(el.matches('[data-away-check]')){const key=el.dataset.awayCheck;if(!AWAY_ITEMS.some(x=>x.id===key))return;const today=now().date;const checked=new Set(awayChecksForDate(state.awayChecklist,today));if(el.checked)checked.add(key);else checked.delete(key);state.awayChecklist={date:today,checked:[...checked]};persist();render();}else if(el.matches('[data-reminder-toggle]')){const r=state.reminders.find(x=>x.id===el.dataset.reminderToggle);if(r){r.done=el.checked;persist();render();}}else if(el.matches('[data-task-toggle]')){setLocalTaskDone(el);}else if(el.id==='campusSelect'){state.settings.campus=el.value in CAMPUSES?el.value:'jianghuai';persist();weather=null;loadWeather();render();fetchWeather();}else if(el.id==='themeSelect'){state.settings.theme=el.value==='light'?'light':'dark';persist();applyTheme();}});
document.addEventListener('submit',e=>{if(e.target.id==='modalForm'){e.preventDefault();processForm(e.target);}else if(e.target.matches('[data-quick-task-form]')){e.preventDefault();const inp=e.target.querySelector('input[name="title"]');const title=String(inp?.value||'').trim().slice(0,100);if(!title){inp?.focus();return;}state.tasks.unshift({id:newId('task'),title,category:'个人',due:'',done:false});log('快速添加任务：'+title);if(!persist()){state.tasks.shift();return;}if(inp)inp.value='';if(!patchTaskList())render();toast('已添加待办：'+title.slice(0,18));$('xuQuickTaskInput')?.focus({preventScroll:true});}});

document.addEventListener('keydown', e=>{
 const tab=e.target.closest?.('[data-academic-tab]');
 if(!tab || !['ArrowRight','ArrowLeft','Home','End'].includes(e.key))return;
 const ids=ACADEMIC_TABS.map(t=>t.id);
 const index=ids.indexOf(tab.dataset.academicTab);if(index<0)return;
 e.preventDefault();
 const next=e.key==='Home'?0:e.key==='End'?ids.length-1:
  (index+(e.key==='ArrowRight'?1:-1)+ids.length)%ids.length;
 selectAcademicTab(ids[next]);
 document.getElementById('xu-tab-'+ids[next])?.focus();
});
const xuComposingSearches=new WeakSet();
document.addEventListener('compositionstart',e=>{if(e.target.id==='taskSearch'||e.target.id==='noticeSearch')xuComposingSearches.add(e.target);});
document.addEventListener('compositionend',e=>{
 if(xuComposingSearches.delete(e.target))e.target.dispatchEvent(new Event('input',{bubbles:true}));
});
document.addEventListener('input',e=>{
 if(xuComposingSearches.has(e.target))return;
 if(e.target.id==='taskSearch'){taskQuery=e.target.value.slice(0,80);patchTaskList();return;}
 if(e.target.id!=='noticeSearch')return;
 noticeQuery=e.target.value.slice(0,80);
 const results=$('publicNoticeList');
 if(results)results.innerHTML=publicNoticeList();
});

(function initSlimRail(){
 const toggle=$('xuRailToggle');
 let slim=true;
 try{slim=localStorage.getItem('xiaoxu-slim-rail-v1')!=='0';}catch{}
 function applyRail(){
  document.body.classList.toggle('xu-slim-rail',slim);
  const label=slim?'展开侧边栏':'收起侧边栏';
  toggle.setAttribute('aria-expanded',String(!slim));
  toggle.setAttribute('aria-label',label);toggle.title=label;
 }
 for(const link of $('sidebarNav').querySelectorAll('.nav-link'))link.title=link.textContent.trim();
 applyRail();
 toggle.addEventListener('click',()=>{slim=!slim;applyRail();try{localStorage.setItem('xiaoxu-slim-rail-v1',slim?'1':'0');}catch{}});
})();
$('editor').addEventListener('close',()=>{
 $('editor').classList.remove('home-layout-dialog','form-editor','search-editor');
 homeLayoutDraft=null;
});
document.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();openGlobalSearch();}});
$('taskImportInput').addEventListener('change',async e=>{
 const file=e.target.files?.[0];if(!file)return;
 try {
   if(file.size>1024*1024)throw new Error('任务快照需小于 1MB');
   const snapshot=JSON.parse(await file.text());
   const converted=snapshot?.format===globalThis.XiaoxuTaskImport.FORMAT ? {batch:snapshot,sourceFormat:'xiaoxu',unknownDeadlines:0} : globalThis.XiaoxuChaoxingCli.adaptCli(snapshot);
   const plan=globalThis.XiaoxuTaskImport.planImport(state.tasks,converted.batch,newId,new Date().toISOString(),{preserveUnknownDue:converted.sourceFormat!=='xiaoxu'});
   const titles=plan.changes.slice(0,6).map(x=>(x.type==='added'?'新增：':'更新：')+x.title).join('\n');
   const message='校序任务预览（'+plan.source+' · '+converted.sourceFormat+'）\n'+(converted.unknownDeadlines?'有 '+converted.unknownDeadlines+' 条截止时间无法确定年份，保留为空。\n':'')+'读取 '+plan.inputCount+' 条：新增 '+plan.added+'、更新 '+plan.updated+'、不变 '+plan.unchanged+'。\n'
      +(titles?titles+'\n':'')+'仅更新文件中明确列出的任务；不会删除未列出的任务，也不会自动改动本地完成勾选。\n确认导入？';
   if(!plan.changes.length){toast('任务无变化，未修改本地数据');return;}
   if(!confirm(message))return;
   const beforeTasks=state.tasks,beforeEvents=state.events.slice();
   state.tasks=plan.tasks;
   log('导入 '+plan.source+' 任务快照：新增 '+plan.added+'、更新 '+plan.updated);
   if(!persist()){state.tasks=beforeTasks;state.events=beforeEvents;return;}
   render();toast('任务导入成功：新增 '+plan.added+'、更新 '+plan.updated);
 }catch(err){toast('任务导入失败：'+(err.message||'文件格式无效'));}
 finally{e.target.value='';}
});
$('icsInput').addEventListener('change',async e=>{
 const file=e.target.files?.[0];if(!file)return;
 try{
   if(file.size>1024*1024)throw new Error('请使用小于 1MB 的 .ics 日历文件');
   const parsed=parseICalendar(await file.text());
   if(!parsed.events.length){toast(parsed.warnings[0]||'日历中没有可识别的课程');return;}
   const merged=mergeCalendar(state.calendarEvents,parsed.events);
   if(merged.items.length>1200)throw new Error('导入后超过 1200 条课程上限');
   const details=parsed.warnings.length?'\n未识别原因（最多 8 条）：\n'+parsed.warnings.join('\n')+'\n':'';
   const message=`识别 ${parsed.events.length} 条日期课程\n新增 ${merged.added} 条，重复 ${merged.duplicates} 条，跳过 ${parsed.skipped} 条。`+details+'\n未识别的课程不会导入。请先核对数量，确定继续吗？';
   if(!confirm(message))return;
   state.calendarEvents=merged.items;log(`导入教务 iCalendar：新增 ${merged.added} 条，跳过 ${parsed.skipped} 条`);persist();render();
   toast(`导入完成：新增 ${merged.added} 条${parsed.skipped?'，有部分无法识别':''}`);
   if(parsed.warnings.length)alert('未识别事件（最多显示 8 条）：\n'+parsed.warnings.join('\n'));
 }catch(err){toast(`日历导入失败：${err.message}`);}finally{e.target.value='';}
});
$('importInput').addEventListener('change',async e=>{const file=e.target.files?.[0];if(!file)return;pendingEncryptedBackup=null;pendingPlainBackup=null;try{if(file.size>3*1024*1024)throw new Error('备份超过 3MB');const obj=JSON.parse(await file.text());if(obj?.format===ENCRYPTED_BACKUP_MARKER){pendingEncryptedBackup=obj;encryptedImportDialog();return;}pendingPlainBackup=safeState(obj);plainImportDialog();}catch(err){toast(`恢复失败：${err.message}`);}finally{e.target.value='';}});
$('editor').addEventListener('click',e=>{if(e.target===$('editor'))$('editor').close();});
window.addEventListener('hashchange',()=>{
 const route=XiaoxuWebRouter.fromHash(location.hash||'#ticktick');
 if(route)navigateWebRoute(route);
});
 window.addEventListener('xiaoxu-chaoxing-tasks-synced',()=>{if(['tasks','dashboard','reconcile'].includes(page))render();});
window.addEventListener('xiaoxu-school-connection-updated',()=>{if(['settings','academic','dashboard','tasks','reconcile'].includes(page))render();toast('学校平台连接状态已更新');});
// A successful real school connection explicitly opts this device into the
// existing owner-verified cloud resume path. This preference contains no
// password, cookie, ticket or student information. Reopening still requires
// /api/v1/auth/me before private data may be fetched.
window.addEventListener('xiaoxu-school-authorization-connected',()=>{
 if(!XiaoxuAcademic.hasVerifiedSchoolConnection())return;
 rememberCloudOptIn(true);
 void Promise.allSettled([
  XiaoxuCloudTasks.isReady()?XiaoxuCloudTasks.refresh():XiaoxuCloudTasks.connect(),
  XiaoxuReminders.isConnected()?XiaoxuReminders.refresh():XiaoxuReminders.connect(),
  XiaoxuChaoxingInbox.refresh()
 ]).then(()=>{if(['settings','tasks','academic','dashboard','profile','reconcile'].includes(page))render();});
});
function updateOfflineBanner(){$('offlineBanner').hidden=navigator.onLine;}
async function installPwa(){if(!deferredInstallPrompt){toast('如果浏览器未显示安装提示，请使用浏览器菜单中的「添加到主屏幕」');return;}const p=deferredInstallPrompt;deferredInstallPrompt=null;try{await p.prompt();await p.userChoice;}catch(e){console.warn('安装提示不可用',e);}}
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferredInstallPrompt=e;});
// Cloud task changes made on another device appear when this tab resumes or
// stays open. Never opens a new owner/school session or uploads local data.
function refreshVisibleCloudTasks(minAgeMs=15000){
 if(!XiaoxuCloudTasks.isReady()||!['tasks','settings','dashboard','reconcile'].includes(page)||
    navigator.onLine===false)return;
 void XiaoxuCloudTasks.refreshIfStale(minAgeMs).then(changed=>{
  if(changed&&['tasks','settings','dashboard','reconcile'].includes(page))render();
 }).catch(()=>{if(page==='settings')render();});
}
window.addEventListener('online',()=>{updateOfflineBanner();fetchWeather();if(noticeStatus!=='loading')loadPublicNotices(true);refreshVisibleCloudTasks(0);});
window.addEventListener('offline',updateOfflineBanner);
// The login controller emits this only after an authenticated /auth/me, a
// successful owner login, or a verified logout; local hints cannot authorize.
window.addEventListener('xiaoxu-owner-auth-changed',event=>{
 if(event.detail?.authenticated===true){
  if(cloudWasOptedIn())void resumeOptedCloudWorkspace();
  else maybeReadMyConnections();
 }else{
  myConnectionStatusRequested=false;
  clearPrivateCloudWorkspace();
  if(['settings','tasks','academic','dashboard','profile','reconcile'].includes(page))render();
 }
});
document.addEventListener('visibilitychange',()=>{if(!document.hidden){timerSync();refreshVisibleCloudTasks();if((page==='dashboard'||page==='academic'&&academicTab==='notices')&&noticeStatus!=='loading')loadPublicNotices(true);if(XiaoxuReminders.isConnected())XiaoxuReminders.refresh().then(()=>{if(page==='settings')render();}).catch(()=>{});}});
setInterval(()=>{if(!document.hidden){refreshVisibleCloudTasks(60000);}},60*1000);
setInterval(()=>{if(!document.hidden&&(page==='dashboard'||page==='academic'&&academicTab==='notices'))loadPublicNotices(true);},30*60*1000);
window.addEventListener('storage',event=>{
 if(event.key===NOTICE_ALERT_PREF){
  noticeAlertsEnabled=event.newValue==='1';
  if(page==='academic'&&academicTab==='notices')render();return;
 }
 if(event.key===XiaoxuNotices.READ_STORAGE){
  try{noticeReading=XiaoxuNotices.normalizeReading(JSON.parse(event.newValue||'null'));if(page==='academic'||page==='dashboard')render();}catch{}
  return;
 }
 if(event.key!==STORAGE||!event.newValue)return;
 try{state=safeState(JSON.parse(event.newValue));restoreTimerState();if($('editor').open)$('editor').close();render();toast('已同步此浏览器另一标签页的修改');}
 catch(err){console.warn('其他标签页数据无法解析',err);}
});
const deepLink=new URLSearchParams(location.search);
const requestedTag=deepLink.get('dormTag');
const linkedTag=state.nfcTags.find(t=>t.id===requestedTag);
const encodedScene=deepLink.get('dormScene');
const linkedScene=linkedTag?.scene||encodedScene;
if((requestedTag||deepLink.has('dormScene'))&&linkedTag&&encodedScene&&encodedScene!==linkedTag.scene){
  nfc.phase='stale';nfc.message=`网页绑定「${linkedTag.name}」已经修改，但实体链接仍指向「${sceneLabel(encodedScene)}」，请重新写入 NFC 标签。`;
  log(`旧 NFC 场景链接：${linkedTag.name}，没有切换场景`);
  persist();history.replaceState(null,'',location.pathname+'#nfc');
}else if((requestedTag||deepLink.has('dormScene'))&&sceneDefs.some(s=>s.id===linkedScene)){
  state.scene=linkedScene;
  log(`网页场景链接打开「${sceneLabel(linkedScene)}」（不是 NFC 实体读取证明；外部设备未控制）`);
  persist();history.replaceState(null,'',location.pathname+'#scenes');
}
const startupRoute=XiaoxuWebRouter.fromHash(location.hash||'#ticktick');
if(startupRoute)applyWebRoute(startupRoute);
restoreTimerState();render();setInterval(tick,10000);
updateOfflineBanner();
