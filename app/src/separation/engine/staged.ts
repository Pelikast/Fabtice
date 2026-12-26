// BS-RoFormer SW computed in stages, on the processor.
//
// Run whole, ONNX Runtime reserves 4.0 GB for this network (measured), close to
// the most a page can have and far more than an iPad or a phone gives one. But it
// is a chain: a band split, 12 pairs of blocks (along time, then along the
// bands), a mask per instrument; only 22 MB go from one link to the next. Each
// link is a small graph without weights (`assets/bs-roformer/`) that reads its
// slices of the downloaded file, and a block works on each row on its own, so
// its rows are computed a few at a time. Same result (-109 dB), same time,
// 0.45 GB (`lean`: the masks are loaded one after the other for each segment)
// or 0.8 GB (the masks stay loaded: 4 % faster).
//
// Pure: the sessions and the tensors are handed in (`StagedRuntime`).

export interface StagedGraph {
  graph: string;
  bytes: number;
  sha256: string;
  /** For each run of this graph, the slices [start, end) of the tool's file that are its weights w0, w1… */
  runs: [number, number][][];
}

export type StageKind = 'split' | 'time' | 'band' | 'norm' | 'mask' | 'join';

export interface StagedManifest {
  tool: string;
  file: { bytes: number; sha256: string };
  frames: number;
  bands: number;
  width: number;
  graphs: Record<StageKind, StagedGraph>;
}

export interface StageTensor {
  readonly data: unknown;
}
export interface StageSession {
  run(feeds: Record<string, unknown>): Promise<Record<string, StageTensor>>;
  release(): Promise<void>;
}
export interface StagedRuntime {
  tensor(data: Float32Array, dims: readonly number[]): unknown;
  /** Opens one run of a graph. `compact`: keep the weights in half precision (no optimisation), for the large masks. */
  open(graph: StagedGraph, run: number, compact: boolean): Promise<StageSession>;
}

/** The rows of a block are computed in this many parts: the attention of all 62 bands at once would take 0.5 GB. */
export const ROW_PARTS = 4;

/** Memory of the staged computation, bytes (measured, ONNX Runtime 1.31.1), for the automatic choice. */
export const STAGED_MEMORY = { lean: 450e6, kept: 800e6 } as const;

/** Swaps the two first dimensions of [a, b, d] (rows of `d` values moved whole), into `y`. */
export function swapRows(x: Float32Array, a: number, b: number, d: number, y = new Float32Array(x.length)): Float32Array {
  for (let i = 0; i < a; i++) {
    for (let j = 0; j < b; j++) {
      const p = (i * b + j) * d;
      y.set(x.subarray(p, p + d), (j * a + i) * d);
    }
  }
  return y;
}

export interface StagedModel {
  run(spec: Record<string, unknown>): Promise<Record<string, StageTensor>>;
  release(): Promise<void>;
}

/** Loads the chain. `check` throws to stop (a cancellation is heard between two links). */
export async function openStaged(m: StagedManifest, rt: StagedRuntime, options: { lean: boolean; check?: () => void }): Promise<StagedModel> {
  const { frames: L, bands: B, width: D } = m;
  const g = m.graphs;
  const check = options.check ?? (() => {});
  const opened: StageSession[] = [];
  const open = async (kind: StageKind, run = 0) => {
    check();
    const s = await rt.open(g[kind], run, kind === 'mask');
    opened.push(s);
    return s;
  };
  const release = async () => {
    for (const s of opened.splice(0)) await s.release().catch(() => {});
  };
  try {
    const split = await open('split');
    const pairs: [StageSession, StageSession][] = [];
    for (let k = 0; k < g.time.runs.length; k++) pairs.push([await open('time', k), await open('band', k)]);
    const norm = await open('norm');
    const join = await open('join');
    const masks: StageSession[] = [];
    if (!options.lean) for (let k = 0; k < g.mask.runs.length; k++) masks.push(await open('mask', k));

    const floats = (t: StageTensor | undefined): Float32Array => {
      if (!(t?.data instanceof Float32Array)) throw new Error('a stage of the network gave nothing usable');
      return t.data;
    };
    // The state goes back and forth between these two (22 MB each): a new array per link would leave more than
    // 1 GB per segment to the garbage collector.
    let x = new Float32Array(B * L * D);
    let spare = new Float32Array(B * L * D);
    const flip = () => {
      [x, spare] = [spare, x];
    };
    /** One block over its `rows` rows of [len, D], a few rows at a time. */
    const block = async (s: StageSession, rows: number, len: number): Promise<void> => {
      const step = Math.ceil(rows / ROW_PARTS);
      for (let i = 0; i < rows; i += step) {
        const n = Math.min(step, rows - i);
        const from = i * len * D;
        const r = await s.run({ x: rt.tensor(x.subarray(from, from + n * len * D), [n, len, D]) });
        spare.set(floats(r.y), from);
      }
      flip();
    };
    const swap = (a: number, b: number) => {
      swapRows(x, a, b, D, spare);
      flip();
    };

    return {
      async run(spec) {
        x.set(floats((await split.run(spec)).y));
        for (let k = 0; k < pairs.length; k++) {
          check();
          await block(pairs[k]![0], B, L);
          swap(B, L);
          check();
          await block(pairs[k]![1], L, B);
          if (k < pairs.length - 1) swap(L, B);
        }
        const y = floats((await norm.run({ x: rt.tensor(x, [L, B, D]) })).y);
        const feeds: Record<string, unknown> = { ...spec };
        for (let k = 0; k < g.mask.runs.length; k++) {
          check();
          const s = masks[k] ?? (await rt.open(g.mask, k, true));
          try {
            feeds[`m${k}`] = (await s.run({ x: rt.tensor(y, [1, L, B, D]) })).y;
          } finally {
            if (!masks[k]) await s.release().catch(() => {});
          }
        }
        return join.run(feeds);
      },
      release,
    };
  } catch (e) {
    await release();
    throw e;
  }
}
