const BOLD_SPLIT_RE = /(<b>|<\/b>)/g;

// Pure parser for fast-path rendering of `ts_headline` output. Returns an array
// of `{ text, bold }` segments when the string contains no `<` outside balanced,
// non-nested `<b>...</b>` tags, or `null` to signal fallback to DOMPurify.
export function parseHighlightedSegments(text) {
  if (typeof text !== 'string') return [{ text: '', bold: false }];
  if (!text.includes('<')) return [{ text, bold: false }];

  const parts = text.split(BOLD_SPLIT_RE);
  let depth = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '<b>') {
      depth++;
      if (depth > 1) return null;
    } else if (part === '</b>') {
      depth--;
      if (depth < 0) return null;
    } else if (part.includes('<')) {
      return null;
    }
  }
  if (depth !== 0) return null;

  const segments = [];
  let inBold = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '<b>') {
      inBold = true;
    } else if (part === '</b>') {
      inBold = false;
    } else if (part) {
      segments.push({ text: part, bold: inBold });
    }
  }
  return segments;
}
