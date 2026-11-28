FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

CMD ["sh", "-c", "sed -i 's/\\bfps\\s*[:=]\\s*12\\b/fps: 24/g; s/\\b12\\s*fps\\b/24 fps/gi' node_modules/@xbibzlibrary/whatsbibz/lib/Utils/sound-sticker.js && npm start"]
