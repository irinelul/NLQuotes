import { Link } from 'react-router-dom';
import { TENANT } from '../config/tenant';
import { UI } from '../config/uiTexts';
import { track } from '../services/analytics';
import styles from './Footer.module.css';

export const Footer = ({ onFeedbackClick }) => {
    const footerText = TENANT.texts?.footerText ?? 'Made with passion by a fan';
    const showGithub = TENANT.features?.showGithub !== false;
    const showChangelog = TENANT.features?.showChangelog !== false;
    const showGames = TENANT.gameFilter?.enabled !== false;

    const items = [];
    if (footerText) {
        items.push(<span key="text">{footerText}</span>);
    }
    if (showGithub) {
        items.push(
            <a
                key="github"
                href="https://github.com/irinelul/NLQuotes"
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => track('external_link', { props: { target: 'github' } })}
                className={styles.footerLink}
            >
                GitHub
            </a>
        );
    }
    items.push(
        <a key="videos" href="/videos" className={styles.footerLink}>
            {UI.footerLatestVideos}
        </a>
    );
    if (showGames) {
        items.push(
            <a key="games" href="/videos/games" className={styles.footerLink}>
                {UI.footerVideosBy(TENANT.gameFilter?.label?.toLowerCase() || 'game')}
            </a>
        );
    }
    items.push(
        <Link key="privacy" to="/privacy" className={styles.footerLink}>
            {UI.footerPrivacy}
        </Link>
    );
    items.push(
        <Link key="stats" to="/stats" className={styles.footerLink}>
            {UI.footerStats}
        </Link>
    );
    if (showChangelog) {
        items.push(
            <Link key="changelog" to="/changelog" className={styles.footerLink}>
                {UI.footerChangelog}
            </Link>
        );
    }
    items.push(
        <button key="feedback" type="button" onClick={onFeedbackClick} className={styles.footerButton}>
            {UI.footerFeedback}
        </button>
    );

    return (
        <div className={styles.footerMessage}>
            {items.map((item, idx) => (
                <span key={item.key}>
                    {idx > 0 && ' • '}
                    {item}
                </span>
            ))}
        </div>
    );
};
