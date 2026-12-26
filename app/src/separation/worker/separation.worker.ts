// The separation worker: gets the tool (from the device, or downloaded from
// its public location and checked), loads it with ONNX Runtime Web on the
// graphics chip (WebGPU) or on the processor (WebAssembly), and runs the
// pipeline (`engine/pipeline.ts`) on the piece, handing the parts back
// stretch by stretch.
//
// Graphics path: any failure (no adapter, the network does not load, a
// segment fails or gives garbage, the device is lost) is reported as
// `gpu-failed` with the segment it happened at, and this worker stops; the
// main thread ends it and starts a processor worker that goes on, with the
// same tool, from the frames already written. The two builds of ONNX Runtime
// are loaded only by the path that needs them: WebGPU (with its own
// WebAssembly binary) for the graphics chip, the plain WebAssembly build (the
// one the analysis uses) for the processor.
//
// Cancellation: `cancel` is read between the steps of each segment; the main
// thread also terminates the worker if it does not stop at once.

import ortWasmModule from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import ortWasmBinary from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import ortGpuModule from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import ortGpuBinary from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import type * as Ort from 'onnxruntime-web/wasm';
import { readPcm, type PcmAudio } from '../../audio/pcm';
import { AnalysisError } from '../../analysis/types';
import { ensureLargeModel, ensureModels, missingModels, sha256Hex } from '../../analysis/models/download';
import { openModelStore } from '../../analysis/models/store';
import type { ModelSpec } from '../../analysis/models';
import { BadOutputError, planOf, separatePiece, type SegmentModel } from '../engine/pipeline';
import { ConfigError, parseConfig } from '../engine/plan';
import { makeRunner, type NetworkOutputs, type Prepared } from '../engine/runners';
import { openStaged, type StagedGraph, type StagedManifest, type StagedModel } from '../engine/staged';
import { stagedManifestFor } from '../staged';
import { createSleeper, createThrottle, separationEase } from '../../settings/easeLoad';
import { SeparationError, type SeparationErrorCode } from '../types';
import { SEPARATION_STORE_OPTIONS, SEPARATION_TOOLS_DB } from '../toolsDb';
import type { FromWorker, GpuFailure, SeparateMessage, ToWorker } from './protocol';

/** The graphs without weights of the staged computation, served by the app (`assets/bs-roformer/`). */
const STAGE_URLS = Object.fromEntries(
  Object.entries(import.meta.glob('../assets/bs-roformer/*.onnx', { query: '?url', import: 'default', eager: true }) as Record<string, string>).map(([k, v]) => [k.split('/').pop()!, v]),
);

// The DOM typings of the app do not describe a worker's global scope: only what is used here.
const scope = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<ToWorker>) => void) | null;
  crossOriginIsolated: boolean;
  navigator?: { hardwareConcurrency?: number; gpu?: unknown };
};
const post = (message: FromWorker, transfer: Transferable[] = []) => scope.postMessage(message, transfer);

let cancelRequested = false;
let busy = false;
/** The rest after a slice (« Alléger »): a cancellation wakes it at once. */
const sleeper = createSleeper();

const yieldNow = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const check = () => {
  if (cancelRequested) throw new SeparationError('cancelled');
};

/** A failure of the graphics path: the processor takes over. */
class GpuError extends Error {
  constructor(
    readonly stage: GpuFailure,
    message: string,
    readonly segment: number | null = null,
  ) {
    super(message);
    this.name = 'GpuError';
  }
}

