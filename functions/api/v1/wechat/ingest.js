import {json} from '../assignments.js';
// Retired: WeChat message bodies must go directly from the Windows collector
// to TickTick MCP. This endpoint must never create a second task copy in D1.
export async function onRequestPost(){
 return json({error:'wechat_task_pipeline_disabled',canonical:'ticktick'},410);
}
