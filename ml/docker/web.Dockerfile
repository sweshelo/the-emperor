# syntax=docker/dockerfile:1
# 協力者 PC 向けのブラウザ版（the-magician）。手元の対戦サーバ（localhost:5000、暗号化なし）につなぐ設定でビルドする。
# ビルドコンテキストは the-magician:  docker build -f ml/docker/web.Dockerfile -t coj-ai-web the-magician
FROM oven/bun:1

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .

# NEXT_PUBLIC_* はビルド時に埋め込まれる。ブラウザは協力者の PC 上で開くので localhost でよい
ENV NEXT_PUBLIC_SERVER_HOST=localhost:5000 \
    NEXT_PUBLIC_SECURE_CONNECTION=false \
    NEXT_PUBLIC_SOUNDPATH=/sound/se \
    NEXT_PUBLIC_IMAGE_SELF_HOSTING=false \
    NEXT_PUBLIC_IMAGE_SIZE=normal \
    NEXT_TELEMETRY_DISABLED=1
RUN bun next build

USER bun
EXPOSE 3000
CMD ["bun", "next", "start"]
