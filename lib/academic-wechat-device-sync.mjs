// Windows device pairing/authentication only. WeChat task messages never enter D1.
export class WechatDeviceError extends Error {
 constructor(code,status=400){super(code);this.name='WechatDeviceError';this.code=code;this.status=status;}
}
const fail=(code,status)=>{throw new WechatDeviceError(code,status);};
const toHex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
const base64url=bytes=>btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const randomBytes=count=>crypto.getRandomValues(new Uint8Array(count));
const nowIso=()=>new Date().toISOString();
async function hash(value){return toHex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)));}
const validOwner=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id);

export async function createWechatDevice(db,userId,input,{now=nowIso,bytes=randomBytes}={}){
 if(!db?.prepare||typeof db.batch!=='function'||!validOwner(userId))fail('not_configured',503);
 if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.keys(input).join(',')!=='name'||typeof input.name!=='string'||
    input.name.trim()!==input.name||input.name.length<1||input.name.length>48||
    /[\x00-\x1f\x7f]/.test(input.name))fail('invalid_device_name',422);
 const total=await db.prepare('SELECT COUNT(*) AS n FROM academic_wechat_devices WHERE user_id=? AND revoked_at IS NULL')
  .bind(userId).first();
 if((total?.n??0)>=3)fail('device_limit_reached',409);
 const id='wxd_'+base64url(bytes(18)),token='wxu_'+base64url(bytes(32));
 const createdAt=now();
 await db.batch([
  db.prepare('INSERT OR IGNORE INTO academic_users(id,created_at) VALUES (?,?)').bind(userId,createdAt),
  db.prepare('INSERT INTO academic_wechat_devices (id,user_id,display_name,token_sha256,created_at) VALUES (?,?,?,?,?)')
   .bind(id,userId,input.name,await hash(token),createdAt)
 ]);
 return {device:{id,name:input.name,createdAt},token};
}
export async function listWechatDevices(db,userId){
 if(!db?.prepare||!validOwner(userId))fail('not_configured',503);
 const rows=await db.prepare(
  'SELECT id,display_name AS name,created_at AS createdAt,last_seen_at AS lastSeenAt,revoked_at AS revokedAt '+
  'FROM academic_wechat_devices WHERE user_id=? ORDER BY created_at DESC LIMIT 20'
 ).bind(userId).all();
 return rows?.results||[];
}
export async function revokeWechatDevice(db,userId,id,{now=nowIso}={}){
 if(!db?.prepare||!validOwner(userId)||typeof id!=='string'||!/^[A-Za-z0-9_-]{12,128}$/.test(id))
  fail('invalid_device',400);
 const result=await db.prepare(
  'UPDATE academic_wechat_devices SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL'
 ).bind(now(),id,userId).run();
 if((result?.meta?.changes??result?.changes??0)!==1)fail('device_not_found',404);
 return {revoked:true,id};
}
export async function authenticateWechatDevice(db,header){
 const m=typeof header==='string'&&/^Bearer (wxu_[A-Za-z0-9_-]{43})$/.exec(header);
 if(!m||!db?.prepare)fail('device_unauthorized',401);
 const row=await db.prepare(
  'SELECT id,user_id FROM academic_wechat_devices WHERE token_sha256=? AND revoked_at IS NULL'
 ).bind(await hash(m[1])).first();
 if(!row)fail('device_unauthorized',401);
 return {id:row.id,userId:row.user_id};
}
