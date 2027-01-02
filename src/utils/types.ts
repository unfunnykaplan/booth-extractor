export type TrackKind = 'subtitle' | 'audio' | 'video';

export type TrackFormat =
  | 'vtt'
  | 'srt'
  | 'ttml'
  | 'json'
  | 'm3u8'
  | 'mpd'
  | 'mp4'
  | 'm4a'
  | 'aac'
  | 'mp3'
  | 'webm'
  | 'ogg'
  | 'unknown';

export type TrackSource = 'webRequest' | 'dom' | 'hls-master' | 'dash-manifest';

export type PageSourceKind =
  | 'un-web-tv'
  | 'eu-parliament'
  | 'eu-commission'
  | 'eu-council'
  | 'generic';

export interface DetectedTrack {
  id: string;
  url: string;
  kind: TrackKind;
  format: TrackFormat;
  label: string;
  language?: string;
  /** Short 1-line sample of spoken subtitle text for dropdown disambiguation */
  preview?: string;
  /** Multi-line preview (first 2-3 cues) shown under the selected dropdown */
  previewFull?: string;
  source: TrackSource;
  parentUrl?: string;
  isHlsMaster?: boolean;
  isDashManifest?: boolean;
  /** Ordered segment URLs (init + media) for DASH SegmentTemplate audio tracks */
  dashSegmentUrls?: string[];
  detectedAt: number;
}

export interface PageMetadata {
  title: string;
  pageUrl: string;
  source: PageSourceKind;
  meetingInfo?: string;
}

export interface TabCaptureState {
  tabId: number;
  pageUrl: string;
  tracks: DetectedTrack[];
  updatedAt: number;
}

export interface BoothPayload {
  version: 1;
  source: PageSourceKind;
  title: string;
  pageUrl: string;
  capturedAt: string;
  originalSrt: string;
  interpretationSrt: string;
  aiSubtitles?: boolean;
  interpretationAudioUrl: string | null;
  originalMediaUrl: string | null;
  sourceLang?: string;
  targetLang?: string;
  shareToCommunity?: boolean;
  contributor?: string;
  category?: 'speech' | 'qa';
}

export type RuntimeMessage =
  | { type: 'GET_TAB_TRACKS'; tabId: number }
  | { type: 'CLEAR_TAB_TRACKS'; tabId: number }
  | { type: 'MERGE_TRACKS'; tabId: number; tracks: DetectedTrack[] }
  | { type: 'SEND_TO_BOOTH'; payload: BoothPayload; targetPath?: '/booth' | '/booth-dev' }
  | { type: 'SCAN_DOM_MEDIA' }
  | { type: 'FETCH_SUBTITLE_SAMPLE'; url: string; maxBytes?: number }
  | { type: 'DELIVER_BOOTH_PAYLOAD'; payload: BoothPayload };

export interface SendToBoothResponse {
  ok: boolean;
  mode?: 'existing-tab' | 'new-tab';
  tabId?: number;
  error?: string;
}
