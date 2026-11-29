"""AI-assisted text swap: let an image model redraw the phrase, then lift ONLY the changed pixels
back onto the original so everything else stays byte-identical.

  1. text_swap.find_phrase locates the phrase (OCR), giving the line boxes.
  2. A crop around those lines (with context) goes to Gemini's image-edit model with an
     instruction to change just that text.
  3. The returned crop is aligned to the original crop; pixels that differ are the edit. The
     diff mask is cleaned, restricted to the neighbourhood of the phrase, and pasted back.
  4. OCR on the result must read the new phrase and must not read the old one.
"""
import os, io, base64, json, time
import numpy as np
from PIL import Image, ImageFilter

GEMINI_MODEL = "gemini-3.1-flash-image-preview"
GEMINI_URL = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent"


def gemini_key():
    k = os.environ.get("GEMINI_API_KEY")
    if not k and os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as h:
                k = winreg.QueryValueEx(h, "GEMINI_API_KEY")[0]
        except OSError:
            k = None
    return k


def gemini_edit(crop, prompt, key=None, proxy=None, attempts=3):
    """Edit `crop` with Gemini. Either directly with an API key, or through the Scale Cases
    server's /api/variations/generate route (proxy = {"base": url, "token": login token}),
    which holds the key so no new secret is needed on this machine."""
    import urllib.request
    buf = io.BytesIO(); crop.save(buf, "PNG")
    b64 = base64.b64encode(buf.getvalue()).decode()
    last = None
    for a in range(attempts):
        try:
            if proxy:
                body = {"imageBase64": b64, "mimeType": "image/png", "prompt": prompt, "temperature": 0.2}
                req = urllib.request.Request(proxy["base"].rstrip("/") + "/api/variations/generate", data=json.dumps(body).encode(),
                                             headers={"Content-Type": "application/json", "Authorization": f"Bearer {proxy['token']}"}, method="POST")
                with urllib.request.urlopen(req, timeout=180) as r:
                    j = json.loads(r.read())
                if j.get("error"): raise RuntimeError(j["error"])
                return Image.open(io.BytesIO(base64.b64decode(j["image"]))).convert("RGB")
            body = {"contents": [{"parts": [{"inline_data": {"mime_type": "image/png", "data": b64}}, {"text": prompt}]}],
                    "generation_config": {"response_modalities": ["IMAGE"], "temperature": 0.2}}
            req = urllib.request.Request(f"{GEMINI_URL}?key={key}", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=120) as r:
                j = json.loads(r.read())
            parts = (j.get("candidates") or [{}])[0].get("content", {}).get("parts", [])
            img = next((p for p in parts if p.get("inlineData") or p.get("inline_data")), None)
            if img:
                d = img.get("inlineData") or img.get("inline_data")
                return Image.open(io.BytesIO(base64.b64decode(d["data"]))).convert("RGB")
            last = RuntimeError("no image in response: " + json.dumps(j)[:300])
        except Exception as e:
            try: last = RuntimeError(f"{e}: {e.read().decode()[:300]}") if hasattr(e, "read") else e
            except Exception: last = e
        time.sleep(2 * (a + 1))
    raise RuntimeError(f"Gemini edit failed: {last}")


def lift_changes(orig_crop, ai_crop, focus_box, thr=28):
    """Mask of pixels Gemini changed, limited to blobs near the phrase. focus_box is in crop coords."""
    import cv2
    ai = ai_crop.resize(orig_crop.size, Image.LANCZOS)
    a = np.array(orig_crop).astype(int); b = np.array(ai).astype(int)
    diff = np.abs(a - b).max(axis=2)
    m = (diff > thr).astype(np.uint8)
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    m = cv2.dilate(m, np.ones((5, 5), np.uint8))
    n, lab, st, _ = cv2.connectedComponentsWithStats(m)
    fx0, fy0, fx1, fy1 = focus_box
    keep = np.zeros_like(m)
    for i in range(1, n):
        x, y, w, h, area = st[i]
        if area < 12: continue
        # keep blobs that overlap the phrase line band (vertically) and sit within a generous x range
        if y + h >= fy0 - 6 and y <= fy1 + 6 and x + w >= fx0 - int(0.6 * (fx1 - fx0)) and x <= fx1 + int(0.6 * (fx1 - fx0)):
            keep[lab == i] = 1
    # soft edge so the paste blends
    alpha = cv2.GaussianBlur(keep.astype(np.float32) * 255, (5, 5), 0) / 255.0
    return np.array(ai), alpha, int(keep.sum())


