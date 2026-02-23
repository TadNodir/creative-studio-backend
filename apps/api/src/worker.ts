import { createRenderWorker } from './workers/render.worker.js';

async function main() {
  const worker = createRenderWorker();

  const shutdown = async () => {
    await worker.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // eslint-disable-next-line no-console
  console.log('Render worker started');
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
