FROM node:22-alpine

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .
ENV NODE_ENV=production
EXPOSE 4000

CMD ["npx", "tsx", "engine/index.ts"]
