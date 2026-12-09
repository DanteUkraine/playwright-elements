import { testIdProps } from '@playwright-elements/testids';
import { panel } from './testIds/declarations';

// Every member below reuses the removed declaration's name. A member declares a
// shape; only the stamp reads the binding.
interface FrameProps {
  panel: string;
}

class Frame {
  panel = 'inner';
}

export default function App() {
  const props: FrameProps = { panel: 'a' };
  const frame = new Frame();
  return (
    <h1 {...testIdProps(panel)} title={`${props.panel}-${frame.panel}`}>
      Ready
    </h1>
  );
}
