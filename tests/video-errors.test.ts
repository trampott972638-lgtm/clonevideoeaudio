import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeVideoError, readVideoError, predictionFailure } from '../server/video-errors.js';
import { Kling } from '../server/kling.js';
import { AppError } from '../server/errors.js';

test('video diagnostics retain the provider reason and remove keys, signed URLs, local paths and unrelated payload fields',()=>{
  const value={detail:[{loc:['body','video'],msg:'Video duration must be at least 3 seconds',input:'private original input'}],logs:'PRIVATE LOG',headers:{Authorization:'PRIVATE HEADER'}};
  assert.equal(safeVideoError(value),'Video duration must be at least 3 seconds');
  const raw='Kling server failed r8_abc123XYZ sk-other-secret Bearer abcXYZ api_key=xyz999 https://signed.example/video.mp4?token=abc C:\\data\\private.mp4 /tmp/private.mp4 real-current-key';
  const safe=safeVideoError(raw,['real-current-key']);
  assert.match(safe,/Kling server failed/);
  for(const secret of ['r8_abc123XYZ','sk-other-secret','abcXYZ','xyz999','signed.example','private.mp4','real-current-key']) assert.equal(safe.includes(secret),false,secret);
  assert.ok(safeVideoError('x'.repeat(20000)).length<=800);
  assert.equal(safeVideoError({logs:'private',input:{token:'private'}}),'');
});

test('terminal prediction errors distinguish failure, cancellation and an absent reason without guessing billing',()=>{
  assert.match(predictionFailure({id:'x',status:'failed',error:'Upstream account credit exhausted'}),/Upstream account credit exhausted/);
  assert.match(predictionFailure({id:'x',status:'canceled'}),/cancelada/);
  assert.match(predictionFailure({id:'x',status:'failed',error:null}),/não retornou um motivo/);
  assert.doesNotMatch(predictionFailure({id:'x',status:'failed',error:null}),/Saldo insuficiente/);
});

test('HTTP error diagnostics are bounded and tolerate invalid JSON, oversized bodies and interrupted bodies',async()=>{
  assert.deepEqual(await readVideoError(Response.json({detail:'account limit reached'})),{detail:'account limit reached'});
  assert.equal(await readVideoError(new Response('<html>private proxy page</html>')),undefined);
  assert.equal(await readVideoError(new Response(JSON.stringify({detail:'x'.repeat(40000)}))),undefined);
  assert.equal(await readVideoError(new Response(new ReadableStream({start(controller){controller.error(new Error('connection lost'));}}))),undefined);
});

test('HTTP failures include status, stage and safe validation detail; paid failures are never retried',async()=>{
  let calls=0;
  const input={model:'kwaivgi/kling-v3-motion-control',mode:'std',orientation:'video',prompt:'',image:'image',video:'video'};
  const api=new Kling('current-private-token',async()=>{calls++;return Response.json({detail:[{msg:'Video format is invalid; current-private-token',input:'PRIVATE INPUT'}]},{status:422});});
  await assert.rejects(api.create(input),error=>{
    assert.ok(error instanceof AppError);assert.equal(error.status,422);assert.equal(error.uncertain,false);
    assert.match(error.message,/HTTP 422/);assert.match(error.message,/início da geração/);assert.match(error.message,/Video format is invalid/);
    assert.doesNotMatch(error.message,/current-private-token|PRIVATE INPUT/);return true;
  });assert.equal(calls,1);
});
