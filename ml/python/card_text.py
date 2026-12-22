"""カードの効果文の下ごしらえ（学習の埋め込み embed_cards.py と、ビューアの近さ ml/lab/similarity.py で共通）。

括弧書き（（）・()）の扱い
- 消す: キーワードの説明（【貫通】（…）など。キーワード名と重複）と、どのカードでも同じルールの説明
  （手札の上限・ウィルス・神託・デスカウンター・自分へのライフダメージでジョーカーゲージが増えない・ライフの上限・【複製】・【特殊召喚】）
- 括弧だけ外して残す: それ以外。そのカードの特例（N回使えるインターセプト、1ターンに1度、アトゥムの CP の上限、ハーピーの例外など）
  「1ターンに1度」は起動の能力の説明。能力名が「起動」でないカードもある（妲己など）ので、そろえ方は別に検討する
<span class="font_p">［▲N］</span>（紫ゲージ条件の印）はタグだけ外して ［▲N］ を残す。
"""

from __future__ import annotations

import re

# 括弧の中身がこれに当たれば、ルールの説明なので消す
RULE_NOTES = (
    r"^手札が上限を超える場合",
    r"^進化、撤退する事ができず",
    r"^奇跡を発動すると【神託】は取り除かれる",
    r"^デスカウンターが\d+になると破壊される",
    r"^この能力はこのユニットがフィールドに出た時に付与される。?$",
    # 以下もカード固有ではなく、どのカードでも同じルールの説明
    r"ライフダメージでジョーカーゲージは増えない",
    r"^ライフは\d+以上にはならない",
    r"^フィールドにいるユニットを参照し、同じものを【特殊召喚】する",  # 【複製】の説明
    r"^ユニットがフィールドに出た時の効果は発動しない",  # 召喚術などの【特殊召喚】の説明
)
# 直前がキーワード（【…】）でも、そのカードの特例なので残すもの
KEEP_AFTER_KEYWORD: tuple[str, ...] = ()

PAREN = re.compile(r"（([^（）]*)）|\(([^()]*)\)")


def note_action(before: str, inner: str) -> str:
    """括弧書き 1 つの扱い。"drop"（消す）か "keep"（括弧を外して残す）"""
    if any(re.search(p, inner) for p in RULE_NOTES):
        return "drop"
    if any(re.search(p, inner) for p in KEEP_AFTER_KEYWORD):
        return "keep"
    # キーワード名の直後の説明（【貫通】（…）、【次元干渉／コスト3】(…)）
    if before.rstrip().endswith("】"):
        return "drop"
    return "keep"


def strip_notes(text: str) -> str:
    """括弧書きを上の決まりで消すか括弧を外し、紫ゲージの印のタグを外す"""
    t = re.sub(r"<span[^>]*>(.*?)</span>", r"\1", text, flags=re.S)
    t = re.sub(r"<[^>]+>", "", t)

    # 残す注記は括弧の位置から抜き、その文の終わり（次の「。」か行末）の後ろに独立した文として置く
    out: list[str] = []
    pending: list[str] = []
    pos = 0
    for m in PAREN.finditer(t):
        inner = m.group(1) if m.group(1) is not None else m.group(2)
        out.append(t[pos : m.start()])
        pos = m.end()
        if note_action(t[: m.start()], inner) == "keep":
            pending.append(inner.strip().rstrip("。") + "。")
        # 括弧の後ろの文の終わりまで進めてから、たまった注記を出す
        end = _sentence_end(t, pos)
        if pending and (end == len(t) or not PAREN.search(t[pos:end])):
            out.append(t[pos:end])
            pos = end
            head = "".join(out).rstrip(" 　")
            if head and not head.endswith(("。", "\n")):
                out.append("。")
            out.extend(pending)
            pending = []
    out.append(t[pos:])
    t = "".join(out)
    t = re.sub(r"。。+", "。", t)
    return t


def _sentence_end(t: str, pos: int) -> int:
    """pos 以降で最初の「。」の直後か、行末の位置"""
    for i in range(pos, len(t)):
        if t[i] == "。":
            return i + 1
        if t[i] == "\n":
            return i
    return len(t)


def embed_text(text: str, name: str) -> str:
    """学習の埋め込みに使う文：能力名の行（■…）・カード名を除き、括弧書きを整え、改行を空白に"""
    t = re.sub(r"^■[^\n]*$", "", strip_notes(text), flags=re.M)
    if name:
        t = t.replace(name, "")
    return re.sub(r"\s+", " ", t).strip()
