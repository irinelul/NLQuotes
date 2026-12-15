import { Link } from 'react-router-dom'
import { TENANT } from '../config/tenant'
import { track } from '../services/analytics'
import styles from './Footer.module.css'

export const Footer = ({ onFeedbackClick }) => {
    const footerText = TENANT.texts?.footerText ?? 'Made with passion by a fan';
    
    return (
        <div className={styles.footerMessage}>
            {footerText && `${footerText} • `}<a href="https://github.com/irinelul/NLQuotes" target="_blank" rel="noopener noreferrer" onClick={() => track('external_link', { props: { target: 'github' } })} className={styles.footerLink}>GitHub</a> • <a href="/videos" className={styles.footerLink}>Latest videos</a> • {TENANT.gameFilter?.enabled !== false && <><a href="/videos/games" className={styles.footerLink}>Videos by {TENANT.gameFilter?.label?.toLowerCase() || 'game'}</a> • </>}<Link to="/privacy" className={styles.footerLink}>Privacy</Link> • <Link to="/stats" className={styles.footerLink}>Stats</Link> • <Link to="/changelog" className={styles.footerLink}>Changelog</Link> • <button type="button" onClick={onFeedbackClick} className={styles.footerButton}>Feedback</button>
        </div>
    )
}