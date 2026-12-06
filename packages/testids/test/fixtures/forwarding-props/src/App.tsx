import { defineTestId, testIdProps } from '@playwright-elements/testids';

const heroId = defineTestId('app.hero');

/**
 * Opaque JSX spread on a DOM element: the value comes from elsewhere, so the
 * strict build cannot read its keys - it is allowed through (forwarding is
 * legitimate) and the emitted artifacts are scanned for the attribute name
 * instead. The element renders no test attribute in production.
 */
function Box({ children, 'data-testid': _testId, ...rest }: { children?: unknown } & Record<string, unknown>) {
  return <div {...rest}>{children}</div>;
}

/** Explicit projection: pick the props that may be forwarded. */
function Projected({ id, label, 'data-testid': _testId, ...rest }: { id: string; label: string } & Record<string, unknown>) {
  return (
    <button type="button" data-own-id={id} {...rest}>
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
