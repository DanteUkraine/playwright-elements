const widgets = import.meta.glob('./widgets/*.tsx', { eager: true });

export default function App() {
  const names = Object.keys(widgets).join(',');
  return <section data-widgets={names}>Ready</section>;
}
