FROM oven/bun:1.4.5-alpine AS build
WORKDIR /app
COPY package.json ./
COPY web web
COPY src/room.ts src/room.ts
RUN bun run build
FROM oven/bun:1.4.5-alpine
WORKDIR /app
COPY --from=build /app/dist dist
COPY src src
USER bun
EXPOSE 8796
CMD ["bun","src/server.ts"]
