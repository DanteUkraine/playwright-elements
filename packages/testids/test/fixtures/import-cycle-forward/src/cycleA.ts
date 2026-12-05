import { forwardB } from './cycleB';

export function forwardA(o: Record<string, string>, k: string): void {
  forwardB(o, k);
}

export function bridge(o: Record<string, string>, k: string): void {
  write(o, k);
}

function write(o: Record<string, string>, k: string): void {
  o[k] = 'cycle-marker';
}
