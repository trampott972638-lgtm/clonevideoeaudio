import { readFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AppError } from "./errors.js";
import { SPEECH_MODELS, type SpeechVersion } from "./speech-models.js";
import { voiceInputFile } from './voice-input.js';
import { createHash, randomUUID } from 'node:crypto';
import { elevenLabsFailure } from './elevenlabs-errors.js';

const BASE = "https://api.elevenlabs.io";
// A moderate starting profile, not a promise of identical delivery for every
// clone. Applied only to requests that explicitly opt in to text adjustment.
export const NATURAL_VOICE_SETTINGS = Object.freeze({
  stability: 0.45,
  similarity_boost: 0.75,
  style: 0,
  use_speaker_boost: true,
  speed: 1,
});
export const V4_VOICE_SETTINGS = Object.freeze({
  stability: 0.45,
  similarity: 0.75,
});
export type RemoteVoice = {
  voice_id: string;
  name: string;
  description?: string;
  category: string;
  samples?:
    { sample_id: string; file_name: string; duration_secs?: number }[] | null;
  voice_verification?: {
    requires_verification?: boolean;
    is_verified?: boolean;
  };
};
export class ElevenLabs {
  constructor(
    private key: string,
    private http: typeof fetch = fetch,
  ) {}
  async voice(id: string): Promise<RemoteVoice> {
    const response = await this.request(
      `/v1/voices/${encodeURIComponent(id)}`,
      { method: "GET" },
      false,
    );
    const voice = (await response.json()) as RemoteVoice;
    if (voice.voice_id !== id || !Array.isArray(voice.samples))
      throw new AppError(
        502,
        "A ElevenLabs não disponibilizou as amostras desta voz.",
      );
    return voice;
  }
  async history(
    voice: string,
    from: number,
    to: number,
    version: SpeechVersion = "v2",
  ) {
    const history: {
      history_item_id: string;
      voice_id?: string;
      model_id?: string;
      text?: string;
      date_unix: number;
      source?: string;
      dialogue?: { text: string; voice_id: string }[] | null;
    }[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({
        ...(version === "v2" ? { voice_id: voice } : {}),
        source: "TTS",
        model_id: SPEECH_MODELS[version].id,
        date_after_unix: String(from),
        date_before_unix: String(to),
        page_size: "100",
      });
      if (cursor) query.set("start_after_history_item_id", cursor);
      let response;
      try {
        response = await this.request(
          "/v1/history?" + query,
          { method: "GET" },
          false,
        );
      } catch {
        throw new AppError(
          503,
          "Não foi possível recuperar o áudio. Confira a permissão Histórico → Ler da chave ElevenLabs e tente novamente.",
        );
      }
      const data = await response.json();
      if (!Array.isArray(data.history) || typeof data.has_more !== "boolean")
        throw new AppError(502, "Histórico de áudio inválido.");
      history.push(...data.history);
      if (!data.has_more) return history;
      cursor = data.last_history_item_id;
      if (!cursor || seen.has(cursor))
        throw new AppError(502, "Paginação do histórico inválida.");
      seen.add(cursor);
    }
    throw new AppError(
      502,
      "Histórico muito extenso para recuperar automaticamente com segurança.",
    );
  }
  async downloadHistory(id: string, output: string) {
    await this.downloadAudio(
      `/v1/history/${encodeURIComponent(id)}/audio`,
      output,
      64 * 1024 * 1024,
    );
  }
  async downloadSample(
    voice: string,
    sample: string,
    output: string,
    maxBytes: number,
  ) {
    await this.downloadAudio(
      `/v1/voices/${encodeURIComponent(voice)}/samples/${encodeURIComponent(sample)}/audio`,
      output,
      maxBytes,
    );
  }
  private async downloadAudio(
    endpoint: string,
    output: string,
    maxBytes: number,
  ) {
    const res = await this.request(endpoint, { method: "GET" }, false);
    if (!res.body)
      throw new AppError(502, "Amostra indisponível na ElevenLabs.");
    let size = 0;
    await pipeline(
      Readable.fromWeb(res.body as never),
      new Transform({
        transform(chunk, _, cb) {
          size += chunk.length;
          cb(size > maxBytes ? new Error("Limite da amostra") : null, chunk);
        },
      }),
      createWriteStream(output, { flags: "wx" }),
    );
  }
  private async request(
    endpoint: string,
    init: RequestInit,
    mutation: boolean,
  ) {
    let res: Response;
    try {
      res = await this.http(BASE + endpoint, {
        ...init,
        headers: { ...init.headers, "xi-api-key": this.key },
        signal: AbortSignal.timeout(180000),
      });
    } catch {
      throw new AppError(
        502,
        mutation
          ? "Conexão interrompida. Confira a operação na ElevenLabs antes de tentar novamente."
          : "Não foi possível consultar a ElevenLabs.",
        mutation,
      );
    }
    if (!res.ok) {
      // Read bounded structured diagnostics; never expose raw provider text.
      const messages: Record<number, string> = {
        400: "A ElevenLabs recusou os dados enviados.",
        401: "Chave ElevenLabs inválida. Confira a configuração do servidor.",
        402: "Créditos insuficientes na ElevenLabs.",
        403: "Seu plano, permissões ou a verificação da voz não permitem esta operação.",
        404: "Voz não encontrada na ElevenLabs.",
        413: "A ElevenLabs recusou o tamanho dos arquivos.",
        422: "A ElevenLabs não aceitou o áudio ou texto enviado.",
        429: "Limite de uso ou concorrência da ElevenLabs atingido. Tente mais tarde.",
      };
      throw new AppError(
        502,
        await elevenLabsFailure(res,endpoint,messages[res.status] ||
          "A ElevenLabs está indisponível. Confira a operação antes de repetir.",this.key,
          endpoint==='/v1/voices/add'&&init.body instanceof FormData
            ?[init.body.get('name'),init.body.get('description')].filter((value):value is string=>typeof value==='string'):[]),
        mutation && (res.status >= 500 || res.status === 408),
      );
    }
    return res;
  }
  async clone(name: string, id: string, files: string[]) {
    const form = new FormData();
    form.set("name", name);
    form.set("description", `Gerador Audio · ${id}`);
    for (let i = 0; i < files.length; i++)
      form.append(
        "files",
        new Blob([await readFile(files[i])], { type: "audio/mpeg" }),
        `amostra-${i + 1}.mp3`,
      );
    const res = await this.request(
      "/v1/voices/add",
      { method: "POST", body: form },
      true,
    );
    try {
      const data = (await res.json()) as {
        voice_id?: string;
        requires_verification?: boolean;
      };
      if (!data.voice_id || typeof data.requires_verification !== "boolean")
        throw new Error();
      return {
        voice_id: data.voice_id,
        requires_verification: data.requires_verification,
      };
    } catch {
      throw new AppError(
        502,
        "Resposta de clonagem incompleta. Consulte a ElevenLabs antes de repetir.",
        true,
      );
    }
  }
  async generate(
    voice: string,
    text: string,
    output: string,
    naturalDelivery = false,
    version: SpeechVersion = "v2",
  ) {
    if (!Object.hasOwn(SPEECH_MODELS, version))
      throw new AppError(422, "Selecione V2 ou V4.");
    const model = SPEECH_MODELS[version];
    if (!text.trim() || text.length > model.maxText)
      throw new AppError(
        422,
        `O texto excede o limite da opção ${version.toUpperCase()}.`,
      );
    const res = await this.request(
      version === "v4"
        ? "/v1/text-to-dialogue?output_format=mp3_44100_128"
        : `/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          version === "v4"
            ? {
                inputs: [{ text, voice_id: voice }],
                model_id: model.id,
                ...(naturalDelivery ? { settings: V4_VOICE_SETTINGS } : {}),
              }
            : {
                text,
                model_id: model.id,
                ...(naturalDelivery
                  ? { voice_settings: NATURAL_VOICE_SETTINGS }
                  : {}),
              },
        ),
      },
      true,
    );
    if (!res.body || !res.headers.get("content-type")?.includes("audio/"))
      throw new AppError(
        502,
        "A ElevenLabs não retornou um áudio válido. Confira o consumo antes de repetir.",
        true,
      );
    let size = 0;
    try {
      await pipeline(
        Readable.fromWeb(res.body as never),
        new Transform({
          transform(chunk, _, cb) {
            size += chunk.length;
            cb(
              size > 64 * 1024 * 1024 ? new Error("Limite de saída") : null,
              chunk,
            );
          },
        }),
        createWriteStream(output, { flags: "wx" }),
      );
      if (!size) throw new Error("Áudio vazio");
    } catch {
      throw new AppError(
        502,
        "Transferência do áudio interrompida. Confira o consumo antes de repetir.",
        true,
      );
    }
  }
  async delete(voice: string) {
    try {
      await this.request(
        `/v1/voices/${encodeURIComponent(voice)}`,
        { method: "DELETE" },
        true,
      );
    } catch (e) {
      if (
        e instanceof AppError &&
        (e.message === "Voz não encontrada na ElevenLabs." || e.message.includes('HTTP 404.'))
      )
        return;
      throw e;
    }
  }
  async convertVoice(voice: string, input: string, output: string) {
    const bytes = await readFile(input), file = voiceInputFile(bytes), traceId = randomUUID();
    const form = new FormData();
    form.set('audio', new Blob([bytes], { type: file.type }), file.name);
    form.set('model_id', 'eleven_multilingual_sts_v2');
    form.set('file_format', 'other');
    form.set('remove_background_noise', 'false');
    form.set('voice_settings', JSON.stringify({ stability: 0.5, similarity_boost: 0.75, style: 0, use_speaker_boost: true, speed: 1 }));
    // Only technical metadata; never log recordings, words or credentials.
    console.log(JSON.stringify({event:'voice_conversion_submitting',traceId,inputFormat:file.type,inputBytes:bytes.length,inputSha256:createHash('sha256').update(bytes).digest('hex'),model:'eleven_multilingual_sts_v2'}));
    const response = await this.request(`/v1/voice-changer/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, { method: 'POST', body: form }, true);
    if (!response.body || !response.headers.get('content-type')?.includes('audio/')) throw new AppError(502, 'A conversão não retornou um áudio válido. Confira o consumo antes de repetir.', true);
    let size = 0;
    try {
      await pipeline(Readable.fromWeb(response.body as never), new Transform({ transform(chunk, _, cb) { size += chunk.length; cb(size > 64 * 1024 * 1024 ? new Error('Limite de saída') : null, chunk); } }), createWriteStream(output, { flags: 'wx' }));
      if (!size) throw new Error('Áudio vazio');
      const rawId = response.headers.get('request-id') || response.headers.get('x-request-id');
      console.log(JSON.stringify({event:'voice_conversion_received',traceId,outputBytes:size,...(rawId && /^[a-zA-Z0-9_.:-]{1,160}$/.test(rawId) ? {providerRequestId:rawId} : {})}));
    } catch { throw new AppError(502, 'A transferência da conversão foi interrompida. Confira o consumo antes de repetir.', true); }
  }
  async voices(scope: "personal" | "all" = "personal") {
    const voices: RemoteVoice[] = [];
    let token: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 1000; page++) {
      const query = new URLSearchParams({
        page_size: "100",
        ...(scope === "personal" ? { voice_type: "personal" } : {}),
      });
      if (token) query.set("next_page_token", token);
      const res = await this.request(
        "/v2/voices?" + query,
        { method: "GET" },
        false,
      );
      const data = (await res.json()) as {
        voices: RemoteVoice[];
        has_more: boolean;
        next_page_token?: string;
      };
      if (!Array.isArray(data.voices) || typeof data.has_more !== "boolean")
        throw new AppError(502, "Resposta de consulta inválida da ElevenLabs.");
      voices.push(...data.voices);
      if (!data.has_more) return voices;
      token = data.next_page_token;
      if (!token || seen.has(token))
        throw new AppError(502, "Paginação inválida da ElevenLabs.");
      seen.add(token);
    }
    throw new AppError(502, "Consulta de vozes excedeu o limite de páginas.");
  }
}
