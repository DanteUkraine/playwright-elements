import { bridge } from './cycleA';

export function forwardB(o: Record<string, string>, k: string): void {
  bridge(o, k);
}
