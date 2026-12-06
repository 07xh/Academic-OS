import {verifyOwnerSession} from '../../../../lib/academic-owner-session.mjs';
import {verifyAcademicAccess} from '../../../../lib/academic-access.mjs';
const json=(v,s=200)=>new Response(JSON.stringify(v),{status:s,headers:{
 'content-type':'application/json; charset=utf-8','cache-control':'no-store, private',
 'vary':'Cookie','x-content-type-options':'nosniff'}});
export async function onRequestGet({request,env}){
 if(env?.ACADEMIC_AUTH_MODE==='better_auth'){
  const result=await verifyAcademicAccess(request,env);
  return result.ok?json({authenticated:true,ownerId:result.userId,
   provider:'better_auth',expiresAt:result.expiresAt||null}):
   json({authenticated:false,error:result.error,provider:'better_auth'},result.status);
 }
 if(env?.ACADEMIC_AUTH_MODE!=='owner_password')
  return json({authenticated:false,error:'auth_not_configured'},503);
 const result=await verifyOwnerSession(request,env);
 return result.ok?json({authenticated:true,ownerId:result.userId,
  provider:'local_owner',expiresAt:result.expiresAt}):
  json({authenticated:false,error:result.error,provider:'local_owner'},result.status);
}
