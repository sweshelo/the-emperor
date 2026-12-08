/**
 * 名前で指定できる規定のデッキと、そのデッキを回すルーチンの対応。
 *
 * モデル側のデッキ指定（ワーカーの modelDecks）、同じデッキでの評価、模倣学習のデータ作りで共通に使う。
 * 新しい色のデッキとルーチンを足すときは、ここに 1 行ずつ足す。
 */
import type { Agent } from './agents';
import type { DeckList } from './decks';
import { RED_MONO_DECK, RoutineAgent, STRICT_PERSONALITY, samplePersonality } from './routine';
import {
  GREEN_MONO_DECK,
  GreenRoutineAgent,
  STRICT_GREEN_PERSONALITY,
  sampleGreenPersonality,
} from './routine-green';
import {
  HITOMI_DEMETER_DECK,
  HitomiRoutineAgent,
  STRICT_HITOMI_PERSONALITY,
  sampleHitomiPersonality,
} from './routine-hitomi';
import {
  BLUE_MONO_DECK,
  BlueRoutineAgent,
  STRICT_BLUE_PERSONALITY,
  sampleBluePersonality,
} from './routine-blue';

export const NAMED_DECKS: Record<string, DeckList> = {
  red: RED_MONO_DECK,
  green: GREEN_MONO_DECK,
  hitomi: HITOMI_DEMETER_DECK,
  blue: BLUE_MONO_DECK,
};

export interface RoutineDef {
  /** ワーカーの相手名（`${name}-strict` で性格を固定） */
  name: string;
  /** このルーチンが回すデッキ（NAMED_DECKS の名前） */
  deck: string;
  /** strict: 性格を固定（評価用）。false: 試合ごとに性格を抽選 */
  make: (strict: boolean) => Agent;
}

export const ROUTINES: RoutineDef[] = [
  {
    name: 'routine',
    deck: 'red',
    make: strict => new RoutineAgent(strict ? STRICT_PERSONALITY : samplePersonality()),
  },
  {
    name: 'routine-green',
    deck: 'green',
    make: strict => new GreenRoutineAgent(strict ? STRICT_GREEN_PERSONALITY : sampleGreenPersonality()),
  },
  {
    name: 'routine-hitomi',
    deck: 'hitomi',
    make: strict => new HitomiRoutineAgent(strict ? STRICT_HITOMI_PERSONALITY : sampleHitomiPersonality()),
  },
  {
    name: 'routine-blue',
    deck: 'blue',
    make: strict => new BlueRoutineAgent(strict ? STRICT_BLUE_PERSONALITY : sampleBluePersonality()),
  },
];

export function findRoutine(name: string): RoutineDef | undefined {
  return ROUTINES.find(r => r.name === name);
}

export function namedDeck(name: string): DeckList {
  const d = NAMED_DECKS[name];
  if (!d) throw new Error(`unknown deck name: ${name}（${Object.keys(NAMED_DECKS).join(', ')}）`);
  return d;
}
