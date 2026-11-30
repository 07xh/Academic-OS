import {authorize, json} from '../assignments.js';
import {TickTickError, listTickTickDashboard} from '../../../../lib/academic-ticktick.mjs';

// Read-only projection of the explicitly selected TickTick project.
// This route intentionally exposes no write method and accepts no project override.
export async function onRequestGet(context) {
  const auth = await authorize(context);
  if (auth.response) return auth.response;
  try {
    return json(await listTickTickDashboard(auth.db, auth.userId, context.env));
  } catch (error) {
    if (error instanceof TickTickError) return json({error: error.code}, error.status);
    return json({error: 'ticktick_dashboard_unavailable'}, 503);
  }
}
