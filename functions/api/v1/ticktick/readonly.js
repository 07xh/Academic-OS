import {authorize,json} from '../assignments.js';
import {readTickTickBoard,TickTickReadError} from '../../../../lib/ticktick-readonly.mjs';
export async function onRequestGet(context){
 const auth=await authorize(context);if(auth.response)return auth.response;
 try{return json(await readTickTickBoard(context.env));}
 catch(error){
  if(error instanceof TickTickReadError)return json({error:error.code,stage:error.stage,readOnly:true},error.status);
  return json({error:'ticktick_connection_failed',readOnly:true},424);
 }
}
