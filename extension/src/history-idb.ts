// The history in the extension's own IndexedDB (database `samjhao`), shared by the service worker and the side view.
// Content scripts cannot open it: it belongs to the extension's origin. Records never leave the browser.
import { applyAll, type FrameRow, type HistoryBackend, type SentenceRow, type VideoRecord, type WriteOp } from './history.js';

const DB_NAME = 'samjhao';
const DB_VERSION = 1;
const VIDEOS = 'videos';
const SENTENCES = 'sentences';
const FRAMES = 'frames';

const done = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const finished = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
  });

/** All rows of one video: the primary key is `[videoKey, seq]`. */
const ofVideo = (key: string): IDBKeyRange => IDBKeyRange.bound([key, -Infinity], [key, Infinity]);

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(VIDEOS)) db.createObjectStore(VIDEOS, { keyPath: 'key' });
      for (const name of [SENTENCES, FRAMES]) {
        if (db.objectStoreNames.contains(name)) continue;
        db.createObjectStore(name, { keyPath: ['videoKey', 'seq'] }).createIndex('videoKey', 'videoKey');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('history database blocked'));
  });
}

let opening: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  opening ??= open().then((d) => {
    // another context upgrading, or the browser closing it: open again next time
    d.onversionchange = () => {
      d.close();
      opening = null;
    };
    d.onclose = () => {
      opening = null;
    };
    return d;
  });
  opening.catch(() => {
    opening = null;
  });
  return opening;
}

async function read<T>(store: string, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const tx = (await db()).transaction(store, 'readonly');
  return done(fn(tx.objectStore(store)));
}

export const idbBackend: HistoryBackend = {
  getVideo: (key) => read<VideoRecord | undefined>(VIDEOS, (s) => s.get(key) as IDBRequest<VideoRecord | undefined>),
  listVideos: () => read<VideoRecord[]>(VIDEOS, (s) => s.getAll() as IDBRequest<VideoRecord[]>),
  sentences: (key) => read<SentenceRow[]>(SENTENCES, (s) => s.getAll(ofVideo(key)) as IDBRequest<SentenceRow[]>),
  frames: (key) => read<FrameRow[]>(FRAMES, (s) => s.getAll(ofVideo(key)) as IDBRequest<FrameRow[]>),
  async write(ops: readonly WriteOp[]): Promise<void> {
    if (ops.length === 0) return;
    const tx = (await db()).transaction([VIDEOS, SENTENCES, FRAMES], 'readwrite');
    const ended = finished(tx);
    const videos = tx.objectStore(VIDEOS);
    const sentences = tx.objectStore(SENTENCES);
    const frames = tx.objectStore(FRAMES);
    const apply = (o: WriteOp): void => {
      switch (o.op) {
        case 'putVideo':
          videos.put(o.video);
          break;
        case 'putSentence':
          sentences.put(o.row);
          break;
        case 'deleteSentence':
          sentences.delete([o.videoKey, o.seq]);
          break;
        case 'putFrame':
          frames.put(o.row);
          break;
        case 'deleteVideo':
          videos.delete(o.key);
          sentences.delete(ofVideo(o.key));
          frames.delete(ofVideo(o.key));
          break;
      }
    };
    try {
      // a `put` that throws at once (a value that cannot be cloned, a bad key) aborts the whole batch
      applyAll(ops, apply, () => tx.abort());
    } catch (e) {
      await ended.catch(() => undefined);
      throw e;
    }
    await ended;
  },
};
