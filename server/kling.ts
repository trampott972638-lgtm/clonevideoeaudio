import { openAsBlob } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from './errors.js';
import { readVideoError, safeVideoError } from './video-errors.js';

export type VideoPrediction = { id: string; status: string; output?: unknown; error?: unknown };
export type KlingInput = { model: string; mode: string; orientation: string; prompt: string; image: string; video: string; referenceImages?:string[] };
export interface VideoProvider {
  upload(file: string, name: string, type: string): Promise<string>;
  create(input: KlingInput): Promise<VideoPrediction>;
  get(id: string): Promise<VideoPrediction>;
  download(url: string, file: string): Promise<void>;
}

export function outputUrl(output: unknown): string {
  const value = typeof output === 'string' ? output
    : Array.isArray(output) && typeof output[0] === 'string' ? output[0]
    : output && typeof output === 'object' && 'video' in output && typeof output.video === 'string' ? output.video : null;
  if (!value) throw new AppError(502, 'O provedor não retornou o vídeo final.');
  deliveryUrl(value);
  return value;
}

export function deliveryUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !(url.hostname === 'replicate.delivery' || url.hostname.endsWith('.replicate.delivery')))
    throw new AppError(502, 'Endereço do vídeo retornado pelo provedor é inválido.');
  return url;
}

// No automatic retries of paid POSTs: an interrupted response may already be billed.
export class Kling implements VideoProvider {
  constructor(private token: string, private request: typeof fetch = fetch) {}

  private async call(path: string, init: RequestInit = {}, paid = false): Promise<any> {
    let response: Response;
    try {
      response = await this.request('https://api.replicate.com/v1' + path, {
        ...init, headers: { ...init.headers, Authorization: 'Bearer ' + this.token },
        redirect: 'error', signal: AbortSignal.timeout(120000),
      });
    } catch {
      throw new AppError(503, paid ? 'Envio sem confirmação. Confira a geração na Replicate antes de criar outro vídeo.' : 'Conexão com a Replicate indisponível. Tentaremos novamente.', paid);
    }
    if (!response.ok) {
      const detail=safeVideoError(await readVideoError(response),[this.token]);
      const message = response.status === 401 ? 'A chave da Replicate foi recusada. Confira a configuração no servidor.'
        : response.status === 403 ? 'A Replicate negou o acesso. Confira as permissões da chave e da conta.'
        : response.status === 402 ? 'Saldo insuficiente na Replicate. Adicione créditos para criar vídeos.'
        : response.status === 404 ? 'A Replicate não encontrou este recurso na conta vinculada à chave. Confira o ID e o histórico.'
        : response.status === 429 ? 'Limite da Replicate atingido. Aguarde um momento.'
        : response.status === 422 || response.status === 400 ? 'A Replicate recusou os arquivos ou a configuração do vídeo.'
        : 'A Replicate está indisponível. Confira sua conta antes de repetir a geração.';
      const stage=path==='/files'?'envio dos arquivos':init.method==='POST'?'início da geração':'consulta da geração';
      throw new AppError(response.status >= 500 ? 503 : response.status,`${message} Etapa: ${stage}. HTTP ${response.status}.${detail?` Detalhe da Replicate: ${detail}`:''}`, paid && response.status >= 500);
    }
    try { return await response.json(); }
    catch { throw new AppError(502, 'Resposta incompleta da Replicate. Confira a geração na sua conta.', paid); }
  }

  async upload(file: string, name: string, type: string) {
    const form = new FormData();
    form.set('content', await openAsBlob(file, { type }), name);
    const data = await this.call('/files', { method: 'POST', body: form });
    if (typeof data.urls?.get !== 'string') throw new AppError(502, 'Falha ao enviar o arquivo à Replicate.');
    const url = new URL(data.urls.get);
    if (url.origin !== 'https://api.replicate.com' || !url.pathname.startsWith('/v1/files/') || url.username || url.password)
      throw new AppError(502, 'Resposta de upload inválida.');
    return url.href;
  }

  async create(input: KlingInput) {
    const payload=input.model==='kwaivgi/kling-v4.0'
      ? {base_video:input.video,reference_images:[input.image,...(input.referenceImages||[])],prompt:input.prompt,resolution:input.mode==='pro'?'1080p':'720p'}
      : { image: input.image, video: input.video, mode: input.mode,
        character_orientation: input.orientation, prompt: input.prompt, keep_original_sound: true };
    const data = await this.call('/models/' + input.model + '/predictions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Cancel-After': '1h' },
      body: JSON.stringify({ input: payload }),
    }, true);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(data.id || '')) throw new AppError(502, 'A Replicate não confirmou o identificador. Confira sua conta antes de repetir.', true);
    return data as VideoPrediction;
  }

  async get(id: string) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new AppError(502, 'Identificador remoto inválido.');
    return await this.call('/predictions/' + id) as VideoPrediction;
  }

  async download(value: string, file: string) {
    let url = deliveryUrl(value);
    try {
      for (let redirect = 0; redirect < 4; redirect++) {
        const response = await this.request(url, { redirect: 'manual', signal: AbortSignal.timeout(180000) });
        if ([301,302,303,307,308].includes(response.status)) {
          await response.body?.cancel();
          url = deliveryUrl(new URL(response.headers.get('location') || '', url).href);
          continue;
        }
        if ([404,410].includes(response.status)) {
          await response.body?.cancel();
          throw new AppError(422,'O arquivo gerado não está mais disponível na Replicate para download. Nenhuma nova geração foi solicitada.');
        }
        if (!response.ok || !response.body) throw new AppError(503, 'Não foi possível salvar o vídeo final. Tentaremos novamente.');
        const max = 500 * 1024 * 1024;
        if (Number(response.headers.get('content-length')) > max) {
          await response.body.cancel();
          throw new AppError(502, 'Vídeo final excede o limite de armazenamento.');
        }
        let bytes = 0;
        const limit = new Transform({ transform(chunk, _encoding, done) {
          bytes += chunk.length;
          done(bytes > max ? new AppError(502, 'Vídeo final excede o limite de armazenamento.') : null, chunk);
        } });
        await pipeline(Readable.fromWeb(response.body as any), limit, createWriteStream(file, { flags: 'w' }));
        if (!bytes) throw new AppError(502, 'A Replicate retornou um arquivo vazio.');
        return;
      }
      throw new AppError(502, 'Redirecionamento inválido do vídeo final.');
    } catch (error) {
      await rm(file, { force: true }).catch(() => {});
      if (error instanceof AppError) throw error;
      throw new AppError(503, 'Download interrompido. Tentaremos salvar o vídeo novamente.');
    }
  }
}
