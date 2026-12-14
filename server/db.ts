import pg from "pg";
import type { Config } from "./config.js";

export type Db = Pick<pg.Pool, "query" | "connect">;
export function createDb(c: Config) {
  const pool = new pg.Pool({
    connectionString: c.DATABASE_URL,
    max: 10,
    ssl: c.PG_SSL === "true" ? { rejectUnauthorized: true } : false,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
  });
  pool.on("error", () =>
    console.error("Conexão ociosa com PostgreSQL foi interrompida."),
  );
  return pool;
}
export async function transaction<T>(
  db: Db,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

// Additive, versioned migrations. A transaction-scoped lock serializes deployment starts.
export async function migrate(db: Db) {
  await transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(827416)");
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const { rows } = await client.query(
      "SELECT version FROM schema_migrations WHERE version=1",
    );
    if (!rows.length) {
      await client.query(schema);
      await client.query("INSERT INTO schema_migrations(version) VALUES(1)");
    }
    const second = await client.query(
      "SELECT version FROM schema_migrations WHERE version=2",
    );
    if (!second.rows.length) {
      await client.query(schema2);
      await client.query("INSERT INTO schema_migrations(version) VALUES(2)");
    }
    const third = await client.query(
      "SELECT version FROM schema_migrations WHERE version=3",
    );
    if (!third.rows.length) {
      await client.query(schema3);
      await client.query("INSERT INTO schema_migrations(version) VALUES(3)");
    }
    const fourth = await client.query(
      "SELECT version FROM schema_migrations WHERE version=4",
    );
    if (!fourth.rows.length) {
      await client.query(schema4);
      await client.query("INSERT INTO schema_migrations(version) VALUES(4)");
    }
    const fifth = await client.query(
      "SELECT version FROM schema_migrations WHERE version=5",
    );
    if (!fifth.rows.length) {
      await client.query(
        "ALTER TABLE jobs ADD COLUMN speech_version text NOT NULL DEFAULT 'v2' CHECK(speech_version IN ('v2','v4'))",
      );
      await client.query("INSERT INTO schema_migrations(version) VALUES(5)");
    }
    if (!(await client.query("SELECT version FROM schema_migrations WHERE version=6")).rows.length) {
      for (const statement of schema6.split(";").filter(s => s.trim())) await client.query(statement);
      await client.query("INSERT INTO schema_migrations(version) VALUES(6)");
    }
    if (!(await client.query("SELECT version FROM schema_migrations WHERE version=7")).rows.length) {
      await client.query("ALTER TABLE zap_previews ADD COLUMN status text NOT NULL DEFAULT 'ready' CHECK(status IN ('processing','ready','uncertain'))");
      await client.query("INSERT INTO schema_migrations(version) VALUES(7)");
    }
    if (!(await client.query("SELECT version FROM schema_migrations WHERE version=8")).rows.length) {
      await client.query('ALTER TABLE zap_previews ADD COLUMN audio_data bytea');
      await client.query('INSERT INTO schema_migrations(version) VALUES(8)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=9')).rows.length) {
      await client.query('ALTER TABLE users ADD COLUMN deleting_at timestamptz');
      await client.query('INSERT INTO schema_migrations(version) VALUES(9)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=10')).rows.length) {
      await client.query("CREATE TABLE zap_public_previews (id uuid PRIMARY KEY, voice_id text NOT NULL UNIQUE, status text NOT NULL CHECK(status IN ('pending','processing','ready','uncertain')), audio_data bytea, error text)");
      await client.query('INSERT INTO schema_migrations(version) VALUES(10)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=11')).rows.length) {
      await client.query('CREATE TABLE zap_public_preview_repairs (repair_key text PRIMARY KEY, voice_id text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
      await client.query('INSERT INTO schema_migrations(version) VALUES(11)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=12')).rows.length) {
      for (const statement of schema12.split(';').filter(s => s.trim())) await client.query(statement);
      await client.query('INSERT INTO schema_migrations(version) VALUES(12)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=13')).rows.length) {
      await client.query('CREATE TABLE zap_contact_redirects (owner_id uuid NOT NULL, old_id uuid NOT NULL, contact_id uuid NOT NULL, PRIMARY KEY(owner_id,old_id), FOREIGN KEY(owner_id,contact_id) REFERENCES zap_contacts(owner_id,id) ON DELETE CASCADE, CHECK(old_id<>contact_id))');
      await client.query('INSERT INTO schema_migrations(version) VALUES(13)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=14')).rows.length) {
      await client.query('ALTER TABLE zap_messages ADD COLUMN viewed_at timestamptz DEFAULT now()');
      await client.query('ALTER TABLE zap_messages ADD COLUMN inbox_seq bigserial');
      await client.query('WITH ordered AS (SELECT id,row_number() OVER(ORDER BY created_at,id) AS position FROM zap_messages) UPDATE zap_messages m SET inbox_seq=ordered.position FROM ordered WHERE m.id=ordered.id');
      await client.query("SELECT setval(pg_get_serial_sequence('zap_messages','inbox_seq'),COALESCE(max(inbox_seq),1),max(inbox_seq) IS NOT NULL) FROM zap_messages");
      await client.query('CREATE INDEX zap_messages_inbox_cursor ON zap_messages(owner_id,contact_id,inbox_seq DESC)');
      await client.query("CREATE INDEX zap_messages_unviewed ON zap_messages(owner_id,contact_id,inbox_seq) WHERE direction='incoming' AND viewed_at IS NULL");
      await client.query('INSERT INTO schema_migrations(version) VALUES(14)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=15')).rows.length) {
      await client.query("CREATE TABLE zap_recordings (id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, contact_id uuid, voice_id text NOT NULL, voice_name text NOT NULL, request_key uuid NOT NULL, fingerprint text NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','ready','failed','uncertain')), source_data bytea, audio_data bytea, duration_seconds double precision NOT NULL, error text, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_id,id), UNIQUE(owner_id,request_key), FOREIGN KEY(owner_id,contact_id) REFERENCES zap_contacts(owner_id,id) ON DELETE CASCADE)");
      await client.query("CREATE INDEX zap_recordings_queue ON zap_recordings(created_at) WHERE status='pending'");
      await client.query('ALTER TABLE zap_messages ADD COLUMN recording_id uuid REFERENCES zap_recordings(id) ON DELETE SET NULL');
      await client.query('CREATE UNIQUE INDEX zap_messages_recording ON zap_messages(owner_id,recording_id) WHERE recording_id IS NOT NULL');
      await client.query('INSERT INTO schema_migrations(version) VALUES(15)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=16')).rows.length) {
      await client.query('ALTER TABLE zap_contacts ADD COLUMN name_priority smallint NOT NULL DEFAULT 2');
      await client.query("UPDATE zap_contacts SET name_priority=0 WHERE name ~ '^[+0-9 ().-]+$' OR name='Contato WhatsApp'");
      await client.query('ALTER TABLE zap_contacts ADD COLUMN remote_activity_at timestamptz');
      await client.query('ALTER TABLE zap_contacts ADD COLUMN avatar_data bytea');
      await client.query('ALTER TABLE zap_contacts ADD COLUMN avatar_mime text');
      await client.query('ALTER TABLE zap_contacts ADD COLUMN avatar_checked_at timestamptz');
      await client.query('ALTER TABLE zap_contacts ADD COLUMN avatar_version integer NOT NULL DEFAULT 0');
      await client.query('ALTER TABLE zap_contacts ADD COLUMN history_requested_at timestamptz');
      await client.query('INSERT INTO schema_migrations(version) VALUES(16)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=17')).rows.length) {
      await client.query("UPDATE zap_messages incoming SET viewed_at=now() WHERE incoming.direction='incoming' AND incoming.viewed_at IS NULL AND EXISTS(SELECT 1 FROM zap_messages reply WHERE reply.owner_id=incoming.owner_id AND reply.contact_id=incoming.contact_id AND reply.direction='outgoing' AND reply.status='sent' AND reply.created_at>=incoming.created_at AND reply.inbox_seq>incoming.inbox_seq)");
      await client.query('INSERT INTO schema_migrations(version) VALUES(17)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=18')).rows.length) {
      await client.query('ALTER TABLE zap_contacts ADD COLUMN remote_read_at timestamptz');
      await client.query('INSERT INTO schema_migrations(version) VALUES(18)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=19')).rows.length) {
      // One-time reset authorized for the inaccurate legacy badges. Keep
      // messages dated on/after the phone-read fix (18) unread as before.
      // No conversation, media, delivery status or remote read state changes.
      await client.query("UPDATE zap_messages SET viewed_at=now() WHERE direction='incoming' AND viewed_at IS NULL AND created_at<(SELECT applied_at FROM schema_migrations WHERE version=18)");
      await client.query('INSERT INTO schema_migrations(version) VALUES(19)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=20')).rows.length) {
      await client.query(`CREATE TABLE video_jobs (
        id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        request_key uuid NOT NULL, fingerprint text NOT NULL,
        status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','preparing','submitting','processing','downloading','completed','failed','uncertain')),
        model text NOT NULL, mode text NOT NULL, orientation text NOT NULL, prompt text NOT NULL,
        video_path text NOT NULL, image_path text NOT NULL, output_path text,
        duration_seconds double precision NOT NULL, remote_id text, remote_output text,
        error text, attempts integer NOT NULL DEFAULT 0, next_poll_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
        UNIQUE(owner_id,request_key)
      )`);
      await client.query('CREATE INDEX video_jobs_owner ON video_jobs(owner_id,created_at DESC)');
      await client.query("CREATE INDEX video_jobs_work ON video_jobs(next_poll_at) WHERE status IN ('pending','preparing','submitting','processing','downloading')");
      await client.query('INSERT INTO schema_migrations(version) VALUES(20)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=21')).rows.length) {
      await client.query("ALTER TABLE video_jobs ADD COLUMN replace_voice boolean NOT NULL DEFAULT false, ADD COLUMN voice_id text, ADD COLUMN voice_name text, ADD COLUMN voice_status text NOT NULL DEFAULT 'off' CHECK(voice_status IN ('off','pending','converting','ready','skipped','uncertain')), ADD COLUMN voice_path text");
      await client.query("CREATE TABLE video_preferences(owner_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, enabled boolean NOT NULL DEFAULT false, voice_id text, voice_name text)");
      await client.query('INSERT INTO schema_migrations(version) VALUES(21)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=22')).rows.length) {
      await client.query(`CREATE TABLE environment_jobs (
        id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        request_key uuid NOT NULL, fingerprint text NOT NULL, model text NOT NULL,
        status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','completed','failed','uncertain')),
        scene_path text NOT NULL, face_path text NOT NULL, output_path text, error text,
        created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
        UNIQUE(owner_id,request_key)
      )`);
      await client.query('CREATE INDEX environment_jobs_owner ON environment_jobs(owner_id,created_at DESC)');
      await client.query('INSERT INTO schema_migrations(version) VALUES(22)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=23')).rows.length) {
      await client.query('ALTER TABLE video_jobs ADD COLUMN deleted_at timestamptz');
      await client.query('INSERT INTO schema_migrations(version) VALUES(23)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=24')).rows.length) {
      await client.query('ALTER TABLE video_jobs ADD COLUMN warning text, ADD COLUMN output_duration_seconds double precision');
      await client.query('INSERT INTO schema_migrations(version) VALUES(24)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=25')).rows.length) {
      await client.query("ALTER TABLE video_jobs ADD COLUMN video_provider text NOT NULL DEFAULT 'replicate' CHECK(video_provider IN ('replicate','kling')), ADD COLUMN face_paths jsonb NOT NULL DEFAULT '[]', ADD COLUMN element_status text NOT NULL DEFAULT 'off' CHECK(element_status IN ('off','pending','submitting','processing','ready','uncertain')), ADD COLUMN element_task_id text, ADD COLUMN element_id text");
      await client.query('INSERT INTO schema_migrations(version) VALUES(25)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=26')).rows.length) {
      // Retire the previous direct provider without ever replaying a paid task
      // against Replicate. Preserve completed files and original request keys.
      await client.query("UPDATE video_jobs SET status='uncertain',error='Integração de vídeo anterior removida. Este pedido não será reenviado. Identificador anterior: '||COALESCE(remote_id,element_task_id,id::text),finished_at=COALESCE(finished_at,now()) WHERE video_provider='kling' AND status<>'completed'");
      await client.query("UPDATE video_jobs SET remote_id=NULL,remote_output=NULL WHERE video_provider='kling'");
      await client.query('ALTER TABLE video_jobs DROP COLUMN video_provider, DROP COLUMN element_status, DROP COLUMN element_task_id, DROP COLUMN element_id');
      await client.query('INSERT INTO schema_migrations(version) VALUES(26)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=27')).rows.length) {
      await client.query("ALTER TABLE environment_jobs ADD COLUMN reference_paths jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(reference_paths)='array' AND jsonb_array_length(reference_paths)<=10)");
      await client.query('INSERT INTO schema_migrations(version) VALUES(27)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=28')).rows.length) {
      await client.query(`ALTER TABLE users ADD COLUMN menu_access jsonb NOT NULL DEFAULT '{"voice":true,"zap":true,"video":true}'::jsonb`);
      await client.query('INSERT INTO schema_migrations(version) VALUES(28)');
    }
    if (!(await client.query('SELECT version FROM schema_migrations WHERE version=29')).rows.length) {
      await client.query(`CREATE TABLE talking_photo_jobs (
        id uuid PRIMARY KEY,owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        request_key uuid NOT NULL,fingerprint text NOT NULL,kind text NOT NULL CHECK(kind IN ('text','audio')),
        text text,voice_id text NOT NULL,voice_name text NOT NULL,resolution text NOT NULL,
        image_path text NOT NULL,input_path text,audio_path text,base_path text,
        duration_seconds double precision,target_seconds integer,
        status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','preparing','audio_submitting','video_submitting','video_processing','video_downloading','sync_submitting','sync_processing','sync_downloading','completed','failed','uncertain')),
        video_id text,video_url text,sync_id text,sync_url text,error text,warning text,
        attempts integer NOT NULL DEFAULT 0,next_poll_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
        UNIQUE(owner_id,request_key)
      )`);
      await client.query('CREATE INDEX talking_photo_owner ON talking_photo_jobs(owner_id,created_at DESC)');
      await client.query('INSERT INTO schema_migrations(version) VALUES(29)');
    }
  });
}
export const schema = `
CREATE TABLE sessions (
  token_hash text PRIMARY KEY, csrf text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE voices (
  id uuid PRIMARY KEY, name varchar(100) NOT NULL,
  elevenlabs_id text UNIQUE,
  status text NOT NULL CHECK(status IN ('pending','ready','verification','failed','uncertain','deleting','deleted','missing')),
  sample_path text, duration_seconds double precision,
  consent_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE jobs (
  id uuid PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('clone','generate','delete')),
  voice_id uuid NOT NULL REFERENCES voices(id),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','completed','failed','uncertain')),
  payload jsonb NOT NULL, request_key uuid NOT NULL UNIQUE, fingerprint text NOT NULL,
  error text, output_path text, created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE INDEX jobs_queue ON jobs(created_at) WHERE status='pending';
CREATE INDEX jobs_voice ON jobs(voice_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);
`;

