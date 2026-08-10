# Pinned to bookworm (Debian 12), not the "slim" alias's current default of
# trixie (Debian 13): paddlepaddle's prebuilt wheel crashes with "free():
# invalid pointer" (SIGABRT) on trixie's glibc 2.41 — confirmed with
# `python -c "import paddle; paddle.utils.run_check()"`, which segfaults
# before any OCR-specific code even runs. bookworm's older glibc is what
# PaddlePaddle's own Docker images build against.
FROM python:3.10-slim-bookworm

# opencv/paddle runtime deps
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app.py .

# PaddleOCR downloads its detection/recognition/classification models on
# first use and caches them under ~/.paddleocr — mount that as a volume
# (see docker-compose.yml) so restarts don't re-download them.
ENV PORT=5001
EXPOSE 5001

CMD ["gunicorn", "--bind", "0.0.0.0:5001", "--workers", "1", "--timeout", "120", "app:app"]
