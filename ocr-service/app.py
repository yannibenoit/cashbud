"""PaddleOCR HTTP service used by cashbud's receipt import (server/receipts.js).

Exposes a single endpoint: POST /ocr, multipart form field "file" = an image
(PNG/JPEG/etc). Returns {"text": "<recognized text, one line per detected text
region, in reading order>"}. Language is selectable via a "lang" form field
(defaults to "en"); cashbud's receipt parser targets English and French
receipts, so PaddleOCR readers are lazily created and cached per language.
"""

import io

import numpy as np
from flask import Flask, request, jsonify
from PIL import Image
from paddleocr import PaddleOCR

app = Flask(__name__)

# PaddleOCR model init is expensive (downloads/loads several model weights),
# so readers are built once per language on first use and reused across
# requests.
_readers = {}


def get_reader(lang):
    if lang not in _readers:
        _readers[lang] = PaddleOCR(lang=lang)
    return _readers[lang]


@app.post("/ocr")
def ocr():
    if "file" not in request.files:
        return jsonify({"error": "No file uploaded."}), 400

    lang = request.form.get("lang", "en")
    if lang not in ("en", "fr"):
        return jsonify({"error": f"Unsupported lang '{lang}'."}), 400

    try:
        image = np.array(Image.open(io.BytesIO(request.files["file"].read())).convert("RGB"))
    except Exception:
        return jsonify({"error": "Could not read the uploaded file as an image."}), 400

    reader = get_reader(lang)
    lines = []
    for page in reader.predict(image):
        lines.extend(t for t in (page.get("rec_texts") or []) if t)

    return jsonify({"text": "\n".join(lines)})


@app.get("/health")
def health():
    return jsonify({"ok": True})


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5001)
