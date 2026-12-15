import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function harness(){
 const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
 const requests=[];
 const context=vm.createContext({console:{error(){}},clearTimeout(){},document:{getElementById:()=>null},
  fetch:(_url,options={})=>_url==='/api/logout'?Promise.resolve({ok:true}):new Promise(resolve=>requests.push({method:options.method||'GET',body:options.body&&JSON.parse(options.body),resolve:(payload={savedDate:'2026-12-15'})=>resolve({ok:true,json:async()=>payload})}))});
 vm.runInContext(source+`\nseedEmptyLedger();ensureShape();currentUser={id:'user-a',role:'staff'};purchaseBatch=[{id:'line-a',remarks:'first'}];
 globalThis.api={logout:signOut,loginAsB(){currentUser={id:'user-b',role:'staff'};},save:saveBuyingDraft,load:loadBuyingDraft,reset(){purchaseBatch=[];buyingDraftForm={};buyingDraftLoaded=false;currentTab='dashboard';},setLocal(){purchaseBatch=[{id:'new-local',remarks:'new'}];},items(){return purchaseBatch;},clear(){purchaseBatch=[];return clearBuyingDraft();},remark(value){purchaseBatch[0].remarks=value;},busy(value){purchaseCommitBusy=value;},flags(){return {loaded:buyingDraftLoaded,loading:buyingDraftLoading};},savedDate(){return buyingDraftSavedDate;}};`,context);
 return {api:context.api,requests};
}
test('draft deletion waits for an outstanding save so a completed purchase cannot reappear',async()=>{
 const {api,requests}=await harness();
 const saving=api.save();await tick();assert.equal(requests[0].method,'PUT');
 const clearing=api.clear();await tick();assert.equal(requests.length,1,'DELETE must not overtake older PUT');
 requests[0].resolve();await saving;await tick();assert.equal(requests[1].method,'DELETE');
 requests[1].resolve();await clearing;assert.equal(api.savedDate(),'','old save cannot restore cleared draft metadata');
});
test('rapid draft changes coalesce queued writes to the latest snapshot',async()=>{
 const {api,requests}=await harness();
 const first=api.save();await tick();
 const pending=[];
 for(let i=0;i<10;i++){api.remark('latest-'+i);pending.push(api.save());}
 await tick();assert.equal(requests.length,1,'one in-flight draft mutation at a time');
 requests[0].resolve();await first;await tick();
 assert.equal(requests.length,2);assert.equal(requests[1].body.items[0].remarks,'latest-9');
 requests[1].resolve();await Promise.all(pending);
});
test('draft autosaves stay out of the purchase confirmation path',async()=>{
 const {api,requests}=await harness();api.busy(true);await api.save();await tick();assert.equal(requests.length,0);
});

test('an older draft load cannot overwrite items entered while the load was in flight',async()=>{
 const {api,requests}=await harness();api.reset();const loading=api.load();await tick();
 api.setLocal();const saving=api.save();await tick();
 requests[0].resolve({items:[{id:'old-remote'}],form:{},savedDate:'2026-12-15'});await loading;
 assert.equal(api.items()[0].id,'new-local');requests[1].resolve();await saving;
});

test('pending draft mutations cannot run under a different account after sign-out',async()=>{
 const {api,requests}=await harness();const saving=api.save();await tick();
 const clearing=api.clear();await api.logout();api.loginAsB();
 requests[0].resolve();await saving;await tick();
 assert.equal(requests.length,1,'old account DELETE must not use the new account session');await clearing;
});

test('an old session load cannot mark another user draft loaded or clear its loading flag',async()=>{
 const {api,requests}=await harness();api.reset();const oldLoad=api.load();await tick();
 await api.logout();api.loginAsB();const newLoad=api.load();await tick();assert.equal(requests.length,2);
 requests[0].resolve({items:[{id:'account-a'}],form:{}});await oldLoad;
 assert.equal(api.flags().loaded,false);assert.equal(api.flags().loading,true);
 requests[1].resolve({items:[{id:'account-b'}],form:{}});await newLoad;
 assert.equal(api.items()[0].id,'account-b');assert.equal(api.flags().loaded,true);
});
