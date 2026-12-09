# --- Stage 1: Build React Frontend & Server Bundle ---
FROM node:22-slim AS builder
WORKDIR /app

COPY package*.json ./
RUN npm install --no-audit --no-fund

COPY . .
RUN npm run build

# --- Stage 2: Production Runtime (Node + local detector) ---
# The detector runs LOCALLY in this Space — no paid Hugging Face Inference
# API (it now returns HTTP 402). Python + CPU torch run the SigLIP model
# prithivMLmods/deepfake-detector-model-v1 via detect_local.py, started by
# the Node server. The 372 MB model is downloaded ONCE at build time into
# /app/.cache so container restarts do not re-download it.
FROM node:22-slim
WORKDIR /app

# Python + CPU torch (installed as root, before dropping privileges).
# torch CPU wheel only (~200 MB); transformers + Pillow from PyPI.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pip \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m pip install --break-system-packages --no-cache-dir --upgrade pip \
    && python3 -m pip install --break-system-packages --no-cache-dir \
        "torch==2.5.1" --index-url https://download.pytorch.org/whl/cpu \
    && python3 -m pip install --break-system-packages --no-cache-dir \
        "transformers==4.50.0" "pillow>=10.2.0" "huggingface_hub>=0.25.0"

RUN chown node:node /app
USER node

# Install only the lightweight Express runtime packages used by dist/server.cjs
RUN npm init -y > /dev/null 2>&1 \
    && npm install --no-audit --no-fund express fs-extra multer exif-parser dotenv

# Copy compiled frontend, server bundle, and static data
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/posts.json ./posts.json
COPY --from=builder --chown=node:node /app/config.json ./config.json
COPY --from=builder --chown=node:node /app/detect_local.py ./detect_local.py

# Bake the detector model into the image (public model, no token needed).
ENV HF_HOME=/app/.cache
ENV TORCH_THREADS=2
RUN python3 -c "from huggingface_hub import snapshot_download; snapshot_download('prithivMLmods/deepfake-detector-model-v1')"

ENV NODE_ENV=production
ENV PORT=7860
EXPOSE 7860

CMD ["node", "dist/server.cjs"]
