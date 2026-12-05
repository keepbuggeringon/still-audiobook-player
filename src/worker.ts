import { Input, BlobSource, MP4, AudioSampleSink } from 'mediabunny';
import { parseBlob } from 'music-metadata';
import { QuietDetector, type Maps } from './analysis';
import type { Chapter } from './types';

let running = false;
self.postMessage({ type: 'ready', audioDecoder: typeof AudioDecoder !== 'undefined' });
self.onmessage = async ({ data }) => {
  if (running) return;
  running = true;
  let input: Input | undefined;
  let phase = data.type === 'inspect' ? 'metadata' : 'container';
  const stage = (name: string, detail: object = {}) => { phase = name; self.postMessage({ type: 'stage', phase, ...detail }); };
  try {
    const file = data.file as File;
    if (data.type === 'inspect') {
      const meta = await parseBlob(file, { includeChapters: true, skipCovers: false, duration: false, maxChapterCount: 5000 });
      const chapters: Chapter[] = (meta.format.chapters ?? []).map((c, i) => ({ title: c.title || `Chapter ${i + 1}`, start: c.start / (c.timeScale ?? 1) })).filter(c => Number.isFinite(c.start) && c.start >= 0).sort((a,b) => a.start-b.start);
      const picture = meta.common.picture?.[0];
      const cover = picture ? { mime: picture.format, data: picture.data.slice().buffer } : undefined;
      const authorTag = Object.values(meta.native).flat().find(tag =>
        /^(?:©aut|(?:.*[:.])?author)$/i.test(tag.id) && typeof tag.value === 'string' && tag.value.trim()
      )?.value;
      const author = typeof authorTag === 'string' ? authorTag.trim().slice(0, 500) : undefined;
      self.postMessage({ type: 'metadata', author, title: meta.common.title || file.name, duration: meta.format.duration || 0, chapters, codec: meta.format.codec || 'Unknown', container: meta.format.container || 'Unknown', cover });
    } else {
      stage('container');
      input = new Input({ source: new BlobSource(file), formats: [MP4] });
      const track = await input.getPrimaryAudioTrack();
      if (!track) throw Error('No audio track found in this MPEG-4 file.');
      stage('decoder-check', { codec: await track.getCodec() });
      if (!(await track.canDecode())) throw Error('This browser cannot decode this audio track for analysis. Ordinary playback may still work.');
      stage('decoding', { codec: await track.getCodec(), canDecode: true });
      const decoder = new AudioSampleSink(track), detector = new QuietDetector(data.customProfile);
      const from = Math.max(0, Number(data.from) || 0);
      // Re-read a short overlap; parent merges only intervals ending before this point.
      const start = Math.max(0, from - 2);
      const duration = await track.getDurationFromMetadata();
      let until = start, last = performance.now(), count = 0;
      const send = (done: boolean) => {
        const delta = {} as Maps;
        for (const key of Object.keys(detector.maps) as (keyof Maps)[]) { delta[key] = detector.maps[key]; detector.maps[key] = []; }
        const custom = detector.custom.splice(0);
        self.postMessage({ type: 'analysis', maps: delta, custom, until: done ? until : detector.checkpointTime(), progress: until, complete: done, duration, start });
      };
      for await (const sample of decoder.samples(start)) {
        try {
          if (sample.numberOfChannels > 8 || sample.numberOfFrames > 1_000_000) throw Error('Unexpected audio frame size; analysis stopped safely.');
          const channels = Array.from({ length: sample.numberOfChannels }, (_, planeIndex) => {
            const a = new Float32Array(sample.numberOfFrames); sample.copyTo(a, { planeIndex, format: 'f32-planar' }); return a;
          });
          detector.push(channels, sample.sampleRate, sample.timestamp);
          until = Math.max(until, sample.timestamp + sample.duration);
        } finally { sample.close(); }
        if (performance.now() - last > 1500) { send(false); last = performance.now(); }
        if (++count % 150 === 0) await new Promise(r => setTimeout(r, 0));
      }
      if (count === 0) throw Error('Decoder produced no audio samples. Analysis is incomplete.');
      detector.flush(); send(true);
    }
  } catch (e) { self.postMessage({ type: 'error', phase, message: e instanceof Error ? e.message : String(e) }); }
  finally { input?.dispose(); running = false; }
};
