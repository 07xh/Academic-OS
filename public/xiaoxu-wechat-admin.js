/* Owner controls for locally authorized WeChat automation devices. */
(function(root){
 'use strict';
 const host=()=>document.getElementById('xuWechatAdmin');
 const api=(...args)=>root.XiaoxuWechat.request(...args);
 const date=value=>root.XiaoxuWechat.when(value);
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const feedback={paused:'已暂停',local_off:'电脑本机已关闭',waiting:'等待同步时段',running:'同步中',
  complete:'云端已确认同步',read_error:'本地读取失败',upload_error:'候选上传失败'};
 const days=['周一','周二','周三','周四','周五','周六','周日'];
 let generation=0,deviceRows=[],controls=[],
  busy=false,loaded=false,controlAvailable=false,notice='';
 const clock=value=>[Math.floor(value/60),value%60].map(n=>String(n).padStart(2,'0')).join(':');
 const minute=value=>{const [h,m]=String(value).split(':').map(Number);return h*60+m;};
 function state(row){
  if(row.state==='local_off')return feedback.local_off;
  if(row.appliedRevision!==row.revision)return '等待电脑应用设置';
  if(Date.now()-Date.parse(row.lastContactAt)>45*60000)return '近期未收到电脑回报';
  return feedback[row.state]||'等待电脑回执';
 }
 function nextTime(policy){
  const timezoneOffset=8*3600000;
  const now=Date.now()+timezoneOffset;
  const day=new Date(now);
  day.setUTCHours(0,0,0,0);
  for(let step=0;step<8;step++,day.setUTCDate(day.getUTCDate()+1)){
   if(!policy.days.includes((day.getUTCDay()+6)%7))continue;
   for(let minute=policy.start;minute<=policy.end;minute+=policy.interval){
    const slot=day.getTime()+minute*60000;
    if(slot>now)return date(new Date(slot-timezoneOffset).toISOString());
   }
  }
  return '';
 }
 function settings(device){
  const row=controls.find(item=>item.id===device.id);
  if(!row)return `<section class="card xu-wm-device"><h2>${esc(device.name)}</h2><p>${controlAvailable?'在这台电脑运行 manage-enable 后，已授权群和同步设置会显示在这里。':'设备管理接口暂不可用。'}</p></section>`;
  const policy=row.policy;
  const next=policy.enabled&&row.state!=='local_off'&&row.groups.some(group=>!policy.disabledGroups.includes(group.key))?nextTime(policy):'';
  return `<section class="card xu-wm-device"><div class="card-header"><h2>${esc(device.name)}</h2>
    <span class="pill">${esc(state(row))}</span></div>
   <p class="small muted">最近设备回报 ${esc(date(row.lastContactAt))}</p>
   ${next?`<p class="small muted">按设置预计下次 ${esc(next)}（电脑需运行并已启用定时任务）</p>`:''}
   ${row.lastRun?`<p class="small muted">上一轮 ${esc(date(row.lastRun.at))} · ${esc(feedback[row.lastRun.state])}${row.lastRun.state==='complete'?' · 候选 '+esc(row.lastRun.count)+' 条':''}</p>`:''}
   ${row.history?.length?`<details><summary>最近同步记录</summary>
    <ul>${row.history.map(run=>`<li>${esc(date(run.at))} · ${esc(feedback[run.state])}${run.state==='complete'?' · 候选 '+esc(run.count)+' 条':''}</li>`).join('')}</ul></details>`:''}
   <form data-wm-settings="${esc(device.id)}">
    <div class="xu-wm-controls"><label><input name="enabled" type="checkbox" ${policy.enabled?'checked':''}> 允许这台电脑采集</label>
    <label>开始时间<input name="start" type="time" step="900" value="${clock(policy.start)}" required></label>
    <label>结束时间<input name="end" type="time" step="900" value="${clock(policy.end)}" required></label>
    <label>同步间隔<select name="interval">${[15,30,45,60,90,120].map(n=>`<option value="${n}" ${policy.interval===n?'selected':''}>${n} 分钟</option>`).join('')}</select></label></div>
    <fieldset><legend>北京时间同步日</legend><div class="xu-wm-days">${days.map((label,i)=>`<label><input type="checkbox" name="days" value="${i}" ${policy.days.includes(i)?'checked':''}> ${label}</label>`).join('')}</div></fieldset>
    <details><summary>群聊开关（${row.groups.filter(group=>!policy.disabledGroups.includes(group.key)).length} / ${row.groups.length} 已启用）</summary>
     <div class="xu-wm-groups">${row.groups.map(group=>{
      const metric=row.groupMetrics[group.key];
      return `<label><input type="checkbox" name="group" value="${esc(group.key)}" ${policy.disabledGroups.includes(group.key)?'':'checked'}>
       <span>${esc(group.label)} <small>${metric?esc(date(metric.at)+' · 候选 '+metric.count+' 条'):'暂无读取回执'}</small></span></label>`;
     }).join('')}</div>
    </details>
    <div class="button-row"><button class="primary" type="submit" ${busy?'disabled':''}>保存采集设置</button>
     <button class="secondary" type="button" data-wm-run="${esc(device.id)}" ${busy||!policy.enabled||row.waitingForRun||row.state==='running'?'disabled':''}>${row.waitingForRun?'等待电脑执行':'请求同步'}</button>
     <small>电脑在同步时段内收到请求后执行。</small></div>
   </form></section>`;
 }
 function panel(){
  return `<div class="button-row"><button type="button" class="secondary" data-wm-refresh ${busy?'disabled':''}>${busy?'处理中…':'刷新管理后台'}</button>
   ${root.XiaoxuOwnerAuth?.connected?.()?'':'<button class="secondary" type="button" data-owner-auth-open>登录校序</button>'}
   <a href="#settings" class="action-link">绑定或撤销电脑</a></div>
   <p role="status" class="small muted">${esc(notice||(loaded?'电脑执行后刷新可查看回执。':'登录校序后加载本人设备。'))}</p>
   ${loaded?(deviceRows.length?deviceRows.map(settings).join(''):'<section class="card"><p>还没有绑定电脑。请先在数据连接中绑定。</p></section>'):''}`;
 }
 function update(){if(host())host().innerHTML=panel();}
 function clear(){
  generation++;deviceRows=[];controls=[];
  loaded=false;busy=false;controlAvailable=false;notice='';
  update();
 }
 function render(){
  queueMicrotask(()=>{if(host()&&!busy&&!loaded&&root.XiaoxuOwnerAuth?.connected?.()===true&&!notice)void refresh();});
  return `<div id="xuWechatAdmin" class="xu-wm">${panel()}</div>`;
 }
 async function work(task){
  if(busy||!host())return;
  const turn=generation;
  busy=true;notice='';update();
  try{await task(turn);}
  catch(error){if(turn===generation)notice=error.message||'操作失败，请刷新后重试。';}
  finally{if(turn===generation){busy=false;update();}}
 }
 function refresh(){
  return work(async turn=>{
   const [devices,managed]=await Promise.all([api('devices'),api('control').catch(()=>null)]);
   if(turn!==generation)return;
   if(!Array.isArray(devices.devices))throw Error('电脑设备记录暂不可用');
   deviceRows=devices.devices.filter(row=>!row.revokedAt);
   controlAvailable=Array.isArray(managed?.devices);
   controls=controlAvailable?managed.devices:[];
   loaded=true;
  });
 }
 function save(row,data){
  return work(async turn=>{
   const result=await api('control','PATCH',{id:row.id,revision:row.revision,...data});
   if(turn!==generation)return;
   controls=controls.map(item=>item.id===row.id?result.device:item);
   notice=data.run?'已请求同步，等待电脑执行。':'设置已保存，等待电脑回执。';
  });
 }
 document.addEventListener('submit',event=>{
  const form=event.target;
  if(!form.closest('#xuWechatAdmin'))return;
  event.preventDefault();
  if(busy)return;
  const data=new FormData(form);
  const row=controls.find(item=>item.id===form.dataset.wmSettings);
  if(!row)return;
  const picked=new Set(data.getAll('group'));
  const policy={enabled:data.has('enabled'),days:data.getAll('days').map(Number),start:minute(data.get('start')),
   end:minute(data.get('end')),interval:Number(data.get('interval')),
   disabledGroups:row.groups.filter(group=>!picked.has(group.key)).map(group=>group.key)};
  if(!policy.days.length||policy.start>policy.end){host().querySelector('[role="status"]').textContent='请至少选择一天，且结束时间不能早于开始时间。';return;}
  void save(row,{policy});
 });
 document.addEventListener('click',event=>{
  const button=event.target.closest('#xuWechatAdmin button');
  if(!button||busy)return;
  if(button.hasAttribute('data-wm-refresh')){void refresh();return;}
  if(button.dataset.wmRun){
   const row=controls.find(item=>item.id===button.dataset.wmRun);
   if(row)void save(row,{run:true});
  }
 });
 window.addEventListener('xiaoxu-owner-auth-changed',event=>{
  if(event.detail?.authenticated===true&&host()){if(!loaded)void refresh();}
  else if(event.detail?.authenticated!==true)clear();
 });
 root.XiaoxuWechatAdmin=Object.freeze({render});
})(globalThis);
