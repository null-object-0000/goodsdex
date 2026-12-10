/* Anonymous official H5 reader. Never persists headers, cookies, storage or tokens. */
const fs = require('node:fs');
const STOREFRONT = 'https://h5mall.yaduo.com';
const STORE_SCRIPTS = 'https://ack-frontend-oss.yaduo.com';
const STORE_API = 'https://api-shoppingmall.yaduo.com';
const READ_PATHS = new Set([
 '/common/getPublicKey/v1', '/index/getConfig',
 '/goods/spu/pageByParam', '/goods/spu/pageByParam/v1',
 '/goods/spu/getNewDetailById', '/goods/spu/getNewDetail/v1',
 '/goods/sku/getGoodsSkuPanelBySpuId', '/goods/sku/getGoodsSkuPanel/v1',
]);
function skipResource(url, type) {
 const u = new URL(url);
 if (u.origin === STOREFRONT) return !['document', 'script'].includes(type);
 if (u.origin === STORE_SCRIPTS) return type !== 'script' || !u.pathname.startsWith('/static-all/atour-planet-h5/');
 return u.origin !== STORE_API;
}
function saveBusiness(out, value) {
 const check=x=>{if(Array.isArray(x))x.forEach(check);else if(x&&typeof x==='object')for(const [k,v] of Object.entries(x)){
  if(/cookie|token|authorization|unionid/i.test(k))throw Error('Credential-bearing payload must not be stored');
  check(v);
 }};
 check(value);fs.writeFileSync(out,JSON.stringify(value,null,2)+'\n');
}
async function capture(out) {
 const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined,headless:true,args:['--no-sandbox']});
 try {
  const context=await browser.newContext();
  // Stylesheets and third-party scripts can delay page events from overseas
  // runners. Only the official page, its JS bundles and catalogue reads matter.
  await context.route('**/*', async route => {
   if (skipResource(route.request().url(), route.request().resourceType())) await route.abort();
   else await route.continue();
  });
  let chain=Promise.resolve(), last=0; const requests=[];
  await context.route('https://api-shoppingmall.yaduo.com/**', async route=>{
   // Only storefront reads used by the official anonymous page are permitted.
   const req=route.request(), u=new URL(req.url());
   if (!READ_PATHS.has(u.pathname) || !['GET', 'POST'].includes(req.method())) {await route.abort();return;}
   const previous=chain; let done; chain=new Promise(r=>done=r);
   await previous;
   try {
    await new Promise(r=>setTimeout(r,Math.max(0,last+2105-Date.now())));
    last=Date.now();
    const headers={...req.headers()};
    for(const k of Object.keys(headers)) if(/cookie|token|authorization|unionid/i.test(k)) delete headers[k];
    requests.push({url:u.origin+u.pathname,method:req.method(),started_at:new Date(last).toISOString()});
    await route.continue({headers});
   } finally {done();}
  });
  const page=await context.newPage();
  const failedResources=new Set();
  page.on('requestfailed', req=>{
   const url=new URL(req.url());
   if(!skipResource(req.url(),req.resourceType()) && failedResources.size<10)
    failedResources.add(`${url.origin}${url.pathname}: ${req.failure()?.errorText || 'request failed'}`);
  });
  page.on('response', response=>{
   const u=new URL(response.url());
   if(u.hostname==='api-shoppingmall.yaduo.com'){
    const record=requests.find(r=>r.url===u.origin+u.pathname && r.status===undefined);
    if(record)record.status=response.status();
   }
  });
  try {
   const landing=await page.goto(STOREFRONT+'/',{waitUntil:'commit',timeout:30000});
   if(!landing?.ok())throw Error(`Atour storefront HTTP ${landing?.status()}`);
   await page.waitForFunction(()=>{
    if(!window.webpackJsonp)return false;
    if(!window.atourRequire)window.webpackJsonp.push([[991239],{},r=>window.atourRequire=r]);
    try{window.atourApi=window.atourRequire(5251);return typeof window.atourApi.pg==='function';}catch{return false;}
   },null,{timeout:60000});
  } catch (error) {
   if(failedResources.size)console.error([...failedResources].join('\n'));
   throw error;
  }
  const call=async(method,args)=>{
   for(let attempt=0;attempt<3;attempt++){
    try{return await page.evaluate(async({method,args})=>await window.atourApi[method](args),{method,args});}
    catch(error){
     if(attempt===2)throw error;
     await new Promise(resolve=>setTimeout(resolve,3000*(attempt+1)));
    }
   }
  };
  const pages=[];
  const first=await call('pg',{pageNo:1,pageSize:20});pages.push(first);
  for(let n=2;n<=first.pageInfo.totalPage;n++) pages.push(await call('pg',{pageNo:n,pageSize:20}));
  const products=pages.flatMap(p=>p.data).filter(p=>p.spuName.startsWith('亚朵星球 '));
  const entries=[];
  for(const p of products){
   const panel=await call('JV',{spuId:p.id});
   const detail=await call('Ec',{spuId:p.id});
   entries.push({listing:p,panel,detail,captured_at:new Date().toISOString()});
   console.log(p.id,p.spuName,panel.skuVOS.length);
   // Persist business objects only; no request/response envelopes or browser state.
   saveBusiness(out,{complete:false,pages,entries,requests});
  }
  saveBusiness(out,{complete:true,pages,entries,requests,captured_at:new Date().toISOString()});
 }finally{await browser.close();}
}
module.exports = {READ_PATHS, skipResource};
if (require.main === module) {
 const out = process.argv[2];
 if (!out) throw Error('Output JSON required');
 capture(out).catch(e=>{console.error(e);process.exitCode=1;});
}
