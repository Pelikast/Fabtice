import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearUnfinished, readUnfinished, UnfinishedKeeper } from './unfinished';

const info = { audioId: 'a1', toolSha256: 'f'.repeat(64), frames: 100, channels: 2, stems: ['vocals'] };
const ch = (n: number, v: number) => [new Float32Array(n).fill(v), new Float32Array(n).fill(-v)];
beforeEach(clearUnfinished);

describe('an interrupted separation', () => {
  it('goes on where it stopped, with the very same samples', async () => {
    const k = new UnfinishedKeeper(info);
    expect(await k.resume(() => {})).toBe(0);
    k.add(0, ch(30, 0.25));
    k.add(30, ch(20, 0.5));
    k.add(90, ch(5, 0.1)); // not the next stretch: ignored
    await k.settled();
    expect(await readUnfinished()).toMatchObject({ written: 50, stems: ['vocals'] });

    const again = new UnfinishedKeeper(info);
    const got: [number, number, number, number][] = [];
    expect(await again.resume((at, c) => got.push([at, c[0]!.length, c[0]![0]!, c[1]![0]!]))).toBe(50);
    expect(got).toEqual([[0, 30, 0.25, -0.25], [30, 20, 0.5, -0.5]]);
    again.add(50, ch(50, 0.1));
    await again.settled();
    expect((await readUnfinished())!.written).toBe(100);
    await again.drop();
    expect(await readUnfinished()).toBeNull();
  });

  it('is never mixed with another piece or another tool', async () => {
    const k = new UnfinishedKeeper(info);
    k.add(0, ch(30, 0.25));
    await k.settled();
    expect(await new UnfinishedKeeper({ ...info, toolSha256: '0'.repeat(64) }).resume(() => expect.unreachable())).toBe(0);
    expect(await readUnfinished()).toBeNull();
  });

  it('writes nothing after « Annuler »', async () => {
    const k = new UnfinishedKeeper(info);
    k.add(0, ch(30, 0.25));
    await k.drop();
    k.add(30, ch(30, 0.25));
    await k.settled();
    expect(await readUnfinished()).toBeNull();
  });
});
