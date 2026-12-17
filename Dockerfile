# ── Stage 1: Build cfsolve Turnstile solver (tartalék megoldó) ──
FROM rust:bookworm AS builder

WORKDIR /build

RUN apt-get update && apt-get install -y --no-install-recommends \
    cmake \
    clang \
    libclang-dev \
    build-essential \
    perl \
    git \
    pkg-config \
    libssl-dev \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ARG CFSOLVE_COMMIT=dc1d6b2507629dd9857c8597b9fd0a721985f706
RUN git clone https://github.com/chris124567/cfsolve.git /build/cfsolve && \
    cd /build/cfsolve && git checkout $CFSOLVE_COMMIT
WORKDIR /build/cfsolve
RUN rm -f rust-toolchain.toml
RUN rustup default stable && cargo build --release --bin challenge

# ── Stage 2: Runtime image (Node.js 22 + CloakBrowser 0.6.5 keyless + Python curl_cffi + cfsolve) ──
FROM node:22-bookworm-slim

WORKDIR /app

# Rendszerfüggőségek: Python3 + Chromium / CloakBrowser futtatókönyvtárak + fontok
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ca-certificates \
    curl \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    libx11-xcb1 \
    fonts-liberation \
    fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# curl_cffi Python modul a TLS ujjlenyomat (Chrome 120) közvetítéshez
RUN pip3 install --no-cache-dir --break-system-packages curl_cffi

# cfsolve Rust bináris átvétele a builder stage-ből (fallback)
COPY --from=builder /build/cfsolve/target/release/challenge /app/cfsolve
RUN chmod +x /app/cfsolve

# CloakBrowser cache könyvtár és figyelmeztetés-elnyomás (kulcs nélküli 0.6.5 bináris)
ENV CLOAKBROWSER_CACHE_DIR=/app/.cloakbrowser
ENV CLOAKBROWSER_SUPPRESS_FONT_WARNING=1

# Node.js függőségek telepítése és CloakBrowser Chromium előletöltése az image-be
COPY package*.json ./
RUN npm install --omit=dev && npx cloakbrowser install

# Projektfájlok bemásolása, majd a friss cfsolve profilok szinkronizálása
COPY . .
COPY --from=builder /build/cfsolve/profiles /app/profiles

ENV PORT=3000
EXPOSE 3000

CMD ["node", "--max-old-space-size=256", "server.js"]
