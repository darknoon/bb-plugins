import {it,expect,vi} from 'vitest';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import plugin from './server';
import examples from './examples.json';
it('persists per-thread cards, broadcasts updates, rejects stale writers and isolates threads',async()=>{
 const {bb,harness}=createFakePluginHost({pluginId:'status-card'});plugin(bb);
 try{
  const board={snapshots:examples};const a='thr_abc123',b='thr_def456';
  expect(await harness.behavior.callRpc('read',{threadId:a})).toBeNull();
  const first=await harness.behavior.callRpc('publish',{threadId:a,expectedRevision:0,board});expect(first).toMatchObject({revision:1});
  expect(await harness.behavior.callRpc('read',{threadId:b})).toBeNull();
  await expect(harness.behavior.callRpc('publish',{threadId:a,expectedRevision:0,board})).rejects.toThrow(/changed/);
  expect(await harness.behavior.callRpc('read',{threadId:a})).toMatchObject({revision:1});
  await expect(harness.behavior.callRpc('clear',{threadId:a,expectedRevision:0})).rejects.toThrow(/changed/);
  await harness.behavior.callRpc('clear',{threadId:a,expectedRevision:1});expect(await harness.behavior.callRpc('read',{threadId:a})).toBeNull();
 }finally{await harness.lifecycle.dispose()}
});

it('approval posts to the current chat, persists once and never targets the owner chat',async()=>{
 const {bb,harness}=createFakePluginHost({pluginId:'status-card'});const send=vi.fn().mockResolvedValue({});harness.sdk.stub('threads.send',send);plugin(bb);
 try{
  const threadId='thr_abc123';await harness.behavior.callRpc('publish',{threadId,expectedRevision:0,board:{snapshots:examples}});
  const args={threadId,expectedRevision:1,snapshotId:'outage',itemId:'trainer-pr-467'};
  const next=await harness.behavior.callRpc('approve',args);expect(next).toMatchObject({revision:1});expect(send).toHaveBeenCalledWith(expect.objectContaining({threadId}));
  expect(send.mock.calls[0][0].input[0].text).toBe('Approve #467 for merge.');
  await harness.behavior.callRpc('approve',{...args,expectedRevision:1});expect(send).toHaveBeenCalledOnce();
 }finally{await harness.lifecycle.dispose()}
});
it('decision choices send only to the card thread and deduplicate repeated clicks',async()=>{
 const {bb,harness}=createFakePluginHost({pluginId:'status-card'});const send=vi.fn().mockResolvedValue({});harness.sdk.stub('threads.send',send);plugin(bb);
 try{
  const threadId='thr_abc123',snapshot=examples.find(s=>s.decisions.length)!;
  await harness.behavior.callRpc('publish',{threadId,expectedRevision:0,board:{snapshots:[snapshot]}});
  const args={threadId,expectedRevision:1,snapshotId:snapshot.id,decisionId:snapshot.decisions[0].id,optionIndex:0};
  await harness.behavior.callRpc('decide',args);await harness.behavior.callRpc('decide',args);
  expect(send).toHaveBeenCalledOnce();expect(send.mock.calls[0][0]).toMatchObject({threadId,input:[{text:snapshot.decisions[0].options[0].prompt}]});
  expect(harness.sdk.callsTo('threads.create')).toHaveLength(0);
 }finally{await harness.lifecycle.dispose()}
});

