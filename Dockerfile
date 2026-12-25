FROM node:24-slim

WORKDIR /app

# 源码属主给 node 用户，容器内以非 root 运行
COPY --chown=node:node . .

ENV NODE_ENV=production \
    PORT=3700 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 3700
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3700)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
