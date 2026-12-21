FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY public ./public
RUN npm run build && npm prune --omit=dev
ENV NODE_ENV=production DATA_DIR=/app/data PORT=9012
EXPOSE 9012
CMD ["node", "dist/server.js"]
