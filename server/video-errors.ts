import type { VideoPrediction } from './kling.js';

// Read only error fields, never logs, input, headers or an entire prediction.
function errorText(value:unknown,depth=0):string {
  if(depth>3) return '';
  if(typeof value==='string') return value;
  if(Array.isArray(value)) return value.slice(0,5).map(item=>errorText(item,depth+1)).filter(Boolean).join('; ');
  if(!value||typeof value!=='object') return '';
  const record=value as Record<string,unknown>;
  return ['detail','message','msg','error','title'].map(key=>errorText(record[key],depth+1)).filter(Boolean).join('; ');
}

export function safeVideoError(value:unknown,secrets:(string|undefined)[]=[]):string {
  let message=errorText(value);
  // Bound work and storage even for unexpected upstream diagnostics.
  message=message.slice(0,16000);
  for(const secret of secrets) if(secret) message=message.split(secret).join('[credencial ocultada]');
  return message
    .replace(/data:[^\s"'<>]+/gi,'[arquivo ocultado]')
    .replace(/https?:\/\/[^\s"'<>]+/gi,'[URL ocultada]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'<>]+/gi,'[autorização ocultada]')
    .replace(/\b(?:r8_|sk-)[a-z0-9_-]+/gi,'[credencial ocultada]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|authorization|password|secret)\s*["']?\s*[:=]\s*["']?)[^\s,;"'<>]+/gi,'$1[credencial ocultada]')
    .replace(/(?:[a-z]:[\\/]|\/(?:tmp|home|app|data|workspace)\/)[^\s"'<>]+/gi,'[caminho ocultado]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ')
    .replace(/\s+/g,' ').trim().slice(0,800);
}

export async function readVideoError(response:Response):Promise<unknown> {
  // JSON error bodies may contain validation details. Ignore HTML/proxy pages.
  const reader=response.body?.getReader();
  if(!reader) return undefined;
  const chunks:Uint8Array[]=[];let length=0;
  try {
    for(;;) {
      const {done,value}=await reader.read();if(done) break;
      length+=value.length;if(length>32768) return undefined;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {return undefined;}
  finally {await reader.cancel().catch(()=>{});}
}

export function predictionFailure(prediction:VideoPrediction,secrets:(string|undefined)[]=[]) {
  const reason=safeVideoError(prediction.error,secrets);
  const status=prediction.status==='canceled'?'cancelada':'encerrada com falha';
  return `A geração foi ${status} pela Replicate.${reason?` Motivo informado pelo provedor: ${reason}`:' O provedor não retornou um motivo detalhado.'}`;
}

export function videoErrorContext(job:{model:string;mode:string;duration_seconds:number;remote_id?:string|null}) {
  return ` Modelo: ${job.model} (${job.mode}). Original: ${Number(job.duration_seconds).toLocaleString('pt-BR',{maximumFractionDigits:2})} s.${/^[a-zA-Z0-9_-]{1,100}$/.test(job.remote_id||'')?` ID na Replicate: ${job.remote_id}.`:''} Nenhuma nova geração foi enviada automaticamente.`;
}
