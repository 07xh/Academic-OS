import {authorize, json} from '../assignments.js';
import {TickTickError, listTickTickProjects} from '../../../../lib/academic-ticktick.mjs';

export async function onRequestGet(context) {
  const auth = await authorize(context);
  if (auth.response) return auth.response;
  try {
    return json(await listTickTickProjects(auth.db, auth.userId, context.env));
  } catch (error) {
    if (error instanceof TickTickError) return json({error: error.code}, error.status);
    return json({error: 'ticktick_unavailable'}, 503);
  }
}
