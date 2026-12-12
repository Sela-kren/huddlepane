import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';

import { answerAsk } from '../app/chatCommands';
import { Codicon } from '../components/primitives';
import type { ChatAsk } from '../ipc/types';
import { visibleParts } from './odd';

/** A click this soon (ms) after a card came or went was meant for something else. */
const TOO_SOON = 400;

/** When cards last came or went, and so may have moved under the pointer. */
let lastMove = -Infinity;

interface Kind {
  icon: string;
  wants: string;
  always: string;
  /** What `always` means. */
  about: string;
}

const KINDS: Record<ChatAsk['kind'], Kind> = {
  command: {
    icon: 'terminal',
    wants: 'wants to run a command',
    always: 'Always allow this',
    about: 'run exactly this',
  },
  file: {
    icon: 'file',
    wants: 'wants to change a file',
    always: 'Always allow this',
    about: 'change this file',
  },
  site: {
    icon: 'globe',
    wants: 'wants to open a web page',
    always: 'Always allow this site',
    about: 'open pages of this site',
  },
};

/** A bot wants to do something, and the user decides. Never takes the focus. */
export function AskCard({ chatId, ask, name }: { chatId: string; ask: ChatAsk; name: string }) {
  const { icon, wants, always, about } = KINDS[ask.kind];
  const [sent, setSent] = useState(false);
  const note = ask.note.trim();

  useEffect(() => {
    lastMove = performance.now();
    return () => {
      lastMove = performance.now();
    };
  }, []);

  const answer = (allow: boolean, forGood = false) => {
    return (e: MouseEvent) => {
      // Not the second click of a double click either.
      if (e.detail > 1 || performance.now() - lastMove < TOO_SOON) return;
      setSent(true);
      void answerAsk(chatId, ask, allow, forGood).then((ok) => {
        if (!ok) setSent(false);
      });
    };
  };

  return (
    <section className="ask-card" aria-label={`${name} ${wants}`}>
      <div className="ask-title">
        <Codicon name={icon} />
        <span>
          <b>{name}</b> {wants}
        </span>
      </div>
      <AskText text={ask.text} />
      {note && (
        <p className="ask-note">
          <Visible text={note} />
        </p>
      )}
      <div className="ask-buttons">
        <button type="button" className="btn" disabled={sent} onClick={answer(true)}>
          Allow
        </button>
        <button type="button" className="btn secondary" disabled={sent} onClick={answer(false)}>
          Deny
        </button>
        <button
          type="button"
          className="link"
          disabled={sent}
          title={`${name} can ${about} again in this chat without asking, until you close HuddlePane`}
          onClick={answer(true, true)}
        >
          {always}
        </button>
      </div>
    </section>
  );
}

/** All of the command, with nothing in it that cannot be seen. */
function AskText({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);
  return (
    <>
      <pre
        ref={ref}
        className="ask-text scroll"
        dir="ltr"
        tabIndex={long ? 0 : undefined}
        aria-label={long ? 'What it wants to do' : undefined}
      >
        <Visible text={text} />
      </pre>
      {long && <p className="ask-more">There is more. Scroll to see all of it.</p>}
    </>
  );
}

function Visible({ text }: { text: string }) {
  return visibleParts(text).map((p, i) =>
    p.odd ? (
      <span key={i} className="ask-odd" title="A hidden or unusual character">
        {p.text}
      </span>
    ) : (
      p.text
    ),
  );
}
