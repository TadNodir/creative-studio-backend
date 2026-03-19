import { z } from 'zod';

const sceneSchema = z.object({
  id: z.string().min(1),
  startSec: z.number().min(0),
  endSec: z.number().positive(),
  imageUrl: z.string().default(''),
  label: z.string().min(1),
  transition: z.enum(['fade', 'slide-left', 'slide-right', 'zoom', 'none']).optional().default('fade'),
}).refine((scene) => scene.endSec > scene.startSec, {
  message: 'Scene endSec must be greater than startSec',
  path: ['endSec'],
});

const bannerTrackSchema = z.object({
  enabled: z.boolean(),
  companyName: z.string(),
  address: z.string(),
  phone: z.string(),
  websiteUrl: z.string(),
  logoUrl: z.string(),
  accentColor: z.string(),
});

const endScreenTrackSchema = bannerTrackSchema.extend({
  backgroundImageUrl: z.string().optional(),
});

const qrCodeTrackSchema = z.object({
  enabled: z.boolean(),
  targetUrl: z.string(),
});

const musicTrackSchema = z.object({
  enabled: z.boolean(),
  category: z.string(),
  trackName: z.string(),
  volume: z.number().min(0).max(100),
  assetUrl: z.string().optional(),
});

const voiceTrackSchema = z.object({
  enabled: z.boolean(),
  voiceId: z.string(),
  scriptText: z.string(),
  ttsAssetUrl: z.string().optional(),
});

export const projectSpecSchema = z.object({
  format: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().int().positive(),
    durationSec: z.number().positive(),
  }),
  scenes: z.array(sceneSchema).min(1),
  tracks: z.object({
    bottomBanner: bannerTrackSchema,
    endScreen: endScreenTrackSchema,
    qrCode: qrCodeTrackSchema,
    music: musicTrackSchema,
    voice: voiceTrackSchema,
  }),
}).superRefine((spec, ctx) => {
  const sorted = [...spec.scenes].sort((a, b) => a.startSec - b.startSec);
  let lastEnd = 0;
  sorted.forEach((scene, index) => {
    if (index === 0 && Math.abs(scene.startSec) > 0.001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scenes', index, 'startSec'],
        message: 'First scene must start at 0',
      });
    }
    if (scene.startSec < lastEnd - 0.001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scenes', index, 'startSec'],
        message: 'Scenes must not overlap',
      });
    }
    lastEnd = scene.endSec;
  });
  if (lastEnd - spec.format.durationSec > 0.01) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['format', 'durationSec'],
      message: 'Scene timeline must not exceed format.durationSec',
    });
  }
});

export type ProjectSpecInput = z.input<typeof projectSpecSchema>;
export type ProjectSpecValidated = z.infer<typeof projectSpecSchema>;
