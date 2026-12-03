// Info Board fixture: the component props are interfaces, so every stamped
// field is a PropertySignature. The generated registry keeps the real mixed
// shape - a `factory` leaf and a `sid` leaf in the same object.
export interface Entry {
  id: string;
  title: string;
}

export interface Row {
  symbol: string;
  price: number;
}

export interface SparkPoint {
  openTime: number;
  close: number;
}
