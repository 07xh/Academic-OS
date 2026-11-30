import {authorize, json} from './assignments.js';
import {
  TickTickError, connectTickTick, disconnectTickTick, getTickTickConnection
} from '../../../lib/academic-ticktick.mjs';

function safeMutation(request) {
  const origin = request.headers.get('origin');
  return !(origin && origin !== new URL(request.url).origin) &&
    request.headers.get('sec-fetch-site') !== 'cross-site';
}
async function readJson(request, limit = 8192) {
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return {error: json({error: 'json_required'}, 415)};
  }
  const raw = await request.text();
  if (raw.length > limit) return {error: json({error: 'payload_too_large'}, 413)};
  try { return {body: JSON.parse(raw)}; }
  catch { return {error: json({error: 'invalid_json'}, 400)}; }
}
function ticktickError(error) {
  if (error instanceof TickTickError) return json({error: error.code}, error.status);
  return json({error: 'ticktick_unavailable'}, 503);
}
export async function onRequestGet(context) {
  const auth = await authorize(context);
  if (auth.response) return auth.response;
  try {
    return json(await getTickTickConnection(auth.db, auth.userId));
  } catch (error) {
    return ticktickError(error);
  }
}
export async function onRequestPost(context) {
  const auth = await authorize(context);
  if (auth.response) return auth.response;
  if (!safeMutation(context.request)) return json({error: 'forbidden_origin'}, 403);
  const parsed = await readJson(context.request);
  if (parsed.error) return parsed.error;
  const body = parsed.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || typeof body.token !== 'string') {
    return json({error: 'invalid_ticktick_token'}, 422);
  }
  try {
    const result = await connectTickTick(auth.db, auth.userId, body.token, context.env);
    return json(result, 201);
  } catch (error) {
    return ticktickError(error);
  }
}
export async function onRequestDelete(context) {
  const auth = await authorize(context);
  if (auth.response) return auth.response;
  if (!safeMutation(context.request)) return json({error: 'forbidden_origin'}, 403);
  try {
    return json(await disconnectTickTick(auth.db, auth.userId));
  } catch (error) {
    return ticktickError(error);
  }
}
