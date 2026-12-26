// A separation in progress, kept on the device so that it can go on where it stopped.
//
// On a tablet or a phone a separation takes minutes to tens of minutes, and the system closes the page
// when it wants: the stretches already separated are written here as they come (16-bit, as the tracks will be),
// in a database of their own, one separation at a time. The next « Séparer » on the same piece with the same tool
// starts from them (`onnx.ts`, the worker's `fromFrame`). Deleted once the tracks are kept, or on « Annuler ».
// Never needed to separate: a device that refuses to write only loses the resuming.

const DB = 'fabtice-separation-unfinished';

export interface UnfinishedInfo {
  /** The whole piece's audio, the tool's file: the two must be the same to go on. */
  audioId: string;
  toolSha256: string;
  frames: number;
  /** Channels written in all (parts × 1 or 2). */
  channels: number;
  /** Frames done, from the start. */
  written: number;
  /** The instruments asked for (empty: all). */
  stems: string[];
}

interface Stretch {
  offset: number;
  frames: number;
  /** Each channel of each part, one after the other. */
  data: ArrayBuffer;
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('aborted'));
  });
const result = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

let opening: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('info');
      r.result.createObjectStore('stretches');
    };
    r.onsuccess = () => {
      r.result.onclose = () => (opening = null);
      resolve(r.result);
    };
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('blocked'));
  }).catch((e) => {
    opening = null;
    throw e;
  });
  return opening;
}

/** What is kept, or null. */
export async function readUnfinished(): Promise<UnfinishedInfo | null> {
  try {
    const db = await open();
    return (await result(db.transaction('info').objectStore('info').get('current') as IDBRequest<UnfinishedInfo | undefined>)) ?? null;
  } catch {
    return null;
  }
}

export async function clearUnfinished(): Promise<void> {
  try {
    const db = await open();
    const tx = db.transaction(['info', 'stretches'], 'readwrite');
    tx.objectStore('info').clear();
    tx.objectStore('stretches').clear();
    await done(tx);
  } catch {
    // nothing was kept
  }
}

export const sameUnfinished = (a: Omit<UnfinishedInfo, 'written' | 'stems'>, b: Omit<UnfinishedInfo, 'written' | 'stems'>): boolean =>
  a.audioId === b.audioId && a.toolSha256 === b.toolSha256 && a.frames === b.frames && a.channels === b.channels;

/** Writes the stretches of one separation, and gives back those of an interrupted one. */
export class UnfinishedKeeper {
  private info: UnfinishedInfo;
  private queue: Promise<void> = Promise.resolve();
  private off = false;

  constructor(info: Omit<UnfinishedInfo, 'written'>) {
    this.info = { ...info, written: 0 };
  }

  /** The stretches kept for this very separation, in order (`give` for each); resolves the frames done. Anything else kept is deleted. */
  async resume(give: (offset: number, channels: Float32Array[]) => void): Promise<number> {
    const kept = await readUnfinished();
    if (!kept || !sameUnfinished(kept, this.info)) {
      if (kept) await clearUnfinished();
      return 0;
    }
    let at = 0;
    try {
      const db = await open();
      while (at < kept.written) {
        const s = await result(db.transaction('stretches').objectStore('stretches').get(at) as IDBRequest<Stretch | undefined>);
        if (!s || s.frames <= 0 || s.data.byteLength !== s.frames * this.info.channels * 2) break;
        const all = new Int16Array(s.data);
        give(at, Array.from({ length: this.info.channels }, (_, c) => Float32Array.from(all.subarray(c * s.frames, (c + 1) * s.frames), (v) => v / 32768)));
        at += s.frames;
      }
    } catch {
      // what was read is good; the rest is computed again
    }
    this.info.written = at;
    return at;
  }

  /** A stretch just separated (copied at once: the caller may reuse its arrays). */
  add(offset: number, channels: readonly Float32Array[]): void {
    if (this.off || offset !== this.info.written || channels.length !== this.info.channels) return;
    const frames = channels[0]?.length ?? 0;
    if (!frames) return;
    const all = new Int16Array(frames * channels.length);
    channels.forEach((x, c) => {
      for (let i = 0; i < frames; i++) all[c * frames + i] = Math.max(-32768, Math.min(32767, Math.round(x[i]! * 32768)));
    });
    this.info = { ...this.info, written: offset + frames };
    const info = this.info;
    this.queue = this.queue.then(async () => {
      if (this.off) return;
      try {
        const db = await open();
        const tx = db.transaction(['info', 'stretches'], 'readwrite');
        tx.objectStore('stretches').put({ offset, frames, data: all.buffer } satisfies Stretch, offset);
        tx.objectStore('info').put(info, 'current');
        await done(tx);
      } catch {
        // No room: give back what was taken, the tracks will need it.
        this.off = true;
        await clearUnfinished();
      }
    });
  }

  /** Everything handed to `add` is written. */
  settled(): Promise<void> {
    return this.queue;
  }

  /** The separation ended or was cancelled. */
  async drop(): Promise<void> {
    this.off = true;
    await this.queue;
    await clearUnfinished();
  }
}
