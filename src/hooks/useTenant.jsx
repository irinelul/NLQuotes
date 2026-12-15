import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { TENANT } from '../config/tenant';
import { getSpaMetadata } from '../../utils/spaMetadata.js';

export function useTenantMetadata() {
  const { pathname, search } = useLocation();

  useEffect(() => {
    const { title, description, canonical, robots } = getSpaMetadata(pathname, new URLSearchParams(search), TENANT);
    document.title = title;
    const tags = {
      'name="description"': description,
      'name="robots"': robots,
      'property="og:title"': title,
      'property="og:description"': description,
      'property="og:url"': canonical,
      'name="twitter:title"': title,
      'name="twitter:description"': description,
      'name="twitter:url"': canonical,
    };
    for (const [selector, content] of Object.entries(tags)) {
      document.head.querySelector('meta[' + selector + ']')?.setAttribute('content', content);
    }
    document.head.querySelector('link[rel="canonical"]')?.setAttribute('href', canonical);
  }, [pathname, search]);
}
