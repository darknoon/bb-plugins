import { defineRpcContract, defineCli, cliCommand, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { boardSchema, snapshotSchema, storedSchema, type Stored, type Board } from './model';
import examples from './examples.json';
import {randomUUID} from 'node:crypto';
import {updateSchema,applyUpdate,versions,type Update} from './updates';
const threadId=z.string().regex(/^thr_[a-z0-9]+$/);
export const rpcContract=defineRpcContract({
 update:{input:updateSchema.extend({threadId}),output:z.unknown()},
 inspect:{input:z.object({threadId}).strict(),output:z.unknown()},
 read:{input:z.object({threadId}).strict(),output:storedSchema.nullable()},
 publish:{input:z.object({threadId,expectedRevision:z.number().int().nonnegative(),board:boardSchema}).strict(),output:storedSchema},
 decide:{input:z.object({threadId,expectedRevision:z.number().int().nonnegative(),snapshotId:z.string(),decisionId:z.string(),optionIndex:z.number().int().nonnegative()}).strict(),output:z.object({sent:z.boolean()})},
 approve:{input:z.object({threadId,expectedRevision:z.number().int().nonnegative(),snapshotId:z.string(),itemId:z.string()}).strict(),output:storedSchema},
 clear:{input:z.object({threadId,expectedRevision:z.number().int().nonnegative()}).strict(),output:z.object({cleared:z.boolean()})},
});
export default function plugin(bb:BbPluginApi){
 let lock=Promise.resolve();
 const serial=<T,>(fn:()=>Promise<T>):Promise<T>=>{const result=lock.then(fn);lock=result.then(()=>{},()=>{});return result};
 const raw=async(id:string)=>(await bb.storage.kv.get<Stored>(`board:${id}`))??null;
 type Approvals=Record<string,true>;
 const approvalKey=(snapshotId:string,item:{id:string,url?:string})=>JSON.stringify([snapshotId,item.id,item.url]);
 const approvals=async(id:string)=>(await bb.storage.kv.get<Approvals>(`approvals:${id}`))??{};
 const epoch=async(id:string)=>(await bb.storage.kv.get<string>(`epoch:${id}`))??'legacy';
 const read=async(id:string)=>{
  const board=await raw(id);if(!board)return null;const approved=await approvals(id);
  for(const s of board.snapshots)for(const item of s.items)if(approved[approvalKey(s.id,item)])item.reviewState='approved';
  return board;
 };
 const inspect=async(id:string)=>{const board=await raw(id);return board?{...await read(id),versions:versions(board,await epoch(id))}:null};
 async function preserveApprovals(id:string,current:Stored|null){
  const approved=await approvals(id);
  for(const s of current?.snapshots??[])for(const item of s.items)if(item.kind==='pr'&&item.reviewState==='approved')approved[approvalKey(s.id,item)]=true;
  await bb.storage.kv.set(`approvals:${id}`,approved);
 }
 async function update(id:string,input:Update){return serial(async()=>{
  const current=await raw(id);if(!current)throw Error('No card; create it with status_card_publish.');
  const result=applyUpdate(current,input,await epoch(id));if(!result.ok)return result;
  const next=storedSchema.parse({...result.board,revision:current.revision+1});
  await preserveApprovals(id,current);await bb.storage.kv.set(`board:${id}`,next);bb.realtime.publish('changed',{threadId:id});
  const all=versions(next,await epoch(id))[input.snapshotId];
  return {ok:true,revision:next.revision,versions:Object.fromEntries((['items','decisions','lanes'] as const).map(k=>[k,Object.fromEntries(input[k].map(e=>[e.id,all[k][e.id]??null]))]))};
 })}
 async function publish(id:string,expected:number,board:Board){return serial(async()=>{
  const current=await read(id);if((current?.revision??0)!==expected)throw new Error('Status card changed; read it again before publishing.');
  const next=storedSchema.parse({...board,revision:expected+1});await preserveApprovals(id,current);if(!current)await bb.storage.kv.set(`epoch:${id}`,randomUUID());await bb.storage.kv.set(`board:${id}`,next);bb.realtime.publish('changed',{threadId:id});return (await read(id))!;
 })}
 async function clear(id:string,expected:number){return serial(async()=>{const current=await read(id);if((current?.revision??0)!==expected)throw new Error('Status card changed; read it again before clearing.');await bb.storage.kv.delete(`board:${id}`);await bb.storage.kv.delete(`approvals:${id}`);bb.realtime.publish('changed',{threadId:id});return {cleared:!!current}})}
 bb.rpc.register(rpcContract,{update:({threadId,...input})=>update(threadId,input),inspect:({threadId})=>serial(()=>inspect(threadId)),decide:({threadId,expectedRevision,snapshotId,decisionId,optionIndex})=>serial(async()=>{
  const current=await read(threadId);if(!current||current.revision!==expectedRevision)throw Error('Card changed; reopen the decision.');
  const decision=current.snapshots.find(s=>s.id===snapshotId)?.decisions.find(d=>d.id===decisionId),option=decision?.options[optionIndex];
  if(!option)throw Error('This choice is no longer available.');
  const key=`choice:${threadId}:${expectedRevision}:${snapshotId}:${decisionId}:${optionIndex}`;
  if(await bb.storage.kv.get(key))return {sent:true};
  await bb.sdk.threads.send({threadId,mode:'auto',input:[{type:'text',text:option.prompt,mentions:[]}]});
  await bb.storage.kv.set(key,true);return {sent:true};
 }),approve:({threadId,expectedRevision,snapshotId,itemId})=>serial(async()=>{
  const current=await read(threadId);if(!current||current.revision!==expectedRevision)throw Error('Card changed; try again.');
  const snapshot=current.snapshots.find(s=>s.id===snapshotId),item=snapshot?.items.find(i=>i.id===itemId);
  if(!item||item.kind!=='pr'||item.prState!=='open')throw Error('This PR is no longer open.');
  if(item.reviewState==='approved')return current;
  await bb.sdk.threads.send({threadId,mode:'auto',input:[{type:'text',text:`Approve ${item.url?.match(/\/pull\/(\d+)/)?.[1] ? '#'+item.url.match(/\/pull\/(\d+)/)![1] : item.title} for merge.`,mentions:[]}]});
  const approved=await approvals(threadId);approved[approvalKey(snapshotId,item)]=true;await bb.storage.kv.set(`approvals:${threadId}`,approved);bb.realtime.publish('changed',{threadId});return (await read(threadId))!;
 }),read:({threadId})=>read(threadId),publish:({threadId,expectedRevision,board})=>publish(threadId,expectedRevision,board),clear:({threadId,expectedRevision})=>clear(threadId,expectedRevision)});
 bb.agents.registerTool({name:'status_card_read',description:'Read this thread’s card and entry versions for status_card_update.',parameters:z.object({}).strict(),execute:async(_,ctx)=>JSON.stringify(await serial(()=>inspect(ctx.threadId)))});
 bb.agents.registerTool({name:'status_card_update',description:'Update only changed entries. Use their versions from read; null creates. Null value removes. Conflicts return current entries; no edits applied. Approvals are preserved.',parameters:updateSchema,execute:async(input,ctx)=>JSON.stringify(await update(ctx.threadId,input))});
 bb.agents.registerTool({name:'status_card_publish',description:'Create a card (revision 0), or explicitly replace it. For routine edits use status_card_update; full replacement requires the current revision.',parameters:z.object({expectedRevision:z.number().int().nonnegative(),snapshot:snapshotSchema}).strict(),execute:async({expectedRevision,snapshot},ctx)=>{const result=await publish(ctx.threadId,expectedRevision,{snapshots:[snapshot]});return JSON.stringify({revision:result.revision,items:snapshot.items.length,decisions:snapshot.decisions.length})}});
 bb.agents.registerTool({name:'status_card_clear',description:'Remove this thread’s pinned status card only when no useful work remains or the user asks to hide it.',parameters:z.object({expectedRevision:z.number().int().nonnegative()}).strict(),execute:async({expectedRevision},ctx)=>JSON.stringify(await clear(ctx.threadId,expectedRevision))});
 bb.cli.register(defineCli({name:'status-card',summary:'Pin evidence-backed work status above the composer',commands:{
  show:cliCommand({summary:'Read the current thread card',options:{json:{type:'boolean',description:'Print JSON'}},async run(_,ctx){if(!ctx.threadId)throw Error('Run from a BB thread');return {exitCode:0,stdout:JSON.stringify(await serial(()=>inspect(ctx.threadId!)))}}}),
  examples:cliCommand({summary:'Install five sourced Nov 10–11 historical snapshots in this thread for design review',options:{json:{type:'boolean',description:'Print JSON'}},async run(_,ctx){if(!ctx.threadId)throw Error('Run from a BB thread');const current=await read(ctx.threadId);const result=await publish(ctx.threadId,current?.revision??0,boardSchema.parse({snapshots:examples}));return {exitCode:0,stdout:JSON.stringify({threadId:ctx.threadId,revision:result.revision,snapshots:result.snapshots.map(s=>({id:s.id,asOf:s.asOf}))})}}}),
  hide:cliCommand({summary:'Hide the current thread card',options:{json:{type:'boolean',description:'Print JSON'}},async run(_,ctx){if(!ctx.threadId)throw Error('Run from a BB thread');const current=await read(ctx.threadId);return {exitCode:0,stdout:JSON.stringify(await clear(ctx.threadId,current?.revision??0))}}}),
 }}));
}
