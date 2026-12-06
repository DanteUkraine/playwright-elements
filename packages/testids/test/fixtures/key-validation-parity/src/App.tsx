import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

/**
 * The confirmed defect: `const key: string = document.documentElement.dataset.key ?? ''`
 * type-checks, but `string` admits the empty string, and the factory rejects an
 * empty key at runtime - only in the E2E lane, where the stamp stays. The
 * strict build removes the stamp (and with it the factory's check) in
 * production, so the app validates the key explicitly before the stamp and
 * both lanes behave the same.
 */
export default function App() {
  const raw: string = document.documentElement.dataset.key ?? '';
  const key = raw.trim() === '' ? 'fallback' : raw;
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
