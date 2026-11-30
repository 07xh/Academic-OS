import {authorize, json} from '../assignments.js';
import {
  TickTickError, setTickTickAutomationSettings
} from '../../../../lib/academic-ticktick.mjs';

function safeMutation(request) {
  const origin = request.headers.get('origin');
  return origin === new URL(request.url).origin &&
    request.headers.get('sec-fetch-site') !== 'cross-site';
}
async function readJson(request, limit = 2048) {
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return {error: json({error: 'json_required'}, 415)};
  }
  const raw = await request.text();
  if (raw.length > limit) return {error: json({error: 'payload_too_large'}, 413)};
  try { return {body: JSON.parse(raw)}; }
  catch { return {error: json({error: 'invalid_json'}, 400)}; }
}
export async function onRequestPost(context) {
  const auth = await authorize(context);
  if (auth.response) return auth.response;
  if (!safeMutation(context.request)) return json({error: 'forbidden_origin'}, 403);
  const parsed = await readJson(context.request);
  if (parsed.error) return parsed.error;
  const body = parsed.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).sort().join(',') !== 'autoSyncEnabled,targetProjectId' ||
      typeof body.autoSyncEnabled !== 'boolean' ||
      !(body.targetProjectId === null ||
        (typeof body.targetProjectId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(body.targetProjectId)))) {
    return json({error: 'invalid_automation_settings'}, 422);
  }
  try {
    return json(await setTickTickAutomationSettings(auth.db, auth.userId, {
      targetProjectId: body.targetProjectId,
      autoSyncEnabled: body.autoSyncEnabled
    }, context.env));
  } catch (error) {
    if (error instanceof TickTickError) return json({error: error.code}, error.status);
    return json({error: 'ticktick_settings_unavailable'}, 503);
  }
}
