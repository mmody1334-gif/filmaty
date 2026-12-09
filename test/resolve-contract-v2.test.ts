import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { AkwamProvider } from "../src/providers/akwam.ts";
import { ALL_PROVIDERS } from "../src/providers/index.ts";
import type { Candidate, MediaDetails } from "../src/providers/types.ts";
import { matchesKnownTitles, prefixTitleDigitsOk, validateDirectUrl } from "../src/engine/resolve.ts";

const meta = { id: 151, title: "Amber Lake Part 2", original_title: "Amber Lake Part 2", release_date: "2020-05-15" };
const candidate: Candidate = {
  id: "a", site: "akwam", siteLabel:"fixture", kind: "movie", year: 2020,
  url: "https://catalogue.invalid/title-a", title: meta.title,
};
const source = (url:string) => ({ url, kind:"mp4" as const, name:"test", quality:"720p" });

function context() {
  const map = new Map<string,string>();
  const env: any = {
    CACHE: { get: async (k:string) => map.get(k) ?? null, put: async(k:string,v:string) => {map.set(k,v);} },
    PROVIDERS_DISABLED: ALL_PROVIDERS.filter(p=>p.id!=="akwam").map(p=>p.id).join(","),
    TMDB_KEY:"test", SIGNING_SECRET:"fixture-signing-secret", PUBLIC_BASE:"https://api.invalid",
  };
  const hit = async (path:string="/api/resolve?type=movie&id=151") => {
    const r = await worker.fetch(new Request("https://api.invalid"+path),env,{} as any);
    return {status:r.status, data:await r.json() as any};
  };
  return {env, hit, map};
}

test("positive media evidence requires a body: image, empty video and generic bytes are not streams", async t=>{
  const get=t.mock.method(globalThis,"fetch",async()=>new Response(""));
  for (const [mime, bytes, expected] of [
    ["image/png",new Uint8Array([137,80,78,71]),false],
    ["video/mp4",new Uint8Array(0),false],
    ["video/mp4",new TextEncoder().encode("<html>ad</html>"),false],
    ["application/octet-stream",new Uint8Array([1,2,3,4,5,6]),false],
    ["application/octet-stream",new Uint8Array([0,0,0,24,102,116,121,112,105,115,111,109]),true],
  ] as const) {
    get.mock.mockImplementation(async()=>new Response(bytes,{status:206,headers:{"content-type":mime}}));
    assert.equal(await validateDirectUrl("https://cdn.invalid/m.mp4"),expected,mime);
  }
});

test("movie matcher keeps installment labels, digits and parenthesized subtitles",()=>{
  for (const [a,b] of [["Glass Harbor Part 2","Glass Harbor Part 1"],["رحلة (الجزء الثاني)","رحلة (الجزء الأول)"],["North Wind (East)","North Wind (West)"]]) {
    assert.equal(matchesKnownTitles(a,[b],"movie"),false);
  }
  assert.equal(prefixTitleDigitsOk("Glass Harbor","Glass Harbor Part Two","movie"),false);
  assert.equal(matchesKnownTitles("Series X (Season 2)",["Series X"],"series"),true);
});

test("metadata 503 is retryable without caching; recovered 404 is an authoritative miss",async t=>{
  let state=503;
  t.mock.method(globalThis,"fetch",async()=>new Response(null,{status:state}));
  const {hit,map}=context();
  const first = await hit();
  assert.equal(first.status,503); assert.equal(first.data.error,"upstream_unavailable"); assert.deepEqual(first.data.servers,[]);
  assert.equal([...map.keys()].some(k=>k.startsWith("srv14:")),false);
  state=404;
  const miss=await hit();
  assert.equal(miss.status,404);assert.deepEqual(miss.data.media,{type:"movie",id:151,s:null,e:null});assert.equal(miss.data.resolveVersion,2);
});

test("upstream outage at provider search yields 503, not cached absence or fabricated embeds",async t=>{
  t.mock.method(globalThis,"fetch",async(u:any)=>String(u).includes("themoviedb")?Response.json(meta):new Response(null,{status:503}));
  const {hit,map}=context();const r=await hit();
  assert.equal(r.status,503);assert.deepEqual(r.data.servers,[]);
  assert.equal([...map.keys()].some(k=>k.startsWith("srv14:")),false);
});

test("reject mismatched details/file and try later declared sources before marking unavailable",async t=>{
  const p=ALL_PROVIDERS.find((x): x is AkwamProvider => x instanceof AkwamProvider)!;
  const fetchMock=t.mock.method(globalThis,"fetch",async(url:any)=>String(url).includes("themoviedb")
    ? Response.json(meta) : new Response(new Uint8Array([0,0,0,24,102,116,121,112]),{status:206,headers:{"content-type":"video/mp4"}}));
  let title = "Different Movie"; const tested:string[]=[];
  t.mock.method(p,"search",async()=>[candidate]);
  t.mock.method(p,"getDetails",async():Promise<MediaDetails>=>({candidate, title,kind:"movie",year:2020,seasons:[],sources:["bad","wrong-file","good"].map(s=>source("https://watch.invalid/"+s))}));
  t.mock.method(p,"resolveStreams",async(u:string)=>{
    tested.push(u.split("/").pop()!);
    if(u.endsWith("/bad"))return [];
    const film = u.endsWith("/wrong-file")?"Amber.Lake.Part.1":"Amber.Lake.Part.2";
    return [{directVideoUrl:"https://cdn.invalid/"+film+".2020.720p.mp4",quality:"720p"}];
  });
  let result=await context().hit();
  assert.equal(result.status,404);assert.deepEqual(result.data.servers,[]);assert.deepEqual(tested,[]);
  title=meta.title;
  result=await context().hit();
  assert.equal(result.status,200);assert.deepEqual(tested,["bad","wrong-file","good"]);
  assert.equal(result.data.servers.length,1);assert.equal(result.data.servers[0].embed,undefined);
  assert.ok(result.data.stream.includes("/stream?t="));
  assert.equal(result.data.resolveVersion,2);assert.deepEqual(result.data.media,{type:"movie",id:151,s:null,e:null});
  assert.ok(fetchMock.mock.callCount()>=2);
});

test("Kotlin metadata contract only permits the intended additional paths/append",async t=>{
  const calls:URL[]=[];
  t.mock.method(globalThis,"fetch",async(u:any)=>{calls.push(new URL(String(u)));return Response.json({id:151});});
  const {hit}=context();
  for (const path of ["/movie/151","/tv/151"]) {
    assert.equal((await hit("/api/tmdb?path="+encodeURIComponent(path)+"&append=credits,similar")).status,200);
    assert.equal(calls.at(-1)!.searchParams.get("append_to_response"),"credits,similar");
  }
  assert.equal((await hit("/api/tmdb?path=/movie/now_playing")).status,200);
  const n=calls.length;
  assert.equal((await hit("/api/tmdb?path=/tv/now_playing")).status,400);
  assert.equal((await hit("/api/tmdb?path=/movie/now_playing&append=credits,similar")).status,400);
  assert.equal((await hit("/api/tmdb?path=/tv/151&append=unlisted")).status,400);
  assert.equal(calls.length,n);
});
