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
  const next=await harness.behavior.callRpc('approve',args);expect(next).toMatchObject({revision:2});expect(send).toHaveBeenCalledWith(expect.objectContaining({threadId}));
  expect(send.mock.calls[0][0].input[0].text).toBe('Approve #467 for merge.');
  await harness.behavior.callRpc('approve',{...args,expectedRevision:2});expect(send).toHaveBeenCalledOnce();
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
