FROM node:24-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg \
  && rm -rf /var/lib/apt/lists/*

COPY package.json ./
COPY requirements.txt ./

RUN python3 -m venv /app/.venv \
  && /app/.venv/bin/pip install --no-cache-dir -r requirements.txt

COPY alipay-sandbox/package*.json ./alipay-sandbox/
COPY supabase-local/package*.json ./supabase-local/
RUN npm ci --omit=dev --prefix alipay-sandbox && npm ci --omit=dev --prefix supabase-local

COPY . .

ENV HOST=0.0.0.0
ENV NODE_ENV=production
EXPOSE 8787

CMD ["npm", "start"]
