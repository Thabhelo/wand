import {deviceCapabilities,serializeReport} from './capabilities.js';
import {protectedApp} from './app-policy.js';
import {DurableObject} from 'cloudflare:workers';
import {Failure,envelope,failure,hash,id,json,stamp,validate} from './common.js';
import {sendOfflineEmail} from './notify.js';
// How long a paired Mac stays unreachable before its owner hears about it, once per outage.
export const OFFLINE_NOTICE_MS=6*3600000;
export class Device extends DurableObject{
 constructor(ctx,env){
  super(ctx,env);this.sql=ctx.storage.sql;this.results=new Map();this.messageQueue=Promise.resolve();
  this.sql.exec('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)');
  this.sql.exec('CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,action TEXT NOT NULL,status TEXT NOT NULL,error TEXT,generation TEXT,created INTEGER NOT NULL,client_id TEXT NOT NULL,ip TEXT NOT NULL)');
  this.sql.exec('CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY,command_id TEXT NOT NULL,user_id TEXT NOT NULL,device_id TEXT NOT NULL,action TEXT NOT NULL,params_json TEXT NOT NULL,result_summary TEXT NOT NULL,ip TEXT NOT NULL,oauth_client_id TEXT NOT NULL,created INTEGER NOT NULL)');
  this.sql.exec('CREATE INDEX IF NOT EXISTS audit_created ON audit(created)');
  this.sql.exec('CREATE INDEX IF NOT EXISTS command_created ON commands(created)');
  // Heartbeats and timeouts must skip completed history, retained for 90 days.
  this.sql.exec("CREATE INDEX IF NOT EXISTS commands_pending ON commands(created) WHERE status IN ('dispatched','delivered')");
  this.sql.exec('CREATE TABLE IF NOT EXISTS hits(t INTEGER NOT NULL)');
 }
 get(k){return this.sql.exec('SELECT v FROM meta WHERE k=?',k).toArray()[0]?.v}
 put(k,v){this.sql.exec('INSERT OR REPLACE INTO meta VALUES(?,?)',k,String(v))}
 did(){return this.get('device_id')}
 peers(){return this.ctx.getWebSockets().filter(ws=>{const a=ws.deserializeAttachment();return a?.authenticated&&a.generation===this.get('generation')&&ws.readyState===1})}
 isOnline(){return this.get('revoked')!=='1'&&Date.now()-Number(this.get('heartbeat')||0)<=75000&&this.peers().length===1}
 presence(){return {online:this.isOnline(),last_seen:this.get('last_seen')||null}}
 // An offline episode begins when the current authenticated socket goes away and ends at the next hello or on revocation.
 markOffline(generation){if(!generation||generation!==this.get('generation')||this.get('offline_since'))return;const now=Date.now();this.put('offline_since',now);this.put('offline_notify_at',now+OFFLINE_NOTICE_MS);this.put('offline_attempts',0);this.sql.exec("DELETE FROM meta WHERE k='offline_notified'")}
 clearOffline(){this.sql.exec("DELETE FROM meta WHERE k IN ('offline_since','offline_notify_at','offline_notified','offline_attempts')")}
 offlineDeadline(){const at=Number(this.get('offline_notify_at'));return at&&this.get('offline_notified')!=='1'&&this.get('revoked')!=='1'?at:null}
 async notifyOffline(now){const episode=this.get('offline_since');if(this.isOnline()||this.get('revoked')==='1'){this.clearOffline();return}
  // The registry decides whether this Mac still has an owner to tell; revoked, deleting and unclaimed devices never produce mail.
  const owner=await this.env.DB.prepare('SELECT devices.name,users.email FROM devices LEFT JOIN users ON users.user_id=devices.user_id WHERE devices.id=? AND devices.revoked_at IS NULL AND devices.user_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM deleting WHERE user_id=devices.user_id)').bind(this.did()).first();
  // Owner lookup yields: a fresh hello or revocation may end this outage meanwhile.
  if(this.isOnline()||this.get('revoked')==='1'||this.get('offline_since')!==episode||!this.offlineDeadline())return;
  if(!owner?.email){this.put('offline_notified','1');console.log(JSON.stringify({event:'offline_email_skipped',reason:owner?'no_email':'device_gone'}));return}
  try{await sendOfflineEmail(this.env,{to:owner.email,deviceName:owner.name,lastSeen:this.get('last_seen')||stamp(Number(this.get('offline_since')))});this.put('offline_notified','1')}
  catch{const attempts=Number(this.get('offline_attempts')||0)+1;this.put('offline_attempts',attempts);if(attempts>=3)this.put('offline_notified','1');else this.put('offline_notify_at',now+900000);console.error(JSON.stringify({event:'offline_email_failed',attempts}))}}
 capabilities(allowedActions=null){return deviceCapabilities(this.did(),this.isOnline(),JSON.parse(this.get('capabilities')||'null'),this.get('capabilities_at')||null,allowedActions,Number(this.get('capabilities_revision')||0))}
 saveCapabilities(report){const value=serializeReport(report);if(value!==this.get('capabilities'))this.put('capabilities_revision',Number(this.get('capabilities_revision')||0)+1);this.put('capabilities',value);this.put('capabilities_at',report?stamp():'')}
 async schedule(){const deadlines=[];for(const ws of this.ctx.getWebSockets().filter(ws=>ws.readyState===1)){const a=ws.deserializeAttachment();if(!a?.authenticated)deadlines.push((a?.connected||Date.now())+5000)}if(this.peers().length)deadlines.push(Number(this.get('heartbeat'))+75001);for(const c of this.sql.exec("SELECT created FROM commands WHERE status IN ('dispatched','delivered')"))deadlines.push(c.created+15001);const earliest=this.sql.exec('SELECT MIN(created) AS t FROM audit').one().t;if(earliest)deadlines.push(earliest+90*86400000);const notice=this.offlineDeadline();if(notice)deadlines.push(notice);if(deadlines.length){const desired=Math.max(Date.now()+1,Math.min(...deadlines));await this.ctx.storage.setAlarm(desired)}else await this.ctx.storage.deleteAlarm()}
 async fetch(request){const did=request.headers.get('X-Wand-Device-ID');if(this.did()&&this.did()!==did)return json({error:{code:'device_not_found',message:'Device not found'}},404);this.put('device_id',did);const pair=new WebSocketPair();this.ctx.acceptWebSocket(pair[1]);pair[1].serializeAttachment({authenticated:false,connected:Date.now()});await this.schedule();return new Response(null,{status:101,webSocket:pair[0]})}
 audit(c,outcome){this.sql.exec('INSERT INTO audit VALUES(?,?,?,?,?,?,?,?,?,?)',id(),c.id,c.user_id,this.did(),c.action,'{"redacted":true}',outcome,c.ip,c.client_id,Date.now())}
 finish(c,status,error=null,data){if(!['dispatched','delivered'].includes(c.status))return;this.sql.exec('UPDATE commands SET status=?,error=? WHERE id=?',status,error,c.id);this.audit(c,error||status);if(data!==undefined)this.results.set(c.id,{expiry:Date.now()+60000,data});console.log(JSON.stringify({event:'command_finished',action:c.action,status,latency_ms:Date.now()-c.created}))}
 failPending(code,generation){const rows=this.sql.exec("SELECT * FROM commands WHERE status IN ('dispatched','delivered')").toArray();for(const c of rows)if(!generation||c.generation===generation)this.finish(c,'failed',code)}
 async webSocketMessage(ws,raw){
  const pending=this.messageQueue.then(()=>this.handleMessage(ws,raw));
  // Surface this event's failure, but never let one transient storage/alarm
  // rejection poison every later heartbeat, result and reconnect hello.
  this.messageQueue=pending.catch(()=>{});
  return pending;
 }
 async handleMessage(ws,raw){try{if(typeof raw!=='string'||new TextEncoder().encode(raw).length>65536)throw new Failure('invalid_message');const m=validate('DeviceMessage',JSON.parse(raw));const a=ws.deserializeAttachment();
  if(!a?.authenticated){if(m.type!=='hello'||Date.now()-a.connected>5000)throw new Failure('invalid_message');const token=await this.env.DB.prepare('SELECT tokens.device_id,devices.user_id FROM tokens JOIN devices ON devices.id=tokens.device_id WHERE token_hash=? AND tokens.revoked_at IS NULL AND devices.revoked_at IS NULL AND devices.user_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM deleting WHERE user_id=devices.user_id)').bind(await hash(m.device_token)).first();
   if(!token||token.device_id!==this.did()||this.get('revoked')==='1'||ws.readyState!==1){ws.close(4003,'device_token_revoked');return}
   const generation=id();this.failPending('device_reconnected');for(const prior of this.ctx.getWebSockets())if(prior!==ws)prior.close(4001,'device_reconnected');this.put('generation',generation);this.saveCapabilities(m.capabilities);this.put('heartbeat',Date.now());this.put('last_seen',stamp());this.clearOffline();ws.serializeAttachment({authenticated:true,generation,user_id:token.user_id});ws.send(JSON.stringify(envelope('ready',{device_id:this.did()})));await this.schedule();return;
  }
  if(a.generation!==this.get('generation')||this.get('revoked')==='1'){ws.close(4003,'device_token_revoked');return}
  if(m.type==='heartbeat'){
   const d=await this.env.DB.prepare('SELECT id FROM devices WHERE id=? AND revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM deleting WHERE user_id=devices.user_id)').bind(this.did()).first();if(!d||this.get('revoked')==='1'){await this.revoke();return}this.put('heartbeat',Date.now());this.put('last_seen',stamp());this.saveCapabilities(m.capabilities);
  }else if(m.type==='revoke_self'){
   await this.env.DB.batch([this.env.DB.prepare('UPDATE devices SET revoked_at=?,last_seen=? WHERE id=?').bind(stamp(),this.get('last_seen')||null,this.did()),this.env.DB.prepare('UPDATE tokens SET revoked_at=? WHERE device_id=?').bind(stamp(),this.did()),this.env.DB.prepare('DELETE FROM pairing WHERE device_id=?').bind(this.did())]);await this.revoke();return;
  }else if(m.type==='bye'){ws.close(1000,'bye');this.failPending('device_disconnected',a.generation);this.markOffline(a.generation)}
  else if(m.type==='result'||m.type==='delivered'){
   const c=this.sql.exec('SELECT * FROM commands WHERE id=?',m.command_id).toArray()[0];if(!c||c.generation!==a.generation||!['dispatched','delivered'].includes(c.status))return;if(Date.now()>c.created+15000){this.finish(c,'failed','command_timeout');return}
   if(m.type==='delivered')this.sql.exec("UPDATE commands SET status='delivered' WHERE id=?",c.id);
   else if(m.ok){const data=m.data||{};validate(['open_app','quit_app'].includes(c.action)?'AppActionResult':c.action==='list_apps'?'AppList':c.action==='desktop_observe'?'DesktopObservation':c.action==='get_state'?'State':c.action==='lock_screen'?'LockResult':'ActionResult',data);if(!['get_state','lock_screen','desktop_observe','list_apps','open_app','quit_app'].includes(c.action)&&Object.keys(data).length)throw new Failure('invalid_result');this.finish(c,'succeeded',null,data)}else this.finish(c,'failed',m.error_code);
  }else throw new Failure('invalid_message');await this.schedule();
 }catch{ws.close(4002,'invalid_message');const generation=ws.deserializeAttachment()?.generation;if(generation){this.failPending('device_disconnected',generation);this.markOffline(generation)}await this.schedule()}}
 async webSocketClose(ws){const generation=ws.deserializeAttachment()?.generation;if(generation&&generation===this.get('generation')){this.failPending('device_disconnected',generation);this.markOffline(generation)}await this.schedule()}
 async webSocketError(ws){ws.close(4002,'device_disconnected');await this.webSocketClose(ws)}
 async command(b){try{if(protectedApp(b.action,b.params))throw new Failure('protected_app',403);validate('CommandRequest',{device_id:b.device_id,action:b.action,params:b.params});const d=await this.env.DB.prepare('SELECT id FROM devices WHERE id=? AND user_id=? AND revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM deleting WHERE user_id=devices.user_id)').bind(b.device_id,b.user_id).first();if(!d||this.get('revoked')==='1')throw new Failure('device_not_found',404);if(!this.did())this.put('device_id',b.device_id);
  this.sql.exec('DELETE FROM hits WHERE t<=?',Date.now()-1000);if(this.sql.exec('SELECT COUNT(*) AS n FROM hits').one().n>=10)throw new Failure('rate_limited',429);this.sql.exec('INSERT INTO hits VALUES(?)',Date.now());
  const c={id:id(),user_id:b.user_id,action:b.action,status:'dispatched',error:null,generation:this.get('generation')||'',created:Date.now(),client_id:b.client_id,ip:b.ip};this.sql.exec('INSERT INTO commands VALUES(?,?,?,?,?,?,?,?,?)',c.id,c.user_id,c.action,c.status,c.error,c.generation,c.created,c.client_id,c.ip);
  if(!this.isOnline()){this.finish(c,'failed','device_offline');await this.schedule();throw new Failure('device_offline',409,{device_id:b.device_id,last_seen:this.get('last_seen')||null})}
  const capabilities=this.capabilities();if(!capabilities.stale&&capabilities.actions.some(a=>a.name===b.action&&a.support==='unsupported')){this.finish(c,'failed','action_unsupported');await this.schedule();throw new Failure('action_unsupported',409)}
  this.audit(c,'dispatched');try{this.peers()[0].send(JSON.stringify(envelope('command',{command_id:c.id,action:b.action,params:b.params,expires_at:stamp(c.created+15000)})))}catch{this.finish(c,'failed','device_disconnected')}await this.schedule();return {status:202,body:JSON.stringify({command_id:c.id,status:'dispatched'})};
 }catch(e){const r=failure(e);return {status:r.status,body:await r.text()}}}
 commandStatus(cid,uid,scope=null){const c=this.sql.exec('SELECT * FROM commands WHERE id=? AND user_id=?',cid,uid).toArray()[0];if(!c||(scope&&(!scope.actions.includes(c.action)||scope.client_id!==c.client_id)))return null;if(['dispatched','delivered'].includes(c.status)&&Date.now()>c.created+15000){this.finish(c,'failed','command_timeout');c.status='failed';c.error='command_timeout'}const out={command_id:cid,status:c.status};if(c.status==='failed')out.error={code:c.error,message:c.error.replaceAll('_',' ')};if(c.status==='succeeded'){const r=this.results.get(cid);if(!r||r.expiry<Date.now()){this.results.delete(cid);return {status:410,body:JSON.stringify({error:{code:'result_expired',message:'Command result has expired'}})}}out.result=r.data}return {status:200,body:JSON.stringify(out)}}
 async revoke(){this.put('revoked','1');for(const ws of this.ctx.getWebSockets()){try{ws.send(JSON.stringify(envelope('revoke',{reason:'device_token_revoked'})));ws.close(4003,'device_token_revoked')}catch{}}this.failPending('device_token_revoked');this.clearOffline();await this.schedule()}
 async purge(){await this.revoke();this.sql.exec('DELETE FROM commands');this.sql.exec('DELETE FROM audit');this.sql.exec('DELETE FROM hits');this.sql.exec('DELETE FROM meta');this.put('revoked','1');this.results.clear();await this.ctx.storage.deleteAlarm()}
 async alarm(){const now=Date.now();for(const ws of this.ctx.getWebSockets()){const a=ws.deserializeAttachment();if(!a?.authenticated&&now>a.connected+5000)ws.close(4002,'hello_timeout');else if(a?.authenticated&&now>Number(this.get('heartbeat'))+75000){ws.close(4000,'heartbeat_timeout');this.failPending('device_disconnected',a.generation);this.markOffline(a.generation)}}for(const c of this.sql.exec("SELECT * FROM commands WHERE status IN ('dispatched','delivered')").toArray())if(now>c.created+15000)this.finish(c,'failed','command_timeout');this.sql.exec('DELETE FROM commands WHERE created<?',now-90*86400000);this.sql.exec('DELETE FROM audit WHERE created<?',now-90*86400000);for(const [cid,r]of this.results)if(r.expiry<now)this.results.delete(cid);const notice=this.offlineDeadline();if(notice&&now>=notice)await this.notifyOffline(now);await this.schedule()}
}
