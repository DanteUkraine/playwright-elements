import { testIdProps, sid } from '@playwright-elements/testids';
import { WHITELIST_DOMAINS, catalog, defaults, feedUrls } from './config';

// Info Board shape: the diagnostics landed on constants *derived* from plain
// application data, because the adapter recognised any module-level object of
// plain values as a registry.
const item = catalog.main;
const domains = WHITELIST_DOMAINS;
const feed = feedUrls.news;
const theme = defaults.theme;

export default function App() {
  return (
    <main>
      <h1 {...testIdProps(sid('app-hero'))}>Ready</h1>
      <p id="domains">{String(domains.length)}</p>
      <p id="feed">{feed}</p>
      <p id="theme">{theme}</p>
      <p id="catalog">{item.title}</p>
    </main>
  );
}
