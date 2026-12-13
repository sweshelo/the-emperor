// Record only the brightness patterns of UI lettering, never card art.
import { frames } from './vision';
const labels: Record<string, string> = {};
async function capture(
  movie: string,
  t: number,
  locations: [string, number, number, number, number][],
) {
  for await (const f of frames('ml/movies/' + movie + '.mp4', t, 60, 1 / 60)) {
    for (const [name, x, y, w, h] of locations) {
      const data = [];
      for (let j = y; j < y + h; j++)
        for (let i = x; i < x + w; i++) data.push(f[(j * 640 + i) * 3 + 1] ?? 0);
      labels[name] = Buffer.from(data).toString('base64');
    }
  }
}
await capture('神獣', 97.2, [
  ['ファラオ', 423, 213, 60, 7],
  ['宝石獣カーバンくん', 248, 222, 60, 7],
]);
await capture('怒らせるな', 217.2, [
  ['ブラック白虎', 210, 117, 60, 7],
  ['見習い魔導士リーナ', 43, 208, 60, 7],
  ['BLOCK', 208, 100, 56, 13],
]);
await capture('怒らせるな', 104.4, [['シザードール', 338, 118, 60, 7]]);
await capture('神獣', 105.5, [['ファラオ/2', 501, 207, 60, 7]]);
await capture('神獣', 29.3, [['MULLIGAN', 268, 169, 105, 9]]);
await capture('赤紫悪魔', 149.5, [
  ['舞踏のクロエ', 423, 213, 60, 7],
  ['道化師メイ', 338, 119, 60, 7],
  ['暴虐王バアル', 248, 222, 60, 7],
]);
await capture('赤紫悪魔', 192.05, [['EVOLVE', 243, 188, 152, 28]]);
await Bun.write(import.meta.dir + '/labels.json', JSON.stringify(labels, null, 2) + '\n');
