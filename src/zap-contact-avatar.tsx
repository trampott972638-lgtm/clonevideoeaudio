import { useState } from 'react';

export function ContactAvatar({ url, refreshKey = '', className = 'zap-contact-avatar' }: { url?: string | null; refreshKey?: string; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const source = url ? `${url}${url.includes('?') ? '&' : '?'}connection=${encodeURIComponent(url.includes('retry=') ? refreshKey : 'saved')}` : '';
  return <span className={`${className} zap-person-avatar`} aria-hidden="true">
    <svg width="27" height="27" viewBox="0 0 32 32" fill="currentColor"><circle cx="16" cy="11" r="6" /><path d="M5 30v-3a11 11 0 0 1 22 0v3Z" /></svg>
    {source && failed !== source && <img key={source} src={source} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(source)} />}
  </span>;
}

export function contactTime(value: string, now = new Date()) {
  const date = new Date(value); if (!Number.isFinite(date.getTime())) return '';
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const age = Math.round((day(now) - day(date)) / 86400000);
  if (age === 0) return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (age === 1) return 'Ontem';
  if (age > 1 && age < 7) return date.toLocaleDateString('pt-BR', { weekday: 'long' });
  return date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' });
}
