import { writeFile, rename, rm, stat } from 'node:fs/promises';
import type { Db } from './db.js';
import type { Config } from './config.js';
import { dataPath } from './audio.js';
import { validateImage } from './video-media.js';
import { EnvironmentImage, imageDataUrl, sceneOutputSize, type EnvironmentProvider } from './environment-image.js';
import { AppError } from './errors.js';

const paths = (id: string) => [`outputs/environment-${id}.png.part`,`outputs/environment-${id}.png`];
async function cleanup(c: Config, job: any) {
  await Promise.all([job.scene_path,job.face_path,...(job.reference_paths||[])].map(file => rm(dataPath(c,file),{force:true}).catch(() => {})));
}

export async function recoverEnvironmentJobs(db: Db, c: Config) {
  for (const job of (await db.query("SELECT * FROM environment_jobs WHERE status='processing'")).rows) {
    const [temporary,output] = paths(job.id);
    let valid = false;
    for (const candidate of [output,temporary]) {
      if (!(await stat(dataPath(c,candidate)).catch(() => null))) continue;
      try {
        await validateImage(c,dataPath(c,candidate));
        if (candidate !== output) await rename(dataPath(c,candidate),dataPath(c,output));
        valid = true; break;
      } catch { /* An incomplete checkpoint must never cause another paid request. */ }
    }
    await db.query('UPDATE environment_jobs SET status=$2,output_path=$3,error=$4,finished_at=now() WHERE id=$1',
      [job.id,valid?'completed':'uncertain',valid?output:null,valid?null:'Geração interrompida. Confira o histórico na OpenRouter antes de tentar novamente.']);
    await cleanup(c,job);
  }
}

export async function environmentTick(db: Db, c: Config, provider: EnvironmentProvider) {
  const jobs = (await db.query("SELECT e.* FROM environment_jobs e JOIN users u ON u.id=e.owner_id WHERE e.status='pending' AND u.active=true AND u.deleting_at IS NULL ORDER BY e.created_at LIMIT 1")).rows;
  for (const job of jobs) {
    // Atomic claim shares the deletion lock. No transaction spans the remote call.
    const client = await db.connect(); let claimed = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(827418)');
      claimed = !!(await client.query("UPDATE environment_jobs SET status='processing' WHERE id=$1 AND status='pending' AND EXISTS(SELECT 1 FROM users WHERE id=environment_jobs.owner_id AND active=true AND deleting_at IS NULL) RETURNING id",[job.id])).rows.length;
      await client.query('COMMIT');
    } catch(error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    if (!claimed) continue;
    const [temporary,output] = paths(job.id);
    let sent = false;
    try {
      const sceneType = await validateImage(c,dataPath(c,job.scene_path));
      const faceType = await validateImage(c,dataPath(c,job.face_path));
      const scene = await imageDataUrl(dataPath(c,job.scene_path),sceneType.mime);
      const face = await imageDataUrl(dataPath(c,job.face_path),faceType.mime);
      const references:string[]=[];
      for(const file of job.reference_paths||[]) {
        const type=await validateImage(c,dataPath(c,file));
        references.push(await imageDataUrl(dataPath(c,file),type.mime));
      }
      const size = await sceneOutputSize(c,dataPath(c,job.scene_path));
      sent = true;
      const result = await provider.generate(scene,face,job.model,size,references);
      await writeFile(dataPath(c,temporary),result,{flag:'wx'});
      await validateImage(c,dataPath(c,temporary));
      await rename(dataPath(c,temporary),dataPath(c,output));
      await db.query("UPDATE environment_jobs SET status='completed',output_path=$2,error=NULL,finished_at=now() WHERE id=$1",[job.id,output]);
    } catch(error) {
      const cause = error instanceof AppError ? error : null;
      const uncertain = sent && (!cause || cause.uncertain || !!(await stat(dataPath(c,output)).catch(() => null)));
      await db.query('UPDATE environment_jobs SET status=$2,error=$3,finished_at=now() WHERE id=$1',
        [job.id,uncertain?'uncertain':'failed',cause?.message || 'Preparação interrompida. Confira o histórico na OpenRouter antes de repetir.']);
      await rm(dataPath(c,temporary),{force:true}).catch(() => {});
    } finally { await cleanup(c,job); }
  }
}

export function startEnvironmentWorker(db: Db, c: Config) {
  let stopped = false, wake: (() => void) | undefined;
  const pause = () => new Promise<void>(resolve => {
    const timer = setTimeout(() => { wake=undefined; resolve(); },2000);
    wake=() => { clearTimeout(timer); resolve(); };
  });
  const done = (async () => {
    if (!c.OPENROUTER_API_KEY) return;
    const provider = new EnvironmentImage(c.OPENROUTER_API_KEY);
    while (!stopped) {
      const client = await db.connect();
      let disconnected = false;
      const onError = () => { disconnected=true; };
      client.on('error',onError);
      try {
        if ((await client.query('SELECT pg_try_advisory_lock(827431) AS acquired')).rows[0]?.acquired) {
          const locked: Db = { query:client.query.bind(client),connect:async () => ({query:client.query.bind(client),release() {}}) as import('pg').PoolClient };
          await recoverEnvironmentJobs(locked,c);
          while (!stopped && !disconnected) { await environmentTick(locked,c,provider); if (!stopped) await pause(); }
          if (disconnected) throw new Error('Environment worker lost its database lock.');
          await client.query('SELECT pg_advisory_unlock(827431)');
        }
      } finally { client.removeListener('error',onError); client.release(); }
      if (!stopped) await pause();
    }
  })();
  return {done,stop() {stopped=true;wake?.();}};
}
