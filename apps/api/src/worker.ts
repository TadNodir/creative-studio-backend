import { createRenderWorker } from './workers/render.worker.js';
import { createEnrichmentWorker } from './workers/enrichment.worker.js';
import { createVoiceWorker } from './workers/voice.worker.js';

async function main() {
  const renderWorker = createRenderWorker();
  const enrichmentWorker = createEnrichmentWorker();
  const voiceWorker = createVoiceWorker();

  const shutdown = async () => {
    await Promise.all([
      renderWorker.close(),
      enrichmentWorker.close(),
      voiceWorker.close(),
    ]);
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // eslint-disable-next-line no-console
  console.log('Render + enrichment + voice workers started');
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
