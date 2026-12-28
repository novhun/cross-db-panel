import { createApp } from './app.js';
import { config } from './config.js';

const { app, close } = createApp();

const server = app.listen(config.PORT, config.HOST, (error?: Error) => {
  if (error) {
    console.error(`Could not listen on ${config.HOST}:${config.PORT}: ${error.message}`);
    process.exit(1);
  }
  console.log(`cross-db API listening on http://${config.HOST}:${config.PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(1), 5000).unref();
    server.close();
    server.closeIdleConnections();
    void close().finally(() => process.exit(0));
  });
}
