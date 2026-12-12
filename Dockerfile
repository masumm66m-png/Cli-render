FROM mcr.microsoft.com/playwright:v1.49.0-jammy

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

ENV PORT=10000 \
    NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=64
EXPOSE 10000

CMD ["node", "server.js"]
