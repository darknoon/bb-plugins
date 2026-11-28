import {createHash} from 'node:crypto';
import {z} from 'zod';
import {itemSchema,decisionSchema,snapshotSchema,type Stored} from './model';
const change=<T extends z.ZodType>(value:T)=>z.object({id:z.string().min(1).max(80),expectedVersion:z.string().nullable(),value:value.nullable()}).strict();
export const updateSchema=z.object({snapshotId:z.string(),items:z.array(change(itemSchema)).max(80).default([]),decisions:z.array(change(decisionSchema)).max(16).default([]),lanes:z.array(change(snapshotSchema.shape.lanes.element)).max(8).default([])}).strict();
export type Update=z.infer<typeof updateSchema>;
export const collections=['items','decisions','lanes'] as const;
export function version(value:unknown,epoch:string){return createHash('sha256').update(epoch+JSON.stringify(value)).digest('hex').slice(0,24)}
export function versions(board:Stored,epoch:string){return Object.fromEntries(board.snapshots.map(s=>[s.id,Object.fromEntries(collections.map(k=>[k,Object.fromEntries(s[k].map(v=>[v.id,version(v,epoch)]))]))]))}
export function applyUpdate(board:Stored,input:Update,epoch:string){
 const next=structuredClone(board),snapshot=next.snapshots.find(s=>s.id===input.snapshotId);
 if(!snapshot)throw Error('Snapshot no longer exists; read the card.');
 const conflicts=[];
 for(const kind of collections){
  const seen=new Set<string>();
  for(const edit of input[kind]){
   if(seen.has(edit.id))throw Error(`Duplicate edit: ${kind}/${edit.id}`);seen.add(edit.id);
   if(edit.value&&edit.value.id!==edit.id)throw Error('Edit ID must match value ID.');
   const current=snapshot[kind].find(v=>v.id===edit.id)??null,currentVersion=current?version(current,epoch):null;
   if(currentVersion!==edit.expectedVersion)conflicts.push({kind,id:edit.id,current,version:currentVersion});
  }
 }
 if(conflicts.length)return {ok:false as const,conflicts};
 for(const kind of collections){
  // Each collection was validated against its own schema at the RPC boundary.
  const list=snapshot[kind] as Array<{id:string}>;
  for(const edit of input[kind]){const i=list.findIndex(v=>v.id===edit.id);if(edit.value){if(i<0)list.push(edit.value);else list[i]=edit.value}else if(i>=0)list.splice(i,1)}
 }
 // Keep historical time unless newer supplied evidence requires advancing it.
 snapshot.asOf=[snapshot.asOf,...snapshot.items.map(i=>i.evidence.at),...snapshot.decisions.map(d=>d.evidence.at)].reduce((a,b)=>Date.parse(a)>=Date.parse(b)?a:b);
 return {ok:true as const,board:next};
}
