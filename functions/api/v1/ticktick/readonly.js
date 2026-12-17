import {verifyAcademicAccess} from '../../../../lib/academic-access.mjs';
import {readTickTickBoard,TickTickReadError} from '../../../../lib/ticktick-readonly.mjs';

const json=(body,status=200)=>new Response(JSON.stringify(body),{
 status,headers:{
  'content-type':'application/json; charset=utf-8',
  'cache-control':'private, no-store',
  'vary':'Cookie, Cf-Access-Jwt-Assertion',
  'x-content-type-options':'nosniff'
 }
});

export async function onRequestGet(context){
 const access=await verifyAcademicAccess(context.request,context.env);
 if(!access.ok)return json({error:access.error},access.status);
 try{return json(await readTickTickBoard(context.env));}
 catch(error){
  if(error instanceof TickTickReadError)return json({error:error.code,stage:error.stage,readOnly:true},error.status);
  return json({error:'ticktick_connection_failed',readOnly:true},424);
 }
}