export const schema2 = `
CREATE TABLE voice_samples (
  id uuid PRIMARY KEY,
  voice_id uuid NOT NULL REFERENCES voices(id),
  position integer NOT NULL CHECK(position >= 0),
  file_name text NOT NULL,
  file_path text NOT NULL,
  duration_seconds double precision,
  UNIQUE(voice_id, position)
);
CREATE INDEX voice_samples_voice ON voice_samples(voice_id);
INSERT INTO voice_samples(id,voice_id,position,file_name,file_path,duration_seconds)
SELECT id,id,0,'Áudio 1',sample_path,NULL FROM voices WHERE sample_path IS NOT NULL AND status<>'deleted';
ALTER TABLE jobs ADD COLUMN duration_seconds double precision;
ALTER TABLE jobs ADD COLUMN deleted_at timestamptz;
`;

export const schema3 = `
ALTER TABLE voices ADD COLUMN adjust_text boolean NOT NULL DEFAULT false;
ALTER TABLE jobs ADD COLUMN adjust_text boolean NOT NULL DEFAULT false;
ALTER TABLE jobs ADD COLUMN adjustment_status text NOT NULL DEFAULT 'disabled'
  CHECK(adjustment_status IN ('disabled','pending','applied','unchanged','rejected','failed'));
ALTER TABLE jobs ADD COLUMN adjusted_text text;
ALTER TABLE jobs ADD COLUMN adjustment_model text;
`;

