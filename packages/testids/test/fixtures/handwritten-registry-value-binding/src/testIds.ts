import { factory, sid } from '@playwright-elements/testids';

export const ids = {
  hero: { title: sid<'hero.title'>('registry-hero-zzz') },
  row: factory<'row'>('registry-row-zzz'),
};
