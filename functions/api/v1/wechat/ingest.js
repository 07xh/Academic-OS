// Private computer-to-cloud ingest: device token, never a user's school cookie.
import {json} from '../assignments.js';
import {authenticateWechatDevice,ingestWechatCandidates,autoAcceptWechatCandidates,WechatDeviceError}
 from '../../../../lib/academic-wechat-device-sync.mjs';
import {
 getTickTickAutomationConfig,autoSyncWechatTasksToTickTick
} from '../../../../lib/academic-ticktick.mjs';
export async function onRequestPost(context){
 const req=context.request;
 if(req.headers.get('origin')||
    !(req.headers.get('content-type')||'').toLowerCase().startsWith('application/json'))
  return json({error:'forbidden_origin_or_format'},403);
 try{
  const device=await authenticateWechatDevice(context.env?.ACADEMIC_DB,
   req.headers.get('authorization'));
  const raw=await req.text();
  if(raw.length>60000)return json({error:'payload_too_large'},413);
  let batch;try{batch=JSON.parse(raw);}catch{return json({error:'invalid_json'},400);}
  const imported=await ingestWechatCandidates(context.env.ACADEMIC_DB,device,batch);
  let autoAccepted=0,autoSyncQueued=false;
  try{
   const config=await getTickTickAutomationConfig(context.env.ACADEMIC_DB,device.userId);
   if(config.enabled&&config.targetProjectId){
    const accepted=await autoAcceptWechatCandidates(
     context.env.ACADEMIC_DB,device.userId,imported.candidateIds||[]
    );
    autoAccepted=accepted.accepted;
    const job=autoSyncWechatTasksToTickTick(
     context.env.ACADEMIC_DB,device.userId,context.env
    );
    if(typeof context.waitUntil==='function'){
     context.waitUntil(job);
     autoSyncQueued=true;
    }else{
     await job;
     autoSyncQueued=true;
    }
   }
  }catch{
   // TickTick automation is optional: a temporary integration/schema issue
   // must not reject a batch that has already been safely stored in D1.
  }
  const {candidateIds,...publicResult}=imported;
  return json({...publicResult,autoAccepted,autoSyncQueued},202);
 }catch(e){
  if(e instanceof WechatDeviceError)return json({error:e.code},e.status);
  return json({error:'database_unavailable'},503);
 }
}