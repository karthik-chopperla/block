import { startServer } from './server';
import { logStartupFailure } from './startup-diagnostics';

void startServer().catch((error: unknown) => {
  logStartupFailure(error);
  process.exit(1);
});