/** Errors as codes the interface understands. */
function describe(e: unknown): { code: SeparationErrorCode; message: string } {
  if (e instanceof SeparationError) return { code: e.code, message: e.message };
  if (e instanceof AnalysisError) return { code: e.code === 'cancelled' || e.code === 'download-failed' ? e.code : 'failed', message: e.message };
  if (e instanceof ConfigError) return { code: 'unknown-model', message: e.message };
  const message = e instanceof Error ? e.message : String(e);
  if (/out of memory|memory access out of bounds|Array buffer allocation failed|Invalid array length|allocation failed|bad_alloc|OOM/i.test(message) || e instanceof RangeError) {
    return { code: 'memory', message };
  }
  if (/WebAssembly|SharedArrayBuffer/i.test(message) && /not defined|not supported|unavailable/i.test(message)) return { code: 'unsupported', message };
  return { code: 'failed', message };
}

/** Processor threads: all cores but one (the page, the audio), at most eight; one when the page is not isolated. */
function threadCount(): number {
  if (scope.crossOriginIsolated !== true) return 1;
  const cores = scope.navigator?.hardwareConcurrency || 1;
  return Math.max(1, Math.min(8, cores - 1));
}

type OrtModule = typeof Ort;

async function loadOrt(backend: 'gpu' | 'cpu', threads: number): Promise<OrtModule> {
  const ort = (backend === 'gpu' ? await import('onnxruntime-web/webgpu') : await import('onnxruntime-web/wasm')) as unknown as OrtModule;
  ort.env.wasm.numThreads = threads;
  ort.env.wasm.wasmPaths = backend === 'gpu' ? { mjs: ortGpuModule, wasm: ortGpuBinary } : { mjs: ortWasmModule, wasm: ortWasmBinary };
  ort.env.logLevel = 'error';
  return ort;
}

interface GpuDeviceLike {
  lost?: Promise<{ reason?: string; message?: string }>;
  adapterInfo?: { vendor?: string; architecture?: string; device?: string; description?: string };
}

/** What the browser says of the graphics adapter in use (no personal data: maker, family, model). */
function adapterText(info: GpuDeviceLike['adapterInfo'] | undefined): string | null {
  if (!info) return null;
  const parts = [info.vendor, info.architecture, info.device, info.description].filter((p): p is string => !!p && p.length > 0);
  return parts.length ? [...new Set(parts)].join(' · ').slice(0, 160) : null;
}

