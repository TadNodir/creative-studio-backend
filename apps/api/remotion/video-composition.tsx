import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  interpolate,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import type { ProjectSpec, Scene, SceneTransition } from '../../../packages/shared/types/projectSpec.js';

export const VibeStudioComposition: React.FC<{ spec: ProjectSpec }> = ({ spec }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const slideshowEndSec = spec.scenes.length > 0
    ? Math.max(0, ...spec.scenes.map((s) => s.endSec))
    : Math.max(0, spec.format.durationSec - 5);
  const endStartFrame = Math.max(0, Math.round(Math.min(spec.format.durationSec, slideshowEndSec) * fps));
  const inEndWindow = spec.tracks.endScreen.enabled && frame >= endStartFrame;

  return (
    <AbsoluteFill style={{ backgroundColor: '#000', color: '#fff', fontFamily: 'Arial, sans-serif' }}>
      {spec.scenes.map((scene) => (
        <SceneLayer key={scene.id} scene={scene} spec={spec} />
      ))}

      {spec.tracks.bottomBanner.enabled && frame < endStartFrame ? (
        <BottomBanner spec={spec} />
      ) : null}

      {spec.tracks.endScreen.enabled ? (
        <Sequence from={endStartFrame}>
          <EndScreen
            spec={spec}
            qrEnabled={spec.tracks.qrCode.enabled}
            qrTargetUrl={spec.tracks.qrCode.targetUrl}
          />
        </Sequence>
      ) : null}

      {spec.tracks.qrCode.enabled && !inEndWindow ? (
        <QrOverlay targetUrl={spec.tracks.qrCode.targetUrl} />
      ) : null}

      {spec.tracks.music.enabled && spec.tracks.music.assetUrl ? (
        <Audio src={spec.tracks.music.assetUrl} volume={Math.max(0, Math.min(1, spec.tracks.music.volume / 100))} />
      ) : null}

      {spec.tracks.voice.enabled && spec.tracks.voice.ttsAssetUrl ? <Audio src={spec.tracks.voice.ttsAssetUrl} volume={0.85} /> : null}
    </AbsoluteFill>
  );
};

