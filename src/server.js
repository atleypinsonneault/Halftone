import dotenv from 'dotenv';
import { createApp } from './app.js';

dotenv.config({ quiet: true });

const { app, config, close } = createApp({ logger: console });

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`[halftone] ${config.storeName} listening on port ${config.port} (${config.nodeEnv})`);
  console.log(`[halftone] Public URL: ${config.appUrl}`);
  if (!config.nanswapApiKey) console.warn('[halftone] NANSWAP_PAY_API_KEY is not set: checkout is disabled.');
  if (!config.nanswapWebhookSecret) console.warn('[halftone] NANSWAP_PAY_WEBHOOK_SECRET is not set: webhooks are disabled.');
  if (!config.callbackEligible) {
    console.warn('[halftone] APP_URL is not publicly reachable, so Nanswap cannot send payment webhooks to it.');
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[halftone] ${signal} received, shutting down.`);
  const forceExit = setTimeout(() => {
    console.error('[halftone] Forced shutdown after timeout.');
    process.exit(1);
  }, 10_000);
  forceExit.unref();
  server.close(() => {
    close();
    process.exit(0);
  });
  server.closeIdleConnections?.();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error('[halftone] Unhandled promise rejection:', err);
});
