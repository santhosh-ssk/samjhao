// An in-memory HistoryBackend with the same all-or-nothing writes as the IndexedDB one.
import type { FrameRow, HistoryBackend, SentenceRow, VideoRecord, WriteOp } from '../src/history.js';

export class MemoryBackend implements HistoryBackend {
  videos = new Map<string, VideoRecord>();
  sentenceRows = new Map<string, SentenceRow>();
  frameRows = new Map<string, FrameRow>();
  writes = 0;
  /** Makes the next write throw before anything is applied. */
  failNext = false;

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
    this.writes++;
    for (const o of ops) {
      switch (o.op) {
        case 'putVideo':
          this.videos.set(o.video.key, structuredClone(o.video));
          break;
        case 'putSentence':
          this.sentenceRows.set(MemoryBackend.id(o.row.videoKey, o.row.seq), { ...o.row });
          break;
        case 'deleteSentence':
          this.sentenceRows.delete(MemoryBackend.id(o.videoKey, o.seq));
          break;
        case 'putFrame':
          this.frameRows.set(MemoryBackend.id(o.row.videoKey, o.row.seq), { ...o.row });
          break;
        case 'deleteVideo':
          this.videos.delete(o.key);
          for (const m of [this.sentenceRows, this.frameRows] as Array<Map<string, { videoKey: string }>>) {
            for (const [k, r] of m) if (r.videoKey === o.key) m.delete(k);
          }
          break;
      }
    }
  }
}
