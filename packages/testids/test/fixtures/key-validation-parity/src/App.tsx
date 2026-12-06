import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

/**
 * The confirmed defect: `const key: string = document.documentElement.dataset.key ?? ''`
 * type-checks, but `string` admits the empty string, and the factory rejects an
 * empty key at runtime - only in the E2E lane, where the stamp stays. The
 * strict build removes the stamp (and with it the factory's check) in
 * production, so the app validates the key explicitly before the stamp in a
 * form the strict build recognizes; the guard is app code and runs in BOTH
 * lanes, so an invalid key throws in production too instead of silently
 * rendering.
 */
export default function App() {
  const raw: string = document.documentElement.dataset.key ?? '';
  if (!raw.trim()) throw new Error('key must be a non-empty string');
  const key = raw;
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
