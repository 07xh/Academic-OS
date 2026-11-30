// Browser-independent smoke test for WeChat device binding.
// Synthetic only: no school credentials, group messages or real device token.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const handlers={};let calls=[],name='本人电脑';
const host={querySelector:()=>null,innerHTML:''};
const client='wxd_'+'a'.repeat(24);
const token='wxu_'+'s'.repeat(43);
let devices=[];
const json=data=>({ok:true,status:200,headers:{get:()=> 'application/json'},
 json:async()=>data});
const context={
 location:{origin:'https://academic.test'},navigator:{onLine:true,clipboard:{writeText:async()=>{}}},
 document:{
  hidden:false,getElementById:id=>id==='xuWechatDevicesHost'?host:null,
  querySelector:()=>({value:name}),
  addEventListener(type,fn){(handlers[type]??=[]).push(fn);}
 },
 fetch:async (url,options)=>{
  calls.push({url,options});
  if(url==='/api/v1/wechat/devices'&&options.method==='GET')
   return json({devices});
  if(url==='/api/v1/wechat/devices'&&options.method==='POST'){
   devices=[{id:client,name,lastSeenAt:null,revokedAt:null}];
   return json({device:{id:client,name},token});
  }
  throw Error('unexpected API '+url+' '+options.method);
 },
 confirm:()=>true,
 console
};
context.globalThis=context;
vm.runInNewContext(readFileSync(new URL('../public/xiaoxu-wechat-sync.js',import.meta.url),'utf8'),
 context,{filename:'xiaoxu-wechat-sync.js'});
const ui=context.XiaoxuWechat;
assert.ok(ui&&typeof ui.panel==='function');
assert.equal(calls.length,0,'importing the UI must never poll personal data');
assert.match(ui.panel(),/读取已绑定设备/);
const click=async attrs=>{
 const button={
  hasAttribute:k=>Object.hasOwn(attrs,k),
  getAttribute:k=>attrs[k]??null
 };
 for(const handler of handlers.click)
  handler({target:{closest:()=>button},preventDefault:()=>{}});
 // Event handlers intentionally start asynchronous work without awaiting it.
 for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
};
await click({'data-xu-wc-refresh':''});
assert.equal(calls.length,1,'device panel only reads bindings');
await click({'data-xu-wc-pair':''});
assert.ok(ui.panel().includes(token),'a new credential is shown once');
assert.match(ui.panel(),/已绑定/);
const pairing=calls.find(x=>x.options.method==='POST');
assert.equal(pairing.options.headers.origin,'https://academic.test');
assert.ok(calls.every(x=>x.url==='/api/v1/wechat/devices'));
ui.disconnect();
assert.doesNotMatch(ui.panel(),/wxu_/,'disconnect clears private credentials');
console.log('xiaoxu wechat device UI tests passed');
