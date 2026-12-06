// A read-only helper: taking the object and only reading it adds no attribute.
export function read(target: Record<string, string>): string {
  return target.title ?? '';
}
