import type { ProjectSpec } from '../../../../packages/shared/types/projectSpec.js';
import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import { toPublicR2Url } from '../lib/r2.js';
import { redactUrlSecrets } from '../lib/http.js';

export function coerceProjectSpec(specJson: unknown): ProjectSpec {
  return projectSpecSchema.parse(specJson);
}

export function serializeAsset(asset: {
  id: string;
  projectId: string;
  type: string;
  source: string;
  originalUrl: string | null;
  r2Key: string;
  mimeType: string;
  createdAt: Date;
}) {
  const inferredUrl =
    asset.r2Key.startsWith('http://') || asset.r2Key.startsWith('https://')
      ? asset.r2Key
      : toPublicR2Url(asset.r2Key);
  return {
    id: asset.id,
    projectId: asset.projectId,
    type: asset.type,
    source: asset.source,
    mimeType: asset.mimeType,
    createdAt: asset.createdAt,
    originalUrl: redactUrlSecrets(asset.originalUrl) ?? null,
    url: inferredUrl,
  };
}

export function serializeRender(render: {
  id: string;
  projectId: string;
  kind: string;
  status: string;
  outputAssetId: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return render;
}
