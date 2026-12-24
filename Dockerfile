FROM node:24-slim

WORKDIR /app
COPY . .

ENV PORT=3700 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

VOLUME /data
EXPOSE 3700

CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
