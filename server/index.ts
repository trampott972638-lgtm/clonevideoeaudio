import { parseConfig } from "./config.js";
import { createDb, migrate } from "./db.js";
import { prepareStorage } from "./audio.js";
import { ElevenLabs } from "./elevenlabs.js";
import { startWorker } from "./worker.js";
import { createApp } from "./app.js";
import { Zap } from "./zap.js";
import { startVideoWorker } from './video-worker.js';
import { startEnvironmentWorker } from './environment-worker.js';
import {startTalkingPhotoWorker} from './talking-photo-worker.js';

try {
  const c = parseConfig(process.env),
    db = createDb(c);
  await prepareStorage(c);
  console.log(
    JSON.stringify({ event: "audio_storage_ready", directory: c.DATA_DIR }),
  );
  await migrate(db);
  const api = new ElevenLabs(c.ELEVENLABS_API_KEY),
    worker = startWorker(db, c, api);
  const zap = new Zap(db, c, api);
  const environmentWorker = startEnvironmentWorker(db,c);
  environmentWorker.done.catch(() => {
    console.error('Preparação de ambientes indisponível. Verifique o banco e reinicie o serviço.');
    process.exit(1);
  });
  const videoWorker = startVideoWorker(db, c, undefined, {
    allowed: (owner,voice) => zap.allowed(owner,voice),
    convertVoice: (voice,input,output) => api.convertVoice(voice,input,output),
  });
  const talkingWorker=startTalkingPhotoWorker(db,c,api,(owner,voice)=>zap.allowed(owner,voice));
  talkingWorker.done.catch(()=>{console.error('Fila de fotos falantes indisponível. Verifique o banco e reinicie o serviço.');process.exit(1);});
  videoWorker.done.catch(() => {
    console.error('Worker de vídeos indisponível. Verifique o banco e reinicie o serviço.');
    process.exit(1);
  });
  worker.done.catch(() => {
    console.error(
      "Worker indisponível. Reinicie o serviço após verificar banco e volume.",
    );
    process.exit(1);
  });
  await zap.start();
  const server = createApp(db, c, api, worker.isHealthy, zap).listen(
    c.PORT,
    "0.0.0.0",
    () => console.log(`CHOKITO PKS disponível na porta ${c.PORT}`),
  );
  server.requestTimeout = 300000;
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    worker.stop();
    videoWorker.stop();
    environmentWorker.stop();
    talkingWorker.stop();
    server.close();
    const timeout = setTimeout(() => process.exit(1), 20000);
    timeout.unref();
    await worker.done;
    await videoWorker.done;
    await environmentWorker.done;
    await talkingWorker.done;
    await zap.stop();
    await db.end();
    clearTimeout(timeout);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} catch (e) {
  console.error(e instanceof Error ? e.message : "Falha ao iniciar.");
  process.exit(1);
}
