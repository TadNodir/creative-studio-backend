import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { ProjectSpec } from '../../../../packages/shared/types/projectSpec.js';
import { getEnv } from '../env.js';

let cachedServeUrlPromise: Promise<string> | null = null;

async function getServeUrl(): Promise<string> {
  const env = getEnv();
  if (env.REMOTION_SERVE_URL && env.REMOTION_SERVE_URL.trim()) {
    return env.REMOTION_SERVE_URL;
  }
  if (!cachedServeUrlPromise) {
    cachedServeUrlPromise = (async () => {
      const bundler = (await import('@remotion/bundler')) as any;
      const entryPoint = resolve(process.cwd(), 'remotion', 'index.tsx');
      const serveUrl = await bundler.bundle({ entryPoint, onProgress: () => undefined });
      return serveUrl as string;
    })();
  }
  return cachedServeUrlPromise;
}

export async function renderProjectSpecToMp4(args: {
  spec: ProjectSpec;
  kind: 'preview' | 'final';
}): Promise<{ outputPath: string; cleanup: () => Promise<void> }> {
  const renderer = (await import('@remotion/renderer')) as any;
  const tempDir = await mkdtemp(join(tmpdir(), 'vibe-render-'));
  const outputPath = join(tempDir, `${args.kind}.mp4`);
  const serveUrl = await getServeUrl();

  const renderSpec: ProjectSpec =
    args.kind === 'preview'
      ? {
          ...args.spec,
          format: { ...args.spec.format, width: 960, height: 540 },
        }
      : args.spec;

  const inputProps = { spec: renderSpec };
  const compositions = await renderer.getCompositions(serveUrl, {
    inputProps,
  });
  const composition =
    (typeof renderer.selectComposition === 'function'
      ? renderer.selectComposition({
          id: 'VibeStudioComposition',
          compositions,
          inputProps,
        })
      : compositions.find((c: any) => c.id === 'VibeStudioComposition')) ?? compositions[0];

  if (!composition) {
    throw new Error('Remotion composition "VibeStudioComposition" not found');
  }

  await renderer.renderMedia({
    composition,
    serveUrl,
    codec: 'h264',
    audioCodec: 'aac',
    outputLocation: outputPath,
    inputProps,
    overwrite: true,
    chromiumOptions: {
      gl: 'angle',
    },
    ...(args.kind === 'preview'
      ? {
          crf: 28,
        }
      : {
          crf: 18,
        }),
  });

  return {
    outputPath,
    cleanup: async () => {
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}
