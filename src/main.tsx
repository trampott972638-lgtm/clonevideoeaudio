import React, { useEffect, useState, useRef, useCallback } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  Check,
  LoaderCircle,
  Menu,
  Mic,
  Pause,
  Play,
  Square,
  X,
} from "./icons";
import {
  api,
  uploadVoice,
  ApiError,
  setCsrf,
  type Voice,
  type Job,
  type Session,
} from "./api";
import "./styles.css";
import { audioDuration } from "./audio-duration";
import { prepareRecording } from "./recording-quality";
import { AdminPanel } from "./admin";
import { ZapPanel } from "./zap";
import { VideoPanel } from './video';
import { VideoLibrary } from './video-library';
import { PrepareEnvironment } from './prepare-environment';
import {TalkingPhoto} from './talking-photo';
import { Brand } from './brand';
import { AppErrorBoundary } from './app-error-boundary';
import {allMenus,visibleMenuPages,type MenuPage} from './menu-access';

type Page = "overview" | "voices" | "generate" | "zap" | "prepare" | "video" | "talking" | "videos";
const labels: Record<Page, string> = {
  talking:'Foto falante',
  prepare: 'Preparar ambiente',
  video: 'Criar vídeo',
  videos: 'Vídeos',
  overview: "Visão geral",
  voices: "Clonar Voz",
  generate: "Gerar áudio",
  zap: "Zap",
};
const statusLabels: Record<string, string> = {
  pending: "Na fila",
  processing: "Processando",
  ready: "Pronta para usar",
  verification: "Verificação pendente",
  failed: "Falhou",
  uncertain: "Conferir na ElevenLabs",
  deleting: "Excluindo",
  missing: "Indisponível",
  completed: "Concluído",
};
const time = (seconds: number) =>
  `${Math.floor((Number.isFinite(seconds) ? seconds : 0) / 60)}:${String(Math.floor((Number.isFinite(seconds) ? seconds : 0) % 60)).padStart(2, "0")}`;
const date = (value: string) =>
  new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short" }).format(
    new Date(value),
  );
const active = (j: Job) => ["pending", "processing"].includes(j.status);

