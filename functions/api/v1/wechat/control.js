import {authorize,json} from '../assignments.js';
import {authenticateWechatDevice,WechatDeviceError} from '../../../../lib/academic-wechat-device-sync.mjs';
import {listWechatControls,pollWechatControl,reportWechatControl,saveWechatControl} from '../../../../lib/academic-wechat-control.mjs';

const failure=error=>error instanceof WechatDeviceError?json({error:error.code},error.status):json({error:'database_unavailable'},503);
const jsonBody=req=>req.headers.get('content-type')?.toLowerCase().startsWith('application/json');
async function readBody(req){
 const text=await req.text();
 if(text.length>9000)throw new WechatDeviceError('payload_too_large',413);
 try{return JSON.parse(text);}catch{throw new WechatDeviceError('invalid_json',400);}
}
export async function onRequestGet(context){
 const auth=await authorize(context);if(auth.response)return auth.response;
 try{return json({devices:await listWechatControls(auth.db,auth.userId)});}
 catch(error){return failure(error);}
}
export async function onRequestPatch(context){
 const req=context.request;
 if(req.headers.get('origin')!==new URL(req.url).origin||req.headers.get('sec-fetch-site')==='cross-site'||!jsonBody(req))
  return json({error:'forbidden_origin_or_format'},403);
 const auth=await authorize(context);if(auth.response)return auth.response;
 try{return json({device:await saveWechatControl(auth.db,auth.userId,await readBody(req))});}
 catch(error){return failure(error);}
}
export async function onRequestPost(context){
 const req=context.request;
 if(req.headers.has('origin')||!jsonBody(req))return json({error:'forbidden_origin_or_format'},403);
 try{
  const db=context.env?.ACADEMIC_DB;
  const device=await authenticateWechatDevice(db,req.headers.get('authorization'));
  const body=await readBody(req);
  if(body?.op==='poll'&&Object.keys(body).length===2)return json(await pollWechatControl(db,device,body.groups));
  if(body?.op==='report')return json(await reportWechatControl(db,device,body));
  return json({error:'invalid_operation'},422);
 }catch(error){return failure(error);}
}
