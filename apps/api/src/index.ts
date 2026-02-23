import { buildServer } from './server.js';
import { getEnv } from './env.js';

async function main() {
  const env = getEnv();
  const server = await buildServer();
  await server.listen({ host: '0.0.0.0', port: env.PORT });
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
