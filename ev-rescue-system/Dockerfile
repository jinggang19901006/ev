FROM node:20-alpine

# 云托管「开放接口服务」开启时会注入自签证书并调用 update-ca-certificates，
# 显式安装确保证书工具链存在
RUN apk add --no-cache ca-certificates

WORKDIR /app/backend

COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev

COPY backend/ ./
COPY admin-dashboard/ /app/admin-dashboard/

ENV NODE_ENV=production
ENV TZ=Asia/Shanghai
ENV PORT=3108
ENV CLOUDBASE_ENV_ID=ev-rescue-prod-d8g8ke4mq1c06a579
ENV RESCUE_DB_FILE=/data/rescue.json
ENV UPLOAD_DIR=/data/uploads

RUN mkdir -p /data/uploads && chown -R node:node /app /data

USER node

EXPOSE 3108

# 开放接口服务开启时 /app/cert/certificate.crt 存在，让 Node 信任其自签证书；
# 关闭时文件缺失则不注入该变量，保证两种开关状态下都能正常启动
CMD ["sh", "-c", "if [ -f /app/cert/certificate.crt ]; then export NODE_EXTRA_CA_CERTS=/app/cert/certificate.crt; fi; exec node server.js"]
