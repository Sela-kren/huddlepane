import { Fragment, useMemo } from 'react';

import { parseMessage, type Span } from './format';

function Spans({ spans }: { spans: Span[] }) {
  return spans.map((s, i) => {
    switch (s.kind) {
      case 'code':
        return <code key={i}>{s.text}</code>;
      case 'mention':
        return (
          <span key={i} className="chat-mention">
            {s.text}
          </span>
        );
      case 'bold':
        return (
          <strong key={i}>
            <Spans spans={s.spans} />
          </strong>
        );
      case 'text':
        return <Fragment key={i}>{s.text}</Fragment>;
    }
  });
}

/** The text of a chat message. `names` are the bots that can be mentioned. */
export function MessageText({ text, names }: { text: string; names: readonly string[] }) {
  const blocks = useMemo(() => parseMessage(text, names), [text, names]);
  return blocks.map((b, i) =>
    b.kind === 'code' ? (
      <pre key={i} className="chat-code scroll" tabIndex={0} aria-label={b.lang || 'Code'}>
        <code>{b.text}</code>
      </pre>
    ) : (
      <div key={i} className="chat-para">
        <Spans spans={b.spans} />
      </div>
    ),
  );
}
