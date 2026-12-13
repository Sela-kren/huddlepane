import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { Bot } from '../ipc/types';
import { BotPicker } from './BotPicker';

const bots = ['Ann', 'Ben', 'Cat', 'Dan', 'Eve'].map((name): Bot => ({
  id: name.toLowerCase(),
  name,
  role: '',
  profile: 'work',
  canEdit: false,
  canRun: false,
  canSearch: false,
  tools: [],
}));

const show = (asked: string[], everyone = false) =>
  renderToStaticMarkup(
    <BotPicker
      bots={bots}
      asked={asked}
      everyone={everyone}
      main="Ann"
      workingBotIds={[]}
      queued={[]}
      onToggle={() => undefined}
      onClose={() => undefined}
    />,
  );

describe('who should answer', () => {
  it('is one button, whoever is picked', () => {
    for (const html of [show([]), show(['Ben', 'Cat']), show([], true)])
      expect(html.match(/<button/g)).toHaveLength(1);
  });

  it('names the main bot until somebody is picked', () => {
    expect(show([])).toContain('Who should answer: Ann');
    expect(show([])).not.toContain('picked');
    expect(show(['Ben'])).toContain('Who should answer: Ben');
  });

  it('counts several, each once', () => {
    const html = show(['Cat', 'Ben', 'Ben', 'Dan', 'Eve']);
    expect(html).toContain('4 bots');
    expect(html).toContain('Who should answer: Ben, Cat, Dan, Eve');
    expect(html.match(/acct-badge/g)).toHaveLength(3);
    expect(show([], true)).toContain('All bots');
  });
});
