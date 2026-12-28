import { TENANT } from '../config/tenant';
import { UI } from '../config/uiTexts';
import styles from './HomeArchiveLinks.module.css';

const HomeArchiveLinks = () => {
    const links = typeof window !== 'undefined' ? window.__HOME_LINKS__ : null;
    if (!links) return null;

    const latest = Array.isArray(links.latest) ? links.latest : [];
    const games = TENANT.gameFilter?.enabled !== false && Array.isArray(links.games) ? links.games : [];

    if (!latest.length && !games.length) return null;

    const pluralLabel = TENANT.gameFilter?.pluralLabel
        || `${(TENANT.gameFilter?.label || 'game').toLowerCase()}s`;

    return (
        <section className={styles.container} aria-label="Browse video archive">
            {games.length > 0 && (
                <div className={styles.group}>
                    <div className={styles.header}>
                        <h2 className={styles.heading}>
                            {UI.isRo ? `Cele mai populare ${pluralLabel}` : `Popular ${pluralLabel}`}
                        </h2>
                        <a href="/videos/games" className={styles.moreLink}>
                            {UI.isRo ? `Vezi toate →` : `All ${pluralLabel} →`}
                        </a>
                    </div>
                    <ul className={styles.gameList}>
                        {games.map((g) => (
                            <li key={g.slug}>
                                <a href={`/videos/game/${encodeURIComponent(g.slug)}`} className={styles.gamePill}>
                                    <span>{g.name}</span>
                                    <span className={styles.count}>{Number(g.count || 0).toLocaleString('en-US')}</span>
                                </a>
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            {latest.length > 0 && (
                <div className={styles.group}>
                    <div className={styles.header}>
                        <h2 className={styles.heading}>
                            {UI.isRo ? 'Transcrieri recente' : 'Recent video transcripts'}
                        </h2>
                        <a href="/videos" className={styles.moreLink}>
                            {UI.isRo ? 'Toate clipurile →' : 'All videos →'}
                        </a>
                    </div>
                    <ul className={styles.videoList}>
                        {latest.map((v) => (
                            <li key={v.videoId}>
                                <a href={`/video/${encodeURIComponent(v.videoId)}`} className={styles.videoLink}>
                                    {v.title}
                                </a>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </section>
    );
};

export default HomeArchiveLinks;
