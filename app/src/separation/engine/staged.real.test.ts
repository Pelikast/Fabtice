// The staged computation against the whole network, with the real weights (not in the repository):
//   FABTICE_BSR=<bs_roformer_sw_6stem_fp16.onnx> npx vitest run src/separation/engine/staged.real.test.ts
// About two minutes on 4 cores; the whole network needs 5 GB. Prints the memory of ONNX Runtime for each.

import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { bundledModelList } from '../models';
import { stagedManifestFor } from '../staged';
import { openStaged, STAGED_MEMORY } from './staged';

const FILE = process.env.FABTICE_BSR;

describe.skipIf(!FILE)('BS-RoFormer SW, in stages and whole', () => {
  it('gives the same result in a fraction of the memory', { timeout: 600_000 }, async () => {
    const memories: WebAssembly.Memory[] = [];
    WebAssembly.Memory = new Proxy(WebAssembly.Memory, {
      construct(target, args) {
        const m = new target(...(args as [WebAssembly.MemoryDescriptor]));
        memories.push(m);
        return m;
      },
    });
    const ort = await import('onnxruntime-web/wasm');
    ort.env.wasm.numThreads = 4;
    ort.env.wasm.wasmPaths = createRequire(import.meta.url).resolve('onnxruntime-web/wasm').replace(/[^/]*$/, '');
    const used = () => Math.max(...memories.map((m) => m.buffer.byteLength));

    const n = 2 * 1025 * 345;
    let seed = 1;
    const noise = () => Float32Array.from({ length: n }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.6);
    const dims = [1, 2, 1025, 345];
    const spec = { spec_real: new ort.Tensor('float32', noise(), dims), spec_imag: new ort.Tensor('float32', noise(), dims) };

    const manifest = stagedManifestFor(bundledModelList().models.find((m) => m.id === 'bs-roformer-sw')!.file.sha256)!;
    const fd = openSync(FILE!, 'r');
    const results: Record<string, Float32Array> = {};
    for (const lean of [true, false]) {
      const model = await openStaged(
        manifest,
        {
          tensor: (data, d) => new ort.Tensor('float32', data, d),
          async open(g, run, compact) {
            const externalData = g.runs[run]!.map(([a, b], i) => {
              const data = new Uint8Array(b - a);
              readSync(fd, data, 0, b - a, a);
              return { path: `w${i}`, data };
            });
            const s = await ort.InferenceSession.create(new Uint8Array(readFileSync(new URL(`../assets/bs-roformer/${g.graph}`, import.meta.url))), { executionProviders: ['wasm'], graphOptimizationLevel: compact ? 'disabled' : 'all', logSeverityLevel: 3, externalData });
            return { run: (f) => s.run(f as Record<string, InstanceType<typeof ort.Tensor>>), release: () => s.release() };
          },
        },
        { lean },
      );
      const out = await model.run(spec);
      await model.release();
      results[String(lean)] = Float32Array.from(out.out_spec_real!.data as Float32Array);
      console.log(`${lean ? 'lean' : 'kept'}: ${Math.round(used() / 1e6)} MB`);
      expect(used()).toBeLessThan((lean ? STAGED_MEMORY.lean : STAGED_MEMORY.kept) * 1.1);
    }
    closeSync(fd);
    const whole = await ort.InferenceSession.create(new Uint8Array(readFileSync(FILE!)), { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
    const ref = (await whole.run(spec)).out_spec_real!.data as Float32Array;
    console.log(`whole: ${Math.round(used() / 1e6)} MB`);
    for (const x of Object.values(results)) {
      let err = 0;
      let power = 0;
      for (let i = 0; i < ref.length; i++) {
        err += (x[i]! - ref[i]!) ** 2;
        power += ref[i]! ** 2;
      }
      const db = 10 * Math.log10(err / power);
      console.log(`difference: ${db.toFixed(1)} dB`);
      expect(db).toBeLessThan(-100);
    }
  });
});
