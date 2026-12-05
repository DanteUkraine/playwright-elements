import { testIdProps } from "@playwright-elements/testids";
import { retryId } from "./testIds/declarations";

export default function App() {
  return <h1 {...testIdProps(retryId("w1"))}>Ready</h1>;
}

