FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
# The MCP SDK and zod are devDependencies of the web app.
RUN npm ci --include=dev
COPY src/ src/
COPY mcp/ mcp/
EXPOSE 3000
USER node
CMD ["node","mcp/server.mjs"]
