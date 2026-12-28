import { Pool } from 'pg';

export interface AuthChallenge {
  nonce: string;
  expiresAt: number;
}

export interface AuthChallengeStore {
  create(address: string, nonce: string, expiresInMs: number): Promise<void>;
  get(address: string): Promise<AuthChallenge | null>;
  consume(address: string, nonce: string): Promise<boolean>;
}

type AuthChallengeDatabase = Pick<Pool, 'query'>;

export function createPostgresAuthChallengeStore(
  pool: AuthChallengeDatabase,
): AuthChallengeStore {
  return {
    async create(address, nonce, expiresInMs) {
      await pool.query(
        'DELETE FROM auth_challenges WHERE expires_at <= now()',
      );
      await pool.query(
        `INSERT INTO auth_challenges (wallet_address, nonce, expires_at)
         VALUES ($1, $2, now() + ($3 * interval '1 millisecond'))
         ON CONFLICT (wallet_address) DO UPDATE
           SET nonce = EXCLUDED.nonce, expires_at = EXCLUDED.expires_at`,
        [address, nonce, expiresInMs],
      );
    },

    async get(address) {
      const result = await pool.query<{
        nonce: string;
        expires_at: Date | string;
      }>(
        `SELECT nonce, expires_at
           FROM auth_challenges
          WHERE wallet_address = $1 AND expires_at > now()`,
        [address],
      );
      const row = result.rows[0];
      if (row) {
        return {
          nonce: row.nonce,
          expiresAt: new Date(row.expires_at).getTime(),
        };
      }

      await pool.query(
        `DELETE FROM auth_challenges
          WHERE wallet_address = $1 AND expires_at <= now()`,
        [address],
      );
      return null;
    },

    async consume(address, nonce) {
      const result = await pool.query(
        `DELETE FROM auth_challenges
          WHERE wallet_address = $1 AND nonce = $2 AND expires_at > now()
          RETURNING wallet_address`,
        [address, nonce],
      );
      return result.rows.length === 1;
    },
  };
}
