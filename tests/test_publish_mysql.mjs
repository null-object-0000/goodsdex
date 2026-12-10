import test from 'node:test';
import assert from 'node:assert/strict';
import {plan,hash,publishHistory,publish} from '../scripts/publish_mysql.mjs';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {atourIdentity} from '../scripts/atour-name-update.mjs';
import {hpIdentity} from '../scripts/hp-name-update.mjs';
test('Atour title updates require a fresh official observation bound to the unchanged SPU and SKU',()=>{
  const {before,after}=JSON.parse(readFileSync(new URL('./fixtures/atour-name-update.json',import.meta.url)));
  const baseline={rows:[{id:before.id,sha256:hash(before),identity:{name:before.name,...atourIdentity(before)}}]};
  assert.deepEqual(plan([after],baseline),[after]);
  for(const damage of [r=>delete r.name_evidence,r=>r.name_evidence.sku.spuId++,r=>r.name_evidence.detail.spuName='其它商品',r=>r.sku_id++,r=>r.name='其它商品',r=>r.name_evidence.captured_at=before.captured_at,r=>r.name_evidence.source_url='https://example.com/']){
    const row=structuredClone(after);damage(row);
    assert.throws(()=>plan([row],baseline),/Source identity changed/);
  }
  assert.throws(()=>plan([after],{rows:[{id:before.id,sha256:hash(before),identity:{name:before.name}}]}),/Source identity changed/,'old server must be upgraded before a renamed source can publish');
});
test('No-op publications transmit zero product records; canonical key order is stable',()=>{
  const row={id:'CN:mi_cn:1',name:'小米音箱',params:{颜色:'白色'}};
  assert.equal(hash(row),hash({params:{颜色:'白色'},name:'小米音箱',id:row.id}));
  assert.deepEqual(plan([row],{rows:[{id:row.id,sha256:hash(row),identity:{name:row.name}}]}),[]);
});
test('Preflight rejects contaminated identities before uploading any batches',()=>{
  const row={id:'CN:mi_cn:1',name:'太阳能摄像机'};
  assert.throws(()=>plan([row],{rows:[{id:row.id,sha256:'old',identity:{name:'小米音箱'}}]}),/Source identity changed/);
});

test('Image uploads start only after verified shards pass the source identity guard',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'mysql-images-'));t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(path.join(root,'detail'));
  const row={id:'CN:mi_cn:1',name:'太阳能摄像机',image:'https://cdn.cnbj1.fds.api.mi-img.com/new.png'};
  const bytes=Buffer.from(JSON.stringify({[row.id]:row}));await writeFile(path.join(root,'detail/00.json'),bytes);
  await writeFile(path.join(root,'meta.json'),JSON.stringify({files:{'detail/00.json':{sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length}}}));
  let images=0;const fetchImpl=async()=>({ok:true,json:async()=>({rows:[{id:row.id,sha256:'old',identity:{name:'小米音箱'}}]})});
  await assert.rejects(publish({root,baseUrl:'https://api.example.test',token:'a'.repeat(64),fetchImpl,mirrorImages:async()=>images++}),/Source identity changed/);
  assert.equal(images,0);
});
test('Additions and price updates produce deltas, absent source IDs are retained',()=>{
  const row={id:'CN:mi_cn:1',name:'小米音箱',price:199};
  assert.deepEqual(plan([row],{rows:[{id:row.id,sha256:'old',identity:{name:row.name}},{id:'retained',sha256:'old'}]}),[row]);
});
test('Large product envelopes are split and importer errors retain a redacted reason',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'mysql-large-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'detail'));
  const rows=Array.from({length:6},(_,i)=>({id:'apple:'+i,name:'Mac '+i,source:'x'.repeat(1_700_000)}));
  const bytes=Buffer.from(JSON.stringify(Object.fromEntries(rows.map(row=>[row.id,row]))));
  await writeFile(path.join(root,'detail/00.json'),bytes);
  await writeFile(path.join(root,'meta.json'),JSON.stringify({files:{'detail/00.json':{sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length}}}));
  const token='a'.repeat(64);
  const uploads=[];
  const delays=[];
  const fetchImpl=async (url,options)=>{
    if(url.pathname.endsWith('/baseline'))return Response.json({rows:[],version:'original'});
    const payload=gunzipSync(options.body);
    assert.ok(payload.length<8*1024*1024);
    uploads.push(JSON.parse(payload));
    if(uploads.length===1)throw new TypeError('fetch failed',{cause:{code:'ECONNRESET'}});
    if(uploads.length<=3)return new Response('Gateway Timeout',{status:504});
    if(uploads.length===4)return Response.json({version:'updated'});
    return Response.json({error:'Query inactivity timeout\n'+token},{status:400});
  };
  await assert.rejects(publish({root,baseUrl:'https://api.example.test',token,fetchImpl,retryWait:async ms=>delays.push(ms)}),
    /HTTP 400 · Query inactivity timeout \[REDACTED\]/);
  assert.deepEqual(uploads.slice(0,4),Array(4).fill(uploads[0]));
  assert.deepEqual(delays,[5000,10000,20000]);
  assert.deepEqual(uploads.slice(-2).map(batch=>[batch.base_version,batch.rows.length]),[['original',3],['updated',3]]);
});
test('Price history sends stable compressed chunks and only the appended tail on the next run',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'mysql-history-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'price-history'));const name='price-history/2026-11.jsonl.gz';
  const rows=Array.from({length:2001},(_,i)=>JSON.stringify({gid:'CN:mi_cn:1',at:new Date(Date.UTC(2026,10,8,0,0,i)).toISOString(),price:100+i,currency:'CNY',price_type:'price'}));
  const save=async()=>{const wire=gzipSync(rows.join('\n')+'\n');await writeFile(path.join(root,name),wire);return {price_history:{files:{[name]:{sha256:createHash('sha256').update(wire).digest('hex'),bytes:wire.length}}}};};
  const baseline={historyFiles:[]},requests=[];
  const request=async(kind,body)=>{assert.equal(kind,'history');requests.push(body);baseline.historyFiles.push(body.sha256);return {ok:true};};
  let meta=await save();assert.equal((await publishHistory({root,meta,baseline,request,dryRun:false})).chunks,2);
  assert.equal((await publishHistory({root,meta,baseline,request,dryRun:false})).chunks,0);
  rows.push(JSON.stringify({gid:'CN:mi_cn:1',at:'2026-11-08T02:00:00Z',price:20,currency:'CNY',price_type:'price'}));meta=await save();
  assert.equal((await publishHistory({root,meta,baseline,request,dryRun:false})).chunks,1);
  assert.equal(requests.at(-1).jsonl.trim().split('\n').length,2);
});

test('HP name corrections bind the same SKU to fresh matching context, specification and derived configuration',()=>{
 const {before,after}=JSON.parse(readFileSync(new URL('./fixtures/hp-name-update.json',import.meta.url)));
 const baseline={rows:[{id:before.id,sha256:hash(before),identity:{name:before.name,product_id:before.product_id,...hpIdentity(before)}}]};
 assert.deepEqual(plan([after],baseline),[after]);
 for(const damage of [r=>delete r.name_evidence,r=>r.name_evidence.context_sku='OTHERPA',r=>r.name_evidence.specs['CPU型号']='wrong',r=>r.name='different computer',r=>r.fetched_at=before.fetched_at,r=>r.product_id+='another']){
  const row=structuredClone(after);damage(row);assert.throws(()=>plan([row],baseline),/Source identity changed/);
 }
});
