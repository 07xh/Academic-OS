import {json} from '../../assignments.js';
// Retired manual-review mutation. Review and manage WeChat tasks in TickTick.
export async function onRequestPost(){
 return json({error:'wechat_task_pipeline_disabled',canonical:'ticktick'},410);
}
