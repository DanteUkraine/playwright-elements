import { BoardGrid } from './components/BoardGrid';

const cards = [
  { id: 'a', label: 'Alpha' },
  { id: 'b', label: 'Bravo' },
  { id: 'c', label: 'Charlie' },
];

export default function App() {
  return <BoardGrid initial={cards} />;
}
