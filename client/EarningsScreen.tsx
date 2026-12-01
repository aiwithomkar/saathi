import { useWorkerLanguage } from './WorkerLanguage';
import { BrushCleaning, Clock3, Info } from 'lucide-react';
import { money } from './types';
import type { AppState } from './types';

export function EarningsScreen({ state }: { state: AppState }) {
  const { t } = useWorkerLanguage();
 
  const total = state.earnings.reduce((sum, item) => sum + item.amount, 0);
  return <div className="earnings-screen"><div className="screen-intro"><h1>{t('Your earnings')}</h1></div><div className="earning-total"><strong>{money(total)}</strong><p>{state.earnings.length ? t('Recorded for your completed work') : t('Recorded so far')}</p></div>{state.earnings.length ? <><div className="pending-status"><Clock3 size={20} />{t('Payout pending')}</div><div className="earning-list">{state.earnings.map(item => <div className="earning-row" key={item.id}><span className="check-icon"><BrushCleaning size={24} /></span><div><h2>{t(state.job.title)}</h2><p>Job {item.jobId}</p></div><strong>{money(item.amount)}</strong></div>)}</div></> : <div className="expected-earning"><span>{t('Expected from this job')}</span><strong>{money(state.job.earnings)}</strong><p>{t('Your earnings are recorded after you finish the job.')}</p></div>}<div className="earnings-note"><Info size={19} /><p>{t('Customer bill')} {money(state.job.bill)} · {['payment_confirmed', 'completed'].includes(state.job.status) ? t('Demo payment confirmed') : t('Payment pending')}</p></div><p className="privacy-note">{t('Customer payment and your payout are separate. No real payment or bank transfer is made in this demo.')}</p></div>;
}
