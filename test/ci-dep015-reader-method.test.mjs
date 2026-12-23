import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const method=await readFile(new URL('../ops/ci-review-reader/CI-DEP-015.method.txt',import.meta.url),'utf8');
const wrapped='const sha=/^[a-f0-9]{40}$/;const read=(env,repo,path)=>env.fixture(repo,path);export default class Reader{constructor(env){this.env=env;}'+method+'}';
const {default:Reader}=await import('data:text/javascript;base64,'+Buffer.from(wrapped).toString('base64'));
const accepted='bdc7ed4a6affef4573bbefaffe5a8877b04c2c2d';
const head='a'.repeat(40), bytes=Buffer.from('# AGENTS.md\n§1.16\n');
const blob=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
const digest=createHash('sha256').update(bytes).digest('hex');
const file={path:'AGENTS.md',type:'file',encoding:'base64',sha:blob,size:bytes.length,content:bytes.toString('base64')};
const make=(transform=x=>x)=>{
 const calls=[];
 const env={CI_GITHUB_READ_TOKEN:'TEST_ONLY',fixture:async(repo,path)=>{
   calls.push(path);assert.equal(repo,'Ihorog/Ci-Contact-Kernel');
   if(path==='/git/ref/heads/main')return {ref:'refs/heads/main',object:{sha:head,type:'commit'}};
   assert.ok([head,accepted].some(x=>path==='/contents/AGENTS.md?ref='+x));
   return transform(file,path);
 }};
 return {calls,reader:new Reader(env)};
};
test('fixed read-only RPC returns only hashes and observed revision',async()=>{
 const {calls,reader}=make();const r=await reader.readCiAgents116();
 assert.deepEqual(r,{head,accepted_commit_sha:accepted,current:{blob_sha:blob,content_sha256:digest,section_present:true},accepted:{blob_sha:blob,content_sha256:digest,section_present:true}});
 assert.equal(calls.length,3);
});
test('no reader credential fails closed',async()=>{
 const reader=new Reader({fixture:()=>assert.fail('unexpected read')});
 await assert.rejects(reader.readCiAgents116(),/private reader not configured/);
});
test('tampered bytes fail even if remote SHA is claimed unchanged',async()=>{
 const {reader}=make(f=>({...f,content:Buffer.alloc(bytes.length,65).toString('base64')}));
 await assert.rejects(reader.readCiAgents116(),/github_revision_mismatch/);
});
test('transport denial cannot become successful readback',async()=>{
 const reader=new Reader({CI_GITHUB_READ_TOKEN:'TEST_ONLY',fixture:()=>{throw Error('reader_http_403')}});
 await assert.rejects(reader.readCiAgents116(),/reader_http_403/);
});
