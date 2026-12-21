'use client';

import { useEffect, useState } from 'react';
import { TEST_IDS_ENABLED } from '@playwright-elements/testids/strippable';

export function Lane({ level }: { level: 1 | 2 }) {
  const Heading = level === 1 ? 'h1' : 'h2';
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return (
    <section data-hydrated={hydrated ? 'yes' : 'no'}>
      <Heading {...testIdProps('lane.heading')}>Lane</Heading>
      <output>{String(TEST_IDS_ENABLED)}</output>
    </section>
  );
}
