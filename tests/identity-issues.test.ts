import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import ts from 'typescript';
import test from 'node:test';

function javascript(file: string, before?: string) {
  let source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  if (before) source = source.slice(0, source.indexOf(before));
  return ts.transpile(source.replace(/^import [^\r\n]*;\r?\n/gm, '').replace(/export /g, ''), {target:ts.ScriptTarget.ES2022});
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const issue = {reason:'missing_from_validated_feed',sku:'PRIVATE-MISSING',variantId:'variant-1',productId:'product-1',title:'Private product',shopifyEan:'1234567890128',feedEan:null};

test('captures exact missing SKU and EAN mismatch without accepting either for writes', async () => {
  const variant = (sku:string, barcode:string, active=true) => ({id:'variant-'+sku,sku,barcode,price:'100',compareAtPrice:null,product:{id:'product-'+sku,title:'Title '+sku},inventoryItem:{id:'item-'+sku,tracked:true,inventoryLevel:active?{quantities:[{name:'available',quantity:5}]}:null}});
  const missing=variant('MISSING','1234567890128');
  const mismatch=variant('WRONG-EAN','1111111111116');
  const valid=variant('MATCH','3333333333338');
  const calls:string[]=[];
  const context=vm.createContext({Error,Map,Set,Number,String,Date,JSON,AbortSignal,URLSearchParams,setTimeout,
    process:{env:{SHOPIFY_SHOP_DOMAIN:'test.myshopify.com',SHOPIFY_CLIENT_ID:'test',SHOPIFY_CLIENT_SECRET:'test'}},
    fetch:async (url:string,init:any)=>{
      if(url.endsWith('/oauth/access_token'))return Response.json({access_token:'synthetic-only',expires_in:1000});
      const request=JSON.parse(init.body);calls.push(request.query);
      assert.ok(!request.query.includes('mutation'));
      const nodes=request.query.includes('MarelviShopifyFirst')?[missing,mismatch,valid,variant('OTHER-LOCATION','999',false)]:[valid];
      return Response.json({data:{productVariants:{nodes,pageInfo:{hasNextPage:false,endCursor:null}}}});
    },
  });
  vm.runInContext(javascript('../lib/shopify.server.ts','export async function writeShopifyUpdates'),context);
  const result=await context.findMarelviShopifyBatch([{sku:'WRONG-EAN',ean:'2222222222222'},{sku:'MATCH',ean:'3333333333338'}],null,'location',100);
  assert.equal(result.unmatchedLocationSkuCount,1);
  assert.equal(result.identityMismatchCount,1);
  assert.equal(result.unmatchedCount,2);
  assert.equal(result.matches.length,1);
  assert.equal(result.matches[0].variant.sku,'MATCH');
  assert.deepEqual(plain(result.identityIssues).map((x:any)=>[x.reason,x.sku,x.shopifyEan,x.feedEan]),[
    ['missing_from_validated_feed','MISSING','1234567890128',null],
    ['ean_mismatch','WRONG-EAN','1111111111116','2222222222222'],
  ]);
  assert.equal(calls.length,2);
});

test('keeps issue identities in private run details and preserves summary-only HTTP result', async () => {
  const updates:any[]=[];let writes=0;
  const context=vm.createContext({Error,Map,Set,Number,String,Date,JSON,URL,AbortSignal,setTimeout,
    process:{env:{MARELVI_LIVE_SYNC_ENABLED:'true',MARELVI_FEED_URL:'https://marelvi.ro/test'}},
    randomUUID:()=> 'synthetic-only',safeErrorCode:()=> 'INTERNAL_ERROR',
    configuredStockSource:()=> 'bucuresti',
    parseMarelviFeedWithQuarantine:()=>({products:[],rejectedCount:0,issues:{}}),
    fetch:async()=>Response.json({}),
    findMarelviLocation:async()=>({id:'location'}),
    findMarelviShopifyBatch:async()=>({matches:[],ambiguousSkus:[],unmatchedCount:1,unmatchedLocationSkuCount:1,identityMismatchCount:0,identityIssues:[issue],processedCount:1,nextCursor:null,cycleComplete:true}),
    writeShopifyUpdates:async()=>{writes++;throw new Error('unexpected write');},
    prisma:{
      marelviSyncState:{upsert:async()=>({}),updateMany:async()=>({count:1}),findUniqueOrThrow:async()=>({shopifyCursor:'start-cursor'}),update:async()=>({})},
      marelviSyncRun:{create:async()=>({id:'synthetic-run'}),update:async(args:any)=>{updates.push(args);return {};}},
      marelviProductSnapshot:{findMany:async()=>[],upsert:async()=>{throw new Error('unexpected snapshot write');}},
    },
  });
  vm.runInContext(javascript('../lib/sync.server.ts'),context);
  const result=await context.runMarelviSync();
  const saved=updates.find(x=>x.data.status==='completed').data.details;
  assert.deepEqual(plain(saved.identityIssues),[issue]);
  assert.equal(saved.identityIssuesCaptured,1);
  assert.equal(saved.shopifyStartCursor,'start-cursor');
  assert.equal(saved.batches[0].startCursor,'start-cursor');
  assert.equal(saved.batches[0].endCursor,null);
  assert.equal(result.unmatchedCount,1);
  assert.equal(result.unmatchedSkus,undefined,'An absent list must not be presented as an empty list.');
  assert.ok(!JSON.stringify(result).includes('PRIVATE-MISSING'));
  assert.ok(!JSON.stringify(result).includes('1234567890128'));
  assert.equal(writes,0);
});
