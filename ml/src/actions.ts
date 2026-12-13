/**
 * メインフェイズの合法手列挙。
 * the-fool の message-handler が受信時に行っている検証を、送信前に再現する。
 */
import type { Core } from '@/package/core/index';
import type { Player } from '@/package/core/class/Player';
import { Evolve, Unit, type Card } from '@/package/core/class/card';
import { Joker } from '@/package/core/class/card/Joker';
import type { Message } from '@/submodule/suit/types/message/message';
import type { Payload } from '@/submodule/suit/types/message/payload';
import { JOKER_GAUGE_AMOUNT } from '@/submodule/suit/constant/joker';
import type { CandidateSpec } from './encode';

/** 診断用: ML_NO_WITHDRAW=1 で撤退を合法手から外す（撤退の癖が負けの原因かを確かめる） */
const NO_WITHDRAW = process.env.ML_NO_WITHDRAW === '1';

export interface MainAction {
  spec: CandidateSpec;
  message: Message;
}

const toMessage = (payload: Payload): Message => ({
  action: { handler: 'core', type: 'game' },
  payload,
});

function canAttack(core: Core, unit: Unit): boolean {
  if (unit.hasKeyword('行動制限') || unit.hasKeyword('攻撃禁止') || !unit.active) return false;
  if (core.room.rule.system.handicap.attack && core.round === 1 && core.turn === 1) return false;
  return true;
}

function canBoot(core: Core, unit: Unit): boolean {
  const isBootable = unit.catalog.isBootable;
  if (typeof isBootable !== 'function' || unit.isBooted) return false;
  const alreadyBooted = core.histories.some(
    h => h.action === 'boot' && h.card.id === unit.id && h.generation === unit.generation
  );
  if (alreadyBooted) return false;
  try {
    return isBootable(core, unit) === true;
  } catch {
    return false;
  }
}

function canJoker(core: Core, player: Player, joker: Joker): boolean {
  // ジョーカーは 1 ターンに 1 回（Joker.isAvailable と同じ。サーバーの JokerDrive は確かめない）
  if (core.histories.some(h => h.action === 'joker')) return false;
  const isInHand = player.hand.some(c => c.id === joker.id);
  if (!isInHand) {
    const gauge = joker.catalog.gauge;
    if (!gauge || player.joker.gauge < JOKER_GAUGE_AMOUNT[gauge]) return false;
  }
  if (player.cp.current < joker.catalog.cost) return false;
  try {
    return joker.catalog.checkJoker?.(player, core) ?? false;
  } catch {
    return false;
  }
}

export interface EnumerateOptions {
  /** 手札を捨てる候補も出す。true: 手札の全部（ルール型）、'valuable': 捨てる価値のあるカードだけ（モデル） */
  discard?: boolean | 'valuable';
}

const GARP = '2-3-230';

/**
 * 捨てる価値のある手札（ユーザー: バリューがある時だけ）。
 * - インターセプト: 手札のガープで、捨札から Lv+2 でトリガーゾーンへ拾い直せる（Lv3 のキングオブキングスなど）
 * ユニットは出さない（ユーザー: 捨てるくらいなら軽減に回したほうがよい。軽減でも捨札に行くので、至上のコレクターの種族も足せる）
 */
export function valuableDiscards(player: Player): Card[] {
  const garp = player.hand.some(c => c.catalog.id === GARP);
  if (!garp) return [];
  return player.hand.filter(c => !(c instanceof Joker) && c.catalog.type === 'intercept');
}

