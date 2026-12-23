import { Lane } from '../components/Lane';

// Rendered per request: the server reads the lane flag at run time, not at build time.
export const getServerSideProps = async () => ({ props: {} });

export default function Legacy() {
  return (
    <main {...testIdProps('legacy.main')}>
      <Lane level={1} />
    </main>
  );
}
