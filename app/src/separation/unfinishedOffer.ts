// « Reprendre la séparation »: whether an interrupted separation of the open piece is kept on the device
// (`unfinished.ts`), for the panel and the button beside the title.

import { useEffect } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { StemId } from '../model/separation';
import { wholeTracks } from '../store/separationActions';
import { appStore, useApp } from '../store/store';
import type { ModelChoice } from './types';
import { readUnfinished, type UnfinishedInfo } from './unfinished';

interface State {
  info: UnfinishedInfo | null;
  /** Reads the device again. */
  look(): Promise<void>;
}

export const unfinishedStore = createStore<State>((set) => ({
  info: null,
  async look() {
    const info = await readUnfinished();
    set({ info: info && info.written > 0 ? info : null });
  },
}));

export function offerUnfinished(info: UnfinishedInfo | null): void {
  unfinishedStore.setState({ info });
}

/** The interrupted separation of the open piece with this tool: how far it went and the instruments asked, or null. */
export function useUnfinished(choice: ModelChoice | null): { percent: number; stems: StemId[] } | null {
  const info = useStore(unfinishedStore, (s) => s.info);
  const audioId = useApp((s) => wholeTracks(s)[0]?.audio.id ?? null);
  const idle = useApp((s) => s.separationRun.status !== 'running');
  useEffect(() => {
    if (audioId && appStore.getState().separationRun.status !== 'running') void unfinishedStore.getState().look();
  }, [audioId]);
  if (!info || !idle || info.audioId !== audioId || info.toolSha256 !== choice?.model.file.sha256) return null;
  return { percent: Math.min(99, Math.floor((100 * info.written) / info.frames)), stems: info.stems as StemId[] };
}
