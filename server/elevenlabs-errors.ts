// Prefer structured identifiers and our own explanations. Generic clone
// rejections also need the provider's reason, with private values redacted.
const reasons:Record<string,string>={
  quota_exceeded:'A cota da conta ElevenLabs foi esgotada. Confira o saldo e os limites da chave.',
  insufficient_credits:'O saldo da conta ElevenLabs é insuficiente para esta operação.',
  invalid_api_key:'A chave ElevenLabs é inválida. Confira a configuração do servidor.',
  missing_permissions:'A chave ElevenLabs não tem permissão para esta operação.',
  voice_not_found:'A voz selecionada não foi encontrada na ElevenLabs.',
  too_many_voices:'O limite de vozes da conta ElevenLabs foi atingido. Confira os espaços disponíveis no seu plano.',
  voice_limit_reached:'O limite de vozes da conta ElevenLabs foi atingido. Confira os espaços disponíveis no seu plano.',
  can_not_use_instant_voice_cloning:'A conta ElevenLabs não permite clonagem instantânea. Confira o plano e as permissões.',
  audio_too_short:'A ElevenLabs considerou o áudio curto demais. Use amostras com mais fala nítida.',
  audio_too_long:'A duração do áudio excede o limite aceito pela ElevenLabs.',
  invalid_audio:'A ElevenLabs não conseguiu validar o conteúdo do áudio.',
  invalid_audio_format:'A ElevenLabs não aceitou o formato do áudio.',
  invalid_file:'A ElevenLabs não aceitou um dos arquivos enviados.',
  invalid_parameters:'A ElevenLabs recusou um ou mais parâmetros da solicitação.',
  missing_required_field:'A ElevenLabs informou que falta um campo obrigatório.',
  invalid_voice_settings:'A ElevenLabs recusou as configurações da voz.',
  max_character_limit_exceeded:'O texto ultrapassou o limite de caracteres aceito pela ElevenLabs.',
  text_too_long:'O texto ultrapassou o limite aceito pela ElevenLabs.',
  rate_limit_exceeded:'O limite de requisições da ElevenLabs foi atingido. Aguarde antes de tentar novamente.',
  concurrent_limit_exceeded:'O limite de operações simultâneas da ElevenLabs foi atingido.',
  too_many_concurrent_requests:'O limite de operações simultâneas da ElevenLabs foi atingido.',
  detected_unusual_activity:'A ElevenLabs restringiu esta operação por atividade incomum. Confira sua conta.',
};
async function errorBody(response:Response):Promise<any>{
  const reader=response.body?.getReader();if(!reader)return undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('timeout')),5000);});
  try{
    const chunks:Uint8Array[]=[];let size=0;
    for(;;){
      const {done,value}=await Promise.race([reader.read(),timeout]);if(done)break;
      size+=value.length;if(size>32768)return undefined;chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }catch{return undefined;}
  finally{clearTimeout(timer);void reader.cancel().catch(()=>{});}
}
function cloneReason(value:unknown,secrets:string[]){
  if(typeof value!=='string')return '';
  let message=value;
  for(const secret of secrets)if(secret)message=message.split(secret).join('[dado ocultado]');
  return message.slice(0,8000)
    .replace(/data:[^\s"'<>]+/gi,'[arquivo ocultado]')
    .replace(/https?:\/\/[^\s"'<>]+/gi,'[URL ocultada]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'<>]+/gi,'[autorização ocultada]')
    .replace(/\b(?:r8_|sk[_-])[a-z0-9_-]+/gi,'[credencial ocultada]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|authorization|password|secret)\s*["']?\s*[:=]\s*["']?)[^\s,;"'<>]+/gi,'$1[credencial ocultada]')
    .replace(/(?:[a-z]:[\\/]|\/(?:tmp|home|app|data|workspace)\/)[^\s"'<>]+/gi,'[caminho ocultado]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[e-mail ocultado]')
    .replace(/"[^"\r\n]*"|`[^`\r\n]*`/g,'[valor ocultado]')
    .replace(/[a-z0-9+/=_-]{120,}/gi,'[dado ocultado]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ')
    .replace(/\s+/g,' ').trim().slice(0,800);
}
export async function elevenLabsFailure(response:Response,endpoint:string,fallback:string,key:string,privateValues:string[]=[]){
  const body=await errorBody(response),detail=body?.detail;
  const safe=(value:unknown,pattern:RegExp)=>typeof value==='string'&&pattern.test(value)&&(!key||!value.includes(key))&&!/^(?:sk_|sk-|r8_)/i.test(value)?value:'';
  const code=safe(detail?.code,/^[a-z][a-z0-9]*(?:_[a-z0-9]+){1,12}$/)||safe(detail?.status,/^[a-z][a-z0-9]*(?:_[a-z0-9]+){1,12}$/);
  const requestId=safe(detail?.request_id,/^[a-zA-Z0-9_-]{1,128}$/)||safe(response.headers.get('request-id')||response.headers.get('x-request-id'),/^[a-zA-Z0-9_-]{1,128}$/);
  const operation=endpoint==='/v1/voices/add'?'Clonagem de voz':endpoint.startsWith('/v1/voice-changer/')?'Conversão de voz':endpoint.startsWith('/v1/text-to-')?'Geração por texto':'Operação ElevenLabs';
  const fields=['files','name','text','voice_id','model_id','voice_settings'];
  const param=fields.includes(detail?.param)?` Campo: ${detail.param}.`:'';
  // Only the message of a generic clone rejection, never input, validation
  // payloads, arbitrary response fields or TTS text. No raw response logging.
  const explanation=endpoint==='/v1/voices/add'&&response.status===400&&code==='bad_request'
    ?cloneReason(detail?.message,[key,...privateValues]):'';
  return `${operation}: ${code&&Object.hasOwn(reasons,code)?reasons[code]:fallback} HTTP ${response.status}.${code?` Código: ${code}.`:''}${explanation?` Motivo informado pela ElevenLabs: ${explanation}`:''}${param}${requestId?` ID ElevenLabs: ${requestId}.`:''}`;
}
