/** A twelve-line JSX factory: JSX is a syntax, not a framework. */
export interface VNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: readonly unknown[];
}

export const h = (tag: string, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
  tag,
  props: props ?? {},
  children,
});
