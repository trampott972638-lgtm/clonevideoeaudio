import { useRef, useState } from 'react';
import { AudioLines, Check, LoaderCircle, Mic, Pause, Play, Search } from './icons';

export type ZapVoice = { id: string; name: string; source?: 'mine' | 'premade'; previewId?: string; previewUrl?: string; previewStatus?: string; previewError?: string };

function clock(value: number) {
  const seconds = Number.isFinite(value) ? Math.floor(value) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function VoiceSample({ voice, error, onError, onReady }: { voice: ZapVoice; error?: string; onError: (voice: ZapVoice, url: string) => void; onReady: (voice: ZapVoice, url: string) => void }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false), [loading, setLoading] = useState(false);
  const [position, setPosition] = useState(0), [duration, setDuration] = useState(0);
  const url = voice.previewUrl || (voice.previewId ? `/api/zap/previews/${voice.previewId}/audio` : undefined);
  return <>
    <audio ref={audio} preload="auto" aria-label={`Demonstração de ${voice.name}`} src={url}
      onLoadedData={() => { setLoading(false); if (url) onReady(voice, url); }}
      onDurationChange={e => setDuration(e.currentTarget.duration)}
      onTimeUpdate={e => setPosition(e.currentTarget.currentTime)}
      onWaiting={() => setLoading(true)} onCanPlay={() => setLoading(false)}
      onPlay={e => { setPlaying(true); e.currentTarget.closest('.zap-voice-list')?.querySelectorAll('audio').forEach(player => { if (player !== e.currentTarget) player.pause(); }); }}
      onPause={() => { setPlaying(false); setLoading(false); }} onEnded={() => setPlaying(false)}
      onError={() => { setPlaying(false); setLoading(false); if (url) onError(voice, url); }} />
    <div className="zap-sample">
      <button type="button" className="zap-sample-play" disabled={!url || !!error} aria-label={`${playing ? 'Pausar' : 'Ouvir'} demonstração de ${voice.name}`} onClick={async () => {
        const player = audio.current;
        if (!player || !url) return;
        if (!player.paused) { player.pause(); return; }
        try { setLoading(true); await player.play(); setLoading(false); }
        catch { setLoading(false); if (player.error) onError(voice, url); }
      }}>{loading ? <LoaderCircle size={18} className="zap-sample-loading" /> : playing ? <Pause size={18} /> : <Play size={18} />}</button>
      <div className="zap-sample-track">
        <div className="zap-sample-caption"><span>{playing ? 'Reproduzindo' : 'Demonstração'}</span><span>{clock(position)} / {clock(duration)}</span></div>
        <input type="range" min={0} max={Number.isFinite(duration) && duration > 0 ? duration : 1} step="0.1" value={position} disabled={!url || !Number.isFinite(duration) || !duration || !!error} aria-label={`Posição da demonstração de ${voice.name}`} onChange={e => { if (audio.current) audio.current.currentTime = Number(e.target.value); setPosition(Number(e.target.value)); }} />
      </div>
    </div>
    {!url && <p className={voice.previewStatus === 'uncertain' ? 'inline-error' : 'subtle'}>{voice.previewError || (voice.previewStatus === 'uncertain' ? 'Demonstração indisponível.' : 'Preparando demonstração…')}</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
  </>;
}

export function ZapVoicePicker({ voices, chosen, onChoose, busy, onSave, errors, onPreviewError, onPreviewReady }: {
  voices: ZapVoice[]; chosen: string; onChoose: (id: string) => void; busy: boolean; onSave: () => void;
  errors: Record<string, string>; onPreviewError: (voice: ZapVoice, url: string) => void; onPreviewReady: (voice: ZapVoice, url: string) => void;
}) {
  const [source, setSource] = useState<'premade' | 'mine'>(() => voices.find(v => v.id === chosen)?.source === 'mine' ? 'mine' : 'premade');
  const [search, setSearch] = useState('');
  const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase();
  const inSource = voices.filter(v => (v.source || 'premade') === source);
  const visible = inSource.filter(v => normalize(v.name).includes(normalize(search.trim())));
  const selected = voices.find(v => v.id === chosen);
  return <>
    <div className="zap-picker-tools">
      <div className="zap-voice-tabs" role="tablist" aria-label="Catálogo de vozes">
        {(['premade', 'mine'] as const).map((kind, index) => <button key={kind} id={`zap-tab-${kind}`} type="button" role="tab" aria-selected={source === kind} aria-controls="zap-voice-results" tabIndex={source === kind ? 0 : -1} onClick={() => { setSource(kind); setSearch(''); }} onKeyDown={e => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault(); const next = e.key === 'Home' ? 'premade' : e.key === 'End' ? 'mine' : index === 0 ? 'mine' : 'premade';
          setSource(next); setSearch(''); document.getElementById(`zap-tab-${next}`)?.focus();
        }}>{kind === 'mine' ? <Mic size={18} /> : <AudioLines size={18} />}<span>{kind === 'mine' ? 'Minhas vozes' : 'Vozes prontas'}</span><span className="zap-tab-count">{voices.filter(v => (v.source || 'premade') === kind).length}</span></button>)}
      </div>
      <label className="zap-voice-search"><Search size={18} /><input type="search" aria-label="Buscar voz" placeholder="Buscar voz…" value={search} onChange={e => setSearch(e.target.value)} /></label>
    </div>
    <div id="zap-voice-results" className="zap-voice-list" role="tabpanel" aria-labelledby={`zap-tab-${source}`}>
      {!visible.length && <div className="zap-voices-empty"><Mic size={28} /><strong>{search ? 'Nenhuma voz encontrada' : source === 'mine' ? 'Nenhuma voz clonada disponível' : 'Nenhuma voz disponível'}</strong>{!search && source === 'mine' && <p>Suas vozes prontas do menu Minhas vozes aparecem aqui.</p>}</div>}
      {visible.map(voice => <article className={`zap-voice${chosen === voice.id ? ' is-selected' : ''}`} key={voice.id}>
        <label className="zap-voice-choice"><input type="radio" name="zap-voice" checked={chosen === voice.id} onChange={() => onChoose(voice.id)} /><span className="zap-voice-avatar">{source === 'mine' ? <Mic size={20} /> : <AudioLines size={20} />}</span><span className="zap-voice-name">{voice.name}</span><span className="zap-voice-check" aria-hidden="true">{chosen === voice.id && <Check size={15} />}</span></label>
        <VoiceSample voice={voice} error={errors[voice.id]} onError={onPreviewError} onReady={onPreviewReady} />
      </article>)}
    </div>
    <div className="zap-picker-footer"><div className="zap-picked-voice"><span>Voz selecionada</span><strong>{selected?.name || 'Selecione uma voz'}</strong></div><button type="button" className="button primary" disabled={!selected || busy} onClick={onSave}>{busy ? 'Salvando…' : 'Salvar voz'}</button></div>
  </>;
}
