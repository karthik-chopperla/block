import { startServer } from './server';

void startServer().catch((error: unknown) => {
  console.error('backend startup failed:', error);
  process.exit(1);
});
