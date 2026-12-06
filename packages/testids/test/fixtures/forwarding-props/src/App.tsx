import { defineTestId, omitTestIdAttribute, testIdProps } from '@playwright-elements/testids';

const heroId = defineTestId('app.hero');

/**
 * Forwarding through a component onto its DOM element goes through the
 * verified helper: it strips the reserved attribute case-insensitively in
 * production, so a runtime-computed key (`DATA-TESTID`) cannot leak it.
 */
function Box({ children, ...rest }: { children?: unknown } & Record<string, unknown>) {
  return <div {...omitTestIdAttribute(rest)}>{children}</div>;
}

/** Explicit projection: pick the props that may be forwarded. */
function Projected({ id, label, ...rest }: { id: string; label: string } & Record<string, unknown>) {
  return (
    <button type="button" data-own-id={id} {...omitTestIdAttribute(rest)}>
      {label}
    </button>
  );
}

export default function App() {
  return (
    <main>
      <Box className="card" aria-label="panel">
        <span {...testIdProps(heroId)}>Ready</span>
      </Box>
      <Projected id="p1" label="Send" className="btn" />
    </main>
  );
}
