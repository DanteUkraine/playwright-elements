import { stamp } from './barrel';

export default function App() {
  return <h1 {...stamp('app-hero')}>Ready</h1>;
}
