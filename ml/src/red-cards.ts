/**
 * 赤単ルーチンのカード定義と、効果ダメージ・進化元の判定。
 * ルーチン本体（routine.ts）とターン内の展開の探索（routine-red-plan.ts）から使う。
 */
import { Card, Evolve, Unit } from '@/package/core/class/card';
import { idOf } from './routine-common';

/** カードID */
export const RED = {
  feria: '1-2-011', // 献身のフェリア
  flamey: '1-4-103', // 火精フレイミー
  astaroth: '1-4-208', // 魔軍総帥アスタロト
  heatDragon: '2-0-001', // ヒートドラゴン
  lilith: '2-0-306', // 夜魔女王リリス（進化）
  ra: '2-1-005', // 太陽神ラー（進化）
  kabuto: '2-3-101', // カブト姫
  asmodeus: '2-3-107', // 絶魔王アスモデウス
  kali: '2-3-206', // 爆裂女神カーリー
  wiener: 'SP-001', // デビルウィンナー
  sacrifice: '1-2-068', // 人身御供
  visitor: '2-0-045', // 愛しき来訪者
  journey: '2-3-027', // ノンストップジャーニー
  grimoire: 'SP-021', // 紅蓮の魔導書
  tower: '奥義・タワーエグゼクト',
  twinkle: 'ティンクル×リンク',
} as const;

export const isRed = (c: Card): boolean => c.catalog.color === 1;
const PROBLEM_KEYWORDS = ['秩序の盾', '王の治癒力', '不滅'] as const;
export const isProblem = (u: Unit): boolean =>
  !u.hasKeyword('加護') && (PROBLEM_KEYWORDS.some(k => u.hasKeyword(k)) || u.catalog.name.includes('ジャンヌダルク'));

/** 効果ダメージを受けず、その分 BP が上がるユニット（戦女神ジャンヌダルク。【沈黙】中は除く）。焼くと強くなるので狙わない */
export const absorbsDamage = (u: Unit): boolean =>
  !u.hasKeyword('沈黙') && u.catalog.ability.includes('効果によるダメージを受けず');

/**
 * 自分の効果ダメージ dmg が効かない相手（エンジンの damage.ts と同じ判定）。
 * 【不滅】、【秩序の盾】（相手の効果ダメージ）、【王の治癒力】（BP がダメージより大きい）、ジャンヌダルク（吸収）
 */
export const ignoresDamage = (u: Unit, dmg: number): boolean =>
  u.hasKeyword('不滅') ||
  u.hasKeyword('秩序の盾') ||
  (u.hasKeyword('王の治癒力') && u.currentBP > dmg) ||
  absorbsDamage(u);

/** 効果ダメージの対象候補（効かない相手を除く。それしかいなければ、吸収して強くなる相手だけは避ける） */
export const damageTargets = (targets: Unit[], dmg: number): Unit[] => {
  const ok = targets.filter(u => !ignoresDamage(u, dmg));
  if (ok.length) return ok;
  const harmless = targets.filter(u => !absorbsDamage(u));
  return harmless.length ? harmless : targets;
};

/** 進化元としての優先度（大きいほど先に使う）。進化ユニットの上には重ねない */
export function baseScore(u: Unit): number {
  if (u instanceof Evolve) return -1;
  const id = idOf(u);
  const active = u.active ? 0.5 : 0;
  if (id === RED.kabuto) return (u.isCopy ? 6 : 5) + active;
  if (id === RED.wiener) return 4 + active;
  if (id === RED.heatDragon) return 3 + active;
  if (id === RED.flamey) return 2 + active;
  if (id === RED.feria) return 0.2;
  if (id === RED.kali || id === RED.astaroth || id === RED.asmodeus) return -1;
  return 1 + active;
}