export function enumerateMainActions(core: Core, player: Player, opts: EnumerateOptions = {}): MainAction[] {
  const rule = core.room.rule;
  const actions: MainAction[] = [];
  const pid = player.id;

  // 召喚・進化
  for (const card of player.hand) {
    if (!(card instanceof Unit)) continue;
    if (card.delta.some(d => d.effect.type === 'banned')) continue;
    const mitigate = player.trigger.some(
      c => c.catalog.color === card.catalog.color && (c.catalog.type === 'advanced_unit' || c.catalog.type === 'unit')
    );
    if (card.currentCost - (mitigate ? 1 : 0) > player.cp.current) continue;

    if (card instanceof Evolve) {
      // 進化: 同色・ウィルス以外・進化禁止なし（the-magician の UnitView と同じ条件）
      for (const source of player.field) {
        const isVirus = source.catalog.species?.includes('ウィルス') ?? false;
        if (source.catalog.color !== card.catalog.color || isVirus || source.hasKeyword('進化禁止')) continue;
        actions.push({
          spec: { kind: 'evolve', card, card2: source },
          message: toMessage({ type: 'EvolveDrive', player: pid, target: card, source }),
        });
      }
      continue;
    }

    if (player.field.length >= rule.player.max.field) continue;
    actions.push({
      spec: { kind: 'drive', card },
      message: toMessage({ type: 'UnitDrive', player: pid, target: card }),
    });
  }

  // オーバーライド（同名カード2枚、受け皿がLv3未満）
  // 受け皿は一番レベルの高いもの、捨てるのは一番低いもの（逆にすると上げたレベルが捨札に行く）
  const seen = new Set<string>();
  for (const card of player.hand) {
    if (card instanceof Joker || seen.has(card.catalog.name)) continue;
    const same = player.hand
      .filter(c => c.catalog.name === card.catalog.name && !(c instanceof Joker))
      .sort((a, b) => b.lv - a.lv);
    const parent = same.find(c => c.lv < 3);
    // Lv3 のカードは捨てない（受け皿にもならないので、重ねる相手がいなければ候補にしない）
    const target = [...same].reverse().find(c => c.id !== parent?.id && c.lv < 3);
    if (!parent || !target) continue;
    seen.add(card.catalog.name);
    actions.push({
      spec: { kind: 'override', card: parent, card2: target },
      message: toMessage({ type: 'Override', player: pid, parent, target }),
    });
  }

  // トリガーゾーンにセット
  if (player.trigger.length < rule.player.max.trigger) {
    for (const card of player.hand) {
      if (card instanceof Joker) continue;
      actions.push({
        spec: { kind: 'triggerSet', card },
        message: toMessage({ type: 'TriggerSet', player: pid, target: card }),
      });
    }
  }

  // アタック・起動・撤退
  for (const unit of player.field) {
    if (canAttack(core, unit)) {
      actions.push({
        spec: { kind: 'attack', card: unit },
        message: toMessage({ type: 'Attack', player: pid, target: unit }),
      });
    }
    if (canBoot(core, unit)) {
      actions.push({
        spec: { kind: 'boot', card: unit },
        message: toMessage({ type: 'Boot', player: pid, target: unit }),
      });
    }
    const isVirus = unit.catalog.species?.includes('ウィルス') ?? false;
    if (!unit.hasKeyword('撤退禁止') && !isVirus && !NO_WITHDRAW) {
      actions.push({
        spec: { kind: 'withdraw', card: unit },
        message: toMessage({ type: 'Withdrawal', player: pid, target: unit }),
      });
    }
  }

  // ジョーカー
  const jokers = new Map<string, Joker>();
  for (const j of player.joker.card) jokers.set(j.id, j);
  for (const c of player.hand) if (c instanceof Joker) jokers.set(c.id, c);
  for (const joker of jokers.values()) {
    if (!canJoker(core, player, joker)) continue;
    actions.push({
      spec: { kind: 'joker', card: joker },
      message: toMessage({ type: 'JokerDrive', player: pid, target: joker }),
    });
  }

  // 手札を捨てる（ジョーカー以外）
  if (opts.discard) {
    const pool = opts.discard === 'valuable' ? valuableDiscards(player) : player.hand;
    for (const card of pool) {
      if (card instanceof Joker) continue;
      actions.push({
        spec: { kind: 'discard', card },
        message: toMessage({ type: 'Discard', player: pid, target: card }),
      });
    }
  }

  // ターン終了（常に合法）。ジョーカーゲージは残り時間比で増えるため中間値を渡す
  actions.push({
    spec: { kind: 'turnEnd' },
    message: toMessage({ type: 'TurnEnd', remainingTime: rule.system.turnTime / 2 }),
  });

  return actions;
}
