import { useEffect, useState } from "react";
import { api, ApiError } from "./api";
import { Brand } from './brand';
import {allMenus,type MenuAccess} from './menu-access';
import {AdminUserVoices} from './admin-user-voices';

function MenuOptions({value,onChange,disabled}:{value:MenuAccess;onChange:(value:MenuAccess)=>void;disabled:boolean}) {
  const choices=[['voice','Clone de voz','Clonar voz e Gerar áudio'],['zap','Zap','Espelhamento do WhatsApp'],['video','Vídeo','Preparar ambiente, Criar vídeo, Foto falante e Vídeos']] as const;
  return <fieldset className="admin-menu-access" disabled={disabled}>
    <legend>Menus disponíveis</legend>
    {choices.map(([id,label,description])=><label key={id}>
      <input type="checkbox" checked={value[id]} onChange={event=>onChange({...value,[id]:event.target.checked})}/>
      <span><strong>{label}</strong><small>{description}</small></span>
    </label>)}
  </fieldset>;
}

type User = {
  id: string;
  username: string;
  name: string;
  active: boolean;
  deleting_at?: string | null;
  voice_count: number;
  audio_count: number;
  menuAccess:MenuAccess;
};
type Data = { users: User[]; legacy: { voices: number; audios: number } };
export function AdminPanel({
  onLogout,
  onUnauthorized,
}: {
  onLogout: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const [data, setData] = useState<Data>({
      users: [],
      legacy: { voices: 0, audios: 0 },
    }),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [username, setUsername] = useState(""),
    [password, setPassword] = useState("");
  const [reset, setReset] = useState<User | null>(null),
    [newPassword, setNewPassword] = useState(""),
    [claim, setClaim] = useState<User | null>(null);
  const [removing, setRemoving] = useState<User | null>(null);
  const [viewing,setViewing]=useState<User|null>(null);
  const [menuAccess,setMenuAccess]=useState<MenuAccess>({...allMenus});
  const [editingMenus,setEditingMenus]=useState<User|null>(null),[editAccess,setEditAccess]=useState<MenuAccess>({...allMenus});
  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.status === 401) onUnauthorized();
    else setError((e as Error).message);
  };
  const refresh = async () => {
    setData(await api<Data>("/admin/users"));
  };
  useEffect(() => {
    void refresh()
      .catch(fail)
      .finally(() => setLoading(false));
  }, []);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      await refresh();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="app-shell admin-shell">
      <aside className="sidebar">
        <Brand />
        <nav>
          <span className="nav-item active">Acessos</span>
        </nav>
        <div className="sidebar-bottom">
          <button
            className="account"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                await onLogout();
              } catch (e) {
                fail(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            Sair
          </button>
        </div>
      </aside>
      <main className="main-content admin-content">
        <div className="page-heading">
          <h1>Administrar acessos</h1>
          <a className="text-button" href="/">
            Abrir site
          </a>
        </div>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        {notice && <p role="status">{notice}</p>}
        <section className="panel admin-create">
          <h2>Novo acesso</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (busy) return;
              void run(async () => {
                await api("/admin/users", {
                  method: "POST",
                  body: JSON.stringify({ username, password,menuAccess }),
                });
                setUsername("");
                setPassword("");
                setMenuAccess({...allMenus});
                setNotice("Acesso criado.");
              });
            }}
          >
            <div className="admin-fields">
              <div>
                <label htmlFor="access-username">Usuário</label>
                <input
                  id="access-username"
                  required
                  minLength={3}
                  maxLength={64}
                  pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"
                  autoCapitalize="none"
                  autoComplete="off"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  disabled={busy}
                />
              </div>
              <div>
                <label htmlFor="access-password">Senha</label>
                <input
                  id="access-password"
                  type="password"
                  required
                  maxLength={256}
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy}
                />
              </div>
            </div>
            <MenuOptions value={menuAccess} onChange={setMenuAccess} disabled={busy}/>
            <button className="button primary" disabled={busy}>
              {busy ? "Aguarde…" : "Criar acesso"}
            </button>
          </form>
        </section>
        <section className="section">
          <h2>Acessos criados</h2>
          {loading ? (
            <p>Carregando…</p>
          ) : !data.users.length ? (
            <p className="subtle">Nenhum acesso criado.</p>
          ) : (
            <div className="admin-users">
              {data.users.map((user) => (
                <article className="panel admin-user" key={user.id}>
                  <div>
                    <strong>{user.username}</strong>
                    <p>
                      {user.deleting_at ? 'Exclusão pendente' : user.active ? "Ativo" : "Bloqueado"}
                    </p>
                    <span className="subtle">
                      {user.voice_count} vozes · {user.audio_count} áudios
                    </span>
                  </div>
                  <div className="admin-user-actions">
                    <button className="button secondary" disabled={busy||!!user.deleting_at} onClick={()=>{setViewing(user);setEditingMenus(null);setReset(null);setClaim(null);setRemoving(null);}}>Ver usuário</button>
                    <button className="button secondary" disabled={busy||!!user.deleting_at} onClick={()=>{
                      setEditingMenus(user);setEditAccess({...user.menuAccess});setReset(null);setClaim(null);setRemoving(null);
                    }}>Menus</button>
                    <button
                      className="button secondary"
                      disabled={busy || !!user.deleting_at}
                      onClick={() => {
                        setReset(user);
                        setNewPassword("");
                        setClaim(null);
                        setRemoving(null);
                      }}
                    >
                      Alterar senha
                    </button>
                    <button
                      className="button destructive"
                      disabled={busy}
                      onClick={() => { setRemoving(user); setReset(null); setClaim(null); }}
                    >
                      Excluir
                    </button>
                    {(data.legacy.voices > 0 || data.legacy.audios > 0) &&
                      user.active && (
                        <button
                          className="text-button"
                          disabled={busy}
                          onClick={() => {
                            setClaim(user);
                            setReset(null);
                            setRemoving(null);
                          }}
                        >
                          Receber biblioteca anterior
                        </button>
                      )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
        {viewing&&<AdminUserVoices key={viewing.id} userId={viewing.id} onClose={()=>setViewing(null)} onChanged={refresh} onUnauthorized={onUnauthorized}/>}
        {editingMenus&&<section className="panel admin-create" aria-label="Alterar menus">
          <h2>Menus de {editingMenus.username}</h2>
          <form onSubmit={event=>{event.preventDefault();if(busy)return;void run(async()=>{
            await api('/admin/users/'+editingMenus.id,{method:'PATCH',body:JSON.stringify({menuAccess:editAccess})});
            setEditingMenus(null);setNotice('Menus salvos. O usuário verá a alteração ao entrar ou recarregar a página.');
          });}}>
            <MenuOptions value={editAccess} onChange={setEditAccess} disabled={busy}/>
            <div className="admin-user-actions">
              <button className="button primary" disabled={busy}>Salvar menus</button>
              <button type="button" className="text-button" disabled={busy} onClick={()=>setEditingMenus(null)}>Cancelar</button>
            </div>
          </form>
        </section>}
        {removing && <section className="panel admin-create" aria-label="Excluir usuário">
          <h2>Excluir usuário</h2>
          <p>Excluir <strong>{removing.username}</strong> e todos os seus dados? Vozes clonadas, áudios, contatos, conversas e conexão WhatsApp serão removidos. Esta ação não pode ser desfeita.</p>
          <div className="admin-user-actions">
            <button className="button destructive" disabled={busy} onClick={() => void run(async () => {
              try { await api('/admin/users/' + removing.id, { method: 'DELETE' }); }
              catch (error) { await refresh(); throw error; }
              setRemoving(null); setNotice('Acesso excluído.');
            })}>Confirmar exclusão</button>
            <button className="text-button" disabled={busy} onClick={() => setRemoving(null)}>Cancelar</button>
          </div>
        </section>}
        {reset && (
          <section className="panel admin-create" aria-label="Alterar senha">
            <h2>Alterar senha de {reset.username}</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (busy) return;
                void run(async () => {
                  await api("/admin/users/" + reset.id, {
                    method: "PATCH",
                    body: JSON.stringify({ password: newPassword }),
                  });
                  setReset(null);
                  setNewPassword("");
                  setNotice(
                    "Senha alterada. As sessões desse acesso foram encerradas.",
                  );
                });
              }}
            >
              <label htmlFor="reset-password">Nova senha</label>
              <input
                id="reset-password"
                type="password"
                required
                maxLength={256}
                value={newPassword}
                autoComplete="new-password"
                onChange={(e) => setNewPassword(e.target.value)}
                disabled={busy}
              />
              <div className="admin-user-actions">
                <button className="button primary" disabled={busy}>
                  Salvar senha
                </button>
                <button
                  className="text-button"
                  type="button"
                  disabled={busy}
                  onClick={() => setReset(null)}
                >
                  Cancelar
                </button>
              </div>
            </form>
          </section>
        )}
        {claim && (
          <section
            className="panel admin-create"
            aria-label="Atribuir biblioteca anterior"
          >
            <h2>Atribuir biblioteca anterior</h2>
            <p>
              As {data.legacy.voices} vozes e {data.legacy.audios} áudios
              anteriores ficarão somente no acesso de{" "}
              <strong>{claim.username}</strong>.
            </p>
            <div className="admin-user-actions">
              <button
                className="button primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await api("/admin/users/" + claim.id + "/claim-legacy", {
                      method: "POST",
                    });
                    setClaim(null);
                    setNotice("Biblioteca atribuída.");
                  })
                }
              >
                Confirmar atribuição
              </button>
              <button
                className="text-button"
                disabled={busy}
                onClick={() => setClaim(null)}
              >
                Cancelar
              </button>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
