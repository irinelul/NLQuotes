import path from 'node:path';
import { isBlockedTopic } from './topicBlocklist.js';
import { isAllowlistedTopic } from './topicAllowlist.js';

export const TOPIC_MIN_QUOTES = 10;

export function isIndexableTopic(term) {
  return typeof term === 'string' && term.length >= 3 && term.length <= 40 &&
    /^[\p{L}\p{N}][\p{L}\p{N} '-]*$/u.test(term) && term.split(/\s+/).length <= 4 &&
    isAllowlistedTopic(term) && !isBlockedTopic(term);
}

export function topicCacheDir(distDir, tenant) {
  return path.join(distDir, '.topics', tenant.id);
}
