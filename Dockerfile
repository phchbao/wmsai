# wms-mini: web screens + JSON API + MCP endpoint in one process (src/mcp/http-main.ts).
FROM node:20-alpine
WORKDIR /app
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production && yarn cache clean
COPY bin ./bin
COPY src ./src
COPY public ./public
ENV NODE_ENV=production \
    WMS_HTTP_HOST=0.0.0.0 \
    WMS_HTTP_PORT=3333
EXPOSE 3333
USER node
CMD ["node", "--import", "tsx", "src/mcp/http-main.ts"]
