// Exercise the JS actually shipped in each static frontend. No network, DOM
// implementation, CDN libraries, or media host is used in these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
const el = () => ({classList:{add:noop,remove:noop}, innerHTML:'',innerText:''});
function page(tv: boolean, fns: string[], globals: Record<string,unknown> = {}) {
  const html = fs.readFileSync(tv ? 'Tv/index.html' : 'index.html','utf8');
  const world = vm.createContext({ URL, URLSearchParams, API_BASE:'https://app.invalid',
    document:{ getElementById:el }, ...globals });
  for (const fn of fns) {
    const start = html.search(new RegExp('^    (?:async )?function '+fn+'\\(', 'm'));
    assert.notEqual(start,-1,fn);
    const src = html.slice(start), end = src.search(/^    \}/m);
    assert.notEqual(end,-1,fn);
    vm.runInContext(src.slice(0,end+5),world);
  }
  return world;
}
function defer() {
  let resolve!: (v: unknown)=>void;
  const p = new Promise(r => {resolve=r});
  return {p,resolve};
}
const server = (name:string) => ({name, qualities:[{quality:'HD',stream:'https://app.invalid/stream?t='+name}]});
const response = (status:number, data:unknown) => ({status,ok:status>=200&&status<300,json:async()=>data});

for (const tv of [false,true]) {
  const label = tv?'TV':'web';
  test(label+': resolver checks HTTP, v2 media/episode and native sources, preserving confirmed empty vs outage', () => {
    const x = page(tv,['resolvedDirectServers','readResolveEnvelope','unavailableMessage']);
    const media = {type:'tv',id:10,s:2,e:3};
    const src = server('good');
    const input = {resolveVersion:2, media, ok:true,servers:[
      {name:'dead',qualities:[]},{...src,ads:true},{...src,embed:'https://retired.invalid'},
      {...src,qualities:[{stream:'https://untrusted.invalid/stream?t=a'}]},
      {...src,qualities:[{stream:'https://app.invalid/stream'}]}, src]};
    const read = (status:number,data:unknown)=>x.readResolveEnvelope(status,data,'tv',10,2,3);
    const good = read(200,input);
    assert.deepEqual(Array.from(good.servers,(s:{name:string})=>s.name), ['good']);
    for (const m of [{...media,e:2},{...media,s:1},{...media,id:11},{...media,type:'movie'}]) {
      assert.equal(read(200,{...input,media:m}).servers.length,0);
    }
    assert.equal(read(200,{...input,resolveVersion:1}).ok,false);
    assert.equal(read(200,{...input,servers:[]}).servers.length,0);
    assert.equal(read(200,{...input,servers:null}).ok,false);
    assert.equal(read(404,{...input,ok:false,error:'not_found'}).error,'not_found');
    assert.equal(read(503,{...input,ok:false,error:'upstream_unavailable'}).error,'upstream_unavailable');
    assert.equal(read(429,null).error,'rate_limited');
    assert.notEqual(x.unavailableMessage(read(404,{...input,error:'not_found'})), x.unavailableMessage(read(503,null)));
    const mov = {resolveVersion:2,ok:true,media:{type:'movie',id:7,s:null,e:null},servers:[src]};
    assert.equal(x.readResolveEnvelope(200,mov,'movie','7',null,null).servers.length,1);
    assert.equal(x.readResolveEnvelope(200,{...mov,media:{type:'movie',id:7,s:1,e:1}},'movie','7').servers.length,0);
  });

  test(label+': search discards slower previous query, distinguishes outage from confirmed empty results', async () => {
    const a=defer(), b=defer(); const grid=el(), title=el(), count=el();
    let latest:unknown, err='';
    const f = tv?'runSearch':'executeSearch';
    const x = page(tv,[f],{
      browseReqId:0,tvBrowseReqId:0,grid, tvGrid:grid,tvGridTitle:title,tvGridCount:count,
      saveRecentSearch:noop,hideSuggest:noop,renderLoading:noop,saveTvRecentSearch:noop,
      hideTvSuggest:noop,showGridView:noop,bindCards:noop,renderSearchFilterBar:noop,
      cardHtml:(i:{title:string})=>i.title, applySearchFilters:()=>{latest = JSON.stringify(x.lastSearchRaw)},
      showError:(m:string)=> {err=m},fetch:(url:string)=>url.endsWith('old')?a.p:b.p,
    });
    const old = x[f]('old'), fresh = x[f]('new');
    b.resolve(response(200,{ok:true,results:[{title:'winner'}]}));await fresh;
    a.resolve(response(503,{ok:false,results:[]})); await old;
    assert.match(String(tv?grid.innerHTML:latest),/winner/);assert.equal(err,'');
    x.fetch=async()=>response(429,{ok:false,results:[]});await x[f]('failed');
    assert.match(tv?grid.innerHTML:err,/تعذر/);assert.doesNotMatch(tv?grid.innerHTML:err,/لم يتم العثور/);
    x.fetch=async()=>response(200,{ok:true,results:[]});await x[f]('empty');
    if(tv) assert.match(grid.innerHTML,/لم يتم العثور/);else assert.equal(latest,'[]');
  });

  test(label+': catalog-only entry is visible but cannot open a player or fake a rating', () => {
    const grid=el();
    const x=page(tv,[tv?'cardHtml':'renderCards'],{
      mediaGrid:grid, sectionTitle:el(),itemsCount:el(),escHtml:(s:string)=>s,enTitleOf:()=>'',browseState:null,
      cardHref:()=>{throw Error('unmatched title must not get a playback link')}
    });
    const item={id:null,media_type:'movie',catalog_only:true,title:'Unmapped',url:'https://provider.invalid/watch'};
    let html;
    if(tv) html=x.cardHtml(item);else {x.document.getElementById=()=>null;x.renderCards([item],'title');html=grid.innerHTML}
    assert.match(html,/Unmapped/);assert.match(html,/تشغيل غير متاح/);
    assert.doesNotMatch(html,/provider\.invalid|href="|onclick=|role="button"|7\.5/);
  });

  test(label+': delayed episode-1 resolution never replaces episode 2, empty or failure is not playable',async()=>{
    const a=defer(),b=defer(), statuses:string[]=[], played:string[]=[];
    const f=tv?'playBest':'playActiveStream';
    const x=page(tv,tv?[f,'unavailableMessage']:[f,'resolveKey','activeMediaKey','unavailableMessage'],{
      tvPlaybackGeneration:0,playbackGeneration:0,selectedSeason:1,selectedEpisode:1,
      currentItem:{id:7,media_type:'tv'}, tvFrame:el(), videoIframe:el(),playerContainer:el(),
      fetchResolve:(_t:string,_id:number,_s:number,e:number)=>e===1?a.p:b.p,
      showPlayerStatus:(m:string)=>statuses.push(m),renderServerControls:noop,resetPlayer:noop,
      openTvPlayerWrap:noop,readTvPrefServerMap:()=>({}),updateTvResumeButton:noop,enterFullscreen:noop,
      readPrefServerMap:()=>({}),hideModalBackdrop:noop, syncDownloadButtonState:noop,
      clearTimeout:noop,setTimeout:()=>1,
    });
    x.retirePlayback=()=>{x.playbackGeneration++;x.currentServers=[]};
    x[tv?'playActiveStream':'playSelected']=()=>played.push(x.currentServers[x.selectedServerIdx].name);
    const one=x[f]();x.selectedEpisode=2;const two=x[f]();
    b.resolve({ok:true,servers:[server('ep2')]});await two;
    a.resolve({ok:true,servers:[server('ep1')]});await one;
    assert.deepEqual(played,['ep2']); assert.equal(x.currentServers[0].name,'ep2');
    for(const [result,text] of [[{ok:true,servers:[]},/لا يوجد/],[{ok:false,error:'upstream_unavailable',servers:[]},/تعذّر/],[null,/تعذّر/]] as const){
      x.fetchResolve=async()=>result;await x[f]();assert.equal(x.currentServers.length,0);
      assert.match(statuses.at(-1)!,text);assert.deepEqual(played,['ep2']);
    }
  });

  test(label+': failover tries the earlier surviving direct server before exhaustion',()=>{
    const list=[server('first'),server('second')], plays:string[]=[], errors:string[]=[];
    const f=tv?'tryNextQualityOrFallback':'skipToNextServer';
    const x=page(tv,[f],{currentServers:list,selectedServerIdx:1,selectedQualityIdx:0,
      captureTvResume:noop,tvTriedServers:new Set(),renderServerControls:noop,
      clearServerWatchdogs:noop,clearNativePlayTimeout:noop,triedServerIdx:new Set(),
      captureCurrentPlaybackTime:noop,showToast:noop,resetPlayer:noop,videoIframe:el(),showPlayerStatus:(m:string)=>errors.push(m),
    });
    x.selectedServer=()=>x.currentServers[x.selectedServerIdx];
    x[tv?'playActiveStream':'playSelected']=()=>plays.push(x.selectedServer().name);
    x[f]('dead');assert.deepEqual(plays,['first']);x[f]('dead');assert.equal(errors.length,1);
    assert.deepEqual(plays,['first']);
  });
}

test('web: leaving the item while server-health ranking is pending does not start its stream',async()=>{
  const pens=defer(),played:string[]=[];
  const x=page(false,['playActiveStream','resolveKey','activeMediaKey'],{
    playbackGeneration:0,selectedSeason:0,selectedEpisode:0,currentItem:{id:3,media_type:'movie'},
    playerContainer:el(),hideModalBackdrop:noop, showPlayerStatus:noop,setTimeout:noop,clearTimeout:noop,
    fetchResolve:async()=>({ok:true,servers:[server('slow'),server('next')]}),fetchServerPenalties:()=>pens.p,
    rankServersByReports:(s:unknown)=>s,playSelected:()=>played.push('played'),
  });
  x.retirePlayback=()=>{x.playbackGeneration++;x.currentServers=[]};
  const p=x.playActiveStream();await Promise.resolve();await Promise.resolve();
  x.currentItem=null;x.retirePlayback();pens.resolve({});await p;
  assert.deepEqual(played,[]);assert.equal(x.currentServers.length,0);
});

for (const tv of [false,true]) {
  test((tv?'TV':'web')+': expired native timeout cannot interrupt a newer title',()=>{
    let callback=()=>{},failed=0;
    const x=page(tv,['armNativePlayTimeout'],{
      clearNativePlayTimeout:noop,setTimeout:(f:()=>void)=>{callback=f;return 1},
      tvPlaybackGeneration:1,playbackGeneration:1,nativeActive:true,
      tvVideo:{readyState:0},videoNative:{readyState:0},
      fallbackTvDirectOrNext:()=>failed++,fallbackFromDirectToProxyOrNext:()=>failed++,
    });
    x.armNativePlayTimeout();x.tvPlaybackGeneration++;x.playbackGeneration++;callback();assert.equal(failed,0);
    x.armNativePlayTimeout();callback();assert.equal(failed,1);
  });

  test((tv?'TV':'web')+': browse preserves distinct unmatched titles and does not interpret service failure as an empty category',async()=>{
    const merge=tv?'mergeUniqueTvItems':'mergeUniqueBrowseItems', list=tv?'fetchTvBrowsePage':'fetchBrowsePage';
    const first={id:null,catalog_only:true,media_type:'movie',title:'Alpha',providerUrl:'https://catalog.invalid/alpha'};
    const second={...first,title:'Beta',providerUrl:'https://catalog.invalid/beta'};
    const x=page(tv,[merge,list],{fetch:async()=>response(200,{ok:true,results:[first,second]})});
    assert.equal((await x[list]({type:'movie'},1)).results.length,2);
    assert.equal(x[merge]([first],[first,second]).length,2);
    x.fetch=async()=>response(503,{ok:false,results:[]}); await assert.rejects(x[list]({type:'movie'},1),/browse_failed/);
    x.fetch=async()=>response(200,{results:{}}); await assert.rejects(x[list]({type:'movie'},1),/browse_failed/);
  });
}

test('web: in-flight resolve coalesces by media+season+episode, success cache expires and does not cache service failures',async()=>{
  const media={type:'tv',id:7,s:1,e:1};const hit={resolveVersion:2,media,ok:true,servers:[server('episode')]};
  const a=defer();let calls=0;
  const x=page(false,['readResolveEnvelope','resolvedDirectServers','resolveKey','activeMediaKey','fetchResolve'],{
    currentItem:{media_type:'tv',id:7},selectedSeason:1,selectedEpisode:1,
    AbortController,setTimeout:()=>1,clearTimeout:noop,lastResolved:null,inflightResolves:new Map(),
    RESOLVE_REUSE_OK_MS:30*60*1000,fetch:()=>{calls++;return a.p},
  });
  const one=x.fetchResolve('tv',7,1,1), two=x.fetchResolve('tv',7,1,1);
  assert.equal(calls,1);a.resolve(response(200,hit));assert.equal((await one).servers.length,1);await two;
  await x.fetchResolve('tv',7,1,1);assert.equal(calls,1);
  x.lastResolved.at-=31*60*1000;x.fetch=async()=>{calls++;return response(503,{...hit,ok:false,servers:[]})};
  assert.equal((await x.fetchResolve('tv',7,1,1)).error,'upstream_unavailable');
  assert.equal((await x.fetchResolve('tv',7,1,1)).error,'upstream_unavailable');assert.equal(calls,3);
  x.selectedEpisode=2; x.fetch=async()=>response(200,hit);
  assert.equal((await x.fetchResolve('tv',7,1,2)).ok,false);
});
