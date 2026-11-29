import { useState, type FormEvent } from 'react';
import { LockKeyhole, ShieldCheck } from 'lucide-react';
import { setAppPin, verifyAppPin } from '../../lib/appLock';

type LockStep = 'setup' | 'locked' | 'verify-current' | 'set-new-pin';

interface AppLockOverlayProps {
  initialStep: 'setup' | 'locked';
  onUnlock: () => void;
  onClose?: () => void;
}

export function AppLockOverlay({ initialStep, onUnlock, onClose }: AppLockOverlayProps) {
  const [step, setStep] = useState<LockStep>(initialStep);
  const [pin, setPin] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const clearFields = () => {
    setPin('');
    setConfirmation('');
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (step === 'locked') {
        if (await verifyAppPin(pin)) {
          clearFields();
          onUnlock();
        } else {
          setError('That PIN did not match. Try again.');
          setPin('');
        }
      } else if (step === 'verify-current') {
        if (await verifyAppPin(pin)) {
          clearFields();
          setStep('set-new-pin');
        } else {
          setError('That PIN did not match. Try again.');
          setPin('');
        }
      } else {
        if (!/^\d{4,12}$/.test(pin)) {
          setError('Choose a PIN with 4 to 12 digits.');
        } else if (pin !== confirmation) {
          setError('The PINs do not match.');
          setConfirmation('');
        } else {
          await setAppPin(pin);
          clearFields();
          if (step === 'setup') {
            setStep('locked');
          } else {
            setStep('locked');
          }
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Kuractus could not save the PIN.');
    } finally {
      setBusy(false);
    }
  };

  const isPinEntry = step === 'locked' || step === 'verify-current';
  const heading = step === 'setup' ? 'Set an app PIN'
    : step === 'verify-current' ? 'Confirm your current PIN'
      : step === 'set-new-pin' ? 'Choose a new PIN' : 'Kuractus is locked';
  const description = step === 'setup' ? 'Set a simple PIN to keep chats out of casual view.'
    : step === 'verify-current' ? 'Enter your current PIN before changing it.'
      : step === 'set-new-pin' ? 'Use 4 to 12 digits. Your PIN is stored as a salted hash.'
        : 'Enter your PIN to return to your workspace.';

  return (
    <div className="app-lock-overlay">
      <section className="app-lock-card" role="dialog" aria-modal="true" aria-labelledby="app-lock-title" aria-describedby="app-lock-description">
        <div className="app-lock-card__icon"><LockKeyhole size={21} /></div>
        <span className="app-lock-card__eyebrow"><ShieldCheck size={13} /> PRIVATE APP LOCK</span>
        <h1 id="app-lock-title">{heading}</h1>
        <p id="app-lock-description">{description}</p>
        <form onSubmit={(event) => void submit(event)}>
          <label>
            <span>{isPinEntry ? 'PIN' : step === 'setup' ? 'New PIN' : 'New PIN'}</span>
            <input autoFocus type="password" inputMode="numeric" pattern="[0-9]*" autoComplete="off" maxLength={12} value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 12))} aria-label={isPinEntry ? 'Kuractus PIN' : 'New Kuractus PIN'} />
          </label>
          {!isPinEntry ? <label>
            <span>Confirm PIN</span>
            <input type="password" inputMode="numeric" pattern="[0-9]*" autoComplete="off" maxLength={12} value={confirmation} onChange={(event) => setConfirmation(event.target.value.replace(/\D/g, '').slice(0, 12))} aria-label="Confirm Kuractus PIN" />
          </label> : null}
          {error ? <p className="app-lock-card__error" role="alert">{error}</p> : null}
          <button type="submit" disabled={busy || !pin || (!isPinEntry && !confirmation)}>{busy ? 'Please wait…' : isPinEntry ? 'Unlock Kuractus' : step === 'setup' ? 'Set PIN and lock' : 'Save new PIN'}</button>
        </form>
        {step === 'locked' ? <button className="app-lock-card__change" type="button" onClick={() => { clearFields(); setError(''); setStep('verify-current'); }}>Change PIN</button> : null}
        {step === 'verify-current' || step === 'set-new-pin' ? <button className="app-lock-card__change" type="button" onClick={() => { clearFields(); setError(''); setStep('locked'); }}>Back</button> : null}
        {step === 'setup' && onClose ? <button className="app-lock-card__cancel" type="button" onClick={onClose}>Cancel</button> : null}
      </section>
    </div>
  );
}
