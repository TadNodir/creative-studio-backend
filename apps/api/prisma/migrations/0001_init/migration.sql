-- CreateEnum
CREATE TYPE "SourceType" AS ENUM ('url', 'business');
CREATE TYPE "AssetType" AS ENUM ('image', 'logo', 'music', 'voice', 'video');
CREATE TYPE "AssetSource" AS ENUM ('upload', 'scrape', 'places', 'tts', 'render');
CREATE TYPE "RenderKind" AS ENUM ('preview', 'final');
CREATE TYPE "RenderStatus" AS ENUM ('queued', 'running', 'done', 'failed');

-- CreateTable
CREATE TABLE "Project" (
  "id" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sourceType" "SourceType" NOT NULL,
  "sourceValue" TEXT NOT NULL,
  "specJson" JSONB NOT NULL,
  "lastPreviewRenderId" TEXT,
  "lastFinalRenderId" TEXT,
  CONSTRAINT "Project_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Asset" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "type" "AssetType" NOT NULL,
  "source" "AssetSource" NOT NULL,
  "originalUrl" TEXT,
  "r2Key" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Asset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RenderJob" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "kind" "RenderKind" NOT NULL,
  "status" "RenderStatus" NOT NULL DEFAULT 'queued',
  "outputAssetId" TEXT,
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RenderJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Asset_projectId_idx" ON "Asset"("projectId");
CREATE INDEX "RenderJob_projectId_idx" ON "RenderJob"("projectId");
CREATE INDEX "RenderJob_status_idx" ON "RenderJob"("status");

ALTER TABLE "Asset" ADD CONSTRAINT "Asset_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RenderJob" ADD CONSTRAINT "RenderJob_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RenderJob" ADD CONSTRAINT "RenderJob_outputAssetId_fkey"
  FOREIGN KEY ("outputAssetId") REFERENCES "Asset"("id") ON DELETE SET NULL ON UPDATE CASCADE;
