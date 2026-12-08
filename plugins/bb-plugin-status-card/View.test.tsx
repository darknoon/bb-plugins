// @vitest-environment jsdom
import { afterEach,it,expect,vi } from 'vitest';
import { cleanup,fireEvent,render,screen } from '@testing-library/react';
import { StatusView } from './View';
import { boardSchema } from './model';
import examples from './examples.json';
const board={...boardSchema.parse({snapshots:examples}),revision:1};
afterEach(()=>{cleanup();localStorage.clear()});
function mount(){const onAction=vi.fn();const result=render(<StatusView designControls board={board} storageKey="test" onAction={onAction} onThread={()=>{}}/>);return {...result,onAction}}
it('shows distinct agent ownership and numeric attention, without pretending tasks are agents',()=>{
 mount();expect(screen.queryByText(/working \/.*agents/)).toBeNull();fireEvent.click(screen.getByText('By agent'));expect(screen.getByRole('tabpanel').children).toHaveLength(2);
 fireEvent.change(screen.getByRole('combobox'),{target:{value:'outage'}});const judge=screen.getByRole('tab',{name:/Judge:/});expect(judge.textContent).toContain('2');fireEvent.click(judge);expect(screen.getByRole('button',{name:'Approve'})).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Details'}));expect(screen.getByRole('button',{name:'More info'})).toBeTruthy();expect(screen.queryByText('Wait')).toBeNull();
});
it('standalone historical actions simulate; live fallback drafts a merge request',()=>{
 const {onAction,rerender}=mount();fireEvent.change(screen.getByRole('combobox'),{target:{value:'outage'}});fireEvent.click(screen.getByRole('tab',{name:/Judge:/}));fireEvent.click(screen.getByRole('button',{name:'Approve'}));expect(onAction).not.toHaveBeenCalled();expect(screen.getByText(/Preview choice: Approve/)).toBeTruthy();
 const live={...board,snapshots:[{...board.snapshots[4],mode:'live' as const}]};rerender(<StatusView designControls board={live} storageKey="test" onAction={onAction} onThread={()=>{}}/>);fireEvent.click(screen.getByRole('button',{name:'Approve'}));expect(onAction).toHaveBeenCalledOnce();expect(screen.getByText('#459 · Recalibration usage')).toBeTruthy();
});
it('persists internal layout and sample without exposing evidence controls',()=>{
 const view=mount();fireEvent.change(screen.getByRole('combobox'),{target:{value:'outage'}});fireEvent.click(screen.getByText('By agent'));view.unmount();mount();expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('outage');expect(screen.getByRole('button',{name:'By agent'}).getAttribute('aria-pressed')).toBe('true');
 expect(screen.queryByText(/History ·/)).toBeNull();
});

it('task progress uses an outlined status marker and a named chat pill targets the owning agent',()=>{
 const onThread=vi.fn();render(<StatusView board={board} storageKey="task-test" onAction={()=>{}} onThread={onThread}/>);
 expect(screen.getByRole('img',{name:'Work in progress'})).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'Trainer'}));expect(onThread).toHaveBeenCalledWith('thr_zjdtb9ci9b');
});

it('run items align with tasks and View opens their platform page; completion has a check',()=>{
 const current={...board,snapshots:[board.snapshots[3]]};render(<StatusView board={current} storageKey="run-test" onAction={()=>{}} onThread={()=>{}}/>);
 fireEvent.click(screen.getByRole('tab',{name:/Trainer:/}));
 expect(screen.getByRole('link',{name:'View'}).getAttribute('href')).toBe('https://data.fieldwork.software/manage/training/rl_b0c32366');
 expect(screen.getByRole('img',{name:'done'}).textContent).toBe('✓');
});
it('Spend keeps the total in its tab, shows the sourced breakdown and links Run Two without task rings',()=>{
 const current={...board,snapshots:[board.snapshots[4]]};render(<StatusView board={current} storageKey="spend-test" onAction={()=>{}} onThread={()=>{}}/>);
 const tab=screen.getByRole('tab',{name:/Spend:/});expect(tab.textContent).toBe('Spend$679.93');expect(tab.querySelector('.sc-status')).toBeNull();fireEvent.click(tab);
 expect(screen.getByText('Tinker')).toBeTruthy();expect(screen.getByText('$428.09')).toBeTruthy();expect(screen.getByText('$251.83')).toBeTruthy();expect(screen.getByText('final')).toBeTruthy();expect(screen.getByRole('link',{name:'View'}).getAttribute('href')).toContain('/training/rl_b0c32366');expect(screen.getByRole('tabpanel').querySelector('.sc-task-dot')).toBeNull();
});