export const schema4 = `
CREATE TABLE users (
  id uuid PRIMARY KEY,
  username varchar(64) NOT NULL UNIQUE CHECK(username=lower(username)),
  name varchar(100) NOT NULL,
  password_hash text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
DELETE FROM sessions;
ALTER TABLE sessions ADD COLUMN role text NOT NULL CHECK(role IN ('admin','user'));
ALTER TABLE sessions ADD COLUMN user_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE sessions ADD COLUMN admin_version text;
ALTER TABLE sessions ADD CONSTRAINT session_identity CHECK(
  (role='admin' AND user_id IS NULL AND admin_version IS NOT NULL) OR
  (role='user' AND user_id IS NOT NULL AND admin_version IS NULL)
);
CREATE INDEX sessions_user ON sessions(user_id);
ALTER TABLE voices ADD COLUMN owner_id uuid REFERENCES users(id) ON DELETE RESTRICT;
CREATE INDEX voices_owner ON voices(owner_id);
`;

export const schema6 = `
CREATE TABLE zap_preferences (owner_id uuid PRIMARY KEY REFERENCES users(id), voice_id text);
CREATE TABLE zap_auth (owner_id uuid REFERENCES users(id), key text NOT NULL, value text NOT NULL, PRIMARY KEY(owner_id,key));
CREATE TABLE zap_contacts (id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id), name varchar(100) NOT NULL, phone varchar(15) NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_id,phone), UNIQUE(owner_id,id));
CREATE TABLE zap_messages (id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id), contact_id uuid NOT NULL, voice_id text NOT NULL, text text NOT NULL, request_key uuid NOT NULL, fingerprint text NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','sent','failed','uncertain')), audio_path text, provider_id text, error text, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(owner_id,contact_id) REFERENCES zap_contacts(owner_id,id), UNIQUE(owner_id,request_key));
CREATE INDEX zap_messages_queue ON zap_messages(created_at) WHERE status='pending';
CREATE TABLE zap_previews (id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id), voice_id text NOT NULL, audio_path text NOT NULL, UNIQUE(owner_id,voice_id));
`;

