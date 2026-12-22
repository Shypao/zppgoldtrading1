import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';import vm from 'node:vm';

test('a delayed Undo lookup cannot replace the Undo for a newer Pool or Split',async()=>{
 const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
 let finish;const pending=new Promise(resolve=>{finish=resolve;});const button={};
 const context=vm.createContext({console,location:{protocol:'https:'},document:{getElementById:()=>button},fetch:async()=>{await pending;return {ok:true,json:async()=>({undo:{id:'older',kind:'pool'}})};}});
 vm.runInContext(source+"\ncurrentUser={id:'admin',role:'admin'};globalThis.api={load:loadInventoryPoolUndo,accept:acceptInventoryPoolUndo,state:()=>inventoryPoolUndo};",context);
 const lookup=context.api.load();
 context.api.accept({id:'latest',kind:'split'});finish();await lookup;
 assert.equal(context.api.state().id,'latest');assert.equal(button.textContent,'Undo last Split');assert.equal(button.disabled,false);
});
