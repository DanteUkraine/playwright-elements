import Icon from './icon.svg';

export default function Home() {
  return (
    <main {...testIdProps('renamed.main')}>
      <Icon />
    </main>
  );
}
