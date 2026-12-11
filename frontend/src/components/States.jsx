import { AlertCircle, LoaderCircle } from 'lucide-react';
export function Loading({ label = 'Loading…' }) { return <div className="state"><LoaderCircle className="spin" size={20}/><span>{label}</span></div>; }
export function ErrorState({ error, retry }) { return <div className="error-state"><AlertCircle size={18}/><span>{error}</span>{retry && <button className="quiet-button" onClick={retry}>Try again</button>}</div>; }
export function Empty({ title, detail }) { return <div className="empty"><span className="empty-mark">✦</span><b>{title}</b><p>{detail}</p></div>; }
