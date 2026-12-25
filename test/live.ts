// Asks the real servers with a made-up key. "unauthorized" proves that the addresses and the answers are still as expected.
import { ThailandPost, ThailandPostError } from '../src/index.ts';

const post = new ThailandPost({ apiKey: 'not-a-real-key' });
for (const [name, call] of [['track', () => post.track('RC338848854TH')], ['webhook', () => post.subscribe('RC338848854TH')]] as const) {
  const code = await call().then(() => 'success', (e) => (e instanceof ThailandPostError ? `${e.code} (${e.message})` : String(e)));
  console.log(name, code);
  if (!code.startsWith('unauthorized')) process.exitCode = 1;
}
