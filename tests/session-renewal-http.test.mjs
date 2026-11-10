import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,copyFile,symlink,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import test from 'node:test';

test('active API use renews a valid aging session without reviving expired or forged sessions',async()=>{
 const dir=await realpath(await mkdtemp(path.join(tmpdir(),'zp-session-http-')));
 const secret='isolated-session-renewal-test';
 let child,serverLog='';
 try{
  await mkdir(path.join(dir,'src'));await mkdir(path.join(dir,'public'));
  await copyFile(new URL('../src/server.ts',import.meta.url),path.join(dir,'src/server.ts'));
  await symlink(new URL('../node_modules',import.meta.url).pathname,path.join(dir,'node_modules'),'dir');
  const reservation=net.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  child=spawn(process.execPath,['--experimental-strip-types',path.join(dir,'src/server.ts')],{env:{...process.env,ZPP_UPSTREAM_URL:'',TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',VERCEL:'',ZPP_PORT:String(port),ZPP_ADMIN_PASSWORD:'Testing-session-admin',ZPP_SESSION_SECRET:secret},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',chunk=>{serverLog+=chunk;});child.stderr.on('data',chunk=>{serverLog+=chunk;});
  const base='http://127.0.0.1:'+port;
  let ready=false;
  for(let i=0;i<100;i++){try{if((await fetch(base+'/api/health')).ok){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,40));}
  assert.ok(ready,'isolated test server starts: '+serverLog);
  const login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password:'Testing-session-admin'})});
  assert.equal(login.status,200);const {user}=await login.json();
  const cookieFor=expiresAt=>{const payload=Buffer.from(JSON.stringify({userId:user.id,expiresAt})).toString('base64url');return 'zpp_session='+payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url');};
  const agingCookie=cookieFor(Date.now()+60000);
  let renewedCookie;
  for(const route of ['/api/session','/api/state','/api/cashflow']){
   const response=await fetch(base+route,{headers:{Cookie:agingCookie}});
   assert.equal(response.status,200);
   const cookie=response.headers.get('set-cookie');
   assert.ok(cookie,route+' renews the active session');
   assert.match(cookie,/HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200/);
   renewedCookie=cookie.split(';')[0];
   const token=cookie.split(';')[0].split('=')[1];
   const session=JSON.parse(Buffer.from(token.split('.')[0],'base64url').toString());
   assert.equal(session.userId,user.id);
   assert.ok(session.expiresAt>Date.now()+11*3600000,'renewed session lasts another working period');
   const valid=await fetch(base+'/api/session',{headers:{Cookie:cookie.split(';')[0]}});
   assert.equal((await valid.json()).authenticated,true);
  }
  for(const cookie of [cookieFor(Date.now()-1000),agingCookie+'tampered','']){
   const response=await fetch(base+'/api/state',{headers:{Cookie:cookie}});
   assert.equal(response.status,401);assert.equal(response.headers.get('set-cookie'),null);
  }
  const logout=await fetch(base+'/api/logout',{method:'POST',headers:{Cookie:agingCookie}});
  assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
  // A pending response can deliver this already-issued renewal after logout.
  for(const cookie of [agingCookie,renewedCookie]){
   const response=await fetch(base+'/api/session',{headers:{Cookie:cookie}});
   assert.equal((await response.json()).authenticated,false,'logout revokes original and renewed copies');
   assert.equal(response.headers.get('set-cookie'),null);
  }
  const nextLogin=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password:'Testing-session-admin'})});
  const nextCookie=nextLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await fetch(base+'/api/session',{headers:{Cookie:nextCookie}})).json()).authenticated,true,'a fresh login starts an independent session');
 }finally{
  if(child){child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve);});}
  await rm(dir,{recursive:true,force:true});
 }
});
