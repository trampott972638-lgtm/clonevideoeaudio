import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ElevenLabs} from '../server/elevenlabs.js';
import {AppError} from '../server/errors.js';
import {elevenLabsFailure} from '../server/elevenlabs-errors.js';

test('ElevenLabs diagnostics explain legacy HTTP 400 quota/voice limits without exposing provider content',async()=>{
  for(const [code,expected] of [['quota_exceeded',/cota.*esgotada/],['too_many_voices',/limite de vozes/],['audio_too_short',/curto demais/]] as const){
    let calls=0;
    const api=new ElevenLabs('private-key',async url=>{
      calls++;assert.equal(String(url),'https://api.elevenlabs.io/v1/voices/add');
      return Response.json({detail:{status:code,message:'PRIVATE USER CONTENT private-key',request_id:'request-123'},input:'PRIVATE BODY'},{status:400});
    });
    await assert.rejects(api.clone('zaza','local-id',[]),error=>{
      assert.ok(error instanceof AppError);assert.equal(error.status,502);assert.equal(error.uncertain,false);
      assert.match(error.message,/Clonagem de voz/);assert.match(error.message,expected);assert.match(error.message,/HTTP 400/);assert.ok(error.message.includes(code));assert.match(error.message,/request-123/);
      assert.doesNotMatch(error.message,/PRIVATE|private-key/);return true;
    });assert.equal(calls,1);
  }
});
test('modern code takes precedence over legacy status and exposes only safe field/request identifiers',async()=>{
  const message=await elevenLabsFailure(Response.json({detail:{code:'missing_required_field',status:'quota_exceeded',param:'files',request_id:'req_123',message:'private words',input:'secret bytes'}},{status:422}),'/v1/voices/add','Fallback','secret');
  assert.match(message,/campo obrigatório/);assert.match(message,/Campo: files/);assert.match(message,/req_123/);assert.doesNotMatch(message,/cota|private|secret/);
  const unknown=await elevenLabsFailure(Response.json({detail:{code:'new_provider_error',message:'private words',param:'a private field'}},{status:400,headers:{'request-id':'header-id'}}),'/v1/voice-changer/voice','Recusa do provedor.','secret');
  assert.match(unknown,/Conversão de voz/);assert.match(unknown,/Recusa do provedor/);assert.match(unknown,/new_provider_error/);assert.match(unknown,/header-id/);assert.doesNotMatch(unknown,/private/);
});
test('generic clone rejection includes the actual provider message without guessing the cause or resubmitting',async()=>{
  let calls=0;
  const api=new ElevenLabs('secret-key',async(_url,init)=>{
    const description=(init!.body as FormData).get('description');
    calls++;return Response.json({detail:{status:'bad_request',message:`The uploaded sample could not be decoded. name=zaza; secret-key; https://private.example/token; sk_leakedcredential; user@example.com; "private quoted value"; /data/private/file; description=${description}`,request_id:'b2cc2f5a1671b4ebfe18317ef68e5531'},input:'PRIVATE INPUT',logs:'PRIVATE LOGS'},{status:400});
  });
  await assert.rejects(api.clone('zaza','local-id',[]),error=>{
    assert.ok(error instanceof AppError);assert.equal(error.uncertain,false);
    assert.match(error.message,/Motivo informado pela ElevenLabs: The uploaded sample could not be decoded/);
    assert.match(error.message,/bad_request/);assert.match(error.message,/b2cc2f5a1671b4ebfe18317ef68e5531/);
    assert.doesNotMatch(error.message,/secret-key|private\.example|sk_leakedcredential|user@example|private quoted|\/data\/private|zaza|local-id|PRIVATE/);return true;
  });assert.equal(calls,1);
  const missing=await elevenLabsFailure(Response.json({detail:{code:'bad_request'}},{status:400}),'/v1/voices/add','Dados recusados.','secret');
  assert.doesNotMatch(missing,/Motivo informado|segundos|saldo/);
  const tts=await elevenLabsFailure(Response.json({detail:{code:'bad_request',message:'PRIVATE SPOKEN TEXT'}},{status:400}),'/v1/text-to-speech/voice','Dados recusados.','secret');
  assert.doesNotMatch(tts,/PRIVATE|Motivo informado/);
});
test('HTML, oversized, broken and malicious provider diagnostics retain a safe fallback and never retry paid calls',async()=>{
  const bodies=[
    ()=>new Response('<html>private content</html>',{status:500}),
    ()=>Response.json({detail:{code:'x_'.repeat(30000),message:'private content'}},{status:500}),
    ()=>Response.json({detail:{code:'sk_private_key',status:'PRIVATE CONTENT',request_id:'secret-key'}},{status:500}),
    ()=>new Response(new ReadableStream({start(controller){controller.error(new Error('private error'));}}),{status:500}),
  ];
  for(const body of bodies){
    let calls=0;const api=new ElevenLabs('secret-key',async()=>{calls++;return body();});
    await assert.rejects(api.clone('name','id',[]),error=>{
      assert.ok(error instanceof AppError);assert.equal(error.uncertain,true);assert.match(error.message,/HTTP 500/);assert.doesNotMatch(error.message,/private|secret-key|<html>|PRIVATE/);return true;
    });assert.equal(calls,1);
  }
});
test('a stalled error body is canceled and returns diagnostics within a bounded time',async()=>{
  let canceled=false;
  const body=new ReadableStream<Uint8Array>({cancel(){canceled=true;}}),started=Date.now();
  const message=await elevenLabsFailure(new Response(body,{status:400}),'/v1/voices/add','Dados recusados.','secret');
  assert.match(message,/Dados recusados.*HTTP 400/);assert.ok(Date.now()-started<8000);assert.equal(canceled,true);
});