export const schema12 = `
ALTER TABLE zap_contacts ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE zap_contacts ADD COLUMN whatsapp_jid text;
UPDATE zap_contacts SET whatsapp_jid=phone || '@s.whatsapp.net';
CREATE UNIQUE INDEX zap_contacts_jid ON zap_contacts(owner_id,whatsapp_jid);
ALTER TABLE zap_messages ALTER COLUMN voice_id DROP NOT NULL;
ALTER TABLE zap_messages ALTER COLUMN request_key DROP NOT NULL;
ALTER TABLE zap_messages ALTER COLUMN fingerprint DROP NOT NULL;
ALTER TABLE zap_messages ADD COLUMN direction text NOT NULL DEFAULT 'outgoing' CHECK(direction IN ('incoming','outgoing'));
ALTER TABLE zap_messages ADD COLUMN kind text NOT NULL DEFAULT 'audio' CHECK(kind IN ('text','audio'));
ALTER TABLE zap_messages ADD COLUMN audio_data bytea;
ALTER TABLE zap_messages ADD COLUMN audio_mime text NOT NULL DEFAULT 'audio/ogg';
ALTER TABLE zap_messages ADD COLUMN media_message text;
ALTER TABLE zap_messages ADD COLUMN delivery_state text CHECK(delivery_state IN ('sent','delivered','read'));
UPDATE zap_messages SET provider_id=replace(id::text,'-','') WHERE provider_id IS NULL AND status='pending';
CREATE UNIQUE INDEX zap_messages_provider ON zap_messages(owner_id,provider_id) WHERE provider_id IS NOT NULL;
CREATE INDEX zap_messages_thread ON zap_messages(owner_id,contact_id,created_at DESC,id DESC);
`;
