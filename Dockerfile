FROM node:22-slim
# poppler-utils provides pdftotext for PDF ingestion in the worker.
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
# The app runs as "node", so it needs its own writable directory for local file storage.
RUN mkdir -p /app/storage && chown node:node /app/storage
ENV NODE_ENV=production
USER node
EXPOSE 3000
# Web: `npm start`. Worker: run the same image with `npm run worker` (needs DATABASE_WORKER_URL, DATABASE_BILLING_URL).
CMD ["npm", "start"]
