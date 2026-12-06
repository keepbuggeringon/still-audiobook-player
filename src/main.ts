import './style.css';
import { icon, setupViews } from './views';
import { diagnosticSource, emptyMaps, skipTarget, customSkipTarget, defaultCustomProfile, type Strength, type Maps, type QuietProfile } from './analysis';
import { all, put, fingerprint, clearRecords, deleteBook, saveImportedBook, storedAudio, storedAudioIds } from './db';
import { checkAudioFile } from './imports';
import { confirmedSeek } from './seek-result';
import { chapterWindow } from './chapter';
import type { Book, Session, Bookmark } from './types';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const audio = $<HTMLAudioElement>('audio'), strength = $<HTMLSelectElement>('strength'), speed = $<HTMLSelectElement>('speed'), seekStep = $<HTMLSelectElement>('seek-step'), theme = $<HTMLSelectElement>('theme');
const seek = $<HTMLInputElement>('seek');
const customControls = $('custom-controls');
const bookmarksPanel = $('bookmarks-panel');
$('add-book').onclick = () => $<HTMLInputElement>('file').click();
let scrubbing = false;
let displayedChapterStart = 0;
let current: Book | null = null, file: File | null = null, sourceUrl = '', synthetic = false;
let worker: Worker | null = null, runId = 0, busy = false, books: Book[] = [], session: Session | null = null;
let lastTick = 0, lastSaved = 0, lastSessionSaved = 0, seekingBySkip = false, skipRequestAt = 0;
let generation = 0, sourceReady = false, playbackStarted = false;
const VERSION = '0.6.0';
const sessionFiles = new Map<string, File>();
let stage = 'Choose a book', decoder = 'untested';
let requested = 0, completed = 0, missed = 0;
let pending: { from: number; target: number } | null = null;
const history: string[] = [];
function trace(kind: string, detail?: unknown) {
  history.push([new Date().toLocaleTimeString(), kind, detail && JSON.stringify(detail)].filter(Boolean).join(' '));
  if (history.length > 20) history.shift();
  $('diagnostic-events').textContent = history.join('\n');
  $('seek-diagnostics').textContent = `Quiet skips: ${requested} requested · ${completed} confirmed · ${missed} failed`;
  event(kind, detail);
}
function workerError(e: ErrorEvent) {
  return [e.message || 'Browser could not start the analysis worker', e.filename && `${e.filename.split('/').pop()}:${e.lineno}`].filter(Boolean).join(' · ');
}
function analysisFailed(phase: string, message: string) {
  if (!current) return;
  current.analysisError = `${phase} failed: ${message}`;
  stopWorker();
  trace('analysis-error', {phase, message});
  void saveBook();
  fail(current.analysisError);
}
let seekSeconds = Number(localStorage.getItem('still-seek-seconds') || 30);
if (![...seekStep.options].some(option => Number(option.value) === seekSeconds)) seekSeconds = 30;
const savedTheme = localStorage.getItem('still-theme');
seekStep.value = String(seekSeconds);
theme.value = [...theme.options].some(option => option.value === savedTheme) ? savedTheme! : 'system';
const systemDark = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = theme.value === 'dark' || (theme.value === 'system' && systemDark.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#101010' : '#ffffff');
}
systemDark.addEventListener('change', applyTheme);
applyTheme();
const choiceControls = [speed, strength, seekStep, theme];
for (const select of choiceControls) {
  const group = $(`${select.id}-choices`);
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', select.labels?.[0]?.firstChild?.textContent?.trim() || select.id);
  for (const option of select.options) {
    const button = document.createElement('button');
    button.className = 'row choice';
    button.dataset.value = option.value;
    button.textContent = option.text;
    button.insertAdjacentHTML('beforeend', icon('check'));
    button.onclick = () => {
      if (select.value === option.value) return;
      select.value = option.value;
      select.dispatchEvent(new Event('change'));
    };
    group.append(button);
  }
}
function renderChoices() {
  for (const select of choiceControls) {
    for (const button of $(`${select.id}-choices`).querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.value === select.value));
    }
  }
  const playbackRate = current?.rate ?? audio.playbackRate;
  const rate = `${playbackRate}×`;
  $<HTMLInputElement>('custom-speed').defaultValue = String(playbackRate);
  const customSpeed = $('custom-speed-value');
  customSpeed.hidden = speed.value !== '';
  customSpeed.textContent = rate;
  if (customSpeed.hidden) $('custom-speed-link').removeAttribute('aria-current');
  else $('custom-speed-link').setAttribute('aria-current', 'true');
  $('player-speed').textContent = rate;
  $('player-speed').setAttribute('aria-label', `Playback speed, ${rate}`);
  const preset = strength.selectedOptions[0]?.text || '';
  $('preset-value').textContent = preset;
  $('player-quiet').setAttribute('aria-label', `Skip silence, ${preset}`);
  $('seek-value').textContent = `${seekSeconds} seconds`;
  $('theme-value').textContent = theme.selectedOptions[0]?.text || '';
  for (const [id, label] of [['back', 'Rewind'], ['forward', 'Forward']]) {
    $(`${id}-seconds`).textContent = String(seekSeconds);
    $(id).setAttribute('aria-label', `${label} ${seekSeconds} seconds`);
  }
}
const time = (n: number) => { n = Math.max(0, Math.floor(n || 0)); return n >= 3600 ? `${Math.floor(n/3600)}:${String(Math.floor(n%3600/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}` : `${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`; };
const sensitivityDb = (value: number) => [-50, -46, -43, -40, -36][Math.max(0, Math.min(4, Math.round(value) - 1))];
const profileKey = (profile: QuietProfile) => `${profile.db}:${profile.minimum.toFixed(2)}:${profile.padding.toFixed(2)}`;
function ensureCustomProfile(book: Book) { book.customProfile ??= { ...defaultCustomProfile }; book.customMap ??= []; return book.customProfile; }
function customProfileFromControls(): QuietProfile {
  return { db: sensitivityDb(Number($<HTMLInputElement>('custom-sensitivity').value)), minimum: Number($<HTMLInputElement>('custom-minimum').value), padding: Number($<HTMLInputElement>('custom-padding').value) };
}
function renderRangeFill(input: HTMLInputElement) {
  input.style.setProperty('--fill', `${100 * (Number(input.value) - Number(input.min)) / (Number(input.max) - Number(input.min))}%`);
}
function renderCustomControls() {
  const visible = !!current && strength.value === 'custom';
  customControls.hidden = !visible;
  const reanalyse = $<HTMLButtonElement>('custom-reanalyse');
  reanalyse.hidden = !visible || !current || !file || !!worker;
  if (!current) return;
  const profile = ensureCustomProfile(current);
  const sensitivity = Math.max(1, [-50, -46, -43, -40, -36].indexOf(profile.db) + 1);
  $<HTMLInputElement>('custom-sensitivity').value = String(sensitivity);
  $<HTMLInputElement>('custom-minimum').value = String(profile.minimum);
  $<HTMLInputElement>('custom-padding').value = String(profile.padding);
  for (const [id, value] of [
    ['custom-sensitivity', String(sensitivity)],
    ['custom-minimum', `${profile.minimum.toFixed(1)} s`],
    ['custom-padding', `${profile.padding.toFixed(2)} s`],
  ]) {
    const slider = $<HTMLInputElement>(id);
    $(`${id}-value`).textContent = value;
    slider.setAttribute('aria-valuetext', value);
    renderRangeFill(slider);
  }
  $('custom-status').textContent = current.customAnalysisKey === profileKey(profile) ? '' : 'Changes need local re-analysis.';
  reanalyse.hidden = !visible || !file || !!worker || current.customAnalysisKey === profileKey(profile);
}
function renderBookmarks() {
  bookmarksPanel.hidden = !current;
  $('bookmark-no-book').hidden = !!current;
  const list = $<HTMLUListElement>('bookmarks-list');
  list.replaceChildren();
  if (!current) return;
  const bookmarks = (current.bookmarks || []).slice().sort((a, b) => a.position - b.position);
  $('bookmark-empty').hidden = bookmarks.length > 0;
  for (const bookmark of bookmarks) {
    const li = document.createElement('li'); li.className = 'bookmark-item';
    const jumpButton = document.createElement('button'); jumpButton.className = 'bookmark-jump'; jumpButton.textContent = `${time(bookmark.position)} · ${bookmark.chapter || 'Bookmark'}`; jumpButton.onclick = () => jump(bookmark.position);
    const note = document.createElement('span'); note.className = 'bookmark-note'; note.textContent = bookmark.note;
    const remove = document.createElement('button'); remove.className = 'bookmark-remove'; remove.innerHTML = icon('trash'); remove.setAttribute('aria-label', 'Delete bookmark'); remove.onclick = () => { current!.bookmarks = (current!.bookmarks || []).filter(item => item.id !== bookmark.id); void saveBook(); renderBookmarks(); };
    li.append(jumpButton, note, remove); list.append(li);
  }
}
function validIntervals(value: unknown): [number, number][] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is [number, number] => Array.isArray(item) && item.length === 2 && Number.isFinite(item[0]) && Number.isFinite(item[1]) && item[0] >= 0 && item[1] > item[0]).map(item => [item[0], item[1]]);
}
function validBookDate(value: unknown): number | undefined {
  if (typeof value === 'number' && value > 0 && Number.isFinite(new Date(value).getTime())) return value;
}
function formatBookDate(value?: number) {
  const timestamp = validBookDate(value);
  return timestamp === undefined ? 'Not recorded' : new Date(timestamp).toLocaleDateString(undefined, { dateStyle: 'medium' });
}
function normaliseBackupBook(value: unknown): Book | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Partial<Book>;
  if (typeof input.id !== 'string' || typeof input.filename !== 'string') return null;
  const duration = Number.isFinite(input.duration) ? Math.max(0, Number(input.duration)) : 0;
  const maps = emptyMaps();
  for (const key of Object.keys(maps) as (keyof Maps)[]) maps[key] = validIntervals(input.maps?.[key]);
  const chapters = Array.isArray(input.chapters) ? input.chapters.filter(ch => ch && typeof ch.title === 'string' && Number.isFinite(ch.start) && ch.start >= 0).map(ch => ({ title: ch.title.slice(0, 500), start: Number(ch.start) })).sort((a, b) => a.start - b.start) : [];
  const bookmarks = Array.isArray(input.bookmarks) ? input.bookmarks.filter(mark => mark && typeof mark.id === 'string' && Number.isFinite(mark.position)).map(mark => ({ id: mark.id, position: Math.max(0, Math.min(duration, Number(mark.position))), chapter: typeof mark.chapter === 'string' ? mark.chapter.slice(0, 500) : undefined, note: typeof mark.note === 'string' ? mark.note.slice(0, 200) : '', created: Number.isFinite(mark.created) ? Number(mark.created) : Date.now() })) : [];
  const customProfile = input.customProfile && Number.isFinite(input.customProfile.db) && Number.isFinite(input.customProfile.minimum) && Number.isFinite(input.customProfile.padding) ? { db: Number(input.customProfile.db), minimum: Math.max(.1, Number(input.customProfile.minimum)), padding: Math.max(0, Number(input.customProfile.padding)) } : { ...defaultCustomProfile };
  const strength: Strength = ['off', 'conservative', 'balanced', 'strong', 'custom'].includes(input.strength as string) ? input.strength as Strength : 'conservative';
  return { id: input.id, addedAt: validBookDate(input.addedAt), lastPlayedAt: validBookDate(input.lastPlayedAt), author: typeof input.author === 'string' ? input.author.slice(0, 500) : undefined, analysisVersion: Number.isInteger(input.analysisVersion) ? input.analysisVersion : undefined, analysisError: typeof input.analysisError === 'string' ? input.analysisError.slice(0, 2000) : undefined, title: typeof input.title === 'string' ? input.title.slice(0, 500) : input.filename, filename: input.filename.slice(0, 500), size: Number.isFinite(input.size) ? Math.max(0, Number(input.size)) : 0, duration, chapters, maps, analyzedUntil: Math.max(0, Number(input.analyzedUntil) || 0), complete: input.complete === true, position: Math.max(0, Math.min(duration || Number.MAX_SAFE_INTEGER, Number(input.position) || 0)), strength, rate: Number.isFinite(input.rate) && Number(input.rate) > 0 ? Math.min(4, Math.max(.25, Number(input.rate))) : 1, updated: Number.isFinite(input.updated) ? Number(input.updated) : Date.now(), codec: typeof input.codec === 'string' ? input.codec.slice(0, 100) : undefined, container: typeof input.container === 'string' ? input.container.slice(0, 100) : undefined, customProfile, customMap: validIntervals(input.customMap), customAnalysisKey: typeof input.customAnalysisKey === 'string' ? input.customAnalysisKey.slice(0, 100) : undefined, bookmarks, cover: input.cover && typeof input.cover.mime === 'string' && typeof input.cover.data === 'string' ? { mime: input.cover.mime.slice(0, 100), data: input.cover.data } : undefined };
}
function backupStatus(message: string) { $('backup-status').textContent = message; }
function say(message: string, persistent = false) { $('message').textContent = persistent ? message : ''; }
function fail(e: unknown) { say(e instanceof Error ? e.message : String(e), true); }
function env() { return { version: VERSION, userAgent: navigator.userAgent, secureContext: isSecureContext, audioDecoder: 'AudioDecoder' in globalThis, mediaSession: 'mediaSession' in navigator, serviceWorker: 'serviceWorker' in navigator, standalone: matchMedia('(display-mode: standalone)').matches, language: navigator.language }; }
function event(type: string, detail?: unknown) {
  if (!session || session.ended) return;
  if (session.events.length >= 5000) { session.events.shift(); session.dropped++; }
  session.events.push({ at: Date.now(), type, hidden: document.hidden, position: audio.currentTime || 0, detail });
}
async function saveSession() { if (session) await put('sessions', session).catch(fail); }
async function saveBook() { if (current && !synthetic) { current.updated = Date.now(); await put('books', current).catch(fail); } }
function removeCheckpoint(id: string) {
  try { localStorage.removeItem(`still-position-${id}`); }
  catch { /* IndexedDB remains the primary progress store. */ }
}
function recordProgress() {
  if (!current || !sourceReady) return;
  current.position = audio.currentTime || 0; current.rate = audio.playbackRate; current.strength = strength.value as Strength;
  if (!synthetic) {
    try {
      localStorage.setItem('still-last-book', current.id);
      localStorage.setItem(`still-position-${current.id}`, JSON.stringify({ position: current.position, rate: current.rate, strength: current.strength }));
    } catch { /* IndexedDB remains the primary progress store. */ }
  }
  void saveBook();
}
function renderAnalysis(progress = current?.analyzedUntil || 0) {
  if (!current) return;
  const fraction = current.duration > 0 ? Math.min(1, progress / current.duration) : 0;
  $<HTMLProgressElement>('analysis-progress').value = current.complete ? 1 : fraction;
  $('analysis-percent').textContent = current.complete ? 'Ready' : `${Math.round(fraction*100)}%`;
  const profile = ensureCustomProfile(current);
  const count = strength.value === 'custom' ? (current.customMap?.length || 0) : current.maps[strength.value === 'off' ? 'conservative' : strength.value as keyof Maps].length;
  $('analysis-status').textContent = synthetic ? 'Known pauses in generated test audio.' : `${count.toLocaleString()} quiet intervals · ${time(progress)} analysed. ${current.complete ? 'Ready for playback.' : 'Complete analysis to enable quiet skipping.'}`;
  if (!synthetic && current.complete && current.analysisVersion !== 4) {
    $('analysis-status').textContent += ' Update pause analysis for the revised Strong level. Balanced is used for Strong until then.';
  }
  $<HTMLButtonElement>('analyse').disabled = synthetic || !!worker || !file || (current.complete && current.analysisVersion === 4 && !current.analysisError && !(strength.value === 'custom' && current.customAnalysisKey !== profileKey(profile)));
  $('analyse').textContent = current.analysisVersion !== 4 && current.analyzedUntil > 0 ? 'Update pause analysis' : current.analyzedUntil > 0 && !current.complete ? 'Resume analysis' : 'Analyse book';
  $('cancel').hidden = !worker;
  strength.disabled = false;
  const needsUpdate = !synthetic && ((strength.value === 'strong' && current.analysisVersion !== 4) || (strength.value === 'custom' && current.customAnalysisKey !== profileKey(profile)));
  $('quiet-status').textContent = strength.value === 'off' ? '' : current.analysisError ? `Quiet skipping needs attention. ${current.analysisError}` : !current.complete ? worker ? `Preparing quiet skipping · ${Math.round(fraction * 100)}%` : 'Prepare this book to enable quiet skipping.' : needsUpdate ? strength.value === 'custom' ? 'Update analysis to apply the custom settings.' : 'Update analysis to apply Strong.' : '';
  $('prepare-quiet').hidden = strength.value === 'off' || (!!current.complete && !current.analysisError && !needsUpdate) || !!worker || !file;
  renderAnalysisPlacement();
  if (current.analysisError) $('analysis-percent').textContent = 'Failed';
  $('diagnostic-status').textContent = current.analysisError || (current.complete ? 'Analysis complete' : stage);
  $('file-diagnostics').textContent = `Container: ${current.container || 'unknown'} · Codec: ${current.codec || 'unknown'} · Duration: ${time(current.duration)} · Chapters: ${current.chapters.length} · Worker decoder: ${decoder}`;
  renderCustomControls();
}
function renderBook() {
  if (!current) return;
  ensureCustomProfile(current);
  $('player-title').textContent = current.title;
  strength.value = current.strength; speed.value = String(current.rate); seekStep.value = String(seekSeconds);
  $('player-author').textContent = current.author || '';
  $('player-author').hidden = !current.author;
  $('chapters-book').textContent = current.title;
  renderChoices();
  $<HTMLButtonElement>('prev-chapter').disabled = current.chapters.length === 0; $<HTMLButtonElement>('next-chapter').disabled = current.chapters.length < 2;
  const list = $('chapters'); list.replaceChildren();
  for (const ch of current.chapters) {
    const li = document.createElement('li'), b = document.createElement('button'), title = document.createElement('span'), stamp = document.createElement('time');
    title.textContent = ch.title; stamp.textContent = time(ch.start); b.append(title, stamp);
    b.className = 'row chapter-choice';
    b.dataset.start = String(ch.start);
    b.insertAdjacentHTML('beforeend', icon('player'));
    b.onclick = () => { jump(ch.start); routes.back(); }; li.append(b); list.append(li);
  }
  if (!current.chapters.length) { const li = document.createElement('li'); li.textContent = synthetic ? 'No chapters in the generated test.' : 'No embedded chapters found. Record this as a compatibility issue if the source has chapters.'; list.append(li); }
  renderAnalysis();
  renderTiming();
  renderBookmarks();
}
function renderMetrics() {
  $('skips').textContent = String(session?.skipped || 0); $('hidden-skips').textContent = String(session?.hiddenSkips || 0);
  $('gap').textContent = session?.largestGap ? `${session.largestGap.toFixed(1)}s` : '—';
  if (session) $('session-status').textContent = `${session.ended ? 'Stopped' : 'Recording'} · ${time(((session.ended || Date.now()) - session.started)/1000)} elapsed · ${session.source === 'synthetic' ? 'tone test' : 'book test'}. Device result requires your listening check.`;
}
async function renderLibrary() {
  books = (await all<Book>('books')).sort((a,b) => b.updated-a.updated);
  const audioIds = await storedAudioIds();
  const ul = $('library'); ul.replaceChildren();
  for (const b of books) {
    const li = document.createElement('li');
    const row = document.createElement('div'); row.className = 'book-row';
    const button = document.createElement('button'); button.className = 'book-open';
    const available = audioIds.has(b.id) || sessionFiles.has(b.id);
    if (b.cover) { const image = document.createElement('img'); image.src = `data:${b.cover.mime};base64,${b.cover.data}`; image.alt = ''; image.className = 'book-cover'; button.append(image); }
    if (!b.cover) {
      const fallback = document.createElement('span');
      fallback.className = 'book-cover cover-fallback';
      fallback.innerHTML = icon('book');
      button.append(fallback);
    }
    const copy = document.createElement('span'); copy.className = 'book-copy';
    const title = document.createElement('span'); title.textContent = b.title; title.className = 'book-title';
    const remaining = document.createElement('span'); remaining.className = 'book-remaining';
    const remainingSeconds = Math.max(0, (b.duration || 0) - (b.position || 0));
    remaining.textContent = remainingSeconds > 0 ? `${time(remainingSeconds / (b.rate || 1))} left` : 'Finished';
    copy.append(title, remaining); button.append(copy);
    button.onclick = () => {
      if (!available) {
        say(`Choose ${b.filename} once to save it for future listening.`, true);
        $<HTMLInputElement>('file').click();
      } else void openLibraryBook(b).catch(fail);
    };
    const menu = document.createElement('details'); menu.className = 'book-menu';
    const summary = document.createElement('summary'); summary.innerHTML = icon('more'); summary.setAttribute('aria-label', `Actions for ${b.title}`); menu.append(summary);
    const actions = document.createElement('div'); actions.className = 'book-actions';
    const reset = document.createElement('button'); reset.textContent = 'Reset position'; reset.onclick = async () => {
      try {
        if (current?.id === b.id) {
          current.position = 0;
          if (sourceReady) jump(0);
          else await saveBook();
        } else {
          const saved = (await all<Book>('books')).find(book => book.id === b.id);
          if (!saved) return;
          await put('books', { ...saved, position: 0 });
        }
        removeCheckpoint(b.id);
        await renderLibrary();
      } catch (error) { fail(error); }
    };
    const remove = document.createElement('button');
    remove.textContent = 'Remove from library';
    remove.onclick = async () => {
      if (!confirm(`Remove “${b.title}” and its local audio from Still?`)) return;
      try {
        if (current?.id === b.id) {
          generation++;
          endSession('book-removed');
          stopWorker();
          sourceReady = false;
          scrubbing = false;
          current = null;
          file = null;
          audio.pause();
          audio.removeAttribute('src');
          if (sourceUrl) URL.revokeObjectURL(sourceUrl);
          sourceUrl = '';
          audio.load();
          if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
          for (const id of ['play', 'back', 'forward', 'prev-chapter', 'next-chapter', 'start-test', 'analyse']) {
            $<HTMLButtonElement>(id).disabled = true;
          }
          for (const id of ['player-title', 'player-author', 'chapters-book', 'quiet-status']) $(id).textContent = '';
          $('chapters').replaceChildren(Object.assign(document.createElement('li'), { textContent: 'No book selected' }));
          $('prepare-quiet').hidden = true;
          $('analysis-percent').textContent = 'Not started';
          $<HTMLProgressElement>('analysis-progress').value = 0;
          strength.value = 'conservative';
          speed.value = '1';
          audio.playbackRate = 1;
          renderChoices();
          renderTiming();
          renderBookmarks();
          renderCustomControls();
        }
        await deleteBook(b.id);
        sessionFiles.delete(b.id);
        removeCheckpoint(b.id);
        if (localStorage.getItem('still-last-book') === b.id) localStorage.removeItem('still-last-book');
        await renderLibrary();
      } catch (error) { fail(error); }
    };
    const details = document.createElement('button');
    details.textContent = 'Details';
    details.onclick = () => {
      const book = current?.id === b.id ? current : b;
      alert([
        book.title,
        book.filename,
        `${time(book.duration)} · ${book.chapters.length} chapters`,
        `Date added: ${formatBookDate(book.addedAt)}`,
        `Last played: ${formatBookDate(book.lastPlayedAt)}`,
      ].join('\n'));
    };
    const share = document.createElement('button'); share.textContent = 'Share'; share.disabled = true; share.title = 'Sharing is planned for a future release';
    actions.append(reset, remove, details, share); menu.append(actions); row.append(button, menu); li.append(row);
    ul.append(li);
  }
  if (!books.length) ul.append(Object.assign(document.createElement('li'), { className: 'muted', textContent: 'No audiobooks yet.' }));
  const savedBytes = books.filter(book => audioIds.has(book.id)).reduce((sum, book) => sum + book.size, 0);
  $('storage').textContent = savedBytes >= 1e9 ? `${(savedBytes / 1e9).toFixed(2)} GB` : `${(savedBytes / 1e6).toFixed(1)} MB`;
  $('about-storage').textContent = `${audioIds.size} ${audioIds.size === 1 ? 'book' : 'books'} stored on this device`;
  $('library-count').hidden = books.length === 0;
  $('library-count').textContent = `${books.length} ${books.length === 1 ? 'audiobook' : 'audiobooks'}`;
}
async function openLibraryBook(book: Book, showPlayer = true) {
  if (busy) return;
  const blob = sessionFiles.get(book.id) || await storedAudio(book.id);
  if (!blob) {
    say(`Choose ${book.filename} once to save it for future listening.`, true);
    $<HTMLInputElement>('file').click();
    return;
  }
  await loadFile(new File([blob], book.filename, { type: blob.type || 'audio/mp4' }), false, showPlayer);
}
function stopWorker() { runId++; worker?.terminate(); worker = null; renderAnalysis(); }
function endSession(reason = 'user') {
  if (session && !session.ended) { event('session-end', { reason }); session.ended = Date.now(); void saveSession(); }
  $('stop-test').hidden = true; $('start-test').hidden = false; renderMetrics();
}
function setSource(blob: Blob) {
  scrubbing = false;
  playbackStarted = false;
  pending = null; requested = completed = missed = 0; history.length = 0;
  decoder = 'untested'; stage = 'Ready to analyse';
  trace('source-opened');
  sourceReady = false; audio.pause(); if (sourceUrl) URL.revokeObjectURL(sourceUrl); sourceUrl = URL.createObjectURL(blob);
  lastTick = 0; seekingBySkip = false; audio.src = sourceUrl; audio.loop = synthetic; audio.load();
  for (const id of ['play','back','forward','start-test']) $<HTMLButtonElement>(id).disabled = false;
  renderTiming();
}
async function loadFile(selected: File, importAudio = true, showPlayer = true) {
  if (busy) return;
  busy = true; const ownGeneration = ++generation;
  let storageWarning = '';
  try {
    const fileCheck = checkAudioFile(selected.name, selected.type);
    if (!fileCheck.ok) throw Error(fileCheck.message);
    if (selected.size > 2e9) throw Error('Still currently supports audiobook files up to approximately 2 GB. This file is larger.');
    if (!isSecureContext || !crypto.subtle) throw Error('Open the HTTPS test site. A plain HTTP network address cannot run the full offline/analysis test.');
    const id = await fingerprint(selected);
    if (ownGeneration !== generation) return;
    recordProgress(); endSession('source-changed'); stopWorker(); audio.pause();
    sourceReady = false;
    $<HTMLInputElement>('bookmark-note').value = '';
    const activeBook = current?.id === id ? current : undefined;
    file = selected; synthetic = false;
    const saved = activeBook || books.find(b => b.id === id);
    current = saved || { id, title: selected.name, filename: selected.name, size: selected.size, duration: 0, chapters: [], maps: emptyMaps(), analyzedUntil: 0, complete: false, position: 0, strength: 'conservative', rate: 1, updated: Date.now(), customProfile: { ...defaultCustomProfile }, customMap: [] };
    try {
      const progress = JSON.parse(localStorage.getItem(`still-position-${id}`) || 'null');
      if (progress && Number.isFinite(progress.position) && progress.position >= 0) current.position = progress.position;
    } catch { /* Use the IndexedDB position when a fast checkpoint is unavailable. */ }
    sessionFiles.set(id, selected);
    try { localStorage.setItem('still-last-book', id); } catch { /* Playback can continue with browser storage restricted. */ }
    renderBook(); setSource(selected);
    if (showPlayer) location.hash = '/player';
    if (importAudio) {
      storageWarning = 'Saving the book on this device. You can press Play while it saves.';
      const importedBook = current;
      void (async () => {
        const alreadyStored = importedBook.addedAt !== undefined || (await storedAudioIds()).has(id);
        const addedAt = alreadyStored ? importedBook.addedAt : Date.now();
        await saveImportedBook(id, selected, { ...importedBook, addedAt });
        if (addedAt !== undefined && importedBook.addedAt === undefined) {
          importedBook.addedAt = addedAt;
          await put('books', importedBook);
        }
        if (navigator.storage?.persist) void navigator.storage.persist().catch(() => false);
        await renderLibrary();
        if (ownGeneration === generation) {
          storageWarning = '';
          say('Book saved locally. Press Play to continue.');
        }
      })().catch(error => {
        if (ownGeneration !== generation) return;
        storageWarning = `The selected book can play, but could not be saved for reopening. ${error instanceof Error ? error.message : 'Check available device storage and try importing again.'}`;
        say(storageWarning, true);
      });
    } else {
      void saveBook();
      void renderLibrary().catch(fail);
    }
    if (storageWarning) say(storageWarning, true);
    if (!saved?.container || !saved.cover || saved.author === undefined) {
      const metaWorker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }); worker = metaWorker; renderAnalysis();
      metaWorker.onmessage = ({ data }) => {
        if (ownGeneration !== generation || !current || worker !== metaWorker) return;
        if (data.type === 'metadata') {
          if (!current.container) {
            current.title = data.title;
            current.codec = data.codec;
            current.container = data.container;
          }
          if (!current.chapters.length) current.chapters = data.chapters;
          current.author = data.author ?? current.author ?? '';
          if (data.cover) { const bytes = new Uint8Array(data.cover.data); let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte); current.cover = { mime: data.cover.mime, data: btoa(binary) }; }
          if (data.duration > 0) current.duration = data.duration;
          metaWorker.terminate(); worker = null; renderBook(); void saveBook().then(renderLibrary);
          say(storageWarning || `Book opened locally (${current.codec || 'MPEG-4 audio'}). Analyse it to enable quiet skipping.`, !!storageWarning);
        } else if (data.type === 'error') { stopWorker(); stage = 'Metadata inspection failed: ' + data.message; trace('metadata-error', data.message); renderAnalysis(); fail(stage); }
      };
      metaWorker.onerror = e => { if (worker === metaWorker) { stopWorker(); stage = 'Metadata inspection failed: ' + workerError(e); trace('metadata-error', workerError(e)); renderAnalysis(); fail(stage); } };
      metaWorker.postMessage({ type: 'inspect', file: selected });
    } else if (storageWarning) say(storageWarning, true);
  } catch (e) { fail(e); }
  finally { busy = false; }
}
$<HTMLInputElement>('file').onchange = e => { const el = e.currentTarget as HTMLInputElement; const f = el.files?.[0]; if (f) void loadFile(f); el.value = ''; };
$('demo').onclick = () => {
  if (busy) return;
  generation++; recordProgress(); endSession('source-changed'); stopWorker();
  const d = diagnosticSource(); synthetic = true; file = null;
  current = { id:'synthetic', title:'The screen-lock test', filename:'', size:d.blob.size, duration:d.seconds, chapters:[], maps:d.maps, analyzedUntil:d.seconds, complete:true, position:0, strength:'conservative', rate:1, updated:Date.now(), customProfile: { ...defaultCustomProfile }, customMap: [] };
  renderBook(); setSource(d.blob); say('Press Play and listen to the short pauses before starting a locked-screen session.');
};
$('analyse').onclick = () => {
  if (!file || !current || worker || synthetic) return;
  const customProfile = ensureCustomProfile(current);
  const customNeedsUpdate = strength.value === 'custom' && current.customAnalysisKey !== profileKey(customProfile);
  if (current.analysisVersion !== 4 || (current.analysisError && current.complete) || customNeedsUpdate) {
    current.maps = emptyMaps();
    current.customMap = [];
    current.customAnalysisKey = undefined;
    current.analyzedUntil = 0;
    current.complete = false;
    current.analysisVersion = 4;
  }
  const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }); worker = w; const run = ++runId, book = current;
  let first = true; const began = performance.now();
  delete book.analysisError; stage = 'Starting analysis worker'; trace('analysis-start');
  w.onmessage = ({ data }) => {
    if (run !== runId || current !== book) return;
    if (data.type === 'ready') { decoder = data.audioDecoder ? 'WebCodecs available' : 'WebCodecs unavailable'; renderAnalysis(); return; }
    if (data.type === 'stage') {
      stage = data.phase;
      if (data.codec) book.codec = data.codec;
      if (data.canDecode) decoder = 'supported';
      trace('analysis-stage', stage); renderAnalysis(); return;
    }
    if (data.type === 'error') { analysisFailed(data.phase || stage, data.message); return; }
    if (data.type !== 'analysis') return;
    for (const key of Object.keys(book.maps) as (keyof Maps)[]) {
      if (first) book.maps[key] = book.maps[key].filter(r => r[1] <= data.start);
      for (const interval of data.maps[key]) {
        const prev = book.maps[key].at(-1);
        if (prev && interval[0] <= prev[1] + .025) prev[1] = Math.max(prev[1], interval[1]);
        else book.maps[key].push(interval);
      }
    }
    for (const interval of (data.custom || []) as [number, number][]) {
      const previous = book.customMap?.at(-1);
      if (previous && interval[0] <= previous[1] + .025) previous[1] = Math.max(previous[1], interval[1]);
      else (book.customMap ??= []).push(interval);
    }
    first = false; book.analyzedUntil = Math.max(0, data.until); book.complete = data.complete;
    if (!book.duration && data.duration) book.duration = data.duration;
    if (data.complete) {
      book.customAnalysisKey = profileKey(customProfile);
      stopWorker();
      event('analysis-complete', { seconds: (performance.now() - began) / 1000 });
      say('Analysis complete. Start a book test session to check locked-screen skipping.');
      void saveBook().then(renderLibrary).catch(fail);
    } else {
      renderAnalysis(data.progress);
      void saveBook();
    }
  };
  w.onerror = e => { if (run === runId) analysisFailed(stage, workerError(e)); };
  w.onmessageerror = () => { if (run === runId) analysisFailed(stage, 'Unreadable response from decoder'); };
  w.postMessage({ type: 'analyse', file, from: book.analyzedUntil, customProfile }); renderAnalysis(); say('Analysing locally. Keep this app visible; you can stop and resume later.');
};
$('cancel').onclick = () => { stage = 'Analysis stopped'; stopWorker(); say('Analysis stopped. Completed checkpoints are saved.'); };
function jump(to: number) { if (!current || !Number.isFinite(audio.duration)) return; event('manual-seek', { to }); seekingBySkip = false; audio.currentTime = Math.max(0, Math.min(audio.duration, to)); recordProgress(); }
function chapterIndex() {
  if (!current?.chapters.length) return -1;
  let index = 0; for (let i = 0; i < current.chapters.length; i++) if (current.chapters[i].start <= audio.currentTime) index = i;
  return index;
}
function jumpChapter(direction: -1 | 1) {
  const index = chapterIndex(); if (index < 0 || !current) return;
  if (direction < 0) jump(current.chapters[index - 1]?.start ?? current.chapters[index].start);
  else if (current.chapters[index + 1]) jump(current.chapters[index + 1].start);
}
const rewind = () => jump(audio.currentTime - seekSeconds);
const forward = () => jump(audio.currentTime + seekSeconds);
$('back').onclick = rewind;
$('forward').onclick = forward;
$('prev-chapter').onclick = () => jumpChapter(-1); $('next-chapter').onclick = () => jumpChapter(1);
seek.oninput = () => {
  scrubbing = true;
  renderRangeFill(seek);
  seek.setAttribute('aria-valuetext', `${time(Number(seek.value))} into ${$('current-chapter').textContent}`);
};
seek.onchange = () => {
  const target = displayedChapterStart + Number(seek.value);
  scrubbing = false;
  jump(target);
};
seek.addEventListener('pointercancel', () => { scrubbing = false; renderTiming(); });
$('play').onclick = () => { if (audio.paused) void audio.play().catch(fail); else audio.pause(); };
function applyPlaybackRate(rate: number) {
  audio.playbackRate = rate;
  speed.value = String(rate);
  if (current) current.rate = audio.playbackRate;
  if (sourceReady) recordProgress();
  else void saveBook();
  renderChoices();
  renderTiming();
  event('speed', { value: audio.playbackRate });
}
speed.onchange = () => {
  try { applyPlaybackRate(Number(speed.value)); }
  catch (error) {
    speed.value = String(audio.playbackRate);
    renderChoices();
    fail(error);
  }
};
$<HTMLFormElement>('custom-speed-form').onsubmit = event => {
  event.preventDefault();
  const input = $<HTMLInputElement>('custom-speed');
  if (!input.reportValidity()) return;
  try {
    applyPlaybackRate(input.valueAsNumber);
    routes.back();
  } catch {
    $('custom-speed-error').textContent = 'This browser could not apply that playback speed.';
  }
};
strength.onchange = () => {
  if (current) current.strength = strength.value as Strength;
  if (sourceReady) recordProgress(); else void saveBook();
  renderChoices(); renderAnalysis(); event('strength', { value: strength.value });
  if (strength.value !== 'off' && file && current && (!current.complete || !!current.analysisError || (strength.value === 'strong' && current.analysisVersion !== 4) || (strength.value === 'custom' && current.customAnalysisKey !== profileKey(ensureCustomProfile(current)))) && !worker) $('analyse').click();
};
$('prepare-quiet').onclick = () => $('analyse').click();
for (const id of ['custom-sensitivity', 'custom-minimum', 'custom-padding']) {
  $<HTMLInputElement>(id).addEventListener('input', () => {
    if (!current) return;
    const profile = customProfileFromControls();
    current.customProfile = profile;
    current.customAnalysisKey = undefined;
    renderCustomControls();
    void saveBook();
    if (strength.value === 'custom' && file && !worker) renderAnalysis();
  });
}
$('custom-preview').onclick = () => {
  if (!current?.customMap?.length || current.customAnalysisKey !== profileKey(ensureCustomProfile(current))) {
    say('Analyse this book with Custom selected before previewing a pause.', true); return;
  }
  jump(current.customMap[0][0]); void audio.play().catch(fail); say('Previewing the first detected custom pause.');
};
$('add-bookmark').onclick = () => {
  if (!current || !sourceReady) return;
  const position = audio.currentTime || 0;
  const chapter = chapterWindow(current.chapters, position, current.duration)?.title;
  const note = $<HTMLInputElement>('bookmark-note').value.trim().slice(0, 200);
  const bookmark: Bookmark = { id: crypto.randomUUID(), position, chapter, note, created: Date.now() };
  current.bookmarks = [...(current.bookmarks || []), bookmark];
  $<HTMLInputElement>('bookmark-note').value = '';
  void saveBook(); renderBookmarks();
};
$('custom-reanalyse').onclick = () => {
  if (!current || !file || worker || strength.value !== 'custom') return;
  $('analyse').click();
};
$('backup-export').onclick = async () => {
  try {
    const books = await all<Book>('books');
    const payload = { format: 'still-library-backup', version: 1, created: new Date().toISOString(), includesAudio: false, books };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `still-library-backup-${new Date().toISOString().slice(0, 10)}.json`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    backupStatus(`${books.length} book${books.length === 1 ? '' : 's'} exported. Audio was not included.`);
  } catch (error) { backupStatus(error instanceof Error ? error.message : 'Backup export failed.'); }
};
$<HTMLInputElement>('backup-import').onchange = async event => {
  const input = event.currentTarget as HTMLInputElement; const selected = input.files?.[0]; input.value = '';
  if (!selected) return;
  try {
    if (selected.size > 10e6) throw Error('This backup is larger than 10 MB. Still backups contain metadata only.');
    const payload = JSON.parse(await selected.text()) as { format?: string; version?: number; books?: unknown };
    if (payload.format !== 'still-library-backup' || payload.version !== 1 || !Array.isArray(payload.books)) throw Error('This is not a Still library backup.');
    const imported = payload.books.map(normaliseBackupBook).filter((book): book is Book => !!book);
    if (!imported.length) throw Error('The backup did not contain valid book metadata.');
    const existing = await all<Book>('books');
    const overlap = imported.filter(book => existing.some(currentBook => currentBook.id === book.id)).length;
    if (overlap && !confirm(`Replace metadata for ${overlap} existing book${overlap === 1 ? '' : 's'}? Local audio files will not be changed.`)) return;
    for (const book of imported) {
      const previous = current?.id === book.id ? current : existing.find(item => item.id === book.id);
      book.addedAt = previous?.addedAt ?? book.addedAt;
      book.lastPlayedAt = Math.max(previous?.lastPlayedAt ?? 0, book.lastPlayedAt ?? 0) || undefined;
    }
    const replacement = current && imported.find(book => book.id === current?.id);
    if (replacement) {
      stopWorker();
      current = replacement;
      strength.value = replacement.strength;
      if (sourceReady) {
        audio.playbackRate = replacement.rate;
        audio.currentTime = Math.min(audio.duration, replacement.position);
      }
      renderBook();
    }
    for (const book of imported) {
      await put('books', book);
      removeCheckpoint(book.id);
    }
    await renderLibrary();
    backupStatus(`${imported.length} book${imported.length === 1 ? '' : 's'} restored. Re-select any book whose audio is not on this device.`);
  } catch (error) { backupStatus(error instanceof Error ? error.message : 'Backup import failed.'); }
};
seekStep.onchange = () => { seekSeconds = Number(seekStep.value); localStorage.setItem('still-seek-seconds', String(seekSeconds)); renderChoices(); event('seek-step', { value: seekSeconds }); };
theme.onchange = () => { localStorage.setItem('still-theme', theme.value); applyTheme(); renderChoices(); };
audio.onloadedmetadata = () => {
  if (!current) return;
  sourceReady = true;
  if (Number.isFinite(audio.duration)) current.duration = audio.duration;
  audio.playbackRate = current.rate; audio.preservesPitch = true;
  if (current.position > 0 && current.position < audio.duration) audio.currentTime = current.position;
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: current.title, artist: 'Still · local listening' });
  }
  renderAnalysis();
};
function renderTiming() {
  const position = audio.currentTime || 0;
  const duration = Number.isFinite(audio.duration) ? audio.duration : current?.duration || 0;
  const rate = audio.playbackRate || 1;
  $('book-left').textContent = current && duration > 0 ? `${time((duration - position) / rate)} left in book` : '—';
  $<HTMLButtonElement>('add-bookmark').disabled = !sourceReady;

  if (scrubbing) return;
  const chapter = chapterWindow(current?.chapters || [], position, duration);
  seek.disabled = !chapter || !sourceReady;
  $('bookmark-position').textContent = sourceReady ? time(position) : '—';
  $('bookmark-chapter').textContent = chapter?.title || '';
  if (!$('chapters').closest<HTMLElement>('[data-route]')!.hidden) {
    for (const row of $('chapters').querySelectorAll<HTMLButtonElement>('[data-start]')) {
      if (chapter && Number(row.dataset.start) === chapter.start) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    }
  }
  if (!chapter) {
    seek.max = '1'; seek.value = '0';
    seek.removeAttribute('aria-valuetext');
    seek.style.setProperty('--fill', '0%');
    $('current-chapter').textContent = current ? 'Chapter unavailable' : 'No book selected';
    $('elapsed').textContent = '—';
    $('chapter-left').textContent = '—';
    return;
  }
  displayedChapterStart = chapter.start;
  seek.max = String(chapter.end - chapter.start);
  seek.value = String(position - chapter.start);
  seek.setAttribute('aria-valuetext', `${time(position - chapter.start)} into ${chapter.title}`);
  $('current-chapter').textContent = chapter.title;
  $('elapsed').textContent = time(position - chapter.start);
  renderRangeFill(seek);
  $('chapter-left').textContent = time((chapter.end - position) / rate);
}
audio.addEventListener('loadedmetadata', renderTiming);
audio.addEventListener('timeupdate', renderTiming);
audio.addEventListener('seeked', renderTiming);
audio.addEventListener('ratechange', renderTiming);
function tick() {
  if (audio.paused || !current || audio.readyState < 2) return;
  const now = performance.now();
  if (lastTick && session && !session.ended) {
    const delta = (now - lastTick) / 1000; session.largestGap = Math.max(session.largestGap, delta);
    if (delta > 3) { session.gaps++; event('callback-gap', { seconds: delta }); }
  }
  lastTick = now;
  if (seekingBySkip && now - skipRequestAt > 5000) { missed++; trace('seek-timeout', pending); pending = null; seekingBySkip = false; }
  if (current.complete && !current.analysisError && !audio.seeking && !seekingBySkip) {
    const selectedStrength = strength.value === 'strong' && !synthetic && current.analysisVersion !== 4 ? 'balanced' : strength.value as Strength;
    const target = scrubbing ? null : selectedStrength === 'custom' ? current.customAnalysisKey === profileKey(ensureCustomProfile(current)) ? customSkipTarget(current.customMap || [], ensureCustomProfile(current), audio.currentTime) : null : skipTarget(current.maps, selectedStrength, audio.currentTime);
    if (target !== null && target < audio.duration) {
      requested++; pending = { from: audio.currentTime, target }; trace('skip-request', pending);
      if (session && !session.ended) { session.skipped++; if (document.hidden) session.hiddenSkips++; }
      seekingBySkip = true; skipRequestAt = now; audio.volume = 0; audio.currentTime = target;
    }
  }
  if (now - lastSaved > 1000) {
    lastSaved = now;
    recordProgress();
    if (!document.hidden && session) renderMetrics();
  }
  if (now - lastSessionSaved > 10000) { lastSessionSaved = now; void saveSession(); }
}
audio.ontimeupdate = tick;
window.setInterval(tick, 25);
audio.onseeked = () => {
  const skipped = seekingBySkip && !!pending;
  if (seekingBySkip && pending) {
    const ok = confirmedSeek(pending.from, pending.target, audio.currentTime);
    if (ok) completed++; else missed++;
    trace(ok ? 'skip-confirmed' : 'skip-missed', { ...pending, actual: audio.currentTime });
  } else event('seek-complete');
  if (skipped) { const started = performance.now(); const fade = () => { audio.volume = Math.min(1, (performance.now() - started) / 90); if (audio.volume < 1) requestAnimationFrame(fade); }; requestAnimationFrame(fade); }
  pending = null; seekingBySkip = false;
};
audio.onplay = () => { $('play').innerHTML = icon('pause'); $('play').setAttribute('aria-label', 'Pause'); lastTick = performance.now(); event('play'); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; };
audio.onpause = () => { playbackStarted = false; $('play').innerHTML = icon('play'); $('play').setAttribute('aria-label', 'Play'); lastTick = 0; recordProgress(); event('pause'); void saveSession(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; };
audio.onerror = () => { event('audio-error', { code: audio.error?.code }); fail(`Playback failed (media error ${audio.error?.code ?? 'unknown'}). This file/browser combination needs investigation.`); };
audio.addEventListener('playing', () => {
  if (!sourceReady || !current || synthetic || playbackStarted || audio.paused) return;
  playbackStarted = true;
  current.lastPlayedAt = Date.now();
  recordProgress();
});
audio.addEventListener('ended', () => { playbackStarted = false; });
for (const name of ['waiting','stalled','ended','ratechange','playing']) audio.addEventListener(name, () => event(name));
document.addEventListener('visibilitychange', () => { event('visibility'); recordProgress(); void saveSession(); });
window.addEventListener('pagehide', () => { event('pagehide'); recordProgress(); void saveSession(); });
if ('mediaSession' in navigator) {
  const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
    ['play', () => { event('remote-play'); void audio.play().catch(fail); }], ['pause', () => { event('remote-pause'); audio.pause(); }],
    ['seekbackward', rewind], ['seekforward', forward],
    ['seekto', d => { if (d.seekTime !== undefined) jump(d.seekTime); }],
    ['previoustrack', rewind], ['nexttrack', forward]
  ];
  for (const [action, fn] of actions) try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* Unsupported OS action. */ }
}
$('start-test').onclick = () => {
  if (!current) return;
  endSession('new-session');
  session = { id: crypto.randomUUID(), started: Date.now(), source: synthetic ? 'synthetic' : 'book', events: [], dropped: 0, skipped: 0, hiddenSkips: 0, gaps: 0, largestGap: 0, verdict:'pending', notes:'', environment:env() };
  $<HTMLSelectElement>('verdict').value = 'pending'; $<HTMLTextAreaElement>('notes').value = '';
  $('start-test').hidden = true; $('stop-test').hidden = false; lastTick = 0;
  event('session-start', { strength:strength.value, speed:audio.playbackRate, duration:current.duration, analyzedUntil:current.analyzedUntil, complete:current.complete });
  void saveSession(); renderMetrics(); void audio.play().catch(fail);
};
$('stop-test').onclick = () => { endSession(); audio.pause(); say('Session saved locally. Add your listening result, then download the report.'); };
for (const id of ['verdict','notes']) $(id).addEventListener('change', () => {
  if (!session) return;
  session.verdict = $<HTMLSelectElement>('verdict').value as Session['verdict']; session.notes = $<HTMLTextAreaElement>('notes').value.slice(0,4000); void saveSession();
});
$('export').onclick = async () => {
  if (session) { session.verdict = $<HTMLSelectElement>('verdict').value as Session['verdict']; session.notes = $<HTMLTextAreaElement>('notes').value.slice(0,4000); }
  await saveSession(); await renderLibrary();
  const sessions = await all<Session>('sessions');
  const report = { app:'Still phase 1', version:VERSION, exported:new Date().toISOString(), environment:env(), conclusion:'NOT AUTOMATICALLY VERIFIED. Skip requests and hidden state do not prove uninterrupted audible playback. Review human notes and phone tests.', books:books.map(b=>({ size:b.size, duration:b.duration, chapterCount:b.chapters.length, analyzedUntil:b.analyzedUntil, complete:b.complete, intervalCounts:Object.fromEntries(Object.entries(b.maps).map(([k,v])=>[k,v.length])) })), sessions };
  const url = URL.createObjectURL(new Blob([JSON.stringify(report,null,2)], { type:'application/json' }));
  const a = document.createElement('a'); a.href=url; a.download='still-phase1-report.json'; a.click(); setTimeout(()=>URL.revokeObjectURL(url),30000);
};
$('clear').onclick = async () => {
  if (!confirm('Remove all locally imported audio, saved analysis, progress, and test reports from Still? Your original files are unaffected.')) return;
  stopWorker(); audio.pause(); generation++; session = null; current = null; file = null;
  if (sourceUrl) URL.revokeObjectURL(sourceUrl); sourceUrl=''; audio.removeAttribute('src'); audio.load();
  await clearRecords();
  localStorage.removeItem('still-last-book');
  for (const key of Object.keys(localStorage)) if (key.startsWith('still-position-')) localStorage.removeItem(key);
  location.reload();
};
$('capabilities').textContent = `Secure page: ${isSecureContext ? 'yes' : 'no'} · Audio decoder: ${'AudioDecoder' in globalThis ? 'available' : 'unavailable'} · Media controls: ${'mediaSession' in navigator ? 'available' : 'unavailable'}. Capability presence does not certify background behavior.`;
$('decoder-test').onclick = async () => {
  try {
    const res = await fetch('./quiet-test.m4a');
    if (!res.ok) throw Error('Could not load the packaged AAC test');
    await loadFile(new File([await res.blob()], 'Still AAC test.m4b', { type: 'audio/mp4' }));
  } catch (error) { fail(error); }
};
const startupGeneration = generation;
function renderAnalysisPlacement() {
  const analysis = $('analysis-controls');
  const diagnostics = !document.querySelector<HTMLElement>('[data-route="settings/diagnostics"]')!.hidden;
  const destination = diagnostics ? $('diagnostic-analysis') : $('quiet-analysis');
  if (analysis.parentElement !== destination) destination.append(analysis);
  analysis.hidden = !diagnostics && (!current || (!!current.complete && current.analysisVersion === 4 && !current.analysisError && !worker));
}
const routes = setupViews(route => {
  if (route === 'player/speed/custom') {
    $<HTMLFormElement>('custom-speed-form').reset();
    $('custom-speed-error').textContent = '';
  }
  recordProgress();
  renderAnalysisPlacement();
  renderTiming();
  if (route === 'library') void renderLibrary().catch(fail);
});
renderChoices();
void renderLibrary().then(async () => {
  const lastId = localStorage.getItem('still-last-book');
  const last = books.find(book => book.id === lastId);
  if (last && !busy && generation === startupGeneration && (await storedAudioIds()).has(last.id)) {
    if (!busy && generation === startupGeneration) await openLibraryBook(last, false);
  }
}).catch(fail);
void all<Session>('sessions').then(sessions => {
  if (session) return;
  const last = sessions.sort((a,b)=>b.started-a.started)[0];
  if (last) { session=last; if (!session.ended) { session.ended=session.events.at(-1)?.at || session.started; session.notes += '\nPrevious session ended unexpectedly; duration is incomplete.'; void saveSession(); }
    $<HTMLSelectElement>('verdict').value=session.verdict; $<HTMLTextAreaElement>('notes').value=session.notes; renderMetrics(); }
}).catch(fail);
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('./sw.js').then(async registration => {
    await navigator.serviceWorker.ready;
    const ready = () => { $('offline').textContent = 'App cached'; };
    if (registration.active) ready(); else navigator.serviceWorker.addEventListener('controllerchange',ready,{once:true});
  }).catch(() => { $('offline').textContent = 'Offline setup failed'; say('Offline installation failed. Keep this result in your phone test notes.',true); });
} else $('offline').textContent = import.meta.env.DEV ? 'Development preview' : 'Offline unavailable';
