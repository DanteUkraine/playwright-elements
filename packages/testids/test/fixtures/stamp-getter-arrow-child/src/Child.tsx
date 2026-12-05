import { View } from './View';

// The props object is forwarded whole, so the value the read sees is the one the
// grandparent passed under the same name.
export function Child(props: { row: { id: string } }) {
  return <View {...props} />;
}
