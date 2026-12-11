FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY shared ./shared
COPY aws-sim ./aws-sim
COPY checkout-app ./checkout-app
COPY invoice-worker ./invoice-worker
COPY catalog-cache-api ./catalog-cache-api
COPY orders-aws-sim ./orders-aws-sim
COPY hub ./hub
