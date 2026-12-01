import { WorkerLanguageProvider, useWorkerLanguage } from './WorkerLanguage';
import { useLayoutEffect, useState } from 'react';
import { AlertCircle, CalendarDays, CheckCircle2, Coins, LogOut, Phone, RefreshCw, X } from 'lucide-react';
import { post } from './api';
import { Brand, Spinner, useDialogFocus } from './components';
import { CallsScreen } from './CallsScreen';
import { EarningsScreen } from './EarningsScreen';
import { PresenterScreen } from './PresenterScreen';
import { TodayScreen } from './TodayScreen';
import { stageForJob } from './types';
import { useWorkerApp } from './useWorkerApp';
import { isActiveCallStatus } from '../shared/callStatus';
import { WelcomeScreen } from './WelcomeScreen';
import { WorkerSupport } from './WorkerSupport';
import { DemoScenarios } from './DemoScenarios';

export default function App() {
  return <WorkerLanguageProvider><AppShell /></WorkerLanguageProvider>;
}

function AppShell() {
  const { language, choose, t: translate } = useWorkerLanguage();
  const app = useWorkerApp();
  const [profileOpen, setProfileOpen] = useState(false);
  const profileRef = useDialogFocus(profileOpen, () => setProfileOpen(false));
  useLayoutEffect(() => { window.scrollTo({ top: 0, behavior: 'auto' }); }, [app.screen]);
  useLayoutEffect(() => {
    const target = app.highlight ? document.querySelector<HTMLElement>('.agent-highlight') : null;
    target?.scrollIntoView({ block: 'center', behavior: 'auto' });
  }, [app.screen, app.highlight]);
  const tab = app.screen === 'calls' || app.screen === 'earnings' ? app.screen : 'today';
  const authenticated = Boolean(app.session?.authenticated);
  const presenter = app.session?.role === 'presenter';
  const worker = authenticated && !presenter;
  const t = worker ? translate : (value: string) => value;
  const activeCall = app.state?.calls.find(call => isActiveCallStatus(call.status));
  const callStarting = activeCall && ['submitting', 'queued', 'initiated', 'ringing'].includes(activeCall.status);
  const callConnected = activeCall && ['ongoing', 'in-progress', 'in_progress'].includes(activeCall.status);
  const logout = async () => { try { await post('/api/logout'); window.location.assign('/'); } catch (error) { app.setError(error instanceof Error ? error.message : 'Could not sign out.'); } };

  return <div lang={worker ? language : 'en'} className={`app-shell ${presenter ? 'presenter-shell' : ''} ${!authenticated ? 'welcome-shell' : ''}`}>
    <header className="app-header"><Brand />{worker && <button className="language-switch" type="button" lang={language === 'hi' ? 'en' : 'hi'} aria-label={language === 'hi' ? 'Switch to English' : 'हिन्दी में देखें'} onClick={() => choose(language === 'hi' ? 'en' : 'hi')}>{language === 'hi' ? 'English' : 'हिन्दी'}</button>}{authenticated && !presenter && app.activityStatus === 'syncing' && <span className="header-sync-status" role="status">{t('Syncing steps…')}</span>}{authenticated && <button type="button" className="profile-button" aria-label={t('Open your profile')} onClick={event => { event.currentTarget.focus(); setProfileOpen(true); }}>{app.state?.worker.name.charAt(0) || 'A'}</button>}</header>
    <main id="main-content" className="app-content" data-saathi-screen={!app.loading && authenticated && app.state && !presenter ? app.screen : undefined}>
      {app.error && authenticated && <div className="feedback error" role="alert"><AlertCircle size={21} /><p>{t(app.error)}</p><button type="button" className="icon-button" onClick={() => app.state ? void app.refresh() : void app.connect()} aria-label={t('Retry connection')}><RefreshCw size={17} /></button></div>}
      {app.notice && <div className="feedback success" role="status"><CheckCircle2 size={20} /><p>{t(app.notice)}</p><button type="button" className="icon-button" onClick={() => app.setNotice(null)} aria-label={t('Dismiss message')}><X size={17} /></button></div>}
      {app.loading ? <div className="loading-state"><Spinner /><p>Getting your day ready…</p></div> : !authenticated ? <WelcomeScreen connectionError={app.error} onRetry={() => void app.connect()} /> : !app.state ? <div className="loading-state"><p>Your job is not available right now.</p><button className="button secondary" type="button" onClick={() => void app.refresh()}>Try again</button></div> : presenter ? <PresenterScreen app={app} /> : <>
        {activeCall && <div className="call-banner" role="status"><Phone size={20} /><div><strong>{callConnected ? t('Your voice companion is on the call') : callStarting ? t('Your voice companion is calling') : t('Checking your call')}</strong><p>{callConnected || callStarting ? t('Use speakerphone, then return here.') : t('Check Calls before requesting another call.')}</p></div><button type="button" onClick={() => app.setScreen('calls')}>{t('View')}</button></div>}
        <DemoScenarios key={`scenarios:${app.state.job.assignedAt}`} app={app} />
        {app.activityStatus === 'paused' && <p className="activity-status paused" role="status">{t('Some recent steps could not be shared. Tell your caller what you just did; keep Safari open and check your connection.')}</p>}
        {tab === 'today' ? <TodayScreen key={`today:${app.state.job.assignedAt}`} app={app} /> : tab === 'calls' ? <CallsScreen state={app.state} refresh={app.refresh} onError={app.setError} /> : <EarningsScreen state={app.state} />}
        <WorkerSupport key={`support:${app.state.job.assignedAt}`} app={app} activeCall={Boolean(activeCall)} />
      </>}
    </main>
    {authenticated && app.state && !presenter && <nav className="bottom-nav" aria-label={t('Main navigation')}>{([{ id: 'today', label: 'Today', Icon: CalendarDays }, { id: 'calls', label: 'Calls', Icon: Phone }, { id: 'earnings', label: 'Earnings', Icon: Coins }] as const).map(({ id, label, Icon }) => <button type="button" key={id} className={tab === id ? 'active' : ''} aria-current={tab === id ? 'page' : undefined} onClick={() => app.setScreen(id === 'today' ? stageForJob(app.state!.job) : id)}><Icon size={23} strokeWidth={1.8} /><span>{t(label)}</span></button>)}</nav>}
    {profileOpen && <div className="sheet-backdrop" onClick={() => setProfileOpen(false)}><section ref={profileRef} className="profile-sheet" data-saathi-overlay="profile" role="dialog" aria-modal="true" aria-label={t('Your profile')} onClick={event => event.stopPropagation()}><div className="sheet-heading"><h2>{app.state?.worker.name || 'Your account'}</h2><button type="button" className="icon-button" aria-label={t('Close profile')} onClick={() => setProfileOpen(false)}><X size={22} /></button></div><p className="muted">{presenter ? 'Presenter account' : t('Worker account')}</p><div className="profile-row"><span>{t('Voice guidance')}</span><strong>{t('Hindi')}</strong></div><div className="profile-row"><span>{t('Call recordings')}</span><strong>{t('Private to your account')}</strong></div><p className="privacy-note">{t('Your test calls are recorded. Use speakerphone or headphones and return to Saathi during a call.')}</p><button type="button" className="button secondary" onClick={() => void logout()}><LogOut size={18} />{t('Sign out')}</button></section></div>}
  </div>;
}
