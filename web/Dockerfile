FROM node:22-slim AS build
WORKDIR /web
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /web
COPY --from=build /web/.next/standalone ./
COPY --from=build /web/.next/static ./.next/static
COPY --from=build /web/public ./public
COPY start.mjs ./
# Listen on every interface (Docker sets HOSTNAME to the container id), so start.mjs's HTTPS
# front can reach Next.js on 127.0.0.1.
ENV HOSTNAME=0.0.0.0
CMD ["node", "start.mjs"]
