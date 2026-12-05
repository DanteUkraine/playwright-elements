import { defineTestId } from '@playwright-elements/testids';
import { defineTestIdScope } from '@playwright-elements/testids/registry';

export const heroId = defineTestId('weather.hero', { type: 'factory' });
export const locationId = defineTestId('weather.locationName');
export const retryId = defineTestId('weather.retry', { type: 'factory' });
export const sparkPointId = defineTestId('crypto.sparkPoint', {
  type: 'factory',
  keyCodec: ['string', 'number'],
});

export const weatherHeroLocation = defineTestIdScope({
  name: 'weatherHeroLocation',
  parent: 'weather.hero',
  target: 'weather.locationName',
});
