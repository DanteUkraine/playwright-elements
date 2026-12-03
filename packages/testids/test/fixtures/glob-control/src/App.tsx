const widgets = import.meta.glob('./widgets/*.tsx', { eager: true });

export default function App() {
  // Reached only through the glob: no import specifier names this module.
  const first = Object.values(widgets)[0] as { Card: () => any };
  return <main>{first.Card()}</main>;
}
