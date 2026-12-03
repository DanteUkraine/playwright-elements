// The public surface a library entry ships. Nothing inside the entry reads these
// values: a library has no consumer code to keep them alive, so a removal pass
// that deletes "whatever has no references" empties the package.
export const version = '1.2.3';

export const defaults = { theme: 'dark', locale: 'en' };

export function greet(name: string): string {
  return `hi ${name}`;
}

// Form 2: a value declared here and exported later.
const subtitle = 'Ready too';
export { subtitle };

// Form 3: a value re-exported from another module.
export { caption } from './config';

// Form 4: a module that both imports the value (as a stamp key) and re-exports
// it. The import leaves with the stamp; the clause must survive.
export { Heading, title } from './published';

export { Badge } from './badge';
