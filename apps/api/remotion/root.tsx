import React from 'react';
import { Composition } from 'remotion';
import type { ProjectSpec } from '../../../packages/shared/types/projectSpec';
import { VibeStudioComposition } from './video-composition';

const defaultSpec: ProjectSpec = {
  format: { width: 1920, height: 1080, fps: 30, durationSec: 30 },
  scenes: Array.from({ length: 6 }, (_, i) => ({
    id: `scene-${i + 1}`,
    startSec: i * 4,
    endSec: (i + 1) * 4,
    imageUrl: '',
    label: `Scene ${i + 1}`,
    transition: 'fade',
  })),
  tracks: {
    bottomBanner: {
      enabled: true,
      companyName: 'Demo Business',
      address: '123 Main St',
      phone: '(555) 010-2026',
      websiteUrl: 'example.com',
      logoUrl: '',
      accentColor: '#2563EB',
    },
    endScreen: {
      enabled: true,
      companyName: 'Demo Business',
      address: '123 Main St',
      phone: '(555) 010-2026',
      websiteUrl: 'example.com',
      logoUrl: '',
      accentColor: '#0EA5E9',
    },
    qrCode: { enabled: true, targetUrl: 'https://example.com' },
    music: { enabled: false, category: 'Corporate', trackName: 'Demo', volume: 50 },
    voice: { enabled: false, voiceId: 'demo', scriptText: 'Demo' },
  },
};

export const RemotionRoot: React.FC = () => (
  <Composition
    id="VibeStudioComposition"
    component={VibeStudioComposition}
    durationInFrames={defaultSpec.format.durationSec * defaultSpec.format.fps}
    fps={defaultSpec.format.fps}
    width={defaultSpec.format.width}
    height={defaultSpec.format.height}
    defaultProps={{ spec: defaultSpec }}
    calculateMetadata={({ props }: { props: { spec: ProjectSpec } }) => {
      const spec = props?.spec ?? defaultSpec;
      return {
        durationInFrames: Math.round(spec.format.durationSec * spec.format.fps),
        fps: spec.format.fps,
        width: spec.format.width,
        height: spec.format.height,
      };
    }}
  />
);
