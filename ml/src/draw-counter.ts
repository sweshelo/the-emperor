/**
 * プレイヤーごとの「引いた枚数」と「手札の上限などで引けなかった回数」を数える。
 *
 * Player.draw（ターン始めのドローも効果のドローも通る）を一度だけ包む。数はプレイヤーのオブジェクトごとなので、
 * sandbox の restore で作った盤面（読みの打ち切り試合）では 0 から数え直しになる。
 */
import { Player } from '@/package/core/class/Player';

export interface DrawCount {
  /** 手札が増えたドロー */
  draws: number;
  /** 引こうとして手札が増えなかった回数（手札の上限など） */
  capped: number;
}

const counts = new WeakMap<Player, DrawCount>();
let installed = false;

/** 数え始める（何度呼んでもよい） */
export function installDrawCounter(): void {
  if (installed) return;
  installed = true;
  const orig = Player.prototype.draw;
  Player.prototype.draw = function (this: Player, allowOverflow: boolean = false) {
    const c = counts.get(this) ?? { draws: 0, capped: 0 };
    counts.set(this, c);
    const before = this.hand.length;
    const res = orig.call(this, allowOverflow);
    if (this.hand.length > before) c.draws++;
    else c.capped++;
    return res;
  };
}

export function drawCount(player: Player): DrawCount {
  return counts.get(player) ?? { draws: 0, capped: 0 };
}
