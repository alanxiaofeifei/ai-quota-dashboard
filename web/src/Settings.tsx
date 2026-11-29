import { useEffect, useRef, useState, type FormEvent } from 'react';
import { collectorAccountLabel, isolatedHome, type CollectorAccount, type CollectorAccountStatus } from '../../shared/collector-accounts';
import { collectorProviders, collectorTargets, type CollectorProvider } from '../../shared/collector-view';
import { api, ApiError } from './api';
import { timestamp } from './format';

type Action = 'disable' | 'enable' | 'remove';
type Dialog = {kind: 'add'} | {kind: Action; account: CollectorAccountStatus};
type Added = Pick<CollectorAccount, 'provider' | 'label' | 'home'> & {restored: boolean};
type SettingsData = {mode: string; accounts: CollectorAccountStatus[]};

function shellQuote(value: string) {
 return "'" + value.replaceAll("'", "'\\''") + "'";
}

function antigravityCommand(home: string) {
 const target = home.startsWith('~/') ? '"$HOME"/' + shellQuote(home.slice(2)) : shellQuote(home);
 return [
  '(', `  account_home=${target}`, '  mkdir -m 700 -p -- "$account_home" || exit',
  '  unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME', '  HOME="$account_home" agy', ')',
 ].join('\n');
}

export function Settings({locale}: {locale: string}) {
 const en = locale === 'en', tr = (zh: string, eng: string) => en ? eng : zh;
 const [data, setData] = useState<SettingsData | null>(null);
 const [error, setError] = useState(false);
 const [dialog, setDialog] = useState<Dialog | null>(null);
 const [added, setAdded] = useState<Added | null>(null);
 const [notice, setNotice] = useState('');
 const addButton = useRef<HTMLButtonElement>(null);
 const request = useRef(0);
 const load = async () => {
  const version = ++request.current;
  try {
   const response = await api<SettingsData>('/api/collector-accounts');
   if (version === request.current) { setData(response); setError(false); }
  } catch {
   if (version === request.current) setError(true);
  }
 };
 useEffect(() => {
  void load();
  const poll = setInterval(() => void load(), 30000);
  return () => { clearInterval(poll); request.current++; };
 }, []);
 const demo = data?.mode === 'demo';
 const accounts = data?.accounts ?? [];
 const actions = {disable:tr('停用','Disable'),enable:tr('启用','Enable'),remove:tr('移除','Remove')};
 const states = {ok:tr('已登录','Signed in'),login_required:tr('需要登录','Sign-in required'),never:tr('从未采集','Never collected'),unknown:tr('登录状态未知','Sign-in status unknown')};
 const saved = async (entry?: Added) => {
  const action = dialog?.kind;
  setDialog(null);
  if (entry) setAdded(entry);
  setNotice(entry ? entry.restored ? tr('已恢复此前移除的账号','Previously removed account restored') : tr('账号已添加','Account added') : tr('账号状态已更新','Account updated'));
  await load();
  if (action === 'remove') addButton.current?.focus();
 };
 return <main className="settings-page">
  <div className="settings-heading">
   <h1>{tr('账号管理','Collector accounts')}</h1>
   <button ref={addButton} type="button" className="primary" disabled={!data} onClick={event => { event.currentTarget.focus(); setNotice(''); setDialog({kind:'add'}); }}>
    ＋ {tr('添加账号','Add account')}
   </button>
  </div>
  {demo&&<p className="settings-note">{tr('演示模式 · 以下均为合成账号，设置为只读。','Demo mode · Sample accounts, read-only settings.')}</p>}
  {accounts.length===0&&data&&<p className="settings-note">{tr(
   '已配对的采集器启动时会自动登记本机配置中的账号，在此添加账号不会让采集器丢失已有账号。',
   'A paired collector registers the accounts from its local config when it starts. Adding an account here does not drop existing collector accounts.',
  )}</p>}
  {error&&<div className="alert" role="alert">{tr('无法读取账号','Could not load accounts')} <button onClick={() => void load()}>{tr('重试','Retry')}</button></div>}
  {notice&&<p className="settings-note" role="status">{notice}</p>}
  {added&&<section className="account-instructions" aria-labelledby="account-next">
   <h2 id="account-next">{tr('在采集机上完成登录','Finish setup on the collector machine')}</h2>
   {added.provider==='antigravity'&&added.home ? <>
    <ol>
     <li>{tr('在采集机的交互终端创建独立 HOME 并启动 agy。','Create an isolated HOME and start agy in an interactive terminal on the collector machine.')}</li>
     <li>{tr('在已登录目标 Google 账号的浏览器中打开终端打印的 Google 登录链接。确认账号并授权，将授权码粘贴回 agy。登录成功后退出 agy。','Open the printed Google sign-in URL in a browser signed in to the intended account. Authorize, paste the code into agy, then exit agy after sign-in succeeds.')}</li>
    </ol>
    <pre tabIndex={0}><code>{antigravityCommand(added.home)}</code></pre>
   </> : <p>{added.provider==='antigravity'
    ?tr('此账号使用运行采集器的 Linux 用户主 HOME 中现有的 agy 登录。若尚未登录，由你本人在该用户的交互终端运行 agy 完成登录。','This account uses the existing agy sign-in in the primary HOME of the Linux user running the collector. If needed, run agy in an interactive terminal as that user and sign in yourself.')
    :added.provider==='codex'
    ?tr('在运行采集器的 Linux 用户下执行 codex login（若尚未登录）。看板登记一个 Codex CLI 登录。','Run codex login as the Linux user running the collector, if needed. Settings support one Codex CLI login.')
    :tr('在运行采集器的 Linux 用户下，从该用户的登录 shell 执行 claude auth login（若尚未登录）。看板登记一个 Claude Code CLI 登录。','Run claude auth login from the collector user’s login shell, if needed. Settings support one Claude Code CLI login.')}</p>}
   <p>{tr('请由你本人完成登录，本代理不会代为登录。采集器将在下个周期读取额度。','Complete sign-in yourself. This agent will not sign in on your behalf. The collector will read quota on its next cycle.')}</p>
  </section>}
  {!data&&!error&&<p className="settings-note">{tr('正在读取账号…','Loading accounts…')}</p>}
  {data&&collectorProviders.map(provider => {
   const group = accounts.filter(account => account.provider === provider);
   return <section className="settings-group" key={provider} aria-labelledby={`accounts-${provider}`}>
    <h2 id={`accounts-${provider}`}>{collectorTargets[provider].cardLabel}</h2>
    {group.length===0 ? <p className="settings-note">{tr('暂无账号','No accounts')}</p> :
     <ul className="account-list">{group.map(account => <li className="account-row" key={account.id}>
      <div className="account-details">
       <div className="account-title"><strong>{account.label}</strong><span className="account-enabled" data-enabled={account.enabled}>{account.enabled?tr('已启用','Enabled'):tr('已停用','Disabled')}</span></div>
       <div className="account-email">{account.accountEmail??tr('尚未读取邮箱','Email unavailable')}</div>
       {account.home&&<div className="account-home"><code>{account.home}</code></div>}
       <div className="account-meta"><span>{states[account.loginState]}</span>{account.lastObservedAt&&<time dateTime={account.lastObservedAt} title={account.lastObservedAt}>
        {tr('最近观测','Last observed')} · {timestamp(account.lastObservedAt,locale,Intl.DateTimeFormat().resolvedOptions().timeZone)}
       </time>}</div>
      </div>
      <div className="account-actions">
       <button type="button" className="secondary" onClick={event => { event.currentTarget.focus(); setDialog({kind:account.enabled?'disable':'enable', account}); }}
        aria-label={`${account.enabled?actions.disable:actions.enable} ${account.label}`}>{account.enabled?actions.disable:actions.enable}</button>
       <button type="button" className="secondary" onClick={event => { event.currentTarget.focus(); setDialog({kind:'remove', account}); }}
        aria-label={`${actions.remove} ${account.label}`}>{actions.remove}</button>
      </div>
     </li>)}</ul>}
   </section>;
  })}
  {dialog&&<AccountDialog dialog={dialog} locale={locale} demo={!!demo} primaryTaken={accounts.some(account => account.provider==='antigravity'&&!account.home)}
   onClose={() => setDialog(null)} onSaved={saved}/>}
 </main>;
}

