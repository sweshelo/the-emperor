export function hud(f: Uint8Array, t: number) {
  let cp = 0,
    hand = 0;
  for (let i = 0; i < 12; i++) {
    const p = (10 * 640 + 233 + 6 * i) * 3;
    if ((f[p] ?? 0) < 180 || (f[p + 1] ?? 0) > 95) break;
    cp++;
  }
  for (let i = 0; i < 7; i++) {
    const p = (23 * 640 + 214 + 10 * i) * 3;
    if ((f[p + 1] ?? 0) < 75) break;
    hand++;
  }
  const digits = [];
  for (let y = 21; y <= 32; y++)
    for (let x = 373; x < 406; x++) {
      const p = (640 * y + x) * 3;
      digits.push((f[p] ?? 0) > 190 && (f[p + 2] ?? 0) > 155 ? 1 : 0);
    }
  return { t, cp, hand, digits };
}
export type Hud = ReturnType<typeof hud>;
export function sameClock(a: Hud, b: Hud) {
  let diff = 0,
    ink = 0;
  for (let i = 0; i < a.digits.length; i++) {
    if (a.digits[i] !== b.digits[i]) diff++;
    ink += a.digits[i] ?? 0;
  }
  return ink > 30 && ink < 230 && diff < 18;
}
