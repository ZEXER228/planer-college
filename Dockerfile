FROM node:24-bookworm-slim
WORKDIR /app
ENV HOST=0.0.0.0 PORT=8080 DB_PATH=/data/planer.sqlite
COPY package.json ./
COPY public/ ./public/
COPY server/ ./server/
EXPOSE 8080
CMD ["node", "server/index.js"]
