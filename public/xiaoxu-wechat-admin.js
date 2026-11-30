/* Local upstream wechat-todo automation controls only; no candidate inbox or task writes. */
(function(root){
'use strict';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let devices=[],controls=[],token='',tokenDevice='',busy=false,loaded=false,note='';
const days=['周一','周二','周三','周四','周五','周六','周日'];
const clock=n=>[Math.floor(n/60),n%60].map(x=>String(x).padStart(2,'0')).join(':');
const minute=v=>{const [h,m]=String(v).split(':').map(Number);return h*60+m;};
const splitTerms=v=>[...new Map(String(v||'').split(/[,，;；|]/).map(x=>x.trim()).filter(Boolean).map(x=>[x.toLocaleLowerCase(),x])).values()];
const roleOptions=[['teacher','老师/上级'],['class_rep','班委'],['monitor','班长'],['student','普通同学'],['other','其他']];
async function api(path,method='GET',body){
 const r=await fetch('/api/v1/wechat/'+path,{method,credentials:'same-origin',cache:'no-store',redirect:'error',
 headers:{accept:'application/json',...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
 const d=await r.json().catch(()=>null);if(!r.ok)throw Error(({unauthorized:'请先登录校序',database_not_configured:'校序数据库尚未配置',database_unavailable:'管理接口暂不可用'}[d?.error])||'请求失败');return d;
}
function deviceCard(d){
 const c=controls.find(x=>x.id===d.id);if(!c)return '<section class="card"><strong>'+esc(d.name)+'</strong><p class="small muted">请在 Windows 执行 manage-enable，启用本机运行管理。</p></section>';
 const p=c.policy;
 return '<section class="card xu-wm-device"><div class="card-header"><h2>'+esc(d.name)+'</h2><span class="pill">'+esc(c.state||'等待本机回报')+'</span></div>'+
 '<p class="small muted">最后回报：'+esc(c.lastContactAt||'尚无')+'。仅管理群聊范围和运行时间，不读取或上传消息内容。</p>'+
 '<form data-wm-settings="'+esc(d.id)+'"><div class="xu-wm-controls"><label><input name="enabled" type="checkbox" '+(p.enabled?'checked':'')+'> 允许自动化运行</label>'+
 '<label>开始时间<input type="time" name="start" step="900" value="'+clock(p.start)+'"></label><label>结束时间<input type="time" name="end" step="900" value="'+clock(p.end)+'"></label>'+
 '<label>检查间隔<select name="interval">'+[15,30,45,60,90,120].map(v=>'<option value="'+v+'" '+(p.interval===v?'selected':'')+'>'+v+' 分钟</option>').join('')+'</select></label></div>'+
 '<fieldset><legend>运行日期（北京时间）</legend><div class="xu-wm-days">'+days.map((d,i)=>'<label><input type="checkbox" name="days" value="'+i+'" '+(p.days.includes(i)?'checked':'')+'> '+d+'</label>').join('')+'</div></fieldset>'+
 '<details><summary>群聊范围（'+c.groups.filter(g=>!p.disabledGroups.includes(g.key)).length+'/'+c.groups.length+' 启用）</summary><div class="xu-wm-groups">'+c.groups.map(g=>'<label><input type="checkbox" name="group" value="'+esc(g.key)+'" '+(p.disabledGroups.includes(g.key)?'':'checked')+'><span>'+esc(g.label)+'</span></label>').join('')+'</div></details>'+
 '<details><summary>个人适用范围与职务</summary><div class="xu-wm-controls">'+
 '<label>学校<input name="scopeSchool" maxlength="80" value="'+esc(p.scope?.school||'')+'" placeholder="可留空"></label>'+
 '<label>校区<input name="scopeCampus" maxlength="80" value="'+esc(p.scope?.campus||'')+'" placeholder="可填写多个别名"></label>'+
 '<label>年级<input name="scopeGrade" maxlength="80" value="'+esc(p.scope?.grade||'')+'" placeholder="例如 2026级，大一"></label>'+
 '<label>专业<input name="scopeMajor" maxlength="80" value="'+esc(p.scope?.major||'')+'" placeholder="例如 电气工程及其自动化"></label>'+
 '<label>班级<input name="scopeClass" maxlength="80" value="'+esc(p.scope?.class||'')+'" placeholder="可留空"></label>'+
 '<label>本人职务（逗号分隔）<input name="ownRoles" maxlength="240" value="'+esc((p.scope?.ownRoles||[]).join('，'))+'" placeholder="例如 学习委员，学生会成员"></label>'+
 '<label>明确排除词（逗号分隔）<input name="excludePhrases" maxlength="400" value="'+esc((p.scope?.excludePhrases||[]).join('，'))+'" placeholder="只填写确定不适用的通知词"></label>'+
 '</div><p class="small muted">仅在通知明确指向其他校区、年级、专业或班级时排除；范围不明确的消息仍保留审核，不会因缺少匹配词而丢弃。</p></details>'+
 '<details><summary>发言人角色与任务优先级（'+(p.senderRoles||[]).length+' 条）</summary><div class="xu-wm-groups">'+
 (p.senderRoles||[]).map((item,i)=>'<div><span>'+esc(c.groups.find(g=>g.key===item.groupKey)?.label||'已授权群')+' · '+esc(item.senderName)+'</span><select name="senderRole_'+i+'">'+roleOptions.map(([value,label])=>'<option value="'+value+'" '+(item.role===value?'selected':'')+'>'+label+'</option>').join('')+'</select><label><input type="checkbox" name="removeSenderRole_'+i+'">移除</label><input type="hidden" name="senderGroup_'+i+'" value="'+esc(item.groupKey)+'"><input type="hidden" name="senderName_'+i+'" value="'+esc(item.senderName)+'"></div>').join('')+
 '<div class="xu-wm-controls"><label>群聊<select name="newSenderGroup">'+c.groups.map(g=>'<option value="'+esc(g.key)+'">'+esc(g.label)+'</option>').join('')+'</select></label>'+
 '<label>发言人显示名<input name="newSenderName" maxlength="80" placeholder="与微信显示名称一致"></label>'+
 '<label>角色<select name="newSenderRole">'+roleOptions.map(([value,label])=>'<option value="'+value+'">'+label+'</option>').join('')+'</select></label></div>'+
 '<p class="small muted">本人职务匹配为高优先级；老师/上级为中优先级；班委/班长为低优先级；其他按截止日期排序。角色仅按你手动配置的群聊与发言人匹配。</p></details>'+
 '<div class="button-row"><button class="secondary" type="button" data-wm-run="'+esc(d.id)+'" '+(!p.enabled||c.waitingForRun||c.groups.every(g=>p.disabledGroups.includes(g.key))?'disabled':'')+'>'+(c.waitingForRun?'等待电脑执行':'请求单次同步')+'</button><button class="primary" type="submit">保存运行策略</button><button class="secondary" type="button" data-wm-revoke="'+esc(d.id)+'">撤销电脑</button></div></form></section>';
}
function panel(){
 return '<div class="xu-wechat-admin"><section class="card"><div class="card-header"><h2>微信自动化管理</h2><span class="pill">本机执行</span></div>'+
 '<p class="small muted">Windows 使用校序原有微信读取器和规则筛选，直接通过本机滴答 MCP 创建任务；电脑不运行 GPT 或 AI Agent。校序网站只管理设备、群聊范围和运行时段，不接收消息正文、不保存任务副本。</p>'+
 '<div class="button-row"><button type="button" class="secondary" data-wm-refresh '+(busy?'disabled':'')+'>刷新设备</button></div>'+
 (note?'<p class="small" role="status">'+esc(note)+'</p>':'')+
 (token?'<div class="notice neutral"><strong>一次性设备凭据</strong><p class="small muted">在 Windows 执行 <code>run.ps1 setup</code>，输入以下设备 ID 和凭据。不要将凭据发送到聊天或提交 Git。</p><p>设备 ID：<code>'+esc(tokenDevice)+'</code></p><code>'+esc(token)+'</code><div class="button-row"><button type="button" data-wm-copy class="secondary">复制凭据</button><button type="button" data-wm-hide class="secondary">清除显示</button></div></div>':'')+
 '<div class="form-field"><label for="xuWmName">电脑名称</label><input id="xuWmName" maxlength="48" placeholder="REDMI Book 14"></div><div class="button-row"><button type="button" class="primary" data-wm-pair>绑定新电脑</button></div></section>'+
 (loaded?(devices.filter(d=>!d.revokedAt).map(deviceCard).join('')||'<section class="card">尚未绑定电脑。</section>'):'')+
 '<section class="card"><h3>边界说明</h3><ul><li>电脑不需要接入 AI；本机计划任务负责运行校序读取器和规则同步程序。</li><li>本页面的时间策略由 Windows 运行器主动读取；网站本身不会扫描微信群或启动电脑。</li><li>撤销设备会使该电脑的校序管理凭据失效。</li></ul></section></div>';
}
function update(){const el=document.getElementById('xuWechatAdmin');if(el)el.innerHTML=panel();}
async function work(fn){if(busy)return;busy=true;update();try{await fn();}catch(e){note=String(e.message||'操作失败');}finally{busy=false;update();}}
async function refresh(){return work(async()=>{const [d,c]=await Promise.all([api('devices'),api('control')]);devices=d.devices||[];controls=c.devices||[];loaded=true;});}
function render(){queueMicrotask(()=>{if(root.XiaoxuOwnerAuth?.connected?.()===true&&!loaded)void refresh();});return '<div id="xuWechatAdmin">'+panel()+'</div>';}
function clear(){devices=[];controls=[];loaded=false;token='';tokenDevice='';note='';update();}
document.addEventListener('click',e=>{
 const b=e.target.closest('#xuWechatAdmin button');if(!b)return;
 if(b.hasAttribute('data-wm-refresh')){void refresh();return;}
 if(b.hasAttribute('data-wm-hide')){token='';tokenDevice='';update();return;}
 if(b.hasAttribute('data-wm-copy')){if(token)void navigator.clipboard?.writeText(token).then(()=>{note='凭据已复制';update();}).catch(()=>{note='复制失败，请检查剪贴板权限';update();});return;}
 const runId=b.dataset.wmRun;
 if(runId){
  const row=controls.find(x=>x.id===runId);if(!row)return;
  void work(async()=>{
   const r=await api('control','PATCH',{id:row.id,revision:row.revision,run:true});
   controls=controls.map(x=>x.id===row.id?r.device:x);
   note='已请求单次同步；电脑在线且进入允许运行时段后会领取请求。';
  });
  return;
 }
 if(b.hasAttribute('data-wm-pair')){const name=document.getElementById('xuWmName')?.value.trim();if(!name){note='请填写电脑名称';update();return;}void work(async()=>{const r=await api('devices','POST',{name});token=r.token;tokenDevice=r.device?.id||'';const [d,c]=await Promise.all([api('devices'),api('control')]);devices=d.devices||[];controls=c.devices||[];loaded=true;note='电脑已绑定，请完成 Windows 本机配置。';});return;}
 const id=b.dataset.wmRevoke;if(id&&confirm('确定撤销这台电脑？'))void work(async()=>{await api('devices/'+encodeURIComponent(id),'DELETE');const [d,c]=await Promise.all([api('devices'),api('control')]);devices=d.devices||[];controls=c.devices||[];note='设备已撤销。';});
});
document.addEventListener('submit',e=>{
 const f=e.target.closest('#xuWechatAdmin form[data-wm-settings]');if(!f)return;e.preventDefault();
 const row=controls.find(x=>x.id===f.dataset.wmSettings);if(!row)return;
 const d=new FormData(f),picked=new Set(d.getAll('group'));
 const senderRoles=[];
 (row.policy.senderRoles||[]).forEach((item,i)=>{
  if(!d.has('removeSenderRole_'+i))senderRoles.push({...item,role:String(d.get('senderRole_'+i)||item.role)});
 });
 const newSenderName=String(d.get('newSenderName')||'').trim();
 if(newSenderName){
  const groupKey=String(d.get('newSenderGroup')||''),role=String(d.get('newSenderRole')||'other');
  if(!groupKey){note='添加发言人角色时必须选择群聊。';update();return;}
  if(senderRoles.some(item=>item.groupKey===groupKey&&item.senderName.toLocaleLowerCase()===newSenderName.toLocaleLowerCase())){
   note='同一群聊中的发言人角色不能重复。';update();return;
  }
  senderRoles.push({groupKey,senderName:newSenderName,role});
 }
 const p={enabled:d.has('enabled'),days:d.getAll('days').map(Number),start:minute(d.get('start')),end:minute(d.get('end')),interval:Number(d.get('interval')),
  disabledGroups:row.groups.filter(g=>!picked.has(g.key)).map(g=>g.key),senderRoles,
  scope:{school:String(d.get('scopeSchool')||'').trim(),campus:String(d.get('scopeCampus')||'').trim(),grade:String(d.get('scopeGrade')||'').trim(),major:String(d.get('scopeMajor')||'').trim(),class:String(d.get('scopeClass')||'').trim(),ownRoles:splitTerms(d.get('ownRoles')),excludePhrases:splitTerms(d.get('excludePhrases'))},rules:row.policy.rules};
 if(!p.days.length||p.start>p.end){note='请选择运行日期并检查时间范围。';update();return;}
 void work(async()=>{const r=await api('control','PATCH',{id:row.id,revision:row.revision,policy:p});controls=controls.map(x=>x.id===row.id?r.device:x);note='运行策略已保存，等待本机运行器读取。';});
});
window.addEventListener('xiaoxu-owner-auth-changed',e=>{if(e.detail?.authenticated===true&&document.getElementById('xuWechatAdmin'))void refresh();else if(e.detail?.authenticated!==true)clear();});
root.XiaoxuWechatAdmin=Object.freeze({render,refresh,clear});
})(globalThis);
