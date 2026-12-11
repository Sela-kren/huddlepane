import { createElement, Fragment, memo, useMemo } from 'react';

import { reportError } from '../app/commands';
import { openUrl } from '../ipc/api';
import { CopyButton } from './CopyButton';
import { parseMessage, type Block, type Span } from './format';
import { parseMarkdown } from './markdown';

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
      case 'italic':
        return (
          <em key={i}>
            <Spans spans={s.spans} />
          </em>
        );
      case 'link':
        return (
          <a
            key={i}
            href={s.href}
            title={s.href}
            onClick={(e) => {
              e.preventDefault();
              openUrl(s.href).catch((err: unknown) => reportError(err, 'Could not open the link'));
            }}
          >
            {s.text}
          </a>
        );
      case 'text':
        return <Fragment key={i}>{s.text}</Fragment>;
    }
  });
}

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  return (
    <div className="chat-code">
      <div className="chat-code-bar">
        <span>{lang || 'code'}</span>
        <CopyButton text={text} label="Copy Code" />
      </div>
      <pre className="scroll" tabIndex={0} aria-label={lang || 'Code'}>
        <code>{text}</code>
      </pre>
    </div>
  );
}

function Blocks({ blocks }: { blocks: Block[] }) {
  return blocks.map((b, i) => {
    switch (b.kind) {
      case 'code':
        return <CodeBlock key={i} lang={b.lang} text={b.text} />;
      case 'heading':
        // The chat's own title is an h2, so messages start below it.
        return createElement(
          `h${Math.min(6, b.level + 2)}`,
          { key: i, className: `chat-h chat-h${Math.min(3, b.level)}` },
          <Spans spans={b.spans} />,
        );
      case 'rule':
        return <hr key={i} />;
      case 'quote':
        return (
          <blockquote key={i}>
            <Blocks blocks={b.blocks} />
          </blockquote>
        );
      case 'list': {
        const items = b.items.map((item, j) => (
          <li key={j}>
            <Blocks blocks={item} />
          </li>
        ));
        return b.start === null ? (
          <ul key={i}>{items}</ul>
        ) : (
          <ol key={i} start={b.start}>
            {items}
          </ol>
        );
      }
      case 'table':
        return (
          <div key={i} className="chat-table scroll" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  {b.head.map((c, j) => (
                    <th key={j}>
                      <Spans spans={c} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, j) => (
                  <tr key={j}>
                    {b.head.map((_, k) => (
                      <td key={k}>
                        <Spans spans={row[k] ?? []} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'paragraph':
        return (
          <div key={i} className="chat-para">
            <Spans spans={b.spans} />
          </div>
        );
    }
  });
}

/**
 * The text of a chat message. `names` are the bots that can be mentioned.
 * `markdown` for what bots write; what the user typed is shown as typed.
 */
export const MessageText = memo(function MessageText({
  text,
  names,
  markdown = false,
}: {
  text: string;
  names: readonly string[];
  markdown?: boolean;
}) {
  const blocks = useMemo(
    () => (markdown ? parseMarkdown(text, names) : parseMessage(text, names)),
    [text, names, markdown],
  );
  return <Blocks blocks={blocks} />;
});
