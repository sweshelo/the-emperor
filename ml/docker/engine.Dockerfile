# syntax=docker/dockerfile:1
# 協力者 PC 向けのエンジンイメージ。1 つのイメージで 3 役を担う（compose.yml の command で切り替える）:
#   server    対戦サーバ（the-fool）
#   launcher  AI 対戦ランチャー（ml/src/launcher/server.ts）
#   trainer   学習（ml/docker/train-entry.sh → ml/scripts/bc.sh / train.sh）
# ビルドはリポジトリのルートで:  docker build -f ml/docker/engine.Dockerfile -t coj-ai .
# ml/runs・ml/data・ml/cards は焼き込まず、共有フォルダからマウントする（ユーザーのデッキを公開イメージに入れない）。
FROM oven/bun:1

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*
# CPU 版 PyTorch（GPU は使わない）。ml/scripts/common.sh は環境変数 PY の Python を使う
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch \
 && /opt/venv/bin/pip install --no-cache-dir numpy orjson
ENV PY=/opt/venv/bin/python PYTHONUNBUFFERED=1

WORKDIR /app
# ml/ のコードが使う外部パッケージは the-fool の依存だけ（ルートの依存は LLM エージェント用）
COPY the-fool/package.json the-fool/bun.lock the-fool/
RUN cd the-fool && bun install --frozen-lockfile --production --ignore-scripts

COPY package.json tsconfig.json ./
COPY the-fool/ the-fool/
COPY ml/ ml/
# Windows で checkout したときの CRLF を直す（bash が読めなくなるため）
RUN find ml/scripts ml/docker -name '*.sh' -exec sed -i 's/\r$//' {} + \
 && chmod +x ml/scripts/*.sh ml/docker/*.sh

EXPOSE 5000 8080
CMD ["bash", "ml/docker/train-entry.sh"]