const SceneLayer: React.FC<{ scene: Scene; spec: ProjectSpec }> = ({ scene }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const from = Math.round(scene.startSec * fps);
  const duration = Math.max(1, Math.round((scene.endSec - scene.startSec) * fps));
  const localFrame = frame - from;

  if (localFrame < 0 || localFrame >= duration) return null;

  const transitionType = scene.transition ?? 'fade';
  const transitionFrames = Math.max(6, Math.round(fps * 0.35));
  const enterProgress = interpolate(localFrame, [0, transitionFrames], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const exitProgress = interpolate(localFrame, [duration - transitionFrames, duration - 1], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const progress = interpolate(localFrame, [0, duration - 1], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const zoom = 1 + progress * 0.045;
  const driftX = interpolate(progress, [0, 1], [-2, 2]);
  const driftY = interpolate(progress, [0, 1], [2, -2]);
  const transitionStyle = getTransitionStyle(transitionType, enterProgress);
  const opacityIn = transitionType === 'none' ? 1 : transitionStyle.opacity;
  const opacityOut = transitionType === 'none' ? 1 : 1 - exitProgress * 0.9;
  const opacity = Math.max(0, Math.min(1, Math.min(opacityIn, opacityOut)));

  return (
    <AbsoluteFill
      style={{
        opacity,
        transform: `${transitionStyle.transform} scale(${zoom}) translate(${driftX}%, ${driftY}%)`,
      }}
    >
      {scene.imageUrl ? (
        <Img src={scene.imageUrl} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      ) : (
        <AbsoluteFill
          style={{
            background:
              'linear-gradient(135deg, rgba(37,99,235,1) 0%, rgba(2,132,199,1) 55%, rgba(15,23,42,1) 100%)',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div style={{ fontSize: 64, fontWeight: 700 }}>{scene.label}</div>
        </AbsoluteFill>
      )}
      <AbsoluteFill
        style={{
          background: 'linear-gradient(180deg, rgba(0,0,0,0.15), rgba(0,0,0,0.35))',
        }}
      />
    </AbsoluteFill>
  );
};

function getTransitionStyle(type: SceneTransition, progress: number): { opacity: number; transform: string } {
  const p = Math.max(0, Math.min(1, progress));
  switch (type) {
    case 'slide-left': {
      const x = (1 - p) * 8;
      return { opacity: 0.45 + p * 0.55, transform: `translate3d(${x}%,0,0)` };
    }
    case 'slide-right': {
      const x = (1 - p) * -8;
      return { opacity: 0.45 + p * 0.55, transform: `translate3d(${x}%,0,0)` };
    }
    case 'zoom': {
      const scale = 1.08 - p * 0.08;
      return { opacity: 0.45 + p * 0.55, transform: `translate3d(0,0,0) scale(${scale})` };
    }
    case 'none':
      return { opacity: 1, transform: 'translate3d(0,0,0)' };
    case 'fade':
    default:
      return { opacity: 0.45 + p * 0.55, transform: 'translate3d(0,0,0)' };
  }
}

const BottomBanner: React.FC<{ spec: ProjectSpec }> = ({ spec }) => {
  const t = spec.tracks.bottomBanner;
  return (
    <div
      style={{
        position: 'absolute',
        left: 40,
        right: 40,
        bottom: 32,
        height: 112,
        borderRadius: 18,
        background: 'rgba(8, 15, 30, 0.82)',
        border: `2px solid ${t.accentColor}`,
        display: 'flex',
        alignItems: 'center',
        padding: '14px 20px',
        gap: 14,
        backdropFilter: 'blur(4px)',
      }}
    >
      <LogoBadge logoUrl={t.logoUrl} accentColor={t.accentColor} size={74} />
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 30, fontWeight: 700 }}>{t.companyName || 'Business'}</div>
        <div style={{ fontSize: 18, opacity: 0.92 }}>{[t.address, t.phone].filter(Boolean).join(' • ')}</div>
        <div style={{ fontSize: 18, color: t.accentColor }}>{t.websiteUrl}</div>
      </div>
    </div>
  );
};

const EndScreen: React.FC<{ spec: ProjectSpec; qrEnabled: boolean; qrTargetUrl: string }> = ({
  spec,
  qrEnabled,
  qrTargetUrl,
}) => {
  const t = spec.tracks.endScreen;
  const data = encodeURIComponent((qrTargetUrl || 'https://example.com').trim());
  const qrSrc = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=0&format=png&data=${data}`;
  const address = t.address || spec.tracks.bottomBanner.address;
  const phone = t.phone || spec.tracks.bottomBanner.phone;
  const bgUrl = t.backgroundImageUrl || spec.scenes[spec.scenes.length - 1]?.imageUrl;
  return (
    <AbsoluteFill style={{ overflow: 'hidden' }}>
      {/* Background: photo or dark fallback */}
      {bgUrl ? (
        <Img src={bgUrl} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      ) : (
        <AbsoluteFill style={{ background: '#0f172a' }} />
      )}
      {/* Darkening overlay for legibility */}
      <AbsoluteFill style={{ background: 'rgba(0, 0, 0, 0.48)' }} />
      {/* Centered info card */}
      <AbsoluteFill
        style={{
          justifyContent: 'center',
          alignItems: 'center',
        }}
      >
      <div
        style={{
          position: 'relative',
          width: 900,
          background: '#ffffff',
          borderRadius: 24,
          padding: '40px 44px 36px',
          display: 'flex',
          gap: 28,
          alignItems: 'center',
          boxShadow: '0 24px 64px rgba(0,0,0,0.55)',
        }}
      >
        {/* QR code — top-right corner of the card */}
        {qrEnabled ? (
          <div
            style={{
              position: 'absolute',
              top: 20,
              right: 20,
              width: 88,
              height: 88,
              background: '#fff',
              borderRadius: 10,
              padding: 6,
              border: '1px solid rgba(0,0,0,0.1)',
            }}
          >
            <Img src={qrSrc} style={{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: 6 }} />
          </div>
        ) : null}

        {/* Logo */}
        <div
          style={{
            width: 100,
            height: 100,
            borderRadius: 14,
            flexShrink: 0,
            border: `2px solid ${t.accentColor}`,
            background: 'rgba(0,0,0,0.04)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
          }}
        >
          {t.logoUrl ? (
            <Img src={t.logoUrl} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          ) : (
            <div style={{ fontSize: 22, fontWeight: 800, color: t.accentColor }}>LOGO</div>
          )}
        </div>

        {/* Info */}
        <div style={{ flex: 1, paddingRight: qrEnabled ? 100 : 0 }}>
          <div style={{ fontSize: 36, fontWeight: 800, color: '#111827', lineHeight: 1.2, marginBottom: 10 }}>
            {t.companyName || 'Business'}
          </div>
          {address ? (
            <div style={{ fontSize: 19, color: '#6b7280', marginBottom: 4 }}>{address}</div>
          ) : null}
          {phone ? (
            <div style={{ fontSize: 19, color: '#6b7280', marginBottom: 4 }}>{phone}</div>
          ) : null}
          {t.websiteUrl ? (
            <div style={{ fontSize: 21, color: t.accentColor, fontWeight: 600, marginTop: 8 }}>{t.websiteUrl}</div>
          ) : null}
          {/* Accent bar */}
          <div style={{ marginTop: 16, height: 4, borderRadius: 2, background: t.accentColor, width: '55%' }} />
        </div>
      </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const QrOverlay: React.FC<{ targetUrl: string }> = ({ targetUrl }) => {
  const data = encodeURIComponent((targetUrl || 'https://example.com').trim());
  const qrSrc = `https://api.qrserver.com/v1/create-qr-code/?size=260x260&margin=0&format=png&data=${data}`;
  return (
  <div
    style={{
      position: 'absolute',
      top: 28,
      right: 28,
      width: 112,
      height: 112,
      background: 'rgba(255,255,255,0.92)',
      borderRadius: 12,
      padding: 8,
      boxShadow: '0 10px 30px rgba(0,0,0,0.35)',
    }}
  >
    <Img src={qrSrc} style={{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: 6 }} />
  </div>
  );
};

const LogoBadge: React.FC<{ logoUrl?: string; accentColor: string; size?: number }> = ({ logoUrl, accentColor, size = 96 }) => {
  const commonStyle: React.CSSProperties = {
    width: size,
    height: size,
    borderRadius: 16,
    flexShrink: 0,
    border: `2px solid ${accentColor}`,
    background: 'rgba(255,255,255,0.06)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  };

  if (logoUrl) {
    return (
      <div style={commonStyle}>
        <Img src={logoUrl} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      </div>
    );
  }

  return (
    <div style={commonStyle}>
      <div style={{ fontSize: Math.round(size * 0.24), fontWeight: 800, color: accentColor }}>LOGO</div>
    </div>
  );
};
