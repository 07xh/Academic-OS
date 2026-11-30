import {authorize, json} from '../assignments.js';
import {TickTickError, syncWechatTasksToTickTick} from '../../../../lib/academic-ticktick.mjs';

export async function onRequestPost(context) {
  const auth = await authorize(context);
  if (auth.response) return auth.response;
  const request = context.request;
  const origin = request.headers.get('origin');
  if ((origin && origin !== new URL(request.url).origin) ||
      request.headers.get('sec-fetch-site') === 'cross-site') {
    return json({error: 'forbidden_origin'}, 403);
  }
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return json({error: 'json_required'}, 415);
  }
  try {
    const raw = await request.text();
    if (raw.length > 2048) return json({error: 'payload_too_large'}, 413);
    let body;
    try { body = JSON.parse(raw); } catch { return json({error: 'invalid_json'}, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 || typeof body.projectId !== 'string') {
      return json({error: 'invalid_ticktick_sync'}, 422);
    }
    return json(await syncWechatTasksToTickTick(
      auth.db, auth.userId, body.projectId, context.env
    ));
  } catch (error) {
    if (error instanceof TickTickError) return json({error: error.code}, error.status);
    return json({error: 'ticktick_sync_unavailable'}, 503);
  }
}
