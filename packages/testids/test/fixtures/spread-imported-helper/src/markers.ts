// The mutating helpers live in a NEIGHBOURING MODULE: the call site sees only
// the import, so the analysis has to resolve the import to this file to read
// what the parameter receives.
export function writeMarker(target: unknown, name: string): void {
  Object.defineProperty(target, name, { enumerable: true, value: 'imported-setter-marker' });
}

export function decorate(target: Record<string, string>, name: string): void {
  target[name] = 'imported-mutation-marker';
}
