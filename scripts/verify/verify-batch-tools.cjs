'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const root=path.resolve(__dirname, '..', '..');
const context=vm.createContext({window:{},self:{},console,TextEncoder,Uint8Array,Uint32Array,Int32Array,Float64Array,Blob,setTimeout,clearTimeout});
context.self=context.window;
for(const file of ['support-kernels.js','analysis-data.js','comrades-analysis.js','deseq.js','batch-tools.js','region-panels.js','structure-editor.js','results.js'])vm.runInContext(fs.readFileSync(path.join(root,'web',file),'utf8'),context,{filename:file});
const B=context.window.Hyb2Batch,E=context.window.Hyb2StructureEditor;
// Run the production parser message handler and decoding streams. Only the
// folding worker is a stub in these Node tests; real WASM is checked in Chrome.
const parserSource=fs.readFileSync(path.join(root,'web/parser.worker.js'),'utf8');
class ParserWorker {
 constructor(){
  this.dead=false;
  this.context=vm.createContext({TextDecoder,TransformStream,DecompressionStream,self:{postMessage:message=>{if(!this.dead)this.onmessage({data:message});}}});
  vm.runInContext(parserSource,this.context,{filename:'parser.worker.js'});
 }
 postMessage(message){this.context.self.onmessage({data:message});}
 terminate(){this.dead=true;}
}
const record={id:'r',lineNumber:3,raw:['r','ACGUGC','old','one',1,3,2,4,0,'two',4,6,1,3,0,0,'Type_1','extra'].join('\t')};
const fasta={mapping:{one:'one',two:'two'},sequences:[{id:'one',sequence:'AACGTAC'},{id:'two',sequence:'GCTAAA'}]};
{
 const state={summary:{}};
 const initial=B.renderEnergy(state);
 assert.match(initial,/<details data-open-key="batch-energy"><summary>HYB binding energies<\/summary>/);
 assert.match(initial,/<\/details>.*data-batch-energy-status>Load and map a reference FASTA first/);
 context.window.Hyb2OpenSections={'batch-energy':true};
 state.fasta=fasta;
 assert.match(B.renderEnergy(state),/<details data-open-key="batch-energy" open>.*batch-energy-run/);
 delete context.window.Hyb2OpenSections;
 Object.assign(state.hybEnergy,{running:true,message:'Calculating…'});
 assert.match(B.renderEnergy(state),/<\/details>.*data-batch-energy-status>Calculating….*batch-energy-cancel/);
 Object.assign(state.hybEnergy,{running:false,message:'Calculation failed: <error>'});
 assert.match(B.renderEnergy(state),/<\/details>.*data-batch-energy-status>Calculation failed: &lt;error&gt;/);
}
assert.deepEqual(Array.from(B.prepareEnergy(record,fasta).arms),['ACG','GCU']);
assert.deepEqual(Array.from(B.prepareEnergy(record,{...fasta,sequences:[{id:'one',sequence:'🧬atgca'},fasta.sequences[1]]}).arms),['AUG','GCU']);
assert.throws(()=>B.prepareEnergy(record,{mapping:{},sequences:[]}),/No mapped/);
assert.throws(()=>B.prepareEnergy({...record,raw:record.raw.replace('\t2\t4\t','\t4\t2\t')},fasta),/antisense/);
assert.throws(()=>B.prepareEnergy(record,{...fasta,sequences:[{id:'one',sequence:'ANCGTAC'},{id:'two',sequence:'GCTAAA'}]}),/ambiguous/);
// The same windows as the desktop batch task: either arm can select the T.
{
  const toy = {sequences:[{id:'toy',sequence:'NacgggTcccgc?'}]};
  const prepare = (endOne,startTwo) => B.prepareEnergy({raw:[
    'r','ACGU','-10.5','toy',1,20,2,endOne,0,'toy',21,40,startTwo,12,0
  ].join('\t')},toy);
  const rules = context.Hyb2FoldText, original = rules.alphabet;
  assert.deepEqual(Array.from(prepare(7,8).arms),['ACGGGU','CCCGC']);
  try {
    rules.alphabet = 'ACG';
    assert.throws(()=>prepare(7,8),/Unsupported or ambiguous reference bases/);
    assert.throws(()=>prepare(6,7),/Unsupported or ambiguous reference bases/);
    assert.deepEqual(Array.from(prepare(6,8).arms),['ACGGG','CCCGC']);
  } finally { rules.alphabet = original; }
}
const source='# comment\r\n\r\n'+record.raw+'\r\ninvalid\n';
const updated=B.rewriteEnergy(source,new Map([[3,{raw:record.raw,energy:-2.5}]]));
assert.equal(updated,source.replace('\told\t','\t-2.50\t'));
assert.equal(B.rewriteEnergy('\ufeff'+record.raw+'\n',new Map([[1,{raw:record.raw,energy:0}]])),'\ufeff'+record.raw.replace('\told\t','\t0.00\t')+'\n');
assert.throws(()=>B.rewriteEnergy(source,new Map([[3,{raw:'wrong',energy:1}]])),/changed/);
// Column 3 offers only the two ViennaRNA energy models. Old UI settings
// fall back to RNAduplex instead of describing a different worker's result.
{
  const state={summary:{validRecords:300},fasta};
  assert.match(B.renderEnergy(state),/value="rnaduplex" selected/);
  assert.equal(state.hybEnergySettings.engine,'rnaduplex');
  for(const engine of ['rnacofold','rnaduplex']){
    assert.equal(B.handleInput(state,{dataset:{feature:'batch-energy-setting',key:'engine'},value:engine}),true);
    const html=B.renderEnergy(state);
    const options=html.match(/<select[^>]+data-key="engine"[^>]*>(.*?)<\/select>/)[1];
    assert.deepEqual(Array.from(options.matchAll(/<option value="([^"]+)"/g),match=>match[1]),['rnaduplex','rnacofold']);
    assert.ok(html.includes('value="'+engine+'" selected'),engine+' selected');
    assert.doesNotMatch(html,/CPLcofold|pseudoknot|experimental score/);
  }
  for(const engine of ['cplcofold','cplcofold-pk']){
    B.handleInput(state,{dataset:{feature:'batch-energy-setting',key:'engine'},value:engine});
    assert.equal(state.hybEnergySettings.engine,'rnaduplex','removed choices cannot be selected');
    const restored={summary:state.summary,fasta,hybEnergySettings:{engine,records:'filtered'}};
    assert.match(B.renderEnergy(restored),/value="rnaduplex" selected/);
    assert.equal(restored.hybEnergySettings.engine,'rnaduplex');
    assert.equal(restored.hybEnergySettings.records,'filtered');
  }
}
const interactions=Array.from({length:15},(_,i)=>({direction:'up',x:200+i*10,y:500,padj:(15-i)/100,log2FoldChange:2})).concat([{direction:'down',x:10,y:20,padj:.01,log2FoldChange:-2}]);
const regions=B.topRegions(interactions);
assert.equal(regions.length,11);assert.equal(regions[0].x,340);assert.equal(regions[10].x1,1);assert.equal(regions[10].rank,1);
const samples=[{id:'a',label:'A <unsafe>',condition:'A',rnaX:'r',rnaY:'r',arms:new Int32Array([10,20,20,30,10,20,20,30])},{id:'b',label:'B',condition:'B',rnaX:'r',rnaY:'r',arms:new Int32Array([1000,1009,1200,1209])}];
const batch=B.mapBatch(samples,[regions[10]]);
assert.equal(batch.panels[0].samples[0].cells.length,4);
assert.ok(batch.panels[0].samples[0].cells.every(c=>c[2]===2));
assert.equal(batch.panels[0].samples[1].cells.length,0);
assert.equal(batch.cap,2);assert.equal(B.histogramQuantile(new Map([[1,1],[4,1]]),.95),3.8499999999999996);
const result={labels:{A:'Alpha',B:'Beta'},datasets:[],summary:{parameters:{}},completedAt:'now'};
// bins start at 0: contacts at nt 1-9 (bin 0) stay in a window clamped to 1,
// while the drawn axis and interactions.tsv keep the 1-based lower bound
{
  assert.equal(regions[10].binX1,0);assert.equal(regions[10].binY1,0);
  const nearStart=B.mapBatch([{id:'s',label:'S',condition:'A',rnaX:'r',rnaY:'r',arms:new Int32Array([1,5,3,8])}],[regions[10]]);
  assert.equal(JSON.stringify(nearStart.panels[0].samples[0].cells),'[[0,0,1]]');
  assert.match(B.mapSvg(nearStart.panels[0],nearStart.cap,{A:'A',B:'B'},nearStart.quantile),/>1<\/text>/);
}
// colour as Lau/contact_density_map_zoom.R: pmin(count, quant) on limits
// c(0, ceiling(quant)); an integer quantile reaches black, a fractional one
// stops at a dark grey and the legend says so
{
  const panel={region:regions[10],samples:[{id:'a',label:'A',condition:'A',rnaX:'r',rnaY:'r',cells:[[10,20,9]]}]};
  const whole=B.mapSvg(panel,2,{A:'A',B:'B'},2);
  assert.ok(whole.includes('fill="rgb(0,0,0)"'));assert.match(whole,/common white–black cap 2</);
  const fractional=B.mapSvg(panel,4,{A:'A',B:'B'},3.8499999999999996);
  assert.ok(!fractional.includes('fill="rgb(0,0,0)"'));
  assert.match(fractional,/white–black scale 0–4, counts clipped at 3\.85 \(darkest grey, not black\)/);
}
const files=B.mapFiles(batch,result),drawing=files.find(f=>f.path.endsWith('.svg')).text;
assert.ok(drawing.includes('A &lt;unsafe&gt;'));assert.ok(drawing.includes('No contacts in this window'));
assert.ok(files.find(f=>f.path==='preview.html'));assert.ok(files.find(f=>f.path.endsWith('.tsv')).text.includes('\t2\n'));
const zip=context.window.Hyb2Results.zipBytes(files,'test');assert.equal(zip[0],80);assert.equal(zip[1],75);
const prediction={sequence:'GGGAAACCC',dotBracket:'(((...)))',pairs:[{left:1,right:9},{left:2,right:8},{left:3,right:7}]};
const data=E.initial(prediction);assert.equal(data.points.length,9);assert.ok(data.points.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)));
assert.equal(E.validate(data,prediction.sequence,prediction.dotBracket).pairs.length,3);
assert.throws(()=>E.validate({...data,sequence:'AA'},prediction.sequence,prediction.dotBracket),/different/);
assert.throws(()=>E.validate({...data,pairs:[{left:1,right:9,color:'#000000',width:2},{left:1,right:8,color:'#000000',width:2}]},prediction.sequence,prediction.dotBracket),/overlapping/);
data.annotations.push({base:1,text:'<script>bad</script>',dx:20,dy:-20,color:'#000000'});
assert.ok(E.svg(data).includes('&lt;script&gt;'));assert.ok(!E.svg(data).includes('<script>'));
assert.ok(E.ct(data).includes('1\tG\t0\t2\t9\t1'));
const session={data,undo:[JSON.parse(JSON.stringify(data))],redo:[]};session.data.title='changed';E.undo(session);assert.notEqual(session.data.title,'changed');E.redo(session);assert.equal(session.data.title,'changed');
console.log('Batch energy, Top 10 map counts/ranking/exports, drawing validation and undo checks passed.');

