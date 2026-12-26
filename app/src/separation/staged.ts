// Which tools the app can compute in stages (`engine/staged.ts`), and the memory it then takes.

import manifest from './assets/bs-roformer/bsr-manifest.json';
import { STAGED_MEMORY, type StagedManifest } from './engine/staged';
import type { SeparationModelSpec } from './types';

const MANIFESTS: readonly StagedManifest[] = [manifest as unknown as StagedManifest];

/** The stages of the file with this digest: the slices only make sense in that very file. */
export function stagedManifestFor(sha256: string): StagedManifest | null {
  return MANIFESTS.find((m) => m.file.sha256 === sha256) ?? null;
}

/** Memory the tool takes on the processor, bytes. `lean`: the least it can (a phone). */
export function cpuMemoryBytes(model: SeparationModelSpec, lean: boolean): number {
  if (!stagedManifestFor(model.file.sha256)) return model.memoryBytes;
  return lean ? STAGED_MEMORY.lean : STAGED_MEMORY.kept;
}
