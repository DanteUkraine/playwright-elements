import { View } from './View';

// `{...{ row }}` passes `row` itself, not a props object that happens to hold it.
export function Child({ row }: { row: { id: string } }) {
  return <View {...{ row }} />;
}