// Exercise the async UI lifecycle: a reused worker, full-source export,
// cancellation during input reading, and stale comparison rejection.
const lifecycleTest=(async()=>{
 let workers=0, renders=0, downloaded=null;
 class TestWorker {
  constructor(url){if(/parser\.worker\.js/.test(url))return new ParserWorker();workers++;this.dead=false;}
  terminate(){this.dead=true;}
  postMessage(message){setTimeout(()=>{if(!this.dead)this.onmessage({data:{type:'result',version:'test',energies:new Float64Array(message.pairs.length).fill(-1.25),basePairs:message.pairs.map(()=>[[1,3]])}});},1);}
 }
 context.Worker=TestWorker;
 const list=Array.from({length:130},(_,i)=>({...record,id:'r'+i,lineNumber:i+2,raw:record.raw.replace(/^r\t/,'r'+i+'\t')}));
 const source='# retained\n'+list.map(r=>r.raw).join('\n')+'\n';
 const state={summary:{},fasta,file:new File([source],'test.hyb')};
 const api={queryHybrids:async()=>({rows:list}),render(){renders++;B.renderEnergy(state);},download(name,text){downloaded={name,text};},showToast(){}};
 B.handleAction(state,{dataset:{featureAction:'batch-energy-run'}},api);
 const wait=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,10));}throw new Error('Async batch test timeout');};
 await wait(()=>!state.hybEnergy.running);
 assert.equal(state.hybEnergy.result.metadata.updated,130);assert.equal(workers,1,'reuse WASM worker across chunks');assert.ok(renders>2);
 B.handleAction(state,{dataset:{featureAction:'batch-energy-hyb'}},api);
 assert.ok(downloaded.text.startsWith('# retained\n'));assert.equal((downloaded.text.match(/\t-1.25\t/g)||[]).length,130);
 let release;
 api.queryHybrids=()=>new Promise(resolve=>{release=resolve;});
 B.handleAction(state,{dataset:{featureAction:'batch-energy-run'}},api);
 B.handleAction(state,{dataset:{featureAction:'batch-energy-cancel'}},api);
 release({rows:list});await new Promise(r=>setTimeout(r,20));
 assert.equal(state.hybEnergy.result,null);assert.equal(workers,1);assert.equal(state.hybEnergy.running,false);
 context.window.Hyb2DeseqCard={inputKey:()=> 'new'};
 const cmp={comparison:{deseq:{result:{inputKey:'old'}}}};
 B.handleAction(cmp,{dataset:{featureAction:'batch-maps-run'}},{render(){},getArms(){throw new Error('must not read stale data');}});
 assert.match(cmp.comparison.topMaps.message,/again after changing/);
 console.log('Batch worker reuse, cancellation, full-file output and stale-result guards passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});

// Configurable Lau -q, including R's endpoint probabilities. The raw counts
// are invariant: only the common colour cap and export provenance change.
assert.equal(B.contrastQuantile('0.8'),.8);
for(const bad of ['', 'NaN', -1, 1.01, Infinity])assert.throws(()=>B.contrastQuantile(bad),/quantile/);
const lowest=B.mapBatch(samples,[regions[10]],null,0),highest=B.mapBatch(samples,[regions[10]],null,1);
assert.equal(lowest.quantile,1);assert.equal(highest.quantile,2);
assert.equal(JSON.stringify(lowest.panels),JSON.stringify(highest.panels));
const customFiles=B.mapFiles(lowest,result);
assert.equal(JSON.parse(customFiles.find(f=>f.path==='parameters.json').text).quantile,0);
assert.match(customFiles.find(f=>f.path==='preview.html').text,/shared 0% count cap/);
assert.throws(()=>B.mapBatch(samples,[regions[10]],null,'oops'),/quantile/);
const controlState={comparison:{}};
assert.equal(B.handleInput(controlState,{dataset:{feature:'batch-map-quantile'},value:'0.75'}),true);
assert.equal(controlState.comparison.topMapQuantile,'0.75');
assert.match(B.renderMaps(controlState.comparison,false),/value="0.75"/);

// Exact Lau colour-map control points and interpolation (Java truncates RGB).
for(const [fraction,color] of [[0,'#ffffff'],[.2,'#4747ff'],[.55,'#1cff47'],[.65,'#ffff47'],[.9,'#ff4747'],[1,'#b64747']])assert.equal(E.supportColor(fraction*100,100),color);
assert.equal(E.supportColor(10,100),'#a3a3ff');
const supported={...prediction,comradesEvidence:{pairs:[{one:1,two:9,count:20},{one:2,two:8,count:55},{one:3,two:7,count:100}]}};
const evidenceDrawing=E.initial(supported);
// log2(count + 1): log2 21 / log2 101 = 4.39 / 6.66 = 0.659, just past Lau's yellow stop (20/100 = 0.2 would be blue)
assert.equal(evidenceDrawing.styles[1].fill,'#fff847');
assert.equal(evidenceDrawing.styles[4].fill,'#ffffff');
assert.equal(evidenceDrawing.evidence.kind,'log2(RNAcofold count + 1)');
// Recorded arm-pair evidence colours each shown pair by its count in both arm orders; nucleotideSupport is not read.
const scoredByComrades=E.evidenceFor({...prediction,engine:'CPLfold',nucleotideSupport:[9,9,9,9,9,9,9,9,9],comradesEvidence:{pairs:[{one:2,two:8,count:3},{one:8,two:2,count:1},{one:4,two:6,count:7}]}});
assert.deepEqual(Array.from(scoredByComrades.values),[0,2.32,0,0,0,0,0,2.32,0]);assert.equal(scoredByComrades.maximum,2.32);
assert.equal(E.evidenceFor({...prediction,engine:'CPLfold',nucleotideSupport:[1,1,1,1,1,1,1,1,1]}),null);
assert.equal(E.evidenceFor({...prediction,nucleotideSupport:[]}),null);
const notes=E.autoAnnotations(evidenceDrawing,'helices');assert.equal(notes.length,1);assert.equal(notes[0].bases.length,6);
const loops=E.autoAnnotations(evidenceDrawing,'hairpins');assert.equal(loops.length,1);assert.equal(loops[0].bases.join(','),'4,5,6');
assert.equal(E.autoAnnotations(evidenceDrawing,'ends').length,2);
assert.throws(()=>E.autoAnnotations({...evidenceDrawing,pairs:[{left:1,right:7},{left:2,right:9}]},'hairpins'),/non-crossing/);
evidenceDrawing.annotations=notes.concat(loops,[{kind:'region',base:2,end:5,bases:[2,3,4,5],text:'region',dx:25,dy:-35,color:'#E64B35'},{kind:'probe',base:5,text:'probe',marker:'triangle',dx:25,dy:-35,color:'#4DBBD5'}]);
assert.equal(E.validate(evidenceDrawing,prediction.sequence,prediction.dotBracket).annotations.length,4);
const editorSvg=E.svg(evidenceDrawing);assert.match(editorSvg,/stroke-opacity="0.25"/);assert.match(editorSvg,/log2\(RNAcofold count \+ 1\) · COMRADES support · 0–6\.66/);assert.match(editorSvg,/Hairpin 1/);
const invalidDrawing=JSON.parse(JSON.stringify(evidenceDrawing));invalidDrawing.annotations[2].end=99;
assert.throws(()=>E.validate(invalidDrawing,prediction.sequence,prediction.dotBracket),/highlight/);
const anchorBefore=E.anchor(evidenceDrawing,notes[0]);notes[0].bases.forEach(i=>{evidenceDrawing.points[i-1].x+=10;});
assert.ok(Math.abs(E.anchor(evidenceDrawing,notes[0]).x-anchorBefore.x-10)<1e-9);
console.log('Configurable quantiles, Lau evidence colours, region/probe validation and automatic annotations passed.');

// Both ViennaRNA engines, filtered records and a header scope change
// (state.summary) that leaves the primary-file calculation alone.
lifecycleTest.then(async()=>{
 const posted=[];let created=0;
 class PoolWorker {
  constructor(url,options){if(/parser\.worker\.js/.test(url))return new ParserWorker();created++;this.url=url;this.options=options;this.dead=false;}
  terminate(){this.dead=true;}
  postMessage(message){posted.push({url:this.url,module:!!(this.options&&this.options.type==='module'),message});setTimeout(()=>{if(!this.dead)this.onmessage({data:{type:'result',version:'test',energies:(e=>{if(message.type==='duplex-batch')e[0]=NaN;return e;})(new Float64Array(message.pairs.length).fill(message.type==='duplex-batch'?-4.5:-2.25)),basePairs:message.pairs.map((_,i)=>message.type==='duplex-batch'&&i===0?[]:[[1,3]])}});},1);}
 }
 context.Worker=PoolWorker;context.window.navigator={hardwareConcurrency:4};
 const list=Array.from({length:300},(_,i)=>({...record,id:'p'+i,lineNumber:i+1,raw:record.raw.replace(/^r\t/,'p'+i+'\t')}));
 const source=list.map(r=>r.raw).join('\n')+'\n';
 const primarySummary={validRecords:300};
 const state={summary:primarySummary,primarySummary,fasta,file:new File([source],'pool.hyb'),filters:{search:'p1'}};
 const queries=[];
 const api={queryHybrids:async query=>{queries.push(query);return {rows:query.filters?list.filter(r=>r.id.startsWith('p1')):list};},render(){B.renderEnergy(state);},download(){},downloadBlob(){},showToast(){}};
 const wait=async predicate=>{for(let i=0;i<300;i++){if(predicate())return;await new Promise(r=>setTimeout(r,10));}throw new Error('pool test timeout');};
 // Explicit RNAcofold: 300 / 64 = 5 chunks on min(8, 4 - 1, 5) = 3 workers.
 B.handleInput(state,{dataset:{feature:'batch-energy-setting',key:'engine'},value:'rnacofold'});
 B.handleAction(state,{dataset:{featureAction:'batch-energy-run'}},api);
 await wait(()=>!state.hybEnergy.running);
 assert.equal(state.hybEnergy.result.metadata.engine,'ViennaRNA RNAcofold');
 assert.equal(state.hybEnergy.result.metadata.updated,300);assert.equal(created,3,'three parallel RNAcofold workers');
 assert.ok(posted.every(p=>p.message.type==='cofold-batch'&&p.message.includePairs&&!p.module));
 assert.equal(state.hybEnergy.result.cij.maximumCount,300,'counts combine across every worker and chunk');
 assert.equal((state.hybEnergy.result.hyb.match(/\t-2.25\t/g)||[]).length,300,'every energy lands on its own line');
 // Explicit RNAduplex: one chunk of 500; a pair with no duplex (NaN) keeps its energy.
 B.handleInput(state,{dataset:{feature:'batch-energy-setting',key:'engine'},value:'rnaduplex'});
 created=0;posted.length=0;
 B.handleAction(state,{dataset:{featureAction:'batch-energy-run'}},api);
 await wait(()=>!state.hybEnergy.running);
 assert.equal(state.hybEnergy.result.metadata.engine,'ViennaRNA RNAduplex');
 assert.equal(state.hybEnergy.result.metadata.updated,299);assert.equal(created,1,'one RNAduplex worker for one chunk');
 assert.ok(posted.every(p=>p.message.type==='duplex-batch'&&!p.module&&/folding-energy\.worker\.js/.test(p.url)));
 assert.match(state.hybEnergy.result.audit,/RNAduplex found no pair between the arms/);
 assert.equal(state.hybEnergy.result.cij.evaluatedRecords,300,'a no-pair duplex is evaluated, not uncomputed');
 assert.equal(state.hybEnergy.result.cij.maximumCount,299,'new runs discard previous Cij counts');
 assert.equal((state.hybEnergy.result.hyb.match(/\t-4.50\t/g)||[]).length,299);
 // a header scope change keeps the result
 state.summary={validRecords:999};assert.ok(B.renderEnergy(state).includes('Download updated HYB'),'scope change keeps the energies');
 // RNAcofold on the filtered records only
 B.handleInput(state,{dataset:{feature:'batch-energy-setting',key:'engine'},value:'rnacofold'});
 B.handleInput(state,{dataset:{feature:'batch-energy-setting',key:'records'},value:'filtered'});
 created=0;posted.length=0;
 B.handleAction(state,{dataset:{featureAction:'batch-energy-run'}},api);
 await wait(()=>!state.hybEnergy.running);
 const filtered=list.filter(r=>r.id.startsWith('p1')).length;
 assert.equal(state.hybEnergy.result.metadata.updated,filtered);assert.equal(state.hybEnergy.result.metadata.unchanged,300-filtered);
 assert.equal(state.hybEnergy.result.metadata.engine,'ViennaRNA RNAcofold');
 assert.equal(state.hybEnergy.result.metadata.pseudoknots,false);
 assert.ok(posted.every(p=>p.message.type==='cofold-batch'&&!p.module&&/folding-energy\.worker\.js/.test(p.url)));
 assert.ok(created>=1&&created<=3);assert.ok(queries.some(q=>q.filters&&q.filters.search==='p1'));
 assert.match(state.hybEnergy.result.audit,/not selected by the Interactions filters/);
 assert.equal((state.hybEnergy.result.hyb.match(/\t-2.25\t/g)||[]).length,filtered);
 assert.equal(state.hybEnergy.result.cij.maximumCount,filtered,'unselected rows contribute no pair support');
 // Estimates use the primary-file count and the same chunking as the run.
 const est={summary:{validRecords:999},primarySummary:{validRecords:120000},fasta,filters:{search:'p1'},hybEnergySettings:{engine:'rnaduplex',records:'all'}};
 assert.ok(B.renderEnergy(est).includes('All 120,000 records: about 2\u00a0min with 3 parallel workers here.'));
 est.hybEnergySettings={engine:'rnacofold',records:'filtered'};
 assert.match(B.renderEnergy(est),/Counting the records of the primary file/);
 est.view={energySelection:{key:'[]|{"search":"p1"}',total:64}};
 assert.ok(B.renderEnergy(est).includes('The 64 records of the primary file matching the Interactions filters: a few seconds with 1 worker here.'));
 est.view.energySelection.total=0;
 assert.match(B.renderEnergy(est),/No record of the primary file matches/);
 console.log('RNAcofold and RNAduplex, worker pooling, filtered records, scope independence and run-time estimates passed.');

 // Pair offsets come from the folding boundary; check their mapped counts
 // independently of it, including swapped arms and overlapping homodimers.
 class PairWorker {
  constructor(url){if(/parser\.worker\.js/.test(url))return new ParserWorker();this.dead=false;}
  terminate(){this.dead=true;}
  postMessage(message){
   const basePairs=message.pairs.map(([a,b])=>a==='GGGCCC'&&b===a?[[1,6],[2,5],[3,4],[4,3],[5,2],[6,1]]:
    (a==='GGG'&&b==='CCC'||a==='CCC'&&b==='GGG')?[[1,3],[2,2],[3,1]]:[]);
   setTimeout(()=>{if(!this.dead)this.onmessage({data:{type:'result',version:'test',basePairs,
    energies:basePairs.map(p=>message.type==='duplex-batch'&&!p.length?NaN:-1.2)}});},0);
  }
 }
 context.Worker=PairWorker;
 const mapped={mapping:{alias_A:'ref_A',alias_B:'ref_B',ref_C:'ref_C',hairpin:'hairpin',homodimer:'homodimer'},sequences:[
  {id:'ref_A',sequence:'AAAGGGAAAA'},{id:'ref_B',sequence:'UUCCCUU'},{id:'ref_C',sequence:'UUCCCUU'},
  {id:'hairpin',sequence:'GGGAAACCC'},{id:'homodimer',sequence:'GGGCCC'}]};
 const rows=[['support_1','alias_A',4,6,'alias_B',3,5],['repeat_9','alias_A',4,6,'alias_B',3,5],
  ['reverse_2','alias_B',3,5,'alias_A',4,6],['other_1','alias_A',4,6,'ref_C',3,5],
  ['internal_1','hairpin',1,9,'alias_A',1,3],['empty_1','alias_A',1,3,'alias_A',7,9],
  ['homodimer_1','homodimer',1,6,'homodimer',1,6],['unmapped_1','alias_A',4,6,'missing',3,5]]
  .map(([id,a,i,j,b,k,l],n)=>({id,lineNumber:n+1,raw:[id,'ACGU','.',a,1,20,i,j,0,b,21,40,k,l,0].join('\t')}));
 const original=rows.map(r=>r.raw).join('\n')+'\n';
 const header='reference_i\tposition_i\treference_j\tposition_j\tCij\n';
 const expected=header+'ref_A\t4\tref_B\t5\t3\nref_A\t5\tref_B\t4\t3\nref_A\t6\tref_B\t3\t3\n'+
  'homodimer\t1\thomodimer\t6\t2\nhomodimer\t2\thomodimer\t5\t2\nhomodimer\t3\thomodimer\t4\t2\n'+
  'ref_A\t4\tref_C\t5\t1\nref_A\t5\tref_C\t4\t1\nref_A\t6\tref_C\t3\t1\n';
 for(const engine of ['rnacofold','rnaduplex']){
  const s={summary:{},fasta:mapped,file:new File([original],'cij.hyb'),hybEnergySettings:{engine,records:'all'}};
  let download;
  const a={render(){},showToast(){},download(name,text){download={name,text};},
   async queryHybrids(q){return {rows:q.filters?rows.filter(r=>r.id===q.filters.search):rows};}};
  const run=async()=>{B.handleAction(s,{dataset:{featureAction:'batch-energy-run'}},a);await wait(()=>!s.hybEnergy.running);
   assert.ok(s.hybEnergy.result,s.hybEnergy.message);return s.hybEnergy.result;};
  let r=await run();
  assert.equal(r.cijTsv,expected);
  assert.deepEqual(JSON.parse(JSON.stringify(r.metadata.cij)),{evaluatedRecords:7,recordsWithPairs:5,supportedPairs:9,
   observations:18,maximumCount:3,coordinates:'1-based mapped FASTA positions',weighting:'one per cross-arm pair per HYB row; no read-count weighting'});
  B.handleAction(s,{dataset:{featureAction:'batch-energy-cij'}},a);
  assert.deepEqual(download,{name:'hyb2-energies-'+engine+'-cij.tsv',text:expected});
  assert.match(B.renderEnergy(s),/Top 9 of 9 pairs/);
  s.hybEnergySettings.records='filtered';s.filters={search:'repeat_9'};
  r=await run();
  assert.equal(r.cij.evaluatedRecords,1);assert.equal(r.cij.observations,3,'read multiplicity 9 is not Cij weight');
  assert.equal(r.cij.maximumCount,1);
  s.filters={search:'empty_1'};await run();
  assert.match(B.renderEnergy(s),/Cij is 0 for all pairs/);
  s.filters={search:'none'};r=await run();
  assert.equal(r.cijTsv,header);assert.match(B.renderEnergy(s),/No eligible records were calculated/);
  delete r.cij;
  assert.match(B.renderEnergy(s),/Cij was not recorded for this run/);
  assert.equal(await s.file.text(),original,'source HYB remains unchanged');
 }
 console.log('Cij mapping, reversed/duplicate rows, homodimers, filters, zero/uncomputed/legacy states and TSV passed.');
}).catch(error=>{console.error(error);process.exit(1);});

// Public batch actions with the actual parser and BrowserProvider. Each case
// owns its context so a failed/cancelled run cannot leak workers or state.
(async()=>{
 const zlib=require('node:zlib');
 const red=record.raw.replace(/^r\t/,'red\t'), blue=record.raw.replace(/^r\t/,'blue\t');
 const source=red+'\r\n# retained 🧬\n\ninvalid\trow\r\n'+blue;
 const expected=source.replace('\told\t','\t-2.50\t');
 const bytes=Buffer.from(source), split=bytes.indexOf(Buffer.from('🧬'))+1;
 const gzip=zlib.gzipSync(bytes);
 const joined=Buffer.concat([zlib.gzipSync(bytes.subarray(0,split)),zlib.gzipSync(bytes.subarray(split)),Buffer.alloc(512)]);
 const bgzf=part=>{
  const compressed=zlib.gzipSync(part), header=Buffer.from([31,139,8,4,0,0,0,0,0,255,6,0,66,67,2,0,0,0]);
  header.writeUInt16LE(header.length+compressed.length-10-1,16);
  return Buffer.concat([header,compressed.subarray(10)]);
 };
 const wait=async predicate=>{for(let i=0;i<300;i++){if(predicate())return;await new Promise(r=>setTimeout(r,5));}throw new Error('input contract test timeout');};
 const check=async(name,run)=>{try{await run();console.log('batch-input: '+name+' ok');}catch(error){console.error('batch-input: '+name+' FAILED\n'+error.stack);process.exitCode=1;}};
 async function setup(file,options={}) {
  const parser=new ParserWorker();
  const parsed=await new Promise((resolve,reject)=>{
   parser.onmessage=({data})=>{if(data.type==='complete')resolve(data);else if(data.type==='error')reject(new Error(data.message));};
   parser.postMessage({file:options.importFile||file});
  });
  parser.terminate();
  const workers=[], downloads=[], queries=[];
  let state;
  class Worker {
   constructor(url){
    this.url=url;this.dead=false;workers.push(this);
    if(/parser\.worker\.js/.test(url))this.parser=new ParserWorker();
   }
   terminate(){this.dead=true;if(this.parser)this.parser.terminate();}
   postMessage(message){
    const reply=()=>{if(this.dead)return;if(this.parser){this.parser.onmessage=event=>this.onmessage(event);this.parser.postMessage(message);}else this.onmessage({data:options.workerError?{type:'error',message:options.workerError}:{type:'result',version:'test',energies:message.pairs.map(()=>-2.5),basePairs:message.pairs.map(()=>[[1,3]])}});};
    if(options.onPost)options.onPost({state,worker:this,message,reply});
    else setTimeout(reply,0);
   }
  }
  const ctx=vm.createContext({window:{},self:{},console,TextEncoder,Blob,Response,DecompressionStream,Worker,setTimeout,clearTimeout});
  for(const file of ['support-kernels.js','analysis-data.js','data-provider.js','batch-tools.js','results.js'])vm.runInContext(fs.readFileSync(path.join(root,'web',file),'utf8'),ctx,{filename:file});
  const apiBatch=ctx.window.Hyb2Batch,provider=new ctx.window.Hyb2Provider.BrowserProvider();
  provider.addDataset({id:'primary',primary:true,summary:parsed.summary,records:parsed.records});
  state={summary:parsed.summary,primarySummary:parsed.summary,datasets:[{id:'primary',primary:true}],fasta,file,
   filters:Object.assign(ctx.window.Hyb2Data.defaultInteractionFilters(),{search:'red'}),hybEnergySettings:{engine:'rnaduplex',records:options.records||'filtered'}};
  const initialFilters=JSON.parse(JSON.stringify(state.filters));
  const api={render(){},showToast(){},download(name,text){downloads.push({name,text});},downloadBlob(name,blob){downloads.push({name,blob});},
   async queryHybrids(query){queries.push(query);if(options.onQuery)await options.onQuery(state,query);return provider.queryHybrids({datasetIds:query.datasetIds},query);}};
  const action=name=>apiBatch.handleAction(state,{dataset:{featureAction:'batch-energy-'+name}},api);
  return {state,workers,downloads,queries,initialFilters,action,finish:()=>wait(()=>!state.hybEnergy.running)};
 }
 async function assertExport(job,hyb=expected,updated=1) {
  job.action('run');await job.finish();
  const result=job.state.hybEnergy.result;
  assert.ok(result,job.state.hybEnergy.message);
  assert.equal(result.hyb,hyb,'only selected column 3 changes; source text is otherwise exact');
  assert.equal(result.metadata.updated,updated);assert.equal(result.metadata.unchanged,2-updated);
  assert.equal(result.audit.trimEnd().split('\n').length,3);
  assert.match(result.audit,/1\tred\tupdated\told\t-2\.50/);
  if(updated===1)assert.match(result.audit,/5\tblue\tunchanged\told\told\tnot selected/);
  job.action('hyb');job.action('zip');
  assert.equal(job.downloads[0].text,hyb);
  const zip=Buffer.from(await job.downloads[1].blob.arrayBuffer());
  // Stored ZIP entries, as emitted by the actual Hyb2Results exporter.
  const entries=new Map();let at=0;
  while(zip.readUInt32LE(at)===0x04034b50){
   assert.equal(zip.readUInt16LE(at+8),0);
   const size=zip.readUInt32LE(at+18),nameLength=zip.readUInt16LE(at+26),extraLength=zip.readUInt16LE(at+28);
   const name=zip.subarray(at+30,at+30+nameLength).toString(),start=at+30+nameLength+extraLength;
   entries.set(name.split('/').pop(),zip.subarray(start,start+size).toString());at=start+size;
  }
  assert.equal(entries.get('energies.hyb'),hyb);assert.equal(entries.get('audit.tsv'),result.audit);
  assert.equal(entries.get('cij.tsv'),result.cijTsv);
  assert.equal(result.cij.maximumCount,updated);
  const metadata=JSON.parse(entries.get('parameters.json'));
  assert.deepEqual(metadata.filters,updated===2?null:job.initialFilters,'ZIP provenance is the launch-time filter snapshot');
  assert.ok(job.workers.every(worker=>worker.dead),'all workers terminate after export');
 }
 for(const [name,body] of [['plain.hyb',bytes],['honest.hyb.gz',gzip],['gzip.hyb',gzip],['plain.hyb.gz',bytes],['concatenated.hyb.gz',joined],['bgzf.hyb.gz',Buffer.concat([bgzf(bytes.subarray(0,split)),bgzf(bytes.subarray(split))])]]) {
  await check(name,async()=>assertExport(await setup(new File([body],name))));
 }
 await check('BOM retained',async()=>assertExport(await setup(new File(['\ufeff',bytes],'bom.hyb')),'\ufeff'+expected));
 await check('all-record control',async()=>assertExport(await setup(new File([bytes],'all.hyb'),{records:'all'}),source.replaceAll('\told\t','\t-2.50\t'),2));
 for(const stage of ['query','fold'])await check('filters changed during '+stage,async()=>{
  const options=stage==='query'?{onQuery(state,query){if(!query.filters)state.filters.search='blue';}}:
   {onPost({state,worker,reply}){if(!worker.parser){state.filters.search='blue';state.filters={...state.filters,search:'green'};}setTimeout(reply,0);}};
  await assertExport(await setup(new File([bytes],'filters.hyb'),options));
 });
 for(const [name,body] of [['missing-row.hyb',''],['blank-row.hyb','\n'+blue],['partial-rows.hyb',red+'\r\n'],['changed-row.hyb',source.replace('red\t','changed\t')],['truncated.hyb.gz',joined.subarray(0,joined.length-530)],['junk.hyb.gz',Buffer.concat([gzip,Buffer.from('not gzip')])]]) {
  await check(name,async()=>{
   const job=await setup(new File([body],name),{importFile:new File([bytes],'imported.hyb'),records:'all'});
   job.action('run');await job.finish();
   assert.equal(job.state.hybEnergy.result,null,'a missing or damaged source must not publish an update');
   assert.match(job.state.hybEnergy.message,/failed/i);job.action('hyb');job.action('zip');assert.equal(job.downloads.length,0);
   assert.ok(job.workers.every(worker=>worker.dead));
  });
 }
 await check('failed worker',async()=>{
  const options={workerError:'toy engine failure'}, job=await setup(new File([bytes],'failed.hyb'),options);
  job.action('run');await job.finish();assert.equal(job.state.hybEnergy.result,null);assert.match(job.state.hybEnergy.message,/toy engine failure/);
  assert.ok(job.workers.every(worker=>worker.dead));
  options.workerError=null;await assertExport(job);
 });
 for(const stage of ['read','fold'])await check('cancel during '+stage,async()=>{
  let resume;
  const job=await setup(new File([joined],'cancel.hyb.gz'),{onPost({worker,reply}){if(!resume&&(stage==='read')===!!worker.parser)resume=reply;else setTimeout(reply,0);}});
  job.action('run');await wait(()=>!!resume||!job.state.hybEnergy.running);
  assert.ok(resume,'requested stage was reached');job.action('cancel');resume();await new Promise(r=>setTimeout(r,10));
  assert.equal(job.state.hybEnergy.result,null);assert.equal(job.state.hybEnergy.running,false);assert.match(job.state.hybEnergy.message,/Cancelled/);
  job.action('hyb');job.action('zip');assert.equal(job.downloads.length,0);assert.ok(job.workers.every(worker=>worker.dead));
  await assertExport(job);
 });
 await check('valid run after failures/cancellation',async()=>assertExport(await setup(new File([bytes],'recovery.hyb'))));
})().catch(error=>{console.error(error);process.exitCode=1;});
