import type { Maps, QuietProfile, Strength, Interval } from './analysis';
export interface Chapter { title: string; start: number }
export interface Bookmark { id: string; position: number; chapter?: string; note: string; created: number }
export interface Book {
  analysisVersion?: number;
  analysisError?: string;
  id: string; title: string; author?: string; filename: string; size: number; duration: number;
  chapters: Chapter[]; maps: Maps; analyzedUntil: number; complete: boolean;
  position: number; strength: Strength; rate: number; updated: number; codec?: string; container?: string;
  addedAt?: number;
  lastPlayedAt?: number;
  customProfile?: QuietProfile; customMap?: Interval[]; customAnalysisKey?: string;
  bookmarks?: Bookmark[];
  cover?: { mime: string; data: string };
}
export interface DiagnosticEvent { at: number; type: string; hidden: boolean; position: number; detail?: unknown }
export interface Session {
  id: string; started: number; ended?: number; source: 'synthetic' | 'book';
  events: DiagnosticEvent[]; dropped: number; skipped: number; hiddenSkips: number;
  gaps: number; largestGap: number; verdict: 'pending' | 'heard-working' | 'heard-failure';
  notes: string; environment: Record<string, unknown>;
}
