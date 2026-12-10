FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
ENV PORT=8787 HOST=0.0.0.0
EXPOSE 8787
CMD ["node", "src/index.js"]
