import { formatSessionStorageError, startServer } from './server';

void startServer().catch((error: unknown) => {
  console.error('backend startup failed', formatSessionStorageError(error));
  process.exit(1);
});
