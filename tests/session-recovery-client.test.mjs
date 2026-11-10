import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

async function app(responses,existingUser=null){
 const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
 const elements=new Map();
 const element=id=>{if(!elements.has(id)){
  const classes=new Set(id==='appShell'&&!existingUser||id==='loginForm'?['is-hidden']:[]);
  elements.set(id,{textContent:'',hidden:false,classList:{add:c=>classes.add(c),remove:c=>classes.delete(c),contains:c=>classes.has(c)}});
 }return elements.get(id);};
 let calls=0;
 const context=vm.createContext({console:{error(){}},setTimeout:fn=>fn(),fetch:async()=>{
  const response=responses[Math.min(calls++,responses.length-1)];
  if(response instanceof Error)throw response;return response;
 }});
 vm.runInContext(source,context);
 context.document={getElementById:element};
 context.existingUser=existingUser;
 vm.runInContext('currentUser=existingUser; acceptServerLedger=async()=>{}; showApp=()=>{document.getElementById("loginScreen").classList.add("is-hidden");document.getElementById("appShell").classList.remove("is-hidden");}; toast=()=>{};',context);
 return {context,element,get calls(){return calls;},run:()=>vm.runInContext('initializeAuth()',context),user:()=>vm.runInContext('currentUser',context)};
}
const success={ok:true,status:200,json:async()=>({authenticated:true,user:{id:'staff',role:'staff',displayName:'Staff'},state:{pricing:{}}})};
test('session startup recovers from tablet connection failures without requiring another login',async()=>{
 const client=await app([new TypeError('Failed to fetch'),{ok:false,status:503},success]);
 await client.run();
 assert.equal(client.calls,3);
 assert.equal(client.user().id,'staff');
 assert.equal(client.element('appShell').classList.contains('is-hidden'),false);
});
test('failed session checks preserve a signed-in user instead of treating a connection outage as logout',async()=>{
 const user={id:'staff',role:'staff'};
 const client=await app([new TypeError('Failed to fetch')],user);
 await client.run();
 assert.equal(client.user(),user);
 assert.equal(client.element('appShell').classList.contains('is-hidden'),false);
});
test('startup outage offers a session retry instead of an unverified sign-in screen',async()=>{
 const client=await app([{ok:false,status:502}]);
 await client.run();
 assert.equal(client.element('loginForm').classList.contains('is-hidden'),true);
 assert.equal(client.element('sessionRetry').hidden,false);
 assert.match(client.element('sessionStatus').textContent,/connection|connect/i);
});
test('confirmed missing session still requires sign-in',async()=>{
 const client=await app([{ok:true,status:200,json:async()=>({authenticated:false})}],{id:'staff'});
 await client.run();
 assert.equal(client.user(),null);
 assert.equal(client.element('loginForm').classList.contains('is-hidden'),false);
 assert.equal(client.element('appShell').classList.contains('is-hidden'),true);
});