it('updates unrelated entries from one read, preserves approvals and reports same-entry conflicts atomically',async()=>{
 const {bb,harness}=createFakePluginHost({pluginId:'status-card'});harness.sdk.stub('threads.send',vi.fn().mockResolvedValue({}));plugin(bb);
 const threadId='thr_abc123',snapshot=examples.find(s=>s.id==='outage')!;
 const call=(method:string,args:object)=>harness.behavior.callRpc(method,{threadId,...args}) as Promise<any>;
 try{
  await call('publish',{expectedRevision:0,board:{snapshots:[snapshot]}});
  const read=await call('inspect',{}),a=snapshot.items.find(i=>i.id==='trainer-pr-467')!,b=snapshot.items.find(i=>i.id!==a.id)!;
  const edit=(item:typeof a,activity:string)=>({id:item.id,expectedVersion:read.versions.outage.items[item.id],value:{...item,activity}});
  await call('approve',{expectedRevision:1,snapshotId:'outage',itemId:a.id});
  const first=await call('update',{snapshotId:'outage',items:[edit(a,'Resolving conflicts')]});expect(first.ok).toBe(true);
  expect((await call('read',{})).snapshots[0].items.find((i:any)=>i.id===a.id)).toMatchObject({reviewState:'approved',activity:'Resolving conflicts'});
  expect((await call('update',{snapshotId:'outage',items:[edit(b,'Checking deployment')]})).ok).toBe(true);
  const conflict=await call('update',{snapshotId:'outage',items:[edit(a,'Stale activity'),{id:'new-task',expectedVersion:null,value:{...b,id:'new-task'}}]});
  expect(conflict).toMatchObject({ok:false,conflicts:[{id:a.id,version:first.versions.items[a.id],current:{activity:'Resolving conflicts'}}]});
  expect((await call('read',{})).snapshots[0].items.some((i:any)=>i.id==='new-task')).toBe(false);
  // Full replacement from an older approval view also cannot erase human approval.
  const latest=await call('read',{});await call('publish',{expectedRevision:latest.revision,board:{snapshots:[snapshot]}});
  expect((await call('read',{})).snapshots[0].items.find((i:any)=>i.id===a.id).reviewState).toBe('approved');
 }finally{await harness.lifecycle.dispose()}
});

it('validates whole batches, updates decisions and lanes, removes entries and invalidates versions after card recreation',async()=>{
 const {bb,harness}=createFakePluginHost({pluginId:'status-card'});plugin(bb);
 const threadId='thr_abc123',snapshot=examples.find(s=>s.decisions.length)!;
 const call=(method:string,args:object)=>harness.behavior.callRpc(method,{threadId,...args}) as Promise<any>;
 try{
  await call('publish',{expectedRevision:0,board:{snapshots:[snapshot]}});
  const read=await call('inspect',{}),item=snapshot.items[0],decision=snapshot.decisions[0],lane=snapshot.lanes[0],v=read.versions[snapshot.id];
  await expect(call('update',{snapshotId:snapshot.id,items:[{id:item.id,expectedVersion:v.items[item.id],value:{...item,lane:'missing'}}]})).rejects.toThrow(/Unknown lane/);
  expect((await call('read',{})).revision).toBe(1);
  const result=await call('update',{snapshotId:snapshot.id,items:[{id:item.id,expectedVersion:v.items[item.id],value:null}],decisions:[{id:decision.id,expectedVersion:v.decisions[decision.id],value:{...decision,context:'Updated context'}}],lanes:[{id:lane.id,expectedVersion:v.lanes[lane.id],value:{...lane,name:'Updated'}}]});
  expect(result).toMatchObject({ok:true,versions:{items:{[item.id]:null}}});
  const updated=await call('read',{});expect(updated.snapshots[0].items.some((i:any)=>i.id===item.id)).toBe(false);expect(updated.snapshots[0].decisions[0].context).toBe('Updated context');expect(updated.snapshots[0].lanes[0].name).toBe('Updated');
  await call('clear',{expectedRevision:updated.revision});await call('publish',{expectedRevision:0,board:{snapshots:[snapshot]}});
  expect((await call('update',{snapshotId:snapshot.id,items:[{id:item.id,expectedVersion:v.items[item.id],value:null}]})).ok).toBe(false);
 }finally{await harness.lifecycle.dispose()}
});

it('migrates existing approved cards without changing content on read',async()=>{
 const {bb,harness}=createFakePluginHost({pluginId:'status-card'});plugin(bb);
 try{
  const threadId='thr_abc123',snapshot=structuredClone(examples.find(s=>s.id==='outage')!),item=snapshot.items.find(i=>i.id==='trainer-pr-467')!;
  Object.assign(item,{reviewState:'approved'});
  await bb.storage.kv.set(`board:${threadId}`,{revision:7,snapshots:[snapshot]});
  const read=await harness.behavior.callRpc('inspect',{threadId}) as any;
  await harness.behavior.callRpc('update',{threadId,snapshotId:snapshot.id,items:[{id:item.id,expectedVersion:read.versions.outage.items[item.id],value:{...item,reviewState:'pending',activity:'Merging'}}]});
  const after=await harness.behavior.callRpc('read',{threadId}) as any;
  expect(after.snapshots[0].items.find((i:any)=>i.id===item.id)).toMatchObject({reviewState:'approved',activity:'Merging'});
 }finally{await harness.lifecycle.dispose()}
});
