#!/usr/bin/env node
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const base = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(base, file), 'utf8');
const app = read('frontend/js/app.js');
const api = read('frontend/js/api.js');
const runtime = read('frontend/js/offline-runtime.js');
const core = 'research-graph-core', people = 'research-graph-people', projects = 'research-graph-projects';
const LAYER_PATH = '/api/projects/graph';
const emptyLayer = {nodes:[],edges:[],meta:{node_count:0,edge_count:0}};
const layer = {
    nodes: [
        {id:'project:RP-1', record_id:'RP-1', type:'project', label:'Late style', route:'#/projects/RP-1', state:'active'},
        {id:'work:W', record_id:'W', type:'work', label:'Work', route:'#/works/W'},
        {id:'person:P-1', record_id:'P-1', type:'person', label:'Adorno', route:'#/people/P-1'},
    ],
    edges: [
        {id:'project_link:project:RP-1>work:W', type:'project_link', source:'project:RP-1', target:'work:W',
            roles:['related','supports'], count:2},
        {id:'project_link:project:RP-1>person:P-1', type:'project_link', source:'project:RP-1', target:'person:P-1',
            roles:['related'], count:1},
    ],
    meta:{node_count:3,edge_count:2},
};
const copy = value => JSON.parse(JSON.stringify(value));
const snapshot = {
    nodes: [
        {id:'concept:C', record_id:'C', type:'concept', label:'Concept', route:'#/concepts/C'},
        {id:'work:W', record_id:'W', type:'work', label:'Work', route:'#/works/W', doc_type:''},
        {id:'argument:A', record_id:'A', type:'argument', kind:'stance', label:'Stance', route:'#/arguments/A'},
        {id:'position:P', record_id:'P', type:'position', label:'Position', route:'#/positions/P'},
    ],
    edges: [{id:'mentions_concept:work:W>concept:C',type:'mentions_concept',source:'work:W',target:'concept:C',count:1}],
    meta:{node_count:4,edge_count:1,derived_note_edges_available:true,people_included:false},
};
function environment() {
    const entities = new Map();
    let request = async (..._args) => ({ok:true,status:200,json:async()=>copy(snapshot)});
    let sweep = async kind => { entities.delete(kind); return true; };
    // The Projects layer has its own route. A test that does not set it gets no Projects.
    let layerRequest = async () => ({ok:true,status:200,json:async()=>copy(emptyLayer)});
    const store = {
        putEntity: async (kind, id, value) => {entities.set(kind,{value,cachedAt:1000});return true;},
        getEntity: async kind => entities.get(kind) || null,
        deleteEntity: async kind => {entities.delete(kind);return true;},
        deleteEntitiesByKind: kind => sweep(kind),
    };
    const ctx = {console, setTimeout:()=>0, clearTimeout:()=>{}, createPrksOfflineStore:()=>store,
        prksRequest:(...args)=>(String(args[0]).indexOf(LAYER_PATH)===0?layerRequest(...args):request(...args))};
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read('frontend/js/sync-reconcile.js'),ctx);
    vm.runInContext(runtime,ctx);
    vm.runInContext(api,ctx);
    vm.runInContext(read('frontend/js/research-graph-layout.js'),ctx);
    vm.runInContext(read('frontend/js/components/research-graph.js'),ctx);
    vm.runInContext(app.slice(app.indexOf('async function prksOfflineDetailFetch'),app.indexOf('const PRKS_CONCEPTS_LIST_KEY')),ctx);
    return {ctx,entities,store,setRequest:fn=>request=fn,setSweep:fn=>sweep=fn,setLayer:fn=>layerRequest=fn};
}
const tick = () => new Promise(resolve=>setImmediate(resolve));
async function run() {
    const {ctx} = environment();
    assert(ctx.prksIsResearchGraphSnapshot(snapshot,false));
    const degraded=copy(snapshot);degraded.meta.derived_note_edges_available=false;
    assert(ctx.prksIsResearchGraphSnapshot(degraded,false));
    const empty={nodes:[],edges:[],meta:{node_count:0,edge_count:0,derived_note_edges_available:false,people_included:true}};
    assert(ctx.prksIsResearchGraphSnapshot(empty,true));
    const corruptions = [
        s=>s.nodes={}, s=>s.edges={}, s=>s.meta=[], s=>s.meta.node_count++, s=>s.meta.edge_count++,
        s=>s.meta.people_included=true, s=>s.meta.derived_note_edges_available=0,
        s=>s.nodes.push(s.nodes[0]), s=>s.nodes[0].type='unknown', s=>s.nodes[0].type=['concept'],
        s=>s.nodes[0].id='concept:wrong',s=>s.nodes[0].record_id='',s=>s.nodes[0].label=null,
        s=>s.nodes[0].route='https://example.com',s=>s.nodes[0].route='#/works/C',
        s=>s.nodes[0].record_id='../C',s=>s.nodes[2].kind='unknown',s=>s.nodes[1].doc_type=1,
        s=>s.edges[0].source='work:missing',s=>s.edges[0].target='concept:missing',
        s=>s.edges[0].type='unknown',s=>s.edges[0].id='wrong',s=>s.edges.push(s.edges[0]),
        s=>s.edges[0].count=0,s=>s.edges[0].count=1.5,
        s=>{s.edges[0].target='work:W';s.edges[0].id='mentions_concept:work:W>work:W';},
        s=>{s.nodes[0]={id:'person:C',record_id:'C',type:'person',label:'P',route:'#/people/C'};s.edges=[];},
    ];
    for (const change of corruptions) {
        const s=copy(snapshot);change(s);
        // Preserve counts when testing structural corruption instead of count mismatch.
        if(Array.isArray(s.nodes) && s.nodes.length!==4) s.meta.node_count=s.nodes.length;
        if(Array.isArray(s.edges) && s.edges.length!==1) s.meta.edge_count=s.edges.length;
        assert.equal(ctx.prksIsResearchGraphSnapshot(s,false),false,change.toString());
    }
    // The offline Graph read refuses a corrupted cached copy. The control reads
    // the uncorrupted copy through the same path. Edge cases keep a matching
    // edge id, so only the endpoint or type rule can refuse them.
    const offlineCachedRead = async change => {
        const e=environment();
        const s=copy(snapshot);change(s);
        e.entities.set(core,{value:s,cachedAt:1000});
        e.ctx.prksOfflineNoteRequestFailure();
        e.setRequest(async()=>{throw new Error('offline');});
        return (await e.ctx.prksOfflineResearchGraphFetch(false)).source;
    };
    assert.equal(await offlineCachedRead(()=>{}),'cache');
    const edgeId = e => e.type+':'+e.source+'>'+e.target;
    const withEdgeIds = change => s => {change(s);for(const edge of s.edges)edge.id=edgeId(edge);};
    const cachedCorruptions = [
        s=>{s.nodes.push(s.nodes[0]);s.meta.node_count++;},
        s=>{s.nodes[0].route='https://example.com';},
        s=>{s.nodes[0].type='unknown';},
        withEdgeIds(s=>{s.edges[0].source='work:missing';}),
        withEdgeIds(s=>{s.edges[0].target='concept:missing';}),
        s=>{s.edges[0].type='unknown';},
        s=>{s.edges.push(s.edges[0]);s.meta.edge_count++;},
        withEdgeIds(s=>{s.edges[0].type='work_author';}),
    ];
    for (const [index, change] of cachedCorruptions.entries()) {
        assert.equal(await offlineCachedRead(change),'unavailable','cached corruption '+index);
    }
    // A malformed authoritative answer is refused before it replaces the cached copy.
    for (const variant of [false,true]) {
        const e=environment();
        const good=copy(snapshot);good.meta.people_included=variant;
        const kind=variant?people:core;
        e.entities.set(kind,{value:copy(good),cachedAt:1000});
        const broken=copy(good);broken.nodes.push(broken.nodes[0]);broken.meta.node_count++;
        e.setRequest(async()=>({ok:true,status:200,json:async()=>copy(broken)}));
        await assert.rejects(e.ctx.prksOfflineResearchGraphFetch(variant));
        assert.deepEqual(e.entities.get(kind).value,good,'variant '+variant);
        assert.equal(e.ctx.prksOfflineRuntimeState(),'online');
    }
    for (const [type,pair] of Object.entries({concept_parent:['concept:C','concept:C'],argument_position:['argument:A','position:P'],argument_argument:['argument:A','argument:A'],argument_source:['argument:A','work:W']})) {
        const s=copy(snapshot);s.edges=[{type,id:type+':'+pair[0]+'>'+pair[1],source:pair[0],target:pair[1]}];
        assert(ctx.prksIsResearchGraphSnapshot(s,false));
        const field=type==='argument_source'?'pages':'verdict_label';
        if(type!=='concept_parent'){s.edges[0][field]=0;assert(!ctx.prksIsResearchGraphSnapshot(s,false));}
    }
    for (const [key,limit] of [['nodes',2500],['edges',7500]]) {
        const s=copy(snapshot);s[key]=Array(limit+1).fill(s[key][0]);s.meta[key==='nodes'?'node_count':'edge_count']=limit+1;
        assert(!ctx.prksIsResearchGraphSnapshot(s,false));
    }
    // A pending initial layout may complete after a failed People toggle.
    // Applying the original focus must not erase the actionable variant error.
    {
        const source=read('frontend/js/components/research-graph.js');
        const start=source.indexOf('        function applyFocusAfterLayout()');
        const end=source.indexOf('        function mountCytoscape',start);
        const focus={pendingFocus:'person:P',snapshot:{},statusMessage:'Core graph is not available offline on this device.',
            nodeById:()=>({id:'person:P'}),renderStatusMessage:()=>{},renderInspector:()=>{},selectNode:id=>focus.selected=id};
        vm.createContext(focus);vm.runInContext(source.slice(start,end)+';applyFocusAfterLayout();',focus);
        assert.equal(focus.selected,'person:P');
        assert.equal(focus.statusMessage,'Core graph is not available offline on this device.');
    }
    // App helpers invoke actual runtime generations and kind-only sweeps.
    for(const helper of ['prksMarkResearchGraphCoreChanged','prksMarkResearchGraphPeopleChanged']) {
        const e=environment();for(const k of [core,people,'concept','person','position','argument','work','person-group','playlist'])e.entities.set(k,{value:snapshot});
        const sweeps=[];const finishes=[];
        e.setSweep(kind=>{sweeps.push(kind);return new Promise(resolve=>finishes.push(()=>{e.entities.delete(kind);resolve(true);}));});
        const pending=e.ctx[helper]();
        assert.equal(e.ctx.prksOfflineDomainGeneration(people),1);
        assert.equal(e.ctx.prksOfflineDomainGeneration(core),helper.includes('Core')?1:0);
        assert(e.ctx.prksOfflineIsDomainBlocked(people));
        await tick();assert.deepEqual(sweeps,helper.includes('Core')?[core,people]:[people]);
        finishes.forEach(f=>f());await pending;
        assert(e.entities.has('concept'));assert(e.entities.has('work'));
    }
    // Both Graph variants use a coherent warmed snapshot only while confirmed
    // offline. Ordinary online reads must still hit the server even if warm.
    for (const variant of [false, true]) {
        const kind = variant ? people : core;
        const valid = copy(snapshot);
        valid.meta.people_included = variant;
        const e = environment();
        e.entities.set(kind, {value:valid, cachedAt:1000});
        let requests = 0;
        e.setRequest(async () => {
            requests++;
            return {ok:true, status:200, json:async () => copy(valid)};
        });
        assert.equal((await e.ctx.prksOfflineResearchGraphFetch(variant)).source, 'server');
        assert.equal(requests, 1, 'online Graph must be server-first');
        e.ctx.prksOfflineNoteRequestFailure();
        assert.equal(e.ctx.prksOfflineRuntimeState(), 'offline');
        const cached = await e.ctx.prksOfflineResearchGraphFetch(variant);
        assert.equal(cached.source, 'cache', 'confirmed-offline Graph uses coherent cache');
        assert.equal(cached.snapshot.meta.people_included, variant);
        assert.equal(requests, 1, 'confirmed offline warm Graph must not retry GET');
    }
    // Connectivity changing while IndexedDB is pending must invalidate the
    // fast path: return a fresh server snapshot, never stale cached provenance.
    {
        const e = environment();
        const valid = copy(snapshot);
        e.entities.set(core, {value:valid, cachedAt:1000});
        e.ctx.prksOfflineNoteRequestFailure();
        let release;
        e.store.getEntity = () => new Promise(resolve => { release = resolve; });
        let requests = 0;
        e.setRequest(async () => {
            requests++;
            return {ok:true, status:200, json:async () => copy(valid)};
        });
        const pending = e.ctx.prksOfflineResearchGraphFetch(false);
        e.ctx.prksOfflineNoteRequestSuccess();
        release({value:valid, cachedAt:1000});
        const result = await pending;
        assert.equal(result.source, 'server', 'a reconnect fences the stale cache read');
        assert.equal(requests, 1, 'the changed generation must retry via the server');
    }
    // Failed cleanup stays local. Stale GETs never republish; People-only changes allow core GET.
    for(const variant of [false,true]) {
        for(const coreChange of [false,true]) {
            const e=environment();let resolve;
            e.setRequest(()=>new Promise(r=>resolve=r));
            const pending=e.ctx.prksOfflineResearchGraphFetch(variant);
            await (coreChange?e.ctx.prksMarkResearchGraphCoreChanged():e.ctx.prksMarkResearchGraphPeopleChanged());
            const s=copy(snapshot);s.meta.people_included=variant;
            resolve({ok:true,status:200,json:async()=>s});await pending;await tick();
            assert.equal(e.entities.has(variant?people:core),!variant&&!coreChange);
        }
        const e=environment();e.entities.set(core,{value:snapshot,cachedAt:1});
        e.entities.set(people,{value:{...snapshot,meta:{...snapshot.meta,people_included:true}},cachedAt:1});
        e.setSweep(async()=>false);
        await (variant?e.ctx.prksMarkResearchGraphPeopleChanged():e.ctx.prksMarkResearchGraphCoreChanged());
        // The fast-cache candidate must not resurrect a blocked Graph snapshot
        // even when the browser has already confirmed it is offline.
        e.ctx.prksOfflineNoteRequestFailure();
        e.setRequest(async()=>{throw new Error('offline');});
        assert.equal((await e.ctx.prksOfflineResearchGraphFetch(variant)).source,'unavailable');
        if(variant)assert.equal((await e.ctx.prksOfflineResearchGraphFetch(false)).source,'cache');
    }
    // Superseded sweeps cannot unblock either newer generation.
    {
        const e=environment(), finishes=[];
        e.setSweep(kind=>new Promise(resolve=>finishes.push(resolve)));
        e.ctx.prksMarkResearchGraphCoreChanged();
        e.ctx.prksMarkResearchGraphCoreChanged();
        finishes[0](true);finishes[1](true);await tick();
        assert(e.ctx.prksOfflineIsDomainBlocked(core));
        assert(e.ctx.prksOfflineIsDomainBlocked(people));
        finishes[2](true);finishes[3](true);await tick();
        assert(!e.ctx.prksOfflineIsDomainBlocked(core));
        assert(!e.ctx.prksOfflineIsDomainBlocked(people));
    }
    // One failed kind sweep does not stop its sibling's cleanup or other entities.
    {
        const e=environment();
        for(const k of [core,people,'concept','position','argument','person','person-group','playlist','work'])e.entities.set(k,{value:snapshot});
        e.setSweep(async kind=>{if(kind===core)return false;e.entities.delete(kind);return true;});
        e.ctx.prksMarkResearchGraphCoreChanged();await tick();
        assert(e.ctx.prksOfflineIsDomainBlocked(core));assert(!e.ctx.prksOfflineIsDomainBlocked(people));
        assert(!e.entities.has(people));
        for(const k of ['concept','position','argument','person','person-group','playlist','work'])assert(e.entities.has(k));
    }
    // Durable writes issue no canonical request. Family-specific optimistic
    // Graph behavior belongs to each state module's selftest, not this helper
    // environment (which intentionally does not load those modules).
    // This test pins only that API adapters cannot bypass the queue.
    // And the durable half of that rule, asserted rather than assumed: a
    // Concept write issues no canonical request and moves neither Graph
    // generation, whatever the (unused) transport would have answered.
    for(const fn of ['createConcept','updateConcept','deleteConcept','putConceptParents','putConceptAliases','createPosition','updatePosition','deletePosition','createArgument','updateArgument','deleteArgument','putArgumentSources','putArgumentTargets']) {
        const e=environment();
        let requests=0;
        e.setRequest(async()=>{requests+=1;return {ok:true,status:200,json:async()=>({})};});
        try {await e.ctx[fn]('id',[]);}catch(err){/* an unknown base is a refusal, not a request */}
        assert.equal(requests,0,fn+' must not reach the network');
        assert.equal(e.ctx.prksOfflineDomainGeneration(core),0,fn);
        assert.equal(e.ctx.prksOfflineDomainGeneration(people),0,fn);
    }
    /* A role change never stales the CORE graph, and no longer stales the
     * People graph either: a role acknowledgement patches that edge exactly --
     * both node and edge shapes are fully determined -- so invalidating would
     * throw the patch away and leave the Graph unavailable offline for a
     * change PRKS can draw. */
    for(const role of ['Author','Reviewer','Editor','Translator','Mentioned']) {
        const e=environment();e.ctx.prksMarkWorkRoleChanged('W',role);
        assert.equal(e.ctx.prksOfflineDomainGeneration(core),0);
        assert.equal(e.ctx.prksOfflineDomainGeneration(people),0,role);
    }
    const e=environment();e.ctx.prksMarkWorkTitleChanged('W');
    assert.equal(e.ctx.prksOfflineDomainGeneration(core),1);assert.equal(e.ctx.prksOfflineDomainGeneration(people),1);
    // Values made in the page's context have that context's prototypes.
    const same=(actual,expected,message)=>assert.deepEqual(copy(actual),expected,message);
    /* The Research Projects layer: validated, merged, cached, and swept with the Projects. */
    {
        const g=environment().ctx;
        assert(g.prksIsProjectsGraphLayer(layer));assert(g.prksIsProjectsGraphLayer(emptyLayer));
        const broken=[
            l=>l.meta.node_count++, l=>l.nodes[0].type='question', l=>l.nodes[0].route='#/works/RP-1',
            l=>l.nodes.push(l.nodes[0]), l=>l.edges[0].source='work:W', l=>l.edges[0].target='project:RP-1',
            l=>l.edges[0].target='work:missing', l=>l.edges[0].roles=[], l=>l.edges[0].roles=['cites'],
            l=>l.edges[0].count=0, l=>l.edges[0].id='wrong', l=>l.edges[0].type='work_author',
        ];
        for(const change of broken){
            const l=copy(layer);change(l);
            if(l.nodes.length!==3)l.meta.node_count=l.nodes.length;
            assert.equal(g.prksIsProjectsGraphLayer(l),false,change.toString());
        }
        const merged=g.prksWithProjectsGraphLayer(snapshot,layer,{nodes:2500,edges:7500});
        same(merged.meta,{node_count:6,edge_count:3,derived_note_edges_available:true,
            people_included:false,projects_included:true});
        same(merged.nodes.filter(n=>n.via_projects).map(n=>n.id),['person:P-1'],
            'a record the graph already holds is not marked');
        assert.equal(g.prksWithProjectsGraphLayer(snapshot,null).meta.projects_included,false);
        const tight=g.prksWithProjectsGraphLayer(snapshot,layer,{nodes:5,edges:7500});
        same([tight.nodes.length,tight.meta.projects_included],[4,false],'a merge past the bound adds nothing');

        /* Projects and what only they bring show with the Projects filter alone. */
        const on={concepts:true,positions:true,arguments:true,works:true,people:true,projects:true,
            hierarchy:true,responds:true,sources:true,mentions:true};
        const ids=f=>g.visibleGraph(merged,f).nodes.map(n=>n.id).sort();
        same(ids(on).filter(id=>/^(project|person)/.test(id)),['person:P-1','project:RP-1']);
        same(ids({...on,projects:false}).filter(id=>/^(project|person)/.test(id)),[]);
        same(ids({...on,people:false}).filter(id=>/^(project|person)/.test(id)),['person:P-1','project:RP-1'],
            'a Person that only a Project brings shows without the People choice');
        const withWork=copy(layer);
        withWork.nodes.push({id:'work:W2',record_id:'W2',type:'work',label:'Only linked',route:'#/works/W2'});
        withWork.edges.push({id:'project_link:project:RP-1>work:W2',type:'project_link',source:'project:RP-1',
            target:'work:W2',roles:['related'],count:1});
        withWork.meta={node_count:4,edge_count:3};
        const more=g.prksWithProjectsGraphLayer(snapshot,withWork,{nodes:2500,edges:7500});
        const shown=g.visibleGraph(more,{...on,works:false});
        same(shown.nodes.filter(n=>n.type==='work').map(n=>n.id),['work:W2'],
            'a Work that only a Project brings shows without the Works choice');
        same(shown.edges.map(x=>x.id).filter(id=>/W2/.test(id)),['project_link:project:RP-1>work:W2']);
        same(g.visibleGraph(more,{...on,projects:false}).nodes.filter(n=>n.id==='work:W2'),[]);
        same(g.visibleGraph(merged,{...on,projects:false}).edges.map(x=>x.type),['mentions_concept']);
        assert.equal(g.projectsRequiredForFocus('project:RP-1'),true);
        assert.equal(g.projectsRequiredForFocus('work:W'),false);
        assert.equal(g.projectsRequiredForFocus('person:P-1',merged),true,'a focus only the Projects bring needs them');
        assert.equal(g.projectsRequiredForFocus('work:W2',more),true);
        assert.equal(g.projectsRequiredForFocus('work:W',merged),false,'a focus the graph holds itself needs no Projects');
        assert.equal(g.projectsRequiredForFocus('person:P-9',merged),false);
    }
    {
        const e=environment();e.setLayer(async()=>({ok:true,status:200,json:async()=>copy(layer)}));
        const online=await e.ctx.prksOfflineResearchGraphFetch(false);
        assert.equal(online.snapshot.meta.projects_included,true);
        assert(e.entities.has(projects),'the layer is cached under its own kind');
        e.ctx.prksOfflineNoteRequestFailure();
        e.setLayer(async()=>{throw new Error('offline');});
        const cached=await e.ctx.prksOfflineResearchGraphFetch(false);
        same([cached.source,cached.snapshot.meta.projects_included],['cache',true]);

        /* A change to a Project, or to a record a link names, drops the layer and keeps the graph. */
        e.ctx.prksOfflineMarkProjectsChanged();await tick();
        assert(!e.entities.has(projects));assert(e.entities.has(core));
        const without=await e.ctx.prksOfflineResearchGraphFetch(false);
        same([without.source,without.snapshot.meta.projects_included],['cache',false]);
    }
    {
        /* A pending Work edit reaches a Work that only the layer holds. */
        const withWork=copy(layer);
        withWork.nodes.push({id:'work:W2',record_id:'W2',type:'work',label:'Only linked',route:'#/works/W2'});
        withWork.edges.push({id:'project_link:project:RP-1>work:W2',type:'project_link',source:'project:RP-1',
            target:'work:W2',roles:['related'],count:1});
        withWork.meta={node_count:4,edge_count:3};
        const e=environment();e.setLayer(async()=>({ok:true,status:200,json:async()=>withWork}));
        e.ctx.prksEffectiveWorkReferences=(_kind,value)=>({...value,nodes:value.nodes.map(
            n=>n.type==='work'&&n.record_id==='W2'?{...n,label:'Renamed offline',doc_type:'book'}:n)});
        const got=await e.ctx.prksOfflineResearchGraphFetch(false);
        same(got.snapshot.nodes.filter(n=>n.id==='work:W2').map(n=>[n.label,n.doc_type,n.via_projects]),
            [['Renamed offline','book',true]]);
        assert.equal(e.entities.get(projects).value.nodes.find(n=>n.id==='work:W2').label,'Only linked',
            'the cached layer is not rewritten');
    }
    {
        /* A pending Author draws on the Works of the graph itself: a Work that only a Project brings adds no Person. */
        const withWork=copy(layer);
        withWork.nodes.push({id:'work:W2',record_id:'W2',type:'work',label:'Only linked',route:'#/works/W2'});
        withWork.edges.push({id:'project_link:project:RP-1>work:W2',type:'project_link',source:'project:RP-1',
            target:'work:W2',roles:['related'],count:1});
        withWork.meta={node_count:4,edge_count:3};
        const e=environment();e.setLayer(async()=>({ok:true,status:200,json:async()=>withWork}));
        const seen=[];
        e.ctx.prksEffectiveResearchGraphRoles=value=>{
            seen.push(value.nodes.filter(n=>n.type==='work').map(n=>n.id).sort().join());
            return value.nodes.some(n=>n.id==='work:W2')?{...value,nodes:value.nodes.concat([
                {id:'person:P-9',record_id:'P-9',type:'person',label:'Pending author',route:'#/people/P-9'}])}:value;
        };
        const got=await e.ctx.prksOfflineResearchGraphFetch(false);
        same(seen,[snapshot.nodes.filter(n=>n.type==='work').map(n=>n.id).sort().join()],
            'the role overlay reads the graph before the layer joins');
        same(got.snapshot.nodes.filter(n=>n.id==='person:P-9'),[]);
        const off={concepts:true,positions:true,arguments:true,works:true,people:true,projects:false,
            hierarchy:true,responds:true,sources:true,mentions:true};
        const base=await (()=>{const b=environment();return b.ctx.prksOfflineResearchGraphFetch(false);})();
        same(e.ctx.visibleGraph(got.snapshot,off).nodes.map(n=>n.id).sort(),
            e.ctx.visibleGraph(base.snapshot,off).nodes.map(n=>n.id).sort(),
            'with Projects off the graph is the graph without the layer');
    }
    {
        /* The banner tells of a cached part: the graph is as old as its oldest read. */
        const e=environment();e.setLayer(async()=>({ok:true,status:200,json:async()=>copy(layer)}));
        const fresh=await e.ctx.prksOfflineResearchGraphFetch(false);
        assert.equal(fresh.source,'server');
        e.setLayer(async()=>{throw new Error('offline');});
        const mixed=await e.ctx.prksOfflineResearchGraphFetch(false);
        same([mixed.source,mixed.cachedAt,mixed.snapshot.meta.projects_included],['cache',1000,true],
            'a cached layer under a fresh graph is cached data');
        e.setRequest(async()=>{throw new Error('offline');});
        for(const [graphAge,layerAge] of [[700,500],[300,900]]){
            e.entities.set(core,{value:copy(snapshot),cachedAt:graphAge});
            e.entities.set(projects,{value:copy(layer),cachedAt:layerAge});
            const both=await e.ctx.prksOfflineResearchGraphFetch(false);
            same([both.source,both.cachedAt],['cache',Math.min(graphAge,layerAge)],'two cached parts take the older age');
        }
        e.ctx.prksOfflineNoteRequestSuccess&&e.ctx.prksOfflineNoteRequestSuccess();
        e.setRequest(async()=>({ok:true,status:200,json:async()=>copy(snapshot)}));
        e.setLayer(async()=>({ok:true,status:200,json:async()=>({nodes:[]})}));
        const alone=await e.ctx.prksOfflineResearchGraphFetch(false);
        same([alone.source,alone.snapshot.meta.projects_included],['server',false],
            'a layer that is not used leaves the graph its own source');
    }
    {
        /* A linked Work's document type is drawn on its node: its change drops the layer, not the Projects. */
        const e=environment();e.setLayer(async()=>({ok:true,status:200,json:async()=>copy(layer)}));
        vm.runInContext(read('frontend/js/project-state.js'),e.ctx);
        await e.ctx.prksOfflineResearchGraphFetch(false);
        e.entities.set('project',{value:{id:'RP-1'},cachedAt:1});
        const op=field=>({op_id:'op-'+field,operation:'SET_WORK_METADATA_FIELD',entity_type:'work',entity_id:'W',
            payload:{field,value:'book'}});
        assert.equal(e.ctx.prksChangesProjectGraphTargets(op('doc_type')),true);
        assert.equal(e.ctx.prksChangesProjectGraphTargets(op('title')),false);
        assert.equal(e.ctx.prksChangesProjectGraphTargets(op('year')),false);
        const answer=field=>({work_id:'W',field,value:'book',server_revision:2,changed:true});
        await Promise.resolve(e.ctx.prksOfflineReconcileWorkField(answer('year'),op('year'))).catch(()=>false);await tick();
        assert(e.entities.has(projects),'another Work field keeps the layer');
        await Promise.resolve(e.ctx.prksOfflineReconcileWorkField(answer('doc_type'),op('doc_type'))).catch(()=>false);await tick();
        assert(!e.entities.has(projects),'a document type change drops the layer');
        assert(e.entities.has('project'),'and keeps the cached Projects');
    }
    {
        /* A layer the page cannot read, or a refusal, leaves the graph without Projects. */
        for(const answer of [{ok:true,status:200,json:async()=>({nodes:[]})},{ok:false,status:413,json:async()=>({code:'graph_too_large'})}]){
            const e=environment();e.setLayer(async()=>answer);
            const got=await e.ctx.prksOfflineResearchGraphFetch(false);
            same([got.source,got.snapshot.meta.projects_included],['server',false]);
            assert(!e.entities.has(projects));
        }
    }
    console.log('Research Graph offline validators, helpers, isolation and stale reads passed');
}
run().catch(err=>{console.error(err);process.exitCode=1;});
