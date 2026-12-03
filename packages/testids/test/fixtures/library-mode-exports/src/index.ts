// The public surface a library entry ships. Nothing inside the entry reads these
// values: a library has no consumer code to keep them alive, so a removal pass
// that deletes "whatever has no references" empties the package.
export const version = '1.2.3';

export const defaults = { theme: 'dark', locale: 'en' };

export function greet(name: string): string {
  return `hi ${name}`;
}
