FROM node:24-bookworm-slim
WORKDIR /srv/marchingon
COPY runtime/ ./
RUN chmod -R a+rX . && mkdir -p apps/workbench/.local && chown node:node apps/workbench/.local && chmod 700 apps/workbench/.local
ENV NODE_ENV=production MARCHINGON_HOSTED=1 PORT=4140
USER node
CMD ["node", "apps/workbench/server/index.mjs"]
