FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
ENV PORT=8080 NODE_ENV=production
EXPOSE 8080
USER node
# L'API par défaut ; le worker est lancé avec : node src/worker.js
CMD ["node", "src/server.js"]
