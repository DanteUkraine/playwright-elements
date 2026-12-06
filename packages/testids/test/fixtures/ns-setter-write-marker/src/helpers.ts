export function writeMarker(target: unknown, name: string): void {
  Object.defineProperty(target, name, { enumerable: true, value: 'namespace-setter-marker' });
}
