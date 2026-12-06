import {authorize,json} from '../assignments.js';
import {readTickTickBoard,TickTickReadError} from '../../../../lib/ticktick-readonly.mjs';
// The current TickTick MCP credential is a single shared owner token, not a
// per-user OAuth grant. In public Better Auth mode, require an explicit
// server-configured owner ID before exposing that shared read-only board.
export function canReadSharedTickTickBoard(userId,env){
 if(env?.ACADEMIC_AUTH_MODE!=='better_auth')return true;
 const ownerId=env?.ACADEMIC_SHARED_RESOURCE_OWNER_ID;
 return typeof ownerId==='string'&&ownerId.length>0&&userId===ownerId;
}
export async function onRequestGet(context){
 const auth=await authorize(context);if(auth.response)return auth.response;
 if(!canReadSharedTickTickBoard(auth.userId,context.env))
  return json({error:'shared_resource_owner_only',readOnly:true},403);
 try{return json(await readTickTickBoard(context.env));}
 catch(error){
  if(error instanceof TickTickReadError)return json({error:error.code,stage:error.stage,readOnly:true},error.status);
  return json({error:'ticktick_connection_failed',readOnly:true},424);
 }
}
