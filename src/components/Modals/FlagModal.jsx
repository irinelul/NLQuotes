import { useState, useEffect, useCallback } from 'react';
import { UI } from '../../config/uiTexts';
import styles from './Modals.module.css';

export const FlagModal = ({ isOpen, onClose, onSubmit }) => {
    const [reason, setReason] = useState('');
    const [status, setStatus] = useState(null); // null | 'sending' | 'success' | 'error'
    const [errorMsg, setErrorMsg] = useState(null); // specific reason from the API, if any

    const handleClose = useCallback(() => {
        setStatus(null);
        setErrorMsg(null);
        onClose();
    }, [onClose]);

    useEffect(() => {
        if (!isOpen) return;
        const onKeyDown = (e) => {
            if (e.key === 'Escape') handleClose();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [isOpen, handleClose]);

    const handleSubmit = async (e) => {
        e.preventDefault();
        setStatus('sending');
        setErrorMsg(null);
        try {
            await onSubmit(reason);
            setStatus('success');
            setReason('');
            setTimeout(() => {
                setStatus(null);
                onClose();
            }, 2500);
        } catch (err) {
            setStatus('error');
            setErrorMsg(err?.message || null);
        }
    };

    if (!isOpen) return null;

    return (
        <div
            className={styles.modalOverlay}
            role="dialog"
            aria-modal="true"
            aria-label={UI.flagTitle}
            onClick={(e) => {
                if (e.target === e.currentTarget) handleClose();
            }}
        >
            <div className={styles.modalContent}>
                <h3>{UI.flagTitle}</h3>
                <p>
                    {UI.flagPrompt}
                </p>
                <form onSubmit={handleSubmit}>
                    <textarea
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        placeholder={UI.flagPlaceholder}
                        required
                    />
                    <div className={styles.modalButtons}>
                        {status === 'success' && (
                            <span className={`${styles.statusMessage} ${styles.statusSuccess}`}>
                                {UI.flagSuccess}
                            </span>
                        )}
                        {status === 'error' && (
                            <span className={`${styles.statusMessage} ${styles.statusError}`}>
                                {errorMsg || UI.flagError}
                            </span>
                        )}
                        <button type="button" onClick={handleClose}>
                            {UI.cancel}
                        </button>
                        <button type="submit" disabled={status === 'sending' || status === 'success'}>
                            {status === 'sending' ? UI.sending : UI.submit}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};