it('decisions share the normal list and context replaces its fixed work area',()=>{
 const {container}=mount();fireEvent.change(screen.getByRole('combobox'),{target:{value:'outage'}});fireEvent.click(screen.getByRole('tab',{name:/Judge:/}));
 const work=screen.getByRole('tabpanel');expect(work.querySelector('.sc-decision-row')).toBeTruthy();expect(container.querySelector('.sc-card > .sc-decision')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Details'}));expect(screen.getByText(/About a dozen manual stages/)).toBeTruthy();expect(screen.getByRole('button',{name:'More info'})).toBeTruthy();expect(screen.getByRole('tabpanel')).toBe(work);
 fireEvent.click(screen.getByRole('button',{name:'Back'}));expect(screen.getByRole('button',{name:'Approve'})).toBeTruthy();
});

it('PR status occupies the leading position with no extra CI mark near Merge',()=>{
 render(<StatusView board={{...board,snapshots:[board.snapshots[4]]}} storageKey="pr-test" onAction={()=>{}} onThread={()=>{}}/>);
 fireEvent.click(screen.getByRole('tab',{name:/Platform:/}));
 const rows=screen.getByRole('tabpanel').querySelectorAll('.sc-row');
 for(const row of Array.from(rows)){expect(row.firstElementChild?.classList.contains('sc-task-dot')).toBe(true);expect(row.querySelector('.sc-ci')).toBeNull()}
});
it('delegates Details to the native panel without replacing card rows',()=>{
 const onDetails=vi.fn();render(<StatusView board={{...board,snapshots:[board.snapshots[4]]}} storageKey="panel-test" onAction={()=>{}} onThread={()=>{}} onDetails={onDetails}/>);
 fireEvent.click(screen.getByRole('tab',{name:/Judge:/}));fireEvent.click(screen.getByRole('button',{name:'Details'}));
 expect(onDetails).toHaveBeenCalledOnce();expect(screen.getByRole('button',{name:'Approve'})).toBeTruthy();expect(screen.queryByRole('button',{name:'Back'})).toBeNull();
});
it('offers one Approve action for PRs and hides it once approved',()=>{
 const snapshot={...board.snapshots[4],mode:'live' as const,items:board.snapshots[4].items.filter(i=>i.id==='trainer-pr-467').map(i=>({...i,reviewState:'pending' as const}))};
 const onAction=vi.fn();const props={board:{revision:1,snapshots:[snapshot]},storageKey:'approve-test',onAction,onThread:()=>{}};
 const {rerender}=render(<StatusView {...props}/>);fireEvent.click(screen.getByRole('button',{name:'Approve'}));expect(onAction).toHaveBeenCalledWith('Approve #467 for merge.');expect(screen.getByRole('button',{name:'Approve'})).toBeTruthy();expect(screen.queryByRole('button',{name:'Merge'})).toBeNull();
 rerender(<StatusView {...props} board={{revision:2,snapshots:[{...snapshot,items:snapshot.items.map(i=>({...i,reviewState:'approved' as const}))}]}}/>);expect(screen.queryByRole('button',{name:'Approve'})).toBeNull();
});
it('collapses to lanes and remembers the choice without losing the selected lane',()=>{
 const props={board,storageKey:'collapse-test',onAction:()=>{},onThread:()=>{}};
 const view=render(<StatusView {...props}/>);fireEvent.click(screen.getByRole('tab',{name:/Judge:/}));fireEvent.click(screen.getByRole('button',{name:'Collapse status card'}));
 expect(screen.queryByRole('tabpanel')).toBeNull();expect(screen.getByRole('tab',{name:/Judge:/}).getAttribute('aria-selected')).toBe('true');view.unmount();
 render(<StatusView {...props}/>);expect(screen.queryByRole('tabpanel')).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Expand status card'}));expect(screen.getByRole('tabpanel').getAttribute('aria-label')).toBe('Judge');
});

it('merged PRs have a check unless deployment is explicitly pending',()=>{
 const source=board.snapshots[4];const pr=source.items.find(i=>i.kind==='pr')!;
 const item={...pr,state:'done' as const,prState:'merged' as const,ci:undefined,deployment:undefined,action:undefined};
 const props={board:{revision:1,snapshots:[{...source,items:[item],decisions:[]}]},storageKey:'merged-test',onAction:()=>{},onThread:()=>{}};
 const {container,rerender}=render(<StatusView {...props}/>);fireEvent.click(screen.getByRole('tab',{name:/Platform:/}));expect(container.querySelector('.sc-task-dot')?.textContent).toBe('✓');
 rerender(<StatusView {...props} board={{revision:2,snapshots:[{...source,items:[{...item,deployment:'queued'}],decisions:[]}]}}/>);expect(container.querySelector('.sc-task-dot')?.textContent).toBe('');
});
it('renders every item in a lane so overflow stays reachable',()=>{
 const source=board.snapshots[4],base=source.items.find(i=>i.kind==='pr')!;
 const items=Array.from({length:7},(_,n)=>({...base,id:`overflow-${n}`,title:`Work ${n+1}`}));
 render(<StatusView board={{revision:1,snapshots:[{...source,items,decisions:[]}]}} storageKey="overflow-test" onAction={()=>{}} onThread={()=>{}}/>);
 fireEvent.click(screen.getByRole('tab',{name:/Platform:/}));expect(screen.getByRole('tabpanel').querySelectorAll('.sc-row')).toHaveLength(7);expect(screen.getByText('Work 7')).toBeTruthy();
});

it.each(['blocked','ci','deployment'] as const)('shows %s failure only on the affected row, never on the lane header',failure=>{
 const source=board.snapshots[4],pr=source.items.find(i=>i.kind==='pr')!;
 const item={...pr,lane:'trainer',activity:'',state:failure==='blocked'?'blocked' as const:'review' as const,ci:failure==='ci'?'failed' as const:undefined,deployment:failure==='deployment'?'failed' as const:undefined};
 const run={...item,id:'healthy-run',kind:'run' as const,title:'Healthy run',state:'active' as const,ci:undefined,deployment:undefined,prState:undefined};
 const snapshot={...source,lanes:[{id:'trainer',name:'Trainer'}],items:[item,run],decisions:[]};
 const {container,rerender}=render(<StatusView board={{revision:1,snapshots:[snapshot]}} storageKey="failure-test" onAction={()=>{}} onThread={()=>{}}/>);
 const tab=screen.getByRole('tab',{name:/^Trainer:/});expect(tab.textContent).not.toMatch(/Blocked|!/);expect(tab.querySelector('.sc-status')).toBeNull();
 expect(container.querySelectorAll('.sc-task-dot.blocked')).toHaveLength(1);expect(screen.getByRole('img',{name:'Work in progress'})).toBeTruthy();
 if(failure!=='blocked')expect(screen.getByText(failure==='ci'?'Blocked · CI failed':'Blocked · Deploy failed')).toBeTruthy();
 // Pending choices cannot mask a blocker.
 rerender(<StatusView board={{revision:2,snapshots:[{...snapshot,decisions:[{...source.decisions[0],lane:'trainer'}]}]}} storageKey="failure-test" onAction={()=>{}} onThread={()=>{}}/>);
 expect(screen.getByRole('tab',{name:/^Trainer:/}).textContent).not.toContain('Blocked');
 fireEvent.click(screen.getByRole('button',{name:'Collapse status card'}));expect(screen.queryByRole('tabpanel')).toBeNull();expect(screen.queryByText('Blocked')).toBeNull();expect(container.querySelector('.sc-lanes .sc-status')).toBeNull();
});
