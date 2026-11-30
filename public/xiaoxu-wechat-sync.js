/* 微信候选任务 UI：嵌入现有「任务」页面，不新建另一套待办和登录。
 * 仅在校序本人登录已经服务端验证、任务页在前台时自动读取云端候选。
 * 电脑采集及凭据绑定独立；只有手动审核接受，才会真正创建待办。
 */
(function(root){
 'use strict';
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
 }[c]));
 const safeId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{12,128}$/.test(v);
 let devices=[],candidates=[],loaded=false,busy=false,error='',note='',opened=false,devicesOpen=false,tickOpened=false;
 let tickTick=null,tickProjects=[],tickUnavailable=false,tickProjectError='';
 let tickProjectsLoaded=false,tickProjectsVerifiedAt=null;
 let oneTimeToken=null,tokenDevice=null,epoch=0,lastReadAt=0;
 let monitorDevices=new Map(),monitorUnavailable=false;
 const AUTO_REFRESH_MS=2*60*1000;

 async function request(path,method='GET',payload){
  const url='/api/v1/wechat/'+path;
  const res=await fetch(url,{
   method,credentials:'same-origin',cache:'no-store',redirect:'error',
   headers:{accept:'application/json',
    ...(method!=='GET'?{'content-type':'application/json',
     origin:location.origin}:{})},
   ...(payload!==undefined?{body:JSON.stringify(payload)}:{})
  });
  if(!(res.headers.get('content-type')||'').includes('application/json'))
   throw Error('校序私人接口暂不可用');
  const data=await res.json();
  if(!res.ok){
   const codes={unauthorized:'请先登录校序',auth_not_configured:'校序账号服务未配置',
    database_unavailable:'云端数据表尚未就绪',device_not_found:'设备不存在或已撤销',
    candidate_already_reviewed:'此消息已被审核，请刷新',
    candidate_not_found:'这条消息已不可用',
    forbidden_origin_or_format:'页面授权检查失败，请从校序网址操作',
    policy_changed:'设置已变化，请刷新后重试',device_paused:'设备或全部群聊已暂停',
    device_not_managed:'请先在 Windows 端启用网页管理',invalid_policy:'请检查同步时间、间隔和日期',
    invalid_groups:'授权群列表已更新，请刷新',invalid_query:'筛选条件无效'};
   const ex=Error(codes[data.error]||'操作失败，请检查登录及云端数据库');
   ex.status=res.status;throw ex;
  }
  return data;
 }
 async function tickRequest(path='',method='GET',payload){
  const url='/api/v1/ticktick'+(path?'/'+path:'');
  const res=await fetch(url,{
   method,credentials:'same-origin',cache:'no-store',redirect:'error',
   headers:{accept:'application/json',
    ...(method!=='GET'?{'content-type':'application/json',origin:location.origin}:{})},
   ...(payload!==undefined?{body:JSON.stringify(payload)}:{})
  });
  if(!(res.headers.get('content-type')||'').includes('application/json'))
   throw Error('滴答清单接口暂不可用');
  const data=await res.json();
  if(!res.ok){
   const messages={
    connection_not_found:'请先在校序 App 连接滴答清单',
    ticktick_project_not_found:'目标清单不存在，请刷新后重新选择',
    invalid_automation_settings:'请先选择目标清单',
    ticktick_unauthorized:'滴答清单授权失效，请重新连接'
   };
   throw Error(messages[data.error]||'滴答清单操作失败，请刷新后重试');
  }
  return data;
 }
 function disconnect(){
  epoch++;devices=[];candidates=[];loaded=false;busy=false;error='';note='';
  oneTimeToken=null;tokenDevice=null;opened=false;devicesOpen=false;tickOpened=false;lastReadAt=0;
  monitorDevices=new Map();monitorUnavailable=false;
  tickTick=null;tickProjects=[];tickUnavailable=false;tickProjectError='';
  tickProjectsLoaded=false;tickProjectsVerifiedAt=null;
  update();
 }
 function when(t){
  if(typeof t!=='string'||!Number.isFinite(Date.parse(t)))return '时间未知';
  return new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',
   year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'
  }).format(new Date(t));
 }
 function deadline(row){
  if(row.duePrecision==='exact'&&row.dueAtUtc)return '截止 '+when(row.dueAtUtc);
  if(row.duePrecision==='date'&&row.dueLocalDate)return '截止 '+esc(row.dueLocalDate)+'（时间未核实）';
  return '截止时间未知';
 }
 function deviceText(dev){
  if(dev.revokedAt)return '已撤销';
  const cloud=monitorDevices.get(dev.id);
  if(cloud){
   const labels={recent:'最近90分钟有云端确认',overdue:'同步时段超过90分钟未确认',
    outside_window:'当前不在采集时段',starting_window:'采集窗口刚开始，等待本轮同步',not_verified:'从未完成云端同步',revoked:'已撤销'};
   const state=labels[cloud.cloudState]||'状态未知';
   const batches=Number.isSafeInteger(cloud.confirmedBatches24h)&&cloud.confirmedBatches24h>=0?
    cloud.confirmedBatches24h:0;
   const pending=Number.isSafeInteger(cloud.pendingCount)&&cloud.pendingCount>=0?
    cloud.pendingCount:0;
   return state+' · '+(cloud.lastConfirmedAt?'最后确认 '+when(cloud.lastConfirmedAt):'无云端确认记录')+
    ' · 24小时确认 '+batches+' 批 · 待审核 '+pending+' 条';
  }
  if(dev.revokedAt)return '已撤销';
  if(!dev.lastSeenAt)return '已绑定，尚未完成首次云端同步';
  const seen=Date.parse(dev.lastSeenAt);
  if(!Number.isFinite(seen))return '云端同步时间异常';
  const age=Date.now()-seen;
  const ago=age>90*60*1000?'超过90分钟未收到新同步 · ':'云端已验证同步 · ';
  return ago+'上次 '+when(dev.lastSeenAt);
 }
 function tickPanel(){
  if(!loaded)return '';
  if(tickUnavailable)return '<details class="xu-wc-tick"'+(tickOpened?' open':'')+'><summary>滴答清单自动接入</summary>'+
   '<p class="small muted">滴答清单连接状态暂不可用。请确认 D1 迁移 0021–0022 已完成，并在校序 App 中验证滴答清单连接。</p></details>';
  if(!tickTick?.connected)return '<details class="xu-wc-tick"'+(tickOpened?' open':'')+'><summary>滴答清单自动接入</summary>'+
   '<p class="small muted">尚未在校序绑定滴答清单。请先在校序 App「我的 → 数据连接」完成独立授权；此处不会复用 ChatGPT 的账号授权。</p></details>';
  const current=tickTick.targetProjectId||'';
  const options=tickProjects.map(project=>'<option value="'+esc(project.id)+'"'+
   (project.id===current?' selected':'')+'>'+esc(project.name)+'</option>').join('');
  const hasProject=!!current&&tickProjects.some(project=>project.id===current);
  const last=tickTick.lastAutoSyncAt?
   '<p class="small muted">最近自动同步：'+when(tickTick.lastAutoSyncAt)+' · '+esc(tickTick.lastAutoSyncResult||'状态未知')+
    (tickTick.lastAutoSyncError?' · '+esc(tickTick.lastAutoSyncError):'')+'</p>':
   '<p class="small muted">尚无自动同步记录</p>';
  return '<details class="xu-wc-tick"'+(tickOpened?' open':'')+'><summary>滴答清单自动接入</summary>'+
   '<p class="small muted">明确的微信任务可自动进入校序并同步到指定清单；模糊消息仍留在待审核列表。</p>'+
   (tickProjectError?'<p class="small" role="alert">'+esc(tickProjectError)+'</p>':'')+
   '<div class="form-field"><label for="xuTickProject">目标滴答清单</label><select id="xuTickProject" data-xu-tick-project>'+
   '<option value="">选择目标清单</option>'+options+'</select></div>'+
   '<div class="button-row"><button type="button" class="secondary" data-xu-tick-refresh'+(busy?' disabled':'')+'>刷新清单</button>'+
   '<button type="button" class="secondary" data-xu-tick-save'+(!tickProjects.length||busy?' disabled':'')+'>保存目标清单</button></div>'+
   '<div class="config-row"><div><strong>微信明确任务自动接入</strong><div class="small muted">'+
   (tickTick.autoSyncEnabled?'已开启；新任务自动进入校序并同步':'已暂停；保留现有手动审核和同步')+
   '</div></div><button type="button" class="'+(tickTick.autoSyncEnabled?'secondary':'primary')+'" data-xu-tick-toggle'+
   ((!hasProject&&!tickTick.autoSyncEnabled)||busy?' disabled':'')+'>'+(tickTick.autoSyncEnabled?'暂停自动接入':'开启自动接入')+'</button></div>'+
   last+
   '<div class="button-row"><button type="button" class="secondary" data-xu-tick-sync'+
   (!hasProject||busy?' disabled':'')+'>立即同步已审核任务</button></div></details>';
 }
 function panel(){
  const count=loaded?candidates.length:null;
  const actions=loaded?
   '<div class="button-row"><button type="button" class="secondary" data-xu-wc-refresh'+(busy?' disabled':'')+
   '>刷新候选</button></div>'+
   (candidates.length?'<div class="xu-wc-list">'+candidates.map(row=>
    '<article class="xu-inbox-entry">'+
    '<div class="xu-inbox-entry-title"><strong>'+esc(row.title)+'</strong></div>'+
    '<p class="small muted">'+esc(row.chatLabel||'已选择的群聊')+' · '+when(row.sentAt)+
    ' · '+deadline(row)+'</p>'+
    (row.excerpt?'<p class="small muted">'+esc(row.excerpt)+'</p>':'')+
    '<div class="button-row">'+
    '<button type="button" class="primary" data-xu-wc-review="'+esc(row.id)+'" data-xu-wc-decision="accept"'+(busy?' disabled':'')+'>确认加入待办</button>'+
    '<button type="button" class="secondary" data-xu-wc-review="'+esc(row.id)+'" data-xu-wc-decision="dismiss"'+(busy?' disabled':'')+'>忽略</button></div>'+
    '</article>').join('')+'</div>':
    '<p class="small muted">暂无待审核消息。这只说明目前没有已同步到校序的候选，不代表微信群没有新任务。</p>')
   :'<div class="button-row"><button type="button" class="secondary" data-xu-wc-refresh'+
     (busy?' disabled':'')+'>读取我的候选消息</button></div>';
  const paired=loaded?'<details class="xu-wc-devices"'+(devicesOpen?' open':'')+'><summary>电脑设备管理</summary>'+
   '<p class="small muted">仅允许你主动绑定的电脑上传候选；群消息读取仍在电脑本地完成。以下是云端接收记录，不代表电脑实时在线或本地扫描成功。</p>'+
   (monitorUnavailable?'<p class="small muted">云端监控数据暂不可用，设备绑定及任务审核不受影响。</p>':'')+
   '<div class="form-field"><label for="xuWcDeviceName">电脑名称</label>'+
   '<input id="xuWcDeviceName" data-xu-wc-device-name maxlength="48" placeholder="我的 Windows 电脑" autocomplete="off"></div>'+
   '<div class="button-row"><button class="secondary" type="button" data-xu-wc-pair'+
   (busy?' disabled':'')+'>生成一次性设备凭据</button></div>'+
   (oneTimeToken?'<div class="notice neutral"><strong>仅显示一次的设备凭据</strong>'+
    '<p class="small muted">设备 ID：<code>'+esc(tokenDevice)+'</code>（电脑初始化时需要填写）</p>'+
    '<p class="small muted">此凭据相当于授权密码。仅通过可信方式传至你的电脑，切勿发送到聊天、Issue 或截图中。</p>'+
    '<code data-xu-wc-token>'+esc(oneTimeToken)+'</code>'+
    '<div class="button-row"><button type="button" class="secondary" data-xu-wc-copy>复制凭据</button>'+
    '<button type="button" class="secondary" data-xu-wc-hide>隐藏并清除</button></div></div>':'')+
   (devices.length?devices.map(dev=>'<div class="config-row"><div><strong>'+esc(dev.name)+
    '</strong><div class="small muted">'+deviceText(dev)+
    '</div></div>'+(dev.revokedAt?'':'<button type="button" class="secondary" data-xu-wc-revoke="'+esc(dev.id)+'"'+(busy?' disabled':'')+'>撤销</button>')+'</div>').join(''):
    '<p class="small muted">尚未绑定电脑</p>')+'</details>':'';
  const tick=tickPanel();
  return '<section class="card xu-wechat-panel" aria-label="微信待审核任务">'+
   '<details class="xu-wc-details"'+(opened?' open':'')+'><summary>'+
   '<strong>微信待审核</strong> <span class="small muted">'+
   (count===null?(busy?'正在读取…':error?'读取失败':'登录后自动读取'):count+' 条待确认')+'</span></summary>'+
   '<p class="small muted">电脑采集 · 校序审核 · 仅本人确认后加入现有任务。当前不代表微信实时在线。</p>'+
   (error?'<p class="small" role="alert">'+esc(error)+'</p>':'')+
   (note?'<p class="small" role="status">'+esc(note)+'</p>':'')+
   actions+paired+tick+'</details></section>';
 }
 function update(){
  const host=document.getElementById('xuWechatTasksHost');
  if(!host)return;
  const details=host.querySelector('.xu-wc-details');
  if(details)opened=details.open;
  const inner=host.querySelector('.xu-wc-devices');
  if(inner)devicesOpen=inner.open;
  const tick=host.querySelector('.xu-wc-tick');
  if(tick)tickOpened=tick.open;
  host.innerHTML=panel();
 }
 async function refresh(){
  if(busy)return false;
  lastReadAt=Date.now();
  busy=true;error='';note='';
  const turn=epoch;
  try{
   const [d,c,m,t]=await Promise.all([
    request('devices'),request('candidates?limit=50'),
    request('monitor').catch(()=>null),
    tickRequest().catch(()=>null)
   ]);
   if(turn!==epoch)return;
   if(!Array.isArray(d.devices)||!Array.isArray(c.items)||c.status!=='personal_candidates')
    throw Error('云端数据格式不符');
   devices=d.devices.filter(x=>safeId(x.id)&&typeof x.name==='string');
   monitorUnavailable=!m||!Array.isArray(m.devices);
   monitorDevices=new Map((Array.isArray(m?.devices)?m.devices:[])
    .filter(x=>safeId(x.id)).map(x=>[x.id,x]));
   candidates=c.items.filter(x=>safeId(x.id)&&typeof x.title==='string');
   tickUnavailable=!t||t.schema!=='xiaoxu/ticktick-connection-v1';
   tickTick=tickUnavailable?null:t;
   if(!tickTick?.connected){
    tickProjects=[];tickProjectError='';
    tickProjectsLoaded=false;tickProjectsVerifiedAt=null;
   }else if(!tickProjectsLoaded||tickProjectsVerifiedAt!==(tickTick.lastVerifiedAt||'')){
    tickProjects=[];tickProjectError='';
    tickProjectsLoaded=true;
    tickProjectsVerifiedAt=tickTick.lastVerifiedAt||'';
    try{
     const p=await tickRequest('projects');
     if(p.schema!=='xiaoxu/ticktick-projects-v1'||!Array.isArray(p.projects))
      throw Error('滴答清单项目列表格式异常');
     tickProjects=p.projects.filter(x=>typeof x.id==='string'&&
      /^[A-Za-z0-9_-]{1,160}$/.test(x.id)&&typeof x.name==='string');
    }catch(e){tickProjectError=String(e.message||'清单读取失败');}
   }
   loaded=true;
  }catch(e){if(turn===epoch)error=String(e.message||'读取失败');}
  finally{if(turn===epoch){busy=false;update();}}
 }
 // Automatic private reads require verified owner login and a foreground Tasks view.
 // Failed reads are throttled too; the manual refresh button remains available.
 function refreshIfStale(minAgeMs=AUTO_REFRESH_MS){
  if(root.XiaoxuOwnerAuth?.connected?.()!==true||document.hidden===true||
     navigator.onLine===false||!document.getElementById('xuWechatTasksHost')||
     busy||Date.now()-lastReadAt<minAgeMs)return Promise.resolve(false);
  return refresh();
 }
 async function mutate(work){
  if(busy)return;
  const turn=epoch;busy=true;error='';note='';update();
  try{await work(turn);
   if(turn!==epoch)return;
  }catch(e){if(turn===epoch)error=String(e.message||'操作失败');}
  finally{if(turn===epoch){busy=false;update();}}
 }
 document.addEventListener('click',event=>{
  const button=event.target.closest('[data-xu-wc-refresh],[data-xu-wc-pair],[data-xu-wc-revoke],[data-xu-wc-review],[data-xu-wc-copy],[data-xu-wc-hide],[data-xu-tick-refresh],[data-xu-tick-save],[data-xu-tick-toggle],[data-xu-tick-sync]');
  if(!button)return;
  event.preventDefault();
  if(button.hasAttribute('data-xu-wc-refresh')){void refresh();return;}
  if(button.hasAttribute('data-xu-tick-refresh')){
   void mutate(async turn=>{
    const p=await tickRequest('projects');
    if(turn!==epoch)return;
    if(p.schema!=='xiaoxu/ticktick-projects-v1'||!Array.isArray(p.projects))
     throw Error('滴答清单项目列表格式异常');
    tickProjects=p.projects;tickProjectError='';
    tickProjectsLoaded=true;tickProjectsVerifiedAt=tickTick?.lastVerifiedAt||'';
    note='滴答清单项目列表已刷新';
   });return;
  }
  if(button.hasAttribute('data-xu-tick-save')||button.hasAttribute('data-xu-tick-toggle')){
   const enabled=button.hasAttribute('data-xu-tick-toggle')?
    !tickTick?.autoSyncEnabled:(tickTick?.autoSyncEnabled===true);
   const selected=enabled?
    (document.querySelector('[data-xu-tick-project]')?.value||tickTick?.targetProjectId||''):
    (button.hasAttribute('data-xu-tick-toggle')?
     (tickTick?.targetProjectId||''):
     (document.querySelector('[data-xu-tick-project]')?.value||tickTick?.targetProjectId||''));
   if(enabled&&!selected){error='请先选择目标滴答清单';update();return;}
   void mutate(async turn=>{
    const result=await tickRequest('settings','POST',{
     targetProjectId:selected||null,autoSyncEnabled:enabled
    });
    if(turn!==epoch)return;
    tickTick=result;
    note=enabled?'已开启微信明确任务自动接入':'自动接入已暂停';
   });return;
  }
  if(button.hasAttribute('data-xu-tick-sync')){
   const selected=document.querySelector('[data-xu-tick-project]')?.value||tickTick?.targetProjectId||'';
   if(!selected){error='请先选择目标滴答清单';update();return;}
   void mutate(async turn=>{
    const result=await tickRequest('sync','POST',{projectId:selected});
    if(turn!==epoch)return;
    tickTick=await tickRequest();
    note='滴答清单同步完成：新建 '+Number(result.created||0)+
     ' · 已关联 '+Number(result.linked||0)+' · 冲突 '+Number(result.conflicts||0)+
     ' · 待核对 '+Number(result.uncertain||0);
   });return;
  }
  if(button.hasAttribute('data-xu-wc-hide')){
   oneTimeToken=null;tokenDevice=null;update();return;
  }
  if(button.hasAttribute('data-xu-wc-copy')){
   if(oneTimeToken&&navigator.clipboard?.writeText)
    void navigator.clipboard.writeText(oneTimeToken).then(()=>{note='已复制，请妥善保管';update();})
     .catch(()=>{error='无法复制，请检查浏览器剪贴板权限';update();});
   return;
  }
  if(button.hasAttribute('data-xu-wc-pair')){
   const name=document.querySelector('[data-xu-wc-device-name]')?.value.trim();
   if(!name){error='请输入电脑名称';update();return;}
   void mutate(async turn=>{
    const r=await request('devices','POST',{name});
    if(turn!==epoch)return;
    if(!safeId(r.device?.id)||typeof r.token!=='string'||!r.token.startsWith('wxu_'))
     throw Error('设备返回数据不完整');
    oneTimeToken=r.token;tokenDevice=r.device.id;
    const data=await request('devices');
    if(turn!==epoch)return;
    devices=data.devices;
    note='凭据仅在本页面显示一次；尚未同步任何微信消息。';
   });
   return;
  }
  const revokeId=button.getAttribute('data-xu-wc-revoke');
  if(revokeId){
   if(!safeId(revokeId)||!confirm('确定撤销这台电脑的同步权限？撤销后需要重新绑定。'))return;
   void mutate(async turn=>{
    await request('devices/'+encodeURIComponent(revokeId),'DELETE');
    if(turn!==epoch)return;
    if(tokenDevice===revokeId){oneTimeToken=null;tokenDevice=null;}
    const data=await request('devices');
    if(turn!==epoch)return;
    devices=data.devices;
    note='设备已撤销，旧凭据不再有效。';
   });return;
  }
  const candidateId=button.getAttribute('data-xu-wc-review');
  const decision=button.getAttribute('data-xu-wc-decision');
  if(candidateId){
   if(!safeId(candidateId)||!['accept','dismiss'].includes(decision))return;
   void mutate(async turn=>{
    const result=await request('candidates/'+encodeURIComponent(candidateId),'POST',{decision});
    if(turn!==epoch)return;
    if(result.status!==(decision==='accept'?'accepted':'dismissed'))
     throw Error('审核结果未确认');
    candidates=candidates.filter(x=>x.id!==candidateId);
    note=decision==='accept'?'已加入校序云端任务；查看现有待办即可':'已忽略这条候选';
    if(decision==='accept'){
     if(root.XiaoxuCloudTasks?.isReady?.())await root.XiaoxuCloudTasks.refresh().catch(()=>{});
     if(turn===epoch)root.dispatchEvent(new Event('xiaoxu-wechat-task-reviewed'));
    }
   });return;
  }
 });
 document.addEventListener('toggle',event=>{
  if(event.target.matches?.('.xu-wc-details'))opened=event.target.open;
  if(event.target.matches?.('.xu-wc-devices'))devicesOpen=event.target.open;
  if(event.target.matches?.('.xu-wc-tick'))tickOpened=event.target.open;
 },true);
 root.XiaoxuWechat=Object.freeze({panel,disconnect,refresh,refreshIfStale,request,deviceText,when,deadline});
})(globalThis);
