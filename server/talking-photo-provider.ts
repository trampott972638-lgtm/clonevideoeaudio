import {Kling,type VideoPrediction} from './kling.js';
import {AppError} from './errors.js';
import {readVideoError,safeVideoError} from './video-errors.js';
import {TALK_MODEL,LIPSYNC_MODEL} from './talking-photo-media.js';
export interface TalkingProvider {
  upload(file:string,name:string,type:string):Promise<string>;
  animate(image:string,duration:number,resolution:string):Promise<VideoPrediction>;
  sync(video:string,audio:string):Promise<VideoPrediction>;
  get(id:string):Promise<VideoPrediction>;
  download(url:string,file:string):Promise<void>;
}
// Separate adapter. Existing Motion Control requests are unchanged.
export class TalkingReplicate extends Kling implements TalkingProvider {
  constructor(private talkingToken:string,private talkingRequest:typeof fetch=fetch) {super(talkingToken,talkingRequest);}
  private async submit(model:string,input:Record<string,unknown>):Promise<VideoPrediction> {
    let response:Response;
    try {response=await this.talkingRequest('https://api.replicate.com/v1/models/'+model+'/predictions',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(120000),headers:{Authorization:'Bearer '+this.talkingToken,'Content-Type':'application/json','Cancel-After':'1h'},body:JSON.stringify({input}),
    });} catch {throw new AppError(503,'Envio sem confirmação na Replicate. Confira o histórico antes de criar outro pedido.',true);}
    if(!response.ok) {
      const detail=safeVideoError(await readVideoError(response),[this.talkingToken]);
      throw new AppError(response.status>=500?503:response.status,`A Replicate recusou a etapa ${model}. HTTP ${response.status}.${detail?' Motivo: '+detail:''}`,response.status>=500||response.status===408);
    }
    let result:any;try {result=await response.json();}catch {throw new AppError(502,'Resposta paga incompleta da Replicate. Confira seu histórico.',true);}
    if(!/^[a-zA-Z0-9_-]{1,100}$/.test(result.id||'')) throw new AppError(502,'A Replicate não confirmou o ID desta etapa. Confira o histórico.',true);
    return result;
  }
  animate(image:string,duration:number,resolution:string) {
    return this.submit(TALK_MODEL,{start_image:image,duration,resolution,prompt:'Animate the person in @image_1 speaking naturally in one continuous photographic shot. Keep the same recognizable identity, facial anatomy, age, skin texture, hairstyle, clothing, body proportions, framing, camera, lighting and background. The person should show natural speech motion throughout: subtle jaw and lip movement, gentle breathing, occasional blinking and small relaxed head movements. Face the camera with the mouth clearly visible. Keep hands away from the face. Preserve all other people and objects. No scene cuts, camera movement, exaggerated gestures, beauty filters, waxy skin, face morphing or added text. Use natural photographic detail and restrained motion. The final spoken soundtrack will be supplied separately; do not invent dialogue.'});
  }
  sync(video:string,audio:string) {return this.submit(LIPSYNC_MODEL,{video,audio,sync_mode:'cut_off',temperature:0.5,active_speaker:false});}
}
