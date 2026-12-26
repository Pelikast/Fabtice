import { describe, expect, it } from 'vitest';
import { createAwake } from './keepAwake';

function setup() {
  const log: string[] = [];
  let onChange = () => {};
  const doc = { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: ((_: string, fn: () => void) => (onChange = fn)) as unknown as Document['addEventListener'] };
  const nav = { wakeLock: { request: async () => (log.push('on'), { release: async () => void log.push('off') }) } };
  return { log, doc, set: createAwake({ nav, doc }), change: (v: DocumentVisibilityState) => ((doc.visibilityState = v), onChange()) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('the screen kept on', () => {
  it('while asked, once, and again when the page comes back', async () => {
    const { log, set, change } = setup();
    set(true);
    set(true);
    await tick();
    expect(log).toEqual(['on']);
    change('hidden');
    await tick();
    change('visible');
    await tick();
    expect(log).toEqual(['on', 'on']);
    set(false);
    await tick();
    expect(log).toEqual(['on', 'on', 'off']);
    change('visible');
    await tick();
    expect(log).toHaveLength(3);
  });

  it('gives back a lock that arrives too late, and does nothing where there is none', async () => {
    const { log, set } = setup();
    set(true);
    set(false);
    await tick();
    expect(log).toEqual(['on', 'off']);
    expect(() => createAwake({ nav: {}, doc: { visibilityState: 'visible', addEventListener: () => {} } })(true)).not.toThrow();
  });
});
