"""カード同士の「効果が近い」の計算と評価。

  ml/.venv-cuda/Scripts/python.exe ml/lab/similarity.py --eval    # 方式ごとの評価だけ
  （表の書き出しは build_neighbors.py がこのモジュールを使って行う）

方式
- e5     : 文章の埋め込み（multilingual-e5-small）。能力名（■…）・括弧の注記・カード名を除き、数字を N にした本文で取る
- ngram  : 本文の文字 n-gram（2〜4）の TF-IDF。COJ の効果文は定型句が多いので、言い回しの一致がそのまま効く
- struct : LLM が構造化した効果（いつ・誰が・何を・どちら側に）の TF-IDF
- mix    : 上の 3 つを方式ごとに標準化して足したもの（既定）

評価
- similarity-cases.json の正解例の順位
- 効果の系統（下の FAMILIES の正規表現）が同じカードが上位 10 枚に入る割合。どの方式とも独立に決めた目安だが、
  文字の一致を見る ngram には少し有利
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

import numpy as np

ML = Path(__file__).resolve().parents[1]
LAB = ML / "lab"
sys.path.insert(0, str(ML / "python"))

from card_text import strip_notes  # noqa: E402

FAMILIES: dict[str, str] = {
    "トリガー破壊": r"トリガーゾーンにある.{0,12}破壊",
    "デッキから特殊召喚": r"デッキから.{0,40}【特殊召喚】",
    "捨札から回収": r"捨札にある.{0,40}手札に加える",
    "デッキからサーチ": r"デッキから.{0,40}手札に加える",
    "行動権消費": r"行動権を消費",
    "行動権回復": r"行動権を回復",
    "ハンデス": r"対戦相手は自分の手札を|対戦相手の手札を.{0,12}捨",
    "ドロー": r"カードを\d枚引く",
    "CP 増加": r"CPを\+",
    "CP 減少": r"CPを-",
    "ダメージ": r"\d+ダメージを与える",
    "相手の破壊": r"対戦相手の.{0,40}破壊する",
    "消滅": r"消滅させる",
    "デッキに戻す": r"デッキに戻す",
    "手札に戻す": r"手札に戻す",
    "レベル上げ": r"レベルを\+",
    "ライフ回復": r"ライフを\+",
    "紫ゲージ": r"紫ゲージ",
    "沈黙": r"【沈黙】",
    "呪縛": r"【呪縛】",
    "ウィルス": r"ウィルス",
    "ジョーカーゲージ": r"ジョーカーゲージを",
    "BP 上げ": r"BPを\+",
    "BP 下げ": r"BPを-",
    "自分にライフダメージ": r"あなたは\d+ライフダメージ",
}


def normalize_text(text: str, name: str) -> str:
    """効果の比較に関係ない部分を落とす：能力名の行（■…）、括弧の注記、カード名。数字は N にそろえる。"""
    return canonical(pre_normalize(re.sub(r"^■[^\n]*$", "", text, flags=re.M), name))


def pre_normalize(t: str, name: str) -> str:
    """文に分ける前にやる部分：括弧の注記・タグ・カード名を落とし、「そのユニット」を言い直す（行の中を見るため）"""
    # 紫ゲージの増減の印（<span class="font_p">［▲3］</span>）は短い印にする（タグの文字列が紫のカード同士を近づけすぎる）
    t = re.sub(r"<span[^>]*>\s*［([▲▼])\d+］\s*</span>", r"\1", t)
    # 括弧書きは学習の埋め込みと同じ決まり（ml/python/card_text.py）：説明は消し、効果を変えるものは括弧を外して残す
    t = strip_notes(t)
    if name:
        t = t.replace(name, "")
    # 「ユニットがフィールドに出た時」の効果で、選ぶより前の「そのユニット」は出たユニットのこと。言い方をそろえる
    lines = []
    for line in t.split("\n"):
        if re.match(r"^[▲▼]?[^。]*ユニットがフィールドに出た時、", line):
            head, sep, rest = line.partition("選")
            line = head.replace("そのユニット", "フィールドに出たユニット") + sep + rest
        lines.append(line)
    return "\n".join(lines)


def canonical(t: str) -> str:
    # 同じ意味の言い回しをそろえる（「全ての〜ゾーン」＝「お互いの〜ゾーン…を全て」など）
    t = re.sub(r"(?<![のてた])全ての(トリガーゾーン|フィールド|手札|捨札)にある(カード|ユニット)を", r"お互いの\1にある\2を全て", t)
    t = re.sub(r"(?<![のてた])全てのユニット", "お互いの全てのユニット", t)
    t = t.replace("あなたと対戦相手の", "お互いの")
    t = re.sub(r"\d+", "N", t)
    return re.sub(r"\s+", " ", t).strip()


def load_rows() -> list[dict]:
    rows = [r for r in json.loads((ML / "cards" / "cards.json").read_text(encoding="utf-8"))["rows"] if r["text"].strip()]
    abil: dict[str, list[dict]] = {}
    for f in sorted((ML / "cards" / "llm").glob("*.out.jsonl")):
        for line in f.read_text(encoding="utf-8").splitlines():
            if line.strip():
                v = json.loads(line)
                abil[v["id"]] = v.get("abilities", [])
    raw = json.loads((ML.parent / "suit" / "catalog" / "catalog.json").read_text(encoding="utf-8"))
    catalog = {c["id"]: c for c in (raw if isinstance(raw, list) else raw.get("cards", list(raw.values())))}
    for r in rows:
        r["abilities"] = abil.get(r["id"], [])
        r["norm"] = normalize_text(r["text"], r["name"])
        c = catalog.get(r["id"], {})
        r["color"] = c.get("color")
        r["species"] = list(c.get("species") or [])
    return rows


def struct_tokens(abilities: list[dict]) -> list[str]:
    out: list[str] = []
    for a in abilities:
        timings = a.get("timings") or ["none"]
        effects = a.get("effects") or ["none"]
        neg = set(a.get("negative") or [])
        subj = a.get("subject", "none")
        side = a.get("side", "none")
        for t in timings:
            out.append(f"t:{t}")
            out.append(f"t:{t}/s:{subj}")
            for e in effects:
                # 効果のかかる側（自分に不利な効果は own）も区別する
                who = "own" if e in neg else side
                out += [f"e:{e}", f"te:{t}>{e}", f"ew:{e}@{who}"]
        for k in a.get("keywords") or []:
            out.append(f"k:{k}")
        if a.get("abilityClass", "none") != "none":
            out.append(f"c:{a['abilityClass']}")
    return out


def cosine_matrix(x: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(x, axis=1, keepdims=True)
    x = x / np.maximum(n, 1e-9)
    return x @ x.T


def sim_e5(rows: list[dict], device: str = "cpu", raw: bool = False) -> np.ndarray:
    """raw=True は以前の方式（能力名を含む本文そのまま）。比較用"""
    from sentence_transformers import SentenceTransformer

    model = SentenceTransformer("intfloat/multilingual-e5-small", device=device)
    texts = [re.sub(r"\s+", " ", r["text"]).strip() if raw else (r["norm"] or r["text"]) for r in rows]
    emb = model.encode(["query: " + t for t in texts], batch_size=64, normalize_embeddings=True, show_progress_bar=False)
    return cosine_matrix(np.asarray(emb, dtype=np.float32))


def sim_ngram(rows: list[dict]) -> np.ndarray:
    from sklearn.feature_extraction.text import TfidfVectorizer

    vec = TfidfVectorizer(analyzer="char", ngram_range=(2, 4), sublinear_tf=True, min_df=2)
    x = vec.fit_transform([r["norm"] or r["text"] for r in rows])
    return (x @ x.T).toarray().astype(np.float32)


def sim_struct(rows: list[dict]) -> np.ndarray:
    from sklearn.feature_extraction.text import TfidfVectorizer

    vec = TfidfVectorizer(analyzer=lambda toks: toks, sublinear_tf=True)
    x = vec.fit_transform([struct_tokens(r["abilities"]) or ["none"] for r in rows])
    return (x @ x.T).toarray().astype(np.float32)


def _tfidf_sim(docs: list[list[str]]) -> np.ndarray:
    from sklearn.feature_extraction.text import TfidfVectorizer

    vec = TfidfVectorizer(analyzer=lambda toks: toks, sublinear_tf=True)
    x = vec.fit_transform([d or ["__none__"] for d in docs])
    s = (x @ x.T).toarray().astype(np.float32)
    # 何も持たないカード同士は近いとしない
    empty = np.array([not d for d in docs])
    s[np.ix_(empty, empty)] = 0.0
    return s


def indicator_sims(rows: list[dict]) -> dict[str, np.ndarray]:
    """近さの指標（ビューアで内訳として出す）。どれも 0〜1。
    発動タイミング・効果の種別・効果の対象は LLM が構造化した効果から、属性・種族はカタログから"""
    timing, effect, target = [], [], []
    for r in rows:
        t_, e_, g_ = [], [], []
        for a in r["abilities"]:
            neg = set(a.get("negative") or [])
            t_ += [f"{t}" for t in a.get("timings") or []]
            e_ += [f"{e}" for e in a.get("effects") or []]
            # 対象は「誰が起こすか（subject）」と「効果がどちら側にかかるか（自分に不利なものは own）」
            g_.append(f"s:{a.get('subject', 'none')}")
            g_ += [f"{e}@{'own' if e in neg else a.get('side', 'none')}" for e in a.get("effects") or []]
        timing.append(t_)
        effect.append(e_)
        target.append(g_ if r["abilities"] else [])
    colors = np.array([r["color"] if r["color"] is not None else -1 for r in rows])
    color = ((colors[:, None] == colors[None, :]) & (colors[:, None] >= 0)).astype(np.float32)
    return {
        "発動タイミング": _tfidf_sim(timing),
        "効果の種別": _tfidf_sim(effect),
        "効果の対象": _tfidf_sim(target),
        "属性": color,
        "種族": _tfidf_sim([r["species"] for r in rows]),
    }


def standardize(s: np.ndarray) -> np.ndarray:
    off = s[~np.eye(len(s), dtype=bool)]
    return (s - off.mean()) / (off.std() + 1e-9)


MIX_WEIGHTS = {"e5": 0.25, "ngram": 0.35, "struct": 0.4}

# ---- 能力（■ごとの段落）単位 ----
# 能力が多いカードは、1 つの能力が他のカードとそっくりでも、カード全体では薄まる（例: 英霊ペンテシレイアのトリガー破壊）。
# 能力どうしで比べた一番近い組を、カードの近さに足す

MIN_SEGMENT = 12  # これより短い段落（【スピードムーブ】だけ等）は、一致しても意味が薄いので能力の比較に使わない


SEGMENT_BY = "sentence"  # "ability"（■ ごと）か "sentence"（。ごと）


def segments(r: dict) -> list[str]:
    """効果文を能力ごと（■ の行で区切る）か文ごとに分ける。正規化した本文で返す。
    文ごとの時は、「〜時、」で始まらない文の頭に、同じ段落の最初の「〜時、」を付ける（いつ働くかを残す）"""
    parts = [pre_normalize(p, r["name"]) for p in re.split(r"^■[^\n]*$", r["text"], flags=re.M)]
    if SEGMENT_BY == "sentence":
        sents: list[str] = []
        for p in parts:
            when = ""
            for s in re.split(r"(?<=。)|\n", p):
                s = s.strip()
                if not s:
                    continue
                m = re.match(r"^([▲▼]?[^。]*?時、)", s)
                if m:
                    when = m.group(1)
                elif when:
                    s = when + s
                sents.append(s)
                # 条件（「〜の場合、」）を外した文も候補にする。条件の言い回しが同じだけのカードに引っ張られないように
                bare = re.sub(r"(?<=、)[^、。]*場合、", "", s)
                if bare != s:
                    sents.append(bare)
        parts = sents
    out = [canonical(p) for p in parts]
    out = [p for p in out if len(p) >= MIN_SEGMENT]
    return out or [r["norm"] or r["text"]]


def ability_max(owner: list[int], seg_sim: np.ndarray, n: int) -> np.ndarray:
    """段落どうしの類似度から、カードどうしの「一番近い能力の組」の類似度を作る（段落はカードの順に並んでいる前提）"""
    starts = np.flatnonzero(np.r_[True, np.diff(owner) != 0])
    m = np.maximum.reduceat(seg_sim, starts, axis=0)
    m = np.maximum.reduceat(m, starts, axis=1)
    assert m.shape == (n, n)
    return m


def ability_sims(rows: list[dict], device: str = "cpu") -> dict[str, np.ndarray]:
    from sentence_transformers import SentenceTransformer
    from sklearn.feature_extraction.text import TfidfVectorizer

    segs: list[str] = []
    owner: list[int] = []
    for i, r in enumerate(rows):
        for s in segments(r):
            segs.append(s)
            owner.append(i)
    model = SentenceTransformer("intfloat/multilingual-e5-small", device=device)
    emb = np.asarray(model.encode(["query: " + s for s in segs], batch_size=64, normalize_embeddings=True, show_progress_bar=False), dtype=np.float32)
    vec = TfidfVectorizer(analyzer="char", ngram_range=(2, 4), sublinear_tf=True, min_df=2)
    x = vec.fit_transform(segs)
    seg_ngram = (x @ x.T).toarray().astype(np.float32)
    # 構造は LLM の能力ごと（段落とは数が合わないことがあるので別に並べる）
    ab_tokens: list[list[str]] = []
    ab_owner: list[int] = []
    for i, r in enumerate(rows):
        toks = [struct_tokens([a]) for a in r["abilities"] if a.get("effects")]
        for t in toks or [["none"]]:
            ab_tokens.append(t)
            ab_owner.append(i)
    sv = TfidfVectorizer(analyzer=lambda toks: toks, sublinear_tf=True)
    y = sv.fit_transform(ab_tokens)
    n = len(rows)
    return {
        "e5": ability_max(owner, cosine_matrix(emb), n),
        "ngram": ability_max(owner, seg_ngram, n),
        "struct": ability_max(ab_owner, (y @ y.T).toarray().astype(np.float32), n),
    }


def all_sims(rows: list[dict], device: str = "cpu") -> dict[str, np.ndarray]:
    sims = {"e5": sim_e5(rows, device), "ngram": sim_ngram(rows), "struct": sim_struct(rows)}
    sims["mix"] = sum(w * standardize(sims[k]) for k, w in MIX_WEIGHTS.items())
    ab = ability_sims(rows, device)
    sims["能力"] = sum(w * standardize(ab[k]) for k, w in MIX_WEIGHTS.items())
    # カード全体（mix）と、一番近い能力の組（能力）を半分ずつ
    sims["mix+能力"] = (1 - ABILITY_SHARE) * standardize(sims["mix"]) + ABILITY_SHARE * standardize(sims["能力"])
    ind = indicator_sims(rows)
    base = standardize(sims["mix+能力"])
    extra = sum(w * standardize(ind[k]) for k, w in INDICATOR_WEIGHTS.items())
    for lam in INDICATOR_LAMBDAS:
        sims[f"指標×{lam}"] = base + lam * extra
    return sims


# 近さの指標の重み（合計 1）。全体への効き方は INDICATOR_LAMBDAS で比べる
INDICATOR_WEIGHTS = {"発動タイミング": 0.25, "効果の種別": 0.25, "効果の対象": 0.2, "属性": 0.15, "種族": 0.15}
INDICATOR_LAMBDAS = (0.3, 0.6, 1.0)
# カード全体の近さと、一番近い能力（文）の組の近さの配分
ABILITY_SHARE = 0.5
DEFAULT_METHOD = "指標×0.3"


def ranked(rows: list[dict], sim: np.ndarray, i: int, top: int) -> list[tuple[int, float]]:
    """i に近い順。自分と同名のカード（再録）は外し、同じ名前は 1 枚だけにする。"""
    order = np.argsort(-sim[i])
    seen = {rows[i]["name"]}
    out: list[tuple[int, float]] = []
    for j in order:
        name = rows[j]["name"]
        if name in seen:
            continue
        seen.add(name)
        out.append((int(j), float(sim[i, j])))
        if len(out) >= top:
            break
    return out


def evaluate(rows: list[dict], sims: dict[str, np.ndarray]) -> None:
    cases = {k: v for k, v in json.loads((LAB / "similarity-cases.json").read_text(encoding="utf-8")).items() if not k.startswith("_")}
    first = {}
    for i, r in enumerate(rows):
        first.setdefault(r["name"], i)
    fams = [{f for f, rx in FAMILIES.items() if re.search(rx, r["text"])} for r in rows]
    # 名前ごとに 1 枚だけで評価する
    uniq = sorted(first.values())

    print("## 正解例の順位（上位 50 位まで。範囲外は —）\n")
    print("| 基準のカード | 正解 | " + " | ".join(sims) + " |")
    print("|---|---|" + "---:|" * len(sims))
    for key, wants in cases.items():
        if key not in first:
            print(f"| {key} | （カードが見つからない） |")
            continue
        lists = {m: [rows[j]["name"] for j, _ in ranked(rows, s, first[key], 50)] for m, s in sims.items()}
        for w in wants:
            cells = [str(lists[m].index(w) + 1) if w in lists[m] else "—" for m in sims]
            print(f"| {key} | {w} | " + " | ".join(cells) + " |")

    print("\n## 効果の系統が同じカードの割合（上位 10 枚、名前ごとに 1 枚で平均）\n")
    print("| 方式 | 系統が 1 つでも同じ | 系統の重なり（Jaccard） | 対象 |")
    print("|---|---:|---:|---:|")
    for m, s in sims.items():
        hit = jac = 0.0
        n = 0
        for i in uniq:
            if not fams[i]:
                continue
            nb = ranked(rows, s, i, 10)
            hit += np.mean([1.0 if fams[i] & fams[j] else 0.0 for j, _ in nb])
            jac += np.mean([len(fams[i] & fams[j]) / len(fams[i] | fams[j]) for j, _ in nb])
            n += 1
        print(f"| {m} | {hit / n:.1%} | {jac / n:.3f} | {n} |")

    print("\n## 属性・種族が同じカードの割合（上位 10 枚。種族は種族を持つカードだけ）\n")
    print("| 方式 | 属性が同じ | 種族を 1 つでも共有 |")
    print("|---|---:|---:|")
    for m, s in sims.items():
        col = []
        spc = []
        for i in uniq:
            nb = ranked(rows, s, i, 10)
            if rows[i]["color"] is not None:
                col.append(np.mean([rows[j]["color"] == rows[i]["color"] for j, _ in nb]))
            if rows[i]["species"]:
                spc.append(np.mean([bool(set(rows[i]["species"]) & set(rows[j]["species"])) for j, _ in nb]))
        print(f"| {m} | {np.mean(col):.1%} | {np.mean(spc):.1%} |")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--eval", action="store_true")
    ap.add_argument("--show", default="", help="このカード（名前）の近い 10 枚を方式ごとに出す（カンマ区切り）")
    args = ap.parse_args()
    rows = load_rows()
    sims = {"以前(e5)": sim_e5(rows, raw=True), **{k: v for k, v in all_sims(rows).items() if k in ("mix+能力",) or k.startswith("指標")}}
    if args.eval:
        evaluate(rows, sims)
    for name in [s for s in args.show.split(",") if s]:
        i = next((k for k, r in enumerate(rows) if r["name"] == name), None)
        if i is None:
            continue
        print(f"\n## {name}\n")
        for m, s in sims.items():
            print(f"- {m}: " + "、".join(rows[j]["name"] for j, _ in ranked(rows, s, i, 10)))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
