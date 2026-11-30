/* Owner-scoped bindings for Windows WeChat automation. */
(function(root){
 'use strict';
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
 }[c]));
 const safeId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{12,128}$/.test(v);
 let devices=[],loaded=false,busy=false,error='',note='',devicesOpen=false;
 let oneTimeToken=null,tokenDevice=null,epoch=0;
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
    forbidden_origin_or_format:'页面授权检查失败，请从校序网址操作',
    policy_changed:'设置已变化，请刷新后重试',device_paused:'设备或全部群聊已暂停',
    device_not_managed:'请先在 Windows 端启用网页管理',invalid_policy:'请检查同步时间、间隔和日期',
    invalid_groups:'授权群列表已更新，请刷新'};
   const ex=Error(codes[data.error]||'操作失败，请检查登录及云端数据库');
   ex.status=res.status;throw ex;
  }
  return data;
 }
 function disconnect(){
  epoch++;devices=[];loaded=false;busy=false;error='';note='';
  oneTimeToken=null;tokenDevice=null;devicesOpen=false;
  update();
 }
 function when(t){
  if(typeof t!=='string'||!Number.isFinite(Date.parse(t)))return '时间未知';
  return new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',
   year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'
  }).format(new Date(t));
 }
 function deviceText(dev){
  if(dev.revokedAt)return '已撤销';
  if(!dev.lastSeenAt)return '已绑定，尚未完成首次云端同步';
  const seen=Date.parse(dev.lastSeenAt);
  if(!Number.isFinite(seen))return '云端同步时间异常';
  const age=Date.now()-seen;
  const ago=age>90*60*1000?'超过90分钟未收到新同步 · ':'云端已验证同步 · ';
  return ago+'上次 '+when(dev.lastSeenAt);
 }
 function panel(){
  const paired=loaded?'<details class="xu-wc-devices"'+(devicesOpen?' open':'')+'><summary>电脑设备管理</summary>'+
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
  return '<section class="card xu-wechat-panel" aria-label="微信采集设备">'+
   '<h2>微信采集设备</h2>'+
   (error?'<p class="small" role="alert">'+esc(error)+'</p>':'')+
   (note?'<p class="small" role="status">'+esc(note)+'</p>':'')+
   '<button type="button" class="secondary" data-xu-wc-refresh'+(busy?' disabled':'')+'>'+(loaded?'刷新设备':'读取已绑定设备')+'</button>'+paired+'</section>';
 }
 function update(){
  const host=document.getElementById('xuWechatDevicesHost');
  if(!host)return;
  const inner=host.querySelector('.xu-wc-devices');
  if(inner)devicesOpen=inner.open;
  host.innerHTML=panel();
 }
 async function refresh(){
  if(busy)return false;
  busy=true;error='';note='';
  const turn=epoch;
  try{
   const result=await request('devices');
   if(turn!==epoch)return;
   if(!Array.isArray(result.devices))throw Error('云端数据格式不符');
   devices=result.devices.filter(device=>safeId(device.id)&&typeof device.name==='string');
   loaded=true;
  }catch(e){if(turn===epoch)error=String(e.message||'读取失败');}
  finally{if(turn===epoch){busy=false;update();}}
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
  const button=event.target.closest('[data-xu-wc-refresh],[data-xu-wc-pair],[data-xu-wc-revoke],[data-xu-wc-copy],[data-xu-wc-hide]');
  if(!button)return;
  event.preventDefault();
  if(button.hasAttribute('data-xu-wc-refresh')){void refresh();return;}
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
 });
 document.addEventListener('toggle',event=>{
  if(event.target.matches?.('.xu-wc-devices'))devicesOpen=event.target.open;
 },true);
 root.XiaoxuWechat=Object.freeze({panel,disconnect,request,when});
})(globalThis);
