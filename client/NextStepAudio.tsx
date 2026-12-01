import { useEffect, useState } from 'react';
import { Volume2, Square } from 'lucide-react';
import { getWorkerNextStep, instructionId, type InstructionId } from '../shared/workerNextStep';
import { useWorkerLanguage } from './WorkerLanguage';
import type { Job } from './types';

const instructionsEn: Record<InstructionId, string> = {
  resolve_issue: 'Your job is paused. Ask the demo presenter to resolve the saved problem.',
  none: 'Your work is complete and your earnings are recorded. Payout is pending.',
  worker_finish: 'Demo payment is confirmed. Tap Finish job.',
  wait_for_demo_payment: 'Ask the presenter to confirm the demo payment. Do not send real money.',
  save_sweeping_photo: 'Sweep the room, then save your photo.',
  save_mopping_photo: 'Mop the floor, then save your photo.',
  request_payment_help: 'Both work photos are saved. Show the customer their bill.',
  simulate_arrival: 'Tap Simulate reaching home, then tap I’ve reached.',
  confirm_arrival_sim: 'Tap I’ve reached to check your simulated position.',
  confirm_arrival_gps: 'Share your location when you arrive.',
  save_before_photo: 'Save a clear before photo of the room.',
  verify_customer_code: 'Ask the customer for their code and verify it.',
  start_cleaning: 'All checks are saved. You can start cleaning.',
};

export function NextStepAudio({ job, callActive }: { job: Job; callActive: boolean }) {
  const { language, t } = useWorkerLanguage();
  const next = getWorkerNextStep(job);
  const id = instructionId(job, next);

  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    window.speechSynthesis?.cancel();
    setPlaying(false);
    return () => window.speechSynthesis?.cancel();
  }, [id, callActive]);

  const toggle = () => {
    if (callActive) return;
    const speech = window.speechSynthesis;
    if (!speech) { setFailed(true); return; }
    speech.cancel();
    if (playing) { setPlaying(false); return; }
    const utterance = new SpeechSynthesisUtterance(next.instructionHi);
    utterance.lang = 'hi-IN';
    utterance.onend = () => setPlaying(false);
    utterance.onerror = () => { setPlaying(false); setFailed(true); };
    setFailed(false);
    setPlaying(true);
    speech.speak(utterance);
  };
  return <section className="next-step next-step-audio" aria-label={t('Next step')}>
    <div><strong>{t('Next step')}</strong><p>{language === 'hi' ? next.instructionHi : instructionsEn[id]}</p></div>
    <button className="listen-step" type="button" onClick={toggle} disabled={callActive}>
      {playing ? <Square size={17} /> : <Volume2 size={19} />}
      {playing ? t('Stop audio') : t('Hear next step in Hindi')}
    </button>
    <small>{callActive ? t('Audio is paused during a call.') : t('Device Hindi voice')}</small>
    {failed && <p className="form-error" role="alert">{t('Audio could not play. Check your connection and tap to try again.')}</p>}
  </section>;
}
