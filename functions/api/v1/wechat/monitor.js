import {json} from '../assignments.js';
// Retired D1 candidate monitor. Device health is reported through /control.
export async function onRequestGet(){
 return json({error:'wechat_task_pipeline_disabled',canonical:'ticktick'},410);
}
