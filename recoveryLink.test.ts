/**
 * Offline tests for src/lib/recoveryLink.ts: reading what a Supabase
 * set-password link leaves in the address fragment.
 *
 *   npx tsx --test recoveryLink.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRecoveryFragment } from './src/lib/recoveryLink';

test('a valid link gives both tokens', () => {
  assert.deepEqual(
    readRecoveryFragment('#access_token=AAA.BBB.CCC&expires_at=1&expires_in=3600&refresh_token=rrr&token_type=bearer&type=recovery'),
    { kind: 'tokens', accessToken: 'AAA.BBB.CCC', refreshToken: 'rrr' }
  );
});

test('works without the leading #', () => {
  assert.equal(readRecoveryFragment('access_token=a&refresh_token=r').kind, 'tokens');
});

test('an expired or used link is an error, even if tokens were somehow present', () => {
  assert.deepEqual(
    readRecoveryFragment('#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired'),
    { kind: 'error', code: 'otp_expired' }
  );
  assert.equal(readRecoveryFragment('#error=x&access_token=a&refresh_token=r').kind, 'error');
});

test('an access token without a refresh token is not a session', () => {
  assert.deepEqual(readRecoveryFragment('#access_token=a&type=recovery'), { kind: 'none' });
});

test('an empty address has nothing in it', () => {
  assert.deepEqual(readRecoveryFragment(''), { kind: 'none' });
  assert.deepEqual(readRecoveryFragment('#'), { kind: 'none' });
});
