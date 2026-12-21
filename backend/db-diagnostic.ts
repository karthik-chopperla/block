import crypto from 'crypto';
import { Request, RequestHandler, Response } from 'express';

function safeTokenMatches(provided: string, configured: string): boolean {
  const providedHash = crypto.createHash('sha256').update(provided).digest();
  const configuredHash = crypto.createHash('sha256').update(configured).digest();
  return crypto.timingSafeEqual(providedHash, configuredHash);
}

// TEMPORARY: remove this handler after database verification.
export function createDbDiagnosticHandler(
  queryDatabase: () => Promise<unknown>,
): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const configuredToken = process.env.DB_DIAGNOSTIC_TOKEN?.trim();
    if (!configuredToken) {
      res.status(404).json({ error: 'not found' });
      return;
    }

    const authorization = req.headers.authorization;
    const match = typeof authorization === 'string'
      ? /^Bearer ([^\s]+)$/.exec(authorization)
      : null;
    if (!match || !safeTokenMatches(match[1], configuredToken)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    try {
      await queryDatabase();
      res.json({ ok: true, database: 'connected' });
    } catch {
      res.json({ ok: false, database: 'unavailable' });
    }
  };
}
