export type SectionId = 'slideshow' | 'banner' | 'end' | 'qr' | 'music' | 'voice' | 'ai';
export type SceneTransition = 'fade' | 'slide-left' | 'slide-right' | 'zoom' | 'none';

export interface Scene {
  id: string;
  startSec: number;
  endSec: number;
  imageUrl: string;
  label: string;
  transition?: SceneTransition;
}

export interface BannerTrack {
  enabled: boolean;
  companyName: string;
  address: string;
  phone: string;
  websiteUrl: string;
  logoUrl: string;
  accentColor: string;
}

export interface EndScreenTrack {
  enabled: boolean;
  companyName: string;
  address: string;
  phone: string;
  websiteUrl: string;
  logoUrl: string;
  accentColor: string;
  backgroundImageUrl?: string;
}

export interface QRCodeTrack {
  enabled: boolean;
  targetUrl: string;
}

export interface MusicTrack {
  enabled: boolean;
  category: string;
  trackName: string;
  volume: number;
  assetUrl?: string;
}

export interface VoiceTrack {
  enabled: boolean;
  voiceId: string;
  scriptText: string;
  ttsAssetUrl?: string;
}

export interface ProjectSpec {
  format: { width: number; height: number; fps: number; durationSec: number };
  scenes: Scene[];
  tracks: {
    bottomBanner: BannerTrack;
    endScreen: EndScreenTrack;
    qrCode: QRCodeTrack;
    music: MusicTrack;
    voice: VoiceTrack;
  };
}

export interface EditorUIState {
  selectedSection: SectionId;
  selectedSceneId: string;
  currentTimeSec: number;
  isPlaying: boolean;
}
