import {json} from '../assignments.js';
// Retired candidate inbox. TickTick is the only WeChat task source of truth.
export async function onRequestGet(){
 return json({error:'wechat_task_pipeline_disabled',canonical:'ticktick'},410);
}
