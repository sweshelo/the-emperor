import catalog from '../../../suit/catalog/catalog.json';

const jobs = new Map<string, string[]>();
for (const c of catalog) {
  if (!c.img?.includes('large_card/card_large_')) continue;
  if (!/^[\p{L}\d＜＞・_-]+$/u.test(c.id)) throw Error(c.id);
  const url =
    'https://coj.sega.jp/player/img' + c.img.replace('large_card/card_large_', 'thum/thum_');
  const paths = jobs.get(url) ?? [];
  paths.push('ml/data/thum/' + c.id + '.jpg');
  jobs.set(url, paths);
}
const queue = jobs.entries();
let count = 0,
  failed = 0;
async function worker() {
  for (const [url, paths] of queue) {
    const files = paths.map((p) => Bun.file(p));
    let bytes = await files.find((f) => f.size > 0)?.bytes();
    if (!bytes) {
      for (let i = 0; i < 3; i++) {
        await Bun.sleep(150 * 4 ** i);
        try {
          const r = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
          if (r.status === 404) break;
          if (!r.ok) throw Error(String(r.status));
          const data = new Uint8Array(await r.arrayBuffer());
          if (data[0] === 255 && data[1] === 216 && data.at(-1) === 217) {
            bytes = data;
            break;
          }
        } catch (e) {
          if (i === 2) console.error(url, e);
        }
      }
    }
    if (!bytes) {
      failed++;
      console.error('missing', url);
      continue;
    }
    for (const file of files) if (!file.size) await Bun.write(file, bytes);
    count += paths.length;
    if (count % 100 === 0) console.log(count);
  }
}
await Promise.all([worker(), worker(), worker()]);
console.log({ count, failed });
if (failed) process.exitCode = 1;
