/**
 * 有利さの式 Φ(s)：盤面の基本的な材料の重み付き和で、あるプレイヤーの勝ちやすさ（対数オッズ）を表す。
 *
 * 材料はすべて「自分 − 相手」の差（手番・先攻は 1/0）。係数は自己対戦の局面と勝敗から
 * python/fit_potential.py で当てはめ、JSON（{ features, w, b }）で読み込む。
 *
 * BP は和ではなく「相手のどのユニットよりも BP が高いユニットの数」で表す。
 * ブロックするユニットは受ける側が選べるため、意味を持つのは一番強いユニットとの比較になる。
 * - 相手のどのユニットよりも強いユニットは、ブロックされても勝つので、相手はアタックをスルーするしかない
 * - それがレベル 2 以上なら、ブロックに勝つとオーバークロックで再アタックできるので、さらに脅威になる
 * - 相手側にそういうユニットが 1 体いると、こちらのアタックは通らない（壁）
 */
import { readFileSync } from 'node:fs';
import type { Core } from '@/package/core/index';
import type { Player } from '@/package/core/class/Player';
import type { Unit } from '@/package/core/class/card';

export const POTENTIAL_FEATURES = [
  'life', // ライフ 1 点
  'life_x_round', // ライフ 1 点 × (ラウンド / 10)。10 ラウンド目の終わりはライフの多い方が勝つ
  'units', // ユニット 1 体
  'dominant', // 相手のどのユニットよりも BP が高いユニット 1 体（相手にとっての壁を含む）
  'dominant_lv2', // そのうちレベル 2 以上（ブロックに勝つとオーバークロックで再アタック）
  'dominant_active', // そのうち行動可能（このターンにアタックできる）
  'hand', // 手札 1 枚
  'trigger', // トリガーゾーン 1 枚
  'joker', // ジョーカーゲージ 10%
  'cpmax', // CP 最大値 1
  'my_turn', // 自分の手番
  'first', // 自分が先攻
] as const;

/** side のユニットのうち、other のどのユニットよりも BP が高いもの */
function dominantUnits(side: Player, other: Player): Unit[] {
  const best = Math.max(0, ...other.field.map(u => u.currentBP));
  return side.field.filter(u => u.currentBP > best);
}

/** playerId から見た材料（POTENTIAL_FEATURES の順） */
export function potentialFeatures(core: Core, playerId: string): number[] {
  const me = core.players.find(p => p.id === playerId);
  const opp = core.players.find(p => p.id !== playerId);
  if (!me || !opp) return POTENTIAL_FEATURES.map(() => 0);
  const myDom = dominantUnits(me, opp);
  const oppDom = dominantUnits(opp, me);
  const count = (us: Unit[], f: (u: Unit) => boolean): number => us.filter(f).length;
  const lifeDiff = me.life.current - opp.life.current;
  return [
    lifeDiff,
    (lifeDiff * core.round) / 10,
    me.field.length - opp.field.length,
    myDom.length - oppDom.length,
    count(myDom, u => u.lv >= 2) - count(oppDom, u => u.lv >= 2),
    count(myDom, u => u.active) - count(oppDom, u => u.active),
    me.hand.length - opp.hand.length,
    me.trigger.length - opp.trigger.length,
    (me.joker.gauge - opp.joker.gauge) / 10,
    me.cp.max - opp.cp.max,
    core.turn > 0 && core.getTurnPlayer().id === me.id ? 1 : 0,
    core.players[core.firstPlayerIndex]?.id === me.id ? 1 : 0,
  ];
}

export interface Potential {
  features: string[];
  w: number[];
  b: number;
}

const isPotential = (v: unknown): v is Potential =>
  typeof v === 'object' &&
  v !== null &&
  'features' in v &&
  Array.isArray(v.features) &&
  'w' in v &&
  Array.isArray(v.w) &&
  'b' in v &&
  typeof v.b === 'number';

/** 係数を読み込む。材料の並びが現在のコードと違えば失敗する */
export function loadPotential(path: string): Potential {
  const v: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  if (!isPotential(v)) throw new Error(`${path} は有利さの式の係数ではありません`);
  if (JSON.stringify(v.features) !== JSON.stringify(POTENTIAL_FEATURES)) {
    throw new Error(`${path} の材料の並びが現在のコードと違います: ${v.features.join(',')}`);
  }
  return v;
}

/** playerId から見た Φ(s)（勝ちやすさの対数オッズ） */
export function potential(pot: Potential, core: Core, playerId: string): number {
  const x = potentialFeatures(core, playerId);
  return x.reduce((s, xi, i) => s + xi * (pot.w[i] ?? 0), pot.b);
}
