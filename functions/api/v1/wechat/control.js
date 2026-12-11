import {authorize,json} from '../assignments.js';
import {WechatDeviceError} from '../../../../lib/academic-wechat-device-sync.mjs';
import {listWechatControls} from '../../../../lib/academic-wechat-control.mjs';

const failure=error=>error instanceof WechatDeviceError?json({error:error.code},error.status):json({error:'database_unavailable'},503);
export async function onRequestGet(context){
 const auth=await authorize(context);if(auth.response)return auth.response;
 try{return json({devices:await listWechatControls(auth.db,auth.userId)});}
 catch(error){return failure(error);}
}
// Refuse before parsing a body, authenticating a device or touching D1.
const retired=()=>json({error:'wechat_control_retired',canonical:'wechat-cloud',message:'旧校序微信控制已停用；请将本机配置迁移到独立 WeChat Cloud。'},410);
export async function onRequestPatch(){return retired();}
export async function onRequestPost(){return retired();}
