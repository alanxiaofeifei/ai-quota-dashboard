// Collector-fed card body: every window with its remaining percent, plus the reset-credit row.
import type { CollectorCard, resetCreditView } from '../../shared/collector';
import type { QuotaItem } from '../../shared/contracts';
import { zh } from '../../shared/locales/zh-CN';
import { en } from '../../shared/locales/en';
import { amount, duration, timestamp } from './format';

const messages = (locale: string) => locale === 'en' ? en : zh;
const label = (locale: string, key: string) => messages(locale)[key as keyof typeof zh] ?? key;

export function CollectorErrorMessage({collector, hasSnapshot, locale}: {collector: CollectorCard; hasSnapshot: boolean; locale: string}) {
 if (!collector.error) return null;
 const text = messages(locale), login = collector.error === 'login_required';
 return <p className="card-error">{login
  ? <>{text.collectorLoginRequired} · {collector.provider === 'antigravity' ? text.agyLoginHint : text.collectorLoginHint}</>
  : <>{text.collectorFailed}：{label(locale, collector.error)}</>}{hasSnapshot ? ` · ${text.keptLast}` : ''}</p>;
}

export function CollectorWindows({items, locale, now}: {items: QuotaItem[]; locale: string; now: number}) {
 const text = messages(locale);
 return <ul className="windows">{items.map(i => {
  const due = i.resetAt !== null && Date.parse(i.resetAt) <= now;
  // Disabled and unread windows show words, never a number or a bar.
  const value = i.state === 'disabled' ? text.windowDisabled : i.amount === null ? text.windowUnknown : `${text.remaining} ${amount(i, locale)}`;
  return <li key={i.id}>
   <div className="window-head"><span>{label(locale, i.label)}</span><strong>{value}</strong></div>
   {i.amount !== null && <div className={`progress${Number(i.amount) < 20 ? ' low' : ''}`} role="progressbar" aria-label={label(locale, i.label)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number(i.amount)}><span style={{width: `${Number(i.amount)}%`}}/></div>}
   {i.state === 'stale' && i.observedAt && <small className="due">{text.windowStale} <time dateTime={i.observedAt}>{timestamp(i.observedAt, locale)}</time></small>}
   {i.resetAt && i.state !== 'disabled' && <small className={due ? 'due' : ''} title={timestamp(i.resetAt, locale)}>{due ? text.resetDue : `${text.reset} · ${duration(Date.parse(i.resetAt) - now)}`}</small>}
  </li>;
 })}</ul>;
}

export function ResetCreditsRow({view, locale, now}: {view: ReturnType<typeof resetCreditView>; locale: string; now: number}) {
 const text = messages(locale), next = view.nextExpiresAt;
 return <div className="reset-credits"><span>{text.resetCreditsLabel}</span>
  <strong>{view.availableCount} {text.creditsAvailable}{view.incomplete && <>（{text.creditsIncomplete}）</>}{next && <> · {text.nearestExpiry} <time dateTime={next} title={timestamp(next, locale, Intl.DateTimeFormat().resolvedOptions().timeZone)}>{timestamp(next, locale)}</time>（{duration(Date.parse(next) - now)}）</>}</strong>
 </div>;
}
