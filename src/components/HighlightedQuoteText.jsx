import DOMPurify from 'dompurify';
import { parseHighlightedSegments } from '../services/highlightText';

// `b` is the only tag emitted by PostgreSQL `ts_headline`.
const ALLOWED_TAGS = ['b'];

export function HighlightedQuoteText({ text, className, as = 'span' }) {
  const Tag = as;
  const segments = parseHighlightedSegments(text);

  if (segments) {
    return (
      <Tag className={className}>
        {segments.map((seg, i) => (seg.bold ? <b key={i}>{seg.text}</b> : seg.text))}
      </Tag>
    );
  }

  return (
    <Tag
      className={className}
      dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(text, { ALLOWED_TAGS }) }}
    />
  );
}
