FROM node:22-alpine
WORKDIR /app
COPY package.json server.mjs queue-worker.mjs ./
EXPOSE 4000
CMD ["node", "server.mjs"]