def ai_swap(im, find, replace, log, flags, key=None, proxy=None):
    """Returns (image, [swap boxes]) or raises. Uses text_swap for locating + verifying."""
    import text_swap as ts
    key = key or gemini_key()
    if not key and not (proxy and proxy.get("token")):
        raise RuntimeError("no way to reach Gemini: open the Disclaimers tab while logged in to the site (it passes its login to the helper), or set GEMINI_API_KEY on this machine")
    rgb = np.array(im.convert("RGB")); H, W = rgb.shape[:2]
    lines = ts.ocr_lines(rgb)
    hits = ts.find_phrase(lines, find)
    if not hits:
        log.append(f'ai swap: "{find}" not found'); return im, []
    out = rgb.copy(); boxes = []
    for span in hits:
        ls = [l for (l, _, _, _) in span]
        x0 = min(l["x0"] for l in ls); y0 = min(l["y0"] for l in ls); x1 = max(l["x1"] for l in ls); y1 = max(l["y1"] for l in ls)
        lh = max(l["y1"] - l["y0"] for l in ls)
        # context crop: the phrase lines plus room around them (model needs to see the style)
        cx0 = max(0, x0 - 3 * lh); cx1 = min(W, x1 + 3 * lh); cy0 = max(0, y0 - 2 * lh); cy1 = min(H, y1 + 2 * lh)
        # keep the crop reasonably large for the model (it works in ~1024px space)
        if cx1 - cx0 < 700:
            extra = (700 - (cx1 - cx0)) // 2; cx0 = max(0, cx0 - extra); cx1 = min(W, cx1 + extra)
        crop = Image.fromarray(out[cy0:cy1, cx0:cx1])
        prompt = (f'This is a crop of an advertisement. Change the text "{find}" to "{replace}" and change absolutely nothing else: '
                  f'keep the exact same font, size, weight, colour, letter spacing, alignment, line breaks, background, '
                  f'and every other word and pixel identical. Keep the same image dimensions. Output only the edited image.')
        ai = gemini_edit(crop, prompt, key, proxy if not key else None)
        focus = (x0 - cx0, y0 - cy0, x1 - cx0, y1 - cy0)
        ai_arr, alpha, npx = lift_changes(crop, ai, focus)
        if npx == 0:
            flags.append("ai_swap_nochange"); log.append("ai swap: model returned an unchanged image"); continue
        region = out[cy0:cy1, cx0:cx1].astype(np.float32)
        out[cy0:cy1, cx0:cx1] = np.clip(region * (1 - alpha[..., None]) + ai_arr.astype(np.float32) * alpha[..., None], 0, 255).astype(np.uint8)
        ys, xs = np.where(alpha > 0.5)
        bx = [int(cx0 + xs.min()), int(cy0 + ys.min()), int(cx0 + xs.max()), int(cy0 + ys.max())] if len(xs) else [x0, y0, x1, y1]
        boxes.append(bx)
        log.append(f"ai swap: Gemini edited {npx} px in x{bx[0]}-{bx[2]} y{bx[1]}-{bx[3]}")
    if not boxes:
        return im, []
    # verify with OCR
    res = np.array(out)
    new_lines = ts.ocr_lines(res)
    still_old = bool(ts.find_phrase(new_lines, find))
    has_new = bool(ts.find_phrase(new_lines, replace))
    if still_old or not has_new:
        flags.append("ai_swap_unverified")
        log.append(f"ai swap: OCR check {'still reads the old phrase' if still_old else 'does not read the new phrase'} — review closely")
    else:
        log.append(f'ai swap: OCR confirms "{replace}"')
    flags.append("text_swapped")
    return Image.fromarray(out), boxes


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("image"); ap.add_argument("--find", required=True); ap.add_argument("--replace", required=True); ap.add_argument("--out", required=True)
    a = ap.parse_args()
    log, flags = [], []
    im, boxes = ai_swap(Image.open(a.image), a.find, a.replace, log, flags)
    im.save(a.out); print("\n".join(log)); print("flags:", flags, "boxes:", boxes)