function Player({
  src,
  download = false,
  compact = false,
  knownDuration = null,
  label = "áudio",
  onDelete,
}: {
  src: string;
  download?: boolean;
  compact?: boolean;
  knownDuration?: number | null;
  label?: string;
  onDelete?: () => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false),
    [duration, setDuration] = useState(0),
    [position, setPosition] = useState(0),
    [error, setError] = useState("");
  const effectiveDuration =
    knownDuration && Number.isFinite(knownDuration) ? knownDuration : duration;
  const updateDuration = () => {
    const value = audio.current?.duration;
    if (value && Number.isFinite(value)) setDuration(value);
  };
  const reportError = async () => {
    setError("Áudio indisponível.");
    if (!src.startsWith("/api/")) return;
    try {
      const response = await fetch(src, {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (response.ok) {
        await response.body?.cancel();
        return;
      }
      const body = await response.json();
      if (typeof body.error === "string") setError(body.error);
    } catch {
      /* Retain the simple error if the server cannot be reached. */
    }
  };
  const toggle = async () => {
    setError("");
    try {
      if (!audio.current) return;
      if (playing) audio.current.pause();
      else await audio.current.play();
    } catch (e) {
      // Selecting a different recording deliberately interrupts play().
      if (e instanceof DOMException && e.name === "AbortError") return;
      void reportError();
    }
  };
  return (
    <div className={"player " + (compact ? "compact" : "")}>
      <audio
        ref={audio}
        src={src}
        preload={knownDuration ? "none" : "metadata"}
        onPlay={() => {
          document.querySelectorAll("audio").forEach((other) => {
            if (other !== audio.current) other.pause();
          });
          setPlaying(true);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onLoadedMetadata={updateDuration}
        onDurationChange={updateDuration}
        onTimeUpdate={() => setPosition(audio.current?.currentTime || 0)}
        onError={() => void reportError()}
      />
      <button
        className="play-button"
        type="button"
        onClick={toggle}
        aria-label={playing ? `Pausar ${label}` : `Reproduzir ${label}`}
      >
        {playing ? <Pause size={20} /> : <Play size={20} />}
      </button>
      {compact ? (
        <>
          <span className="sample-caption">
            {playing ? "Reproduzindo" : "Ouvir áudio"}
          </span>
          <span className="player-time" aria-label="Duração do áudio">
            {effectiveDuration > 0 ? time(Math.round(effectiveDuration)) : "…"}
          </span>
        </>
      ) : (
        <>
          <input
            aria-label="Posição do áudio"
            type="range"
            min="0"
            max={effectiveDuration > 0 ? effectiveDuration : 1}
            step="0.1"
            value={position}
            onChange={(e) => {
              if (audio.current)
                audio.current.currentTime = Number(e.target.value);
              setPosition(Number(e.target.value));
            }}
          />
          <span className="player-time">
            {time(position)} /{" "}
            {effectiveDuration > 0 ? time(Math.round(effectiveDuration)) : "…"}
          </span>
        </>
      )}
      {(download || onDelete) && (
        <span className="player-actions">
          {download && (
            <a
              href={src + "?download=1"}
              className="icon-button"
              aria-label="Baixar áudio OGG"
              title="Baixar OGG"
            >
              Baixar
            </a>
          )}
          {onDelete && (
            <button
              type="button"
              className="audio-delete"
              aria-label={`Excluir ${label}`}
              onClick={onDelete}
            >
              Excluir
            </button>
          )}
        </span>
      )}
      {error && (
        <span className="inline-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
function Login({
  onLogin,
  admin = false,
}: {
  onLogin: (session: Session) => void;
  admin?: boolean;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <div className="login-layout">
      <form
        className="login-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            const login = await api<{ csrf: string }>(
              admin ? "/admin/login" : "/login",
              {
                method: "POST",
                body: JSON.stringify({
                  password,
                  ...(admin ? {} : { username }),
                }),
              },
            );
            setCsrf(login.csrf);
            onLogin(await api<Session>(admin ? '/admin/session' : '/session'));
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <h1>{admin ? "Administração" : "Acessar painel"}</h1>
        {!admin && (
          <>
            <label htmlFor="username">Usuário</label>
            <input
              id="username"
              required
              autoComplete="username"
              autoCapitalize="none"
              maxLength={64}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </>
        )}
        <label htmlFor="password">Senha de acesso</label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          placeholder="Digite sua senha"
          value={password}
          maxLength={256}
          required
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <button className="button primary" disabled={busy}>
          {busy ? <LoaderCircle className="spin" size={20} /> : null}
          {busy ? "Entrando…" : "Entrar"}
        </button>
        {admin && <a className="login-admin-link" href="/">Entrar no site</a>}
      </form>
    </div>
  );
}

function App() {
  const adminPage = window.location.pathname.replace(/\/$/, "") === "/admin";
  const [session, setSession] = useState<Session | null>(null),
    [loading, setLoading] = useState(true),
    [bootError, setBootError] = useState("");
  const [selectedPage, setPage] = useState<Page>("voices"),
    [voices, setVoices] = useState<Voice[]>([]),
    [jobs, setJobs] = useState<Job[]>([]),
    [modal, setModal] = useState(false),
    [mobile, setMobile] = useState(false),
    [selected, setSelected] = useState(""),
    [toast, setToast] = useState<{ text: string; error: boolean } | null>(null),
    [syncing, setSyncing] = useState(false),
    [deleting, setDeleting] = useState<Voice | null>(null),
    [deletingAudio, setDeletingAudio] = useState<Job | null>(null),
    [busyDeleteAudio, setBusyDeleteAudio] = useState(false),
    [busyDelete, setBusyDelete] = useState(false);
  const dataEpoch = useRef(0);
  const menuAccess=session?.user?.menuAccess??allMenus;
  const availablePages=visibleMenuPages(menuAccess);
  const page=availablePages.includes(selectedPage as MenuPage)?selectedPage:availablePages[0]??null;
  const resetUserData = useCallback(() => {
    dataEpoch.current++;
    setVoices([]);
    setJobs([]);
    setPage("voices");
    setMobile(false);
    setSelected("");
    setModal(false);
    setDeleting(null);
    setDeletingAudio(null);
    setToast(null);
  }, []);
  const notify = useCallback(
    (text: string, error = false) => setToast({ text, error }),
    [],
  );
  const invalidateUserSession = useCallback(() => {
    resetUserData();
    setSession(null);
    setCsrf('');
    setBootError('Sua sessão terminou ou mudou em outra aba. Entre novamente.');
  }, [resetUserData]);
  useEffect(() => {
    api<Session>(adminPage ? '/admin/session' : '/session')
      .then((s) => {
        setCsrf(s.csrf);
        setSession(s);
      })
      .catch((e) => {
        if (!(e instanceof ApiError) || e.status !== 401)
          setBootError(e.message);
      })
      .finally(() => setLoading(false));
  }, []);
  const refresh = useCallback(async () => {
    if(!menuAccess.voice) return;
    const epoch = dataEpoch.current;
    try {
      const [v, j] = await Promise.all([
        api<Voice[]>("/voices"),
        api<Job[]>("/jobs"),
      ]);
      // An earlier account's in-flight poll must not repopulate the next login.
      if (epoch !== dataEpoch.current) return;
      setVoices(v);
      setJobs(j);
    } catch (e) {
      if (epoch !== dataEpoch.current) return;
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) invalidateUserSession();
      throw e;
    }
  }, [invalidateUserSession,menuAccess.voice]);
  useEffect(() => {
    if (!session || session.role !== "user" || adminPage || !menuAccess.voice) return;
    let alive = true;
    let failures = 0, ended = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        await refresh();
        failures = 0;
      } catch (e) {
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) ended = true;
        else { failures++; if (alive) notify((e as Error).message, true); }
      } finally {
        if (alive && !ended) timer = setTimeout(poll, Math.min(60000, 4000 * 2 ** Math.min(failures, 4)));
      }
    };
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [session, refresh, notify]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.error ? 8000 : 3000);
    return () => clearTimeout(timer);
  }, [toast]);
  const navigate = (p: Page) => {
    if(!availablePages.includes(p as MenuPage)) return;
    setPage(p);
    setMobile(false);
  };
  const useVoice = (voice: Voice) => {
    setSelected(voice.id);
    navigate("generate");
  };
  const ready = voices.filter((v) => v.status === "ready");
  const generated = jobs.filter((j) => j.kind === "generate");
  const sync = async () => {
    setSyncing(true);
    try {
      const result = await api<{ sampleRecoveryFailed?: number }>(
        "/voices/sync",
        { method: "POST" },
      );
      await refresh();
      notify(
        result.sampleRecoveryFailed
          ? "Vozes atualizadas. Não foi possível recuperar alguns áudios antigos."
          : "Vozes atualizadas.",
        Boolean(result.sampleRecoveryFailed),
      );
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      setSyncing(false);
    }
  };
  if (loading)
    return (
      <div className="loading-screen">
        <Brand />
        <LoaderCircle className="spin" />
      </div>
    );
  if (!session || (session.role === "admin") !== adminPage)
    return (
      <>
        {bootError && (
          <div className="boot-error" role="alert">
            {bootError}{" "}
            <button onClick={() => location.reload()}>Recarregar</button>
          </div>
        )}
        <Login
          admin={adminPage}
          onLogin={(s) => {
            resetUserData();
            setCsrf(s.csrf);
            setSession(s);
            setBootError("");
          }}
        />
      </>
    );
  if (session.role === "admin")
    return (
      <AdminPanel
        onUnauthorized={() => {
          resetUserData();
          setSession(null);
          setCsrf("");
        }}
        onLogout={async () => {
          await api('/admin/logout', { method: 'POST' });
          resetUserData();
          setSession(null);
          setCsrf("");
        }}
      />
    );
  return (
    <div className="app-shell">
      {mobile && (
        <div className="mobile-backdrop" onClick={() => setMobile(false)} />
      )}
      <aside className={"sidebar " + (mobile ? "open" : "")}>
        <Brand />
        <nav aria-label="Menu principal">
          {availablePages.map((id) => (
            <button
              key={id}
              className={"nav-item " + (page === id ? "active" : "")}
              onClick={() => navigate(id)}
            >
              {labels[id]}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button
            className="account"
            onClick={async () => {
              try {
                await api("/logout", { method: "POST" });
                resetUserData();
                setSession(null);
                setCsrf("");
              } catch (e) {
                notify((e as Error).message, true);
              }
            }}
          >
            Sair
          </button>
        </div>
      </aside>
      <div className="main-shell">
        <header className={page === 'zap' ? 'topbar zap-topbar' : 'topbar'}>
          <Brand />
          <button
            className="icon-button mobile-menu"
            aria-label="Abrir menu"
            onClick={() => setMobile(true)}
          >
            <Menu size={25} />
          </button>
        </header>
        <main>
          {!page&&<section className="panel"><h1>Nenhum menu disponível</h1><p>Peça ao administrador para liberar os menus deste acesso.</p></section>}
          {page === "overview" && (
            <>
              <div className="page-heading">
                <h1>Visão geral</h1>
                <div className="page-actions">
                  <button
                    className="button secondary"
                    onClick={() => setModal(true)}
                  >
                    Clonar voz
                  </button>
                  <button
                    className="button primary"
                    disabled={!ready.length}
                    onClick={() => navigate("generate")}
                  >
                    Gerar áudio
                  </button>
                </div>
              </div>
              <section className="section">
                <div className="section-heading">
                  <h2>Minhas vozes</h2>
                  {voices.length > 3 && (
                    <button
                      className="text-button"
                      onClick={() => navigate("voices")}
                    >
                      Ver todas
                    </button>
                  )}
                </div>
                {voices.length ? (
                  <div className="voice-grid">
                    {voices.slice(0, 3).map((v) => (
                      <VoiceCard
                        key={v.id}
                        voice={v}
                        onUse={() => useVoice(v)}
                        onDelete={() => setDeleting(v)}
                      />
                    ))}
                  </div>
                ) : (
                  <Empty
                    title="Nenhuma voz clonada"
                    text="Clique em Clonar voz para começar."
                  />
                )}
              </section>
              {!!generated.length && (
                <section className="section">
                  <div className="section-heading">
                    <h2>Áudios recentes</h2>
                  </div>
                  <JobList
                    jobs={generated.slice(0, 5)}
                    onDelete={setDeletingAudio}
                  />
                </section>
              )}
            </>
          )}
          {page === "zap" && <ZapPanel notify={notify} onSessionExpired={invalidateUserSession} />}
          {page === 'video' && <VideoPanel key={session.user?.id} onSessionExpired={invalidateUserSession} />}
          {page === 'prepare' && <PrepareEnvironment key={session.user?.id} onSessionExpired={invalidateUserSession} />}
          {page === 'talking' && <TalkingPhoto key={session.user?.id} onSessionExpired={invalidateUserSession} />}
          {page === 'videos' && <VideoLibrary key={session.user?.id} onSessionExpired={invalidateUserSession} />}
          {page === "voices" && (
            <VoiceLibrary
              voices={voices}
              onAdd={() => setModal(true)}
              onUse={useVoice}
              onDelete={setDeleting}
              onSync={sync}
              syncing={syncing}
            />
          )}
          {page === "generate" && (
            <Generate
              voices={voices}
              selected={selected}
              setSelected={setSelected}
              jobs={generated}
              onAdd={() => setModal(true)}
              onCreated={async () => {
                notify("Preparando seu áudio.");
                try {
                  await refresh();
                } catch {
                  notify(
                    "Áudio enviado. Aguarde a atualização da lista; não é preciso gerar novamente.",
                  );
                }
              }}
              notify={notify}
              maxText={session.limits.maxText}
              maxTextV4={session.limits.maxTextV4}
              onDeleteAudio={setDeletingAudio}
            />
          )}
        </main>
      </div>
      {modal && menuAccess.voice && (
        <CloneModal
          limits={session.limits}
          onClose={() => setModal(false)}
          onCreated={async () => {
            setModal(false);
            navigate("voices");
            notify("Preparando sua voz.");
            try {
              await refresh();
            } catch {
              notify(
                "Voz enviada. Aguarde a atualização da lista; não é preciso clonar novamente.",
              );
            }
          }}
        />
      )}
      {deleting && menuAccess.voice && (
        <ConfirmDelete
          voice={deleting}
          busy={busyDelete}
          onClose={() => {
            if (!busyDelete) setDeleting(null);
          }}
          onConfirm={async () => {
            setBusyDelete(true);
            try {
              await api(
                "/voices/" + deleting.id,
                { method: "DELETE" },
                crypto.randomUUID(),
              );
              setDeleting(null);
              await refresh();
              notify("Exclusão solicitada.");
            } catch (e) {
              notify((e as Error).message, true);
            } finally {
              setBusyDelete(false);
            }
          }}
        />
      )}
      {deletingAudio && menuAccess.voice && (
        <Modal
          label="Excluir áudio"
          busy={busyDeleteAudio}
          onClose={() => {
            if (!busyDeleteAudio) setDeletingAudio(null);
          }}
        >
          <h2>Excluir áudio?</h2>
          <p className="modal-description">
            O áudio de “{deletingAudio.voice_name}” será removido.
          </p>
          <div className="confirm-actions">
            <button
              className="button secondary"
              disabled={busyDeleteAudio}
              onClick={() => setDeletingAudio(null)}
            >
              Cancelar
            </button>
            <button
              className="button destructive"
              disabled={busyDeleteAudio}
              onClick={async () => {
                setBusyDeleteAudio(true);
                try {
                  await api(`/jobs/${deletingAudio.id}/audio`, {
                    method: "DELETE",
                  });
                  setDeletingAudio(null);
                  await refresh();
                  notify("Áudio excluído.");
                } catch (e) {
                  notify((e as Error).message, true);
                } finally {
                  setBusyDeleteAudio(false);
                }
              }}
            >
              {busyDeleteAudio && <LoaderCircle className="spin" size={20} />}
              Excluir áudio
            </button>
          </div>
        </Modal>
      )}
      {toast && (
        <div
          className={"toast " + (toast.error ? "error" : "")}
          role={toast.error ? "alert" : "status"}
        >
          {toast.error ? <Activity size={18} /> : <Check size={18} />}
          <span>{toast.text}</span>
          <button
            className="icon-button"
            aria-label="Fechar notificação"
            onClick={() => setToast(null)}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
function Empty({ title, text }: { title: string; text?: string }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {text && <p>{text}</p>}
    </div>
  );
}
function VoiceCard({
  voice: v,
  onUse,
  onDelete,
}: {
  voice: Voice;
  onUse: () => void;
  onDelete: () => void;
}) {
  return (
    <article className="voice-card">
      <h3>{v.name}</h3>
      <span className={"badge " + v.status}>
        {v.status === "ready"
          ? "Pronta para usar"
          : v.status === "pending" && v.clone_progress
            ? "Processando"
            : statusLabels[v.status] || v.status}
      </span>
      {v.status === "pending" && v.clone_progress && (
        <p className="clone-stage" role="status">
          {v.clone_progress.phase === "preparing"
            ? `Preparando áudio ${v.clone_progress.current} de ${v.clone_progress.total}`
            : `Clonando com ${v.clone_progress.total} ${v.clone_progress.total === 1 ? "áudio" : "áudios"}`}
        </p>
      )}
      <div className="voice-sample">
        {v.samples?.length ? (
          <div className="saved-samples">
            {v.samples.map((sample, i) => (
              <div className="saved-sample" key={sample.id}>
                <strong>Áudio {i + 1}</strong>
                <span className="sample-file-name" title={sample.name}>
                  {sample.name}
                </span>
                <Player
                  compact
                  label={`áudio ${i + 1}`}
                  knownDuration={sample.duration_seconds}
                  src={`/api/voices/${v.id}/samples/${sample.id}/audio`}
                />
              </div>
            ))}
          </div>
        ) : v.has_sample ? (
          <Player compact src={"/api/voices/" + v.id + "/sample"} />
        ) : v.status === "pending" && v.clone_progress ? null : (
          <span className="subtle">
            {v.status === "pending"
              ? "Preparando voz…"
              : "Sem amostra disponível"}
          </span>
        )}
      </div>
      {v.error && v.status !== "ready" && (
        <p className="voice-notice" role="alert">
          {v.error}
        </p>
      )}
      {v.status === "verification" && (
        <p className="voice-notice">
          Conclua a verificação na ElevenLabs e atualize as vozes.
        </p>
      )}
      {v.status === "uncertain" && (
        <p className="voice-notice">
          Confira na ElevenLabs e clique em Atualizar vozes.
        </p>
      )}
      <div className="voice-actions">
        <button
          className="button primary voice-use"
          disabled={v.status !== "ready"}
          onClick={onUse}
        >
          Usar esta voz
        </button>
        <button
          className="button delete-voice"
          disabled={["pending", "deleting", "uncertain"].includes(v.status)}
          aria-label={"Excluir voz " + v.name}
          onClick={onDelete}
        >
          Excluir
        </button>
      </div>
    </article>
  );
}
function VoiceLibrary({
  voices,
  onAdd,
  onUse,
  onDelete,
  onSync,
  syncing,
}: {
  voices: Voice[];
  onAdd: () => void;
  onUse: (v: Voice) => void;
  onDelete: (v: Voice) => void;
  onSync: () => void;
  syncing: boolean;
}) {
  const [search, setSearch] = useState("");
  const filtered = voices.filter((v) =>
    v.name.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
  );
  return (
    <>
      <div className="page-heading">
        <h1>Minhas vozes</h1>
        <button className="button primary" onClick={onAdd}>
          Clonar
        </button>
      </div>
      <div className="library-toolbar">
        <input
          aria-label="Buscar vozes"
          placeholder="Buscar voz"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button
          className="button secondary"
          onClick={onSync}
          disabled={syncing}
        >
          {syncing && <LoaderCircle className="spin" size={18} />}Atualizar
          vozes
        </button>
      </div>
      {filtered.length ? (
        <div className="voice-grid library">
          {filtered.map((v) => (
            <VoiceCard
              key={v.id}
              voice={v}
              onUse={() => onUse(v)}
              onDelete={() => onDelete(v)}
            />
          ))}
        </div>
      ) : (
        <Empty
          title={search ? "Nenhuma voz encontrada" : "Nenhuma voz clonada"}
        />
      )}
    </>
  );
}
function JobList({
  jobs,
  onDelete,
}: {
  jobs: Job[];
  onDelete: (job: Job) => void;
}) {
  if (!jobs.length) return null;
  return (
    <div className="job-list">
      {jobs.map((j) => (
        <article className="job-row" key={j.id}>
          <div className="job-info">
            <strong>{j.voice_name}</strong>
            <p>{j.text || "Geração de áudio"}</p>
            <div className="job-meta">
              <span>{date(j.created_at)}</span>
              <span className={"job-status " + j.status}>
                {active(j) && <LoaderCircle size={16} className="spin" />}
                {statusLabels[j.status]}
              </span>
            </div>
            {j.error && (
              <p className="job-error" role="alert">
                {j.error}
              </p>
            )}
          </div>
          {j.has_audio && (
            <Player
              src={"/api/jobs/" + j.id + "/audio"}
              knownDuration={j.duration_seconds}
              label={`áudio de ${j.voice_name}`}
              download
              onDelete={() => onDelete(j)}
            />
          )}
        </article>
      ))}
    </div>
  );
}
function Generate({
  voices,
  selected,
  setSelected,
  jobs,
  onAdd,
  onCreated,
  notify,
  maxText,
  maxTextV4,
  onDeleteAudio,
}: {
  voices: Voice[];
  selected: string;
  setSelected: (s: string) => void;
  jobs: Job[];
  onAdd: () => void;
  onCreated: () => Promise<void>;
  notify: (s: string, e?: boolean) => void;
  maxText: number;
  maxTextV4: number;
  onDeleteAudio: (job: Job) => void;
}) {
  const [text, setText] = useState(""),
    [inputMode,setInputMode]=useState<'text'|'audio'>('text'),
    [audioFile,setAudioFile]=useState<File|null>(null),
    [audioUrl,setAudioUrl]=useState(''),
    [speechVersion, setSpeechVersion] = useState<"v2" | "v4">("v2"),
    [adjustText, setAdjustText] = useState(false),
    [busy, setBusy] = useState(false);
  const key = useRef(crypto.randomUUID());
  const ready = voices.filter((v) => v.status === "ready"),
    voice = ready.find((v) => v.id === selected),
    count = text.length;
  const textLimit = speechVersion === "v4" ? maxTextV4 : maxText;
  const validInput=inputMode==='text'?!!text.trim()&&count<=textLimit:!!audioFile;
  useEffect(()=>{
    const url=audioFile?URL.createObjectURL(audioFile):'';setAudioUrl(url);
    return ()=>{if(url)URL.revokeObjectURL(url);};
  },[audioFile]);
  useEffect(() => {
    if (!ready.some((v) => v.id === selected)) setSelected(ready[0]?.id || "");
  }, [voices, selected, setSelected]);
  return (
    <>
      <div className="page-heading">
        <h1>Gerar áudio</h1>
      </div>
      <form
        className="panel generation-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || !voice || !validInput) return;
          setBusy(true);
          try {
            if(inputMode==='audio'){
              const form=new FormData();form.set('voiceId',selected);form.set('audio',audioFile!);
              await api('/generations/audio',{method:'POST',body:form},key.current);
            }else await api(
              "/generations",
              {
                method: "POST",
                body: JSON.stringify({
                  voiceId: selected,
                  text,
                  adjustText,
                  speechVersion,
                }),
              },
              key.current,
            );
            key.current = crypto.randomUUID();
            await onCreated();
          } catch (e) {
            notify((e as Error).message, true);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="voice-field">
          <div>
            <label htmlFor="voice-select">Selecione uma voz</label>
            <select
              id="voice-select"
              value={selected}
              onChange={(e) => {
                setSelected(e.target.value);
                key.current = crypto.randomUUID();
              }}
              disabled={busy || !ready.length}
            >
              {!ready.length && (
                <option value="">Nenhuma voz disponível</option>
              )}
              {ready.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </div>
          {voice?.has_sample && (
            <Player
              compact
              knownDuration={voice.samples?.[0]?.duration_seconds}
              src={"/api/voices/" + voice.id + "/sample"}
            />
          )}
        </div>
        {!ready.length && (
          <button type="button" className="text-button" onClick={onAdd}>
            Clonar voz
          </button>
        )}
        <div className="talking-mode" role="group" aria-label="Forma de gerar áudio">
          {([['text','Texto'],['audio','Enviar áudio']] as const).map(([mode,label])=><button key={mode} type="button" className={'button '+(inputMode===mode?'primary':'secondary')} aria-pressed={inputMode===mode} disabled={busy} onClick={()=>{if(mode===inputMode)return;setInputMode(mode);if(mode==='audio')setAudioFile(null);key.current=crypto.randomUUID();}}>{label}</button>)}
        </div>
        {inputMode==='audio'?<>
          <label htmlFor="generation-audio">Arquivo de áudio</label>
          <input id="generation-audio" type="file" accept="audio/*,.ogg,.opus,.mp3,.m4a,.wav,.flac,.webm,.aac,.mp4" required disabled={busy} onChange={e=>{
            const file=e.target.files?.[0]||null;
            if(file&&file.size>20*1024*1024){notify('Envie um áudio de até 20 MB.',true);e.target.value='';setAudioFile(null);}
            else setAudioFile(file);
            key.current=crypto.randomUUID();
          }}/>
          <p className="subtle">Troca a voz preservando a interpretação da gravação. Até 5 minutos.</p>
          {audioUrl&&<audio controls preload="metadata" src={audioUrl} aria-label="Áudio enviado"/>}
        </>:<>
        <label htmlFor="speech-text">Texto para gerar áudio</label>
        <textarea
          id="speech-text"
          value={text}
          placeholder="Digite o texto que deseja transformar em áudio."
          onChange={(e) => {
            setText(e.target.value);
            key.current = crypto.randomUUID();
          }}
          disabled={busy}
        />
        <label className="checkbox-label adjustment-option">
          <input
            type="checkbox"
            checked={adjustText}
            disabled={busy}
            onChange={(e) => {
              setAdjustText(e.target.checked);
              key.current = crypto.randomUUID();
            }}
          />
          <span>Usar IA para ajustar texto</span>
        </label>
        <div className="speech-version-field">
          <label htmlFor="speech-version">Versão da voz</label>
          <select
            id="speech-version"
            value={speechVersion}
            required
            disabled={busy}
            onChange={(e) => {
              setSpeechVersion(e.target.value as "v2" | "v4");
              key.current = crypto.randomUUID();
            }}
          >
            <option value="v2">V2</option>
            <option value="v4">V4</option>
          </select>
        </div>
        </>}
        <div className="generation-actions">
          {inputMode==='text'&&
          <span className={count > textLimit ? "inline-error" : "subtle"}>
            {count.toLocaleString("pt-BR")} /{" "}
            {textLimit.toLocaleString("pt-BR")} caracteres
          </span>}
          <button
            className="button primary"
            disabled={busy || !voice || !validInput}
          >
            {busy && <LoaderCircle className="spin" size={20} />}{" "}
            {busy ? "Enviando…" : "Gerar áudio"}
          </button>
        </div>
      </form>
      {!!jobs.length && (
        <section className="section">
          <div className="section-heading">
            <h2>Seus áudios</h2>
          </div>
          <JobList jobs={jobs} onDelete={onDeleteAudio} />
        </section>
      )}
    </>
  );
}

function Modal({
  children,
  onClose,
  busy = false,
  label,
}: {
  children: React.ReactNode;
  onClose: () => void;
  busy?: boolean;
  label: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    const el = dialog.current;
    return () => el?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="modal"
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialog.current && !busy) onClose();
      }}
    >
      <div className="modal-inner">
        <button
          className="icon-button modal-close"
          type="button"
          aria-label="Fechar"
          disabled={busy}
          onClick={onClose}
        >
          <X size={20} />
        </button>
        {children}
      </div>
    </dialog>
  );
}
type Sample = {
  id: string;
  source: "audio" | "video";
  file: File;
  url: string;
  duration: number | null;
  checking: boolean;
};
function CloneModal({
  limits,
  onClose,
  onCreated,
}: {
  limits: Session["limits"];
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const [mode, setMode] = useState<"upload" | "video" | "record">("upload"),
    [uploadProgress, setUploadProgress] = useState<number | null>(0),
    [name, setName] = useState(""),
    [files, setFiles] = useState<Sample[]>([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [recording, setRecording] = useState(false),
    [starting, setStarting] = useState(false),
    [preparing, setPreparing] = useState(false),
    [seconds, setSeconds] = useState(0);
  const input = useRef<HTMLInputElement>(null),
    recorder = useRef<MediaRecorder | null>(null),
    stream = useRef<MediaStream | null>(null),
    chunks = useRef<Blob[]>([]),
    mounted = useRef(true),
    samplesRef = useRef<Sample[]>([]),
    key = useRef(crypto.randomUUID()),
    recordStart = useRef(0);
  const preparation = useRef<AbortController | null>(null);
  const selectedDuration = files.reduce((sum, f) => sum + (f.duration || 0), 0);
  const durationExceeded = selectedDuration > limits.maxSampleSeconds;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      preparation.current?.abort();
      if (recorder.current?.state === "recording") recorder.current.stop();
      stream.current?.getTracks().forEach((t) => t.stop());
      samplesRef.current.forEach((f) => URL.revokeObjectURL(f.url));
    };
  }, []);
  const addFiles = useCallback(
    (
      incoming: File[],
      durationHint?: number,
      source: Sample["source"] = "audio",
    ) => {
      if (!mounted.current) return;
      if (
        source === "video" &&
        incoming.some((file) => !/\.(mp4|mov|webm|mkv|m4v|3gp)$/i.test(file.name))
      ) {
        setError("Envie vídeos MP4, MOV, WebM, MKV, M4V ou 3GP com áudio.");
        return;
      }
      const current = samplesRef.current;
      if (current.length + incoming.length > limits.maxFiles) {
        setError(`Adicione até ${limits.maxFiles} arquivos.`);
        return;
      }
      if (
        incoming.some((f) => f.size > limits.maxFileMB * 1024 * 1024 || !f.size)
      ) {
        setError(
          `Cada arquivo deve ter conteúdo e até ${limits.maxFileMB} MB.`,
        );
        return;
      }
      if (
        [...current.map((s) => s.file), ...incoming].reduce(
          (sum, f) => sum + f.size,
          0,
        ) >
        limits.maxTotalMB * 1024 * 1024
      ) {
        setError(`O total deve ser de até ${limits.maxTotalMB} MB.`);
        return;
      }
      const added = incoming.map((file) => ({
        file,
        source,
        id: crypto.randomUUID(),
        url: URL.createObjectURL(file),
        duration: durationHint && durationHint > 0 ? durationHint : null,
        checking: !durationHint,
      }));
      const next = [...current, ...added];
      samplesRef.current = next;
      setFiles(next);
      key.current = crypto.randomUUID();
      setError("");
      void (async () => {
        for (const sample of added) {
          if (!mounted.current) break;
          if (sample.duration) continue;
          const duration = await audioDuration(
            sample.file,
            sample.url,
            sample.source === "video",
          );
          if (!mounted.current) break;
          const updated = samplesRef.current.map((s) =>
            s.id === sample.id ? { ...s, duration, checking: false } : s,
          );
          samplesRef.current = updated;
          setFiles(updated);
        }
      })();
    },
    [limits],
  );
  const stop = () => {
    if (recorder.current?.state === "recording") recorder.current.stop();
    stream.current?.getTracks().forEach((t) => t.stop());
  };
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - recordStart.current) / 1000);
      setSeconds(elapsed);
      if (elapsed >= limits.maxSampleSeconds) stop();
    }, 250);
    return () => clearInterval(timer);
  }, [recording, limits.maxSampleSeconds]);
  const start = async () => {
    setError("");
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setError(
        "A gravação precisa de HTTPS e de um navegador compatível. Você pode enviar um arquivo.",
      );
      return;
    }
    if (files.length >= limits.maxFiles) {
      setError("Remova uma amostra antes de gravar outra.");
      return;
    }
    setStarting(true);
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: {
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 },
      } });
      if (!mounted.current) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      stream.current = media;
      const mime = [
        "audio/webm;codecs=opus",
        "audio/mp4",
        "audio/ogg;codecs=opus",
      ].find((t) => MediaRecorder.isTypeSupported(t));
      const rec = new MediaRecorder(
        media,
        { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 256000 },
      );
      recorder.current = rec;
      const recordingChunks: Blob[] = [];
      chunks.current = recordingChunks;
      let startedAt = 0;
      let total = 0;
      rec.ondataavailable = (e) => {
        if (e.data.size) {
          recordingChunks.push(e.data);
          total += e.data.size;
          if (
            total >=
            Math.min(limits.maxFileMB, limits.maxTotalMB) * 1024 * 1024
          )
            stop();
        }
      };
      rec.onerror = () => {
        if (mounted.current) {
          setError("A gravação foi interrompida. Tente novamente.");
          setRecording(false);
        }
        media.getTracks().forEach((t) => t.stop());
      };
      rec.onstop = async () => {
        media.getTracks().forEach((t) => t.stop());
        if (!mounted.current) return;
        setRecording(false);
        const type = rec.mimeType || "audio/webm";
        const blob = new Blob(recordingChunks, { type });
        if (!blob.size) return;
        setPreparing(true);
        const controller = new AbortController(); preparation.current = controller;
        try {
          const remaining = limits.maxTotalMB * 1024 * 1024 - samplesRef.current.reduce((sum, sample) => sum + sample.file.size, 0);
          const prepared = await prepareRecording(blob, { maxBytes: Math.min(limits.maxFileMB * 1024 * 1024, remaining), durationHint: Math.max(0.001, (Date.now() - startedAt) / 1000), signal: controller.signal });
          if (!mounted.current || controller.signal.aborted) return;
          const outputType = prepared.blob.type;
          const extension = outputType.includes('wav') ? 'wav' : outputType.includes('mp4') ? 'm4a' : outputType.includes('ogg') ? 'ogg' : 'webm';
          addFiles([new File([prepared.blob], `gravacao-${Date.now()}.${extension}`, { type: outputType })], prepared.duration);
          if (prepared.notice) setError(prepared.notice);
        } catch { /* Local preparation is cancelled when the modal unmounts. */ }
        finally { if (mounted.current) setPreparing(false); }
      };
      rec.start(1000);
      recordStart.current = Date.now();
      startedAt = recordStart.current;
      setSeconds(0);
      setRecording(true);
    } catch {
      stream.current?.getTracks().forEach((t) => t.stop());
      if (mounted.current)
        setError(
          "Não foi possível acessar o microfone. Confira a permissão no navegador.",
        );
    } finally {
      if (mounted.current) setStarting(false);
    }
  };
  return (
    <Modal label="Clonar voz" onClose={onClose} busy={busy || preparing}>
      <h2>Clonar voz</h2>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (preparing || recording || starting || busy) return;
          setBusy(true);
          setError("");
          setUploadProgress(0);
          try {
            const form = new FormData();
            form.set("name", name.trim());
            files.forEach((s) => form.append("files", s.file));
            await uploadVoice(form, key.current, (progress) => {
              if (mounted.current) setUploadProgress(progress);
            });
            await onCreated();
          } catch (e) {
            if (mounted.current) setError((e as Error).message);
          } finally {
            if (mounted.current) setBusy(false);
          }
        }}
      >
        <label htmlFor="voice-name">Nome da voz</label>
        <input
          id="voice-name"
          autoFocus
          placeholder="Ex.: Minha voz principal"
          value={name}
          maxLength={100}
          required
          disabled={busy}
          onChange={(e) => {
            setName(e.target.value);
            key.current = crypto.randomUUID();
          }}
        />
        <div className="tabs clone-tabs" role="tablist" aria-label="Origem da amostra">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "upload"}
            className={mode === "upload" ? "active" : ""}
            disabled={busy || recording || starting || preparing}
            onClick={() => setMode("upload")}
          >
            Enviar áudio
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "video"}
            className={mode === "video" ? "active" : ""}
            disabled={busy || recording || starting || preparing}
            onClick={() => setMode("video")}
          >
            Enviar vídeo
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "record"}
            className={mode === "record" ? "active" : ""}
            disabled={busy || recording || starting || preparing}
            onClick={() => setMode("record")}
          >
            Gravar agora
          </button>
        </div>
        {mode !== "record" ? (
          <div
            className="upload-zone"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (!busy) addFiles(
                Array.from(e.dataTransfer.files),
                undefined,
                mode === "video" ? "video" : "audio",
              );
            }}
          >
            <p>{mode === "video"
              ? "Selecione os vídeos ou arraste para cá. Usaremos somente o áudio para clonar a voz."
              : "Selecione os áudios ou arraste para cá."}</p>
            {mode === "video" && (
              <p>MP4, MOV, WebM, MKV, M4V ou 3GP. Prefira uma pessoa falando, sem música ao fundo.</p>
            )}
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => input.current?.click()}
            >
              Selecionar arquivos
            </button>
            <details className="upload-limits">
              <summary>Limites dos arquivos</summary>
              <p>
                Até {limits.maxFiles} arquivos, {limits.maxFileMB} MB por
                arquivo e {limits.maxTotalMB} MB no total.
                {mode === "video" && " O tamanho considera o vídeo completo, antes de extrair o áudio."}
                {" "}Até {time(limits.maxSampleSeconds)} de amostras no total.
              </p>
            </details>
            <input
              type="file"
              key={mode}
              ref={input}
              hidden
              multiple
              accept={mode === "video"
                ? "video/mp4,video/quicktime,video/webm,video/x-matroska,video/x-m4v,video/3gpp,.mp4,.mov,.webm,.mkv,.m4v,.3gp"
                : "audio/*,.mp3,.wav,.m4a,.ogg,.flac,.webm,.aac"}
              aria-label={mode === "video" ? "Selecionar vídeos para clonar voz" : "Selecionar áudios para clonar voz"}
              onChange={(e) => {
                addFiles(
                  Array.from(e.target.files || []),
                  undefined,
                  mode === "video" ? "video" : "audio",
                );
                e.target.value = "";
              }}
            />
          </div>
        ) : (
          <div className={"recorder " + (recording ? "recording" : "")}>
            <strong>
              {recording
                ? "Ouvindo a sua voz…"
                : preparing ? "Ajustando volume…"
                : seconds > 0
                  ? "Gravação concluída"
                  : "Pronto para gravar?"}
            </strong>
            <span className="record-time">{time(seconds)}</span>
            <button
              type="button"
              className={"button " + (recording ? "stop-button" : "primary")}
              disabled={busy || starting || preparing}
              onClick={() => (recording ? stop() : void start())}
            >
              {starting || preparing ? (
                <LoaderCircle size={16} className="spin" />
              ) : recording ? (
                <Square size={14} />
              ) : (
                <Mic size={16} />
              )}{" "}
              {preparing ? "Preparando gravação…" : starting
                ? "Acessando microfone…"
                : recording
                  ? "Parar gravação"
                  : seconds > 0
                    ? "Gravar novamente"
                    : "Iniciar gravação"}
            </button>
          </div>
        )}
        <p className="sample-advice">
          Prefira 1 a 2 minutos de fala sem ruído.
        </p>
        {!!files.length && (
          <>
            <p className="sample-total">
              {files.length}{" "}
              {files.length === 1 ? "amostra selecionada" : "amostras selecionadas"}
              {files.every((f) => f.duration !== null)
                ? ` · ${time(selectedDuration)} no total`
                : ""}
            </p>
            <div className="sample-list">
              {files.map((f, i) => (
                <div className="sample-item" key={f.id}>
                  <div className="sample-item-name">
                    <span title={f.file.name}>
                      <strong>{f.source === "video" ? "Vídeo" : "Áudio"} {i + 1}</strong>
                      <span className="sample-file-name">{f.file.name}</span>
                    </span>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={"Remover " + f.file.name}
                      disabled={busy || recording}
                      onClick={() => {
                        URL.revokeObjectURL(f.url);
                        const next = samplesRef.current.filter(
                          (s) => s.id !== f.id,
                        );
                        samplesRef.current = next;
                        setFiles(next);
                        key.current = crypto.randomUUID();
                      }}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  {f.source === "video" ? (
                    <>
                      <video
                        className="sample-video"
                        src={f.url}
                        controls
                        playsInline
                        preload="metadata"
                        aria-label={`Prévia do vídeo ${i + 1}`}
                        onError={(event) => { event.currentTarget.hidden = true; }}
                      />
                      <span className="subtle">A clonagem usa somente o áudio. Se o navegador não reproduzir este formato, você ainda pode enviar o arquivo.</span>
                    </>
                  ) : (
                    <Player
                      src={f.url}
                      compact
                      label={`áudio ${i + 1}`}
                      knownDuration={f.duration}
                    />
                  )}
                  {!f.checking && !f.duration && (
                    <span className="subtle">
                      Duração disponível após processar.
                    </span>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        {busy && (
          <div className="upload-progress" role="status" aria-live="polite">
            <span>
              {uploadProgress === 100
                ? "Envio concluído. Confirmando recebimento."
                : `Enviando ${files.length} ${files.length === 1 ? "amostra" : "amostras"}${uploadProgress === null ? "" : ` · ${uploadProgress}%`}`}
            </span>
            <progress
              aria-label="Envio das amostras"
              max={100}
              value={uploadProgress === null ? undefined : uploadProgress}
            />
          </div>
        )}
        {durationExceeded && (
          <div className="form-error" role="alert">
            As amostras excedem o limite total de {time(limits.maxSampleSeconds)}.
          </div>
        )}
        <button
          className="button primary clone-button"
          disabled={
            busy ||
            recording ||
            starting ||
            preparing ||
            !name.trim() ||
            durationExceeded ||
            !files.length
          }
        >
          {busy && <LoaderCircle className="spin" size={20} />}{" "}
          {busy ? "Enviando amostras…" : "Clonar voz"}
        </button>
      </form>
    </Modal>
  );
}
function ConfirmDelete({
  voice,
  busy,
  onClose,
  onConfirm,
}: {
  voice: Voice;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal label="Excluir voz" busy={busy} onClose={onClose}>
      <h2>Excluir esta voz?</h2>
      <p className="modal-description">
        A voz “{voice.name}” será removida. Esta ação não pode ser desfeita.
      </p>
      <div className="confirm-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>
          Cancelar
        </button>
        <button
          className="button destructive"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy && <LoaderCircle className="spin" size={20} />} Excluir voz
        </button>
      </div>
    </Modal>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary><App /></AppErrorBoundary>
  </React.StrictMode>,
);
