# One image for every MODE (Condense apps and the Cloud Run backend).
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
COPY data/corridor.json data/fleet.json ./data/
COPY config ./config
USER node
CMD ["node", "src/app.js"]
