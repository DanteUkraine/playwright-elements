// Reached only through `import * as helpers` — the namespace member must
// resolve to this declaration exactly like a named import.
export function decorate(target: Record<string, string>, name: string): void {
  target[name] = 'namespace-marker';
}
