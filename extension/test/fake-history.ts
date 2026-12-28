// An in-memory HistoryBackend with the same all-or-nothing writes as the IndexedDB one.
import { applyAll, type FrameRow, type HistoryBackend, type SentenceRow, type VideoRecord, type WriteOp } from '../src/history.js';

export class MemoryBackend implements HistoryBackend {
  videos = new Map<string, VideoRecord>();
  sentenceRows = new Map<string, SentenceRow>();
  frameRows = new Map<string, FrameRow>();
  writes = 0;
  /** Makes the next write throw before anything is applied. */
  failNext = false;
  /** Makes applying a matching operation throw at once, like an IndexedDB `put` of a value it cannot store. */
  throwOn: ((o: WriteOp) => boolean) | null = null;
  aborts = 0;

  private static id(key: string, seq: number): string {
    return JSON.stringify([key, seq]);
  }

  private static ofVideo<T extends { videoKey: string; seq: number }>(m: Map<string, T>, key: string): T[] {
    return [...m.values()].filter((r) => r.videoKey === key).sort((a, b) => a.seq - b.seq);
  }

  async getVideo(key: string): Promise<VideoRecord | undefined> {
    const v = this.videos.get(key);
    return v ? structuredClone(v) : undefined;
  }

  async listVideos(): Promise<VideoRecord[]> {
    return [...this.videos.values()].map((v) => structuredClone(v));
  }

  async sentences(key: string): Promise<SentenceRow[]> {
    return MemoryBackend.ofVideo(this.sentenceRows, key).map((r) => ({ ...r }));
  }

  async frames(key: string): Promise<FrameRow[]> {
    return MemoryBackend.ofVideo(this.frameRows, key).map((r) => ({ ...r }));
  }

  async write(ops: readonly WriteOp[]): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('write failed');
    }
    // the operations go to copies that replace the stored maps only when every one of them applied
    const videos = new Map(this.videos);
    const sentenceRows = new Map(this.sentenceRows);
    const frameRows = new Map(this.frameRows);
    applyAll(
      ops,
      (o) => {
        if (this.throwOn?.(o)) throw new Error('put threw');
        switch (o.op) {
          case 'putVideo':
            videos.set(o.video.key, structuredClone(o.video));
            break;
          case 'putSentence':
            sentenceRows.set(MemoryBackend.id(o.row.videoKey, o.row.seq), { ...o.row });
            break;
          case 'deleteSentence':
            sentenceRows.delete(MemoryBackend.id(o.videoKey, o.seq));
            break;
          case 'putFrame':
            frameRows.set(MemoryBackend.id(o.row.videoKey, o.row.seq), { ...o.row });
            break;
          case 'deleteVideo':
            videos.delete(o.key);
            for (const m of [sentenceRows, frameRows] as Array<Map<string, { videoKey: string }>>) {
              for (const [k, r] of m) if (r.videoKey === o.key) m.delete(k);
            }
            break;
        }
      },
      () => this.aborts++,
    );
    this.writes++;
    this.videos = videos;
    this.sentenceRows = sentenceRows;
    this.frameRows = frameRows;
  }
}
