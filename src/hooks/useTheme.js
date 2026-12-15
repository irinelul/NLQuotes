import { useState, useEffect } from 'react';
import { track } from '../services/analytics';

export const useTheme = () => {
  // index.html already restored the theme before the first paint.
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'dark');

  useEffect(() => {
    // Listen for storage changes (when theme changes in another tab/page)
    const handleStorageChange = (e) => {
      if (e.key === 'theme' && e.newValue) {
        setTheme(e.newValue);
        document.documentElement.setAttribute('data-theme', e.newValue);
      }
    };

    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  useEffect(() => {
    // Apply theme to document root whenever theme changes
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('theme', theme);
    } catch { /* Continue with the in-memory theme when storage is disabled. */ }
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prevTheme => {
      const next = prevTheme === 'dark' ? 'light' : 'dark';
      track('theme_toggle', { props: { theme: next } });
      return next;
    });
  };

  return { theme, toggleTheme };
};