/** A graph of the staged computation, checked against the manifest. */
async function stageGraph(g: StagedGraph): Promise<Uint8Array> {
  const url = STAGE_URLS[g.graph];
  if (!url) throw new Error(`no graph ${g.graph}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`a graph could not be read (${res.status})`);
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength !== g.bytes || (await sha256Hex(bytes)) !== g.sha256) throw new Error(`the graph ${g.graph} is damaged`);
  return new Uint8Array(bytes);
}

/** The network in stages: each session reads only its slices of the tool's file (`Blob.slice`, the file stays on disk). */
function stagedModel(ort: typeof Ort, manifest: StagedManifest, file: Blob, lean: boolean): Promise<StagedModel> {
  const graphs = new Map<string, Promise<Uint8Array>>();
  return openStaged(
    manifest,
    {
      tensor: (data, dims) => new ort.Tensor('float32', data, dims),
      async open(g, run, compact) {
        let graph = graphs.get(g.graph);
        if (!graph) graphs.set(g.graph, (graph = stageGraph(g)));
        const externalData = await Promise.all((g.runs[run] ?? []).map(async ([a, b], i) => ({ path: `w${i}`, data: new Uint8Array(await file.slice(a, b).arrayBuffer()) })));
        const s = await ort.InferenceSession.create(await graph, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: compact ? 'disabled' : 'all',
          logSeverityLevel: 3,
          externalData,
        });
        return { run: (f) => s.run(f as Record<string, Ort.Tensor>), release: () => s.release() };
      },
    },
    { lean, check },
  );
}

async function separate(msg: SeparateMessage): Promise<void> {
  const cfg = parseConfig(msg.config);
  const tool: ModelSpec = { id: msg.tool.id, name: msg.tool.name, role: 'séparation', url: msg.tool.url, host: msg.tool.host, licence: msg.tool.licence, bytes: msg.tool.bytes, sha256: msg.tool.sha256 };
  const gpu = msg.backend === 'gpu';
  // Browser checks only: a « graphics » path that runs on the processor and fails at a given segment.
  const simulated = gpu && typeof msg.simulateGpuFailureAt === 'number' ? msg.simulateGpuFailureAt : null;
  if (gpu && simulated === null && !scope.navigator?.gpu) throw new GpuError('unavailable', 'no WebGPU in this worker');

  // 1. The tool, from the device or from its public location.
  const store = await openModelStore(SEPARATION_TOOLS_DB, SEPARATION_STORE_OPTIONS);
  const missing = await missingModels([tool], store);
  post({ type: 'plan', downloadBytes: missing.reduce((n, s) => n + s.bytes, 0) });
  const controller = new AbortController();
  const watch = setInterval(() => {
    if (cancelRequested) controller.abort();
  }, 100);
  const t0 = performance.now();
  // On the processor, a tool the app knows how to compute in stages is read slice by slice, never held whole.
  const staged = gpu ? null : stagedManifestFor(tool.sha256);
  let bytes: ArrayBuffer | undefined;
  let file: Blob | null = null;
  try {
    if (staged) {
      file = await ensureLargeModel(tool, { store, signal: controller.signal, keepParts: true }, (loaded) => {
        if (missing.length) post({ type: 'download', loaded, total: tool.bytes });
      });
    }
    const files = await ensureModels(staged ? [] : [tool], {
      store,
      signal: controller.signal,
      onProgress: (p) => post({ type: 'download', loaded: p.loaded, total: p.total }),
    });
    bytes = files.get(tool.id);
    files.clear();
  } finally {
    clearInterval(watch);
  }
  if (!bytes && !file) throw new SeparationError('download-failed', 'the tool is missing');
  post({ type: 'tool', seconds: (performance.now() - t0) / 1000, downloaded: missing.length > 0 });
  check();

  // 2. The network, on the graphics chip or the processor. « Alléger le travail pour l'appareil »: on the processor,
  //    fewer threads, and the pause after each segment makes up the rest of the share (`settings/easeLoad.ts#easePlan`);
  //    on the graphics chip, the pause alone (the threads only serve the few operators left to the processor).
  const share = typeof msg.loadShare === 'number' ? msg.loadShare : 1;
  const ease = separationEase(msg.backend, threadCount(), share);
  const threads = ease.units;
  const throttle = createThrottle({ share: ease.duty, sleep: sleeper.sleep });
  const ort = await loadOrt(msg.backend, threads);
  const t1 = performance.now();
  let session: Pick<Ort.InferenceSession, 'release'> & { run(feeds: Record<string, Ort.Tensor>): Promise<unknown> };
  try {
    if (staged && file) session = await stagedModel(ort, staged, file, msg.lean === true);
    else session = await ort.InferenceSession.create(new Uint8Array(bytes!), {
      executionProviders: [gpu && simulated === null ? 'webgpu' : 'wasm'],
      graphOptimizationLevel: 'all',
      freeDimensionOverrides: { batch: 1 },
      logSeverityLevel: 3,
    });
  } catch (e) {
    if (gpu) throw new GpuError('session', e instanceof Error ? e.message : String(e));
    throw e;
  } finally {
    bytes = undefined; // the runtime holds its own copy now
  }
  const sessionSeconds = (performance.now() - t1) / 1000;
  let lost: string | null = null;
  let adapter: string | null = null;
  if (gpu && simulated === null) {
    try {
      const device = (await (ort.env.webgpu as unknown as { device: Promise<GpuDeviceLike> }).device) ?? null;
      void device?.lost?.then((info) => {
        // `destroyed` is the runtime releasing its device with the session, not a failure.
        if (info?.reason !== 'destroyed') lost = info?.message || info?.reason || 'device lost';
      });
      const fromAdapter = (ort.env.webgpu as unknown as { adapter?: { info?: GpuDeviceLike['adapterInfo'] } }).adapter?.info;
      adapter = adapterText(device?.adapterInfo ?? fromAdapter);
    } catch {
      adapter = null;
    }
  }

  try {
    const audio = msg.audio as unknown as PcmAudio;
    const plan = planOf(cfg, audio.frames, audio.sampleRate);
    const step = cfg.family === 'msst' ? Math.floor(cfg.segment / cfg.overlap) : Math.max(1, Math.floor((1 - cfg.overlap) * cfg.segment));
    // The segment being computed (the one a failure belongs to).
    let current: number | null = null;
    let first = 0;
    let runs = 0;
    const runner = makeRunner(cfg, msg.stems, (data, dims) => new ort.Tensor('float32', data, dims));
    const model: SegmentModel<Prepared, NetworkOutputs> = {
      prepare: (l, r) => runner.prepare(l, r),
      run: async (p) => {
        // Segments run in order: the n-th call of this run is segment first + n.
        const index = first + runs++;
        if (lost) throw new GpuError('lost', lost, index);
        if (simulated === index) throw new GpuError('lost', 'simulated failure (browser check)', index);
        try {
          return (await session.run(p.feeds as Record<string, Ort.Tensor>)) as unknown as NetworkOutputs;
        } catch (e) {
          if (gpu) throw new GpuError(lost ? 'lost' : 'segment', lost ?? (e instanceof Error ? e.message : String(e)), index);
          throw e;
        }
      },
      finish: (p, out) => runner.finish(p, out),
      release: (out) => {
        for (const k of Object.keys(out)) {
          try {
            out[k]!.dispose?.();
          } catch {
            // processor tensors
          }
        }
      },
    };
    try {
      await separatePiece({
        cfg,
        stems: msg.stems,
        model,
        input: {
          frames: audio.frames,
          sampleRate: audio.sampleRate,
          stereo: !audio.mono,
          read: (ch, start, out) => readPcm(audio, ch, start, out),
        },
        fromFrame: msg.fromFrame,
        monoOut: msg.monoOut,
        // A segment prepared ahead would keep the graphics chip busy through the rest.
        pipelined: gpu && !throttle,
        ...(throttle ? { throttle } : {}),
        check,
        yieldNow,
        onStart: (j, count) => {
          first = j;
          current = j;
          post({ type: 'ready', backend: msg.backend, sessionSeconds, adapter, threads, segments: count, first: j, segmentSeconds: step / cfg.sampleRate });
        },
        onSegment: (d) => {
          current = d.index + 1 < d.count ? d.index + 1 : null;
          post({ type: 'segment', index: d.index, count: d.count, seconds: d.seconds, written: d.written });
        },
        emit: (offset, parts) => {
          post({ type: 'block', offset, parts }, parts.flat().map((a) => a.buffer));
        },
      });
    } catch (e) {
      if (gpu && !(e instanceof SeparationError)) {
        const stage: GpuFailure = e instanceof GpuError ? e.stage : e instanceof BadOutputError ? 'output' : 'segment';
        const at = e instanceof GpuError && e.segment !== null ? e.segment : current;
        throw new GpuError(stage, (e instanceof Error ? e.message : String(e)).slice(0, 300), at);
      }
      throw e;
    }
    post({ type: 'done', segments: plan.segments.length, computed: plan.segments.length - first });
  } finally {
    await session.release().catch(() => {});
  }
}

scope.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  if (msg.type === 'cancel') {
    cancelRequested = true;
    sleeper.wake();
    return;
  }
  if (busy) {
    post({ type: 'error', code: 'failed', message: 'the worker is busy' });
    return;
  }
  busy = true;
  cancelRequested = false;
  separate(msg)
    .catch((e) => {
      if (e instanceof GpuError) post({ type: 'gpu-failed', stage: e.stage, segment: e.segment, message: e.message });
      else post({ type: 'error', ...describe(e) });
    })
    .finally(() => {
      busy = false;
    });
};
