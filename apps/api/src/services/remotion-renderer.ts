import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { ProjectSpec } from '../../../../packages/shared/types/projectSpec.js';
import { getEnv } from '../env.js';

let cachedServeUrlPromise: Promise<string> | null = null;

async function getServeUrl(): Promise<string> {
  const env = getEnv();
  if (env.REMOTION_SERVE_URL && env.REMOTION_SERVE_URL.trim()) {
    // eslint-disable-next-line no-console
    console.log('[remotion] using REMOTION_SERVE_URL');
    return env.REMOTION_SERVE_URL;
  }
  if (!cachedServeUrlPromise) {
    cachedServeUrlPromise = (async () => {
      const bundler = (await import('@remotion/bundler')) as any;
      const entryPoint = resolve(process.cwd(), 'remotion', 'index.tsx');
      // eslint-disable-next-line no-console
      console.log('[remotion] bundling entry', entryPoint);
      const serveUrl = await bundler.bundle({ entryPoint, onProgress: () => undefined });
      // eslint-disable-next-line no-console
      console.log('[remotion] bundle complete');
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
  // eslint-disable-next-line no-console
  console.log('[remotion] preparing render', { kind: args.kind, outputPath });
  const serveUrl = await getServeUrl();

  const renderSpec: ProjectSpec =
    args.kind === 'preview'
      ? {
          ...args.spec,
          format: { ...args.spec.format, width: 960, height: 540 },
        }
      : args.spec;

  const inputProps = { spec: renderSpec };
  // eslint-disable-next-line no-console
  console.log('[remotion] getCompositions:start');
  const compositions = await renderer.getCompositions(serveUrl, {
    inputProps,
  });
  // eslint-disable-next-line no-console
  console.log('[remotion] getCompositions:done', { count: compositions.length });
  const selectedComposition =
    typeof renderer.selectComposition === 'function'
      ? await renderer.selectComposition({
          id: 'VibeStudioComposition',
          compositions,
          inputProps,
        })
      : compositions.find((c: any) => c.id === 'VibeStudioComposition');
  const composition = selectedComposition ?? compositions[0];

  if (!composition) {
    throw new Error('Remotion composition "VibeStudioComposition" not found');
  }

  // eslint-disable-next-line no-console
  console.log('[remotion] renderMedia:start', { compositionId: composition.id, kind: args.kind });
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
  // eslint-disable-next-line no-console
  console.log('[remotion] renderMedia:done', { outputPath });

  return {
    outputPath,
    cleanup: async () => {
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}
