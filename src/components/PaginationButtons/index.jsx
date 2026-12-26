import { UI } from '../../config/uiTexts';
import styles from './PaginationButtons.module.css';

export const PaginationButtons = ({ page, totalPages, handlePageChange, onPrefetchPage }) => (
    <div className={styles.container}>
        <button
            onClick={() => handlePageChange(page - 1)}
            onMouseEnter={() => page > 1 && onPrefetchPage?.(page - 1)}
            onFocus={() => page > 1 && onPrefetchPage?.(page - 1)}
            disabled={page === 1}
        >
            {UI.previous}
        </button>
        <span className={styles.info}>
            {UI.pageOf(page, totalPages)}
        </span>
        <button
            onClick={() => handlePageChange(page + 1)}
            onMouseEnter={() => page < totalPages && onPrefetchPage?.(page + 1)}
            onFocus={() => page < totalPages && onPrefetchPage?.(page + 1)}
            disabled={page >= totalPages || totalPages === 0}
        >
            {UI.next}
        </button>
    </div>
);
