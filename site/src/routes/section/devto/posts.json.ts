import { exportDevto } from '../../../lib/devto';

export async function GET() {
  const { data } = await exportDevto();
  return new Response(`${JSON.stringify(data, null, 2)}\n`, { headers: { 'Content-Type': 'application/json' } });
}
