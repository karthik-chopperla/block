import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { assertPostgres17TestTarget, isolatedPostgresTestUrl } from './postgres-test-config';

const isolatedTestUrl = isolatedPostgresTestUrl();

test('review and assignment persistence is idempotent under concurrent duplicate submissions', {
  skip: !isolatedTestUrl,
}, async () => {
  assert.ok(isolatedTestUrl);
  const pool = new Pool({ connectionString: isolatedTestUrl, max: 3 });
  const migration = readFileSync(
    path.join(__dirname, '..', 'migrations', '001_round5_postgres.sql'),
    'utf8',
  );
  const wallet = `0x${randomBytes(20).toString('hex')}`;
  const propertyId = `workflow-test-${randomUUID()}`;
  let assignmentId: string | undefined;

  try {
    await assertPostgres17TestTarget(pool);
    await pool.query(migration);
    await pool.query(migration);
    const assignment = await pool.query(
      `INSERT INTO document_access_assignments
         (lawyer_wallet, property_id, granted_by, updated_by)
       VALUES ($1, $2, $3, $3)
       RETURNING id`,
      [wallet, propertyId, wallet],
    );
    assignmentId = String(assignment.rows[0].id);
    await pool.query(
      `INSERT INTO lawyer_assignment_events
         (assignment_id, actor_wallet, action, new_lawyer_wallet, new_property_id)
       VALUES ($1, $2, 'created', $2, $3)`,
      [assignmentId, wallet, propertyId],
    );

    const reviewIds = [randomUUID(), randomUUID()];
    const attempts = await Promise.allSettled(reviewIds.map((id) => pool.query(
      `INSERT INTO lawyer_reviews
         (id, assignment_id, lawyer_wallet, property_id, recommendation, content)
       VALUES ($1, $2, $3, $4, 'approve', 'Verified documents support this property.')`,
      [id, assignmentId, wallet, propertyId],
    )));
    assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
    const rejection = attempts.find((attempt) => attempt.status === 'rejected');
    assert.equal(
      rejection?.status === 'rejected'
        ? (rejection.reason as { code?: string }).code
        : undefined,
      '23505',
    );

    const review = await pool.query(
      `SELECT id, status
         FROM lawyer_reviews
        WHERE assignment_id = $1`,
      [assignmentId],
    );
    assert.equal(review.rowCount, 1);
    const reviewId = review.rows[0].id as string;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE lawyer_reviews SET status = 'accepted', updated_at = now() WHERE id = $1`,
        [reviewId],
      );
      await client.query(
        `INSERT INTO lawyer_review_decisions
           (review_id, actor_wallet, previous_status, new_status, note)
         VALUES ($1, $2, 'submitted', 'accepted', 'Approved after review.')`,
        [reviewId, wallet],
      );
      await client.query(
        `UPDATE document_access_assignments
            SET revoked_at = now(), updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [assignmentId, wallet],
      );
      await client.query(
        `INSERT INTO lawyer_assignment_events
           (assignment_id, actor_wallet, action, previous_lawyer_wallet,
            previous_property_id, reason)
         VALUES ($1, $2, 'revoked', $2, $3, 'test cleanup lifecycle')`,
        [assignmentId, wallet, propertyId],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const persisted = await pool.query(
      `SELECT review.status, count(DISTINCT decision.id)::int AS decisions,
              count(DISTINCT event.id)::int AS assignment_events
         FROM lawyer_reviews review
         LEFT JOIN lawyer_review_decisions decision ON decision.review_id = review.id
         LEFT JOIN lawyer_assignment_events event ON event.assignment_id = review.assignment_id
        WHERE review.id = $1
        GROUP BY review.id`,
      [reviewId],
    );
    assert.equal(persisted.rows[0].status, 'accepted');
    assert.equal(persisted.rows[0].decisions, 1);
    assert.equal(persisted.rows[0].assignment_events, 2);
  } finally {
    if (assignmentId) {
      await pool.query(
        `DELETE FROM lawyer_review_decisions
          WHERE review_id IN (SELECT id FROM lawyer_reviews WHERE assignment_id = $1)`,
        [assignmentId],
      );
      await pool.query('DELETE FROM lawyer_reviews WHERE assignment_id = $1', [assignmentId]);
      await pool.query('DELETE FROM lawyer_assignment_events WHERE assignment_id = $1', [assignmentId]);
      await pool.query('DELETE FROM document_access_assignments WHERE id = $1', [assignmentId]);
    }
    await pool.end();
  }
});
