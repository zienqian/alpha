import { loadBrainConfig } from './config';
import { createEnvModelFactory } from './model-factory';
import { startBrainServer } from './server';

const config = await loadBrainConfig();

const handle = startBrainServer({
  hostname: config.host,
  port: config.port,
  internalToken: config.internalToken,
  handsGatewayUrl: config.handsGatewayUrl,
  modelFactory: createEnvModelFactory({
    adapter: config.provider.adapter,
    baseURL: config.provider.baseURL,
    apiKeyEnv: config.provider.apiKeyEnv,
    noAuth: config.provider.noAuth,
  }),
});

console.log(`[cloud-brain] listening on ${handle.url} (hands gateway: ${config.handsGatewayUrl})`);

const shutdown = () => {
  handle.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