function AccountDialog({dialog, locale, demo, primaryTaken, onClose, onSaved}: {
 dialog: Dialog; locale: string; demo: boolean; primaryTaken: boolean; onClose: () => void; onSaved: (entry?: Added) => Promise<void>;
}) {
 const en = locale === 'en', tr = (zh: string, eng: string) => en ? eng : zh;
 const native = useRef<HTMLDialogElement>(null);
 const [provider,setProvider] = useState<CollectorProvider>('antigravity');
 const [label,setLabel] = useState('');
 const [home,setHome] = useState('');
 const [error,setError] = useState('');
 const [busy,setBusy] = useState(false);
 useEffect(() => { const el = native.current; el?.showModal(); return () => el?.close(); }, []);
 const titles = {add:tr('添加账号','Add account'),disable:tr('停用账号','Disable account'),enable:tr('启用账号','Enable account'),remove:tr('移除账号','Remove account')};
 const errors: Record<string, string> = {
  invalid_account_label:tr('输入有效的账号标签。','Enter a valid account label.'),
  invalid_home:tr('输入安全的绝对路径或 ~/ 开头的独立 HOME。','Enter a safe absolute path or a dedicated HOME starting with ~/.'),
  collector_account_conflict:tr('标签或 HOME 已被其他账号使用，或此 CLI 已登记一个账号。','The label or HOME is used by another account, or this CLI already has an account.'),
  collector_primary_home_conflict:tr('已有一个 Antigravity 账号使用采集器主 HOME，请为此账号填写独立 HOME。','Another Antigravity account already uses the collector’s primary HOME. Enter an isolated HOME for this account.'),
  collector_card_limit:tr('已达到 16 张采集器卡片的上限。','The limit of 16 collector cards has been reached.'),
  rate_limited:tr('操作过于频繁，请稍后重试。','Too many requests. Try again shortly.'),
 };
 const dismiss = () => { native.current?.close(); onClose(); };
 async function submit(event: FormEvent) {
  event.preventDefault();
  if (busy||demo) return;
  setError('');
  let entry: Added | undefined;
  let body: Record<string, string>;
  if (dialog.kind==='add') {
   // Empty HOME: the collector's primary HOME for a new account, or the previous HOME for a restored label.
   const safeLabel=collectorAccountLabel(label), safeHome=provider==='antigravity'&&home?isolatedHome(home):null;
   if (!safeLabel) { setError('invalid_account_label'); return; }
   if (provider==='antigravity'&&home&&!safeHome) { setError('invalid_home'); return; }
   entry={provider,label:safeLabel,home:safeHome,restored:false};
   body={action:'add',provider,label:safeLabel,...(safeHome?{home:safeHome}:{})};
  } else {
   body={action:dialog.kind,id:dialog.account.id};
  }
  setBusy(true);
  try {
   const saved = await api<{home?: string | null; restored?: boolean}>('/api/collector-accounts',body);
   // A restored label reports the HOME it kept.
   if (entry) entry={...entry,home:saved?.home===undefined?entry.home:saved.home,restored:saved?.restored===true};
  } catch (error) {
   setError(error instanceof ApiError ? error.code : 'internal_error');
   setBusy(false);
   return;
  }
  native.current?.close();
  await onSaved(entry);
 }
 return <dialog ref={native} aria-labelledby="account-dialog-title" onCancel={event => { event.preventDefault(); if (!busy) dismiss(); }}>
  <form onSubmit={event => void submit(event)}>
   <div className="dialog-header"><h2 id="account-dialog-title">{titles[dialog.kind]}</h2><button type="button" className="icon-button" aria-label={tr('关闭','Close')} disabled={busy} onClick={dismiss}>×</button></div>
   {dialog.kind==='add'?<>
    <label>{tr('服务商','Provider')}<select value={provider} onChange={event => setProvider(event.target.value as CollectorProvider)}>
     {collectorProviders.map(provider => <option key={provider} value={provider}>{collectorTargets[provider].cardLabel}</option>)}
    </select></label>
    <label>{tr('账号标签','Account label')}<input required maxLength={80} value={label} onChange={event => setLabel(event.target.value)}/></label>
    {provider==='antigravity' ? <>
     <label>{tr('独立 HOME 路径（可选）','Isolated HOME path (optional)')}
      <input maxLength={512} placeholder="~/.agy-work" aria-describedby="home-hint" value={home} onChange={event => setHome(event.target.value)}/>
     </label>
     <p className="settings-note" id="home-hint">{primaryTaken
      ?tr('已有一个账号使用采集器主 HOME，新账号须填写独立 HOME。恢复此前移除的标签时可留空，沿用原 HOME。','One account already uses the collector’s primary HOME, so a new account needs an isolated HOME. Leave it empty to restore a removed label with its previous HOME.')
      :tr('留空则使用采集器主 HOME 中现有的 agy 登录（仅限一个账号）。其他账号需各自的独立 HOME。','Leave empty to use the existing agy sign-in in the collector’s primary HOME (one account only). Other accounts each need an isolated HOME.')}</p>
    </> : <p className="settings-note">{tr('采集器使用此机器上现有的一个 CLI 登录。','The collector uses one CLI login on this machine.')}</p>}
   </>:<p className="settings-note">{collectorTargets[dialog.account.provider].cardLabel} · <strong>{dialog.account.label}</strong> · {
    dialog.kind==='remove'?tr('移除后停止采集，历史记录会保留。','Collection stops and saved readings are retained.'):
    dialog.kind==='disable'?tr('停用后停止采集，可以重新启用。','This account will be skipped until you enable it again.'):
    tr('采集器将恢复读取此账号。','The collector will resume reading this account.')
   }</p>}
   {demo&&<p className="settings-note">{tr('演示模式无法保存。','Demo settings are read-only.')}</p>}
   {error&&<p className="alert" role="alert">{errors[error]??tr('操作失败，请重试。','Operation failed. Try again.')}</p>}
   <div className="dialog-actions"><button type="button" className="secondary" disabled={busy} onClick={dismiss}>{tr('取消','Cancel')}</button>
    <button type="submit" className="primary" disabled={busy||demo}>{dialog.kind==='add'?tr('保存','Save'):tr('确认','Confirm')}</button></div>
  </form>
 </dialog>;
}
