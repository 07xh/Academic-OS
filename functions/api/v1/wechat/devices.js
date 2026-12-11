/* Retired pairing; authenticated history and explicit revocation remain available. */
import {authorize,json} from '../assignments.js';
import {listWechatDevices} from '../../../../lib/academic-wechat-device-sync.mjs';
export async function onRequestGet(context){
 const auth=await authorize(context);if(auth.response)return auth.response;
 try{return json({devices:await listWechatDevices(auth.db,auth.userId)});}
 catch{return json({error:'database_unavailable'},503);}
}
export async function onRequestPost(){
 return json({error:'wechat_control_retired',canonical:'wechat-cloud',message:'旧校序微信绑定已停用；新电脑请使用 cloud-setup，旧配置请使用 migrate-cloud。'},410);
}
