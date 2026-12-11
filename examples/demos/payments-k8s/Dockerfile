FROM node:22-alpine
ARG APP_VERSION=v1.0.0
ENV APP_VERSION=${APP_VERSION}
WORKDIR /app
COPY server.mjs ./server.mjs
EXPOSE 4104
CMD ["node", "server.mjs"]
