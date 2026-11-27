FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip ffmpeg git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp YouTube JS challenge'lari icin Deno gerekiyor.
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh \
    && deno --version

# yt-dlp ve POT eklentisi
RUN pip3 install --break-system-packages --no-cache-dir \
      yt-dlp bgutil-ytdlp-pot-provider

# POT token sunucusu (yt-dlp eklentisi 127.0.0.1:4416 adresine bağlanır)
RUN git clone --depth 1 --branch 2.0.2 \
      https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/pot \
    && cd /opt/pot/server \
    && npm ci \
    && npm install --no-save typescript \
    && ./node_modules/.bin/tsc

WORKDIR /app
COPY server.js package.json ./
ENV PORT=10000
ENV POT_URL=http://127.0.0.1:4416
EXPOSE 10000

CMD ["sh", "-c", "node /opt/pot/server/build/main.js & exec node server.js"]
