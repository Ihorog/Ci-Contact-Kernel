'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {requestGpt}=require('../src/ci/gptContact');
const operation={id:'op-test',intent:'сі'};
const model='test-model';
const authorized=async ({operationId})=>({authorized:true,operationId});
const defaults={operation,model,apiKey:'synthetic-key',reserveSpend:authorized};
const never=async()=>{assert.fail('unexpected network call')};
test('missing authorization blocks without network',async()=>{
  assert.equal((await requestGpt({...defaults,reserveSpend:undefined,fetchImpl:never})).state,'BLOCKED');
});
test('denied spend blocks without network',async()=>{
  assert.equal((await requestGpt({...defaults,reserveSpend:async()=>({authorized:false}),fetchImpl:never})).state,'BLOCKED');
});
test('wrong operation reservation blocks',async()=>{
  assert.equal((await requestGpt({...defaults,reserveSpend:async()=>({authorized:true,operationId:'other'}),fetchImpl:never})).state,'BLOCKED');
});
test('returns verified response envelope without tools or stored response',async()=>{
  const result=await requestGpt({...defaults,fetchImpl:async(url,options)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    const body=JSON.parse(options.body);
    assert.equal(body.store,false);assert.equal(body.max_output_tokens,512);
    assert.equal(body.input,'сі');assert.equal(body.tools,undefined);
    return {ok:true,headers:{get:()=> 'req-test'},json:async()=>({id:'resp-test',status:'completed',model,usage:{input_tokens:4,output_tokens:2},output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'сі'}]}]})};
  }});
  assert.equal(result.state,'RESULT_RECEIVED');assert.equal(result.text,'сі');
  assert.equal(result.operationId,'op-test');assert.equal(result.responseId,'resp-test');
});
test('timeout is ambiguous and not retried',async()=>{
  let calls=0;const result=await requestGpt({...defaults,fetchImpl:async()=>{calls++;throw Error('timeout')}});
  assert.equal(result.state,'UNKNOWN');assert.equal(calls,1);
});
test('incomplete output is not a result',async()=>{
  const result=await requestGpt({...defaults,fetchImpl:async()=>({ok:true,json:async()=>({status:'incomplete',id:'resp-test'})})});
  assert.equal(result.state,'UNVERIFIED');
});
