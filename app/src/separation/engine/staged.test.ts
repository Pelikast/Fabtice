import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bundledModelList } from '../models';
import { cpuMemoryBytes, stagedManifestFor } from '../staged';
import { openStaged, swapRows, type StagedGraph, type StagedManifest, type StagedRuntime, type StageTensor } from './staged';

const best = bundledModelList().models.find((m) => m.id === 'bs-roformer-sw')!;
const manifest = stagedManifestFor(best.file.sha256)!;

describe('the stages of BS-RoFormer SW', () => {
  it('belong to the very file of the list, and stay inside it', () => {
    expect(manifest.tool).toBe(best.id);
    expect(manifest.file.bytes).toBe(best.file.bytes);
    expect(manifest.graphs.time.runs).toHaveLength(12);
    expect(manifest.graphs.band.runs).toHaveLength(12);
    expect(manifest.graphs.mask.runs).toHaveLength(best.stems.length);
    for (const g of Object.values(manifest.graphs)) for (const run of g.runs) for (const [a, b] of run) expect(a >= 0 && b > a && b <= best.file.bytes).toBe(true);
    expect(stagedManifestFor('0'.repeat(64))).toBeNull();
    expect(cpuMemoryBytes(best, true)).toBeLessThan(cpuMemoryBytes(best, false));
    expect(cpuMemoryBytes(best, false)).toBeLessThan(best.memoryBytes);
  });

  it('have the graphs the manifest describes, too small to hold any weight', () => {
    for (const g of Object.values(manifest.graphs)) {
      const bytes = readFileSync(new URL(`../assets/bs-roformer/${g.graph}`, import.meta.url));
      expect(bytes.length).toBe(g.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(g.sha256);
      expect(bytes.length).toBeLessThan(80_000);
    }
  });
});

/** A made-up chain: 10 frames, 6 bands, 2 values; each block adds a number that depends on the row's place in its input. */
function fake(lean: boolean, check?: () => void) {
  const g = (graph: string, runs: number): StagedGraph => ({ graph, bytes: 0, sha256: '', runs: Array.from({ length: runs }, () => []) });
  const m: StagedManifest = { tool: 't', file: { bytes: 0, sha256: '' }, frames: 10, bands: 6, width: 2, graphs: { split: g('split', 1), time: g('time', 3), band: g('band', 3), norm: g('norm', 1), mask: g('mask', 2), join: g('join', 1) } };
  const live = new Set<string>();
  const log = { most: 0, masks: 0, blocks: [] as string[], live };
  const rt: StagedRuntime = {
    tensor: (data, dims) => ({ data: data.slice(), dims }),
    async open(graph, run, compact) {
      const name = `${graph.graph}${run}`;
      expect(compact).toBe(graph.graph === 'mask');
      live.add(name);
      if (graph.graph === 'mask') log.masks = Math.max(log.masks, [...live].filter((x) => x.startsWith('mask')).length);
      return {
        async run(f): Promise<Record<string, StageTensor>> {
          if (graph.graph === 'split') return { y: { data: Float32Array.from({ length: 120 }, (_, i) => i) } };
          if (graph.graph === 'join') return { out: { data: Float32Array.from([...(f.m0 as Float32Array), ...(f.m1 as Float32Array)]) } };
          const x = f.x as { data: Float32Array; dims: number[] };
          if (graph.graph === 'time' || graph.graph === 'band') log.blocks.push(`${name}:${x.dims.join('x')}`);
          if (graph.graph === 'mask') return { y: x.data.map((v) => v * (run + 1)) as unknown as { data: unknown } };
          return { y: { data: graph.graph === 'norm' ? x.data : x.data.map((v) => v + (graph.graph === 'time' ? 1000 : 1)) } };
        },
        async release() {
          live.delete(name);
        },
      };
    },
  };
  return { open: () => openStaged(m, rt, { lean, ...(check ? { check } : {}) }), log };
}

describe('the chain', () => {
  it('swaps rows and back', () => {
    const x = Float32Array.from({ length: 24 }, (_, i) => i);
    const y = swapRows(x, 3, 4, 2);
    expect([...y.slice(0, 6)]).toEqual([0, 1, 8, 9, 16, 17]);
    expect([...swapRows(y, 4, 3, 2)]).toEqual([...x]);
  });

  it.each([true, false])('goes through every block, a few rows at a time, each value in its place (lean: %s)', async (lean) => {
    const { open, log } = fake(lean);
    const model = await open();
    const out = (await model.run({})).out!.data as Float32Array;
    const straight = swapRows(Float32Array.from({ length: 120 }, (_, i) => i + 3003), 6, 10, 2);
    expect([...out]).toEqual([...straight, ...straight.map((v) => v * 2)]);
    expect(log.blocks.slice(0, 7)).toEqual(['time0:2x10x2', 'time0:2x10x2', 'time0:2x10x2', 'band0:3x6x2', 'band0:3x6x2', 'band0:3x6x2', 'band0:1x6x2']);
    expect(log.masks).toBe(lean ? 1 : 2);
    await model.release();
    expect(log.live.size).toBe(0);
  });

  it('stops between two links when cancelled, and gives everything back if it cannot open', async () => {
    let n = 0;
    const { open, log } = fake(true, () => {
      if (++n > 5) throw new Error('cancelled');
    });
    await expect(open()).rejects.toThrow('cancelled');
    expect(log.live.size).toBe(0);
  });
});
